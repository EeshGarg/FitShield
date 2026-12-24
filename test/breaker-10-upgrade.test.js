"use strict";
/**
 * Breaker round 10: install, upgrade and storage-migration attacks.
 *
 * Tests marked `todo` reproduce a defect that is open in the owning lane; node
 * reports them as TODO and does not fail the run. Remove the marker when fixed.
 */

const test = require("node:test");
const assert = require("node:assert/strict");
const path = require("node:path");

const { loadBackground } = require("./helpers/background-harness.js");
const core = require(path.join(__dirname, "..", "extension", "fitshield-core.js"));

const quiet = async (fn) => {
  const log = console.log;
  const err = console.error;
  console.log = () => {};
  console.error = () => {};
  try {
    return await fn();
  } finally {
    console.log = log;
    console.error = err;
  }
};

// The oldest shape: flat schedule trio, bare-string custom sites, site-key
// bypass map, flat counters.
const legacyProfile = () => ({
  customSites: ["Pizza.COM", { domain: "x.org", enabled: false }],
  scheduleEnabled: true,
  scheduleStart: "21:00",
  scheduleEnd: "06:00",
  timerSeconds: 120,
  siteBypasses: { "delivery-doordash-com": Date.now() + 3e6 },
  blockedVisits: 7,
  recipesChosen: 3,
  caloriesAvoided: 900,
  passDailyLimit: 3,
  dietPreference: "vegan",
  enabled: true,
  deliverySitesEnabled: false,
  theme: "dark"
});

test("legacy profile migrates with sites, toggles, limits, schedule, theme and counters intact", () => {
  const r = core.migrateState(legacyProfile());
  assert.equal(r.error, null);
  assert.equal(r.to, core.SCHEMA_VERSION);
  assert.deepEqual(r.state.customSites, [
    { domain: "pizza.com", enabled: true },
    { domain: "x.org", enabled: false }
  ]);
  assert.equal(r.state.schedule.mode, "windows");
  assert.equal(r.state.schedule.windows[0].start, "21:00");
  assert.equal(r.state.timerSeconds, 120);
  assert.equal(r.state.passDailyLimit, 3);
  assert.equal(r.state.deliverySitesEnabled, false);
  assert.equal(r.state.theme, "dark");
  assert.equal(r.state.stats.totals.interruptions, 7);
  assert.equal(r.state.stats.totals.alternativesSelected, 3);
  assert.equal(r.state.legacy.caloriesAvoided, 900);
});

test("migration is idempotent", () => {
  const once = core.migrateState(legacyProfile()).state;
  const twice = core.migrateState(once);
  assert.equal(twice.changed, false);
  assert.deepEqual(twice.state, once);
});

test("future schema versions are left alone, never migrated or rewritten", () => {
  for (const v of [3, 99, "7"]) {
    const profile = { ...legacyProfile(), schemaVersion: v };
    const r = core.migrateState(profile);
    assert.equal(r.changed, false, `version ${v}`);
    assert.deepEqual(r.state, profile);
  }
});

test("junk schema versions are treated as v1 and never throw", () => {
  for (const v of [undefined, null, "abc", NaN, -4, 0, true, {}, "", Infinity]) {
    const r = core.migrateState({ ...legacyProfile(), schemaVersion: v });
    assert.equal(r.error, null, String(v));
    assert.equal(r.to, core.SCHEMA_VERSION, String(v));
  }
});

test("hostile and wrongly typed keys never throw and never pollute prototypes", () => {
  const hostile = JSON.parse(
    '{"__proto__":{"polluted":1},"constructor":{"prototype":{"polluted":2}},' +
      '"customSites":[null,7,{"__proto__":{"domain":"evil.com"}},{"domain":{"toString":1}},"a.com"],' +
      '"schedule":"never","passes":"no","stats":[],"siteBypasses":[1,2],"blockedVisits":{"valueOf":1},' +
      '"timerSeconds":{"toString":5},"frictionProfile":9}'
  );
  const r = core.migrateState(hostile);
  assert.equal(r.error, null);
  assert.equal({}.polluted, undefined);
  assert.equal(Object.prototype.polluted, undefined);
  assert.deepEqual(r.state.customSites.map((s) => s.domain), ["a.com"]);
});

test("a huge customSites list migrates without error", () => {
  const sites = Array.from({ length: 50000 }, (_, i) => `site${i}.example.com`);
  const r = core.migrateState({ customSites: sites });
  assert.equal(r.error, null);
  assert.equal(r.to, core.SCHEMA_VERSION);
});

test("onInstalled on an existing current profile keeps every user setting, for each reason", async () => {
  for (const reason of ["install", "update", "chrome_update"]) {
    const store = {
      schemaVersion: 2,
      enabled: false,
      timerSeconds: 75,
      passDailyLimit: 4,
      passDurationMinutes: 9,
      theme: "light",
      customSites: [{ domain: "mine.example", enabled: false }],
      deliverySitesEnabled: false,
      schedule: { mode: "windows", windows: [{ days: [1, 2], start: "08:00", end: "17:00" }], until: null },
      stats: { totals: { interruptions: 42, left: 5, continued: 1, passesUsed: 0, alternativesViewed: 0, alternativesSelected: 2, alternativesMade: 0 }, history: [] },
      someFutureKey: { keep: "me" }
    };
    const bg = loadBackground(store);
    await quiet(() => bg.listeners.installed({ reason }));
    assert.equal(bg.store.enabled, false, reason);
    assert.equal(bg.store.timerSeconds, 75, reason);
    assert.equal(bg.store.passDailyLimit, 4, reason);
    assert.equal(bg.store.passDurationMinutes, 9, reason);
    assert.equal(bg.store.theme, "light", reason);
    assert.equal(JSON.stringify(bg.store.customSites), JSON.stringify([{ domain: "mine.example", enabled: false }]), reason);
    assert.equal(bg.store.deliverySitesEnabled, false, reason);
    assert.equal(JSON.stringify(bg.store.schedule.windows[0]), JSON.stringify({ days: [1, 2], start: "08:00", end: "17:00" }), reason);
    assert.equal(bg.store.stats.totals.interruptions, 42, reason);
    assert.equal(JSON.stringify(bg.store.someFutureKey), JSON.stringify({ keep: "me" }), reason);
  }
});

test("onInstalled never stamps a future profile backwards (integer future version)", async () => {
  for (const reason of ["install", "update", "chrome_update"]) {
    const bg = loadBackground({ schemaVersion: 5, enabled: true, customSites: [{ domain: "a.com", enabled: true }] });
    await quiet(() => bg.listeners.installed({ reason }));
    assert.equal(bg.store.schemaVersion, 5, reason);
  }
});

test("repeated onInstalled plus startup plus a getSettings call racing the migration migrates exactly once", async () => {
  const bg = loadBackground(legacyProfile());
  await quiet(() =>
    Promise.all([
      bg.listeners.installed({ reason: "update" }),
      bg.listeners.installed({ reason: "chrome_update" }),
      bg.listeners.startup(),
      bg.message({ type: "getSettings" }).catch(() => null)
    ])
  );
  assert.equal(bg.store.schemaVersion, core.SCHEMA_VERSION);
  assert.equal(bg.store.stats.totals.interruptions, 7);
  assert.equal(bg.store.stats.totals.alternativesSelected, 3);
  assert.equal(bg.store.passes.length, 1);
  assert.deepEqual(Object.keys(bg.alarms()).sort(), ["fitshieldSafetyRefresh", "scheduleBoundaryReached", "temporaryPassExpired"]);
});

test("alarms are not duplicated by a second update event", async () => {
  const bg = loadBackground(legacyProfile());
  await quiet(async () => {
    await bg.listeners.installed({ reason: "update" });
    await bg.listeners.installed({ reason: "update" });
  });
  assert.equal(Object.keys(bg.alarms()).length, 3);
});

// ---------------------------------------------------------------------------
// Defects
// ---------------------------------------------------------------------------

test("onInstalled after a failed (quota) migration write must not stamp v2 and zero the lifetime counters", { todo: "breaker-10: quota failure on migration write + onInstalled loses stats/passes" }, async () => {
  const bg = loadBackground(legacyProfile());
  const realSet = bg.context.chrome.storage.local.set;
  let calls = 0;
  bg.context.chrome.storage.local.set = async (obj) => {
    calls += 1;
    if (calls === 1) {
      throw new Error("QUOTA_BYTES exceeded");
    }
    return realSet(obj);
  };

  await quiet(() => bg.listeners.installed({ reason: "update" }));

  // Either the migration is retried later (stamp still < 2) or the counters were
  // carried over. Today the stamp becomes 2 AND stats.totals.interruptions is 0,
  // so migrateV1toV2 never runs again and blockedVisits/recipesChosen/siteBypasses
  // are orphaned on disk.
  const stamped = bg.store.schemaVersion === core.SCHEMA_VERSION;
  const carried = bg.store.stats && bg.store.stats.totals.interruptions === 7;
  assert.ok(!stamped || carried, `stamp=${bg.store.schemaVersion} interruptions=${bg.store.stats && bg.store.stats.totals.interruptions}`);
});

test("a fractional future schema version (3.5) is not rewritten down to 2 by migration", { todo: "breaker-10: storedVersion maps non-integer versions to 1" }, () => {
  const profile = { ...legacyProfile(), schemaVersion: 3.5 };
  const r = core.migrateState(profile);
  assert.equal(r.changed, false);
  assert.equal(r.state.schemaVersion, 3.5);
});

test("a fractional future schema version (3.5) is not rewritten down by onInstalled", { todo: "breaker-10: storedVersion maps non-integer versions to 1" }, async () => {
  const bg = loadBackground({ schemaVersion: 3.5, enabled: true, customSites: [{ domain: "a.com", enabled: true }] });
  await quiet(() => bg.listeners.installed({ reason: "update" }));
  assert.ok(bg.store.schemaVersion >= 3.5, `stamp is ${bg.store.schemaVersion}`);
});

test("v1 custom-site entries the migration cannot interpret are kept under legacy.customSites", { todo: "breaker-10: migrateV1toV2 drops uninterpretable customSites entries without a legacy copy" }, () => {
  const r = core.migrateState({ customSites: ["ok.com", { url: "https://lost.example" }, 12] });
  const kept = JSON.stringify(r.state.legacy || {});
  assert.ok(kept.includes("lost.example"), "entry { url: 'https://lost.example' } vanished with no legacy copy");
});
