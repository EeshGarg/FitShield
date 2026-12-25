"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");

const root = path.join(__dirname, "..");
const read = (p) => fs.readFileSync(path.join(root, p), "utf8");
const java = "android/app/src/main/java/com/usha/fitshield/";
const core = require("../extension/fitshield-core.js");

const NOW = new Date(2026, 11, 25, 12, 0, 0);
const row = (day, extra) => ({ day, ...extra });

test("future-clock rows are dropped on read and never evict real days", () => {
  const history = [row("2026-12-24", { left: 1 }), row("2026-12-26", { left: 2 }), row("2099-01-01", { left: 9 }), row("9999-12-31", { left: 9 })];
  assert.deepEqual(core.normalizeStatHistory(history, NOW).map((r) => r.day), ["2026-12-24", "2026-12-26"]);

  let h = [];
  for (let i = 0; i < 70; i += 1) {
    h = core.applyStatEvent({ history: h }, "interruptions", new Date(2026, 0, 1 + i, 12)).history;
  }
  const polluted = h.concat([row("2099-01-01", { interruptions: 1 })]);
  const out = core.applyStatEvent({ history: polluted }, "left", new Date(2026, 2, 11, 12)).history;
  assert.ok(out.every((r) => r.day !== "2099-01-01"));
  assert.equal(out[0].day, "2026-01-01");
});

test("weeklyRecap ignores future rows", () => {
  const recap = core.weeklyRecap({ history: [row("2099-01-01", { interruptions: 50 }), row("2026-12-25", { interruptions: 2 })] }, NOW);
  assert.equal(recap.totals.interruptions, 2);
});

test("duplicate day rows are summed, not first-wins", () => {
  const recap = core.weeklyRecap({ history: [row("2026-12-25", { interruptions: 2, left: 1 }), row("2026-12-25", { interruptions: 3 })] }, NOW);
  assert.equal(recap.totals.interruptions, 5);
  assert.equal(recap.totals.left, 1);
  assert.equal(core.normalizeStatHistory([row("2026-12-25", { left: 1 }), row("2026-12-25", { left: 1 })], NOW).length, 1);
});

test("BlockActivity once-only flags are atomic and one generation covers the whole pause", () => {
  const b = read(java + "BlockActivity.kt");
  assert.match(b, /val recorded = java\.util\.concurrent\.atomic\.AtomicBoolean/);
  assert.match(b, /recorded\.compareAndSet\(false, true\)/);
  assert.match(b, /val leftRecorded = java\.util\.concurrent\.atomic\.AtomicBoolean/);
  assert.match(b, /leftRecorded\.compareAndSet\(false, true\)/);
  assert.match(b, /recordHistory\(.*listOf\("left"\), interruptionGeneration\)/);
  assert.match(b, /recordHistory\(prefs, listOf\("continued", "passesUsed"\), interruptionGeneration\)/);
  assert.doesNotMatch(b, /recordHistory\(prefs, "(continued|passesUsed)"\)/);
});

test("StatsStore preserves unparseable stats instead of discarding them", () => {
  const s = read(java + "StatsStore.kt");
  assert.match(s, /putString\("stats\.corrupt", preserve\)/);
  assert.match(s, /MAX_CORRUPT_BACKUP_CHARS\) return false/);
  assert.match(s, /fun recordHistory\(\s*prefs: SharedPreferences,\s*fields: List<String>/);
  assert.match(s, /sanitize\(parsed, today\)/);
});
