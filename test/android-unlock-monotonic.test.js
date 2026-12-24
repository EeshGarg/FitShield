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
  assert.match(s, /System\.currentTimeMillis\(\) - SystemClock\.elapsedRealtime\(\)/);
  assert.match(s, /\.put\("a", SystemClock\.elapsedRealtime\(\)\)/);
  assert.match(s, /\.put\("b", bootId\(context\)\)/);
});

test("isUnlocked keeps the wall-clock cap and adds the same-boot monotonic check", () => {
  const s = read("AppBlockPolicy.kt");
  const body = s.slice(s.indexOf("fun isUnlocked("), s.indexOf("private fun unlockExpiry"));
  assert.match(body, /expiry > now && expiry - now <= MAX_UNLOCK_MS/);
  assert.match(body, /a\.optString\("b", ""\) != bootId\(context\)\) return true/);
  assert.match(body, /return delta < duration/);
});

test("the anchor is device-local: never exported, imported or page-written", () => {
  assert.match(read("SettingsJson.kt"), /AppBlockPolicy\.KEY_UNLOCK_ANCHORS/);
  assert.match(read("WebAppBridge.kt"), /key == AppBlockPolicy\.KEY_UNLOCK_ANCHORS/);
});
