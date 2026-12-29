"use strict";
/**
 * The popup, Settings and welcome pages store settings through the worker's
 * setSettings message, so their writes are ordered with the worker's own. These
 * run the real page scripts and check what each path sends (every payload is
 * passed through the worker's real validator), what the page says on a
 * notConfirmed or refused reply, and the direct write when no worker answers.
 */

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");

const { renderPopup, settle, waitFor } = require("./helpers/popup-dom.js");
const { renderSettings } = require("./helpers/settings-dom.js");
const { makeLazyDocument } = require("./helpers/lazy-dom.js");
const core = require("../extension/fitshield-core.js");
require("../extension/blocklist-records.js");

const EN = require("../extension/_locales/en/messages.json");
const UNCONFIRMED_TEXT = EN.saveNotConfirmed.message;
const EXT = path.join(__dirname, "..", "extension");
const read = (f) => fs.readFileSync(path.join(EXT, f), "utf8");
const plain = (v) => JSON.parse(JSON.stringify(v));

/**
 * Stand in for the worker's setSettings, and watch the page's own writes.
 * mode: "ok" | "notConfirmed" | "invalid" | "dead". `sent` holds the payloads.
 */
function wire(chrome, store, mode = "ok") {
  const state = { mode, sent: [], direct: [], jobs: [] };
  const send = chrome.runtime.sendMessage;
  const { set } = chrome.storage.local;

  chrome.storage.local.set = async (o) => { state.direct.push(Object.keys(o)); return set(o); };
  chrome.storage.local.remove = async (keys) => {
    state.direct.push([].concat(keys));
    [].concat(keys).forEach((k) => delete store[k]);
  };
  chrome.runtime.sendMessage = async (message) => {
    // Import and Reset everything: the worker's replies, scripted.
    if (message.type === "importBackup" || message.type === "resetAll") {
      state.jobs.push(plain(message));
      if (state.mode === "dead") throw new Error("Could not establish connection.");
      if (state.mode === "notConfirmed") return { ok: false, reason: "notConfirmed", error: "Saving timed out." };
      if (state.mode === "refused") return { ok: false, error: "Restored, but old passes remain.", settingsWritten: true, restored: 1 };
      return message.type === "resetAll" ? { ok: true, reset: true } : { ok: true, count: 1, notCarried: [], trimmed: [] };
    }
    if (message.type !== "setSettings") return send(message);
    const { type, ...request } = plain(message);
    state.sent.push(request);
    const write = globalThis.FitShieldBlocklistRecords.sanitizeSettingsWrite(core, request);
    assert.ok(write.ok, `the worker would refuse ${JSON.stringify(request)}: ${write.key}`);
    if (state.mode === "dead") throw new Error("Could not establish connection.");
    if (state.mode === "notConfirmed") return { ok: false, reason: "notConfirmed", error: "Saving timed out." };
    if (state.mode === "invalid") return { ok: false, error: "invalid-settings", key: "x" };
    write.remove.forEach((k) => delete store[k]);
    Object.assign(store, write.settings);
    return { ok: true, saved: Object.keys(write.settings), removed: write.remove };
  };

  return state;
}

function fire(element, type, extra) {
  ((element._listeners || element.listeners)[type] || []).forEach((fn) => fn({ target: element, preventDefault() {}, ...extra }));
}

const keysSent = (worker) => worker.sent.map((r) => Object.keys(r.settings || {}).sort().join(","));
const sentWith = (worker, key) => worker.sent.find((r) => r.settings && key in r.settings);

// --- popup -----------------------------------------------------------------

function blockState() {
  return {
    enabled: false, timerSeconds: 60, passDurationMinutes: 5, scheduleEnabled: false,
    scheduleActive: true, scheduleSimple: true, deliverySitesEnabled: true, fastFoodSitesEnabled: true,
    customSitesEnabled: true, deliverySites: [], fastFoodSites: [], customSites: [], passes: [],
    bypassUntil: 0, recap: null
  };
}

async function popup(mode) {
  const rendered = renderPopup({ uiLanguage: "en" }, blockState());
  await settle();
  const worker = wire(rendered.sandbox.chrome, rendered.store, mode);
  const $ = (id) => rendered.sandbox.document.getElementById(id);
  return { ...rendered, worker, $ };
}

test("popup: switches and sliders send setSettings and write nothing themselves", async () => {
  const { worker, $ } = await popup("ok");

  $("toggle").checked = true;
  fire($("toggle"), "change");
  await settle();
  assert.deepEqual(worker.sent.at(-1), { settings: { enabled: true, bypassUntil: 0 } });

  $("timerSlider").value = "90";
  fire($("timerSlider"), "input");
  await settle();
  assert.deepEqual(worker.sent.at(-1), { settings: { timerSeconds: 90 } });

  fire($("timerSlider"), "change");
  await settle();
  assert.deepEqual(worker.sent.at(-1), { settings: { timerSeconds: 90, frictionProfile: "custom" } });
  assert.deepEqual(worker.direct, []);
});

for (const [mode, expected] of [["notConfirmed", UNCONFIRMED_TEXT], ["invalid", /Could not save/]]) {
  for (const [name, act] of [
    ["switch", ($) => { $("deliverySitesEnabled").checked = false; fire($("deliverySitesEnabled"), "change"); }],
    ["live slider", ($) => { $("passDurationSlider").value = "9"; fire($("passDurationSlider"), "input"); }]
  ]) {
    test(`popup ${name}: a ${mode} reply is reported, never retried directly`, async () => {
      const { worker, $ } = await popup(mode);
      act($);
      await waitFor(() => $("quickAddResult").textContent !== "");
      if (typeof expected === "string") assert.equal($("quickAddResult").textContent, expected);
      else assert.match($("quickAddResult").textContent, expected);
      assert.deepEqual(worker.direct, []);
    });
  }
}

test("popup: with no worker to ask, the setting is still stored", async () => {
  const { worker, store, $ } = await popup("dead");
  $("toggle").checked = true;
  fire($("toggle"), "change");
  await waitFor(() => store.enabled === true);
  assert.deepEqual(worker.direct, [["enabled", "bypassUntil"]]);
  assert.equal($("quickAddResult").textContent, "");
});

test("popup, settings, welcome: a worker that never answers is reported as not confirmed", async () => {
  // Shrinks the pages' 10s write deadline.
  const hurry = (globals) => { globals.setTimeout = (fn, ms) => setTimeout(fn, ms === 10000 ? 20 : ms); };
  const hang = (chrome) => {
    const send = chrome.runtime.sendMessage;
    chrome.runtime.sendMessage = (m) => (m.type === "setSettings" ? new Promise(() => {}) : send(m));
  };
  const toggle = (element) => { element.checked = false; fire(element, "change"); };

  const p = await popup("ok");
  hang(p.sandbox.chrome);
  hurry(p.sandbox);
  toggle(p.$("deliverySitesEnabled"));
  // The reload that follows has its own 3s deadline.
  await waitFor(() => p.$("quickAddResult").textContent !== "");
  assert.equal(p.$("quickAddResult").textContent, UNCONFIRMED_TEXT);

  const s = await settingsPage("ok");
  hang(s.doc.globals.chrome);
  hurry(s.doc.globals);
  toggle(s.$("deliverySitesEnabled"));
  await waitFor(() => notices(s.doc).includes(UNCONFIRMED_TEXT));
  assert.ok(notices(s.doc).includes(UNCONFIRMED_TEXT), notices(s.doc));

  const w = await welcome("ok");
  hang(w.chrome);
  hurry(w.sandbox);
  await w.pick("interruptChoices", 3);
  await waitFor(() => w.$("saveNotice").textContent !== "");
  assert.ok(w.$("saveNotice").textContent.includes(UNCONFIRMED_TEXT));
  assert.deepEqual([p.worker.direct, s.worker.direct, w.worker.direct], [[], [], []]);
});

// --- settings --------------------------------------------------------------

async function settingsPage(mode = "ok", store = {}) {
  Object.assign(store, { uiLanguage: "en" });
  const doc = renderSettings(store, () => undefined);
  await settle(150);
  const worker = wire(doc.globals.chrome, store, mode);
  const $ = (id) => doc.document.getElementById(id);
  return { doc, store, worker, $ };
}

const notices = (doc) => ["blocklistNotice", "resetNotice"]
  .map((id) => { const el = doc.document.getElementById(id); return el ? el.textContent.trim() : ""; })
  .join(" ");

async function confirm($) {
  await waitFor(() => $("confirmOverlay").hidden === false);
  fire($("confirmOk"), "click");
}

const SETTINGS_PATHS = [
  ["a bucket switch", "deliverySitesEnabled", ({ $ }) => { $("deliverySitesEnabled").checked = false; fire($("deliverySitesEnabled"), "change"); }],
  ["a live slider", "timerSeconds", ({ $ }) => { $("timerSlider").value = "90"; fire($("timerSlider"), "input"); }],
  ["a theme mode", "themeMode", ({ doc }) => fire(doc.document.querySelectorAll("[data-theme-mode]")[1], "click")],
  ["reset theme", "theme", ({ $ }) => fire($("resetTheme"), "click")],
  ["a country block", "enabledCountries", ({ doc }) => doc.globals.setCountryEnabled("US", true)],
  ["show estimates", "showEstimates", ({ $ }) => { $("showEstimates").checked = true; fire($("showEstimates"), "change"); }],
  ["meal cost", "mealStatsCustomized", ({ $ }) => { $("avgMealCost").value = "12"; fire($("avgMealCost"), "change"); }],
  ["currency", "currency", ({ $ }) => { $("currencyMode").value = "EUR"; fire($("currencyMode"), "change"); }]
];

for (const [name, key, act] of SETTINGS_PATHS) {
  test(`settings ${name}: sends setSettings, and reports notConfirmed and refusals`, async () => {
    const ok = await settingsPage("ok");
    await act(ok);
    await waitFor(() => sentWith(ok.worker, key), 3000);
    assert.ok(sentWith(ok.worker, key), `sent: ${keysSent(ok.worker)}`);
    await settle();
    assert.deepEqual(ok.worker.direct, []);
    assert.doesNotMatch(notices(ok.doc), /Could not save|confirmed/);

    for (const [mode, text] of [["notConfirmed", UNCONFIRMED_TEXT], ["invalid", "Could not save"]]) {
      const page = await settingsPage(mode);
      await act(page);
      await waitFor(() => notices(page.doc).includes(text), 3000);
      assert.ok(notices(page.doc).includes(text), `${mode}: "${notices(page.doc)}"`);
      assert.deepEqual(page.worker.direct, [], mode);
    }
  });
}

test("settings: the first meal cost is seeded through setSettings", async () => {
  const { doc, worker } = await settingsPage("ok");
  await doc.globals.initProtectionStatus();
  assert.ok(sentWith(worker, "avgMealCost"), `sent: ${keysSent(worker)}`);
  assert.deepEqual(worker.direct, []);
});

test("settings: moving a card sends the new order", async () => {
  const { doc, worker } = await settingsPage("ok");
  const handles = doc.document.querySelectorAll(".drag-handle");
  assert.ok(handles.length > 1, "no card handles");
  fire(handles[0], "keydown", { key: "ArrowDown" });
  await waitFor(() => sentWith(worker, "cardOrder"), 3000);
  assert.ok(sentWith(worker, "cardOrder"), `sent: ${keysSent(worker)}`);
  assert.deepEqual(worker.direct, []);
});

test("settings: each reset sends the keys to remove", async () => {
  for (const [button, key] of [["resetBlocking", "passes"], ["resetAppearance", "cardOrder"], ["resetPreferences", "stats"]]) {
    const { worker, store, $ } = await settingsPage("ok", { [key]: [] });
    assert.ok($(button), button);
    fire($(button), "click");
    await confirm($);
    await waitFor(() => worker.sent.length > 0, 3000);
    assert.ok(worker.sent[0].remove.includes(key), button);
    assert.equal(worker.sent[0].settings, undefined);
    await settle();
    assert.equal(key in store, false);
    assert.deepEqual(worker.direct, []);
  }
});

test("settings reset: a notConfirmed reply is not announced as done", async () => {
  const { doc, worker, $ } = await settingsPage("notConfirmed");
  fire($("resetAppearance"), "click");
  await confirm($);
  await waitFor(() => $("resetNotice").textContent !== "", 3000);
  await settle();
  assert.equal($("resetNotice").textContent, UNCONFIRMED_TEXT, notices(doc));
  assert.deepEqual(worker.direct, []);
});

test("settings: with no worker to ask, writes and resets still land", async () => {
  const { worker, store, $ } = await settingsPage("dead", { theme: {} });
  $("customSitesEnabled").checked = false;
  fire($("customSitesEnabled"), "change");
  await waitFor(() => store.customSitesEnabled === false, 3000);
  fire($("resetAppearance"), "click");
  await confirm($);
  await waitFor(() => !("theme" in store), 3000);
  assert.equal(store.customSitesEnabled, false);
  assert.equal("theme" in store, false);
  assert.equal(worker.sent.length, 2);
});

const FULL = /quick access already holds 100 shortcuts/;
const pins = (n) => Array.from({ length: n }, (_, i) => `C${i}`);

for (const [kind, set] of [["Countries", "setCountryEnabled"], ["Categories", "setCategoryEnabled"]]) {
  test(`settings ${kind}: the 101st pin is refused with a message and the pins stay`, async () => {
    const before = pins(100);
    const { doc, store, worker, $ } = await settingsPage("ok", { [`quickAccess${kind}`]: before });
    await doc.globals[set]("US", true);
    await settle();
    assert.deepEqual(sentWith(worker, `enabled${kind}`).settings, { [`enabled${kind}`]: ["US"] });
    assert.deepEqual(store[`quickAccess${kind}`], before);
    assert.match($("mbNotice").textContent, FULL);
    assert.equal($("mbNotice").getAttribute("aria-live"), "polite");
  });
}

test("settings: the 100th pin, an already pinned one and an unpin raise no limit message", async () => {
  const { doc, store, $ } = await settingsPage("ok", { quickAccessCountries: pins(99) });
  await doc.globals.setCountryEnabled("US", true);
  assert.deepEqual(store.quickAccessCountries, [...pins(99), "US"]);
  await doc.globals.setCountryEnabled("C5", true);
  assert.equal(store.quickAccessCountries.length, 100);
  assert.equal($("mbNotice").textContent, "");
  await doc.globals.setCountryEnabled("FR", true);
  assert.match($("mbNotice").textContent, FULL);
  await doc.globals.unpinCountry("C5");
  assert.equal($("mbNotice").textContent, "");
  assert.equal(store.quickAccessCountries.length, 99);
});

test("settings: a list already past 100 keeps every pin it has", async () => {
  const before = pins(130);
  const { doc, store } = await settingsPage("ok", { quickAccessCountries: before });
  await doc.globals.setCountryEnabled("US", true);
  assert.deepEqual(store.quickAccessCountries, before);
});

// --- welcome ---------------------------------------------------------------

async function welcome(mode) {
  const store = {};
  const document = makeLazyDocument(read("welcome.html"));
  const themeButtons = ["system", "light", "dark"].map((m) => {
    const el = document.createElement("button");
    el.dataset.themeMode = m;
    return el;
  });
  const steps = [1, 2, 3, 4, 5, 6, 7].map((n) => { const el = document.createElement("section"); el.dataset.step = String(n); return el; });
  document.querySelectorAll = (sel) => (sel === ".step" ? steps : sel === "[data-theme-mode]" ? themeButtons : []);
  document.querySelector = () => null;
  const dots = document.getElementById("dots");
  Object.defineProperty(dots, "children", { get() { return []; }, set() {} });
  const chrome = {
    runtime: { getURL: (p) => p, getManifest: () => ({ version: "1.0" }), sendMessage: async () => ({ ok: true }) },
    storage: {
      local: {
        get: async (keys) => Object.fromEntries([].concat(keys).filter((k) => k in store).map((k) => [k, store[k]])),
        set: async (o) => { Object.assign(store, plain(o)); },
        remove: async () => {}
      },
      onChanged: { addListener() {} }
    }
  };
  const window = { location: { href: "" }, matchMedia: () => ({ matches: false }), addEventListener() {}, open() {} };
  const sandbox = {
    document, window, chrome, console: { log() {}, warn() {}, error() {} },
    URL, Intl, Date, Math, JSON, Number, String, Array, Object, Set, Map, Promise, Error, RegExp,
    setTimeout, clearTimeout
  };
  sandbox.self = sandbox;
  sandbox.globalThis = sandbox;
  vm.createContext(sandbox);
  for (const f of ["languages.js", "fitshield-core.js", "backup.js", "welcome.js"]) {
    vm.runInContext(read(f), sandbox, { filename: f });
  }
  await settle();
  const worker = wire(chrome, store, mode);
  const $ = (id) => document.getElementById(id);
  const pick = async (container, index) => { fire($(container).children[index], "click"); await settle(); };
  return { store, worker, themeButtons, $, pick, chrome, sandbox };
}

test("welcome: answers and theme send setSettings", async () => {
  const { worker, themeButtons, pick } = await welcome("ok");
  await pick("interruptChoices", 1);
  await pick("whenChoices", 1);
  await pick("frictionChoices", 2);
  fire(themeButtons[1], "click");
  await settle();
  assert.deepEqual(keysSent(worker), [
    "deliverySitesEnabled,fastFoodSitesEnabled",
    "schedule,scheduleEnabled,scheduleEnd,scheduleStart",
    "askIntent,frictionProfile,passDurationMinutes,repeatExtraSeconds,repeatFrictionEnabled,timerSeconds",
    "theme,themeMode"
  ]);
  assert.deepEqual(worker.direct, []);
});

for (const [mode, text] of [["notConfirmed", UNCONFIRMED_TEXT], ["invalid", "Could not save"]]) {
  test(`welcome: a ${mode} reply is reported and the choice is not shown as saved`, async () => {
    const answer = await welcome(mode);
    await answer.pick("interruptChoices", 3);
    assert.ok(answer.$("saveNotice").textContent.includes(text), answer.$("saveNotice").textContent);
    assert.equal(answer.$("interruptChoices").children[3].getAttribute("aria-pressed"), "false");
    assert.deepEqual(answer.worker.direct, []);

    const theme = await welcome(mode);
    fire(theme.themeButtons[1], "click");
    await settle();
    assert.ok(theme.$("saveNotice").textContent.includes(text), theme.$("saveNotice").textContent);
    assert.deepEqual(theme.worker.direct, []);
  });
}

test("welcome: with no worker to ask, the answer is still stored", async () => {
  const { store, pick } = await welcome("dead");
  await pick("interruptChoices", 3);
  assert.equal(store.deliverySitesEnabled, false);
});

// --- import and Reset everything -------------------------------------------

const BACKUP = JSON.stringify({ _type: "fitshield-settings-backup", schema: 2, settings: { timerSeconds: 90 } });
const NOTHING_CHANGED = /not changed|Nothing was changed|Could not save/i;

async function importInSettings(mode) {
  const page = await settingsPage(mode);
  const done = page.doc.globals.finishImport(BACKUP);
  await confirm(page.$);
  await done.catch(() => {});
  await settle();
  return { ...page, done, notice: () => page.$("backupNotice").textContent };
}

test("settings import: the worker does the write", async () => {
  const page = await importInSettings("ok");
  assert.deepEqual(page.worker.jobs, [{ type: "importBackup", text: BACKUP }]);
  assert.deepEqual(page.worker.direct, []);
  assert.match(page.notice(), /1/);
});

test("settings import: notConfirmed is not called unchanged or done", async () => {
  const page = await importInSettings("notConfirmed");
  assert.equal(page.notice(), UNCONFIRMED_TEXT);
  assert.doesNotMatch(page.notice(), NOTHING_CHANGED);
  assert.deepEqual(page.worker.direct, []);
});

test("settings import: a worker error keeps its own sentence", async () => {
  const page = await settingsPage("refused");
  const done = page.doc.globals.finishImport(BACKUP);
  await confirm(page.$);
  await assert.rejects(done, (error) => error.settingsWritten === true && /old passes remain/.test(error.message));
  assert.deepEqual(page.worker.direct, []);
});

test("settings import: with no worker to ask, the page imports itself", async () => {
  const page = await importInSettings("dead");
  assert.equal(page.store.timerSeconds, 90);
});

test("settings Reset everything: the worker does it; notConfirmed is not announced as done", async () => {
  for (const mode of ["ok", "notConfirmed"]) {
    const { worker, $ } = await settingsPage(mode);
    fire($("factoryReset"), "click");
    await confirm($);
    await waitFor(() => $("resetNotice").textContent !== "", 3000);
    await settle();
    assert.deepEqual(worker.jobs, [{ type: "resetAll" }], mode);
    assert.deepEqual(worker.direct, [], mode);
    if (mode === "notConfirmed") assert.equal($("resetNotice").textContent, UNCONFIRMED_TEXT);
    else assert.notEqual($("resetNotice").textContent, UNCONFIRMED_TEXT);
  }
});

test("welcome import: the worker does the write; notConfirmed is reported as such", async () => {
  const ok = await welcome("ok");
  await ok.sandbox.runImport(BACKUP);
  assert.deepEqual(ok.worker.jobs, [{ type: "importBackup", text: BACKUP }]);
  assert.deepEqual(ok.worker.direct, []);
  assert.match(ok.$("importNotice").textContent, /1|importSuccessNotice/);

  const late = await welcome("notConfirmed");
  await late.sandbox.runImport(BACKUP);
  assert.equal(late.$("importNotice").textContent, UNCONFIRMED_TEXT);
  assert.deepEqual(late.worker.direct, []);
});
