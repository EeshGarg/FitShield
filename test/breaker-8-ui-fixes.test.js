"use strict";
/**
 * Regression tests for the round-8 UI fixes that tests/breaker-8-extension-ui
 * does not cover: Settings toggle/remove built from stale state, the block page's
 * timer fallback and pageshow handling, and the welcome wizard's unguarded writes.
 */

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");

const EXT = path.join(__dirname, "..", "extension");
const read = (f) => fs.readFileSync(path.join(EXT, f), "utf8");
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const { renderSettings, waitFor } = require("./helpers/settings-dom.js");
const { makeLazyDocument, settle } = require("./helpers/lazy-dom.js");

async function boot(store) {
  const doc = renderSettings(store);
  assert.ok(await waitFor(() => doc.getById("timerDisplay") && doc.getById("timerDisplay").textContent !== ""));
  await sleep(400);
  return doc;
}

async function fire(el, type, ev = {}) {
  await Promise.all((el._listeners[type] || []).map((fn) => Promise.resolve().then(() => fn({ target: el, currentTarget: el, preventDefault() {}, ...ev }))));
  await sleep(200);
}

test("settings: toggling a custom site keeps a site another page added meanwhile", async () => {
  const store = { uiLanguage: "en", customSites: [{ domain: "alpha.example", enabled: true }] };
  const doc = await boot(store);
  store.customSites = [{ domain: "alpha.example", enabled: true }, { domain: "beta.example", enabled: true }];
  const input = { dataset: { key: "alpha.example", category: "custom" }, checked: false };
  const list = doc.getById("customSiteList");
  const target = { closest: (sel) => (sel.includes("input[data-category='custom']") ? input : null), ...input };
  await fire(list, "change", { target });
  const sites = store.customSites.map((s) => `${s.domain}:${s.enabled}`).sort();
  assert.equal(JSON.stringify(sites), JSON.stringify(["alpha.example:false", "beta.example:true"]));
});

test("settings: removing a custom site keeps a site another page added meanwhile", async () => {
  const store = { uiLanguage: "en", customSites: [{ domain: "alpha.example", enabled: true }] };
  const doc = await boot(store);
  store.customSites = [{ domain: "alpha.example", enabled: true }, { domain: "beta.example", enabled: true }];
  const button = { dataset: { removeDomain: "alpha.example" } };
  const target = { closest: (sel) => (sel.includes("button[data-remove-domain]") ? button : null) };
  const pending = fire(doc.getById("customSiteList"), "click", { target });
  await sleep(100);
  await fire(doc.getById("confirmOk"), "click");
  await pending;
  const domains = store.customSites.map((s) => s.domain);
  assert.ok(domains.includes("beta.example"), `beta.example lost: ${JSON.stringify(domains)}`);
});

async function renderWarning(context, { storage = {}, contextFails = false } = {}) {
  const document = makeLazyDocument(read("warning.html"));
  const intervals = [];
  const listeners = {};
  const win = {
    location: { search: "?site=doordash.com", href: "" },
    history: { length: 1, back() {} },
    matchMedia: () => ({ matches: true, addEventListener() {}, addListener() {} }),
    requestAnimationFrame: (fn) => { fn(); return 1; },
    addEventListener: (type, fn) => { (listeners[type] = listeners[type] || []).push(fn); },
    setInterval: (fn) => { intervals.push(fn); return intervals.length; }, clearInterval() {}, setTimeout, clearTimeout
  };
  let hold;
  const gate = new Promise((r) => { hold = r; });
  const sandbox = {
    document, window: win, console: { log() {}, warn() {}, error() {}, info() {} },
    chrome: {
      runtime: {
        getURL: (p) => p,
        sendMessage: async (m) => {
          if (m.type === "getBlockContext") {
            if (contextFails) throw new Error("Receiving end does not exist.");
            return { ok: true, timerSeconds: 1, site: { domain: "doordash.com", label: "DoorDash" }, passDurationMinutes: 5, ...context };
          }
          if (m.type === "grantPass") { await gate; return { ok: false }; }
          return { ok: true };
        }
      },
      storage: { local: { get: async (keys) => { if (storage === null) throw new Error("unreadable"); const o = {}; (keys || []).forEach((k) => { if (k in storage) o[k] = storage[k]; }); return o; }, set: async () => {} }, onChanged: { addListener() {} } }
    },
    FitShieldI18n: { t: (k) => k, categoryName: (c) => c, countryName: (c) => c, ready: Promise.resolve(), getLanguage: () => "en", onChange() {} },
    FitShieldRecipes: { loadCatalog: async () => { throw new Error("no catalog"); } },
    sessionStorage: { getItem: () => null, setItem() {}, removeItem() {} },
    URLSearchParams, URL, Intl, Date, Math, JSON, Number, String, Array, Object, Set, Map, Promise, Error, RegExp, isNaN, parseInt, parseFloat,
    setTimeout, clearTimeout, setInterval: () => 0, clearInterval() {}, requestAnimationFrame: win.requestAnimationFrame,
    location: win.location, matchMedia: win.matchMedia
  };
  sandbox.self = sandbox; sandbox.globalThis = sandbox;
  vm.createContext(sandbox);
  vm.runInContext(read("fitshield-core.js"), sandbox, { filename: "fitshield-core.js" });
  vm.runInContext(read("warning.js"), sandbox, { filename: "warning.js" });
  await settle();
  return { $: (id) => document.getElementById(id), listeners, hold, intervals };
}

test("block page: countdown falls back to the stored timer, never to a shorter default", async () => {
  const p = await renderWarning({}, { contextFails: true, storage: { timerSeconds: 300 } });
  assert.match(String(p.$("continue").disabled), /true/);
  assert.equal(p.$("timer").textContent.trim(), "300");
});

test("block page: unreadable storage and an unreachable worker use the longest allowed countdown", async () => {
  const p = await renderWarning({}, { contextFails: true, storage: null });
  assert.equal(p.$("timer").textContent.trim(), "900");
});

test("block page: a pageshow restore after a pending grant unlocks Never mind", async () => {
  const p = await renderWarning({});
  assert.ok((p.listeners.pageshow || []).length > 0, "no pageshow handler");
  p.$("passCancel").disabled = true;
  (p.listeners.pageshow || []).forEach((fn) => fn({ persisted: true }));
  assert.equal(p.$("passCancel").disabled, false);
});

// --- welcome wizard ---

function renderWelcome(failSets) {
  const document = makeLazyDocument(read("welcome.html"));
  const store = {};
  const sandbox = {
    document, window: { matchMedia: () => ({ matches: false }) }, console: { log() {}, warn() {}, error() {}, info() {} },
    chrome: { runtime: { getURL: (p) => p, sendMessage: async () => ({ ok: true }) }, storage: { local: {
      get: async () => ({}), set: async (o) => { if (failSets) throw new Error("QUOTA"); Object.assign(store, o); } }, onChanged: { addListener() {} } } },
    URL, URLSearchParams, Intl, Date, Math, JSON, Number, String, Array, Object, Set, Map, Promise, Error, RegExp, isNaN, parseInt, parseFloat,
    setTimeout, clearTimeout, setInterval: () => 0, clearInterval() {}
  };
  sandbox.self = sandbox; sandbox.globalThis = sandbox;
  vm.createContext(sandbox);
  vm.runInContext(read("fitshield-core.js"), sandbox, { filename: "fitshield-core.js" });
  vm.runInContext(read("welcome.js"), sandbox, { filename: "welcome.js" });
  return { $: (id) => document.getElementById(id), store };
}

test("welcome: a rejected answer write is announced and the choice is not shown as selected", async () => {
  const w = renderWelcome(true);
  await settle();
  const buttons = w.$("frictionChoices").children;
  assert.ok(buttons.length >= 2, "friction options render");
  const strict = buttons[buttons.length - 1];
  await strict.click();
  await settle();
  assert.match(w.$("saveNotice").textContent, /./, "no announcement");
  const pressed = w.$("frictionChoices").children.filter((b) => b.getAttribute("aria-pressed") === "true");
  assert.equal(pressed.length, 1);
  assert.notEqual(pressed[0], strict);
});

test("welcome: a successful answer write is stored and the status stays quiet", async () => {
  const w = renderWelcome(false);
  await settle();
  const buttons = w.$("frictionChoices").children;
  await buttons[buttons.length - 1].click();
  await settle();
  assert.equal(w.$("saveNotice").textContent, "");
  assert.ok("timerSeconds" in w.store);
});
