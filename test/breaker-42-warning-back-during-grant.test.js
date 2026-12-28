"use strict";
/**
 * breaker-42 (a): a pass is being opened ("Opening...") and the user presses Back
 * instead. history.back() and location.href are asynchronous, so the block page is
 * still running when the worker's grant reply arrives. The reply must not replace
 * the exit the user chose with the site they just walked away from (the page has
 * already recorded "left" for this interruption).
 */
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");

const { makeLazyDocument, settle } = require("./helpers/lazy-dom.js");

const EXT = path.join(__dirname, "..", "extension");
const read = (f) => fs.readFileSync(path.join(EXT, f), "utf8");

async function renderWarning(opts = {}) {
  const document = makeLazyDocument(read("warning.html"));
  const sent = [];
  const timeouts = [];
  const ticks = [];
  const win = {
    location: { search: opts.search || "?site=doordash.com&k=tok", href: "" },
    history: { length: opts.historyLength === undefined ? 1 : opts.historyLength, backCalls: 0, back() { this.backCalls += 1; } },
    opener: opts.opener || null,
    matchMedia: () => ({ matches: true, addEventListener() {}, addListener() {} }),
    requestAnimationFrame: (fn) => { fn(); return 1; },
    setInterval: (fn) => { ticks.push(fn); return ticks.length; }, clearInterval() {},
    setTimeout: (fn, ms) => { timeouts.push({ fn, ms }); return timeouts.length; }, clearTimeout() {},
    addEventListener() {}
  };
  const respond = opts.respond || ((m) => {
    if (m.type === "getBlockContext") {
      return { ok: true, timerSeconds: 1, site: { domain: "doordash.com", label: "DoorDash", home: "https://doordash.com/" }, passDurationMinutes: 5 };
    }
    return { ok: true };
  });
  const sandbox = {
    document, window: win, console: { log() {}, warn() {}, error() {}, info() {} },
    chrome: {
      runtime: { getURL: (p) => p, sendMessage: async (m) => { sent.push(m); return respond(m); } },
      storage: { local: { get: async () => ({}), set: async () => {} }, onChanged: { addListener() {} } }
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
  sandbox.FitShieldRecipes.loadCatalog = async () => { throw new Error("no catalog"); };
  vm.runInContext(read("warning.js"), sandbox, { filename: "warning.js" });
  await settle();
  return { $: (id) => document.getElementById(id), sent, ticks, timeouts, win, document };
}

const SITE = "https://www.doordash.com/";

async function backWhileOpening(historyLength) {
  let release;
  const reply = new Promise((resolve) => { release = resolve; });
  const p = await renderWarning({
    historyLength,
    respond: (m) => {
      if (m.type === "getBlockContext") {
        return { ok: true, timerSeconds: 1, passDurationMinutes: 5, site: { domain: "doordash.com", label: "DoorDash", home: SITE } };
      }
      return m.type === "grantPass" ? reply : { ok: true };
    }
  });
  p.ticks[0](); // the countdown ends
  p.$("continue").click();
  p.$("passOptions").children[0].click();
  await settle();
  assert.equal(p.sent.filter((m) => m.type === "grantPass").length, 1, "the grant must be in flight");

  p.$("back").click();
  await settle();
  release({ ok: true, destination: SITE });
  await settle();
  assert.equal(p.sent.filter((m) => m.type === "recordLeft").length, 1);
  return p;
}

test("breaker-42 (a): Back pressed while a pass is opening (history > 1) is not overridden by the late grant reply", async () => {
  const p = await backWhileOpening(3);
  assert.equal(p.win.history.backCalls, 1);
  assert.notEqual(p.win.location.href, SITE, "the late reply sent the user to the site after they chose Back");
});

test("breaker-42 (a): same with no history (about:blank exit): the late reply must not redirect to the site", async () => {
  const p = await backWhileOpening(1);
  assert.equal(p.win.location.href, "about:blank");
});
