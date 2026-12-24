"use strict";
// SOURCE-LEVEL check only: no JVM test harness exists, so this asserts the
// presence and shape of the monotonic unlock check in the Kotlin sources. The
// behaviour itself is verified by reasoning and by CI's Android build.
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");

const dir = path.join(__dirname, "..", "android", "app", "src", "main", "java", "com", "usha", "fitshield");
const read = (f) => fs.readFileSync(path.join(dir, f), "utf8");

test("unlock grant stores a monotonic anchor and a boot id", () => {
  const s = read("AppBlockPolicy.kt");
  assert.match(s, /SystemClock\.elapsedRealtime\(\)/);
  assert.match(s, /Settings\.Global\.BOOT_COUNT/);
  assert.match(s, /UnlockRules\.bootIdOf\(count, System\.currentTimeMillis\(\), SystemClock\.elapsedRealtime\(\)\)/);
  assert.match(read("UnlockRules.kt"), /\(wallNow - elapsedNow\) \/ 60_000L/);
  assert.match(s, /\.put\("a", SystemClock\.elapsedRealtime\(\)\)/);
  assert.match(s, /\.put\("b", bootId\(context\)\)/);
});

test("isUnlocked keeps the wall-clock cap and adds the same-boot monotonic check", () => {
  const s = read("AppBlockPolicy.kt");
  // The decision lives in the Android-free UnlockRules (executed by :logic:logicTest);
  // AppBlockPolicy.isUnlocked only reads the record and the clocks and delegates.
  const body = s.slice(s.indexOf("fun isUnlocked("), s.indexOf("/** When [brandId]"));
  assert.match(body, /UnlockRules\.isUnlocked\(expiry, System\.currentTimeMillis\(\), anchor, bootId\(context\), SystemClock\.elapsedRealtime\(\)\)/);
  const rules = read("UnlockRules.kt");
  assert.match(rules, /expiry > now && expiry - now <= MAX_UNLOCK_MS/);
  assert.match(rules, /anchor\.bootId != bootId\) return true/);
  assert.match(rules, /return delta < anchor\.duration/);
});

test("the anchor is device-local: never exported, imported or page-written", () => {
  assert.match(read("SettingsJson.kt"), /AppBlockPolicy\.KEY_UNLOCK_ANCHORS/);
  assert.match(read("WebAppBridge.kt"), /key == AppBlockPolicy\.KEY_UNLOCK_ANCHORS/);
});
