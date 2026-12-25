"use strict";
/**
 * Breaker round 7: the Android WebView UI as a user experiences it. The real
 * index.html + app.js and block.html + block.js run in the shared vm/DOM
 * harness (test/helpers/android-page.js) against stubbed bridges.
 *
 * Each test asserts the CORRECT behaviour. A test whose name starts with
 * "defect" fails until the owning lane fixes it; "sound" tests pin behaviour
 * that held up under attack.
 */

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");
const { loadPage, makeStorage } = require("./helpers/android-page.js");

// The page under test leaves some promises unawaited on purpose (2s poll).
// A rejection there is a defect to assert on, not a reason to kill the file.
process.on("unhandledRejection", () => {});

const ROOT = path.join(__dirname, "..");
const WEB = path.join(ROOT, "android", "app", "src", "main", "assets", "web");
const read = (p) => fs.readFileSync(p, "utf8");
const MESSAGES = JSON.parse(read(path.join(ROOT, "extension", "_locales", "en", "messages.json")));
function realT(key, subs) {
  const entry = MESSAGES[key];
  if (!entry) return key;
  let text = entry.message;
  const list = Array.isArray(subs) ? subs : (subs == null ? [] : [subs]);
  Object.entries(entry.placeholders || {}).forEach(([n, ph]) => { text = text.replace(new RegExp("\\$" + n + "\\$", "gi"), ph.content); });
  return text.replace(/\$(\d)/g, (_, d) => (list[Number(d) - 1] != null ? String(list[Number(d) - 1]) : ""));
}

const saveFailed = () => { const e = new Error("native"); e.reason = "save_failed"; e.action = "storageSet"; return e; };

function bridge(o = {}) {
  const storage = o.storage || makeStorage(o.stored);
  const state = { enabled: o.enabled !== false, a11y: !!o.a11y, setKeepAliveCalls: [] };
  const ab = {
    available: true,
    accessibilityEnabled: async () => state.a11y,
    overlayEnabled: async () => true,
    packageCount: async () => 10,
    list: o.list || (async () => []),
    openSettings() {}, openOverlaySettings() {},
    consentGiven: async () => true, recordConsent: async () => {}
  };
  if (o.keepAlive) {
    ab.keepAliveEnabled = async () => false;
    ab.setKeepAlive = o.setKeepAlive || (async (on) => { state.setKeepAliveCalls.push(on); });
  }
  const fitshield = {
    storage,
    blocking: {
      isEnabled: async () => state.enabled,
      flags: async (spec) => ({ ...spec }), // every key absent: its default
      enable: async () => { state.enabled = true; },
      disable: async () => { state.enabled = false; },
      rulesVersion: o.rulesVersion || (async () => "1.0.0")
    },
    stats: { get: async () => ({ blockedVisits: 0, blockedByApp: {} }) },
    theme: { getMode: async () => "dark", setMode: o.setMode || (async () => {}) },
    recipes: { loadEntries: async () => [] },
    importExport: { export() {}, import() {} },
    tabs: { create() {} },
    appBlocking: ab
  };
  return { fitshield, storage, state };
}

async function loadApp(o = {}) {
  const b = bridge(o);
  const page = loadPage({ html: "index.html", scripts: ["languages.js", "theme.js", "app.js"], fitshield: b.fitshield });
  if (o.preFocus) page.$(o.preFocus).focus();
  await page.settle();
  return Object.assign(page, b);
}

async function loadBlock(o = {}) {
  const calls = [];
  const info = { displayName: "Foodly", category: "delivery", timerSeconds: 0, unlockMinutes: 5, ...(o.info || {}) };
  const page = loadPage({
    html: "block.html",
    scripts: ["theme.js", "block.js"],
    fitshield: { storage: makeStorage(), stats: { get: async () => ({ blockedVisits: 3 }) }, recipes: { load: async () => null }, tabs: { create() {} } },
    androidBlock: {
      getInfo: o.getInfo || (() => JSON.stringify(info)),
      leave: () => calls.push("leave"),
      unlock: o.unlock ? (m) => { calls.push("unlock:" + m); return o.unlock(m); } : (m) => { calls.push("unlock:" + m); return JSON.stringify({ ok: true }); },
      openFitShield: () => calls.push("openFs")
    }
  });
  await page.settle();
  page.calls = calls;
  return page;
}

// ---- saves that fail must leave the screen showing what storage holds -------

test("defect: a rejected theme-mode save reverts to the last SAVED mode, not the mode at page load", async () => {
  let n = 0;
  const p = await loadApp({ stored: { androidWelcomed: true }, setMode: async () => { if (++n === 2) throw saveFailed(); } });
  const sel = p.$("themeMode");
  sel.value = "light"; sel.dispatch("change"); await p.settle();
  assert.equal(sel.value, "light");
  sel.value = "system"; sel.dispatch("change"); await p.settle();   // rejected
  assert.equal(sel.value, "light", "storage still holds light (page load was dark)");
});

function failingStorage(stored) {
  const s = makeStorage(stored);
  s.failNext = false;
  const set = s.set;
  s.set = async (o) => { if (s.failNext) throw saveFailed(); return set(o); };
  return s;
}

test("defect: timer duration input shows the stored value when its save is rejected", async () => {
  const storage = failingStorage({ androidWelcomed: true, timerSeconds: 60 });
  const p = await loadApp({ storage });
  storage.failNext = true;
  p.$("timerSeconds").value = "300"; p.$("timerSeconds").dispatch("change"); await p.settle();
  assert.equal(storage.data.timerSeconds, 60);
  assert.equal(p.$("timerSeconds").value, "60", "UI claims 300, storage holds 60");
});

test("defect: temporary-unlock minutes input shows the stored value when its save is rejected", async () => {
  const storage = failingStorage({ androidWelcomed: true, appUnlockMinutes: 5 });
  const p = await loadApp({ storage });
  storage.failNext = true;
  p.$("appUnlockMinutes").value = "120"; p.$("appUnlockMinutes").dispatch("change"); await p.settle();
  assert.equal(storage.data.appUnlockMinutes, 5);
  assert.equal(p.$("appUnlockMinutes").value, "5");
});

test("defect: schedule checkbox is put back when its save is rejected", async () => {
  const storage = failingStorage({ androidWelcomed: true, scheduleEnabled: false });
  const p = await loadApp({ storage });
  storage.failNext = true;
  p.$("scheduleEnabled").checked = true; p.$("scheduleEnabled").dispatch("change"); await p.settle();
  assert.notEqual(storage.data.scheduleEnabled, true);
  assert.equal(p.$("scheduleEnabled").checked, false, "box shows a schedule that does not exist");
});

test("defect: a focused pass-limit input shows the stored limit after a rejected save", async () => {
  const storage = failingStorage({ androidWelcomed: true, passDailyLimit: 0 });
  const p = await loadApp({ storage, preFocus: "passDailyLimit" });
  storage.failNext = true;
  p.$("passDailyLimit").value = "3"; p.$("passDailyLimit").dispatch("change"); await p.settle();
  assert.equal(p.doc.activeElement, p.$("passDailyLimit"));
  assert.ok(!storage.data.passDailyLimit, "not stored");
  assert.equal(p.$("passDailyLimit").value, "0", "a limit the user thinks is set, and is not");
});

// ---- keep-alive ----------------------------------------------------------------

test("defect: shim setKeepAlive rejects when native reports ok:false (checkbox cannot learn the truth otherwise)", async () => {
  const sb = { console, Promise, JSON, Error, Object, Array, String, Boolean, Math, Number,
    Android: { setKeepAlive: () => JSON.stringify({ action: "setKeepAlive", ok: false, reason: "save_failed" }) } };
  sb.self = sb; vm.createContext(sb);
  vm.runInContext(read(path.join(ROOT, "android", "web-src", "android-shim.js")), sb);
  let err = null;
  try { await sb.fitshield.appBlocking.setKeepAlive(true); } catch (e) { err = e; }
  assert.ok(err, "a failed keep-alive write resolved as success");
  assert.equal(err.reason, "save_failed");
});

test("defect: keep-alive checkbox reverts when setKeepAlive rejects", async () => {
  const p = await loadApp({ stored: { androidWelcomed: true }, keepAlive: true, setKeepAlive: async () => { throw saveFailed(); } });
  const box = p.$("keepAliveEnabled");
  box.checked = true; box.dispatch("change"); await p.settle();
  assert.equal(box.checked, false, "box says background protection is on; nothing was saved");
});

// ---- lists ------------------------------------------------------------------------

test("defect: the per-app list says when it shows only part of the apps", async () => {
  const apps = Array.from({ length: 100 }, (_, i) => ({ displayName: "App " + String(i).padStart(3, "0"), brandId: "b" + i }));
  const p = await loadApp({ stored: { androidWelcomed: true }, list: async () => apps });
  const rows = p.$("appList").querySelectorAll("button[data-brand]").length;
  const around = p.$("appList").parentNode.textContent;
  assert.ok(rows === 100 || /100/.test(around), `${rows} of 100 apps drawn with no count or note: apps past the 60th can only be found by searching`);
});

test("defect: the language list reaches every language without searching, or says it does not", async () => {
  const p = await loadApp({ stored: { androidWelcomed: true } });
  const total = p.sb.FITSHIELD_LANGUAGE_OPTIONS.filter((o) => o.value).length;
  const rows = p.$("langResults").querySelectorAll("button[data-lang]").length;
  assert.ok(rows === total || /\d/.test(p.$("langResults").parentNode.textContent.replace(/83|85/g, "")), `${rows} of ${total} languages listed, silently`);
});

test("defect: a malformed stored allow-list (object) does not blank the per-app list", async () => {
  const list = async () => [{ displayName: "Alpha", brandId: "alpha" }, { displayName: "Zed", brandId: "zed" }];
  const p = await loadApp({ stored: { androidWelcomed: true, appAllowBrands: { alpha: true } }, list });
  assert.equal(p.$("appList").querySelectorAll("button[data-brand]").length, 2);
});

test("defect: a malformed stored allow-list (string) does not allow apps named by its characters", async () => {
  const list = async () => [{ displayName: "A", brandId: "a" }];
  const p = await loadApp({ stored: { androidWelcomed: true, appAllowBrands: "alpha" }, list });
  const pill = p.$("appList").querySelectorAll("button[data-brand]")[0];
  assert.equal(pill.getAttribute("aria-pressed"), "true", "brand 'a' shown Allowed because 'alpha' contains the letter a");
});

// ---- status / bridge failures ---------------------------------------------------

test("defect: one failing bridge read (version) does not leave the headline at its placeholder", async () => {
  const p = await loadApp({ stored: { androidWelcomed: true }, rulesVersion: async () => { throw new Error("binder died"); } });
  assert.notEqual(p.$("statusText").textContent, "…", "status never resolved to On/Off/needs-service");
});

test("sound: revoking the accessibility service while open flips the headline and shows the setup prompt", async () => {
  const p = await loadApp({ stored: { androidWelcomed: true }, a11y: true });
  assert.equal(p.$("statusText").textContent, realT("androidStatusOn") === "androidStatusOn" ? "On — blocking apps" : realT("androidStatusOn"));
  assert.ok(p.$("appBlockSetup").hidden);
  p.state.a11y = false;
  await p.advance(2100);
  assert.ok(/not blocking yet/.test(p.$("statusText").textContent), p.$("statusText").textContent);
  assert.ok(!p.$("appBlockSetup").hidden);
  assert.ok(!p.$("a11yOpen").hidden);
});

test("sound: master switch off hides the setup prompt and says Turned off", async () => {
  const p = await loadApp({ stored: { androidWelcomed: true }, enabled: false, a11y: false });
  assert.ok(p.$("appBlockSetup").hidden);
  assert.ok(/Turned off|off/i.test(p.$("statusText").textContent));
});

// ---- theme: recoverability ---------------------------------------------------------

test("defect: choosing a text colour equal to the background still leaves readable text (and the Reset button)", async () => {
  const p = await loadApp({ stored: { androidWelcomed: true } });
  p.$("bgColor").value = "#336699"; p.$("bgColor").dispatch("input");
  p.$("textColor").value = "#336699"; p.$("textColor").dispatch("input");
  await p.settle();
  const T = p.sb.FitShieldTheme;
  const st = p.doc.documentElement.style;
  const ratio = T.contrast(T.hexToRgb(st["--text"]), T.hexToRgb(st["--bg"]));
  assert.ok(ratio >= 4.5, `text on background contrast ${ratio.toFixed(2)}:1; every label, including Reset theme, is invisible and stored`);
});

// ---- block screen ---------------------------------------------------------------------

test("defect: a double-tap on Open anyway asks native for ONE unlock", async () => {
  const p = await loadBlock();
  const btn = p.$("openAnyway");
  assert.ok(!btn.disabled);
  btn.click(); btn.click(); await p.settle();
  assert.equal(p.calls.filter((c) => c.startsWith("unlock")).length, 1, "each call spends a pass against the daily limit");
});

test("defect: a throwing unlock bridge does not escape the click handler silently", async () => {
  const p = await loadBlock({ unlock: () => { throw new Error("bridge gone"); } });
  assert.doesNotThrow(() => p.$("openAnyway").click());
  await p.settle();
  const said = (p.$("passLimitMsg").textContent || "") + (p.$("timerAnnounce").textContent || "");
  assert.ok(said.length > 0, "tap did nothing, no message");
});

test("defect: an unreadable getInfo does not drop the pause (friction fails closed)", async () => {
  const p = await loadBlock({ getInfo: () => "{not json" });
  assert.ok(p.$("openAnyway").disabled, "Open anyway usable instantly because the timer setting could not be read");
});

test("defect: a throwing getInfo does not drop the pause", async () => {
  const p = await loadBlock({ getInfo: () => { throw new Error("x"); } });
  assert.ok(p.$("openAnyway").disabled);
});

test("sound: a refused unlock keeps Open anyway disabled and announces when it returns", async () => {
  const at = Date.now() + 3600000;
  const p = await loadBlock({ unlock: () => JSON.stringify({ ok: false, reason: "cooldown", availableAt: at }) });
  p.$("openAnyway").click(); await p.settle();
  assert.ok(p.$("openAnyway").disabled);
  assert.ok(!p.$("passLimitMsg").hidden);
  assert.equal(p.$("passLimitMsg").getAttribute("role"), "status");
});
