"use strict";
/**
 * Two real settings.html tabs over one shared storage: a write from a stale tab
 * must change only what the user touched and never put back what another tab
 * (or a reset) already changed. Harness modelled on breaker-38-settings-flows.
 */
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const vm = require("node:vm");

const build = require("../build.js");
const { srcPath, buildDocument } = require("./helpers/settings-dom.js");

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function openTab(profile, onMessage) {
  const doc = buildDocument(srcPath("settings.html"));
  const listeners = [];
  const errors = [];
  const reloads = { n: 0 };
  const chrome = {
    runtime: {
      getURL: (p) => "chrome-extension://test/" + p,
      getManifest: () => ({ version: "0.54" }),
      sendMessage: async (m) => (onMessage ? onMessage(m) : undefined)
    },
    storage: {
      local: {
        get: async (keys) => {
          const pick = (k) => JSON.parse(JSON.stringify(profile.store[k]));
          const snap = keys == null ? JSON.parse(JSON.stringify(profile.store))
            : Object.fromEntries((Array.isArray(keys) ? keys : [keys]).filter((k) => k in profile.store).map((k) => [k, pick(k)]));
          if (profile.latency) await sleep(profile.latency);
          return snap;
        },
        set: async (obj) => {
          if (profile.latency) await sleep(profile.latency);
          const ch = {};
          Object.keys(obj).forEach((k) => { ch[k] = { oldValue: profile.store[k], newValue: obj[k] }; });
          Object.assign(profile.store, JSON.parse(JSON.stringify(obj)));
          profile.tabs.forEach((t) => t.listeners.forEach((f) => f(ch, "local")));
        },
        remove: async (keys) => { if (profile.failRemove) { throw new Error("quota"); } (Array.isArray(keys) ? keys : [keys]).forEach((k) => delete profile.store[k]); },
        clear: async () => {}
      },
      onChanged: { addListener: (fn) => listeners.push(fn) }
    },
    i18n: { getMessage: () => "", getUILanguage: () => "en" }
  };
  const win = {
    location: { search: "", href: "", reload() { reloads.n += 1; } },
    matchMedia: () => ({ matches: false, addEventListener() {}, addListener() {} }),
    setInterval: () => 0, clearInterval() {}, history: { back() {} },
    requestAnimationFrame: () => 0, addEventListener() {}, removeEventListener() {}
  };
  const sandbox = {
    chrome, document: doc.document, window: win,
    console: { log() {}, error: (...a) => errors.push(a), warn() {}, info() {} },
    fetch: async (url) => ({ ok: true, status: 200, json: async () => JSON.parse(fs.readFileSync(srcPath(url.replace("chrome-extension://test/", "")), "utf8")) }),
    URL, URLSearchParams, Math, Date, Number, String, Array, Object, JSON, Promise, Intl,
    setTimeout, clearTimeout, setInterval: () => 0, clearInterval: () => {},
    requestAnimationFrame: () => 0, cancelAnimationFrame: () => {},
    navigator: { language: "en-US" }, location: win.location, matchMedia: win.matchMedia
  };
  sandbox.self = sandbox; sandbox.globalThis = sandbox;
  const ctx = vm.createContext(sandbox);
  vm.runInContext(build.bundleEngine(), ctx, { filename: "blocklist.js" });
  for (const f of ["blocklist-records.js", "languages.js", "currency.js", "fitshield-core.js", "backup.js", "browser-shim.js", "i18n.js", "settings.js", "preferences.js"]) {
    vm.runInContext(fs.readFileSync(srcPath(f), "utf8"), ctx, { filename: f });
  }
  const tab = { doc, errors, reloads, getById: doc.getById };
  profile.tabs.push(tab);
  tab.listeners = listeners;
  return tab;
}
const newProfile = (store, latency = 0) => ({ store: { uiLanguage: "en", ...store }, tabs: [], latency });
const fire = (el, type, extra) => Promise.all((el._listeners[type] || []).map((fn) => fn({ target: el, preventDefault() {}, key: "", ...extra })));
const windowRows = (tab) => tab.getById("scheduleWindows").children;

const settle = (ms = 120) => sleep(ms);
const names = (tab, id) => tab.getById(id).children.map((r) => r.children[1]);

async function rows(tab, inputId, resultsId, q) {
  const input = tab.getById(inputId);
  input.value = q;
  await fire(input, "input");
  return names(tab, resultsId);
}
const countryRows = (tab) => rows(tab, "countrySearchInput", "countrySearchResults", "a");
const categoryRows = (tab) => rows(tab, "categorySearchInput", "categorySearchResults", "a");

test("a country blocked in a stale tab keeps the other tab's country, and both stay pinned", async () => {
  const profile = newProfile({});
  const A = openTab(profile); const B = openTab(profile);
  await settle(400);
  const a = await countryRows(A); const b = await countryRows(B);
  await fire(a[0], "click"); await settle();
  await fire(b[1], "click"); await settle();
  assert.equal(profile.store.enabledCountries.length, 2, JSON.stringify(profile.store.enabledCountries));
  assert.equal(profile.store.quickAccessCountries.length, 2);
});

test("a category blocked in a stale tab keeps the other tab's category", async () => {
  const profile = newProfile({});
  const A = openTab(profile); const B = openTab(profile);
  await settle(400);
  const a = await categoryRows(A); const b = await categoryRows(B);
  assert.ok(a.length >= 2 && b.length >= 2, "search found categories");
  await fire(a[0], "click"); await settle();
  await fire(b[1], "click"); await settle();
  assert.equal(profile.store.enabledCategories.length, 2, JSON.stringify(profile.store.enabledCategories));
});

test("a country blocked in a stale tab does not bring back a list another tab reset", async () => {
  const profile = newProfile({ enabledCountries: ["US"], quickAccessCountries: ["US"] });
  const A = openTab(profile); const B = openTab(profile);
  await settle(400);
  const b = await countryRows(B);
  // Another tab resets: the keys go away and the change is announced.
  delete profile.store.enabledCountries; delete profile.store.quickAccessCountries;
  const ch = { enabledCountries: { newValue: undefined }, quickAccessCountries: { newValue: undefined } };
  profile.tabs.forEach((t) => t.listeners.forEach((f) => f(ch, "local")));
  await settle();
  assert.equal(B.getById("countryQuickAccess").children.length, 0, "the stale tab drops the reset chips");
  await fire(b[0], "click"); await settle();
  assert.equal(profile.store.enabledCountries.length, 1, JSON.stringify(profile.store.enabledCountries));
  assert.ok(A);
});

test("unpinning a chip in a stale tab keeps the pin another tab just added", async () => {
  const profile = newProfile({ enabledCountries: ["ZZ"], quickAccessCountries: ["ZZ"] });
  const A = openTab(profile); const B = openTab(profile);
  await settle(400);
  const a = await countryRows(A);
  await fire(a[0], "click"); await settle();
  const pinned = profile.store.quickAccessCountries.filter((c) => c !== "ZZ");
  assert.equal(pinned.length, 1, "tab A pinned one country");
  await fire(B.getById("countryQuickAccess").children[0].children[2], "click"); await settle();
  assert.deepEqual(profile.store.quickAccessCountries, pinned, "only ZZ was unpinned");
  assert.ok(profile.store.enabledCountries.includes("ZZ") && profile.store.enabledCountries.includes(pinned[0]));
});

test("a brand disabled in a stale tab keeps the brand another tab disabled", async () => {
  const profile = newProfile({});
  const A = openTab(profile); const B = openTab(profile);
  await settle(500);
  const toggle = (tab, key) => fire(tab.getById("deliveryList"), "change", { target: { closest: () => ({ dataset: { key }, checked: false }) } });
  await toggle(A, "brandA"); await settle();
  await toggle(B, "brandB"); await settle();
  assert.deepEqual([...profile.store.disabledDeliverySiteKeys].sort(), ["brandA", "brandB"]);
});

test("a theme saved in another tab shows in this tab and is not overwritten by its next edit", async () => {
  const profile = newProfile({});
  const A = openTab(profile); const B = openTab(profile);
  await settle(300);
  A.getById("accentColor").value = "#123456"; await fire(A.getById("accentColor"), "input"); await settle();
  assert.equal(profile.store.theme.accent, "#123456");
  assert.equal(B.getById("accentColor").value, "#123456", "tab B shows the new accent");
  B.getById("radiusRange").value = "20"; await fire(B.getById("radiusRange"), "input"); await settle();
  assert.equal(profile.store.theme.accent, "#123456", "tab B kept tab A's accent");
  assert.equal(profile.store.theme.radius, 20);
});

test("pass limits: each field sends only itself, so a stale tab cannot cancel the other field's pending change", async () => {
  const profile = newProfile({ passDailyLimit: 2, passCooldownMinutes: 10 });
  const sent = [];
  const reply = (m) => { sent.push(m); return { ok: true, effective: { passDailyLimit: m.passDailyLimit ?? 2, passCooldownMinutes: m.passCooldownMinutes ?? 10 }, pending: null }; };
  const A = openTab(profile, reply); const B = openTab(profile, reply);
  await settle(400);
  const d = A.getById("passDailyLimit"); const c = B.getById("passCooldownMinutes");
  d.value = "5"; await fire(d, "change"); await settle();
  c.value = "30"; await fire(c, "change"); await settle();
  const limits = sent.filter((m) => m.type === "setPassLimits");
  assert.equal(limits.length, 2);
  assert.deepEqual(Object.keys(limits[0]).sort(), ["passDailyLimit", "type"]);
  assert.deepEqual(Object.keys(limits[1]).sort(), ["passCooldownMinutes", "type"]);
});
