"use strict";
/**
 * breaker-42: the block page is refused a pass by the opt-in limit (every option
 * locks and the reason shows), then goes into the back/forward cache and comes
 * back. The limit still applies, so the restored chooser must still say so
 * rather than offer options the worker will refuse.
 *
 * FS_WARNING_JS runs the same tests against another copy of warning.js.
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

const HOUR = 60 * 60 * 1000;

const chooser = (p) => ({
  disabled: p.$("passOptions").children.map((b) => b.disabled),
  note: p.$("passNote").textContent,
  noteHidden: p.$("passNote").hidden
});

function restore(p) {
  p.hide(true);
  p.show(true);
}

for (const reason of ["daily-limit", "cooldown"]) {
  test(`breaker-42: a ${reason} refusal is still shown and enforced after a bfcache restore`, async () => {
    const p = await renderWarning();
    const refusal = { ok: false, reason, nextPassAt: Date.now() + HOUR };
    if (reason === "daily-limit") refusal.passesLeftToday = 0;
    await p.answer(await p.choose(), refusal);

    const before = chooser(p);
    assert.ok(before.disabled.length > 0 && before.disabled.every(Boolean), "the refusal locks every option");
    assert.notEqual(before.note, "", "the refusal says why");

    restore(p);

    const after = chooser(p);
    assert.ok(after.disabled.every(Boolean), `options re-enabled while the limit applies: ${after.disabled}`);
    assert.equal(after.note, before.note);
    assert.equal(after.noteHidden, false);
    assert.equal(p.$("passCancel").disabled, false, "Never mind still works");
  });
}

test("breaker-42: with no limit active, a restore leaves every option enabled and the note empty", async () => {
  const p = await renderWarning();
  await p.choose(); // a grant that never answers
  restore(p);

  const after = chooser(p);
  assert.ok(after.disabled.length > 0 && after.disabled.every((d) => !d));
  assert.equal(after.note, "");
  assert.equal(after.noteHidden, true);
  assert.equal(p.$("passCancel").disabled, false);
});

test("breaker-42: a limit that has run out by the time of the restore no longer locks the options", async () => {
  const p = await renderWarning();
  await p.answer(await p.choose(), { ok: false, reason: "cooldown", nextPassAt: Date.now() - 1000 });
  restore(p);

  const after = chooser(p);
  assert.ok(after.disabled.every((d) => !d));
  assert.equal(after.note, "");
});
