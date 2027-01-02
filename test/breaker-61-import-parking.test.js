"use strict";

// Breaker round 61: parking under `legacy` on import. The "chrome" store below returns
// object keys sorted, as Chromium's storage.local does; "firefox" keeps insertion order.

const test = require("node:test");
const assert = require("node:assert/strict");
const core = require("../extension/fitshield-core.js");
const backup = require("../extension/backup.js");

const sortKeys = (v) =>
  Array.isArray(v)
    ? v.map(sortKeys)
    : v && typeof v === "object"
      ? Object.fromEntries(Object.keys(v).sort().map((k) => [k, sortKeys(v[k])]))
      : v;

function useStore(order, seed = {}) {
  const clone = (v) => (order === "chrome" ? sortKeys(JSON.parse(JSON.stringify(v))) : JSON.parse(JSON.stringify(v)));
  let store = clone(seed);
  global.chrome = {
    storage: {
      local: {
        get: async (keys) =>
          keys === null || keys === undefined
            ? clone(store)
            : clone(Object.fromEntries([].concat(keys).filter((k) => k in store).map((k) => [k, store[k]]))),
        set: async (obj) => { store = clone({ ...store, ...obj }); },
        remove: async (keys) => { [].concat(keys).forEach((k) => delete store[k]); }
      }
    }
  };
  return () => store;
}

const file = (settings) => JSON.stringify({ _type: "fitshield-settings-backup", schema: 2, settings });
const alternatives = (n, tag = "Meal") =>
  Array.from({ length: n }, (_, i) => ({ title: `${tag} ${i}`, steps: ["Cook it."], id: `${tag}-${i}` }));
const restore = (settings) => backup.normalizeImported(backup.parseBackup(file(settings)));

for (const order of ["firefox", "chrome"]) {
  test(`${order}: importing one file again and again parks each entry once`, async () => {
    const read = useStore(order);
    const text = file({
      customAlternatives: alternatives(63),
      customSites: ["a.com", { note: "old", domain: "not a host" }]
    });
    for (let i = 0; i < 6; i += 1) {
      await backup.importFromText(text);
      assert.equal(read().legacy.customAlternatives.length, 3, `alternatives after import ${i + 1}`);
      assert.equal(read().legacy.customSites.length, 1, `sites after import ${i + 1}`);
    }
  });

  test(`${order}: alternating two files stays bounded by their distinct entries (times two at most)`, async () => {
    const read = useStore(order);
    const files = ["A", "B"].map((tag) => file({ customAlternatives: alternatives(65, tag) }));
    for (let i = 0; i < 12; i += 1) await backup.importFromText(files[i % 2]);
    assert.ok(read().legacy.customAlternatives.length <= 20, String(read().legacy.customAlternatives.length));
  });

  test(`${order}: export then import carries legacy faithfully and reports nothing again`, async () => {
    const read = useStore(order);
    await backup.importFromText(file({ customAlternatives: alternatives(62), customSites: ["a.com", "bad host"] }));
    const before = JSON.stringify(sortKeys(read().legacy));
    const exported = JSON.stringify(await backup.collectBackup());
    useStore(order);
    const settings = backup.normalizeImported(backup.parseBackup(exported));
    assert.deepEqual(backup.notCarried(settings), []);
    assert.deepEqual(backup.trimmed(settings), []);
    await backup.applyImport(settings);
    assert.equal(JSON.stringify(sortKeys((await chrome.storage.local.get(null)).legacy)), before);
  });
}

test("a blank or null custom site is not reported as a site that was saved but isn't blocked", () => {
  const out = restore({ customSites: ["a.com", "", null] });
  assert.deepEqual(backup.notCarried(out), []);
});

test("a refused entry does not push a valid site out of the 500 that are blocked", () => {
  const sites = ["not a host", ...Array.from({ length: 500 }, (_, i) => `s${i}.com`)];
  const out = restore({ customSites: sites });
  assert.equal(out.customSites.length, 500);
});

test("500 repeats of one domain do not stop the next domain being blocked", () => {
  const out = restore({ customSites: [...Array(500).fill("a.com"), "b.com"] });
  assert.deepEqual(out.customSites.map((s) => s.domain), ["a.com", "b.com"]);
});

test("an unusable alternative does not push a valid one out of the 60 that are shown", () => {
  const out = restore({ customAlternatives: [{ title: "no steps" }, ...alternatives(60)] });
  assert.equal(out.customAlternatives.length, 60);
});
