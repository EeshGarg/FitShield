"use strict";
// SOURCE-LEVEL shape checks. The unlock decision itself (cap, monotonic anchor, overflow) is
// executed on a JVM by `:logic:logicTest` (android/logic/.../LogicTests.kt); this file only
// pins the wiring that harness cannot see (what AppBlockPolicy reads and who delegates).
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
  // The 240-minute cap is behaviour-tested in android/logic LogicTests.kt (UnlockRules.withinGrant,
  // including Long.MAX_VALUE / negative-clock overflow). Here only the delegation is pinned: the
  // old inline `expiry - now <= MAX_UNLOCK_MS` wrapped on overflow, so no caller may re-inline it.
  assert.match(rules, /fun isUnlocked\([^)]*\): Boolean \{[\s\S]*?if \(!withinGrant\(expiry, now\)\) return false/);
  assert.doesNotMatch(rules, /expiry\s*-\s*now\s*<=/);
  const recheck = read("ForegroundRecheck.kt");
  assert.equal((recheck.match(/UnlockRules\.withinGrant\(unlockExpiry, now\)/g) || []).length, 2,
    "both nextDelayMs overloads delegate to withinGrant");
  assert.doesNotMatch(recheck, /unlockExpiry\s*-\s*now\s*<=/);
  assert.match(rules, /anchor\.bootId != bootId\) return true/);
  assert.match(rules, /return delta < anchor\.duration/);
});

test("the anchor is device-local: never exported, imported or page-written", () => {
  assert.match(read("SettingsJson.kt"), /AppBlockPolicy\.KEY_UNLOCK_ANCHORS/);
  assert.match(read("WebAppBridge.kt"), /key == AppBlockPolicy\.KEY_UNLOCK_ANCHORS/);
});
