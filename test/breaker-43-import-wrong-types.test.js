"use strict";
/**
 * Breaker 43: a backup field of the wrong type must not reset the user's data.
 * backup.js drops an invalid pass-through value (and a non-object theme) so the
 * profile keeps what it has; engine-known keys are instead normalized to their
 * default and written over the profile.
 */
const test = require("node:test");
const assert = require("node:assert/strict");
const backup = require("../extension/backup.js");

const profile = () => ({
  schemaVersion: 2,
  customSites: [{ domain: "wings.example", enabled: true }],
  customAlternatives: [{ id: "mine", title: "Toast", steps: ["Toast it."] }],
  stats: { totals: { interruptions: 412 }, history: [] },
  pantry: ["eggs", "rice"],
  equipment: ["oven"],
  avoidAllergens: ["peanut"],
  alternativeFavorites: ["mine"],
  blockedByDomain: { "wings.example": 9 },
  schedule: { mode: "windows", windows: [{ days: [1], start: "09:00", end: "10:00" }], until: null },
  timerSeconds: 300,
  passDailyLimit: 2,
  passLimitEnforced: { passDailyLimit: 2, passCooldownMinutes: 0 }
});

const CASES = {
  customSites: "wings.example",
  customAlternatives: {},
  stats: "412",
  pantry: "eggs",
  equipment: null,
  avoidAllergens: "peanut",
  alternativeFavorites: 7,
  blockedByDomain: [],
  schedule: "always",
  timerSeconds: "five minutes",
  passDailyLimit: "two"
};

async function importOver(store, settings) {
  global.chrome = {
    storage: {
      local: {
        get: async () => ({ ...store }),
        set: async (values) => { Object.assign(store, JSON.parse(JSON.stringify(values))); },
        remove: async (keys) => { [].concat(keys).forEach((key) => delete store[key]); }
      }
    }
  };
  try {
    await backup.importFromText(JSON.stringify({ _type: backup.BACKUP_TYPE, schema: 2, settings }));
  } catch (error) {
    // Refusing the file is an acceptable answer; storage is still checked.
  } finally {
    delete global.chrome;
  }
}

for (const [key, junk] of Object.entries(CASES)) {
  test(`breaker-43 import: a wrong-typed ${key} does not overwrite the stored ${key}`, async () => {
    const store = profile();
    await importOver(store, { enabled: true, [key]: junk });
    assert.deepEqual(store[key], profile()[key]);
    if (key === "passDailyLimit") {
      assert.equal(store.passLimitPending, undefined, "a junk value queued a loosening of the pass limit");
    }
  });
}

test("breaker-43 import: the too-large message does not print a size equal to the limit", () => {
  assert.throws(
    () => backup.parseBackup(" ".repeat(backup.MAX_BYTES + 1)),
    (error) => error.i18nSubs[0] !== error.i18nSubs[1]
  );
});
