"use strict";
/**
 * Downgrade safety: writes onto a newer-schema profile keep the fields this
 * build does not know (mergeOntoNewer), including backup import. Records match
 * by identity, so a removed record stays removed, and prototype keys never merge.
 */
const test = require("node:test");
const assert = require("node:assert/strict");

const records = require("../extension/blocklist-records.js");
const backup = require("../extension/backup.js");
const core = require("../extension/fitshield-core.js");

test("mergeOntoNewer keeps unknown fields, honours removals and ignores prototype keys", () => {
  const stored = {
    totals: { interruptions: 5, newCounter: 9 },
    history: [{ day: "d1", interruptions: 1, extra: 7 }, { day: "d2", interruptions: 2, extra: 8 }],
    futureStat: 1
  };
  const next = { totals: { interruptions: 6 }, history: [{ day: "d1", interruptions: 2 }] };
  const out = records.mergeOntoNewer("stats", stored, next);
  assert.equal(out.totals.newCounter, 9);
  assert.equal(out.totals.interruptions, 6);
  assert.equal(out.futureStat, 1);
  assert.deepEqual(out.history, [{ day: "d1", interruptions: 2, extra: 7 }]);
  const evil = JSON.parse('{"__proto__":{"polluted36":1},"a":1}');
  const merged = records.mergeOntoNewer("customSites", [{ domain: "a", ...evil }], [{ domain: "a" }]);
  assert.equal({}.polluted36, undefined);
  assert.equal(Object.getPrototypeOf(merged[0]), Object.prototype);
  assert.equal(merged[0].a, 1);
  assert.deepEqual(records.mergeOntoNewer("enabled", true, false), false);
});

test("backup import onto a newer profile keeps the unknown custom-site and stats fields", async () => {
  const store = {
    schemaVersion: 3,
    customSites: [{ domain: "a.example", enabled: true, note: "from the future" }],
    stats: { totals: { interruptions: 5, newCounter: 9 }, history: [] },
    newFeatureKey: { a: 1 }
  };
  global.chrome = {
    runtime: { getManifest: () => ({ version: "9.9" }) },
    storage: {
      local: {
        get: async (keys) => {
          if (keys == null) return { ...store };
          const out = {};
          (Array.isArray(keys) ? keys : [keys]).forEach((k) => { if (k in store) out[k] = store[k]; });
          return out;
        },
        set: async (obj) => { Object.assign(store, JSON.parse(JSON.stringify(obj))); },
        remove: async (keys) => { (Array.isArray(keys) ? keys : [keys]).forEach((k) => delete store[k]); }
      }
    }
  };
  global.FitShieldBlocklistRecords = records;
  try {
    const text = JSON.stringify({
      _type: "fitshield-settings-backup", schema: 2,
      settings: { enabled: true, customSites: [{ domain: "a.example", enabled: false }], stats: { totals: { interruptions: 1 }, history: [] } }
    });
    await backup.importFromText(text);
    assert.equal(store.customSites[0].note, "from the future");
    assert.equal(store.customSites[0].enabled, false);
    assert.equal(store.stats.totals.newCounter, 9);
    assert.deepEqual(store.newFeatureKey, { a: 1 });
    assert.ok(core.SCHEMA_VERSION < 3);
  } finally {
    delete global.chrome;
    delete global.FitShieldBlocklistRecords;
  }
});
