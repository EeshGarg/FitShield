"use strict";
/**
 * Bridge result ids. SOURCE-READ, NOT RUN: there is no JDK here, so these read
 * the Kotlin. The page marks the results it has shown in localStorage, so the id
 * must differ between identical results, including ones from another process.
 */
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");

const dir = path.join(__dirname, "..", "android", "app", "src", "main", "java", "com", "usha", "fitshield");
const read = (name) => fs.readFileSync(path.join(dir, name), "utf8").replace(/\r\n/g, "\n").replace(/\/\/[^\n]*/g, "");
const bridge = read("WebAppBridge.kt");
const main = read("MainActivity.kt");
const companion = bridge.slice(bridge.indexOf("companion object {"));
const resultJson = companion.slice(companion.indexOf("internal fun resultJson("));

test("source-read: every built result carries a string id, after the other fields", () => {
  assert.match(resultJson, /put\("id", "\$processStartMs-\$\{resultCounter\.incrementAndGet\(\)\}"\)/);
  assert.ok(resultJson.indexOf('put("id"') > resultJson.indexOf('put("notCarried"'), "id is the last field");
});

test("source-read: the id is a process-start value and a per-process counter", () => {
  assert.match(companion, /private val processStartMs = System\.currentTimeMillis\(\)/);
  assert.match(companion, /private val resultCounter = AtomicLong\(\)/);
  assert.match(bridge, /^import java\.util\.concurrent\.atomic\.AtomicLong$/m);
});

test("source-read: the live event and lastResult() get the same built string", () => {
  assert.match(main, /val json = WebAppBridge\.resultJson\([^)]*\)\s+WebAppBridge\.lastResultJson = json/);
  assert.match(main, /detail:\$json\}/);
  assert.match(bridge, /resultJson\(action, ok, reason, null\)\.also \{ lastResultJson = it \}/);
});
