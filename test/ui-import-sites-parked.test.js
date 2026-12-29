"use strict";
/**
 * Sites an import parks under legacy.customSites are saved but not blocked. Settings and the
 * welcome wizard say that, with the count, instead of calling the file damaged. Real
 * settings.js / welcome.js with the real backup.js. The expected text comes from the English
 * catalog once it has the key, and from the pages' fallback until then.
 */
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");
const { renderSettings, waitFor } = require("./helpers/settings-dom.js");
const { makeLazyDocument } = require("./helpers/lazy-dom.js");

const EXT = path.join(__dirname, "..", "extension");
const read = (f) => fs.readFileSync(path.join(EXT, f), "utf8");
const EN = JSON.parse(read(path.join("_locales", "en", "messages.json")));
const quiet = { log() {}, warn() {}, error() {}, info() {} };
const settle = () => new Promise((r) => setTimeout(r, 50));

const FALLBACK = "Custom sites from this file that were saved but aren't blocked: $1. FitShield blocks at most 500 custom sites.";
const sitesText = (n) => (EN.importNotCarriedSites?.message || FALLBACK).replace("$1", String(n));
const THEME = EN.importNotCarriedTheme.message;
const DAMAGED = EN.importNotCarriedDamaged.message;

const sites = (n) => Array.from({ length: n }, (_, i) => `s${i}.com`);
const file = (settings) => JSON.stringify({ _type: "fitshield-settings-backup", schema: 2, settings });
const CASES = [
  ["parked sites only", { customSites: sites(507) }, []],
  ["parked sites and theme", { customSites: sites(507), theme: "ocean" }, [THEME]],
  ["parked sites and a damaged key", { customSites: sites(507), enabled: "yes" }, [DAMAGED]]
];

async function settingsImport(settings) {
  const doc = renderSettings({ enabled: true, timerSeconds: 45, uiLanguage: "en" }, undefined);
  await waitFor(() => doc.getById("importSettingsInput"));
  await new Promise((r) => setTimeout(r, 300));
  const fire = (id, type) => Promise.all((doc.getById(id)._listeners[type] || []).map((fn) => fn({ preventDefault() {} })));
  const text = file(settings);
  doc.getById("importSettingsInput").files = [{ size: text.length, text: async () => text }];
  const picked = fire("importSettingsInput", "change");
  await waitFor(() => doc.getById("confirmOverlay").hidden === false);
  await fire("confirmOk", "click");
  await picked;
  return doc.getById("backupNotice").textContent;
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
  sandbox.self = sandbox;
  sandbox.globalThis = sandbox;
  vm.createContext(sandbox);
  for (const f of ["blocklist-records.js", "fitshield-core.js", "backup.js", "welcome.js"]) vm.runInContext(read(f), sandbox, { filename: f });
  const text = file(settings);
  const input = document.getElementById("importInput");
  input.files = [{ size: text.length, text: async () => text }];
  await input.fire("change");
  await settle();
  return document.getElementById("importNotice").textContent;
}

for (const [name, run] of [["settings", settingsImport], ["welcome", welcomeImport]]) {
  for (const [label, settings, others] of CASES) {
    test(`${name}: ${label} are named with their count`, async () => {
      const note = await run(settings);
      assert.ok(note.endsWith([...others, sitesText(7)].join(" ")), note);
      assert.equal(note.includes(DAMAGED), others.includes(DAMAGED), note);
      assert.equal(note.includes(THEME), others.includes(THEME), note);
    });
  }
}
