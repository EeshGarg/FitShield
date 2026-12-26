"use strict";
/**
 * Breaker round 36 (a): install, upgrade, interrupted-migration and downgrade attacks
 * that rounds 10 and 18 did not cover.
 *
 * Guards assert invariants that hold today. Defects are `todo` tests: they fail
 * until the owning lane fixes them, and the runner reports them without failing
 * the suite. Remove the `todo` option when the fix lands.
 */

const test = require("node:test");
const assert = require("node:assert/strict");
const path = require("node:path");

const { loadBackground } = require("./helpers/background-harness.js");
const core = require(path.join(__dirname, "..", "extension", "fitshield-core.js"));

const SEED = 0x36a;
function prng(seed) {
  let s = seed >>> 0;
  return () => {
    s = (s + 0x6d2b79f5) >>> 0;
    let t = s;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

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

const legacyProfile = () => ({
  customSites: ["Pizza.COM"],
  scheduleEnabled: true,
  scheduleStart: "21:00",
  scheduleEnd: "06:00",
  timerSeconds: 120,
  siteBypasses: { "delivery-doordash-com": Date.now() + 3e6 },
  blockedVisits: 7,
  recipesChosen: 3,
  caloriesAvoided: 900,
  passDailyLimit: 3,
  enabled: true
});

// ---------------------------------------------------------------------------
// Guards
// ---------------------------------------------------------------------------

test(`guard: seeded fuzz of hostile v1 profiles never throws, drops a key, mutates input or migrates twice (seed ${SEED})`, () => {
  const R = prng(SEED);
  const pick = (a) => a[Math.floor(R() * a.length)];
  const junk = () =>
    pick([
      null, undefined, 0, -1, NaN, 1e9, "x", "", "  ", true, false, [], {}, [1, "a"], { a: 1 }, "2026-01-01",
      Infinity, "__proto__", { domain: 5 }, { domain: "A.com ", enabled: "false" }, "https://X.com/p", { domain: "a b" }
    ]);
  const keys = [
    "customSites", "scheduleEnabled", "scheduleStart", "scheduleEnd", "timerSeconds", "siteBypasses", "blockedVisits",
    "recipesChosen", "caloriesAvoided", "passDailyLimit", "dietPreference", "enabled", "deliverySitesEnabled",
    "schedule", "passes", "stats", "legacy", "frictionProfile", "recipeFavorites", "alternativeFavorites", "theme",
    "showEstimates"
  ];
  const resolveDomain = (d) => d === "doordash.com";
  const failures = [];

  for (let i = 0; i < 3000 && failures.length < 5; i += 1) {
    const state = {};
    keys.forEach((key) => {
      if (R() < 0.5) {
        state[key] =
          key === "customSites" && R() < 0.6
            ? Array.from({ length: Math.floor(R() * 4) }, junk)
            : key === "siteBypasses" && R() < 0.6
              ? { "delivery-doordash-com": pick([Date.now() + 1e6, "x", -5, null]), [pick(["a-b-c", "x", "", "__proto__"])]: Date.now() + 1e6 }
              : junk();
      }
    });
    if (R() < 0.3) state.schemaVersion = pick([1, undefined, "1", 0]);

    const before = JSON.stringify(state);
    let r;
    try {
      r = core.migrateState(state, { resolveDomain });
    } catch (error) {
      failures.push(`#${i} threw ${error.message}: ${before}`);
      continue;
    }
    if (JSON.stringify(state) !== before) failures.push(`#${i} mutated its input: ${before}`);
    else if (r.error) failures.push(`#${i} error ${r.error}: ${before}`);
    else {
      if (r.to !== core.SCHEMA_VERSION) failures.push(`#${i} ended at ${r.to}: ${before}`);
      Object.keys(state).forEach((k) => { if (!(k in r.state)) failures.push(`#${i} dropped key ${k}`); });
      const again = core.migrateState(r.state, { resolveDomain });
      if (again.changed || JSON.stringify(again.state) !== JSON.stringify(r.state)) failures.push(`#${i} not idempotent: ${before}`);
    }
  }

  assert.deepEqual(failures, [], `seed ${SEED}`);
  assert.equal(Object.prototype.hasOwnProperty.call(Object.prototype, "domain"), false);
});

test("guard: a profile migrated by one worker generation costs the next generation zero schema writes", async () => {
  const first = loadBackground(legacyProfile());
  await quiet(() => first.listeners.installed({ reason: "update" }));
  assert.equal(first.store.schemaVersion, core.SCHEMA_VERSION);

  const second = loadBackground(JSON.parse(JSON.stringify(first.store)));
  const realSet = second.context.chrome.storage.local.set;
  const writes = [];
  second.context.chrome.storage.local.set = async (obj) => { writes.push(Object.keys(obj)); return realSet(obj); };
  await quiet(() => second.context.queueRefreshBlockingState());
  await quiet(() => second.listeners.installed({ reason: "update" }));

  const touching = writes.filter((keys) => keys.includes("legacy"));
  assert.deepEqual(touching, [], "a re-run must not rewrite legacy");
  assert.equal(second.diag().migration, "up to date");
  assert.equal(second.store.stats.totals.interruptions, 7, "carried counters survive the second generation");
});

test("guard: a migration write that fails, user writes in the window, then a restart: nothing is lost", async () => {
  const bg = loadBackground(legacyProfile());
  const realSet = bg.context.chrome.storage.local.set;
  bg.context.chrome.storage.local.set = async (obj) => {
    if ("schemaVersion" in obj) throw new Error("QUOTA_BYTES exceeded");
    return realSet(obj);
  };
  await quiet(() => bg.listeners.installed({ reason: "update" }));
  assert.equal(bg.store.schemaVersion, undefined, "a failed migration must not stamp the profile");

  await quiet(() => bg.message({ type: "addCustomSite", domain: "new.example" }));
  await quiet(() => bg.message({ type: "recordInterruption" }));
  await quiet(() => bg.message({ type: "setPassLimits", passDailyLimit: 2 }));

  // Restart over the same bytes, with storage healthy again.
  const next = loadBackground(JSON.parse(JSON.stringify(bg.store)));
  await quiet(() => next.context.queueRefreshBlockingState());
  assert.equal(next.store.schemaVersion, core.SCHEMA_VERSION);
  assert.equal(next.store.stats.totals.interruptions, 8, "7 carried + 1 recorded in the window");
  assert.equal(next.store.stats.totals.alternativesSelected, 3);
  assert.deepEqual(
    next.store.customSites.map((s) => s.domain).sort(),
    ["new.example", "pizza.com"]
  );
  assert.equal(next.store.passDailyLimit, 2);
  assert.equal(next.store.legacy.caloriesAvoided, 900);
});

test("guard: onInstalled(update) racing five page writes, in either order, converges to one migrated profile with every write", async () => {
  for (const installedFirst of [true, false]) {
    const bg = loadBackground(legacyProfile());
    const run = [];
    if (installedFirst) run.push(bg.listeners.installed({ reason: "update" }));
    run.push(
      bg.message({ type: "recordInterruption" }),
      bg.message({ type: "addCustomSite", domain: "new.example" }),
      bg.message({ type: "setPassLimits", passDailyLimit: 2 }),
      bg.message({ type: "recordLeft" }),
      bg.message({ type: "setCustomSiteEnabled", domain: "pizza.com", enabled: false })
    );
    if (!installedFirst) run.push(bg.listeners.installed({ reason: "update" }));
    await quiet(() => Promise.all(run));

    const label = installedFirst ? "installed first" : "installed last";
    assert.equal(bg.store.schemaVersion, core.SCHEMA_VERSION, label);
    assert.equal(bg.store.stats.totals.interruptions, 8, label);
    assert.equal(bg.store.stats.totals.left, 1, label);
    assert.equal(bg.store.stats.totals.alternativesSelected, 3, label);
    assert.equal(
      JSON.stringify(bg.store.customSites),
      JSON.stringify([{ domain: "pizza.com", enabled: false }, { domain: "new.example", enabled: true }]),
      label
    );
    assert.equal(bg.store.passDailyLimit, 2, label);
    assert.equal(bg.store.passes.length, 1, label);
  }
});

test("guard: read-only worker traffic never rewrites a newer-schema profile", async () => {
  const future = {
    schemaVersion: 3,
    enabled: true,
    customSites: [{ domain: "a.com", enabled: true, note: "from the future" }],
    stats: { totals: { interruptions: 5, newCounter: 9 }, history: [{ day: "2026-01-01", interruptions: 1, extra: 7 }], futureStat: 1 },
    passes: [],
    newFeatureKey: { a: 1 }
  };
  const bg = loadBackground(JSON.parse(JSON.stringify(future)));
  await quiet(async () => {
    await bg.context.queueRefreshBlockingState();
    await bg.message({ type: "getBlockState" });
    await bg.listeners.installed({ reason: "update" });
  });
  const after = JSON.parse(JSON.stringify(bg.store));
  delete after.lastSeenVersion; // the What's New stamp is the one write an update legitimately makes
  assert.deepEqual(after, future);
});

// ---------------------------------------------------------------------------
// Defects
// ---------------------------------------------------------------------------

test(
  "DEFECT (medium, privacy-security-engineer, extension/background.js recordEvent/addCustomSite/setCustomSiteEnabled via readSettings normalisation): a write handler on a newer-schema profile strips the fields this build does not know",
  { todo: "downgrade: writes drop unknown stats.totals/history/customSites fields of a schemaVersion>2 profile; onInstalled promises 'not ours to rewrite'" },
  async () => {
    // Repro: store {schemaVersion:3, customSites:[{domain:"a.com",enabled:true,note:"x"}],
    //   stats:{totals:{interruptions:5,newCounter:9},history:[{day,interruptions:1,extra:7}]}}
    // then send recordInterruption and addCustomSite.
    // Expected: newCounter, history[].extra and customSites[].note survive.
    // Actual: the rewritten stats/customSites keep only the keys this build knows.
    const bg = loadBackground({
      schemaVersion: 3,
      enabled: true,
      customSites: [{ domain: "a.com", enabled: true, note: "from the future" }],
      stats: { totals: { interruptions: 5, newCounter: 9 }, history: [{ day: "2026-01-01", interruptions: 1, extra: 7 }] }
    });
    await quiet(async () => {
      await bg.message({ type: "recordInterruption" });
      await bg.message({ type: "addCustomSite", domain: "b.com" });
    });
    assert.equal(bg.store.schemaVersion, 3);
    assert.equal(bg.store.stats.totals.newCounter, 9, "unknown counter dropped");
    assert.equal(bg.store.stats.history[0].extra, 7, "unknown history field dropped");
    assert.equal(bg.store.customSites[0].note, "from the future", "unknown custom-site field dropped");
  }
);

test(
  "DEFECT (low, privacy-security-engineer, extension/fitshield-core.js storedVersion ~line 2430): a non-numeric schema stamp that coerces to a number masks an unmigrated legacy profile",
  { todo: "storedVersion coerces strings and arrays with Number(): \"0x10\", \" 7 \", \"1e3\", [5] read as future versions, so migration is skipped and legacy counters never carry over" },
  () => {
    // Repro: core.migrateState({ schemaVersion: "0x10", blockedVisits: 4 }) -> changed:false, to:16.
    // Expected: only a finite number is a version (r10 says junk stamps are treated as v1), so the
    // legacy counters migrate. Actual: the profile is treated as written by a future build.
    const misread = ["0x10", " 7 ", "1e3", [5]].filter((v) => {
      const r = core.migrateState({ schemaVersion: v, blockedVisits: 4 });
      return !(r.state.stats && r.state.stats.totals.interruptions === 4);
    });
    assert.deepEqual(misread.map((v) => JSON.stringify(v)), []);
  }
);
