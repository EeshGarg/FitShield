"use strict";
/**
 * Install / upgrade / reload / reinstall lifecycle, driven against the real
 * background worker (node harness; no browser is launched).
 *
 * Complements resilience.test.js (basic install/update/newer-profile) and
 * core-schema.test.js (pure migrateState) by covering what they do not:
 * onInstalled reasons other than install/update, a replayed install over
 * existing data, a realistic pre-0.55 profile run through the WORKER, worker
 * reload with the same storage, stale dynamic rules replaced after an update,
 * alarms rebuilt, and hostile values in an upgraded profile.
 */

const test = require("node:test");
const assert = require("node:assert/strict");

const core = require("../extension/fitshield-core.js");
const { loadBackground } = require("./helpers/background-harness.js");

const SCHEMA_KEY = core.SCHEMA_KEY;
const clone = (v) => (v === undefined ? v : JSON.parse(JSON.stringify(v)));
// The worker runs in a vm realm, so its arrays/objects have foreign prototypes;
// compare by value across the realm boundary.
const deepEqual = (a, b, m) => assert.deepStrictEqual(clone(a), clone(b), m);
const tabsOpened = (bg) => bg.createdTabs().map((t) => String(t && t.url));
const opened = (bg, page) => tabsOpened(bg).filter((u) => u.includes(page)).length;

// A realistic pre-0.55 (schema v1, unstamped) profile.
function legacyProfile() {
  return {
    enabled: true,
    timerSeconds: 45,
    passDurationMinutes: 7,
    scheduleEnabled: false, // a live window would make rule assertions depend on the clock
    scheduleStart: "19:30",
    scheduleEnd: "02:00",
    deliverySitesEnabled: true,
    fastFoodSitesEnabled: false,
    customSitesEnabled: true,
    disabledDeliverySiteKeys: ["delivery-ubereats-com"],
    disabledFastFoodSiteKeys: [],
    customSites: ["pizzaplace.example", { domain: "Wings.example", enabled: false }],
    siteBypasses: { "delivery-doordash-com": Date.now() + 10 * 60 * 1000 },
    enabledCountries: ["US", "CA"],
    enabledCategories: ["pizza"],
    blockedVisits: 137,
    caloriesAvoided: 8200,
    recipesChosen: 19,
    currency: "USD",
    themeMode: "dark",
    uiLanguage: "de",
    futureUnknownKey: { keep: "me" },
    lastSeenVersion: "0.54"
  };
}

// ---------------------------------------------------------------------------
// onInstalled reasons
// ---------------------------------------------------------------------------

for (const reason of ["chrome_update", "browser_update", "shared_module_update"]) {
  test(`onInstalled reason "${reason}" is a quiet refresh: no onboarding, no release note, data kept`, async () => {
    const bg = loadBackground({ ...legacyProfile(), lastSeenVersion: "0.40" });
    await bg.listeners.installed({ reason });

    assert.equal(opened(bg, "welcome.html"), 0, "a browser update is never onboarding");
    assert.equal(opened(bg, "whats-new.html"), 0, "a browser update is not an extension release");
    assert.equal(bg.store.lastSeenVersion, "0.40", "the release-note marker must not advance without showing the note");
    assert.equal(bg.store[SCHEMA_KEY], core.SCHEMA_VERSION, "schema is still brought forward");
    assert.equal(bg.store.timerSeconds, 45);
    assert.ok(bg.rules().length > 0, "rules are rebuilt");
  });
}

test("onInstalled with no details, or an unknown reason, does not throw and keeps blocking", async () => {
  for (const details of [undefined, null, {}, { reason: "something_new" }, { reason: 7 }]) {
    const bg = loadBackground({ timerSeconds: 30 });
    await bg.listeners.installed(details);
    assert.equal(bg.store.timerSeconds, 30);
    assert.equal(opened(bg, "welcome.html") + opened(bg, "whats-new.html"), 0);
    assert.ok(bg.rules().length > 0);
  }
});

// ---------------------------------------------------------------------------
// First install seeds exactly once
// ---------------------------------------------------------------------------

test("first install seeds defaults; a replayed install changes nothing in storage", async () => {
  const bg = loadBackground({});
  await bg.listeners.installed({ reason: "install" });
  const seeded = clone(bg.store);

  assert.equal(seeded.enabled, true, "a new user is protected by default");
  assert.ok(Array.isArray(seeded.customSites));
  assert.ok(seeded.stats && typeof seeded.stats === "object");
  assert.equal(opened(bg, "welcome.html"), 1);

  await bg.listeners.installed({ reason: "install" });
  deepEqual(bg.store, seeded, "seeding is idempotent");
});

test("an install event over existing data (profile restored / sync) never overwrites the user's choices", async () => {
  const existing = {
    [SCHEMA_KEY]: core.SCHEMA_VERSION,
    enabled: false,
    timerSeconds: 90,
    passDurationMinutes: 3,
    customSites: [{ domain: "mine.example", enabled: true }],
    enabledCountries: ["GB"],
    uiLanguage: "fr",
    lastSeenVersion: "0.30"
  };
  const bg = loadBackground(clone(existing));
  await bg.listeners.installed({ reason: "install" });

  assert.equal(bg.store.enabled, false, "a user who turned FitShield off stays off");
  assert.equal(bg.store.timerSeconds, 90);
  assert.equal(bg.store.passDurationMinutes, 3);
  deepEqual(bg.store.customSites, existing.customSites);
  deepEqual(bg.store.enabledCountries, ["GB"]);
  assert.equal(bg.store.uiLanguage, "fr", "keys outside the seeded set survive");
});

test("uninstall then reinstall is a clean first run: fresh defaults, onboarding, no resurrected data", async () => {
  const first = loadBackground(legacyProfile());
  await first.listeners.installed({ reason: "update" });
  assert.equal(first.store.timerSeconds, 45);

  // Uninstall wipes extension storage; reinstall starts from nothing.
  const second = loadBackground({});
  await second.listeners.installed({ reason: "install" });

  assert.notEqual(second.store.timerSeconds, 45);
  assert.equal(second.store.futureUnknownKey, undefined);
  assert.equal(second.store.blockedVisits, undefined);
  assert.equal(opened(second, "welcome.html"), 1);
  assert.equal(second.store.lastSeenVersion, "0.55");
});

// ---------------------------------------------------------------------------
// Upgrade from an older stored schema, through the worker
// ---------------------------------------------------------------------------

test("a realistic v1 profile upgrades through the worker with nothing the user can see lost", async () => {
  const before = legacyProfile();
  before.scheduleEnabled = true; // schedule keys must carry over; rules are not asserted here
  const bg = loadBackground(clone(before));
  await bg.listeners.installed({ reason: "update" });
  const s = bg.store;

  assert.equal(s[SCHEMA_KEY], core.SCHEMA_VERSION);
  assert.equal(s.timerSeconds, 45);
  assert.equal(s.passDurationMinutes, 7);
  assert.equal(s.fastFoodSitesEnabled, false);
  deepEqual(s.disabledDeliverySiteKeys, ["delivery-ubereats-com"]);
  deepEqual(s.enabledCountries, ["US", "CA"]);
  deepEqual(s.enabledCategories, ["pizza"]);
  assert.equal(s.uiLanguage, "de");
  assert.equal(s.themeMode, "dark");
  assert.equal(s.currency, "USD");
  deepEqual(s.futureUnknownKey, { keep: "me" }, "unknown keys are carried, not dropped");

  // Bare-string custom sites become records; the disabled flag survives.
  const domains = s.customSites.map((c) => [c.domain, c.enabled]);
  deepEqual(domains, [["pizzaplace.example", true], ["wings.example", false]]);

  // Counters the user watched grow are translated, originals retained.
  assert.equal(s.stats.totals.interruptions, 137);
  assert.equal(s.stats.totals.alternativesSelected, 19);
  assert.equal(s.blockedVisits, 137);
  assert.equal(s.legacy.caloriesAvoided, 8200);

  // The flat schedule is understood as a structured one, flat keys left for older builds.
  assert.ok(s.schedule && typeof s.schedule === "object");
  assert.equal(s.scheduleStart, "19:30");

  // An unexpired per-site pass is carried across, scoped to a real domain.
  assert.ok(Array.isArray(s.passes));
  const pass = s.passes.find((p) => p.target === "doordash.com");
  assert.ok(pass, `the live DoorDash pass must survive, got ${JSON.stringify(s.passes)}`);
  assert.ok(pass.expiresAt > Date.now());
  assert.ok(s.legacy.siteBypasses["delivery-doordash-com"], "original bypass map is kept");

  assert.equal(bg.evalIn("FS_DIAG.migration").includes("migrated schema 1 -> 2"), true);
});

test("an explicit schemaVersion 1 stamp and a missing stamp migrate identically", async () => {
  const base = legacyProfile();
  const a = loadBackground(clone(base));
  const b = loadBackground({ ...clone(base), [SCHEMA_KEY]: 1 });
  await a.listeners.installed({ reason: "update" });
  await b.listeners.installed({ reason: "update" });
  const strip = (st) => { const o = clone(st); delete o.clockHighWater; /* volatile wall-clock timestamp, differs per run */ o.passes.forEach((p) => { delete p.createdAt; delete p.maxDurationMs; delete p.expiresAt; }); return o; };
  deepEqual(strip(a.store), strip(b.store));
});

test("upgrading twice (update replayed, then worker restart) is a no-op the second time", async () => {
  const bg = loadBackground(clone(legacyProfile()));
  await bg.listeners.installed({ reason: "update" });
  const once = clone(bg.store);

  await bg.listeners.installed({ reason: "update" });
  deepEqual(bg.store, once);

  const reloaded = loadBackground(clone(bg.store));
  await reloaded.listeners.installed({ reason: "update" });
  deepEqual(reloaded.store, once);
  assert.equal(opened(bg, "whats-new.html"), 1, "release note shown once across replays");
});

test("a very old profile with no lastSeenVersion still gets the release note exactly once", async () => {
  const p = legacyProfile();
  delete p.lastSeenVersion;
  const bg = loadBackground(p);
  await bg.listeners.installed({ reason: "update" });
  await bg.listeners.installed({ reason: "update" });
  assert.equal(opened(bg, "whats-new.html"), 1);
  assert.equal(bg.store.lastSeenVersion, "0.55");
});

test("an expired legacy bypass is dropped on upgrade, not turned into a live pass", async () => {
  const p = legacyProfile();
  p.siteBypasses = { "delivery-doordash-com": Date.now() - 60000 };
  const bg = loadBackground(p);
  await bg.listeners.installed({ reason: "update" });
  deepEqual(bg.store.passes, []);
});

// ---------------------------------------------------------------------------
// Worker reload: data survives, rules and alarms are rebuilt
// ---------------------------------------------------------------------------

test("a worker reload with the same storage preserves every user key and rebuilds identical rules", async () => {
  const a = loadBackground(clone(legacyProfile()));
  await a.listeners.installed({ reason: "update" });
  const rulesA = clone(a.rules());
  const stored = clone(a.store);

  // New worker, same profile; only the startup path runs (no onInstalled).
  const b = loadBackground(clone(stored));
  await b.listeners.startup();
  await b.evalIn("refreshChain").catch(() => {});
  await b.context.queueRefreshBlockingState();

  for (const key of Object.keys(stored)) {
    deepEqual(b.store[key], stored[key], `key "${key}" changed across a worker reload`);
  }
  // The redirect carries a per-worker session token (&k=...); everything else must match.
  const untokened = (rules) => JSON.parse(JSON.stringify(rules).replace(/&k=[0-9a-f]+/g, ""));
  deepEqual(untokened(b.rules()), untokened(rulesA), "rules are rebuilt from storage identically");
});

test("an active pass keeps its expiry alarm after a worker reload", async () => {
  const expiresAt = Date.now() + 20 * 60 * 1000;
  const profile = {
    [SCHEMA_KEY]: core.SCHEMA_VERSION,
    passes: [{
      id: "p1", preset: "custom", scope: "site", target: "doordash.com",
      createdAt: Date.now(), expiresAt, maxDurationMs: 20 * 60 * 1000, tabId: null
    }]
  };
  const bg = loadBackground(clone(profile));
  await bg.listeners.startup();
  await bg.context.queueRefreshBlockingState();

  deepEqual(bg.store.passes.map((p) => p.id), ["p1"], "the pass survives a reload");
  const alarm = Object.values(bg.alarms()).find((a) => a && a.when);
  assert.ok(alarm, `a pass-expiry alarm must be re-armed, alarms: ${JSON.stringify(bg.alarms())}`);
  assert.ok(Math.abs(alarm.when - expiresAt) < 2000);
});

test("stale dynamic rules from the previous version are replaced after an update", async () => {
  const bg = loadBackground(clone(legacyProfile()));
  const stale = [{ id: 987654, priority: 1, action: { type: "block" }, condition: { urlFilter: "stale.example" } }];
  bg.context.chrome.declarativeNetRequest._rules = stale;

  await bg.listeners.installed({ reason: "update" });

  assert.ok(bg.rules().length > 0);
  assert.ok(!bg.rules().some((r) => r.id === 987654), "a rule from the old build must not linger");
  const last = bg.updateCalls().at(-1);
  assert.ok(last.removeRuleIds.includes(987654), "the old rule id is explicitly removed");
});

test("a user who disabled FitShield stays disabled across update and reload (no rules)", async () => {
  const bg = loadBackground({ [SCHEMA_KEY]: core.SCHEMA_VERSION, enabled: false });
  bg.context.chrome.declarativeNetRequest._rules = [{ id: 5, priority: 1, action: { type: "block" }, condition: { urlFilter: "x" } }];
  await bg.listeners.installed({ reason: "update" });
  assert.equal(bg.store.enabled, false);
  assert.equal(bg.rules().length, 0, "disabled means no rules, including none left over from before");

  const again = loadBackground(clone(bg.store));
  await again.listeners.startup();
  await again.context.queueRefreshBlockingState();
  assert.equal(again.store.enabled, false);
  assert.equal(again.rules().length, 0);
});

// ---------------------------------------------------------------------------
// Hostile values in an upgraded profile
// ---------------------------------------------------------------------------

test("an upgrade over a profile with wrong-typed values neither throws nor stops blocking", async () => {
  const hostile = {
    [SCHEMA_KEY]: "banana",
    enabled: "yes",
    timerSeconds: "abc",
    passDurationMinutes: { x: 1 },
    customSites: "not-an-array",
    passes: "nope",
    siteBypasses: [1, 2, 3],
    stats: 42,
    enabledCountries: null,
    schedule: ["bad"],
    lastSeenVersion: 12
  };
  for (const reason of ["update", "install", "chrome_update"]) {
    const bg = loadBackground(clone(hostile));
    await bg.listeners.installed({ reason });
    assert.ok(bg.rules().length > 0, `${reason}: must still block`);
    const settings = core.readSettings(bg.store);
    assert.ok(Number.isFinite(settings.timerSeconds) && settings.timerSeconds > 0);
    assert.ok(Array.isArray(settings.customSites));
    assert.ok(Array.isArray(settings.passes));
  }
});

test("a storage read that fails during an update does not wipe the profile", async () => {
  const profile = { ...clone(legacyProfile()) };
  let fail = false;
  const bg = loadBackground(clone(profile), { onStorageGet: () => { if (fail) throw new Error("profile unreadable"); } });
  fail = true;
  await bg.listeners.installed({ reason: "update" });
  fail = false;

  assert.equal(bg.store.timerSeconds, 45, "an unreadable profile must not be overwritten with defaults");
  deepEqual(bg.store.customSites, profile.customSites, "custom sites untouched");
});
