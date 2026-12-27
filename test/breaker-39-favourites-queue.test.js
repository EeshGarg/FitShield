"use strict";
/**
 * Breaker round 39, adversarial follow-up: block-page favourite saves are queued,
 * re-read the stored list, and revert on failure. Storage replies here are held
 * and released by the test, NEWEST FIRST, so any two saves that overlap land in
 * the worst possible order.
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
const copy = (v) => JSON.parse(JSON.stringify(v));
const entry = (id) => ({ id, kind: "quick", title: id, description: "d", totalMinutes: 1, diet: "omnivore", allergens: [], equipment: [], ingredients: [], steps: [] });
const FAILED = "saveFailedNotice";

function makeStorage(initial) {
  const s = {
    store: copy(initial),
    hold: false,
    pending: [], // held replies, in issue order
    setFails: [], // one flag per favourite write, in issue order
    failGet: false,
    landed: [], // favourite lists in the order they reached storage
    writes: 0 // every mutating call, whatever the key or area
  };
  const reply = (run) => new Promise((resolve, reject) => {
    const go = () => { try { resolve(run()); } catch (error) { reject(error); } };
    if (s.hold) s.pending.push(go); else go();
  });
  const mutate = () => { s.writes += 1; return Promise.resolve(); };
  s.local = {
    get: (keys) => (keys === "alternativeFavorites"
      ? reply(() => {
        if (s.failGet) throw new Error("storage read failed");
        return copy(s.store);
      })
      : Promise.resolve(copy(s.store))),
    set: (obj) => {
      s.writes += 1;
      const value = copy(obj);
      const fail = "alternativeFavorites" in value && s.setFails.shift() === true;
      return reply(() => {
        if (fail) throw new Error("QUOTA_BYTES quota exceeded");
        Object.assign(s.store, value);
        if (value.alternativeFavorites) s.landed.push(value.alternativeFavorites);
      });
    },
    remove: mutate,
    clear: mutate
  };
  return s;
}

async function openBlockPage({ stored = {}, preview = false } = {}) {
  const storage = makeStorage(stored);
  const messages = [];
  const document = makeLazyDocument(read("warning.html"));
  const win = {
    location: { search: "?site=doordash.com" + (preview ? "&preview=1" : ""), href: "" },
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
        sendMessage: async (m) => {
          messages.push(m);
          return m.type === "getBlockContext"
            ? { ok: true, timerSeconds: 1, site: { domain: "doordash.com", label: "DoorDash" }, passDurationMinutes: 5, preferences: { alternativeFavorites: copy(storage.store.alternativeFavorites || []) } }
            : { ok: true };
        }
      },
      storage: { local: storage.local, sync: storage.local, session: storage.local, onChanged: { addListener() {} } }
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
  sandbox.FitShieldRecipes.primeCatalog({ recipes: [entry("alpha")] });
  vm.runInContext(fs.readFileSync(WARNING_JS, "utf8"), sandbox, { filename: "warning.js" });
  await settle();

  const $ = (id) => document.getElementById(id);
  assert.equal($("altTitle").textContent, "alpha", "premise: the alternative is shown");

  const clicks = [];
  const page = {
    $, storage, messages,
    pressed: () => $("favAlt").getAttribute("aria-pressed"),
    // Not awaited: a held storage reply would never let the listener finish.
    press() { clicks.push($("favAlt").click()); },
    // Releases the newest held reply until none is left.
    async drain(eachStep = () => {}) {
      for (;;) {
        await settle(5);
        eachStep();
        if (!storage.pending.length) break;
        storage.pending.pop()();
      }
      await Promise.all(clicks);
    }
  };
  return page;
}

const assertNoFailureShown = (page) => {
  assert.notEqual(page.$("chosenNote").textContent, FAILED);
  assert.notEqual(page.$("altAnnounce").textContent, FAILED);
};

const assertFailureShown = (page) => {
  assert.equal(page.$("chosenNote").textContent, FAILED);
  assert.equal(page.$("chosenNote").hidden, false);
  assert.equal(page.$("altAnnounce").textContent, FAILED);
};

for (const presses of [3, 4]) {
  test(`breaker-39 queue: ${presses} rapid presses on one star end as the last press, in press order`, async () => {
    const page = await openBlockPage();
    page.storage.hold = true;
    const wanted = [];
    for (let i = 0; i < presses; i++) {
      page.press();
      wanted.push(i % 2 === 0);
      assert.equal(page.pressed(), String(wanted[i]), "the star follows each press at once");
    }
    const last = wanted[presses - 1];
    await page.drain(() => {
      assert.ok(page.storage.pending.length <= 1, "two saves of one star are in flight at once");
      assert.equal(page.pressed(), String(last), "no earlier reply moves the star");
    });
    assert.deepEqual(page.storage.landed, wanted.map((on) => (on ? ["alpha"] : [])), "writes landed out of press order");
    assert.deepEqual(page.storage.store.alternativeFavorites, last ? ["alpha"] : []);
    assertNoFailureShown(page);
  });
}

test("breaker-39 queue: an earlier press failing under later successful ones shows nothing", async () => {
  const page = await openBlockPage();
  page.storage.hold = true;
  page.storage.setFails = [true, false, false];
  page.press();
  page.press();
  page.press();
  await page.drain(() => {
    assert.equal(page.pressed(), "true");
    assertNoFailureShown(page);
  });
  assert.deepEqual(page.storage.store.alternativeFavorites, ["alpha"]);
});

for (const was of [false, true]) {
  test(`breaker-39 queue: a failed only press reverts the star to ${was}, says so, and a retry clears it`, async () => {
    const page = await openBlockPage({ stored: was ? { alternativeFavorites: ["alpha"] } : {} });
    const before = copy(page.storage.store);
    page.storage.setFails = [true];
    page.press();
    await page.drain();
    assert.equal(page.pressed(), String(was));
    assert.deepEqual(page.storage.store, before);
    assertFailureShown(page);

    page.press();
    await page.drain();
    assert.equal(page.pressed(), String(!was));
    assert.deepEqual(page.storage.store.alternativeFavorites, was ? [] : ["alpha"]);
    assert.equal(page.$("chosenNote").textContent, "");
    assert.equal(page.$("chosenNote").hidden, true);
  });
}

test("breaker-39 queue: two failed presses revert to what storage last confirmed", async () => {
  const page = await openBlockPage();
  page.storage.hold = true;
  page.storage.setFails = [false, true, true];
  page.press(); // on, saved
  page.press(); // off, fails
  page.press(); // on, fails
  await page.drain();
  assert.equal(page.pressed(), "true");
  assert.deepEqual(page.storage.store.alternativeFavorites, ["alpha"]);
  assertFailureShown(page);
});

test("breaker-39 queue: a failed read is a failed save and the stale copy is never written", async () => {
  const page = await openBlockPage({ stored: { alternativeFavorites: ["old"] } });
  // Another page saved after this one loaded.
  page.storage.store.alternativeFavorites = ["old", "elsewhere"];
  page.storage.failGet = true;
  const writes = page.storage.writes;
  page.press();
  await page.drain();
  assert.equal(page.storage.writes, writes, "nothing may be written without a fresh read");
  assert.deepEqual(page.storage.store.alternativeFavorites, ["old", "elsewhere"]);
  assert.equal(page.pressed(), "false");
  assertFailureShown(page);

  page.storage.failGet = false;
  page.press();
  await page.drain();
  assert.deepEqual(page.storage.store.alternativeFavorites, ["old", "elsewhere", "alpha"]);
  assert.equal(page.$("chosenNote").hidden, true);
});

test("breaker-39 queue: a full list of 200 drops the oldest and keeps the new favourite", async () => {
  const ids = Array.from({ length: 200 }, (_, i) => `f${i}`);
  const page = await openBlockPage({ stored: { alternativeFavorites: ids } });
  page.press();
  await page.drain();
  assert.deepEqual(page.storage.store.alternativeFavorites, [...ids.slice(1), "alpha"]);
  assert.equal(page.pressed(), "true");
});

test("breaker-39 queue: preview mode toggles the star and stores nothing", async () => {
  const page = await openBlockPage({ stored: { alternativeFavorites: ["old"] }, preview: true });
  for (const expected of ["true", "false", "true"]) {
    page.press();
    await page.drain();
    assert.equal(page.pressed(), expected);
  }
  assert.equal(page.storage.writes, 0);
  assert.deepEqual(page.storage.store, { alternativeFavorites: ["old"] });
  assert.deepEqual(page.messages.filter((m) => m.preview !== true).map((m) => m.type), []);
  assertNoFailureShown(page);
});
