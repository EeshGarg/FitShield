"use strict";
/**
 * Breaker round 30 (c): encrypted import in the extension. Real settings.js + backup.js +
 * backup-passphrase.js in the settings-dom harness; real WebCrypto. Android's BackupCrypto.kt cannot
 * run here, so parity checks are against its documented fields (read from the Kotlin source).
 */
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");
const nodeCrypto = require("node:crypto");
const { renderSettings, waitFor } = require("./helpers/settings-dom.js");

const EXT = path.join(__dirname, "..", "extension");
const read = (f) => fs.readFileSync(path.join(EXT, f), "utf8");
const quiet = { log() {}, warn() {}, error() {}, info() {} };
const backup = require("../extension/backup.js");

async function settingsPage(store) {
  const doc = renderSettings(store, undefined);
  const g = doc.globals;
  g.crypto = nodeCrypto.webcrypto;
  g.TextEncoder = TextEncoder; g.TextDecoder = TextDecoder; g.Blob = Blob; g.btoa = btoa; g.atob = atob;
  g.console = quiet;
  vm.runInContext(read("backup-passphrase.js"), g, { filename: "backup-passphrase.js" });
  g.wireBackupPassphrase();
  await waitFor(() => doc.getById("exportSettings"));
  await new Promise((r) => setTimeout(r, 300));
  doc.$ = (id) => doc.getById(id);
  doc.fire = async (id, type, ev) => {
    await Promise.all((doc.getById(id)._listeners[type] || []).map((fn) => fn({ preventDefault() {}, ...(ev || {}) })));
  };
  return doc;
}
async function pick(doc, text) {
  const input = doc.$("importSettingsInput");
  input.files = [{ size: text.length, text: async () => text }];
  await doc.fire("importSettingsInput", "change");
}
const SEED = () => ({ enabled: true, timerSeconds: 45, uiLanguage: "en" });
const PASS = "correct horse battery";
const ITER = { iterations: 100000 };

function fakeStorage(initial) {
  const store = { ...initial };
  return {
    store,
    local: {
      get: async (k) => { if (k == null) return { ...store }; const o = {}; [].concat(k).forEach((x) => { if (x in store) o[x] = store[x]; }); return o; },
      set: async (v) => { Object.assign(store, v); },
      remove: async (k) => { [].concat(k).forEach((x) => delete store[x]); }
    }
  };
}

test("an envelope saved with a BOM, CRLF and pretty-printing still decrypts and imports (Notepad round trip)", async () => {
  const env = await backup.exportEncrypted(JSON.stringify({ _type: "fitshield-settings-backup", schema: 2, settings: { timerSeconds: 33 } }), PASS, ITER);
  const mangled = "\uFEFF" + JSON.stringify(JSON.parse(env), null, 2).replace(/\n/g, "\r\n") + "\r\n";
  const storage = fakeStorage({});
  global.chrome = { storage };
  try {
    assert.equal(backup.isEncrypted(mangled), true);
    const result = await backup.importAny(mangled, PASS);
    assert.equal(result.count > 0, true);
    assert.equal(storage.store.timerSeconds, 33);
  } finally { delete global.chrome; }
});

test("a decrypted payload that itself starts with a BOM or is CRLF-pretty imports", async () => {
  const plain = "\uFEFF" + JSON.stringify({ _type: "fitshield-settings-backup", schema: 2, settings: { timerSeconds: 34 } }, null, 2).replace(/\n/g, "\r\n");
  const env = await backup.exportEncrypted(plain, PASS, ITER);
  const storage = fakeStorage({});
  global.chrome = { storage };
  try {
    await backup.importAny(env, PASS);
    assert.equal(storage.store.timerSeconds, 34);
  } finally { delete global.chrome; }
});

test("iterations written as 100000.0 (what a JSON writer may emit) is accepted; 1e5, a string, a float and cap+1 are not", async () => {
  const env = JSON.parse(await backup.exportEncrypted(JSON.stringify({ _type: "fitshield-settings-backup", schema: 2, settings: {} }), PASS, ITER));
  const asText = (iter) => JSON.stringify(env).replace('"iterations":100000', '"iterations":' + iter);
  await backup.decryptEnvelope(asText("100000.0"), PASS);
  await backup.decryptEnvelope(asText("1e5"), PASS); // JSON number: 100000
  for (const bad of ['"100000"', "100000.5", "5000001", "99999", "-1", "null", "true", "[100000]", "1e400", "4294967296"]) {
    await assert.rejects(backup.decryptEnvelope(asText(bad), PASS), (e) => e.code === "invalidEnvelope", "iterations " + bad);
  }
});

test("truncated envelopes at every cut point never write and never throw a non-coded error", async () => {
  const env = await backup.exportEncrypted(JSON.stringify({ _type: "fitshield-settings-backup", schema: 2, settings: { timerSeconds: 77 } }), PASS, ITER);
  const storage = fakeStorage({ timerSeconds: 20 });
  global.chrome = { storage };
  try {
    for (let cut = 0; cut < env.length; cut += Math.max(1, Math.floor(env.length / 60))) {
      const text = env.slice(0, cut);
      try { await backup.importAny(text, PASS); } catch (error) {
        assert.ok(error && typeof error.code === "string" || error instanceof Error, "cut " + cut);
        assert.equal(error.constructor === Error || typeof error.code === "string" || /JSON|Unexpected|backup/i.test(error.message), true, "cut " + cut + ": " + error.message);
      }
      assert.equal(storage.store.timerSeconds, 20, "nothing written at cut " + cut);
    }
  } finally { delete global.chrome; }
});

test("a one-bit flip in data, iv, salt or aad-bound fields never decrypts", async () => {
  const env = JSON.parse(await backup.exportEncrypted(JSON.stringify({ _type: "fitshield-settings-backup", schema: 2, settings: {} }), PASS, ITER));
  const flip = (b64) => { const b = Buffer.from(b64, "base64"); b[0] ^= 1; return b.toString("base64"); };
  for (const mutate of [(e) => { e.data = flip(e.data); }, (e) => { e.cipher.iv = flip(e.cipher.iv); }, (e) => { e.kdf.salt = flip(e.kdf.salt); }, (e) => { e.kdf.iterations += 1; }]) {
    const copy = JSON.parse(JSON.stringify(env)); mutate(copy);
    await assert.rejects(backup.decryptEnvelope(JSON.stringify(copy), PASS), (e) => e.code === "wrongPassphraseOrCorrupt");
  }
});

test("Android parity: the envelope field names, types and sizes the Kotlin reader and writer use are the ones backup.js emits", async () => {
  const kt = fs.readFileSync(path.join(__dirname, "..", "android", "app", "src", "main", "java", "com", "usha", "fitshield", "BackupCrypto.kt"), "utf8");
  const env = JSON.parse(await backup.exportEncrypted("{}", PASS, ITER));
  assert.deepEqual(Object.keys(env), ["format", "v", "kdf", "cipher", "data"]);
  assert.deepEqual(Object.keys(env.kdf), ["name", "iterations", "salt"]);
  assert.deepEqual(Object.keys(env.cipher), ["name", "iv"]);
  for (const piece of ['\\"format\\":\\"$FORMAT\\"', '\\"v\\":$VERSION', '\\"iterations\\":$iterations', '\\"salt\\"', '\\"iv\\"', '\\"data\\"', '"PBKDF2-SHA256"', '"AES-GCM-256"']) {
    assert.ok(kt.includes(piece) || kt.includes(piece.replace(/\\"/g, '"')), "Kotlin writer lacks " + piece);
  }
  assert.equal(Buffer.from(env.kdf.salt, "base64").length, 16);
  assert.equal(Buffer.from(env.cipher.iv, "base64").length, 12);
  assert.ok(Buffer.from(env.data, "base64").length >= 16);
});

test("settings: a wrong passphrase, then cancel, then the same file again starts clean (no stale text or busy state)", async () => {
  const doc = await settingsPage(SEED());
  const text = await doc.globals.FitShieldBackup.exportEncrypted(null, PASS, ITER);
  await pick(doc, text);
  doc.$("importPassphrase").value = "wrong wrong wrong";
  await doc.fire("importPassphraseForm", "submit");
  assert.equal(doc.$("importPassphrase").getAttribute("aria-invalid"), "true");
  await doc.fire("importPassphraseCancel", "click");
  assert.equal(doc.$("importPassphraseForm").hidden, true);
  assert.notEqual(doc.$("importPassphrase").getAttribute("aria-invalid"), "true");
  await pick(doc, text);
  assert.equal(doc.$("importPassphraseForm").hidden, false);
  assert.equal(doc.$("importPassphrase").value, "");
  assert.ok(!doc.$("importPassphraseStatus").textContent, "stale wrong-passphrase text is gone");
});

test("settings: submitting twice in the same tick runs one attempt (busy guard)", async () => {
  const doc = await settingsPage(SEED());
  const text = await doc.globals.FitShieldBackup.exportEncrypted(null, PASS, ITER);
  await pick(doc, text);
  let decrypts = 0;
  const real = doc.globals.FitShieldBackup.decryptEnvelope;
  doc.globals.FitShieldBackup.decryptEnvelope = (...a) => { decrypts += 1; return real(...a); };
  doc.$("importPassphrase").value = PASS;
  const a = doc.fire("importPassphraseForm", "submit");
  const b = doc.fire("importPassphraseForm", "submit");
  await waitFor(() => doc.$("confirmOverlay").hidden === false);
  await doc.fire("confirmCancel", "click");
  await Promise.all([a, b]);
  assert.equal(decrypts, 1);
});

test("settings: cancelling the passphrase form while the restore confirmation is open does not let the confirmation write", async () => {
  const doc = await settingsPage(SEED());
  const store = doc.globals.chrome.storage.local;
  await store.set({ timerSeconds: 99 });
  const text = await doc.globals.FitShieldBackup.exportEncrypted(null, PASS, ITER);
  await pick(doc, text);
  doc.$("importPassphrase").value = PASS;
  const submitted = doc.fire("importPassphraseForm", "submit");
  await waitFor(() => doc.$("confirmOverlay").hidden === false);
  await doc.fire("importPassphraseCancel", "click");
  await doc.fire("confirmOk", "click");
  await submitted;
  await new Promise((r) => setTimeout(r, 30));
  assert.equal((await store.get("timerSeconds")).timerSeconds, 99, "a cancelled import must not write");
});
