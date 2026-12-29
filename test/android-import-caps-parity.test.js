"use strict";

// An Android import must not cut a list without keeping or naming what it cut. The list
// decisions are run by LogicTests.kt; this pins the org.json wiring the JVM cannot reach.

const test = require("node:test");
const assert = require("node:assert");
const fs = require("node:fs");
const path = require("node:path");

const read = (name) =>
  fs.readFileSync(path.join(__dirname, "..", "android", "app", "src", "main", "java", "com", "usha", "fitshield", name), "utf8")
    .replace(/\r\n/g, "\n");

const main = read("MainActivity.kt");
const json = read("SettingsJson.kt");
const schema = read("SettingsSchema.kt");

test("both parked lists survive an import, as mergeLegacy in the extension does", () => {
  const records = require("../extension/blocklist-records.js");
  const merged = records.mergeLegacy({ customSites: ["a"], customAlternatives: ["b"] }, { customAlternatives: ["c"] });
  assert.deepStrictEqual(merged, { customSites: ["a"], customAlternatives: ["b", "c"] });
  for (const key of ["customSites", "customAlternatives"]) {
    assert.ok(json.includes(`union(listOf(merged.opt("${key}"), added.opt("${key}")))`), key);
  }
});

test("Android keeps as many custom alternatives as the engine and parks the rest", () => {
  const core = require("../extension/fitshield-core.js");
  const cap = Number(read("CrossPlatformImport.kt").match(/const val MAX_CUSTOM_ALTERNATIVES = (\d+)/)[1]);
  const many = Array.from({ length: cap + 5 }, (_, i) => ({ id: `c${i}`, name: `Dish ${i}`, steps: ["cook"] }));
  assert.strictEqual(core.normalizeCustomAlternatives(many).length, cap);
  assert.match(schema, /"customAlternatives" to Spec\(Kind\.TREE_LIST, maxItems = CrossPlatformImport\.MAX_CUSTOM_ALTERNATIVES\)/);
  assert.match(main, /SettingsJson\.parkAlternatives\(/);
  assert.match(main, /notCarried\.add\("legacy\.customAlternatives"\)/);
  assert.match(main, /parkedCustomAlternatives = plan\.parkedAlternatives/);
  assert.match(read("WebAppBridge.kt"), /put\("parkedCustomAlternatives", parkedCustomAlternatives\)/);
  assert.match(main, /accepted\.remove\("customAlternatives"\)\n\s*notCarried\.add\("customAlternatives"\)/);
});

test("a cut list or count map, and a refused legacy, are named in notCarried", () => {
  assert.match(main, /SettingsSchema\.dropsEntries\(key, raw, checked\)\) \{\n\s*notCarried\.add\(key\)/);
  assert.match(main, /if \(key == "legacy" \|\| key == "customAlternatives"\) notCarried\.add\(key\)/);
  assert.match(main, /accepted\.remove\("legacy"\)\n\s*notCarried\.add\("legacy"\)/);
});

test("legacy is checked against its own bounds", () => {
  assert.match(schema, /"legacy" to Spec\(Kind\.TREE_OBJECT, limits = SettingsRules\.LEGACY_LIMITS\)/);
});
