"use strict";

// Breaker round 54. A restore keeps custom sites this build refuses under
// legacy.customSites, but only when at least one entry of the list is accepted.
// When every entry is refused the whole key is treated as unusable and the
// entries are not preserved anywhere.

const test = require("node:test");
const assert = require("node:assert/strict");

const backup = require("../extension/backup.js");

const restored = (customSites) =>
  backup.normalizeImported(backup.parseBackup(JSON.stringify({ settings: { enabled: true, customSites } })));

test("a refused custom site is preserved beside an accepted one", () => {
  const out = restored(["example.com", "intranet"]);
  assert.deepEqual(out.legacy && out.legacy.customSites, ["intranet"]);
});

test("refused custom sites are preserved when none is accepted", () => {
  const out = restored(["intranet"]);
  assert.deepEqual(out.legacy && out.legacy.customSites, ["intranet"]);
  assert.equal("customSites" in out, false, "the profile's own list must not be replaced by an empty one");
});
