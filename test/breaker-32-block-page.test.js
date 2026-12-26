"use strict";
/**
 * Breaker round 32 (b): the block page's alternatives panel and pass-limit clock,
 * driven through the real warning.js and the real recipes.js ranking, with a
 * catalog the test controls. Reproduced defects are `todo` (they run and are
 * reported, but do not fail the suite); invariants that hold are plain tests.
 */
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");

const { makeLazyDocument, settle } = require("./helpers/lazy-dom.js");

const EXT = path.join(__dirname, "..", "extension");
const read = (f) => fs.readFileSync(path.join(EXT, f), "utf8");

function entry(over) {
  return { id: "e1", kind: "quick", title: "Water", description: "d", totalMinutes: 1, diet: "omnivore", allergens: [], equipment: [], ingredients: [], steps: [], ...over };
}

// opts: catalog (document passed to primeCatalog, or undefined = throw), context, preferences, now, DateImpl
async function renderWarning(opts = {}) {
  const document = makeLazyDocument(read("warning.html"));
  const sent = [];
  const timeouts = [];
  const intervals = [];
  const win = {
    location: { search: opts.search || "?site=doordash.com", href: "" },
    history: { length: 1, back() {} },
    matchMedia: () => ({ matches: true, addEventListener() {}, addListener() {} }),
    requestAnimationFrame: (fn) => { fn(); return 1; },
    setInterval: (fn) => { intervals.push(fn); return intervals.length; }, clearInterval() {},
    setTimeout: (fn, ms) => { timeouts.push({ fn, ms }); return timeouts.length; }, clearTimeout() {},
    addEventListener() {}
  };
  const i18nT = opts.t || ((k, subs) => (subs ? `${k}|${[].concat(subs).join("|")}` : k));
  const sandbox = {
    document, window: win, console: { log() {}, warn() {}, error() {}, info() {} },
    chrome: {
      runtime: {
        getURL: (p) => p,
        sendMessage: async (m) => {
          sent.push(m);
          if (m.type === "getBlockContext") {
            return {
              ok: true, timerSeconds: 1, site: { domain: "doordash.com", label: "DoorDash" }, passDurationMinutes: 5,
              ...(opts.context || {})
            };
          }
          return { ok: true };
        }
      },
      storage: { local: { get: async () => ({}), set: async () => {} }, onChanged: { addListener() {} } }
    },
    FitShieldI18n: { t: i18nT, categoryName: (c) => c, countryName: (c) => c, ready: Promise.resolve(), getLanguage: () => opts.language || "en", onChange() {} },
    sessionStorage: { getItem: () => null, setItem() {}, removeItem() {} },
    URLSearchParams, URL, Intl, Date: opts.DateImpl || Date, Math, JSON, Number, String, Array, Object, Set, Map, Promise, Error, RegExp, isNaN, parseInt, parseFloat,
    setTimeout: win.setTimeout, clearTimeout() {}, setInterval: () => 0, clearInterval() {}, requestAnimationFrame: win.requestAnimationFrame,
    location: win.location, matchMedia: win.matchMedia
  };
  sandbox.self = sandbox; sandbox.globalThis = sandbox;
  vm.createContext(sandbox);
  vm.runInContext(read("recipes.js"), sandbox, { filename: "recipes.js" });
  const R = sandbox.FitShieldRecipes;
  if (opts.catalog !== undefined) {
    R.primeCatalog(opts.catalog);
  } else {
    R.loadCatalog = async () => { throw new Error("no catalog"); };
  }
  vm.runInContext(read("warning.js"), sandbox, { filename: "warning.js" });
  await settle();
  return { $: (id) => document.getElementById(id), sent, timeouts, intervals, document };
}

const ingredientTexts = (p) => p.$("altIngredients").children.map((c) => c.textContent);
const unhandled = [];
process.on("unhandledRejection", (e) => unhandled.push(e));

test("breaker-32: an empty or missing catalog hides the alternatives panel and still counts down", async () => {
  for (const catalog of [{}, { recipes: [] }, { recipes: "nope", quickAlternatives: 7 }, { recipes: [null, 1, "x", {}] }, undefined]) {
    const p = await renderWarning({ catalog, context: { timerSeconds: 20 } });
    assert.equal(p.$("altPanel").hidden, true, JSON.stringify(catalog));
    assert.ok(Number(p.$("timer").textContent) >= 1, "no countdown");
    assert.equal(p.$("continue").disabled, true);
  }
});

test("breaker-32: markup in every recipe field is written as text, never parsed", async () => {
  const evil = "<img src=x onerror=alert(1)>";
  const p = await renderWarning({
    catalog: { recipes: [entry({
      title: evil, description: evil, storage: evil,
      ingredients: [{ item: evil, quantity: 1, unit: "cup", note: evil }, evil, { item: evil, optional: true }],
      steps: [evil], equipment: [evil], allergens: [evil],
      substitutions: [{ for: evil, use: evil }]
    })] }
  });
  assert.equal(p.$("altPanel").hidden, false);
  assert.equal(p.$("altTitle").textContent, evil);
  assert.equal(p.$("altDesc").textContent, evil);
  assert.ok(ingredientTexts(p).every((t) => t.includes(evil)), JSON.stringify(ingredientTexts(p)));
  assert.equal(p.$("altSteps").children[0].textContent, evil);
  assert.ok(p.$("altNote").textContent.includes(evil));
});

test("breaker-32: hostile scalar fields (objects, NaN, negative, huge) neither throw nor render 'undefined'/'NaN'", async () => {
  const p = await renderWarning({
    catalog: { recipes: [entry({
      title: "T", description: 5, totalMinutes: "abc", activeMinutes: -3, servings: {},
      ingredients: [{ item: null, quantity: "x", unit: {} }, 42, [], { item: "ok", quantity: Infinity, unit: "g" }],
      steps: [null, 7], equipment: "oven", allergens: "gluten", substitutions: []
    })] }
  });
  assert.equal(p.$("altPanel").hidden, false, "entry was filtered out; the test would be vacuous");
  const shown = [p.$("altTitle").textContent, p.$("altDesc").textContent, ...ingredientTexts(p), p.$("altAnnounce").textContent].join(" | ");
  assert.doesNotMatch(shown, /undefined|NaN|\[object/, shown);
});

test("breaker-32: a 50,000-item ingredient list renders without hanging", async () => {
  const ingredients = Array.from({ length: 50000 }, (_, i) => ({ item: "i" + i, quantity: 1, unit: "g" }));
  const t0 = Date.now();
  const p = await renderWarning({ catalog: { recipes: [entry({ ingredients })] } });
  assert.equal(p.$("altIngredients").children.length, 50000);
  assert.ok(Date.now() - t0 < 5000, "took " + (Date.now() - t0));
});

test("breaker-32: 'Show another' with a single entry keeps showing it and never throws", async () => {
  const p = await renderWarning({ catalog: { recipes: [entry({ title: "Only one" })] } });
  for (let i = 0; i < 5; i += 1) {
    await p.$("anotherAlt").click();
    await settle(5);
    assert.equal(p.$("altTitle").textContent, "Only one");
    assert.equal(p.$("altPanel").hidden, false);
  }
  assert.deepEqual(unhandled, []);
  // Rotating back to the same entry must not count it as shown again.
  assert.equal(p.sent.filter((m) => m.type === "recordAlternativeShown").length, 1);
});

test("breaker-32: 'Show another' across many entries cycles every one and wraps", async () => {
  const recipes = [1, 2, 3].map((n) => entry({ id: "e" + n, title: "T" + n }));
  const p = await renderWarning({ catalog: { recipes } });
  const seen = [p.$("altTitle").textContent];
  for (let i = 0; i < 6; i += 1) { await p.$("anotherAlt").click(); await settle(5); seen.push(p.$("altTitle").textContent); }
  assert.deepEqual([...new Set(seen)].sort(), ["T1", "T2", "T3"]);
  assert.equal(seen[0], seen[3]);
});

test("breaker-32: a null element inside substitutions must not take the whole alternatives panel down", {
  todo: "breaker-32: warning.js:~879 `entry.substitutions.map((swap) => `${swap.for} ...`)` throws TypeError on a null/non-object element, renderAlternative aborts, initialize() catches it and hides the panel. LATENT: curated data has no null swap and normalizeCustomAlternatives drops substitutions, so not reachable from shipped data today"
}, async () => {
  const p = await renderWarning({ catalog: { recipes: [entry({ substitutions: [null, { for: "a", use: "b" }] })] } });
  assert.equal(p.$("altPanel").hidden, false);
});

test("breaker-32: the pass-limit retry time is formatted in the pinned UI language, not the browser's", {
  todo: "breaker-32: warning.js:335 formatClock() calls toLocaleTimeString([]) (browser locale); settings.js:581 honours the pinned language. A user who pins Arabic in an English browser sees 'Next pass available at 9:30 PM' inside Arabic text; popup.js:239 and :1031 share the gap"
}, async () => {
  const calls = [];
  class SpyDate extends Date {
    toLocaleTimeString(loc, o) { calls.push(loc); return super.toLocaleTimeString(loc, o); }
  }
  await renderWarning({
    DateImpl: SpyDate, language: "ar",
    context: { passLimitReason: "cooldown", nextPassAt: Date.now() + 3600000, passesLeftToday: 0, passDailyLimit: 3 }
  });
  assert.ok(calls.length > 0, "page never formatted a time");
  assert.ok(calls.every((l) => Array.isArray(l) ? l.length > 0 : typeof l === "string" && l.length > 0),
    "locale argument was " + JSON.stringify(calls[0]));
});

test("breaker-32: a pass-limit time absurdly far out (year 275760+) never prints 'Invalid Date'", async () => {
  const p = await renderWarning({ context: { passLimitReason: "daily-limit", nextPassAt: 8.64e15 + 1e6, passesLeftToday: 0, passDailyLimit: 1 } });
  const txt = [p.$("passLimitNote").textContent, p.$("continue").textContent, p.$("passNote") && p.$("passNote").textContent].join(" ");
  assert.doesNotMatch(txt, /Invalid/);
});

test("breaker-32: left open past nextPassAt, the page asks the worker again instead of trusting its stale refusal", async () => {
  const now = Date.now();
  const p = await renderWarning({ context: { passLimitReason: "cooldown", nextPassAt: now + 50, passesLeftToday: 0, passDailyLimit: 3 } });
  assert.equal(p.$("continue").disabled, true);
  await new Promise((r) => setTimeout(r, 80));
  const pending = p.timeouts.splice(0);
  pending.forEach((t) => t.fn());
  await settle();
  assert.ok(p.sent.filter((m) => m.type === "getBlockContext").length >= 2, "never re-asked the worker");
});

test("breaker-32: a single refresh wait is bounded to 6h even when nextPassAt is days away (overnight tab)", async () => {
  const p = await renderWarning({ context: { passLimitReason: "daily-limit", nextPassAt: Date.now() + 3 * 86400000, passesLeftToday: 0, passDailyLimit: 1 } });
  assert.ok(p.timeouts.length > 0);
  assert.ok(p.timeouts.every((t) => t.ms <= 6 * 3600 * 1000 + 5), JSON.stringify(p.timeouts.map((t) => t.ms)));
});

test("breaker-32: the countdown is tick-counted, so a wall-clock jump forward cannot shorten the pause", async () => {
  const RealNow = Date.now;
  const p = await renderWarning({ context: { timerSeconds: 30 } });
  try {
    Date.now = () => RealNow() + 7 * 86400000;
    p.intervals.forEach((fn) => fn());
  } finally { Date.now = RealNow; }
  assert.equal(p.$("continue").disabled, true, "a clock jump unlocked Continue");
  assert.ok(Number(p.$("timer").textContent) >= 28);
});
