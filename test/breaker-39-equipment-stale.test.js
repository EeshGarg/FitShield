"use strict";
/**
 * Breaker round 39: the equipment chips must not drop an item another Settings
 * tab added after this tab was drawn.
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
  return { doc, core: context.FitShieldCore };
}

const click = async ({ doc }, name) => {
  const chip = [...doc.getById("equipmentChips").children].find((c) => c.textContent === name);
  assert.ok(chip, `premise: ${name} chip rendered`);
  await Promise.all(chip._listeners.click.map((fn) => fn({ target: chip, preventDefault() {} })));
  await sleep(50);
};

test("breaker-39: equipment added in one tab survives a chip click in a stale tab", async () => {
  const store = { equipment: ["stove"] };
  const a = await openTab(store);
  const b = await openTab(store);
  const [first, second] = a.core.EQUIPMENT_ITEMS.filter((item) => item !== "stove");
  await click(a, first);
  assert.ok(store.equipment.includes(first), "premise");
  await click(b, second);
  assert.deepEqual([...store.equipment].sort(), ["stove", first, second].sort());
});
