"use strict";
/**
 * Breaker lane: backup flows end to end.
 *
 * test/backup.test.js and test/property-backup.test.js cover the pure parser and
 * normalizer. This file covers what they cannot: the browser-side collect and
 * apply path against a storage mock, a fresh install, importing twice, importing
 * under a live worker with a pass running, and the settings page rendering each
 * rejection in the user's language.
 *
 * renderSettings() is borrowed from settings-blocklist.test.js by slicing its
 * source (same technique as breaker-custom-sites.test.js).
 */

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");

const core = require("../extension/fitshield-core.js");
const backup = require("../extension/backup.js");
const build = require("../build.js");
const { loadBackground } = require("./helpers/background-harness.js");
const { hasDomain } = require("./helpers/dnr.js");

const ROOT = path.join(__dirname, "..");
const EXT = path.join(ROOT, "extension");

function loadSettingsHarness() {
  const src = fs.readFileSync(path.join(__dirname, "settings-blocklist.test.js"), "utf8");
  const a = src.indexOf("function srcPath(rel)");
  const b = src.indexOf("async function waitFor(");
  const c = src.indexOf("const VOID_TAGS");
  assert.ok(a > 0 && b > a && c > b, "settings-blocklist.test.js layout changed; update the slice markers");
  const body = src.slice(a, b) + src.slice(c) + "\nreturn { renderSettings };";
  return new Function("require", "fs", "path", "vm", "build", "ROOT", "__dirname", "test", "assert", body)(require, fs, path, vm, build, ROOT, __dirname, () => {}, assert);
}
const { renderSettings } = loadSettingsHarness();

async function waitFor(predicate, timeoutMs = 20000) {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    if (predicate()) return true;
    await new Promise((r) => setTimeout(r, 10));
  }
  return false;
}

/** Install a chrome.storage.local over `store` for backup.js (it reads the global). */
function withStorage(store, fn) {
  const prev = global.chrome;
  global.chrome = {
    runtime: { getManifest: () => ({ version: "1.0" }) },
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
  return Promise.resolve(fn()).finally(() => { global.chrome = prev; });
}

function populated() {
  return {
    ...core.migrateState({ timerSeconds: 45 }).state,
    enabled: true,
    uiLanguage: "de",
    customSites: [{ domain: "mine.fixture.test", enabled: true }, { domain: "off.fixture.test", enabled: false }],
    disabledDeliverySiteKeys: ["delivery-doordash-com"],
    passDurationMinutes: 7,
    schedule: { mode: "windows", windows: [{ days: [1, 2], start: "20:00", end: "02:00" }], until: null },
    mealCost: 12
  };
}

const durable = (store) => {
  const out = {};
  backup.DURABLE_KEYS.forEach((k) => { if (k in store) out[k] = store[k]; });
  return out;
};

test("export then import on a fresh install (empty storage) reproduces every durable setting", async () => {
  const source = populated();
  let text;
  await withStorage(source, async () => { text = JSON.stringify(await backup.collectBackup()); });
  const fresh = {};
  const n = await withStorage(fresh, () => backup.importFromText(text));
  assert.ok(n > 0);
  assert.deepEqual(core.readSettings(fresh), core.readSettings(source), "the engine reads the same profile on both installs");
  assert.deepEqual(fresh.customSites, source.customSites);
  assert.equal(fresh.uiLanguage, "de");
});

test("importing the same file twice is idempotent", async () => {
  const source = populated();
  let text;
  await withStorage(source, async () => { text = JSON.stringify(await backup.collectBackup()); });
  const target = {};
  await withStorage(target, () => backup.importFromText(text));
  const once = JSON.stringify(target);
  await withStorage(target, () => backup.importFromText(text));
  assert.equal(JSON.stringify(target), once);
});

test("a re-export after import is a fixed point of the same settings", async () => {
  const source = populated();
  let text;
  await withStorage(source, async () => { text = JSON.stringify(await backup.collectBackup()); });
  const target = {};
  await withStorage(target, () => backup.importFromText(text));
  let again;
  await withStorage(target, async () => { again = await backup.collectBackup(); });
  assert.deepEqual(again.settings, JSON.parse(text).settings);
});

test("older backups (bare settings object, schema 1 wrapper, legacy flat schedule, string[] custom sites) restore usable settings", async () => {
  const legacy = [
    { timerSeconds: 30, scheduleEnabled: true, scheduleStart: "21:00", scheduleEnd: "06:00", customSites: ["Old.Example.com", "https://www.second.example/x"] },
    { _type: "fitshield-settings-backup", schema: 1, version: "0.54", settings: { enabled: false, passDurationMinutes: 3, blockedVisits: 12 } },
    { _type: "fitshield-settings-backup", settings: { enabled: true } }
  ];
  for (const file of legacy) {
    const store = {};
    await withStorage(store, () => backup.importFromText(JSON.stringify(file)));
    const s = core.readSettings(store);
    assert.ok(store.schemaVersion >= 2, "import stamps the current schema");
    assert.ok(["always", "windows"].includes(s.schedule.mode));
  }
  const s0 = {};
  await withStorage(s0, () => backup.importFromText(JSON.stringify(legacy[0])));
  assert.deepEqual(core.readSettings(s0).customSites.map((c) => c.domain), ["old.example.com", "second.example"]);
  assert.equal(core.evaluateSchedule(core.readSettings(s0).schedule, new Date(2026, 2, 4, 23, 0)).active, true);
  assert.equal(core.evaluateSchedule(core.readSettings(s0).schedule, new Date(2026, 2, 4, 12, 0)).active, false);
});

test("a failed import writes nothing: every rejection leaves storage byte-identical", async () => {
  const bad = [
    "", "{", "[]", "null", "42", '"str"', JSON.stringify({ _type: "other" }),
    JSON.stringify({ _type: "fitshield-settings-backup", schema: 99, settings: { enabled: false } }),
    JSON.stringify({ unrelated: 1 }), " ".repeat(10), "x".repeat(backup.MAX_BYTES + 1)
  ];
  for (const text of bad) {
    const store = populated();
    const before = JSON.stringify(store);
    await withStorage(store, async () => { await assert.rejects(() => backup.importFromText(text)); });
    assert.equal(JSON.stringify(store), before, `storage changed for ${JSON.stringify(text.slice(0, 20))}`);
  }
});

test("a truncated export (cut anywhere) is rejected with a localizable reason, never half-applied", async () => {
  const source = populated();
  let text;
  await withStorage(source, async () => { text = JSON.stringify(await backup.collectBackup(), null, 2); });
  for (let cut = 1; cut < text.length; cut += Math.ceil(text.length / 60)) {
    const store = { enabled: true, timerSeconds: 99 };
    const before = JSON.stringify(store);
    let err = null;
    await withStorage(store, async () => { try { await backup.importFromText(text.slice(0, cut)); } catch (e) { err = e; } });
    if (err) {
      assert.ok(err.i18nKey, `cut ${cut}: rejection has no i18nKey`);
      assert.equal(JSON.stringify(store), before, `cut ${cut}: partial write`);
    } else {
      // A cut that happens to leave valid JSON (only possible at the very end) must be a complete backup.
      assert.ok(JSON.parse(text.slice(0, cut)));
    }
  }
});

test("import under a live worker: a running pass is cleared, imported custom sites block, removed ones stop", async () => {
  const bg = loadBackground({ customSites: [{ domain: "before.fixture.test", enabled: true }] });
  await bg.context.queueRefreshBlockingState();
  const g = await bg.message({ type: "grantPass", site: "delivery-doordash-com", presetId: "site10" });
  assert.equal(g.granted, true);
  assert.ok(!hasDomain(bg.rules(), "doordash.com"));

  const file = JSON.stringify({ _type: "fitshield-settings-backup", schema: 2, settings: { customSites: [{ domain: "after.fixture.test", enabled: true }] } });
  await withStorage(bg.store, () => backup.importFromText(file));
  await bg.changeStorage({});
  await bg.context.queueRefreshBlockingState();

  assert.ok(hasDomain(bg.rules(), "after.fixture.test"), "imported site blocks");
  assert.ok(!hasDomain(bg.rules(), "before.fixture.test"), "site removed by the import still blocks");
  assert.ok(hasDomain(bg.rules(), "doordash.com"), "the pass was cleared, so the site is blocked again");
});

test("a backup that turns blocking off cannot be used to smuggle an enabled=non-boolean past the engine", async () => {
  for (const bad of ["false", 0, null, {}]) {
    const store = {};
    let threw = false;
    try { await withStorage(store, () => backup.importFromText(JSON.stringify({ _type: "fitshield-settings-backup", schema: 2, settings: { enabled: bad } }))); } catch (e) { threw = true; }
    if (!threw) assert.equal(typeof store.enabled === "undefined" || typeof store.enabled === "boolean", true, JSON.stringify(bad));
  }
});

// ---------------------------------------------------------------------------
// Messages: every reason is a real, placeholder-consistent key
// ---------------------------------------------------------------------------

const en = JSON.parse(fs.readFileSync(path.join(EXT, "_locales", "en", "messages.json"), "utf8"));

test("every i18nKey backup.js can throw exists in en, and its substitutions match the placeholders", () => {
  const src = fs.readFileSync(path.join(EXT, "backup.js"), "utf8");
  const keys = [...src.matchAll(/backupError\(\s*"([A-Za-z0-9_]+)"/g)].map((m) => m[1]);
  assert.ok(keys.length >= 6);
  keys.forEach((k) => assert.ok(en[k] && en[k].message, `missing en message for ${k}`));
  ["importErrorNotice", "exportErrorNotice", "exportSuccessNotice", "importSuccessNotice", "importCancelledNotice", "confirmImportBackup"]
    .forEach((k) => assert.ok(en[k] && en[k].message, k));
});

test("the settings page shows each failure reason in readable text, never a raw key (en, and de which has no translation and must fall back to English)", async () => {
  const cases = [
    ["", "backupErrorEmptyFile"],
    ["{nope", "backupErrorInvalidJson"],
    [JSON.stringify({ hello: 1 }), "backupErrorNoSettings"],
    [JSON.stringify({ _type: "x", settings: {} }), "backupErrorNotBackup"],
    [JSON.stringify({ _type: "fitshield-settings-backup", schema: 99, settings: { enabled: true } }), "backupErrorNewerFormat"]
  ];
  for (const lang of ["en", "de"]) {
    const loc = JSON.parse(fs.readFileSync(path.join(EXT, "_locales", lang, "messages.json"), "utf8"));
    for (const [text, key] of cases) {
      const store = { uiLanguage: lang, enabled: true };
      const doc = renderSettings(store, undefined);
      await waitFor(() => doc.getById("importSettingsInput"));
      await new Promise((r) => setTimeout(r, 400));
      const input = doc.getById("importSettingsInput");
      input.files = [{ text: async () => text }];
      await Promise.all((input._listeners.change || []).map((fn) => fn({})));
      const shown = doc.getById("backupNotice") ? doc.getById("backupNotice").textContent : "";
      assert.ok(shown.length > 0, `${lang}/${key}: nothing shown`);
      assert.equal(shown.replace(/\$\d/g, "").length > 5, true);
      const expectedMsg = (loc[key] || en[key]).message;
      const head = expectedMsg.split("$")[0].trim();
      assert.ok(shown.startsWith(head) || shown.includes(head), `${lang}/${key}: shown ${JSON.stringify(shown)} expected to start with ${JSON.stringify(head)}`);
      assert.equal(store.enabled, true, "failed import must not touch storage");
    }
  }
});
