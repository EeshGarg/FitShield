"use strict";

// Breaker round 62. The onInstalled seed wrote readSettings' normalised values
// over stored ones. readSettings caps and drops on READ (quick access at 100,
// enabled lists at 500, disabled keys at 5000, unknown chips, extra recipes), so
// an update permanently cut a longer stored value. The seed only fills absent
// keys; what it must move (refused custom sites) it moves without loss.

const test = require("node:test");
const assert = require("node:assert/strict");

const { loadBackground } = require("./helpers/background-harness.js");
const Core = require("../extension/fitshield-core.js");

const names = (prefix, n) => Array.from({ length: n }, (_, i) => `${prefix}-${i}`);
const recipe = (i) => ({ id: `c${i}`, name: `Dish ${i}`, title: `Dish ${i}`, steps: ["cook"] });

// Every setting the seed touches, each holding more than, or other than, what a
// read would give back.
const stored = () => ({
  enabled: "yes",
  timerSeconds: "100000",
  passDurationMinutes: 100000,
  frictionProfile: "bespoke",
  schedule: { mode: "windows", windows: [{ days: [1], start: "09:00", end: "10:00", label: "lunch" }] },
  deliverySitesEnabled: 0,
  fastFoodSitesEnabled: null,
  customSitesEnabled: "false",
  disabledDeliverySiteKeys: names("d", 5100),
  disabledFastFoodSiteKeys: [...names("f", 3), "f-0"],
  enabledCountries: names("country", 520),
  enabledCategories: names("category", 520),
  quickAccessCountries: names("country", 120),
  quickAccessCategories: names("category", 120),
  customSites: ["one.example", { domain: "two.example", note: "mine" }],
  pantry: ["rice", "something this build does not know"],
  equipment: ["sous-vide"],
  dietPreference: "keto",
  avoidAllergens: ["celery-of-the-future"],
  customAlternatives: Array.from({ length: Core.CUSTOM_LIMITS.total + 5 }, (_, i) => recipe(i)),
  stats: { totals: { interruptions: 4, somethingElse: 2 }, history: [] },
  passes: []
});

async function after(event, initial) {
  const bg = loadBackground(initial);
  if (event === "update") await bg.listeners.installed({ reason: "update" });
  else await bg.listeners.startup();
  await bg.evalIn("repairSettings()");
  await bg.evalIn("serialised(() => {})");
  return bg;
}

const changed = (bg, before) =>
  Object.keys(before).filter((key) => key !== "schemaVersion" && JSON.stringify(bg.store[key]) !== JSON.stringify(before[key]));

test("an update loses none of 120 pinned countries", { timeout: 30000 }, async () => {
  const bg = await after("update", { schemaVersion: Core.SCHEMA_VERSION, quickAccessCountries: names("country", 120) });
  assert.equal(bg.store.quickAccessCountries.length, 120);
});

for (const event of ["update", "startup"]) {
  test(`${event}: no stored setting is rewritten`, { timeout: 30000 }, async () => {
    const bg = await after(event, { schemaVersion: Core.SCHEMA_VERSION, ...stored() });
    assert.deepEqual(changed(bg, stored()), []);
  });
}

test("a migrating update keeps the long lists whole", { timeout: 30000 }, async () => {
  const bg = await after("update", stored()); // no schema stamp: a pre-0.55 profile
  assert.equal(bg.store.schemaVersion, Core.SCHEMA_VERSION);
  for (const key of ["quickAccessCountries", "quickAccessCategories", "enabledCountries", "enabledCategories", "disabledDeliverySiteKeys"]) {
    assert.equal(bg.store[key].length, stored()[key].length, key);
  }
  assert.equal(bg.store.customAlternatives.length, stored().customAlternatives.length);
});

test("custom sites past the cap are moved aside, not dropped", { timeout: 30000 }, async () => {
  const sites = names("site", Core.MAX_CUSTOM_SITES + 5).map((name) => ({ domain: `${name}.example` }));
  const bg = await after("update", { schemaVersion: Core.SCHEMA_VERSION, customSites: sites });
  const kept = bg.store.customSites.length;
  const aside = (bg.store.legacy && bg.store.legacy.customSites) || [];

  assert.equal(kept + aside.length, sites.length);
});

test("a fresh install still gets every default", { timeout: 30000 }, async () => {
  const bg = loadBackground({});
  await bg.listeners.installed({ reason: "install" });
  await bg.evalIn("serialised(() => {})");

  for (const key of ["enabled", "timerSeconds", "schedule", "quickAccessCountries", "stats", "passes"]) {
    assert.notEqual(bg.store[key], undefined, key);
  }
  assert.equal(bg.store.schemaVersion, Core.SCHEMA_VERSION);
});
