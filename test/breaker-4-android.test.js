"use strict";
/**
 * Breaker round 4: the Android native layer.
 *
 * Kotlin cannot run under node, so each test either (a) runs the JS engine on
 * the same hostile input to show what the CORRECT answer is, and then (b) reads
 * the Kotlin source for the construct that gives the wrong one. Every test
 * asserts the CORRECT behaviour; each one fails until its owning lane fixes the
 * defect it names (privacy-security-engineer for android/app/src/main/java/**,
 * ui-ux-engineer for android/app/src/main/assets/web/app.js).
 */

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");

const ROOT = path.join(__dirname, "..");
const JAVA = path.join(ROOT, "android", "app", "src", "main", "java", "com", "usha", "fitshield");
const read = (p) => fs.readFileSync(p, "utf8");
const kt = (f) => read(path.join(JAVA, f)).replace(/\/\*[\s\S]*?\*\//g, "").replace(/(^|[^:"'\\])\/\/.*$/gm, "$1");
const core = require("../extension/fitshield-core.js");

// -- defect 1 ---------------------------------------------------------------
test("defect 1: StatsStore counts above Int.MAX do not wrap (SettingsSchema allows 1e12)", () => {
  // org.json optInt() on a Long is Number.intValue(): 3_000_000_000 -> -1_294_967_296.
  const wrapped = (3000000000 | 0) + 1;
  assert.ok(wrapped < 0, "premise: the Int32 wrap really goes negative");
  const schema = kt("SettingsSchema.kt");
  assert.match(schema, /MAX_COUNT = 1\.0e12/, "premise: import accepts counts up to 1e12");
  const stats = kt("StatsStore.kt");
  assert.doesNotMatch(stats, /\.optInt\(/, "StatsStore must read counts as Long (optLong), not optInt");
  assert.doesNotMatch(stats, /toIntOrNull\(\)/, "blockedVisits must be read as Long, not toIntOrNull");
});

// -- defect 2 ---------------------------------------------------------------
test("defect 2: a stored passLimitPending with a Long above Int.MAX clamps like core, not wraps to 0", () => {
  const big = 4294967296; // 2^32: org.json parses it as a Long
  const eff = core.resolvePassLimits({
    stored: { passDailyLimit: 5, passCooldownMinutes: 5 },
    enforced: { passDailyLimit: 5, passCooldownMinutes: 5 },
    pending: { passDailyLimit: big, passCooldownMinutes: big + 30, effectiveAt: 1 },
    now: Date.UTC(2030, 0, 2, 12)
  });
  assert.equal(eff.effective.passDailyLimit, core.MAX_PASS_DAILY_LIMIT, "core clamps to 20");
  const src = kt("PassLimitChange.kt");
  // Number.toInt() on a Long wraps (2^32 -> 0 = limit OFF). Clamp in the Double domain first.
  assert.doesNotMatch(src, /clamp\(\s*[lc]\.toInt\(\)/, "pendingFrom must not call toInt() on an unbounded Number");
});

// -- defect 3 ---------------------------------------------------------------
test("defect 3: Schedule.parseMinutes rejects the times core's TIME_PATTERN rejects", () => {
  // core drops these windows (-> mode "always" = keep blocking). Kotlin's toIntOrNull
  // accepts "7:5", "+7:+5", "-0:-0", "07:005" and reads them as real windows.
  ["7:5", "+7:+5", "-0:-0", "07:005", "7:+5"].forEach((bad) => {
    const s = core.normalizeSchedule({ mode: "windows", windows: [{ days: [0, 1, 2, 3, 4, 5, 6], start: bad, end: "23:00" }] });
    assert.equal(s.mode, "always", `core must treat ${bad} as malformed`);
  });
  const src = kt("Schedule.kt");
  const body = /fun parseMinutes[\s\S]*?\n    }\n/.exec(src)[0];
  assert.match(body, /Regex|matches\(|isTime|length|all \{ it in '0'\.\.'9' \}|isDigit/, "parseMinutes needs a shape check (HH:MM digits) before toIntOrNull");
});

// -- defect 4 ---------------------------------------------------------------
test("defect 4: Settings reset cannot resurrect a held passLimitPending: limit-key removal is a held request that rewrites it", () => {
  const app = read(path.join(ROOT, "android", "app", "src", "main", "assets", "web", "app.js"));
  const m = /const SETTINGS = \[([^\]]*)\]/.exec(app);
  assert.ok(m, "app.js SETTINGS reset list not found");
  const keys = m[1].match(/"([^"]+)"/g).map((s) => s.slice(1, -1));
  assert.ok(keys.includes("passDailyLimit") && keys.includes("passCooldownMinutes"), "premise: reset removes both limit keys");

  // A plain remove of the limit keys would leave passLimitPending to settle at its
  // effectiveAt and re-impose values the user reset. Removing a limit key is instead
  // a request for its default (0) through PassLimitChange.apply: the loosening is
  // held until midnight AND the whole pending record is written again from the
  // request, so no earlier pending value survives for the field that was reset.
  // (Behaviour of request itself: LogicTests "a tighten cancels the pending
  // loosening of that field", "stricter replaces the pending value".)
  const remove = /fun storageRemove\([\s\S]*?\n    }\n/.exec(kt("WebAppBridge.kt"))[0];
  const limitBranch = /if \(key in PassLimitChange\.LIMIT_KEYS\) \{([\s\S]*?)\n        }\n/.exec(remove);
  assert.ok(limitBranch, "storageRemove must special-case PassLimitChange.LIMIT_KEYS");
  const branch = limitBranch[1];
  assert.match(branch, /PassLimitChange\.apply\(/, "limit-key removal must go through PassLimitChange.apply");
  assert.match(branch, /KEY_LIMIT\)\s*"0"\s*else null/, "removing passDailyLimit must request limit 0 only");
  assert.match(branch, /KEY_COOLDOWN\)\s*"0"\s*else null/, "removing passCooldownMinutes must request cooldown 0 only");
  assert.ok(!/\.remove\(/.test(branch), "the limit branch must not drop the key (or the pending record) directly");
  assert.ok(remove.indexOf("LIMIT_KEYS") < remove.indexOf("prefs.edit().remove(key)"), "the limit branch must come before the plain remove");

  // apply() writes the pending record from the resulting state (rewrite or clear).
  const store = kt("PassLimitStore.kt");
  assert.match(store, /KEY_PENDING, encode\(state\.pending\)\) else editor\.remove\(KEY_PENDING\)/,
    "PassLimitChange.write must rewrite or clear passLimitPending from the new state");
  assert.match(store, /fun PassLimitChange\.apply\([\s\S]*?write\(editor, next\)/, "apply must write the resulting state");
});

// -- defect 5 ---------------------------------------------------------------
test("defect 5: one unparsable stored value does not abort the whole backup export", () => {
  // "1e999" is JSON text per SettingsJson.NUMBER; parseStored yields Infinity and
  // JSONObject.put(String, Object) throws on a non-finite Number, so build() throws
  // and the user gets write_failed for the entire export.
  const src = kt("BackupExport.kt");
  const line = src.split("\n").findIndex((l) => /settings\.put\(k, SettingsJson\.parseStored\(s\)\)/.test(l));
  assert.ok(line >= 0, "settings.put line not found");
  const around = src.split("\n").slice(Math.max(0, line - 2), line + 2).join("\n");
  assert.match(around, /runCatching|try\s*\{/, "the per-key put must be guarded so one bad value skips only itself");
});

// -- defect 6 ---------------------------------------------------------------
test("defect 6: import's schema guard does not use optInt (a Long 4294967297 wraps to 1 and passes)", () => {
  const src = kt("MainActivity.kt");
  assert.doesNotMatch(src, /optInt\("schema"/, "read schema as a double/long so a huge value is rejected as newer");
});

// -- defect 7 ---------------------------------------------------------------
test("defect 7: the block-screen bridge's storageSet is limited to the keys that screen writes", () => {
  // block.html only ever writes `uiLanguage` (i18n.js). The bridge doc says so, but
  // the code allows any key that is not device-local: appBlockingEnabled=false,
  // appAllowBrands, scheduleEnabled... Defence in depth for a surface meant to be reduced.
  const src = kt("BlockPageBridge.kt");
  const fn = /fun storageSet\([\s\S]*?\n    }\n/.exec(src)[0];
  assert.match(fn, /"uiLanguage"/, "storageSet must allowlist uiLanguage and refuse everything else");
});
