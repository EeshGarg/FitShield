"use strict";

// legacy.* now grows with every restore (file and profile are combined) and has
// no size bound, while the importer refuses files over MAX_BYTES. Two restores
// that are each accepted leave a profile whose own backup is refused.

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
    await backup.applyImport(backup.normalizeImported(backup.parseBackup(file)));
  }

  const own = JSON.stringify(await backup.collectBackup(), null, 2);

  assert.doesNotThrow(() => backup.parseBackup(own),
    `own backup is ${own.length} bytes, limit ${backup.MAX_BYTES}`);
});
