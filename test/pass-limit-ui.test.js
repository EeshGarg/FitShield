"use strict";
/**
 * The pass-limit UI: settings inputs, the block page, the popup line, Android's
 * settings inputs and Android's pause screen. Every test DRIVES the real page
 * script and reads back what it did.
 *
 * The locale catalogs gain the eight pass-limit keys from another lane, so the
 * "keys" tests run the page twice: with a catalog that lacks the keys (the page
 * must still say the sentence, in English) and with one that has them (the page
 * must use the catalog's text, with the right placeholders in the right order).
 */

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");
// The pages arm a timer at nextPassAt (up to hours away). A real page is torn down
// with its tab; here that timer would keep the test process alive, so long timers
// are unref'd. Short ones (the behaviour under test) still fire normally.
const realSetTimeout = global.setTimeout;
global.setTimeout = (...args) => {
  const timer = realSetTimeout(...args);
  if (timer && timer.unref && Number(args[1]) > 60000) timer.unref();
  return timer;
};


const { makeLazyDocument, settle } = require("./helpers/lazy-dom.js");
const web = require("./helpers/android-webview.js");
const { renderSettings } = require("./helpers/settings-dom.js");
const { loadBackground } = require("./helpers/background-harness.js");
const { waitFor } = require("./helpers/wait-for.js");
const core = require("../extension/fitshield-core.js");

const ROOT = path.join(__dirname, "..");
const EXT = path.join(ROOT, "extension");
const read = (rel) => fs.readFileSync(path.join(EXT, rel), "utf8");

const KEYS = {
  passLimitHeading: "Pass limits",
  passDailyLimitLabel: "Passes per day",
  passDailyLimitHelp: "How many temporary passes you can take each day. 0 means no limit.",
  passCooldownLabel: "Wait between passes (minutes)",
  passCooldownHelp: "Minimum time between two passes. 0 means no wait.",
  passesLeftToday: "$1 of $2 passes left today",
  passLimitReached: "You've used today's passes. More are available at $1.",
  passCooldownActive: "Next pass available at $1."
};

const sub = (text, subs) => text.replace(/\$(\d)/g, (m, d) => String(subs[Number(d) - 1] ?? ""));
const clock = (ms) => new Date(ms).toLocaleTimeString([], { hour: "numeric", minute: "2-digit" });

// ---------------------------------------------------------------------------
// Block page (extension/warning.js)
// ---------------------------------------------------------------------------

async function renderWarning(context, { catalog = false, grant = null } = {}) {
  const html = read("warning.html");
  const document = makeLazyDocument(html);
  const sent = [];
  const t = (key, subs) => (catalog && KEYS[key] ? sub(KEYS[key], subs || []) : key);
  const intervals = [];
  const win = {
    location: { search: "?site=doordash.com", href: "" },
    history: { length: 1, back() {} },
    matchMedia: () => ({ matches: true, addEventListener() {}, addListener() {} }),
    requestAnimationFrame: (fn) => { fn(); return 1; },
    setInterval: (fn) => { intervals.push(fn); return intervals.length; }, clearInterval() {}, setTimeout, clearTimeout
  };
  const store = new Map();
  const sandbox = {
    document, window: win, console: { log() {}, warn() {}, error() {}, info() {} },
    chrome: {
      runtime: {
        getURL: (p) => p,
        sendMessage: async (m) => {
          sent.push(m);
          if (m.type === "getBlockContext") return { ok: true, timerSeconds: 1, site: { domain: "doordash.com", label: "DoorDash" }, passDurationMinutes: 5, ...context };
          if (m.type === "grantPass") return grant || { ok: true, destination: "https://doordash.com/" };
          return { ok: true };
        }
      },
      storage: { local: { get: async () => ({}), set: async () => {} }, onChanged: { addListener() {} } }
    },
    FitShieldI18n: { t, categoryName: (c) => c, countryName: (c) => c, ready: Promise.resolve(), getLanguage: () => "en", onChange() {} },
    FitShieldRecipes: { loadCatalog: async () => { throw new Error("no catalog in this test"); } },
    sessionStorage: { getItem: (k) => store.get(k) ?? null, setItem: (k, v) => store.set(k, String(v)), removeItem: (k) => store.delete(k) },
    URLSearchParams, URL, Intl, Date, Math, JSON, Number, String, Array, Object, Set, Map, Promise, Error, RegExp, isNaN, parseInt, parseFloat,
    setTimeout, clearTimeout, setInterval: () => 0, clearInterval() {}, requestAnimationFrame: win.requestAnimationFrame,
    location: win.location, matchMedia: win.matchMedia
  };
  sandbox.self = sandbox; sandbox.globalThis = sandbox;
  vm.createContext(sandbox);
  vm.runInContext(read("warning.js"), sandbox, { filename: "warning.js" });
  await settle();
  const $ = (id) => document.getElementById(id);
  // The pause is driven by the page's own interval; run it to the end.
  const finishPause = async () => { for (let i = 0; i < 5; i++) { intervals.forEach((fn) => fn()); } await settle(); };
  return { $, sent, document, sandbox, win, finishPause };
}

const NOW = Date.now();
const LIMITED = { passDailyLimit: 3, passesLeftToday: 2, passesUsedToday: 1, nextPassAt: 0, passLimitReason: "", passCooldownMinutes: 0 };

test("block page: no limit set leaves the page exactly as before", async () => {
  const p = await renderWarning({ passesLeftToday: null, passesUsedToday: 0, nextPassAt: 0, passLimitReason: "", passDailyLimit: 0, passCooldownMinutes: 0 });
  assert.equal(p.$("passLimitNote").hidden, true);
  assert.equal(p.$("passLimitNote").textContent, "");
  // the locked/unlocked hint is still the ordinary one
  assert.equal(p.$("hint").textContent, "warningLockedHint");
});

test("block page: older worker answers without the fields behave as no limit", async () => {
  const p = await renderWarning({});
  assert.equal(p.$("passLimitNote").hidden, true);
  assert.equal(p.$("continue").disabled, true); // still locked by the timer, as before
});

test("block page: shows 'X of Y passes left today', English fallback and catalog text", async () => {
  for (const catalog of [false, true]) {
    const p = await renderWarning(LIMITED, { catalog });
    assert.equal(p.$("passLimitNote").hidden, false);
    assert.equal(p.$("passLimitNote").textContent, "2 of 3 passes left today", `catalog=${catalog}`);
  }
});

test("block page: a daily-limit refusal locks Continue and says when more are available", async () => {
  const at = NOW + 3 * 3600 * 1000;
  for (const catalog of [false, true]) {
    const p = await renderWarning({ ...LIMITED, passesLeftToday: 0, nextPassAt: at, passLimitReason: "daily-limit" }, { catalog });
    await p.finishPause();
    assert.equal(p.$("continue").disabled, true, "Continue must stay disabled");
    assert.equal(p.$("hint").textContent, `You've used today's passes. More are available at ${clock(at)}.`);
    assert.equal(p.$("passLimitNote").textContent, "0 of 3 passes left today");
  }
});

test("block page: a cooldown refusal uses the cooldown sentence", async () => {
  const at = NOW + 20 * 60 * 1000;
  const p = await renderWarning({ ...LIMITED, nextPassAt: at, passLimitReason: "cooldown" }, { catalog: true });
  assert.equal(p.$("hint").textContent, `Next pass available at ${clock(at)}.`);
  assert.equal(p.$("continue").disabled, true);
});

test("block page: with a pass available the pause still unlocks Continue", async () => {
  const p = await renderWarning(LIMITED);
  await p.finishPause();
  assert.equal(p.$("continue").disabled, false);
  assert.equal(p.$("hint").textContent, "warningUnlockedHint");
});

test("block page: a refusal that races a grant disables every option and announces why", async () => {
  const at = NOW + 2 * 3600 * 1000;
  const refusal = { ok: false, reason: "daily-limit", resetsAt: at, passesLeftToday: 0, nextPassAt: at, error: "English only" };
  const p = await renderWarning(LIMITED, { grant: refusal, catalog: true });
  await p.finishPause();
  await p.$("continue").click();
  const options = p.$("passOptions").children;
  assert.ok(options.length > 0);
  await options[0].click();
  await settle();
  assert.ok(p.sent.some((m) => m.type === "grantPass"));
  assert.ok(options.every((b) => b.disabled), "no dead-but-enabled option may remain");
  assert.equal(p.$("passNote").hidden, false);
  assert.equal(p.$("passNote").textContent, `You've used today's passes. More are available at ${clock(at)}.`);
  assert.equal(p.$("passNote").getAttribute("role"), null); // role comes from the markup
  assert.match(read("warning.html"), /id="passNote" role="alert"/);
  assert.equal(p.$("continue").disabled, true);
  assert.equal(p.$("passLimitNote").textContent, "0 of 3 passes left today");
  assert.equal(p.$("passCancel").disabled, false);
  assert.equal(p.$("passCancel").focused, true);
  assert.equal(p.win.location.href, "", "a refused pass must not navigate");
});

test("block page: a cooldown refusal from grantPass uses the cooldown key", async () => {
  const at = NOW + 600000;
  const refusal = { ok: false, reason: "cooldown", availableAt: at, passesLeftToday: 1, nextPassAt: at };
  const p = await renderWarning(LIMITED, { grant: refusal, catalog: true });
  await p.finishPause();
  await p.$("continue").click();
  await p.$("passOptions").children[0].click();
  await settle();
  assert.equal(p.$("passNote").textContent, `Next pass available at ${clock(at)}.`);
});

test("block page: the markup carries the note and no control is orphaned", () => {
  const html = read("warning.html");
  assert.match(html, /id="passLimitNote"/);
});

// ---------------------------------------------------------------------------
// Settings (extension/settings.html + settings.js)
// ---------------------------------------------------------------------------

test("settings markup: labelled, described, ranged like the engine", () => {
  const html = read("settings.html");
  for (const [id, max, help] of [["passDailyLimit", core.MAX_PASS_DAILY_LIMIT, "passDailyLimitHelp"], ["passCooldownMinutes", core.MAX_PASS_COOLDOWN_MINUTES, "passCooldownHelp"]]) {
    const input = new RegExp(`<input id="${id}"[^>]*>`).exec(html);
    assert.ok(input, id);
    assert.match(input[0], /type="number"/);
    assert.match(input[0], /min="0"/);
    assert.match(input[0], new RegExp(`max="${max}"`));
    assert.match(input[0], new RegExp(`aria-describedby="${help}[ "]`));
    assert.match(html, new RegExp(`<label for="${id}" data-i18n="[A-Za-z]+">`));
    assert.match(html, new RegExp(`id="${help}" data-i18n="`));
  }
  for (const key of Object.keys(KEYS).slice(0, 5)) assert.match(html, new RegExp(`data-i18n="${key}"`));
});

test("settings.js clamps with the engine's own normalizers and saves through storage", () => {
  const js = read("settings.js");
  assert.match(js, /core\.normalizePassDailyLimit\(passDailyLimitInput\.value\)/);
  assert.match(js, /core\.normalizePassCooldownMinutes\(passCooldownMinutesInput\.value\)/);
  // Limits are never written to storage by the page: the worker applies a
  // stricter value now and holds a looser one until midnight (setPassLimits).
  assert.match(js, /type: "setPassLimits"/);
  assert.doesNotMatch(js, /saveSettings\(\{ passDailyLimit/);
  assert.doesNotMatch(js, /saveSettings\(\{ passCooldownMinutes/);
  // Both keys are swept by "Reset blocking options" like every other blocking value.
  assert.match(/const BLOCKING_KEYS = \[[\s\S]*?\];/.exec(js)[0], /passDailyLimit[\s\S]*passCooldownMinutes/);
});

test("engine normalizers: the clamp the settings page relies on", () => {
  assert.equal(core.normalizePassDailyLimit(""), 0);
  assert.equal(core.normalizePassDailyLimit("abc"), 0);
  assert.equal(core.normalizePassDailyLimit(99), 20);
  assert.equal(core.normalizePassDailyLimit(-4), 0);
  assert.equal(core.normalizePassCooldownMinutes(500), 240);
  assert.equal(core.normalizePassCooldownMinutes("15"), 15);
});

/** Confirms Reset everything on the real Settings page over `store`. */
async function factoryReset(store, sendMessage) {
  const doc = renderSettings({ uiLanguage: "en" }, undefined);
  const { chrome } = doc.globals;
  const send = chrome.runtime.sendMessage;
  const sent = [];
  let cleared = 0;
  chrome.storage.local.get = async (keys) => {
    if (keys === null || keys === undefined) return { ...store };
    return Object.fromEntries([].concat(keys).filter((k) => k in store).map((k) => [k, store[k]]));
  };
  chrome.storage.local.set = async (o) => { Object.assign(store, o); };
  chrome.storage.local.remove = async (keys) => { [].concat(keys).forEach((k) => delete store[k]); };
  chrome.storage.local.clear = async () => { cleared += 1; };
  chrome.runtime.sendMessage = async (m) => {
    if (m.type !== "resetAll") return send(m);
    sent.push(m.type);
    return sendMessage(m);
  };
  await waitFor(() => doc.getById("factoryReset")._listeners.click);
  const fire = (id) => Promise.all(doc.getById(id)._listeners.click.map((fn) => fn({ preventDefault() {} })));
  const done = fire("factoryReset");
  await waitFor(() => doc.getById("confirmOverlay").hidden === false);
  await fire("confirmOk");
  await done;
  assert.deepEqual(sent, ["resetAll"], "the reset was not asked of the worker");
  assert.equal(cleared, 0, "storage.clear() would refund the day's passes");
}

const limited = () => ({
  timerSeconds: 30,
  passDailyLimit: 3,
  passCooldownMinutes: 10,
  passLedger: [Date.now() - 1000],
  passLimitEnforced: { passDailyLimit: 3, passCooldownMinutes: 10 }
});

function assertLimitsSurvived(store, before) {
  assert.equal(store.timerSeconds, undefined, "premise: the settings were reset");
  assert.equal(store.passDailyLimit, undefined);
  assert.deepEqual(JSON.parse(JSON.stringify(store.passLedger)), before.passLedger, "today's passes were refunded");
  assert.deepEqual(JSON.parse(JSON.stringify(store.passLimitEnforced)), before.passLimitEnforced, "the limit was released");
}

test("factory reset goes through the worker, and the ledger and enforced limits survive it", async () => {
  const before = limited();
  const bg = loadBackground({ schemaVersion: core.SCHEMA_VERSION, ...limited(), passLedger: before.passLedger });
  await factoryReset({}, (m) => bg.message(m, { id: "test", url: "chrome-extension://test/settings.html", frameId: 0 }));
  assertLimitsSurvived(bg.store, before);
});

test("factory reset with no worker keeps the ledger and enforced limits too", async () => {
  const before = limited();
  const store = { ...limited(), passLedger: before.passLedger };
  await factoryReset(store, () => { throw new Error("Could not establish connection."); });
  assertLimitsSurvived(store, before);
});

// ---------------------------------------------------------------------------
// Popup (extension/popup.js): shows the line, grants nothing
// ---------------------------------------------------------------------------

test("popup: the pass-limit line is info only, hidden when no limit is set", () => {
  const html = read("popup.html");
  assert.match(html, /<div id="passLimitLine" class="status" hidden><\/div>/);
  const js = read("popup.js");
  assert.doesNotMatch(js, /grantPass/); // the popup cannot grant, so there is no control to disable
  assert.match(js, /function renderPassLimitLine/);
  assert.match(js, /renderPassLimitLine\(state\)/);
});

async function renderPopupLine(state) {
  const document = makeLazyDocument(read("popup.html"));
  const fn = /function renderPassLimitLine\(state\) \{[\s\S]*?\n\}\n\nfunction tOrFallback[\s\S]*?\n\}\n/.exec(read("popup.js").replace(/\r\n/g, "\n"))[0];
  const sandbox = { document, Date, Number, String, clockText: clock, t: (k, s) => (state.__catalog && KEYS[k] ? sub(KEYS[k], s || []) : k) };
  vm.createContext(sandbox);
  vm.runInContext(fn + "; this.run = renderPassLimitLine;", sandbox);
  sandbox.run(state);
  return document.getElementById("passLimitLine");
}

test("popup line: hidden with no limit; count when set; reason when refused", async () => {
  const off = await renderPopupLine({ passDailyLimit: 0, passesLeftToday: null, passLimitReason: "" });
  assert.equal(off.hidden, true);
  const on = await renderPopupLine({ passDailyLimit: 3, passesLeftToday: 2, passLimitReason: "" });
  assert.equal(on.hidden, false);
  assert.equal(on.textContent, "2 of 3 passes left today");
  const at = NOW + 1800000;
  const cool = await renderPopupLine({ passDailyLimit: 0, passesLeftToday: null, passLimitReason: "cooldown", nextPassAt: at, __catalog: true });
  assert.equal(cool.hidden, false);
  assert.equal(cool.textContent, `Next pass available at ${clock(at)}.`);
  const gone = await renderPopupLine({ passDailyLimit: 3, passesLeftToday: 0, passLimitReason: "daily-limit", nextPassAt: at });
  assert.equal(gone.textContent, `0 of 3 passes left today You've used today's passes. More are available at ${clock(at)}.`);
});

// ---------------------------------------------------------------------------
// Android: settings inputs and the pause screen
// ---------------------------------------------------------------------------

test("android settings markup: labelled, described, ranged like the engine", () => {
  const html = web.readWeb("index.html");
  for (const [id, max, help] of [["passDailyLimit", core.MAX_PASS_DAILY_LIMIT, "passDailyLimitHelp"], ["passCooldownMinutes", core.MAX_PASS_COOLDOWN_MINUTES, "passCooldownHelp"]]) {
    const input = new RegExp(`<input id="${id}"[^>]*>`).exec(html)[0];
    assert.match(input, /min="0"/);
    assert.match(input, new RegExp(`max="${max}"`));
    assert.match(input, new RegExp(`aria-describedby="${help}[ "]`));
    assert.match(html, new RegExp(`<label for="${id}"`));
    assert.match(html, new RegExp(`id="${help}"`));
  }
  const app = web.readWeb("app.js");
  assert.match(app, new RegExp(`passDailyLimit: \\[0, ${core.MAX_PASS_DAILY_LIMIT}\\]`));
  assert.match(app, new RegExp(`passCooldownMinutes: \\[0, ${core.MAX_PASS_COOLDOWN_MINUTES}\\]`));
});

const INFO = { brandId: "mcdonalds", displayName: "McDonald's", category: "fast_food", foodCategory: "burger", foodType: "fast_food", specialties: ["burgers"], packageId: "com.mcdonalds.app", unlockMinutes: 5, timerSeconds: 0 };

async function pause(info, unlock) {
  const calls = [];
  const page = await web.loadPage({
    page: "block.html", script: "block.js", store: {},
    bridge: { getInfo: () => JSON.stringify({ ...INFO, ...info }), unlock: (m) => { calls.push(m); return unlock ? unlock(m) : JSON.stringify({ ok: true }); }, leave() {}, openFitShield() {} }
  });
  return { page, calls, btn: page.document.getElementById("openAnyway"), msg: page.document.getElementById("passLimitMsg") };
}

test("android block.js: no limit leaves 'Open anyway' working and unlock() called once", async () => {
  const p = await pause({});
  assert.equal(p.btn.disabled, false);
  assert.equal(p.msg.textContent, "");
  await p.btn.dispatch("click");
  assert.deepEqual(p.calls, [5]);
  assert.equal(p.msg.textContent, "");
});

test("android block.js: getInfo says refused, so the button is disabled with the daily-limit message", async () => {
  const at = Date.now() + 5 * 3600 * 1000;
  const p = await pause({ passesLeftToday: 0, nextPassAt: at });
  assert.equal(p.btn.disabled, true);
  assert.match(p.msg.textContent, /today's passes|passLimitReached/);
  await p.btn.dispatch("click");
  assert.deepEqual(p.calls, [], "a disabled button must not call unlock");
});

test("android block.js: getInfo cooldown (passes left, next pass in the future) uses the cooldown message", async () => {
  const p = await pause({ passesLeftToday: 2, nextPassAt: Date.now() + 600000 });
  assert.equal(p.btn.disabled, true);
  assert.match(p.msg.textContent, /Next pass available|passCooldownActive/);
});

test("android block.js: an expired nextPassAt is not a refusal", async () => {
  const p = await pause({ passesLeftToday: 1, nextPassAt: Date.now() - 1000 });
  assert.equal(p.btn.disabled, false);
});

test("android block.js: unlock() refusing in a race disables the button and announces it", async () => {
  const at = Date.now() + 3600000;
  const p = await pause({}, () => JSON.stringify({ ok: false, reason: "cooldown", availableAt: at, passesLeftToday: 1, nextPassAt: at }));
  assert.equal(p.btn.disabled, false);
  await p.btn.dispatch("click");
  assert.equal(p.calls.length, 1);
  assert.equal(p.btn.disabled, true);
  assert.match(p.msg.textContent, /Next pass available|passCooldownActive/);
  assert.equal(p.msg.getAttribute("role"), "status");
  await p.btn.dispatch("click");
  assert.equal(p.calls.length, 1, "while the refusal stands the button stays dead-but-explained");
});

test("android block.js: a refusal from unlock() clears itself when nextPassAt arrives", async () => {
  // nextPassAt is taken when unlock() answers, not before the page loads: on a
  // loaded runner page setup can outlast a fixed offset, which would hand the page
  // a refusal that has already expired (a separate defect, see
  // test/block-refusal-countdown.test.js).
  const p = await pause({}, () => {
    const at = Date.now() + 300;
    return JSON.stringify({ ok: false, reason: "cooldown", availableAt: at, passesLeftToday: 1, nextPassAt: at });
  });
  await p.btn.dispatch("click");
  assert.equal(p.btn.disabled, true);
  await waitFor(() => p.btn.disabled === false);
  assert.equal(p.btn.disabled, false, "the cooldown ended; the button comes back");
  assert.equal(p.msg.textContent, "");
  assert.equal(p.msg.hidden, true);
});

test("android block.js: daily-limit refusal from unlock() and tolerant of old/odd returns", async () => {
  const at = Date.now() + 3600000;
  const p = await pause({}, () => JSON.stringify({ ok: false, reason: "daily-limit", resetsAt: at }));
  await p.btn.dispatch("click");
  assert.equal(p.btn.disabled, true);
  assert.match(p.msg.textContent, /today's passes|passLimitReached/);
  for (const odd of [undefined, "", "not json", "null", "{}"]) {
    const q = await pause({}, () => odd);
    await q.btn.dispatch("click");
    assert.equal(q.btn.disabled, false, JSON.stringify(odd));
    assert.equal(q.msg.textContent, "");
  }
});

test("android block.html: the message region exists and is a polite status", () => {
  assert.match(web.readWeb("block.html"), /id="passLimitMsg" role="status" aria-live="polite" hidden/);
});
