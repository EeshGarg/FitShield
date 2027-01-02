"use strict";
/**
 * Breaker round 39: the kitchen chips (allergens, equipment, pantry) write the
 * whole list from this tab's render-time copy, so a stale Settings tab removes
 * an allergen another tab just added.
 */
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const vm = require("node:vm");
const { srcPath, buildDocument } = require("./helpers/settings-dom.js");

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const copy = (v) => JSON.parse(JSON.stringify(v));

async function openTab(store) {
  const doc = buildDocument(srcPath("settings.html"));
  const sandbox = {
    document: doc.document, window: {}, console: { log() {}, error() {}, warn() {} },
    chrome: {
      runtime: { getURL: (p) => p, getManifest: () => ({ version: "1.0.1" }) },
      storage: {
        local: {
          get: async (keys) => copy(Object.fromEntries([].concat(keys).filter((k) => k in store).map((k) => [k, store[k]]))),
          set: async (obj) => { Object.assign(store, copy(obj)); }
        },
        onChanged: { addListener() {} }
      }
    },
    navigator: {}, URL, URLSearchParams, setTimeout, clearTimeout
  };
  sandbox.self = sandbox; sandbox.globalThis = sandbox;
  const context = vm.createContext(sandbox);
  for (const file of ["fitshield-core.js", "preferences.js"]) {
    vm.runInContext(fs.readFileSync(srcPath(file), "utf8"), context, { filename: file });
  }
  await sleep(100);
  return doc;
}

const click = async (tab, id, index) => {
  const chip = tab.getById(id).children[index];
  assert.ok(chip, `premise: ${id} rendered`);
  await Promise.all(chip._listeners.click.map((fn) => fn({ target: chip, preventDefault() {} })));
  await sleep(50);
};

// Chip order follows preferences.js ALLERGENS: 1 = dairy, 3 = peanut.
test("breaker-39: an allergen added in one tab survives a chip click in a stale tab", async () => {
  const store = {};
  const a = await openTab(store);
  const b = await openTab(store);
  await click(a, "allergenChips", 3);
  assert.deepEqual(store.avoidAllergens, ["peanut"], "premise");
  await click(b, "allergenChips", 1);
  assert.deepEqual([...store.avoidAllergens].sort(), ["dairy", "peanut"]);
});

test("breaker-39: a pantry item added in one tab survives a chip click in a stale tab", async () => {
  const store = { pantry: [] };
  const a = await openTab(store);
  const b = await openTab(store);
  await click(a, "pantryChips", 0);
  assert.equal(store.pantry.length, 1, "premise");
  const first = store.pantry[0];
  await click(b, "pantryChips", 1);
  assert.ok(store.pantry.includes(first), "lost " + first + ": " + JSON.stringify(store.pantry));
});
