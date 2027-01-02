"use strict";
/**
 * The core's read caps (quick access 100, enabled countries/categories 500, disabled site
 * keys 5000) cut a longer list on import. Every cut must be named by FitShieldBackup.trimmed
 * (or kept under legacy), and Settings and the welcome wizard must say so. Real backup.js,
 * fitshield-core.js, settings.js and welcome.js.
 */
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");
const { renderSettings, waitFor } = require("./helpers/settings-dom.js");
const { makeLazyDocument } = require("./helpers/lazy-dom.js");
const backup = require("../extension/backup.js");

const EXT = path.join(__dirname, "..", "extension");
const read = (f) => fs.readFileSync(path.join(EXT, f), "utf8");
const EN = JSON.parse(read(path.join("_locales", "en", "messages.json")));
const PARTIAL = EN.importNotCarriedEntries?.message || "Some entries in this file weren't carried over.";
const quiet = { log() {}, warn() {}, error() {}, info() {} };

// Every country code the shipped blocklists use.
const CATALOG = (() => {
  const codes = new Set();
  const walk = (node) => {
    if (Array.isArray(node)) return node.forEach(walk);
    if (!node || typeof node !== "object") return;
    for (const key of ["country", "countries"]) {
      [].concat(node[key] || []).forEach((c) => typeof c === "string" && codes.add(c));
    }
    Object.values(node).forEach(walk);
  };
  for (const f of ["delivery.json", "fast-food.json"]) walk(JSON.parse(read(path.join("blocklists", f))));
  return [...codes].sort();
})();

const fill = (n, prefix, start = []) =>
  start.concat(Array.from({ length: n - start.length }, (_, i) => `${prefix}${i}`)).slice(0, n);

// key -> [cap, entries in the file, list maker]
const CASES = {
  quickAccessCountries: [100, 120, (n) => fill(n, "X-unknown-", CATALOG)],
  quickAccessCategories: [100, 120, (n) => fill(n, "category-")],
  enabledCountries: [500, 520, (n) => fill(n, "X-unknown-", CATALOG)],
  enabledCategories: [500, 520, (n) => fill(n, "category-")],
  disabledDeliverySiteKeys: [5000, 5100, (n) => fill(n, "delivery-")],
  disabledFastFoodSiteKeys: [5000, 5100, (n) => fill(n, "fastfood-")]
};

const file = (settings) => JSON.stringify({ _type: "fitshield-settings-backup", schema: 2, settings });

function installStore() {
  const store = { enabled: true, timerSeconds: 45 };
  global.chrome = {
    storage: {
      local: {
        get: async (keys) => {
          if (keys === null || keys === undefined) return structuredClone(store);
          const out = {};
          [].concat(keys).forEach((k) => { if (k in store) out[k] = structuredClone(store[k]); });
          return out;
        },
        set: async (obj) => { Object.assign(store, structuredClone(obj)); },
        remove: async (keys) => { [].concat(keys).forEach((k) => delete store[k]); }
      }
    }
  };
  return store;
}

/** Every entry of the file's list is stored, parked under legacy, or the key is in trimmed. */
function assertNoSilentCut(key, list, stored, trimmed) {
  const kept = new Set(stored[key]);
  const parked = new Set([].concat((stored.legacy && stored.legacy[key]) || []));
  const gone = list.filter((entry) => !kept.has(entry) && !parked.has(entry));
  assert.ok(gone.length === 0 || trimmed.includes(key), `${key}: ${gone.length} entries gone, trimmed=${trimmed}`);
}

test("the catalog can exceed the quick-access cap with real codes", () => {
  assert.ok(CATALOG.length > 100, String(CATALOG.length));
});

for (const [key, [cap, count, make]] of Object.entries(CASES)) {
  test(`${key}: ${count} entries are cut to ${cap} and the cut is reported`, async () => {
    const list = make(count);
    assert.equal(new Set(list).size, count);
    const settings = backup.normalizeImported(backup.parseBackup(file({ [key]: list })));
    assert.deepEqual(settings[key], list.slice(0, cap), "first entries kept, unknown ones verbatim");
    assert.ok(backup.trimmed(settings).includes(key), String(backup.trimmed(settings)));

    const store = installStore();
    try {
      const result = await backup.importFromTextDetailed(file({ [key]: list }));
      assert.deepEqual(result.trimmed, [key]);
      assert.deepEqual(result.notCarried, []);
      assertNoSilentCut(key, list, store, result.trimmed);
    } finally {
      delete global.chrome;
    }
  });

  test(`${key}: exactly ${cap} entries are not called trimmed`, () => {
    const list = make(cap);
    const settings = backup.normalizeImported(backup.parseBackup(file({ [key]: list })));
    assert.equal(settings[key].length, cap);
    assert.deepEqual(backup.trimmed(settings), []);
  });
}

test("all six cuts in one file are each reported", async () => {
  const lists = Object.fromEntries(Object.entries(CASES).map(([key, [, count, make]]) => [key, make(count)]));
  const store = installStore();
  try {
    const result = await backup.importFromTextDetailed(file(lists));
    assert.deepEqual([...result.trimmed].sort(), Object.keys(CASES).sort());
    for (const [key, list] of Object.entries(lists)) assertNoSilentCut(key, list, store, result.trimmed);
  } finally {
    delete global.chrome;
  }
});

async function settingsImport(settings) {
  const store = { enabled: true, timerSeconds: 45, uiLanguage: "en" };
  const doc = renderSettings(store, undefined);
  await waitFor(() => doc.getById("importSettingsInput"));
  await new Promise((r) => setTimeout(r, 300));
  const fire = (id, type) => Promise.all((doc.getById(id)._listeners[type] || []).map((fn) => fn({ preventDefault() {} })));
  const text = file(settings);
  doc.getById("importSettingsInput").files = [{ size: text.length, text: async () => text }];
  const picked = fire("importSettingsInput", "change");
  await waitFor(() => doc.getById("confirmOverlay").hidden === false);
  await fire("confirmOk", "click");
  await picked;
  return { note: doc.getById("backupNotice").textContent, store };
}

async function welcomeImport(settings) {
  const store = { enabled: true, timerSeconds: 45 };
  const document = makeLazyDocument(read("welcome.html"), { strict: true });
  const sandbox = {
    document,
    window: { matchMedia: () => ({ matches: false }), addEventListener() {} },
    console: quiet,
    chrome: {
      runtime: { getURL: (p) => p, sendMessage: async () => ({ ok: true }) },
      storage: {
        local: {
          get: async (keys) => {
            if (keys === null || keys === undefined) return { ...store };
            const out = {};
            [].concat(keys).forEach((k) => { if (k in store) out[k] = store[k]; });
            return out;
          },
          set: async (obj) => { Object.assign(store, obj); },
          remove: async (keys) => { [].concat(keys).forEach((k) => delete store[k]); }
        },
        onChanged: { addListener() {} }
      }
    },
    URL, URLSearchParams, Intl, setTimeout, clearTimeout, setInterval: () => 0, clearInterval() {}
  };
  sandbox.FitShieldI18n = {
    t: (key, subs) => (EN[key] ? EN[key].message.replace(/\$([1-9])/g, (m, n) => String([].concat(subs)[n - 1])) : key)
  };
  sandbox.self = sandbox;
  sandbox.globalThis = sandbox;
  vm.createContext(sandbox);
  for (const f of ["blocklist-records.js", "fitshield-core.js", "backup.js", "welcome.js"]) {
    vm.runInContext(read(f), sandbox, { filename: f });
  }
  const text = file(settings);
  const input = document.getElementById("importInput");
  input.files = [{ size: text.length, text: async () => text }];
  await input.fire("change");
  await new Promise((r) => setTimeout(r, 50));
  return { note: document.getElementById("importNotice").textContent, store };
}

for (const [page, run] of [["settings", settingsImport], ["welcome", welcomeImport]]) {
  for (const [key, [cap, count, make]] of Object.entries(CASES)) {
    test(`${page}: a cut ${key} list shows the not-carried sentence once`, async () => {
      const { note, store } = await run({ [key]: make(count) });
      assert.equal(store[key].length, cap, note);
      assert.equal(note.split(PARTIAL).length, 2, note);
    });
  }
}
