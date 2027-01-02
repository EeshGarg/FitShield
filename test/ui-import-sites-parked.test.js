"use strict";
/**
 * Sites an import parks under legacy.customSites are saved but not blocked. Settings and the
 * welcome wizard say that, with the count, instead of calling the file damaged. Real
 * settings.js / welcome.js with the real backup.js, and the Android app.js with a stubbed
 * native result. The 500 limit is named only for a file over it. The expected text comes from
 * the English catalog once it has the key, and from the pages' fallback until then.
 * Custom alternatives past the 60 cap (legacy.customAlternatives) are reported the same way.
 */
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");
const { renderSettings, waitFor } = require("./helpers/settings-dom.js");
const { makeLazyDocument } = require("./helpers/lazy-dom.js");
const { loadPage, makeStorage } = require("./helpers/android-page.js");

const EXT = path.join(__dirname, "..", "extension");
const read = (f) => fs.readFileSync(path.join(EXT, f), "utf8");
const EN = JSON.parse(read(path.join("_locales", "en", "messages.json")));
const quiet = { log() {}, warn() {}, error() {}, info() {} };
const settle = () => new Promise((r) => setTimeout(r, 50));

const FALLBACK = "Custom sites from this file that were saved but aren't blocked: $1.";
const sitesText = (n) => (EN.importNotCarriedSites?.message || FALLBACK).replace("$1", String(n));
const LIMIT = EN.importNotCarriedSitesLimit?.message || "FitShield blocks at most 500 custom sites.";
const THEME = EN.importNotCarriedTheme.message;
const DAMAGED = EN.importNotCarriedDamaged.message;

const ALT_FALLBACK = "Custom alternatives from this file that were saved but aren't shown: $1. FitShield shows at most 60.";
const altText = (n) => (EN.importNotCarriedAlternatives?.message || ALT_FALLBACK).replace("$1", String(n));
const alternatives = (n) => Array.from({ length: n }, (_, i) => ({ title: `Meal ${i}`, steps: ["Cook it."] }));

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
  // The wizard reads the English catalog, as it does in the browser.
  sandbox.FitShieldI18n = {
    t: (key, subs) => (EN[key] ? EN[key].message.replace(/\$([1-9])/g, (m, n) => String([].concat(subs)[n - 1])) : key)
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
      assert.ok(note.endsWith([...others, sitesText(7), LIMIT].join(" ")), note);
      assert.equal(note.includes(DAMAGED), others.includes(DAMAGED), note);
      assert.equal(note.includes(THEME), others.includes(THEME), note);
    });
  }
}

// Parked without the file being over the limit: the count only.
const UNDER = [
  ["an unusable-only parked entry", { customSites: ["a.com", "intranet"] }],
  ["a full list plus an unusable entry", { customSites: [...sites(499), "intranet", "also unusable"] }]
];

for (const [name, run] of [["settings", settingsImport], ["welcome", welcomeImport]]) {
  for (const [label, settings] of UNDER) {
    test(`${name}: ${label} does not mention the limit`, async () => {
      const note = await run(settings);
      const parked = settings.customSites.filter((site) => !site.endsWith(".com")).length;
      assert.ok(note.endsWith(sitesText(parked)), note);
      assert.ok(!note.includes(LIMIT), note);
    });
  }
}

const ALT_CASES = [
  ["parked alternatives only", { customAlternatives: alternatives(67) }, [altText(7)]],
  ["parked alternatives and theme", { customAlternatives: alternatives(67), theme: "ocean" }, [THEME, altText(7)]],
  ["parked alternatives and a damaged key", { customAlternatives: alternatives(67), enabled: "yes" }, [DAMAGED, altText(7)]],
  ["parked sites and alternatives", { customSites: sites(507), customAlternatives: alternatives(63) }, [sitesText(7), LIMIT, altText(3)]]
];

for (const [name, run] of [["settings", settingsImport], ["welcome", welcomeImport]]) {
  for (const [label, settings, expected] of ALT_CASES) {
    test(`${name}: ${label} are named with their count`, async () => {
      const note = await run(settings);
      assert.ok(note.endsWith(expected.join(" ")), note);
      assert.equal(note.includes(DAMAGED), expected.includes(DAMAGED), note);
      assert.equal(note.includes(LIMIT), expected.includes(LIMIT), note);
    });
  }
}

async function androidImport(detail) {
  const memory = new Map();
  const off = async () => ({});
  const fitshield = {
    storage: makeStorage({ androidWelcomed: true }),
    blocking: { isEnabled: async () => true, flags: async (spec) => ({ ...spec }), enable: off, disable: off, rulesVersion: async () => "1.0.0" },
    stats: { get: async () => ({ blockedVisits: 0, blockedByApp: {} }) },
    theme: { getMode: async () => "dark", setMode: off },
    recipes: { loadEntries: async () => [] },
    importExport: { export() {}, import() {} },
    tabs: { create() {} },
    appBlocking: {
      available: true, accessibilityEnabled: async () => true, overlayEnabled: async () => true,
      packageCount: async () => 10, list: async () => [], openSettings() {}, openOverlaySettings() {},
      consentGiven: async () => true, recordConsent: off
    }
  };
  const page = loadPage({ html: "index.html", scripts: ["languages.js", "theme.js"], fitshield, android: {} });
  page.sb.sessionStorage = { getItem: (k) => (memory.has(k) ? memory.get(k) : null), setItem: (k, v) => memory.set(k, String(v)) };
  page.sb.performance.getEntriesByType = () => [{ type: "reload" }];
  const app = path.join(EXT, "..", "android", "app", "src", "main", "assets", "web", "app.js");
  vm.runInContext(fs.readFileSync(app, "utf8"), page.sb, { filename: "app.js" });
  await page.settle();
  page.sb.__fire({ action: "importSettings", ok: true, count: 3, ...detail, id: "1700000000000-1" });
  return page.$("nativeToast").textContent;
}

const PARKED = { notCarried: ["legacy.customSites"], parkedCustomSites: 7 };

test("android: an over-limit import names the parked count and the limit", async () => {
  assert.equal(await androidImport({ ...PARKED, parkedOverLimit: true }), `${sitesText(7)} ${LIMIT}`);
  assert.equal(
    await androidImport({ ...PARKED, notCarried: ["theme", "legacy.customSites"], parkedOverLimit: true }),
    `${THEME} ${sitesText(7)} ${LIMIT}`
  );
});

test("android: parked entries under the limit show the count only", async () => {
  assert.equal(await androidImport({ ...PARKED, parkedOverLimit: false }), sitesText(7));
});

// The bridge sends neither field unless something was parked: missing is 0 and false.
test("android: without the parked fields there is no parked sentence", async () => {
  assert.equal(await androidImport({ notCarried: ["legacy.customSites"] }), "");
  assert.equal(await androidImport({ notCarried: ["legacy.customSites"], parkedCustomSites: 2 }), sitesText(2));
});

test("android: parked alternatives name their count, alone and with sites", async () => {
  const parked = { notCarried: ["legacy.customAlternatives"], parkedCustomAlternatives: 4 };
  assert.equal(await androidImport(parked), altText(4));
  assert.equal(
    await androidImport({ ...PARKED, ...parked, notCarried: ["legacy.customSites", "legacy.customAlternatives"] }),
    `${sitesText(7)} ${altText(4)}`
  );
});

test("android: without the alternatives count there is no alternatives sentence", async () => {
  assert.equal(await androidImport({ notCarried: ["legacy.customAlternatives"] }), "");
});

// Names the Android import reports for what it cut or refused. One sentence, true for all of
// them: no claim that the file was damaged or that the current values were kept.
const PARTIAL = EN.importNotCarriedEntries?.message || "Some entries in this file weren't carried over.";
const LEFT_OUT = [
  "customSites", "customAlternatives", "legacy", "alternativeFavorites", "pantry", "equipment",
  "avoidAllergens", "enabledCountries", "quickAccessCountries", "enabledCategories",
  "quickAccessCategories", "cardOrder", "disabledDeliverySiteKeys", "disabledFastFoodSiteKeys",
  "appAllowBrands", "blockedByDomain", "blockedByCategory", "blockedByCountry"
];

for (const key of LEFT_OUT) {
  test(`android: ${key} not carried is said once`, async () => {
    assert.equal(await androidImport({ notCarried: [key] }), PARTIAL);
  });
}

test("android: several left-out names share one sentence, beside the specific ones", async () => {
  assert.equal(await androidImport({ notCarried: ["pantry", "theme", "cardOrder"] }), `${THEME} ${PARTIAL}`);
  assert.equal(
    await androidImport({ ...PARKED, notCarried: ["legacy", "legacy.customSites"] }),
    `${PARTIAL} ${sitesText(7)}`
  );
  assert.equal(await androidImport({ notCarried: [null, 5, ""] }), "");
});

// Entries dropped from a list the import still writes (FitShieldBackup.trimmed).
const CUT = { alternativeFavorites: ["mine", true] };
const TRIMMED_CASES = [
  ["a trimmed list", CUT, [PARTIAL]],
  ["two trimmed lists", { ...CUT, enabledCountries: ["us", true] }, [PARTIAL]],
  ["a trimmed list, theme and a damaged key", { ...CUT, theme: "ocean", enabled: "yes" }, [DAMAGED, PARTIAL]],
  ["a trimmed list and theme", { ...CUT, theme: "ocean" }, [THEME, PARTIAL]],
  [
    "a trimmed list, parked sites and alternatives",
    { ...CUT, customSites: sites(507), customAlternatives: alternatives(63) },
    [PARTIAL, sitesText(7), LIMIT, altText(3)]
  ]
];

for (const [name, run] of [["settings", settingsImport], ["welcome", welcomeImport]]) {
  for (const [label, settings, expected] of TRIMMED_CASES) {
    test(`${name}: ${label} says entries were left out, once`, async () => {
      const note = await run(settings);
      assert.ok(note.endsWith(expected.join(" ")), note);
      assert.equal(note.split(PARTIAL).length, 2, note);
      assert.equal(note.includes(DAMAGED), expected.includes(DAMAGED), note);
    });
  }

  test(`${name}: a clean list is not called trimmed`, async () => {
    const note = await run({ alternativeFavorites: ["mine"] });
    assert.ok(!note.includes(PARTIAL), note);
  });
}
