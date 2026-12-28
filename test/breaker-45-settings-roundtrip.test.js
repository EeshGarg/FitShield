"use strict";
/**
 * Breaker round 45: every value the product itself writes must survive
 * export -> import into a fresh profile.
 */

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");

const { renderSettings, waitFor } = require("./helpers/settings-dom.js");
const ext = (file) => require(path.join(__dirname, "..", "extension", file));
const core = ext("fitshield-core.js");
const currency = ext("currency.js");
const backup = ext("backup.js");

function profileMock(store) {
  return {
    runtime: { getManifest: () => ({ version: "1.0.1" }) },
    storage: {
      local: {
        get: async (keys) => {
          if (keys === null || keys === undefined) return { ...store };
          const out = {};
          (Array.isArray(keys) ? keys : [keys]).forEach((k) => { if (k in store) out[k] = store[k]; });
          return out;
        },
        set: async (obj) => { Object.assign(store, structuredClone(obj)); },
        remove: async (keys) => { (Array.isArray(keys) ? keys : [keys]).forEach((k) => delete store[k]); }
      }
    }
  };
}

async function roundTrip(source) {
  const fresh = {};
  try {
    global.chrome = profileMock(source);
    const text = JSON.stringify(await backup.collectBackup());
    global.chrome = profileMock(fresh);
    const result = await backup.importFromTextDetailed(text);
    return { fresh, result };
  } finally {
    delete global.chrome;
  }
}

test("a Persian profile's seeded meal cost survives export and import", async () => {
  const source = { uiLanguage: "fa" };
  const page = renderSettings(source, undefined);
  assert.ok(await waitFor(() => source.avgMealCost !== undefined), "Settings seeded a meal cost");
  assert.ok(page);
  assert.equal(source.avgMealCost, currency.defaultCost("IRR"));

  const { fresh, result } = await roundTrip(source);
  assert.deepEqual(result.notCarried, []);
  assert.equal(fresh.avgMealCost, source.avgMealCost);
});

test("Android's import bound holds every default meal cost the product seeds", () => {
  const schema = fs.readFileSync(
    path.join(__dirname, "..", "android", "app", "src", "main", "java", "com", "usha", "fitshield", "SettingsSchema.kt"),
    "utf8"
  );
  const bound = Number(/"avgMealCost" to number\(0\.0, ([\d_.]+)\)/.exec(schema)[1].replace(/_/g, ""));
  const over = currency.currencyCodes().filter((code) => currency.defaultCost(code) > bound);
  assert.deepEqual(over, [], `SettingsSchema clamps these to ${bound}`);
});

test("guard: every currency, friction profile and schedule preset round-trips", async () => {
  for (const code of currency.currencyCodes()) {
    const cost = Math.min(currency.defaultCost(code), 1e6);
    const { fresh, result } = await roundTrip({ currency: code, avgMealCost: cost, mealStatsCustomized: true });
    assert.deepEqual(result.notCarried, [], code);
    assert.equal(fresh.currency, code);
    assert.equal(fresh.avgMealCost, cost, code);
  }
  for (const id of core.FRICTION_PROFILE_IDS) {
    const values = core.frictionProfileValues(id);
    const { fresh, result } = await roundTrip(values);
    assert.deepEqual(result.notCarried, [], id);
    for (const key of Object.keys(values)) assert.deepEqual(fresh[key], values[key], `${id}.${key}`);
  }
  for (const id of core.SCHEDULE_PRESET_IDS) {
    const schedule = core.normalizeSchedule(core.schedulePresetValues(id));
    const { fresh, result } = await roundTrip({ schedule });
    assert.deepEqual(result.notCarried, [], id);
    assert.deepEqual(fresh.schedule, schedule, id);
  }
});

test("guard: a full profile of page-written surfaces round-trips unchanged", async () => {
  const source = {
    schemaVersion: 2, enabled: false, askIntent: false, repeatFrictionEnabled: false,
    deliverySitesEnabled: false, fastFoodSitesEnabled: false, customSitesEnabled: false,
    timerSeconds: 45, passDurationMinutes: 15, repeatExtraSeconds: 30,
    customSites: [{ domain: "xn--bcher-kva.example", enabled: false }],
    disabledDeliverySiteKeys: ["delivery-doordash-com"], disabledFastFoodSiteKeys: ["fast-food-kfc-com"],
    enabledCountries: ["US"], enabledCategories: ["pizza"],
    quickAccessCountries: ["CA"], quickAccessCategories: ["burger"],
    dietPreference: "vegan", pantry: [core.PANTRY_ITEMS[0]], equipment: [core.EQUIPMENT_ITEMS[2]],
    avoidAllergens: ["peanut"], alternativeFavorites: ["a-1"],
    customAlternatives: [core.sanitizeCustomAlternative({ name: "=1+1, \"soup\"", steps: ["a"] }).value],
    showEstimates: true, recapEnabled: false,
    themeMode: "system", cardOrder: ["blocklist-section"], uiLanguage: "es_419",
    blockedByDomain: { "kfc.com": 3 }, blockedByCategory: { pizza: 2 }, blockedByCountry: { US: 1 }
  };
  const { fresh, result } = await roundTrip(source);
  assert.deepEqual(result.notCarried, []);
  for (const key of Object.keys(source)) assert.deepEqual(fresh[key], source[key], key);
});
