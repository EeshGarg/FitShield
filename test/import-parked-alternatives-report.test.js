"use strict";

// Alternatives past the engine's cap are saved under legacy but not used, so the import
// must name them in notCarried, and only when some were actually parked.

const test = require("node:test");
const assert = require("node:assert");
const backup = require("../extension/backup.js");

const restore = (settings) => backup.normalizeImported(settings);
const alternatives = (n) => Array.from({ length: n }, (_, i) => ({ id: `custom-${i}`, name: `Dish ${i}`, steps: ["cook"] }));

test("parked alternatives are reported as legacy.customAlternatives", () => {
  const out = restore({ customAlternatives: alternatives(67) });
  assert.strictEqual(out.legacy.customAlternatives.length, 7);
  assert.deepStrictEqual(backup.notCarried(out), ["legacy.customAlternatives"]);
  assert.strictEqual(backup.restoredCount(out), 1);
});

test("a list within the cap reports nothing", () => {
  assert.deepStrictEqual(backup.notCarried(restore({ customAlternatives: alternatives(60) })), []);
});

test("parked sites and alternatives are both reported", () => {
  const customSites = Array.from({ length: 503 }, (_, i) => `s${i}.com`);
  const out = restore({ customSites, customAlternatives: alternatives(61) });
  assert.deepStrictEqual(backup.notCarried(out), ["legacy.customSites", "legacy.customAlternatives"]);
});
