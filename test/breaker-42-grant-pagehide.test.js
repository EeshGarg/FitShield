"use strict";
/**
 * breaker-42 (a), the exits that are not our Back button: the browser's own Back
 * (pagehide) and a back/forward cache round trip (pagehide, then a persisted
 * pageshow). A grant reply that arrives after the user left must redirect nowhere,
 * show nothing, and leave a grant started after the restore alone.
 *
 * FS_WARNING_JS runs the same tests against another copy of warning.js (used to
 * show they fail on the code from before the change).
 */
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");

const { makeLazyDocument, settle } = require("./helpers/lazy-dom.js");

const EXT = path.join(__dirname, "..", "extension");
const read = (f) => fs.readFileSync(path.join(EXT, f), "utf8");
const WARNING_JS = process.env.FS_WARNING_JS || path.join(EXT, "warning.js");

const SITE = "https://www.doordash.com/";
const OPENING = "passOpening";

/** A block page whose grantPass replies are held and released by the test. */
async function renderWarning() {
  const document = makeLazyDocument(read("warning.html"));
  const sent = [];
  const ticks = [];
  const grants = []; // one { resolve, reject } per grantPass, in issue order
  const listeners = {};
  const win = {
    location: { search: "?site=doordash.com&k=tok", href: "" },
    history: { length: 3, back() {} },
    opener: null,
    matchMedia: () => ({ matches: true, addEventListener() {}, addListener() {} }),
    requestAnimationFrame: (fn) => { fn(); return 1; },
    setInterval: (fn) => { ticks.push(fn); return ticks.length; }, clearInterval() {},
    setTimeout: () => 1, clearTimeout() {},
    addEventListener: (type, fn) => { (listeners[type] = listeners[type] || []).push(fn); }
  };
  const respond = (m) => {
    if (m.type === "getBlockContext") {
      return { ok: true, timerSeconds: 1, passDurationMinutes: 5, site: { domain: "doordash.com", label: "DoorDash", home: SITE } };
    }
    if (m.type === "grantPass") {
      return new Promise((resolve, reject) => { grants.push({ resolve, reject }); });
    }
    return { ok: true };
  };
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
  vm.runInContext(fs.readFileSync(WARNING_JS, "utf8"), sandbox, { filename: "warning.js" });
  await settle();

  const $ = (id) => document.getElementById(id);
  const fire = (type, event) => { for (const fn of listeners[type] || []) fn({ type, ...event }); };
  ticks[0](); // the countdown ends
  $("continue").click();

  const page = {
    $, sent, grants, win,
    hide: (persisted) => fire("pagehide", { persisted }),
    show: (persisted) => fire("pageshow", { persisted }),
    option: (i = 0) => $("passOptions").children[i],
    label: (button) => button.children[0].textContent,
    /** Press an option; `done` settles with the page's own click handler, so a throw rejects. */
    async choose(i = 0) {
      const button = page.option(i);
      assert.equal(button.disabled, false, "the option must be pressable");
      const before = grants.length;
      const done = button.click();
      await settle();
      assert.equal(grants.length, before + 1, "a grant must be in flight");
      return { button, done, reply: grants[before] };
    },
    async answer(choice, response) {
      choice.reply.resolve(response);
      await choice.done;
      await settle();
    }
  };
  return page;
}

const GRANTED = { ok: true, destination: SITE };

function assertLocked(p, button) {
  assert.ok(p.$("passOptions").children.every((b) => b.disabled), "every option stays locked while the new grant is in flight");
  assert.equal(p.$("passCancel").disabled, true, "Never mind stays locked while the new grant is in flight");
  assert.equal(p.label(button), OPENING);
}

test("breaker-42 (a): browser Back (pagehide) while a grant is in flight: the granted reply navigates nowhere", async () => {
  const p = await renderWarning();
  const choice = await p.choose();
  p.hide(true);
  await p.answer(choice, GRANTED);
  assert.equal(p.win.location.href, "");
});

test("breaker-42 (a): bfcache round trip: the old grant's reply neither redirects nor touches a newer grant", async () => {
  const p = await renderWarning();
  const old = await p.choose();
  p.hide(true);
  p.show(true);
  const fresh = await p.choose(1);

  await p.answer(old, { ok: true, destination: "https://old.invalid/" });
  assert.equal(p.win.location.href, "", "the reply from before the restore redirected");
  assertLocked(p, fresh.button);

  // The lock is real: another press asks for nothing.
  await p.option(0).click();
  await settle();
  assert.equal(p.grants.length, 2);

  await p.answer(fresh, GRANTED);
  assert.equal(p.win.location.href, SITE);
});

test("breaker-42 (a): bfcache round trip: an old refusal does not lock or annotate the newer grant", async () => {
  for (const refusal of [{ ok: false, reason: "daily-limit", passesLeftToday: 0, nextPassAt: Date.now() + 60000 }, { ok: false, reason: "staleSurface" }, { ok: false }]) {
    const p = await renderWarning();
    const old = await p.choose();
    p.hide(true);
    p.show(true);
    const fresh = await p.choose();

    await p.answer(old, refusal);
    assert.equal(p.win.location.href, "", JSON.stringify(refusal));
    assert.equal(p.$("passNote").textContent, "", JSON.stringify(refusal));
    assertLocked(p, fresh.button);

    await p.answer(fresh, GRANTED);
    assert.equal(p.win.location.href, SITE);
  }
});

test("breaker-42 (a): non-persisted pagehide followed by a reply is harmless", async () => {
  const p = await renderWarning();
  const choice = await p.choose();
  p.hide(false);
  await p.answer(choice, GRANTED); // awaiting `done` also proves nothing threw
  assert.equal(p.win.location.href, "");
  assert.equal(p.$("passNote").textContent, "");
});

test("breaker-42 (a): after a restore a fresh choice works, whether or not the old reply ever arrived", async () => {
  // The old reply never arrives.
  const hung = await renderWarning();
  await hung.choose();
  hung.hide(true);
  hung.show(true);
  assert.equal(hung.$("passCancel").disabled, false);
  assert.ok(hung.$("passOptions").children.every((b) => !b.disabled && hung.label(b) !== OPENING));
  await hung.answer(await hung.choose(), GRANTED);
  assert.equal(hung.win.location.href, SITE);

  // The old reply arrives while the page is still hidden.
  const early = await renderWarning();
  const old = await early.choose();
  early.hide(true);
  await early.answer(old, GRANTED);
  early.show(true);
  await early.answer(await early.choose(), GRANTED);
  assert.equal(early.win.location.href, SITE);

  // Left and restored with nothing in flight.
  const idle = await renderWarning();
  idle.hide(true);
  idle.show(true);
  await idle.answer(await idle.choose(), GRANTED);
  assert.equal(idle.win.location.href, SITE);
});

test("breaker-42 (a): refusal or error replies arriving after leaving show nothing and do not throw", async () => {
  const replies = [
    ["daily-limit", (r) => r.resolve({ ok: false, reason: "daily-limit", passesLeftToday: 0, nextPassAt: Date.now() + 60000 })],
    ["cooldown", (r) => r.resolve({ ok: false, reason: "cooldown", nextPassAt: Date.now() + 60000 })],
    ["staleSurface", (r) => r.resolve({ ok: false, reason: "staleSurface" })],
    ["refused", (r) => r.resolve({ ok: false })],
    ["no reply", (r) => r.resolve(undefined)],
    ["rejected", (r) => r.reject(new Error("worker gone"))]
  ];
  for (const [name, send] of replies) {
    const p = await renderWarning();
    const choice = await p.choose();
    p.hide(true);
    send(choice.reply);
    await choice.done;
    await settle();
    assert.equal(p.$("passNote").textContent, "", name);
    assert.equal(p.$("passNote").hidden, true, name);
    assert.equal(p.win.location.href, "", name);
  }
});
