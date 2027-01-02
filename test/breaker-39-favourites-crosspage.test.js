"use strict";
/**
 * Breaker round 39, two open block pages sharing one storage: saves must not
 * overwrite each other, and a failed save must revert to what storage holds.
 * The harness offers an in-memory navigator.locks (exclusive, FIFO) shared by
 * the pages, as same-origin extension pages get in a browser.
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
const copy = (v) => JSON.parse(JSON.stringify(v));
const entry = (id) => ({ id, kind: "quick", title: id, description: "d", totalMinutes: 1, diet: "omnivore", allergens: [], equipment: [], ingredients: [], steps: [] });
const FAILED = "saveFailedNotice";

function makeLocks() {
  const tails = new Map();
  return {
    request(name, ...rest) {
      const callback = rest[rest.length - 1];
      const run = (tails.get(name) || Promise.resolve()).then(() => callback({ name, mode: "exclusive" }));
      tails.set(name, run.then(() => {}, () => {}));
      return run;
    }
  };
}

/** One profile: the storage and lock manager every page of it shares. */
function makeProfile({ locks = true } = {}) {
  const profile = {
    store: {},
    locks: locks ? makeLocks() : undefined,
    hold: false,
    pending: [], // held replies, in issue order
    failSet: false,
    clicks: []
  };
  const reply = (run) => new Promise((resolve, reject) => {
    const go = () => { try { resolve(run()); } catch (error) { reject(error); } };
    if (profile.hold) profile.pending.push(go); else go();
  });
  profile.local = {
    get: (keys) => (keys === "alternativeFavorites"
      ? reply(() => copy(profile.store))
      : Promise.resolve(copy(profile.store))),
    set: (obj) => {
      const value = copy(obj);
      return reply(() => {
        if (profile.failSet) throw new Error("QUOTA_BYTES quota exceeded");
        Object.assign(profile.store, value);
      });
    }
  };
  // Releases held replies one at a time until none is left.
  profile.drain = async ({ newestFirst = false } = {}) => {
    for (;;) {
      await settle(5);
      if (!profile.pending.length) break;
      (newestFirst ? profile.pending.pop() : profile.pending.shift())();
    }
    await Promise.all(profile.clicks);
  };
  return profile;
}

async function openBlockPage(profile, recipeId) {
  const document = makeLazyDocument(read("warning.html"));
  const navigator = profile.locks ? { locks: profile.locks } : {};
  const win = {
    navigator,
    location: { search: "?site=doordash.com", href: "" },
    history: { length: 1, back() {} },
    matchMedia: () => ({ matches: true, addEventListener() {}, addListener() {} }),
    requestAnimationFrame: (fn) => { fn(); return 1; },
    setInterval: () => 1, clearInterval() {}, setTimeout: () => 1, clearTimeout() {}, addEventListener() {}
  };
  const sandbox = {
    document, window: win, navigator, console: { log() {}, warn() {}, error() {}, info() {} },
    chrome: {
      runtime: {
        getURL: (p) => p,
        sendMessage: async (m) => (m.type === "getBlockContext"
          ? { ok: true, timerSeconds: 1, site: { domain: "doordash.com", label: "DoorDash" }, passDurationMinutes: 5, preferences: { alternativeFavorites: copy(profile.store.alternativeFavorites || []) } }
          : { ok: true })
      },
      storage: { local: profile.local, onChanged: { addListener() {} } }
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
  vm.runInContext(fs.readFileSync(WARNING_JS, "utf8"), sandbox, { filename: "warning.js" });
  await settle();

  const $ = (id) => document.getElementById(id);
  assert.equal($("altTitle").textContent, recipeId, "premise: the alternative is shown");

  return {
    $,
    pressed: () => $("favAlt").getAttribute("aria-pressed"),
    favorites: () => [...vm.runInContext("state.favorites", sandbox)],
    // Not awaited: a held storage reply would never let the listener finish.
    press() { profile.clicks.push($("favAlt").click()); }
  };
}

test("breaker-39 cross-page: two pages saving at once keep both favourites", async () => {
  const profile = makeProfile();
  const a = await openBlockPage(profile, "alpha");
  const b = await openBlockPage(profile, "beta");
  profile.hold = true;
  a.press();
  b.press();
  await profile.drain();
  assert.deepEqual([...(profile.store.alternativeFavorites || [])].sort(), ["alpha", "beta"]);
});

// Same star on two pages that disagree: one loaded before it was favourited
// (its press means "on"), one after (its press means "off").
for (const newestFirst of [false, true]) {
  for (const later of ["on", "off"]) {
    test(`breaker-39 cross-page: same star, later press "${later}" wins with ${newestFirst ? "newest" : "oldest"}-first replies`, async () => {
      const profile = makeProfile();
      const wantsOn = await openBlockPage(profile, "alpha");
      profile.store.alternativeFavorites = ["alpha"];
      const wantsOff = await openBlockPage(profile, "alpha");
      profile.hold = true;
      const order = later === "on" ? [wantsOff, wantsOn] : [wantsOn, wantsOff];
      order.forEach((page) => page.press());
      await profile.drain({ newestFirst });
      assert.deepEqual(profile.store.alternativeFavorites, later === "on" ? ["alpha"] : []);
    });
  }
}

for (const actual of [true, false]) {
  test(`breaker-39 cross-page: a failed save reverts to the stored value (favourited: ${actual}), not the page's old copy`, async () => {
    const profile = makeProfile();
    if (!actual) profile.store.alternativeFavorites = ["alpha"];
    const page = await openBlockPage(profile, "alpha");
    // Another page changes the same star after this one loaded.
    profile.store.alternativeFavorites = actual ? ["alpha"] : [];
    profile.failSet = true;
    page.press();
    await profile.drain();
    assert.deepEqual(profile.store.alternativeFavorites, actual ? ["alpha"] : [], "premise: nothing was saved");
    assert.equal(page.pressed(), String(actual));
    assert.equal(page.favorites().includes("alpha"), actual);
    assert.equal(page.$("chosenNote").textContent, FAILED);
    assert.equal(page.$("chosenNote").hidden, false);
  });
}

test("breaker-39 cross-page: without navigator.locks the page still saves and does not throw", async () => {
  const profile = makeProfile({ locks: false });
  const page = await openBlockPage(profile, "alpha");
  page.press();
  await profile.drain();
  assert.deepEqual(profile.store.alternativeFavorites, ["alpha"]);
  assert.equal(page.pressed(), "true");
  assert.notEqual(page.$("chosenNote").textContent, FAILED);
});
