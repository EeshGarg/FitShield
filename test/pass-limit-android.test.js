"use strict";
/**
 * Android parity for the opt-in pass limit. Kotlin is compiled only on CI, so
 * this pins what Node can see: the same settings keys and ranges as the engine,
 * the same constants, and a ledger that is device-local and not page-writable.
 */

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");

const core = require("../extension/fitshield-core.js");
const dir = path.join(__dirname, "..", "android", "app", "src", "main", "java", "com", "usha", "fitshield");
const read = (name) => fs.readFileSync(path.join(dir, name), "utf8");

test("SettingsSchema validates both keys with the engine's ranges", () => {
  const schema = read("SettingsSchema.kt");
  assert.match(schema, new RegExp(`"passDailyLimit" to int\\(0, ${core.MAX_PASS_DAILY_LIMIT}\\)`));
  assert.match(schema, new RegExp(`"passCooldownMinutes" to int\\(0, ${core.MAX_PASS_COOLDOWN_MINUTES}\\)`));
});

test("PassLimit.kt uses the engine's limits and 72-hour future bound", () => {
  const kt = read("PassLimit.kt");
  assert.match(kt, new RegExp(`MAX_DAILY_LIMIT = ${core.MAX_PASS_DAILY_LIMIT}\\b`));
  assert.match(kt, new RegExp(`MAX_COOLDOWN_MINUTES = ${core.MAX_PASS_COOLDOWN_MINUTES}\\b`));
  assert.match(kt, /LEDGER_MAX = 64/);
  assert.match(kt, /FUTURE_MS = 72L \* 60L \* 60_000L/);
});

test("the unlock ledger is device-local, page-protected and checked inside the unlock lock", () => {
  assert.match(read("SettingsJson.kt"), /AppBlockPolicy\.KEY_UNLOCK_LEDGER/);
  assert.match(read("WebAppBridge.kt"), /key == AppBlockPolicy\.KEY_UNLOCK_LEDGER/);
  const policy = read("AppBlockPolicy.kt");
  const unlock = /fun unlock\([\s\S]*?\n    }\n/.exec(policy)[0];
  assert.match(unlock, /synchronized\(this\)/);
  assert.match(unlock, /PassLimit\.evaluate/);
  assert.match(unlock, /limit > 0 \|\| cooldown > 0/);
  assert.doesNotMatch(unlock, /KEY_UNLOCK_LEDGER, "\[\]"/);
});

test("a refused unlock never reaches the reopen code in BlockActivity", () => {
  const activity = read("BlockActivity.kt");
  const body = /fun unlock\(minutes: Int\): String \{[\s\S]*?\n        }\n/.exec(activity)[0];
  assert.ok(body.indexOf("!verdict.ok") < body.indexOf("runOnUiThread"));
});
