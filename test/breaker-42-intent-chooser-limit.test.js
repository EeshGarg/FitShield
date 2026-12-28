"use strict";
/**
 * breaker-42: the intent prompt's "legitimate" and "someone else" answers open
 * the pass chooser directly, without Continue (which a pass limit disables). While
 * a daily limit or cooldown stands the chooser must open locked, say why, and put
 * focus on "Never mind".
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

const HOUR = 60 * 60 * 1000;

/** A block page that asks for the intent; `limit` is what the worker says about passes. */
async function renderWarning(limit) {
  const document = makeLazyDocument(read("warning.html"));
  const sent = [];
  const win = {
    location: { search: "?site=doordash.com&k=tok", href: "" },
    history: { length: 3, back() {} },
    opener: null,
    matchMedia: () => ({ matches: true, addEventListener() {}, addListener() {} }),
    requestAnimationFrame: (fn) => { fn(); return 1; },
    setInterval: () => 1, clearInterval() {},
    setTimeout: () => 1, clearTimeout() {},
    addEventListener() {}
  };
  const respond = (m) => {
    if (m.type === "getBlockContext") {
      return { ok: true, timerSeconds: 60, passDurationMinutes: 5, askIntent: true,
        site: { domain: "doordash.com", label: "DoorDash", home: "https://www.doordash.com/" }, ...limit };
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
  // The prompt is only shown once the catalog has loaded; no dish is needed.
  sandbox.FitShieldRecipes.loadCatalog = async () => {};
  sandbox.FitShieldRecipes.selectAlternative = () => ({ entry: null });
  vm.runInContext(fs.readFileSync(WARNING_JS, "utf8"), sandbox, { filename: "warning.js" });
  await settle();
  return { $: (id) => document.getElementById(id), sent };
}

const INTENTS = { legitimate: "intentLegitimate", "someone-else": "intentSomeoneElse" };

async function answerIntent(p, labelKey) {
  assert.equal(p.$("intentPanel").hidden, false, "the prompt is up");
  const button = p.$("intentOptions").children.find((b) => b.textContent === labelKey);
  assert.ok(button, `no ${labelKey} answer`);
  p.$("passPanel").hidden = true; // as in the shipped markup
  await button.click();
  await settle();
  assert.equal(p.$("passPanel").hidden, false, "the chooser opens");
}

const LIMITS = {
  "daily-limit": { note: /today's passes/, context: () => ({ passLimitReason: "daily-limit", passDailyLimit: 2, passesLeftToday: 0, nextPassAt: Date.now() + HOUR }) },
  cooldown: { note: /Next pass available/, context: () => ({ passLimitReason: "cooldown", nextPassAt: Date.now() + HOUR }) }
};

for (const [intent, labelKey] of Object.entries(INTENTS)) {
  for (const [reason, limit] of Object.entries(LIMITS)) {
    test(`breaker-42: "${intent}" under a ${reason} opens a locked, explained chooser`, async () => {
      const p = await renderWarning(limit.context());
      await answerIntent(p, labelKey);

      const options = p.$("passOptions").children;
      assert.ok(options.length > 0);
      assert.ok(options.every((b) => b.disabled), `options pressable while limited: ${options.map((b) => b.disabled)}`);
      assert.equal(p.$("passNote").hidden, false);
      assert.match(p.$("passNote").textContent, limit.note);
      assert.equal(p.$("passCancel").disabled, false);
      assert.equal(p.$("passCancel").focused, true, "focus goes to Never mind");
      assert.ok(options.every((b) => !b.focused));
      assert.equal(p.sent.filter((m) => m.type === "grantPass").length, 0);
    });
  }

  test(`breaker-42: "${intent}" with no limit opens a usable chooser`, async () => {
    const p = await renderWarning({});
    await answerIntent(p, labelKey);

    const options = p.$("passOptions").children;
    assert.ok(options.length > 0 && options.every((b) => !b.disabled));
    assert.equal(p.$("passNote").textContent, "");
    assert.equal(p.$("passNote").hidden, true);
    assert.equal(options[0].focused, true);
    assert.equal(p.$("passCancel").focused, false);
  });
}
