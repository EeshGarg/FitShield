"use strict";
/**
 * Breaker round 44: Android WebView UI after the app has been away.
 *
 * Real index.html + theme.js + app.js in the shared vm harness. Each test states
 * the behaviour a user should see; no randomness.
 */
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");
const H = require("./helpers/android-ui-harness");

const WEB = H.WEB;
const MAIN_KT = path.join(H.ROOT, "android", "app", "src", "main", "java", "com", "usha", "fitshield", "MainActivity.kt");

async function load({ stored = {}, os = { light: false }, calls = [] } = {}) {
  const bridge = H.appBridge({ stored: { androidWelcomed: true, ...stored } });
  const { storage } = bridge;
  bridge.fitshield.theme = {
    getMode: async () => storage.data.themeMode || "system",
    setMode: async (m) => { await storage.set({ themeMode: m }); }
  };
  const rec = (name) => () => { calls.push(name); return Promise.resolve({ ok: true }); };
  bridge.fitshield.importExport = { export: rec("export"), import: rec("import"), importWithPassphrase: rec("importWithPassphrase"), cancelImport: rec("cancelImport") };
  const page = H.loadPage({ html: "index.html", scripts: [], fitshield: bridge.fitshield });
  const winListeners = {};
  const media = [];
  page.sb.addEventListener = (type, fn) => { (winListeners[type] = winListeners[type] || []).push(fn); };
  page.sb.matchMedia = (q) => ({
    get matches() { return /light/.test(q) && os.light; },
    addEventListener: (t, fn) => media.push(fn),
    addListener: (fn) => media.push(fn)
  });
  ["languages.js", "theme.js", "app.js"].forEach((f) => vm.runInContext(fs.readFileSync(path.join(WEB, f), "utf8"), page.sb, { filename: f }));
  await page.settle();
  const fire = async (detail) => { (winListeners["fitshield:native-result"] || []).forEach((fn) => fn({ detail })); await page.settle(); };
  const resume = async () => { page.doc.hidden = false; (page.doc.listeners.get("visibilitychange") || []).forEach((fn) => fn()); await page.settle(20); };
  const flipOs = async (light) => { os.light = light; media.forEach((fn) => fn({ matches: light })); await resume(); };
  return Object.assign(page, bridge, { fire, resume, flipOs, calls, os });
}
const bg = (p) => p.doc.documentElement.style["--bg"];
// The preset backgrounds, read from the shipped theme.js.
const themeSandbox = {};
themeSandbox.self = themeSandbox;
vm.runInNewContext(fs.readFileSync(path.join(WEB, "theme.js"), "utf8"), themeSandbox);
const { dark: { bg: DARK }, light: { bg: LIGHT } } = themeSandbox.FitShieldTheme.PRESETS;

test("theme 'System' still follows the phone after it was picked from the menu (next app start)", async () => {
  const first = await load({ os: { light: true } });
  first.$("themeMode").value = "system";
  first.$("themeMode").dispatch("change");
  await first.settle(20);
  const stored = { ...first.storage.data };
  const next = await load({ stored, os: { light: false } });
  assert.equal(bg(next), DARK, `stored themeColors=${JSON.stringify(stored.themeColors)} pins the light preset`);
});

test("theme 'System' follows a phone dark-mode switch while the app stays alive (uiMode is in configChanges)", async () => {
  const p = await load({ os: { light: true } });
  assert.equal(bg(p), LIGHT);
  await p.flipOs(false);
  assert.equal(bg(p), DARK, "inline preset written by theme.js overrides the prefers-color-scheme CSS");
});

test("coming back to the app refreshes the weekly recap along with the counters", async () => {
  const now = new Date();
  const day = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, "0")}-${String(now.getDate()).padStart(2, "0")}`;
  const p = await load({ stored: { stats: { history: [{ day, interruptions: 1 }] } } });
  const first = () => p.$("recapGrid").querySelectorAll("dd")[0].textContent;
  assert.equal(first(), "1");
  p.storage.data.stats = { history: [{ day, interruptions: 2 }] }; // a block while the app was in the background
  await p.resume();
  assert.equal(first(), "2");
});

test("coming back after local midnight shows the looser pass limit that has taken effect", async () => {
  const p = await load({ stored: { passDailyLimit: 1, passCooldownMinutes: 0, passLimitPending: { passDailyLimit: 5, passCooldownMinutes: 0, effectiveAt: Date.now() + 1000 } } });
  assert.equal(p.$("passLimitPendingNote").hidden, false);
  // Native settles the pending change on the next read (WebAppBridge.storageGetMany).
  p.storage.data.passDailyLimit = 5;
  delete p.storage.data.passLimitPending;
  await p.resume();
  assert.equal(p.$("passDailyLimit").value, "5");
  assert.equal(p.$("passLimitPendingNote").hidden, true, `stale note: ${p.$("passLimitPendingNote").textContent}`);
});

test("leaving the app at the passphrase prompt does not end in 'not a valid FitShield backup'", async () => {
  // What MainActivity.importWithPassphrase answers once onStop() has dropped the held bytes.
  const kt = fs.readFileSync(MAIN_KT, "utf8");
  const m = /if \(held == null\) \{\s*reportResult\("importSettings", false, "(\w+)"/.exec(kt);
  assert.ok(m, "could not find the held == null answer");
  const p = await load();
  p.$("importBtn").click(); await p.settle();
  await p.fire({ action: "import", ok: true, status: "needs_passphrase" });
  // user switches to a password manager (onStop), comes back, types, submits
  await p.resume();
  p.$("backupImportPass").value = "correct horse";
  p.$("backupImportForm").dispatch("submit"); await p.settle();
  await p.fire({ action: "importSettings", ok: false, reason: m[1] });
  assert.notEqual(p.$("nativeToast").textContent, H.MESSAGES.androidFailureInvalidBackup.message,
    "the file is fine; the app discarded it itself");
});

test("an accidental double tap on Factory reset does not erase everything", async () => {
  const p = await load({ stored: { blockedVisits: 41, appAllowBrands: ["x"] } });
  p.$("factoryReset").click();
  await p.advance(60); // a double tap, not a read-then-confirm
  p.$("factoryReset").click();
  await p.settle(20);
  assert.equal(p.storage.calls.clear, 0, "the confirm step was satisfied by the second half of a double tap");
});
