"use strict";
/**
 * Breaker round 29: Android encrypted backup state machine, the pass-limit hold on the bridge
 * write paths, and the extension's grantPass with hostile `site` values.
 * Kotlin cannot run here, so Android claims are SOURCE-LEVEL and cite the code read.
 * `todo` tests are reproduced defects (they run and are reported, they do not fail the suite).
 * Drop the todo option when the owning lane fixes one.
 */
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");

const ROOT = path.join(__dirname, "..");
const JAVA = path.join(ROOT, "android", "app", "src", "main", "java", "com", "usha", "fitshield");
const read = (p) => fs.readFileSync(p, "utf8");
const strip = (s) => s.replace(/\/\*[\s\S]*?\*\//g, "").replace(/(^|[^:"'\\])\/\/.*$/gm, "$1");
const main = strip(read(path.join(JAVA, "MainActivity.kt")));
const bridge = strip(read(path.join(JAVA, "WebAppBridge.kt")));
const store = strip(read(path.join(JAVA, "PassLimitStore.kt")));
const change = strip(read(path.join(JAVA, "PassLimitChange.kt")));
const schema = strip(read(path.join(JAVA, "SettingsSchema.kt")));

function body(src, startRe) {
  const m = startRe.exec(src);
  assert.ok(m, "anchor not found: " + startRe);
  const i = src.indexOf("{", m.index);
  let depth = 0, j = i;
  for (; j < src.length; j += 1) { if (src[j] === "{") depth += 1; else if (src[j] === "}" && --depth === 0) break; }
  return src.slice(i, j + 1);
}

// ---- defects ---------------------------------------------------------------

test("a new import while a decrypt runs does not leave `decrypting` stuck true", {
  todo: "breaker-29: MainActivity.kt clearHeldBackup() (called from requestImportSettings and onImportBytesRead) bumps the generation but never resets `decrypting`; the superseded decrypt then returns at the generation check BEFORE decrypting.set(false), so every later importWithPassphrase() hits compareAndSet(false,true), returns silently, and the dialog stays on 'submitting' forever"
}, () => {
  const clear = body(main, /private fun clearHeldBackup\(\)/);
  const finish = body(main, /fun importWithPassphrase\(passphrase: String\)/);
  const staleExit = finish.indexOf("generation != importGeneration.get()");
  const resetsBeforeStaleExit = /decrypting\.set\(false\)/.test(finish.slice(0, staleExit));
  assert.ok(/decrypting\.set\(false\)/.test(clear) || resetsBeforeStaleExit, "no path resets `decrypting` when a decrypt is superseded");
});

test("factory reset (storageClear) does not drop the pass limit and its pending hold outright", {
  todo: "breaker-29: WebAppBridge.kt storageClear() does prefs.edit().clear() and restores only the consent and the unlock ledger, so passDailyLimit, passCooldownMinutes and passLimitPending are erased at once: one tap on Factory reset turns the daily limit off immediately (storageRemove and import hold the same loosening until local midnight)"
}, () => {
  const clear = body(bridge, /fun storageClear\(\)/);
  assert.match(clear, /PassLimitChange|KEY_LIMIT|KEY_COOLDOWN|LIMIT_KEYS|KEY_PENDING/, "storageClear never consults the pass-limit state");
});

test("an encrypted backup held in memory is dropped when the page navigates or the app stops", {
  todo: "breaker-29: MainActivity.kt keeps heldBackup (the whole encrypted file) until the next import or onDestroy; the WebViewClient page-start callback only resets pageHandlesResults and there is no onStop clear, so a reload or leaving the app strands the bytes while the page has forgotten the dialog"
}, () => {
  const client = /WebViewSecurity\.client\([^)]*\)\s*\{([^}]*)\}/.exec(main);
  const onStop = /override fun onStop\(\)\s*\{([\s\S]*?)\n    \}/.exec(main);
  const covered = (client && /clearHeldBackup/.test(client[1])) || (onStop && /clearHeldBackup/.test(onStop[1]));
  assert.ok(covered, "no navigation or stop path calls clearHeldBackup");
});

test("an extension-encrypted backup the extension accepts is not refused by Android as too large", {
  todo: "breaker-29: MainActivity.kt MAX_IMPORT_BYTES is 2 MiB of FILE bytes but the extension accepts an envelope of up to 4 Mi characters (backup.js decryptEnvelope MAX_BYTES*2) wrapping a plaintext of up to 2 MiB; base64 inflates ciphertext by 4/3, so a plaintext above ~1.5 MiB exports fine and imports on the extension but Android reports too_large"
}, async () => {
  const backup = require("../extension/backup.js");
  const filler = "x".repeat(1_700_000);
  const plain = JSON.stringify({ _type: "fitshield-settings-backup", schema: 2, pad: filler });
  assert.ok(plain.length <= backup.MAX_BYTES, "the extension accepts this plaintext");
  const env = await backup.exportEncrypted(plain, "pw pw pw", { iterations: 100000, minIterations: 100000 });
  const cap = Number(/MAX_IMPORT_BYTES = ([\d* ]+)/.exec(main)[1].split("*").reduce((a, b) => a * Number(b), 1));
  assert.ok(Buffer.byteLength(env, "utf8") <= cap, `envelope ${Buffer.byteLength(env, "utf8")} bytes > Android cap ${cap}`);
});

test("cancelling a decrypt frees the single IO thread for the next import", {
  todo: "breaker-29: MainActivity.kt ioExecutor is a single thread shared by export encryption, file reads and decryption; cancelHeldImport() only flips a generation and PBKDF2 (up to 5,000,000 iterations from a hostile envelope) is not interruptible, so after Cancel the next Import or Export waits for the abandoned derivation to finish"
}, () => {
  assert.ok(!/ioExecutor[^=]*=[^\n]*newSingleThreadExecutor/.test(main), "decrypt shares the one IO thread");
});

// ---- guards (these hold) ---------------------------------------------------

test("guard: cancelHeldImport resets `decrypting`, so cancel then retry is not stuck", () => {
  assert.match(body(main, /fun cancelHeldImport\(\)/), /decrypting\.set\(false\)/);
});

test("guard: a stale decrypt result is dropped by the generation check before any state change", () => {
  const f = body(main, /fun importWithPassphrase\(passphrase: String\)/);
  assert.ok(f.indexOf("generation != importGeneration.get()") < f.indexOf("clearHeldBackup()"));
  assert.ok(f.indexOf("generation != importGeneration.get()") < f.indexOf("planAndPresentImport"));
});

test("guard: only wrongPassphraseOrCorrupt keeps the held bytes; the zeroing is in place", () => {
  assert.match(main, /if \(code != "wrongPassphraseOrCorrupt"\) clearHeldBackup\(\)/);
  assert.match(body(main, /private fun clearHeldBackup\(\)/), /heldBackup\?\.fill\(0\)[\s\S]*heldBackup = null/);
  assert.match(main, /onDestroy[\s\S]{0,400}clearHeldBackup\(\)/);
});

test("guard: iterations are bounded and the cap is checked before any PBKDF2, 10^9 included", () => {
  const crypto = read(path.join(JAVA, "BackupCrypto.kt"));
  const dec = body(crypto, /fun decrypt\(envelope/);
  assert.ok(dec.indexOf("MAX_ITERATIONS") > -1 && dec.indexOf("MAX_ITERATIONS") < dec.indexOf("key("));
  const env = read(path.join(JAVA, "BackupEnvelope.kt"));
  assert.match(env, /iterations > Int\.MAX_VALUE/);
  assert.match(env, /catch \(e: IllegalArgumentException\)\s*\{\s*throw damaged/);
});

test("guard: no passphrase or backup text reaches a log call", () => {
  for (const f of ["MainActivity.kt", "WebAppBridge.kt", "BackupCrypto.kt", "BackupEnvelope.kt", "BackupExport.kt"]) {
    for (const line of strip(read(path.join(JAVA, f))).split("\n")) {
      if (/\bLog\.\w\(|println\(|printStackTrace/.test(line)) assert.doesNotMatch(line, /passphrase|text|heldBackup|bytes/i, f + ": " + line.trim());
    }
  }
});

test("guard: JS and Kotlin agree on envelope field names, lengths, AAD and defaults", async () => {
  const crypto = read(path.join(JAVA, "BackupCrypto.kt"));
  const backup = require("../extension/backup.js");
  const env = JSON.parse(await backup.exportEncrypted("{}", "pw pw pw", { iterations: 100000, minIterations: 100000 }));
  assert.deepEqual(Object.keys(env), ["format", "v", "kdf", "cipher", "data"]);
  assert.deepEqual(Object.keys(env.kdf).sort(), ["iterations", "name", "salt"]);
  assert.deepEqual(Object.keys(env.cipher).sort(), ["iv", "name"]);
  assert.equal(Buffer.from(env.kdf.salt, "base64").length, Number(/SALT_BYTES = (\d+)/.exec(crypto)[1]));
  assert.equal(Buffer.from(env.cipher.iv, "base64").length, Number(/IV_BYTES = (\d+)/.exec(crypto)[1]));
  assert.equal(env.kdf.name, "PBKDF2-SHA256");
  assert.equal(env.cipher.name, "AES-GCM-256");
  assert.ok(crypto.includes('"$FORMAT:$VERSION"') && env.format === "fitshield-backup-encrypted" && env.v === 1);
  assert.match(crypto, /ITERATIONS = 600_000/);
});

test("guard: every limit-key bridge write is routed through PassLimitChange.apply", () => {
  for (const fn of ["storageSet", "storageSetChecked", "storageRemove"]) {
    const f = body(bridge, new RegExp("fun " + fn + "\\("));
    assert.match(f, /key in PassLimitChange\.LIMIT_KEYS/, fn);
    assert.match(f, /PassLimitChange\.apply\(/, fn);
  }
  // No other bridge write sets a limit key or the pending record.
  assert.doesNotMatch(bridge.replace(/fun storage(Set|SetChecked|Remove)\([\s\S]*?\n    }\n/g, ""), /putString\((PassLimitChange\.)?KEY_(LIMIT|COOLDOWN|PENDING)|"passDailyLimit"|"passCooldownMinutes"/);
});

test("guard: the pending record cannot be written by a page or imported from a file", () => {
  assert.match(bridge, /key == PassLimitChange\.KEY_PENDING/);
  assert.doesNotMatch(schema, /passLimitPending|passLimitEnforced/);
  assert.match(schema, /"passDailyLimit" to int\(0, 20\)/);
});

test("guard: a non-numeric limit value writes nothing (invalid_value), the odd spellings are numbers or refused", () => {
  assert.match(change, /if \(\(limitRaw != null && reqLimit == null\) \|\| \(cooldownRaw != null && reqCooldown == null\)\) return null/);
  assert.match(change, /toDoubleOrNull\(\)\?\.takeIf \{ it\.isFinite\(\) \}/);
  assert.match(store, /\?: return@synchronized false/);
  assert.match(body(bridge, /fun storageSet\(/), /invalid_value/);
  // Both outputs are re-encoded as clamped ints, so "1e3", " 0", "-1" can never be stored verbatim.
  assert.match(store, /putString\(KEY_LIMIT, state\.limit\.toString\(\)\)/);
});

// ---- extension grantPass with a hostile `site` -----------------------------

test("grantPass: a hostile or malformed `site` never grants a site pass", async () => {
  const { loadBackground } = require("./helpers/background-harness.js");
  const hostile = [undefined, null, "", "__proto__", "constructor", "toString", {}, [], ["x"], 0, -1, NaN, true,
    "a".repeat(100000), { key: "x" }, { toString() { return "x"; } }, "ＭＣＤＯＮＡＬＤＳ", "mcdonalds ", " MCDONALDS"];
  const bg = loadBackground({});
  for (const site of hostile) {
    for (const presetId of ["site10", "site30", "category", undefined, "__proto__", 7]) {
      const r = await bg.message({ type: "grantPass", site, presetId });
      assert.equal(r.granted === true, false, `site ${JSON.stringify(site) && String(JSON.stringify(site)).slice(0, 30)} preset ${String(presetId)} granted: ${JSON.stringify(r).slice(0, 120)}`);
    }
  }
  assert.equal((bg.store.passes || []).length, 0, "no pass was written");
});

test("grantPass: an all-sites preset with a junk `site` still carries no target from the junk", async () => {
  const { loadBackground } = require("./helpers/background-harness.js");
  for (const site of ["__proto__", {}, "x".repeat(5000)]) {
    const bg = loadBackground({});
    const r = await bg.message({ type: "grantPass", site, presetId: "all30" });
    if (r.granted) assert.ok(!JSON.stringify(r.pass).includes("__proto__") && JSON.stringify(r.pass).length < 2000, "junk must not be echoed into the pass");
  }
});
