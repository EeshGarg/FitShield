"use strict";

// The restore-size refusal is only for restores that make an over-limit backup
// bigger. A profile that is already oversized must still accept a restore that
// shrinks it or keeps its size, or the user could never get back under the limit.

const test = require("node:test");
const assert = require("node:assert/strict");
const core = require("../extension/fitshield-core.js");

let store = {};
let writes = 0;
const pick = (keys) =>
  Object.fromEntries((keys == null ? Object.keys(store) : [].concat(keys))
    .filter((key) => key in store).map((key) => [key, structuredClone(store[key])]));

globalThis.chrome = {
  runtime: { getManifest: () => ({ version: "1.0.2" }) },
  storage: {
    local: {
      get: async (keys) => pick(keys),
      set: async (values) => { writes += 1; Object.assign(store, structuredClone(values)); },
      remove: async (keys) => { writes += 1; [].concat(keys).forEach((key) => delete store[key]); }
    }
  }
};

const backup = require("../extension/backup.js");

const siteKeys = (count) => Array.from({ length: count }, (_, i) => `k${i}-`.padEnd(415, "x"));
const file = (settings) => JSON.stringify({ settings });
const restore = (text) => backup.applyImport(backup.normalizeImported(backup.parseBackup(text)));
const ownSize = async () => Buffer.byteLength(JSON.stringify(await backup.collectBackup(), null, 2));

async function oversizedProfile() {
  store = {
    schemaVersion: core.SCHEMA_VERSION,
    timerSeconds: 20,
    disabledDeliverySiteKeys: siteKeys(5000),
    passes: { "example.com": 1 }
  };
  writes = 0;
  const size = await ownSize();
  assert.ok(size > backup.MAX_BYTES, `setup: ${size} bytes is over the limit`);
  return size;
}

test("an oversized profile accepts a restore that shrinks it but leaves it over the limit", async () => {
  const before = await oversizedProfile();

  await restore(file({ disabledDeliverySiteKeys: siteKeys(4990) }));

  assert.equal(store.disabledDeliverySiteKeys.length, 4990);
  const after = await ownSize();
  assert.ok(after < before && after > backup.MAX_BYTES, `${before} -> ${after}`);
});

test("an oversized profile accepts a restore that brings it under the limit", async () => {
  await oversizedProfile();

  await restore(file({ disabledDeliverySiteKeys: siteKeys(10) }));

  assert.equal(store.disabledDeliverySiteKeys.length, 10);
  assert.ok((await ownSize()) <= backup.MAX_BYTES);
});

test("an oversized profile accepts a restore that keeps its size", async () => {
  const before = await oversizedProfile();

  await restore(file({ timerSeconds: 45 }));

  assert.equal(store.timerSeconds, 45);
  assert.equal(await ownSize(), before);
});

test("a restore that would grow an oversized profile is refused and nothing changes", async () => {
  await oversizedProfile();
  const snapshot = JSON.stringify(store);

  for (const settings of [
    { customSites: [{ domain: "example.org", enabled: true }] },
    { timerSeconds: 45, disabledFastFoodSiteKeys: ["one-more"] }
  ]) {
    await assert.rejects(() => restore(file(settings)), { i18nKey: "backupErrorTooLargeAfterMerge" });
  }

  assert.equal(writes, 0, "nothing written or removed");
  assert.equal(JSON.stringify(store), snapshot);
});
