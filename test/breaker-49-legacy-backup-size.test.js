"use strict";

// legacy.* now grows with every restore (file and profile are combined) and has
// no size bound, while the importer refuses files over MAX_BYTES. Two restores
// that are each accepted would leave a profile whose own backup is refused.
//
// The first version of this test awaited both restores. The fix refuses the
// second one instead: merged with what the profile already preserves, its export
// would pass the limit, and preserved data is never deleted to make room. So the
// refusal is asserted here, along with the invariant it protects: the profile's
// own backup stays restorable.

const test = require("node:test");
const assert = require("node:assert/strict");

const store = {};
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

test("a backup of a profile built from accepted restores can itself be restored", async () => {
  for (const tag of ["a", "b"]) {
    const refused = Array.from({ length: 1300 }, (_, i) => `not a domain ${tag}${i} ${"x".repeat(1000)}`);
    const file = JSON.stringify({ settings: { customSites: ["example.com", ...refused] } });
    assert.ok(file.length < backup.MAX_BYTES);
    const settings = backup.normalizeImported(backup.parseBackup(file));
    if (tag === "a") {
      await backup.applyImport(settings);
    } else {
      const before = JSON.stringify(store);
      await assert.rejects(backup.applyImport(settings), { i18nKey: "backupErrorTooLargeAfterMerge" });
      assert.equal(JSON.stringify(store), before, "a refused restore changes nothing");
    }
  }

  const own = JSON.stringify(await backup.collectBackup(), null, 2);

  assert.ok(Buffer.byteLength(own) <= backup.MAX_BYTES,
    `own backup is ${Buffer.byteLength(own)} bytes, limit ${backup.MAX_BYTES}`);
  assert.doesNotThrow(() => backup.parseBackup(own));
  // Not vacuous: the accepted restore's preserved lines are still in the export.
  assert.ok(own.includes("not a domain a0 ") && own.includes("not a domain a1299 "));
});
