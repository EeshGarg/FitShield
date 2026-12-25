"use strict";
/**
 * Encrypted backup UI: the settings export/import forms and the welcome import form.
 *
 * Both pages run for real in a vm (settings via test/helpers/settings-dom.js, welcome via
 * test/helpers/lazy-dom.js) with the real backup.js and node's webcrypto behind them, so
 * the round trip below is the production export, the production envelope and the production
 * import. Passphrases must be cleared from the fields after every outcome.
 */

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");
const nodeCrypto = require("node:crypto");

const { renderSettings, waitFor } = require("./helpers/settings-dom.js");
const { makeLazyDocument, settle } = require("./helpers/lazy-dom.js");

const EXT = path.join(__dirname, "..", "extension");
const read = (f) => fs.readFileSync(path.join(EXT, f), "utf8");
const quiet = { log() {}, warn() {}, error() {}, info() {} };

// ---------------------------------------------------------------------------
// Settings harness
// ---------------------------------------------------------------------------

async function settingsPage(store) {
  const doc = renderSettings(store, undefined);
  const g = doc.globals;
  g.crypto = nodeCrypto.webcrypto;
  g.TextEncoder = TextEncoder; g.TextDecoder = TextDecoder; g.Blob = Blob;
  g.btoa = btoa; g.atob = atob;
  g.console = quiet;
  // The scripts' anchors need click()/remove(); capture what would be downloaded.
  const downloads = [];
  const realCreate = doc.document.createElement;
  doc.document.createElement = (tag) => {
    const el = realCreate(tag);
    if (tag === "a") {
      el.click = () => downloads.push({ name: el.download, blob: el._blob });
      el.remove = () => {};
    }
    return el;
  };
  g.URL = class extends URL {
    static createObjectURL(blob) { lastBlob = blob; return "blob:test"; }
    static revokeObjectURL() {}
  };
  let lastBlob = null;
  const origAppend = doc.document.body.appendChild.bind(doc.document.body);
  doc.document.body.appendChild = (n) => { if (n.tagName === "A") n._blob = lastBlob; return origAppend(n); };
  // renderSettings runs a fixed script list that predates backup-passphrase.js, so load the
  // shared script here and let settings.js wire it (the page loads it before settings.js).
  vm.runInContext(read("backup-passphrase.js"), g, { filename: "backup-passphrase.js" });
  g.wireBackupPassphrase();
  await waitFor(() => doc.getById("exportSettings"));
  await new Promise((r) => setTimeout(r, 300));
  doc.downloads = downloads;
  doc.$ = (id) => doc.getById(id);
  doc.fire = async (id, type, ev) => {
    const el = doc.getById(id);
    await Promise.all((el._listeners[type] || []).map((fn) => fn({ preventDefault() {}, ...(ev || {}) })));
  };
  return doc;
}

async function toggleEncrypt(doc, on) {
  doc.$("backupEncryptToggle").checked = on;
  await doc.fire("backupEncryptToggle", "change");
}

async function pickSettingsFile(doc, text) {
  const input = doc.$("importSettingsInput");
  input.files = [{ size: text.length, text: async () => text }];
  await doc.fire("importSettingsInput", "change");
}

const SEED = () => ({ enabled: true, timerSeconds: 45, uiLanguage: "en" });

// ---------------------------------------------------------------------------
// Settings: export
// ---------------------------------------------------------------------------

test("settings: the encrypt toggle reveals labelled password fields and the warning", async () => {
  const doc = await settingsPage(SEED());
  assert.equal(doc.$("backupEncryptFields").hidden, true, "hidden until asked for");
  await toggleEncrypt(doc, true);
  assert.equal(doc.$("backupEncryptFields").hidden, false);
  for (const id of ["backupPassphrase", "backupPassphraseConfirm"]) {
    const el = doc.$(id);
    assert.equal(el.getAttribute("type"), "password");
    assert.equal(el.getAttribute("autocomplete"), "new-password");
  }
  assert.ok(doc.$("backupPassphraseLabel").textContent.length > 0);
  assert.notEqual(doc.$("backupPassphraseLabel").textContent, doc.$("backupPassphraseConfirmLabel").textContent);
  assert.equal(doc.$("backupEncryptError").getAttribute("role"), "status");
  await toggleEncrypt(doc, false);
  assert.equal(doc.$("backupEncryptFields").hidden, true);
});

test("settings: empty or mismatched passphrases block the export with a field-level error", async () => {
  const doc = await settingsPage(SEED());
  await toggleEncrypt(doc, true);
  await doc.fire("exportSettings", "click");
  assert.equal(doc.$("backupPassphrase").getAttribute("aria-invalid"), "true");
  assert.ok(doc.$("backupEncryptError").textContent.length > 0);
  assert.equal(doc.downloads.length, 0);

  doc.$("backupPassphrase").value = "correct horse";
  doc.$("backupPassphraseConfirm").value = "correct hors";
  await doc.fire("exportSettings", "click");
  assert.equal(doc.$("backupPassphraseConfirm").getAttribute("aria-invalid"), "true");
  assert.ok(doc.$("backupEncryptError").textContent.length > 0);
  assert.equal(doc.downloads.length, 0, "nothing is written on a mismatch");
});

test("settings: an unchecked export is the plain backup, as before", async () => {
  const doc = await settingsPage(SEED());
  await doc.fire("exportSettings", "click");
  assert.equal(doc.downloads.length, 1);
  assert.equal(doc.downloads[0].name, "fitshield-settings.json");
  const text = await doc.downloads[0].blob.text();
  assert.equal(doc.globals.FitShieldBackup.isEncrypted(text), false);
});

test("settings: encrypted export round-trips through the import form, and the fields are cleared", async () => {
  const doc = await settingsPage(SEED());
  await toggleEncrypt(doc, true);
  doc.$("backupPassphrase").value = "correct horse battery";
  doc.$("backupPassphraseConfirm").value = "correct horse battery";
  await doc.fire("exportSettings", "click");
  assert.equal(doc.downloads.length, 1);
  assert.equal(doc.downloads[0].name, "fitshield-settings.encrypted.json");
  const text = await doc.downloads[0].blob.text();
  assert.ok(doc.globals.FitShieldBackup.isEncrypted(text));
  assert.ok(!text.includes("timerSeconds"), "the envelope does not carry readable settings");
  assert.equal(doc.$("backupPassphrase").value, "", "cleared after export");
  assert.equal(doc.$("backupPassphraseConfirm").value, "", "cleared after export");

  // Change the profile, then import the encrypted file back.
  const store = doc.globals.chrome.storage.local;
  await store.set({ timerSeconds: 99 });
  await pickSettingsFile(doc, text);
  assert.equal(doc.$("importPassphraseForm").hidden, false, "inline form, no window.prompt");
  assert.equal(doc.$("importPassphrase").getAttribute("type"), "password");

  // Wrong passphrase first: error shown, form kept, nothing changed.
  doc.$("importPassphrase").value = "nope nope nope";
  await doc.fire("importPassphraseForm", "submit");
  assert.equal(doc.$("importPassphraseForm").hidden, false);
  assert.equal(doc.$("importPassphrase").getAttribute("aria-invalid"), "true");
  assert.equal(doc.$("importPassphrase").value, "", "cleared after failure");
  assert.match(doc.$("importPassphraseStatus").textContent, /Wrong passphrase/);
  assert.equal((await store.get("timerSeconds")).timerSeconds, 99, "a wrong passphrase changes nothing");

  // Right passphrase: confirmation dialog, then restored.
  doc.$("importPassphrase").value = "correct horse battery";
  const submitted = doc.fire("importPassphraseForm", "submit");
  await waitFor(() => doc.$("confirmOverlay").hidden === false);
  await doc.fire("confirmOk", "click");
  await submitted;
  assert.equal((await store.get("timerSeconds")).timerSeconds, 45, "restored from the encrypted backup");
  assert.equal(doc.$("importPassphrase").value, "");
  assert.equal(doc.$("importPassphraseForm").hidden, true);
});

test("settings: cancelling the passphrase form clears it and changes nothing", async () => {
  const doc = await settingsPage(SEED());
  const text = await doc.globals.FitShieldBackup.exportEncrypted(null, "pass phrase here", { iterations: 100000 });
  await pickSettingsFile(doc, text);
  doc.$("importPassphrase").value = "half typed";
  await doc.fire("importPassphraseCancel", "click");
  assert.equal(doc.$("importPassphrase").value, "");
  assert.equal(doc.$("importPassphraseForm").hidden, true);
  assert.match(doc.$("backupNotice").textContent, /./);
});

test("settings: a plain import is unchanged (no passphrase form)", async () => {
  const doc = await settingsPage(SEED());
  const picked = pickSettingsFile(doc, JSON.stringify({ enabled: true, timerSeconds: 20 }));
  await waitFor(() => doc.$("confirmOverlay").hidden === false);
  assert.equal(doc.$("importPassphraseForm").hidden, true);
  await doc.fire("confirmCancel", "click");
  await picked;
  await new Promise((r) => setTimeout(r, 20));
  assert.equal((await doc.globals.chrome.storage.local.get("timerSeconds")).timerSeconds, 45);
});

// ---------------------------------------------------------------------------
// Welcome
// ---------------------------------------------------------------------------

function welcomePage(store) {
  const document = makeLazyDocument(read("welcome.html"), { strict: true });
  const winListeners = {};
  const sandbox = {
    document,
    window: { matchMedia: () => ({ matches: false }), addEventListener: (t, fn) => { (winListeners[t] = winListeners[t] || []).push(fn); } },
    console: quiet,
    crypto: nodeCrypto.webcrypto, TextEncoder, TextDecoder, btoa, atob,
    chrome: {
      runtime: { getURL: (p) => p, sendMessage: async () => ({ ok: true }) },
      storage: {
        local: {
          get: async (keys) => {
            if (keys === null || keys === undefined) return { ...store };
            const out = {};
            (Array.isArray(keys) ? keys : [keys]).forEach((k) => { if (k in store) out[k] = store[k]; });
            return out;
          },
          set: async (obj) => { Object.assign(store, obj); },
          remove: async (keys) => { (Array.isArray(keys) ? keys : [keys]).forEach((k) => delete store[k]); }
        },
        onChanged: { addListener() {} }
      }
    },
    URL, URLSearchParams, Intl, Date, Math, JSON, Number, String, Array, Object, Set, Map, Promise, Error, RegExp,
    Uint8Array, ArrayBuffer, isNaN, parseInt, parseFloat, setTimeout, clearTimeout, setInterval: () => 0, clearInterval() {}
  };
  sandbox.self = sandbox; sandbox.globalThis = sandbox;
  vm.createContext(sandbox);
  for (const f of ["fitshield-core.js", "backup.js", "backup-passphrase.js", "welcome.js"]) vm.runInContext(read(f), sandbox, { filename: f });
  return { $: (id) => document.getElementById(id), store, winListeners, FitShieldBackup: sandbox.FitShieldBackup };
}

async function welcomePick(w, text) {
  const input = w.$("importInput");
  input.files = [{ size: text.length, text: async () => text }];
  await input.fire("change");
  await settle();
}

test("welcome: an encrypted file opens the inline passphrase form; wrong then right passphrase", async () => {
  const store = { timerSeconds: 45 };
  const w = welcomePage(store);
  await settle();
  const text = await w.FitShieldBackup.exportEncrypted({ enabled: true, timerSeconds: 20 }, "welcome pass phrase", { iterations: 100000 });
  await welcomePick(w, text);
  assert.equal(w.$("importPassphraseForm").hidden, false);
  assert.equal(w.$("importPassphrase").focused, true);
  assert.equal(w.$("importNotice").getAttribute("role") || "status", "status");

  w.$("importPassphrase").value = "wrong wrong wrong";
  await w.$("importPassphraseForm").fire("submit");
  await settle();
  assert.equal(w.$("importPassphraseForm").hidden, false, "form kept for another try");
  assert.equal(w.$("importPassphrase").getAttribute("aria-invalid"), "true");
  assert.equal(w.$("importPassphrase").value, "");
  assert.match(w.$("importNotice").textContent, /Wrong passphrase|backupError_wrong/);
  assert.equal(store.timerSeconds, 45, "nothing changed");

  w.$("importPassphrase").value = "welcome pass phrase";
  await w.$("importPassphraseForm").fire("submit");
  await settle();
  assert.equal(store.timerSeconds, 20);
  assert.equal(w.$("importPassphrase").value, "");
  assert.equal(w.$("importPassphraseForm").hidden, true);
});

test("welcome: cancel clears the passphrase; a plain file imports exactly as before", async () => {
  const store = { timerSeconds: 45 };
  const w = welcomePage(store);
  await settle();
  const text = await w.FitShieldBackup.exportEncrypted({ enabled: true, timerSeconds: 20 }, "welcome pass phrase", { iterations: 100000 });
  await welcomePick(w, text);
  w.$("importPassphrase").value = "typed";
  await w.$("importPassphraseCancel").click();
  assert.equal(w.$("importPassphrase").value, "");
  assert.equal(w.$("importPassphraseForm").hidden, true);

  await welcomePick(w, JSON.stringify({ enabled: true, timerSeconds: 30 }));
  assert.equal(w.$("importPassphraseForm").hidden, true);
  assert.equal(store.timerSeconds, 30);
});
