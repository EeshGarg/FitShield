"use strict";

// An Android import cuts customSites to the engine's cap. The rest must be saved
// under legacy.customSites and reported, never discarded. The split itself is
// run by LogicTests.kt; this pins the Android wiring the JVM cannot reach.

const test = require("node:test");
const assert = require("node:assert");
const fs = require("node:fs");
const path = require("node:path");

const read = (name) =>
  fs.readFileSync(path.join(__dirname, "..", "android", "app", "src", "main", "java", "com", "usha", "fitshield", name), "utf8")
    .replace(/\r\n/g, "\n");
const core = require("../extension/fitshield-core.js");

const main = read("MainActivity.kt");

test("Android and the engine cap custom sites at the same number", () => {
  const match = read("CrossPlatformImport.kt").match(/const val MAX_CUSTOM_SITES = (\d+)/);
  assert.strictEqual(Number(match[1]), core.MAX_CUSTOM_SITES);
  assert.match(read("SettingsSchema.kt"), /"customSites" to Spec\(Kind\.TREE_LIST, maxItems = CrossPlatformImport\.MAX_CUSTOM_SITES\)/);
});

test("the import writes and size-checks the parked sites, and reports them", () => {
  assert.match(main, /SettingsJson\.parkCustomSites\(/);
  assert.match(main, /notCarried\.add\("legacy\.customSites"\)/);
  assert.match(main, /restoreTooLarge\(\s*prefs\.all, writes,/);
  assert.match(main, /writes\.forEach \{ \(k, v\) ->/);
  assert.match(main, /parkedCustomSites = plan\.parked\?\.count \?: 0/);
  const bridge = read("WebAppBridge.kt");
  assert.match(bridge, /put\("parkedCustomSites", parkedCustomSites\)\.put\("parkedOverLimit", parkedOverLimit\)/);
});

test("the device's site list is left alone when the parked sites cannot be stored", () => {
  assert.match(main, /accepted\.remove\("customSites"\)\n\s*notCarried\.add\("customSites"\)/);
});
