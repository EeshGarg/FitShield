"use strict";
/**
 * breaker-34 (d): the block page's Back / Continue exits driven through the real
 * warning.js: history length 1, an opener tab, a missing or stale redirect token,
 * and repeated clicks. Defects are `todo` (they run and are reported but do not
 * fail the suite); invariants that hold are plain tests.
 */
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");

const { makeLazyDocument, settle } = require("./helpers/lazy-dom.js");
const { loadBackground } = require("./helpers/background-harness.js");

const EXT = path.join(__dirname, "..", "extension");
const read = (f) => fs.readFileSync(path.join(EXT, f), "utf8");

async function renderWarning(opts = {}) {
  const document = makeLazyDocument(read("warning.html"));
  const sent = [];
  const timeouts = [];
  const win = {
    location: { search: opts.search || "?site=doordash.com&k=tok", href: "" },
    history: { length: opts.historyLength === undefined ? 1 : opts.historyLength, backCalls: 0, back() { this.backCalls += 1; } },
    opener: opts.opener || null,
    matchMedia: () => ({ matches: true, addEventListener() {}, addListener() {} }),
    requestAnimationFrame: (fn) => { fn(); return 1; },
    setInterval: () => 1, clearInterval() {},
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
  return { $: (id) => document.getElementById(id), sent, timeouts, win, document };
}
const types = (p, type) => p.sent.filter((m) => m.type === type).length;

test("breaker-34 (d): Back with history length 1 goes to about:blank at once and records one 'left'", async () => {
  const p = await renderWarning({ historyLength: 1 });
  p.$("back").click();
  await settle();
  assert.equal(p.win.location.href, "about:blank");
  assert.equal(p.win.history.backCalls, 0);
  assert.equal(types(p, "recordLeft"), 1);
});

test("breaker-34 (d): an opener tab does not change the exit: Back still works with length 1 and never touches the opener", async () => {
  let touched = false;
  const opener = new Proxy({}, { get() { touched = true; return undefined; }, set() { touched = true; return true; } });
  const p = await renderWarning({ historyLength: 1, opener });
  p.$("back").click();
  await settle();
  assert.equal(p.win.location.href, "about:blank");
  assert.equal(touched, false, "block page must not reach into window.opener");
});

test("breaker-34 (d): Back with history > 1 calls history.back() and falls to about:blank only if the page is still visible after 400 ms", async () => {
  const p = await renderWarning({ historyLength: 3 });
  p.$("back").click();
  await settle();
  assert.equal(p.win.history.backCalls, 1);
  assert.equal(p.win.location.href, "", "must not blank the page before the 400 ms fallback");
  const fallback = p.timeouts.find((t) => t.ms === 400);
  assert.ok(fallback, "fallback timer missing");
  p.document.hidden = true; // navigation committed
  fallback.fn();
  assert.equal(p.win.location.href, "", "a committed back navigation must not be overwritten");
  p.document.hidden = false;
  fallback.fn();
  assert.equal(p.win.location.href, "about:blank");
});

test("breaker-34 (d): clicking Back twice counts ONE 'left' for the one interruption", { todo: "defect: ui.back is not guarded, so every click sends recordLeft and inflates stats.totals.left" }, async () => {
  const p = await renderWarning({ historyLength: 1 });
  p.$("back").click();
  p.$("back").click();
  p.$("back").click();
  await settle();
  assert.equal(types(p, "recordLeft"), 1, `recordLeft sent ${types(p, "recordLeft")} times for one interruption`);
});

test("breaker-34 (d): Continue stays inert while the countdown is running", async () => {
  const p = await renderWarning({ historyLength: 1, respond: (m) => (m.type === "getBlockContext" ? { ok: true, timerSeconds: 30, site: { domain: "doordash.com", label: "D", home: "https://doordash.com/" }, passDurationMinutes: 5 } : { ok: true }) });
  assert.equal(p.$("continue").disabled, true);
  p.$("continue").click();
  await settle();
  assert.equal(types(p, "grantPass"), 0);
});

test("breaker-34 (d): worker side, a block page with NO token is refused for every state change and no pass is written", async () => {
  const bg = loadBackground({ schemaVersion: 2, enabled: true, fastFoodSitesEnabled: true, deliverySitesEnabled: true, enabledCountries: ["US"] });
  await bg.listeners.startup();
  const noToken = { id: "test", url: "chrome-extension://test/warning.html?site=mcdonalds.com", frameId: 0 };
  for (const type of ["recordLeft", "recordInterruption", "grantPass", "revokeAllPasses", "setPassLimits"]) {
    const r = await bg.messageFrom({ type, site: "fast-food-mcdonalds-com", presetId: "all30" }, noToken);
    assert.equal(r.ok, false, type);
    assert.equal(r.reason, undefined, `${type}: a missing token is a forgery, not a stale tab`);
  }
  assert.equal(bg.store.passes, undefined);
  assert.equal(bg.store.stats, undefined, "no statistics may be written by a tokenless page");
});

test("breaker-34 (d): worker side, a stale (wrong) token yields reason staleSurface and the read-only context still answers so the page can recover", async () => {
  const bg = loadBackground({ schemaVersion: 2, enabled: true, fastFoodSitesEnabled: true, deliverySitesEnabled: true, enabledCountries: ["US"] });
  await bg.listeners.startup();
  const stale = { id: "test", url: "chrome-extension://test/warning.html?site=mcdonalds.com&k=deadbeef", frameId: 0 };
  const grant = await bg.messageFrom({ type: "grantPass", site: "fast-food-mcdonalds-com", presetId: "site10" }, stale);
  assert.equal(grant.ok, false);
  assert.equal(grant.reason, "staleSurface");
  const ctx = await bg.messageFrom({ type: "getBlockContext", site: "fast-food-mcdonalds-com" }, stale);
  assert.equal(ctx.ok, true);
  assert.ok(ctx.site && ctx.site.home, "recovery needs site.home");
  assert.equal(bg.store.passes, undefined);
});

test("breaker-34 (d): worker side, three recordLeft messages from one block page add three to stats.totals.left", { todo: "defect: the worker has no per-page dedupe for recordLeft, so a double-click or a retry inflates the 'left' total" }, async () => {
  const bg = loadBackground({ schemaVersion: 2, enabled: true, fastFoodSitesEnabled: true, deliverySitesEnabled: true, enabledCountries: ["US"] });
  await bg.listeners.startup();
  const url = await bg.blockPageUrl();
  const sender = { id: "test", url, frameId: 0 };
  for (let i = 0; i < 3; i += 1) await bg.messageFrom({ type: "recordLeft" }, sender);
  assert.equal(bg.store.stats.totals.left, 1, "left=" + bg.store.stats.totals.left);
});
