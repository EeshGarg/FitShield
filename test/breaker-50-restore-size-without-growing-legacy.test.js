"use strict";

// The round-49 size refusal runs only when a restore carries `legacy` AND grows
// it. Any other restore can still leave a profile whose own backup the importer
// refuses: (1) preserved data already near the limit, then a restore of custom
// sites; (2) one compact file under the limit whose indented export is over it.

const test = require("node:test");
const assert = require("node:assert/strict");

let store = {};
const pick = (keys) =>
  Object.fromEntries((keys == null ? Object.keys(store) : [].concat(keys))
    .filter((key) => key in store).map((key) => [key, structuredClone(store[key])]));

globalThis.chrome = {
  runtime: { getManifest: () => ({ version: "1.0.2" }) },
  storage: {
    local: {
      get: async (keys) => pick(keys),
      set: async (values) => { Object.assign(store, structuredClone(values)); },
      remove: async (keys) => { [].concat(keys).forEach((key) => delete store[key]); }
    }
  }
};

const backup = require("../extension/backup.js");

const restore = (file) => backup.applyImport(backup.normalizeImported(backup.parseBackup(file)));
const ownBackup = async () => JSON.stringify(await backup.collectBackup(), null, 2);

// Either the restore is refused and nothing changes, or what it leaves can be restored.
async function restoreKeepsOwnBackupRestorable(file) {
  const before = JSON.stringify(store);
  try {
    await restore(file);
  } catch (error) {
    assert.equal(error.i18nKey, "backupErrorTooLargeAfterMerge");
    assert.equal(JSON.stringify(store), before, "a refused restore changes nothing");
    return;
  }
  const bytes = Buffer.byteLength(await ownBackup());
  assert.ok(bytes <= backup.MAX_BYTES, `own backup is ${bytes} bytes, limit ${backup.MAX_BYTES}`);
}

test("a restore without legacy cannot push preserved data past the limit", async () => {
  store = {};
  const refused = Array.from({ length: 1980 }, (_, i) => `not a domain ${i} ${"x".repeat(1024)}`);
  await restore(JSON.stringify({ settings: { customSites: ["example.com", ...refused] } }));
  const size = Buffer.byteLength(await ownBackup());
  const room = backup.MAX_BYTES - size;
  assert.ok(room >= 0 && room < 40000, `setup: ${room} bytes of room`);

  const customSites = Array.from({ length: 500 }, (_, i) => ({ domain: `site${i}.example.org`, enabled: true }));
  await restoreKeepsOwnBackupRestorable(JSON.stringify({ settings: { customSites } }));
});

test("an accepted compact file does not produce an own backup over the limit", async () => {
  store = {};
  const disabledDeliverySiteKeys = Array.from({ length: 5000 }, (_, i) => `k${i}-`.padEnd(415, "x"));
  const file = JSON.stringify({ settings: { disabledDeliverySiteKeys } });
  assert.ok(Buffer.byteLength(file) <= backup.MAX_BYTES, "setup: the file itself is accepted");

  await restoreKeepsOwnBackupRestorable(file);
});
