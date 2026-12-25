"use strict";
/**
 * Breaker round 28: Android backup export/import (web layer, MainActivity, BackupCrypto).
 * SOURCE-LEVEL ANALYSIS: Kotlin is not run here; each claim cites code that is read.
 * `todo` tests fail on current code and name the defect; the rest are guards.
 */
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");

const ROOT = path.join(__dirname, "..");
const JAVA = path.join(ROOT, "android", "app", "src", "main", "java", "com", "usha", "fitshield");
const WEB = path.join(ROOT, "android", "app", "src", "main", "assets", "web");
const read = (p) => fs.readFileSync(p, "utf8");
const strip = (s) => s.replace(/\/\*[\s\S]*?\*\//g, "").replace(/(^|[^:"'\\])\/\/.*$/gm, "$1");
const main = strip(read(path.join(JAVA, "MainActivity.kt")));
const crypto = read(path.join(JAVA, "BackupCrypto.kt"));
const appJs = read(path.join(WEB, "app.js"));

function body(src, startRe) {
  const m = startRe.exec(src);
  assert.ok(m, "anchor not found: " + startRe);
  let i = src.indexOf("{", m.index), depth = 0, j = i;
  for (; j < src.length; j += 1) { if (src[j] === "{") depth += 1; else if (src[j] === "}" && --depth === 0) break; }
  return src.slice(i, j + 1);
}

// ---- guards ---------------------------------------------------------------

test("guard: iteration bounds match the extension and are checked before key derivation", () => {
  const ext = read(path.join(ROOT, "extension", "backup.js"));
  const num = (re, s) => Number(re.exec(s)[1].replace(/[_]/g, ""));
  assert.equal(num(/KDF_MIN_ITERATIONS = (\d+)/, ext), num(/MIN_ITERATIONS = ([\d_]+)/, crypto));
  assert.equal(num(/KDF_MAX_ITERATIONS = (\d+)/, ext), num(/MAX_ITERATIONS = ([\d_]+)/, crypto));
  const dec = body(crypto, /fun decrypt\(/);
  assert.ok(dec.indexOf("MAX_ITERATIONS") > -1 && dec.indexOf("MAX_ITERATIONS") < dec.indexOf("key("), "cap must precede PBKDF2");
});

test("guard: wrong key and tampering both collapse to one stable code, no raw exception text", () => {
  assert.match(crypto, /catch \(e: GeneralSecurityException\) \{\s*throw CryptoException\("wrongPassphraseOrCorrupt"\)/);
});

test("guard: native results carry only fixed codes; every reason the activity emits has page text", () => {
  const reasons = new Set([...main.matchAll(/reportResult\("\w+",\s*(?:true|false),\s*"(\w+)"/g)].map((m) => m[1]));
  for (const code of ["too_large", "newer_format", "no_settings", "invalid_backup"]) reasons.add(code);
  const table = /const NATIVE_FAILURES = \{([\s\S]*?)\n  \};/.exec(appJs)[1];
  for (const r of reasons) if (r !== "cancelled") assert.ok(new RegExp("\\b" + r + ":").test(table), "no page text for " + r);
  const bridge = read(path.join(JAVA, "WebAppBridge.kt"));
  assert.doesNotMatch(body(bridge, /internal fun resultJson/), /message|getMessage|toString\(\)\)/);
});

test("guard: cancelled picker is silent in the page, a failed write deletes the partial file", () => {
  assert.match(appJs, /detail\.reason === "cancelled"\) return/);
  assert.match(read(path.join(JAVA, "BackupExport.kt")), /deleteDocument/);
});

test("guard: no secret-bearing console.log in app.js; Log.d is DEBUG-gated", () => {
  assert.doesNotMatch(appJs, /console\.(log|debug)\(/);
  for (const f of fs.readdirSync(JAVA)) {
    for (const l of read(path.join(JAVA, f)).split("\n")) {
      if (/\bLog\.d\(/.test(l)) assert.match(l, /BuildConfig\.DEBUG/, f + ": " + l.trim());
    }
  }
});

// ---- defects --------------------------------------------------------------

test("an encrypted extension backup is recognised on import, not reported as 'not a valid backup'",
  { todo: "breaker-28: MainActivity.importSettingsFrom has no encrypted-envelope branch; fitshield-backup-encrypted files fall to invalid_backup" },
  () => {
    assert.match(main, /fitshield-backup-encrypted|BackupCrypto/);
  });

test("BackupCrypto is reachable from the shipped app (not test-only dead code)",
  { todo: "breaker-28: BackupCrypto.kt is referenced only by android/logic LogicTests.kt; no app code, bridge method or passphrase UI calls it, so Android can neither export nor import an encrypted backup" },
  () => {
    const used = fs.readdirSync(JAVA).filter((f) => f !== "BackupCrypto.kt").some((f) => /BackupCrypto/.test(read(path.join(JAVA, f))));
    assert.ok(used);
  });

test("import file read and export write+verify do not run on the UI thread",
  { todo: "breaker-28: importSettingsFrom (openInputStream up to 2 MB) and onExportDestinationChosen (writeVerified, read-back) run directly in the ActivityResult callback on the main thread; a slow cloud SAF provider can ANR" },
  () => {
    const imp = body(main, /private fun importSettingsFrom/);
    const exp = body(main, /private fun onExportDestinationChosen/);
    const offThread = /Thread|Executor|thread\(|coroutine|launch\s*\{/;
    assert.match(imp.slice(0, imp.indexOf("openInputStream") + 40), offThread);
    assert.match(exp, offThread);
  });

test("import failure log does not include the exception (org.json messages embed file text) in release builds",
  { todo: "breaker-28: MainActivity.kt Log.w(\"FitShieldWeb\", \"Import failed\", it) is ungated; JSONObject parse errors quote the file's content into logcat" },
  () => {
    const m = /Log\.w\("FitShieldWeb", "Import failed"[^\n]*/.exec(main);
    assert.ok(m);
    assert.doesNotMatch(m[0], /,\s*it\)/);
  });

test("a second tap on Import while the picker is open does not launch a second picker",
  { todo: "breaker-28: no in-flight guard in app.js importBtn handler (line ~1241), WebAppBridge.importSettings or MainActivity.requestImportSettings; each tap calls importLauncher.launch again" },
  () => {
    const jsGuard = /importBtn[\s\S]{0,300}(disabled|inFlight|pending|busy)/.test(appJs);
    const ktGuard = /importPending|importInFlight|pendingImport|launching/i.test(main);
    assert.ok(jsGuard || ktGuard);
  });
