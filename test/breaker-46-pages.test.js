"use strict";
/**
 * Breaker round 46: the first-run wizard over a custom schedule, and the block
 * page's intent shortcut and back/forward restore. Real page scripts in a vm.
 */
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");

const { makeLazyDocument, settle } = require("./helpers/lazy-dom.js");

const EXT = path.join(__dirname, "..", "extension");
const read = (f) => fs.readFileSync(path.join(EXT, f), "utf8");
const globals = () => ({ URL, URLSearchParams, Intl, Date, Math, JSON, Number, String, Array, Object, Set, Map, Promise, Error, RegExp, isNaN, parseInt, parseFloat });

async function runWelcome(store) {
  const document = makeLazyDocument(read("welcome.html"));
  document.querySelectorAll = () => [];
  document.getElementById("dots");
  const win = { location: { href: "" }, matchMedia: () => ({ matches: false }), addEventListener() {} };
  const chrome = {
    runtime: { getURL: (p) => p },
    storage: { local: { get: async (keys) => Object.fromEntries([].concat(keys).filter((k) => k in store).map((k) => [k, store[k]])), set: async () => {} } }
  };
  const sandbox = { ...globals(), document, window: win, chrome, console: { log() {}, warn() {}, error() {} }, setTimeout, clearTimeout };
  sandbox.self = sandbox; sandbox.globalThis = sandbox;
  vm.createContext(sandbox);
  for (const f of ["languages.js", "fitshield-core.js", "backup.js", "welcome.js"]) vm.runInContext(read(f), sandbox, { filename: f });
  await settle();
  return document;
}

test("breaker-46: the wizard must not show 'Always' as chosen over a custom schedule", async () => {
  const schedule = { mode: "windows", windows: [{ days: [6], start: "09:00", end: "10:00" }], until: null };
  const document = await runWelcome({ schedule, scheduleEnabled: true });
  const chips = document.getElementById("whenChoices").children;
  assert.equal(chips.length, 4, "premise: the four presets rendered");
  assert.deepEqual(
    chips.map((b) => b.getAttribute("aria-pressed")),
    ["false", "false", "false", "false"],
    "blocking is Saturdays 09:00-10:00 only, but a preset is pressed (index 0 is 'Always')"
  );
});

async function runWarning({ askIntent = false, timerSeconds = 30 } = {}) {
  const document = makeLazyDocument(read("warning.html"));
  const sent = [];
  const ticks = [];
  const listeners = {};
  const win = {
    location: { search: "?site=doordash.com&k=tok", href: "" },
    history: { length: 3, back() {} },
    matchMedia: () => ({ matches: true, addEventListener() {} }),
    requestAnimationFrame: (fn) => { fn(); return 1; },
    setInterval: (fn) => { ticks.push(fn); return ticks.length; }, clearInterval() {},
    setTimeout: () => 1, clearTimeout() {},
    addEventListener: (type, fn) => { (listeners[type] = listeners[type] || []).push(fn); }
  };
  const respond = (m) => {
    if (m.type === "getBlockContext") {
      return { ok: true, timerSeconds, askIntent, passDurationMinutes: 5, site: { domain: "doordash.com", label: "DoorDash", home: "https://www.doordash.com/" } };
    }
    if (m.type === "grantPass") return { ok: true, destination: "https://www.doordash.com/" };
    return { ok: true };
  };
  const sandbox = {
    ...globals(), document, window: win, console: { log() {}, warn() {}, error() {} },
    chrome: {
      runtime: { getURL: (p) => p, sendMessage: async (m) => { sent.push(m); return respond(m); } },
      storage: { local: { get: async () => ({}), set: async () => {} } }
    },
    FitShieldI18n: { t: (k) => k, categoryName: (c) => c, countryName: (c) => c, ready: Promise.resolve(), getLanguage: () => "en", onChange() {} },
    sessionStorage: { getItem: () => null, setItem() {} },
    performance: { getEntriesByType: () => [] },
    setTimeout: win.setTimeout, clearTimeout() {}
  };
  sandbox.self = sandbox; sandbox.globalThis = sandbox;
  vm.createContext(sandbox);
  vm.runInContext(read("recipes.js"), sandbox, { filename: "recipes.js" });
  const entry = { id: "r1", title: "Wrap", kind: "quick", totalMinutes: 5 };
  sandbox.FitShieldRecipes.loadCatalog = async () => {};
  sandbox.FitShieldRecipes.selectAlternative = () => ({ entry, reasons: [], relaxed: [], index: 0, count: 1 });
  // the markup's own initial state
  for (const id of ["intentPanel", "altPanel", "passPanel"]) document.getElementById(id).hidden = true;
  document.getElementById("continue").disabled = true;
  vm.runInContext(read("warning.js"), sandbox, { filename: "warning.js" });
  await settle();
  return {
    sent, win,
    $: (id) => document.getElementById(id),
    tick: (n) => { for (let i = 0; i < n; i += 1) ticks[0](); },
    fire: (type, event) => { for (const fn of listeners[type] || []) fn({ type, ...event }); }
  };
}

test("breaker-46: 'ordering for someone else' then 'Never mind' must still offer the alternative", async () => {
  const p = await runWarning({ askIntent: true });
  const options = p.$("intentOptions").children;
  assert.equal(options.length, 5, "premise: the intent prompt rendered");
  await options[4].click();
  await settle(5);
  assert.equal(p.$("passPanel").hidden, false, "premise: the chooser opened");
  await p.$("passCancel").click();
  assert.equal(p.$("passPanel").hidden, true);
  assert.equal(p.$("continue").disabled, true, "premise: the countdown is still running");
  assert.equal(p.$("intentPanel").hidden && p.$("altPanel").hidden, false,
    "no prompt, no alternative and a locked Continue: only Back is left, and focus was sent to the disabled button");
});

test("breaker-46: a block page restored after its pass was used must run the countdown again", async () => {
  const p = await runWarning({ timerSeconds: 30 });
  p.tick(30);
  await p.$("continue").click();
  await p.$("passOptions").children[0].click();
  await settle(5);
  assert.equal(p.win.location.href, "https://www.doordash.com/", "premise: the pass was granted and the page left");

  // Later (the pass has run out) the user presses Back: the frozen page returns.
  p.fire("pagehide", { persisted: true });
  p.win.location.href = "";
  p.fire("pageshow", { persisted: true });
  await settle(5);

  const reloads = p.win.location.href !== "";
  const option = p.$("passOptions").children[0];
  const offered = !p.$("passPanel").hidden && option && !option.disabled;
  assert.ok(reloads || !offered, "a second pass is one press away with no pause at all");
});
