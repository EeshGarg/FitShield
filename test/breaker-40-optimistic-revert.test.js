"use strict";
/**
 * Breaker round 40: handlers that "revert" a rejected write restore the previous
 * OPTIMISTIC value, not the stored one. With a second click made while the first
 * write is still in flight, the page ends up showing a choice storage does not hold.
 */
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");
const { makeLazyDocument, settle } = require("./helpers/lazy-dom.js");
const { renderSettings, waitFor } = require("./helpers/settings-dom.js");

const EXT = path.join(__dirname, "..", "extension");
const read = (f) => fs.readFileSync(path.join(EXT, f), "utf8");

// Every write waits until the test accepts or rejects it.
function heldWrites(store) {
  const pending = [];
  const set = (obj) => new Promise((resolve, reject) => {
    pending.push({
      accept() { Object.assign(store, JSON.parse(JSON.stringify(obj))); resolve(); },
      reject() { reject(new Error("write rejected")); }
    });
  });
  return { pending, set };
}

async function openWelcome(store) {
  const document = makeLazyDocument(read("welcome.html"));
  const themes = ["system", "light", "dark"].map((m) => { const e = document.createElement("button"); e.dataset.themeMode = m; return e; });
  document.querySelectorAll = (sel) => (sel === "[data-theme-mode]" ? themes : []);
  document.querySelector = () => themes.find((b) => b.classList.contains("active")) || null;
  const writes = heldWrites(store);
  const sandbox = {
    document, window: { location: { href: "" }, matchMedia: () => ({ matches: false }), addEventListener() {} },
    chrome: { runtime: { getURL: (p) => p }, storage: { local: { get: async () => ({ ...store }), set: writes.set }, onChanged: { addListener() {} } } },
    console: { log() {}, warn() {}, error() {}, info() {} },
    URL, URLSearchParams, Intl, Date, Math, JSON, Number, String, Array, Object, Set, Map, Promise, Error, RegExp, setTimeout, clearTimeout
  };
  sandbox.self = sandbox; sandbox.globalThis = sandbox;
  vm.createContext(sandbox);
  for (const f of ["languages.js", "fitshield-core.js", "welcome.js"]) vm.runInContext(read(f), sandbox, { filename: f });
  await settle();
  return { document, themes, pending: writes.pending };
}

test("breaker-40: two rejected theme clicks leave the welcome buttons showing the stored theme", async () => {
  const store = {};
  const { themes, pending } = await openWelcome(store);
  const [system, light] = themes;
  light.click();
  system.click();
  await settle();
  assert.equal(pending.length, 2, "premise: both writes are in flight");
  pending[0].reject();
  await settle();
  pending[1].reject();
  await settle();

  assert.deepEqual(store, {}, "premise: nothing was stored");
  const shown = themes.filter((b) => b.classList.contains("active")).map((b) => b.dataset.themeMode);
  assert.deepEqual(shown, ["dark"]);
});

test("breaker-40: an accepted answer followed by a rejected one leaves the accepted answer pressed", async () => {
  const store = {};
  const { document, pending } = await openWelcome(store);
  const chips = () => document.getElementById("interruptChoices").children;
  chips()[1].click(); // delivery
  chips()[2].click(); // fast food
  await settle();
  assert.equal(pending.length, 2, "premise: both writes are in flight");
  pending[0].accept();
  await settle();
  pending[1].reject();
  await settle();

  assert.equal(store.fastFoodSitesEnabled, false, "premise: storage holds the delivery answer");
  assert.deepEqual(chips().map((c) => c.getAttribute("aria-pressed")), ["false", "true", "false", "false"]);
});

test("breaker-40: two rejected language picks leave the stored language active in Settings", async () => {
  const store = {};
  const doc = renderSettings(store, undefined);
  assert.ok(await waitFor(() => "avgMealCost" in store), "premise: the page loaded");
  const writes = heldWrites(store);
  const local = doc.globals.chrome.storage.local;
  const set = local.set;
  local.set = (obj) => ("uiLanguage" in obj ? writes.set(obj) : set(obj));

  const i18n = doc.globals.FitShieldI18n;
  const before = i18n.getLanguage();
  const first = doc.globals.selectLanguage("fr");
  assert.ok(await waitFor(() => writes.pending.length === 1), "premise: first write in flight");
  const second = doc.globals.selectLanguage("de");
  assert.ok(await waitFor(() => writes.pending.length === 2), "premise: second write in flight");
  writes.pending[0].reject();
  await first;
  writes.pending[1].reject();
  await second;

  assert.ok(!("uiLanguage" in store), "premise: nothing was stored");
  assert.equal(i18n.getLanguage(), before);
});
