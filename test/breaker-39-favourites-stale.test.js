"use strict";
/**
 * Breaker round 39: the block page writes the whole favourites list from the
 * copy it loaded with, so a second open block page erases the first one's
 * favourite; and a rejected write leaves the button showing it as saved.
 */
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");
const { makeLazyDocument, settle } = require("./helpers/lazy-dom.js");

const EXT = path.join(__dirname, "..", "extension");
const read = (f) => fs.readFileSync(path.join(EXT, f), "utf8");
const copy = (v) => JSON.parse(JSON.stringify(v));
const entry = (id) => ({ id, kind: "quick", title: id, description: "d", totalMinutes: 1, diet: "omnivore", allergens: [], equipment: [], ingredients: [], steps: [] });

async function openBlockPage(profile, recipeId) {
  const document = makeLazyDocument(read("warning.html"));
  const win = {
    location: { search: "?site=doordash.com", href: "" },
    history: { length: 1, back() {} },
    matchMedia: () => ({ matches: true, addEventListener() {}, addListener() {} }),
    requestAnimationFrame: (fn) => { fn(); return 1; },
    setInterval: () => 1, clearInterval() {}, setTimeout: () => 1, clearTimeout() {}, addEventListener() {}
  };
  const sandbox = {
    document, window: win, console: { log() {}, warn() {}, error() {}, info() {} },
    chrome: {
      runtime: {
        getURL: (p) => p,
        sendMessage: async (m) => (m.type === "getBlockContext"
          ? { ok: true, timerSeconds: 1, site: { domain: "doordash.com", label: "DoorDash" }, passDurationMinutes: 5, preferences: { alternativeFavorites: copy(profile.store.alternativeFavorites || []) } }
          : { ok: true })
      },
      storage: {
        local: {
          get: async () => copy(profile.store),
          set: async (obj) => {
            if (profile.failWrites) throw new Error("QUOTA_BYTES quota exceeded");
            Object.assign(profile.store, copy(obj));
          }
        },
        onChanged: { addListener() {} }
      }
    },
    FitShieldI18n: { t: (k) => k, categoryName: (c) => c, countryName: (c) => c, ready: Promise.resolve(), getLanguage: () => "en", onChange() {} },
    sessionStorage: { getItem: () => null, setItem() {}, removeItem() {} },
    URLSearchParams, URL, Intl, Date, Math, JSON, Number, String, Array, Object, Set, Map, Promise, Error, RegExp, isNaN, parseInt, parseFloat,
    setTimeout: win.setTimeout, clearTimeout() {}, setInterval: () => 0, clearInterval() {}, requestAnimationFrame: win.requestAnimationFrame,
    location: win.location, matchMedia: win.matchMedia
  };
  sandbox.self = sandbox; sandbox.globalThis = sandbox;
  vm.createContext(sandbox);
  vm.runInContext(read("recipes.js"), sandbox, { filename: "recipes.js" });
  sandbox.FitShieldRecipes.primeCatalog({ recipes: [entry(recipeId)] });
  vm.runInContext(read("warning.js"), sandbox, { filename: "warning.js" });
  await settle();
  const $ = (id) => document.getElementById(id);
  assert.equal($("altTitle").textContent, recipeId, "premise: the alternative is shown");
  return { $ };
}

test("breaker-39: favouriting on a second open block page keeps the first page's favourite", async () => {
  const profile = { store: {} };
  const a = await openBlockPage(profile, "alpha");
  const b = await openBlockPage(profile, "beta");
  await a.$("favAlt").click();
  await settle();
  await b.$("favAlt").click();
  await settle();
  assert.deepEqual([...profile.store.alternativeFavorites].sort(), ["alpha", "beta"]);
});

test("breaker-39: a rejected favourite write does not leave the button pressed", async () => {
  const profile = { store: {}, failWrites: true };
  const page = await openBlockPage(profile, "alpha");
  await page.$("favAlt").click();
  await settle();
  assert.equal(profile.store.alternativeFavorites, undefined, "premise: nothing stored");
  assert.equal(page.$("favAlt").getAttribute("aria-pressed"), "false");
});
