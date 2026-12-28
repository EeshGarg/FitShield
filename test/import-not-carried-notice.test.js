"use strict";
/**
 * Imports say what they could not carry between platforms.
 *
 * Android: app.js shows one line per `notCarried` item in its existing polite live
 * region (#nativeToast), from the `fitshield:native-result` event and, because the
 * import reloads the page right after, from Android.lastResult() on the next load
 * (once). Extension: settings.js builds the success notice with the theme sentence;
 * welcome.js uses importFromTextDetailed. The page scripts are run for real where
 * the harness allows; the Kotlin side is pinned in cross-platform-import.test.js.
 */

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");

const { loadPage, makeStorage } = require("./helpers/android-page.js");

const ROOT = path.join(__dirname, "..");
const read = (...p) => fs.readFileSync(path.join(ROOT, ...p), "utf8");
const EN = JSON.parse(read("extension", "_locales", "en", "messages.json"));
const TOAST = "nativeToast";

async function loadApp(android, sessionStorage, navType = "reload") {
  const storage = makeStorage({ androidWelcomed: true });
  const fitshield = {
    storage,
    blocking: { isEnabled: async () => true, flags: async (spec) => ({ ...spec }), enable: async () => {}, disable: async () => {}, rulesVersion: async () => "1.0.0" },
    stats: { get: async () => ({ blockedVisits: 0, blockedByApp: {} }) },
    theme: { getMode: async () => "dark", setMode: async () => {} },
    recipes: { loadEntries: async () => [] },
    importExport: { export() {}, import() {} },
    tabs: { create() {} },
    appBlocking: {
      available: true, accessibilityEnabled: async () => true, overlayEnabled: async () => true,
      packageCount: async () => 10, list: async () => [], openSettings() {}, openOverlaySettings() {},
      consentGiven: async () => true, recordConsent: async () => {}
    }
  };
  const page = loadPage({ html: "index.html", scripts: ["languages.js", "theme.js"], fitshield, android });
  if (sessionStorage) page.sb.sessionStorage = sessionStorage;
  page.sb.performance.getEntriesByType = () => [{ type: navType }];
  vm.runInContext(read("android", "app", "src", "main", "assets", "web", "app.js"), page.sb, { filename: "app.js" });
  await page.settle();
  return page;
}

const memStorage = () => {
  const m = new Map();
  return { getItem: (k) => (m.has(k) ? m.get(k) : null), setItem: (k, v) => m.set(k, String(v)) };
};

test("android: an import with notCarried schedule and theme shows both lines in the live region", async () => {
  const p = await loadApp({}, memStorage());
  const node = p.$(TOAST);
  assert.equal(node.getAttribute("role"), "status");
  assert.equal(node.getAttribute("aria-live"), "polite");
  p.sb.__fire({ action: "importSettings", ok: true, count: 5, notCarried: ["schedule", "theme"] });
  assert.ok(node.textContent.includes(EN.importNotCarriedSchedule.message), node.textContent);
  assert.ok(node.textContent.includes(EN.importNotCarriedTheme.message), node.textContent);
  assert.equal(node.dataset.kind, "info");
});

test("android: a clean import, an unknown item, or a failure shows no not-carried line", async () => {
  const p = await loadApp({}, memStorage());
  const node = p.$(TOAST);
  p.sb.__fire({ action: "importSettings", ok: true, count: 5 });
  p.sb.__fire({ action: "importSettings", ok: true, count: 5, notCarried: [] });
  p.sb.__fire({ action: "importSettings", ok: true, count: 5, notCarried: ["bogus", 7, null] });
  p.sb.__fire({ action: "importSettings", ok: true, count: 5, notCarried: "schedule" });
  p.sb.__fire({ action: "exportSettings", ok: true, notCarried: ["theme"] });
  assert.equal(node.textContent, "");
  p.sb.__fire({ action: "importSettings", ok: false, reason: "invalid_backup", notCarried: ["theme"] });
  assert.ok(!node.textContent.includes("theme colors"), "a failed import reports the failure only");
});

test("android: the event and the read-back after the reload announce once", async () => {
  const session = memStorage();
  const result = JSON.stringify({ action: "importSettings", ok: true, count: 3, notCarried: ["theme"] });
  const first = await loadApp({ lastResult: () => "" }, session);
  first.sb.__fire(JSON.parse(result));
  const node = first.$(TOAST);
  const textNode = node.childNodes[0];
  first.sb.__fire(JSON.parse(result));
  assert.equal(node.childNodes[0], textNode, "same event twice is not re-announced");
  // The page the import reloads says it once; any load after that is silent.
  const second = await loadApp({ lastResult: () => result }, session);
  assert.equal(second.$(TOAST).textContent, EN.importNotCarriedTheme.message);
  const third = await loadApp({ lastResult: () => result }, session);
  assert.equal(third.$(TOAST).textContent, "");
});

test("android: when the event was lost to the reload, the next page load shows the lines", async () => {
  const result = JSON.stringify({ action: "importSettings", ok: true, count: 3, notCarried: ["schedule"] });
  const p = await loadApp({ lastResult: () => result }, memStorage());
  assert.equal(p.$(TOAST).textContent, EN.importNotCarriedSchedule.message);
});

test("android: a throwing or unreadable lastResult does not break the page", async () => {
  for (const lastResult of [() => { throw new Error("boom"); }, () => "not json", () => "null", () => '{"action":"exportSettings","ok":true,"notCarried":["theme"]}']) {
    const p = await loadApp({ lastResult }, memStorage());
    assert.equal(p.$(TOAST).textContent, "");
  }
});

test("extension settings: the import notice names the theme only when something was not carried", () => {
  const src = read("extension", "settings.js");
  const m = src.match(/function importResultNotice\([\s\S]*?\n}\n/);
  assert.ok(m, "importResultNotice exists");
  const t = (k, subs) => (k === "importSuccessNotice" ? `Restored ${subs[0]} settings from the backup.` : k);
  const tOr = (k, fallback) => fallback;
  const sb = { t, tOr };
  vm.createContext(sb);
  vm.runInContext(m[0] + "\nthis.f = importResultNotice;", sb);
  assert.equal(sb.f(4, []), "Restored 4 settings from the backup.");
  assert.equal(sb.f(4, undefined), "Restored 4 settings from the backup.");
  assert.equal(sb.f(4, ["themeColors"]), "Restored 4 settings from the backup. " + EN.importNotCarriedTheme.message);
  // The real import path feeds it the validated settings' notCarried.
  assert.match(src, /importResultNotice\(restored, FitShieldBackup\.notCarried\(settings\)\)/);
});

test("extension welcome: the wizard import uses the detailed result and names what was not carried", () => {
  const src = read("extension", "welcome.js");
  // The detailed import receives the DECRYPTED text, and only after the cancel check:
  // a cancel during decryption must stop before anything is written (breaker 27).
  assert.match(src, /const plain = passphrase \? await FitShieldBackup\.decryptEnvelope\(text, passphrase\) : text;/);
  const write = src.indexOf("importFromTextDetailed(plain)");
  const cancelCheck = src.indexOf("cancelled()) return;");
  assert.ok(write > 0, "the wizard imports the decrypted text with importFromTextDetailed");
  assert.ok(cancelCheck > 0 && cancelCheck < write, "the cancel check runs before the import writes");
  assert.doesNotMatch(src, /FitShieldBackup\.importFromText\(/);
  assert.match(src, /importNotCarriedTheme/);
});

test("every locale defines both not-carried messages, without placeholders", () => {
  for (const code of fs.readdirSync(path.join(ROOT, "extension", "_locales"))) {
    const m = JSON.parse(read("extension", "_locales", code, "messages.json"));
    for (const key of ["importNotCarriedTheme", "importNotCarriedSchedule"]) {
      assert.ok(m[key] && m[key].message.trim(), `${code}.${key}`);
      assert.ok(!/\$\w+\$|\$[1-9]/.test(m[key].message), `${code}.${key} has a placeholder`);
    }
  }
  assert.ok(EN.importNotCarriedTheme.description && EN.importNotCarriedSchedule.description);
});
