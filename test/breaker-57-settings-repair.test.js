"use strict";

// Breaker round 57. A write refused during an install or update leaves settings
// unsaved; a later start or a woken worker repairs them. The repair may only
// fill what is absent (plus the refused-custom-site move) and must never stand
// between the user and the blocking rules.

const test = require("node:test");
const assert = require("node:assert/strict");

const core = require("../extension/fitshield-core.js");
const { loadBackground } = require("./helpers/background-harness.js");

const SEEDED = [
  core.SCHEMA_KEY,
  "enabled",
  "timerSeconds",
  "passDurationMinutes",
  "frictionProfile",
  "schedule",
  "deliverySitesEnabled",
  "fastFoodSitesEnabled",
  "customSitesEnabled",
  "disabledDeliverySiteKeys",
  "disabledFastFoodSiteKeys",
  "customSites",
  "enabledCountries",
  "enabledCategories",
  "quickAccessCountries",
  "quickAccessCategories",
  "pantry",
  "equipment",
  "dietPreference"
];

const clone = (value) => JSON.parse(JSON.stringify(value));
const settle = (bg) => bg.evalIn("refreshChain").catch(() => {});

/** Record every set() call; `refuse(payload)` true makes that call fail. */
function tapWrites(bg) {
  const local = bg.context.chrome.storage.local;
  const real = local.set;
  const tap = { calls: [], accepted: [], refuse: () => false };
  local.set = async (payload) => {
    tap.calls.push(Object.keys(payload));
    if (tap.refuse(payload)) throw new Error("QUOTA_BYTES quota exceeded");
    tap.accepted.push(Object.keys(payload));
    return real(payload);
  };
  return tap;
}

async function quietly(task) {
  const realError = console.error;
  console.error = () => {};
  try {
    return await task();
  } finally {
    console.error = realError;
  }
}

async function getBlockState(bg) {
  const reply = await bg.message({ type: "getBlockState" });
  assert.equal(reply.ok, true, JSON.stringify(reply));
  await settle(bg);
  return reply;
}

async function startup(bg) {
  await bg.listeners.startup();
  await settle(bg);
}

const sparseProfile = () => ({
  [core.SCHEMA_KEY]: core.SCHEMA_VERSION,
  lastSeenVersion: "0.40",
  customSites: [{ domain: "kept.example" }, { domain: "192.168.1.20" }]
});

/** What a healthy update leaves behind for the same profile. */
async function healthyStore() {
  const bg = loadBackground(sparseProfile());
  await bg.listeners.installed({ reason: "update" });
  await settle(bg);
  return bg.store;
}

function assertHealed(store, healthy) {
  for (const key of SEEDED) {
    assert.deepEqual(clone(store[key] ?? null), clone(healthy[key] ?? null), `${key} was not repaired`);
    assert.ok(store[key] !== undefined, `${key} is still missing`);
  }
  assert.deepEqual(clone(store.legacy), clone(healthy.legacy));
  assert.ok(JSON.stringify(store.legacy.customSites).includes("192.168.1.20"));
  assert.ok(!JSON.stringify(store.customSites).includes("192.168.1.20"));
}

test("writes refused during an update are repaired by the next getBlockState in the same worker", async () => {
  const healthy = await healthyStore();
  const bg = loadBackground(sparseProfile());
  const tap = tapWrites(bg);
  tap.refuse = () => true;

  await quietly(async () => {
    await bg.listeners.installed({ reason: "update" });
    await settle(bg);
    // Still refused: the failed repair must not be remembered as done.
    await getBlockState(bg);
  });
  assert.equal(bg.store.enabled, undefined, "premise: nothing could be written");
  assert.equal(bg.store.legacy, undefined);

  tap.refuse = () => false;
  await getBlockState(bg);

  assertHealed(bg.store, healthy);
});

test("a woken worker that gets no onStartup repairs on its first getBlockState", async () => {
  const healthy = await healthyStore();
  const bg = loadBackground(sparseProfile());

  await getBlockState(bg);

  assertHealed(bg.store, healthy);
});

// Valid but non-canonical values: rewriting any of them would change its bytes.
function fullProfile() {
  const now = Date.now();
  return {
    [core.SCHEMA_KEY]: core.SCHEMA_VERSION,
    enabled: false,
    timerSeconds: "45",
    passDurationMinutes: "20",
    frictionProfile: "custom-from-somewhere",
    schedule: { mode: "windows", windows: [{ days: [2, 1], start: "11:00", end: "14:00" }], note: "lunch" },
    deliverySitesEnabled: false,
    fastFoodSitesEnabled: false,
    customSitesEnabled: false,
    disabledDeliverySiteKeys: ["b-key", "a-key", "a-key"],
    disabledFastFoodSiteKeys: ["z-key", "z-key"],
    customSites: [{ domain: "Kept.Example", note: "mine" }],
    passes: [{ scope: "site", key: "kept.example", createdAt: now, expiresAt: now + 600000, note: "mine" }],
    enabledCountries: ["us", "us", "ca"],
    enabledCategories: ["pizza", "pizza"],
    quickAccessCountries: ["us", "us"],
    quickAccessCategories: ["burgers", "burgers"],
    pantry: ["eggs", "eggs", "Rice "],
    equipment: ["oven", "oven"],
    dietPreference: "something-newer",
    stats: { totals: { blocked: 7 }, extra: "mine" }
  };
}

test("repair leaves every stored value byte-identical", async () => {
  // All present, then all but one, so the second run provably writes something.
  for (const absent of [null, "equipment"]) {
    const profile = fullProfile();
    if (absent) delete profile[absent];
    const before = {};
    Object.keys(profile).forEach((key) => { before[key] = JSON.stringify(profile[key]); });

    const bg = loadBackground(profile);
    await getBlockState(bg);

    for (const key of Object.keys(before)) {
      assert.equal(JSON.stringify(bg.store[key]), before[key], `${key} was rewritten (absent: ${absent})`);
    }
    if (absent) assert.ok(Array.isArray(bg.store[absent]), `premise: ${absent} was repaired`);
  }
});

test("after a successful repair, later wakes and startups write nothing", async () => {
  const bg = loadBackground(sparseProfile());
  const first = tapWrites(bg);
  await startup(bg);
  await getBlockState(bg);
  assert.ok(first.calls.length > 0, "premise: the repair wrote");

  const done = first.calls.length;
  await startup(bg);
  await getBlockState(bg);
  assert.deepEqual(first.calls.slice(done), [], "same worker");

  const second = loadBackground(bg.store);
  const tap = tapWrites(second);
  await getBlockState(second);
  await startup(second);
  await getBlockState(second);
  assert.deepEqual(tap.calls, [], "new worker");
});

test("a newer-schema profile is not repaired", async () => {
  const profile = {
    [core.SCHEMA_KEY]: core.SCHEMA_VERSION + 1,
    customSites: [{ domain: "kept.example" }, { domain: "192.168.1.20" }],
    passes: [],
    fromTheFuture: { a: 1 }
  };
  const before = clone(profile);
  const bg = loadBackground(profile);
  const tap = tapWrites(bg);

  await startup(bg);
  await getBlockState(bg);

  assert.deepEqual(tap.calls, []);
  assert.deepEqual(clone(bg.store), before);
});

const unmigrated = () => ({ enabled: true, timerSeconds: 30, blockedAttempts: 12, passes: [] });

test("a profile whose migration cannot be saved is not repaired", async () => {
  const bg = loadBackground(unmigrated());
  const tap = tapWrites(bg);
  // Only the migration carries stats; everything else would be accepted.
  tap.refuse = (payload) => "stats" in payload;

  await quietly(() => getBlockState(bg));

  assert.ok(tap.calls.length > 0, "premise: the migration tried to write");
  assert.deepEqual(tap.accepted, []);
  assert.deepEqual(clone(bg.store), unmigrated());

  // Once it can be saved, the same worker migrates and then repairs.
  tap.refuse = () => false;
  await getBlockState(bg);
  assert.equal(bg.store[core.SCHEMA_KEY], core.SCHEMA_VERSION);
  assert.ok(bg.store.stats, "the migrated counters were saved");
  assert.ok(Array.isArray(bg.store.pantry), "the repair ran after the migration");
});

test("a profile whose migration failed is not repaired", async () => {
  const bg = loadBackground(unmigrated());
  bg.evalIn(
    'FitShieldCore = { ...FitShieldCore, migrateState: (state) => ({ state, from: 1, to: 1, changed: false, notes: [], error: "boom" }) }'
  );
  const tap = tapWrites(bg);

  await quietly(() => getBlockState(bg));

  assert.deepEqual(tap.calls, []);
  assert.deepEqual(clone(bg.store), unmigrated());
});

test("rules are installed while settings writes are still refused", async () => {
  const wakes = {
    startup,
    update: async (bg) => {
      await bg.listeners.installed({ reason: "update" });
      await settle(bg);
    }
  };
  for (const [name, wake] of Object.entries(wakes)) {
    const bg = loadBackground(sparseProfile());
    tapWrites(bg).refuse = () => true;

    await quietly(() => wake(bg));

    assert.ok(bg.rules().length > 0, `${name}: no rules installed`);
    assert.ok(JSON.stringify(bg.rules()).includes("kept.example"), `${name}: the custom site has no rule`);
  }
});

test("repair creates neither stats nor passes", async () => {
  const bg = loadBackground(sparseProfile());
  const tap = tapWrites(bg);

  await getBlockState(bg);

  assert.ok(tap.calls.length > 0, "premise: the repair wrote");
  assert.deepEqual(tap.calls.flat().filter((key) => key === "stats" || key === "passes"), []);
  assert.equal(bg.store.stats, undefined);
  assert.equal(bg.store.passes, undefined);
});

test("a settings write that never settles does not delay the startup rule refresh", async () => {
  const bg = loadBackground(sparseProfile());
  const tap = tapWrites(bg);
  const local = bg.context.chrome.storage.local;
  const tapped = local.set;
  let hung = 0;
  let release;
  const pending = new Promise((resolve) => { release = resolve; });
  // Only the repair writes the timer; every other write goes through.
  local.set = (payload) => ("timerSeconds" in payload ? ((hung += 1), pending) : tapped(payload));

  try {
    bg.listeners.startup();
    for (let i = 0; i < 500 && bg.rules().length === 0; i += 1) await new Promise((done) => setTimeout(done, 10));

    assert.ok(bg.rules().length > 0, "no rules installed");
    assert.equal(hung, 1, "premise: the repair write is still pending");
    assert.ok(!tap.accepted.flat().includes("timerSeconds"));
  } finally {
    release();
    await settle(bg);
  }
});
