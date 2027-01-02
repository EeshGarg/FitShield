"use strict";

// Static contract for Android per-day stats history: the rows must use the
// extension's field names and order, the cap must equal the extension's, and
// the call sites must exist.

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");

const root = path.join(__dirname, "..");
const read = (p) => fs.readFileSync(path.join(root, p), "utf8");
const java = "android/app/src/main/java/com/usha/fitshield/";

const core = read("extension/fitshield-core.js");
const rules = read(java + "StatsHistoryRules.kt");

function extensionEvents() {
  const m = core.match(/const STAT_EVENTS = \[([\s\S]*?)\];/);
  assert.ok(m, "STAT_EVENTS found in fitshield-core.js");
  return [...m[1].matchAll(/"([A-Za-z]+)"/g)].map((x) => x[1]);
}

test("Kotlin FIELDS equal the extension's STAT_EVENTS, in order", () => {
  const m = rules.match(/val FIELDS = listOf\(([\s\S]*?)\)/);
  assert.ok(m, "FIELDS declared");
  const fields = [...m[1].matchAll(/"([A-Za-z]+)"/g)].map((x) => x[1]);
  assert.deepEqual(fields, extensionEvents());
});

test("history cap equals MAX_HISTORY_DAYS in the extension", () => {
  const ext = Number(core.match(/const MAX_HISTORY_DAYS = (\d+);/)[1]);
  const and = Number(rules.match(/const val MAX_HISTORY_DAYS = (\d+)/)[1]);
  assert.equal(and, ext);
});

test("only events Android can observe are written; alternatives are never recorded", () => {
  const recorded = rules.match(/val RECORDED = listOf\(([\s\S]*?)\)/)[1];
  assert.deepEqual([...recorded.matchAll(/"([A-Za-z]+)"/g)].map((x) => x[1]),
    ["interruptions", "left", "continued", "passesUsed"]);
  const block = read(java + "BlockActivity.kt");
  assert.doesNotMatch(block, /recordHistory\([\s\S]{0,120}?"alternatives/);
});

test("call sites exist in BlockActivity (service launches it) and StatsStore", () => {
  const block = read(java + "BlockActivity.kt");
  for (const field of ["interruptions", "left", "continued", "passesUsed"]) {
    assert.match(block, new RegExp(`recordHistory\\([\\s\\S]{0,120}?"${field}"`), `${field} recorded`);
  }
  assert.match(block, /recordLeft\(\)/, "left recorded on leave and back via goHome");
  assert.match(read(java + "FitShieldAccessibilityService.kt"), /BlockActivity/, "service launches BlockActivity");
  const store = read(java + "StatsStore.kt");
  assert.match(store, /fun recordHistory[\s\S]*synchronized\(LOCK\)/, "read-modify-write under LOCK");
  assert.match(store, /observedGeneration != generation\) return false/, "reset wins");
});

test("day keys come from the device zone and no network or permission is added", () => {
  // LocalDate.ofInstant is API 34 and minSdk is 26, so it threw NoSuchMethodError
  // on Android 8-13. atZone().toLocalDate() gives the same day and is API 26.
  assert.match(rules, /Instant\.ofEpochMilli\(epochMs\)\.atZone\(zone\)\.toLocalDate\(\)\.toString\(\)/);
  assert.match(read(java + "StatsStore.kt"), /ZoneId\.systemDefault\(\)/);
  assert.doesNotMatch(rules, /import android\./);
});
