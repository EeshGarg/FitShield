"use strict";
/**
 * Breaker 43: the import note matches what was left out. Theme colours only keeps the theme
 * sentence; a wrong-typed key says some settings were damaged; a file with nothing usable
 * claims no restore and writes nothing. Real settings.js / welcome.js with the real backup.js.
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
const quiet = { log() {}, warn() {}, error() {}, info() {} };
const settle = () => new Promise((r) => setTimeout(r, 50));

const THEME = "Your theme colors couldn\u2019t be carried over.";
const DAMAGED = "Some settings in this file were damaged, so your current ones were kept for those.";
const NOTHING = "Nothing in this file could be restored, so your current settings were not changed.";

const file = (settings) => JSON.stringify({ _type: "fitshield-settings-backup", schema: 2, settings });
const CASES = [
  ["theme colours only", { timerSeconds: 30, themeColors: { bg: "nope" } }, THEME],
  ["Android theme text", { timerSeconds: 30, theme: "ocean" }, THEME],
  ["a damaged key", { timerSeconds: 30, enabled: "yes" }, DAMAGED],
  ["damaged key and theme", { timerSeconds: 30, enabled: "yes", theme: "ocean" }, DAMAGED]
];
const ALL_BAD = { enabled: "yes", timerSeconds: "soon" };

async function settingsImport(settings) {
  const store = { enabled: true, timerSeconds: 45, uiLanguage: "en" };
  const doc = renderSettings(store, undefined);
  await waitFor(() => doc.getById("importSettingsInput"));
  await new Promise((r) => setTimeout(r, 300));
  const fire = (id, type) => Promise.all((doc.getById(id)._listeners[type] || []).map((fn) => fn({ preventDefault() {} })));
  const text = file(settings);
  doc.getById("importSettingsInput").files = [{ size: text.length, text: async () => text }];
  const picked = fire("importSettingsInput", "change");
  await settle();
  const confirmed = doc.getById("confirmOverlay").hidden === false;
  if (confirmed) await fire("confirmOk", "click");
  await picked;
  return {
    confirmed,
    note: doc.getById("backupNotice").textContent,
    stored: await doc.globals.chrome.storage.local.get(null)
  };
}

async function welcomeImport(settings) {
  const store = { enabled: true, timerSeconds: 45, siteBypasses: { "a.com": 1 } };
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
  for (const f of ["fitshield-core.js", "backup.js", "welcome.js"]) vm.runInContext(read(f), sandbox, { filename: f });
  const text = file(settings);
  const input = document.getElementById("importInput");
  input.files = [{ size: text.length, text: async () => text }];
  await input.fire("change");
  await settle();
  return { note: document.getElementById("importNotice").textContent, stored: store };
}

for (const [name, run] of [["settings", settingsImport], ["welcome", welcomeImport]]) {
  for (const [label, settings, expected] of CASES) {
    test(`${name}: ${label} gets the matching note`, async () => {
      const r = await run(settings);
      assert.ok(r.note.endsWith(expected), r.note);
      assert.equal(r.note.includes(THEME), expected === THEME, r.note);
      assert.equal(r.note.includes(DAMAGED), expected === DAMAGED, r.note);
      assert.equal(r.stored.timerSeconds, 30);
      assert.equal(r.stored.enabled, true);
    });
  }

  test(`${name}: a file with nothing usable claims no restore and writes nothing`, async () => {
    const r = await run(ALL_BAD);
    assert.equal(r.note, NOTHING);
    assert.equal(r.stored.timerSeconds, 45);
    assert.equal(r.stored.enabled, true);
    if (name === "settings") assert.equal(r.confirmed, false, "nothing to confirm");
    else assert.ok(r.stored.siteBypasses, "the active pass is not cleared");
  });
}

test("settings.html has a polite status region inside each section that saves", () => {
  const html = read("settings.html");
  for (const [section, id] of [["friction", "frictionNotice"], ["kitchen", "kitchenNotice"], ["weekly-recap", "recapNotice"]]) {
    const start = html.indexOf(`<section id="${section}"`);
    const block = html.slice(start, html.indexOf("</section>", start));
    assert.ok(start > 0 && block.includes(`<p class="pref-note" id="${id}" role="status"></p>`), id);
    assert.equal(html.split(`id="${id}"`).length, 2, `${id} is unique`);
  }
});
