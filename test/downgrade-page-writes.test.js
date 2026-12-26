"use strict";
/**
 * Downgrade safety on the page side. The welcome page imports a backup with the
 * same scripts it loads in the browser, in the same order; onto a profile from a
 * NEWER build that import must keep the fields this build does not know.
 *
 * Page-write audit (every chrome.storage.local.set in the page scripts): the
 * only keys that hold records are stats, customSites and passes
 * (FitShieldBlocklistRecords.NEWER_MERGE_KEYS). No page script writes them
 * directly; they change through worker messages (addCustomSite,
 * setCustomSiteEnabled, removeCustomSite, markAlternativeMade, revokeAllPasses),
 * which merge in the worker. This test pins that, so a future page write of
 * those keys fails here instead of stripping a newer profile.
 */
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");

const ext = path.join(__dirname, "..", "extension");
const html = fs.readFileSync(path.join(ext, "welcome.html"), "utf8");
const scripts = [...html.matchAll(/<script src="([^"]+)"/g)].map((m) => m[1]);

test("welcome.html loads blocklist-records.js before backup.js", () => {
  const records = scripts.indexOf("blocklist-records.js");
  assert.ok(records >= 0, "welcome.html must load blocklist-records.js");
  assert.ok(records < scripts.indexOf("backup.js"));
  assert.ok(records < scripts.indexOf("fitshield-core.js"));
});

test("every page that loads backup.js also loads blocklist-records.js first", () => {
  for (const f of fs.readdirSync(ext).filter((n) => n.endsWith(".html"))) {
    const list = [...fs.readFileSync(path.join(ext, f), "utf8").matchAll(/<script src="([^"]+)"/g)].map((m) => m[1]);
    if (!list.includes("backup.js")) continue;
    assert.ok(list.indexOf("blocklist-records.js") >= 0 && list.indexOf("blocklist-records.js") < list.indexOf("backup.js"), f);
  }
});

test("welcome-page import onto a newer profile keeps unknown fields", async () => {
  const store = {
    schemaVersion: 99,
    customSites: [{ domain: "a.example", enabled: true, note: "from the future" }],
    stats: { totals: { interruptions: 5, newCounter: 9 }, history: [{ day: "2026-01-01", interruptions: 1, extra: 7 }] },
    newFeatureKey: { a: 1 }
  };
  const chrome = {
    runtime: { getManifest: () => ({ version: "9.9" }) },
    storage: {
      local: {
        get: async (keys) => {
          if (keys == null) return { ...store };
          const out = {};
          (Array.isArray(keys) ? keys : [keys]).forEach((k) => { if (k in store) out[k] = store[k]; });
          return out;
        },
        set: async (obj) => { Object.assign(store, JSON.parse(JSON.stringify(obj))); },
        remove: async (keys) => { (Array.isArray(keys) ? keys : [keys]).forEach((k) => delete store[k]); }
      }
    }
  };
  const ctx = { chrome, console, URL, TextEncoder, TextDecoder, Date, JSON, Math, Promise };
  ctx.self = ctx;
  vm.createContext(ctx);
  // The scripts welcome.html loads before welcome.js, in page order.
  for (const src of scripts.filter((s) => ["languages.js", "blocklist-records.js", "fitshield-core.js", "backup.js"].includes(s))) {
    vm.runInContext(fs.readFileSync(path.join(ext, src), "utf8"), ctx, { filename: src });
  }
  assert.ok(ctx.FitShieldBlocklistRecords, "records module is present on the welcome page");
  const text = JSON.stringify({
    _type: "fitshield-settings-backup", schema: 2,
    settings: { enabled: true, customSites: [{ domain: "a.example", enabled: false }], stats: { totals: { interruptions: 1 }, history: [{ day: "2026-01-01", interruptions: 2 }] } }
  });
  await ctx.FitShieldBackup.importFromText(text);
  assert.equal(store.customSites[0].note, "from the future");
  assert.equal(store.customSites[0].enabled, false);
  assert.equal(store.stats.totals.newCounter, 9);
  assert.equal(store.stats.history[0].extra, 7);
  assert.deepEqual(store.newFeatureKey, { a: 1 });
});

test("no page script writes stats, customSites or passes straight to storage", () => {
  const files = ["settings.js", "popup.js", "warning.js", "welcome.js", "whats-new.js", "diagnostics.js"];
  const bad = /storage\.local\.set\(\s*\{[^}]*\b(stats|customSites|passes|pendingAlternatives)\b\s*[:,}]/;
  for (const f of files) {
    const src = fs.readFileSync(path.join(ext, f), "utf8");
    assert.ok(!bad.test(src), f + " writes a record key directly");
  }
  const web = path.join(__dirname, "..", "android", "app", "src", "main", "assets", "web");
  for (const f of ["app.js", "block.js", "theme.js"]) {
    const src = fs.readFileSync(path.join(web, f), "utf8");
    assert.ok(!/storage\.set\(\s*\{[^}]*\b(stats|customSites|passes|pendingAlternatives)\b\s*[:,}]/.test(src), f + " writes a record key directly");
  }
});
