"use strict";
/**
 * Breaker round 15: the welcome import flow, back/forward cache, language
 * persistence failure, and the worker's onInstalled / getDiagnostics paths.
 *
 * Held invariants are plain tests. A reproduced defect is { todo: "breaker-15: ..." }
 * so it is reported, runs, and flips to a plain test when the owning lane fixes it.
 * Deterministic: no PRNG needed, nothing here is timing-lucky except the bounded
 * hang race (3.5 s, under the diagnostics page's 4 s deadline).
 */

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");

const { makeLazyDocument, settle } = require("./helpers/lazy-dom.js");
const { loadBackground } = require("./helpers/background-harness.js");

const EXT = path.join(__dirname, "..", "extension");
const read = (f) => fs.readFileSync(path.join(EXT, f), "utf8");
const quiet = { log() {}, warn() {}, error() {}, info() {} };

// ---------------------------------------------------------------------------
// Welcome page harness with the real backup.js behind a recording store
// ---------------------------------------------------------------------------

function renderWelcome(opts) {
  const o = opts || {};
  const document = makeLazyDocument(read("welcome.html"));
  const store = { ...(o.store || {}) };
  const log = { sets: 0, removes: 0, gets: 0 };
  const winListeners = {};
  const sandbox = {
    document,
    window: {
      matchMedia: () => ({ matches: false }),
      addEventListener: (type, fn) => { (winListeners[type] = winListeners[type] || []).push(fn); }
    },
    console: quiet,
    chrome: {
      runtime: { getURL: (p) => p, sendMessage: async () => ({ ok: true }) },
      storage: {
        local: {
          get: async (keys) => {
            log.gets += 1;
            if (o.failGetAfterSet && log.sets > 0) throw new Error("get failed");
            if (keys === null || keys === undefined) return { ...store };
            const out = {};
            (Array.isArray(keys) ? keys : [keys]).forEach((k) => { if (k in store) out[k] = store[k]; });
            return out;
          },
          set: async (obj) => {
            if (o.failSet) throw new Error("QUOTA_BYTES exceeded");
            log.sets += 1;
            Object.assign(store, obj);
          },
          remove: async (keys) => {
            log.removes += 1;
            (Array.isArray(keys) ? keys : [keys]).forEach((k) => delete store[k]);
          }
        },
        onChanged: { addListener() {} }
      }
    },
    URL, URLSearchParams, Intl, Date, Math, JSON, Number, String, Array, Object, Set, Map, Promise, Error, RegExp,
    isNaN, parseInt, parseFloat, setTimeout, clearTimeout, setInterval: () => 0, clearInterval() {}
  };
  sandbox.self = sandbox;
  sandbox.globalThis = sandbox;
  vm.createContext(sandbox);
  vm.runInContext(read("fitshield-core.js"), sandbox, { filename: "fitshield-core.js" });
  vm.runInContext(read("backup.js"), sandbox, { filename: "backup.js" });
  vm.runInContext(read("welcome.js"), sandbox, { filename: "welcome.js" });
  return { $: (id) => document.getElementById(id), store, log, winListeners, document };
}

const makeFile = (text, extra) => ({
  size: typeof text === "string" ? text.length : 0,
  text: async () => text,
  ...(extra || {})
});

async function pick(w, file) {
  const input = w.$("importInput");
  input.files = file ? [file] : [];
  await input.fire("change");
  await settle();
}

const SEED = { timerSeconds: 45, passes: [{ id: "keep-me", expires: Date.now() + 3600000 }], customSites: ["example.com"] };

function untouched(w) {
  assert.equal(w.log.sets, 0, "an import that failed must not write");
  assert.equal(w.log.removes, 0, "an import that failed must not remove anything");
  assert.deepEqual(w.store, SEED);
}

// ---------------------------------------------------------------------------
// 1. Import flow: rejects leave storage untouched and say why
// ---------------------------------------------------------------------------

const REJECTS = [
  ["empty file", "", /empty/i],
  ["whitespace only", "   \n  ", /valid JSON|empty/i],
  ["non-JSON", "not json {", /JSON/i],
  ["JSON array", "[1,2,3]", /not a FitShield backup/i],
  ["JSON scalar", "42", /not a FitShield backup/i],
  ["wrong schema (no known keys)", JSON.stringify({ hello: "world" }), /no FitShield settings/i],
  ["wrong _type wrapper", JSON.stringify({ _type: "other-app", schema: 1, settings: { enabled: true } }), /not a FitShield backup/i],
  ["newer wrapper format", JSON.stringify({ _type: "fitshield-settings-backup", schema: 99, settings: { enabled: true } }), /newer version/i],
  ["newer profile schemaVersion", JSON.stringify({ schemaVersion: 99, enabled: true }), /newer version/i],
  ["oversized text", JSON.stringify({ enabled: true, pad: "x".repeat(2 * 1024 * 1024 + 10) }), /too large/i]
];

for (const [name, body, message] of REJECTS) {
  test(`welcome import: ${name} is refused with a specific reason and nothing is written`, async () => {
    const w = renderWelcome({ store: SEED });
    await settle();
    await pick(w, makeFile(body));
    const notice = w.$("importNotice").textContent;
    assert.match(notice, message, `notice was: ${notice}`);
    assert.doesNotMatch(notice, /^importSuccessNotice/);
    untouched(w);
    assert.equal(w.$("importInput").value, "", "picker is reset so the same file can be re-picked");
  });
}

test("welcome import: cancelling the picker changes nothing and does not throw", async () => {
  const w = renderWelcome({ store: SEED });
  await settle();
  w.$("importNotice").textContent = "";
  await pick(w, null);
  assert.equal(w.$("importNotice").textContent, "");
  untouched(w);
});

test("welcome import: a FileReader/file.text() failure is reported and writes nothing", async () => {
  const w = renderWelcome({ store: SEED });
  await settle();
  const file = { size: 10, text: async () => { throw new DOMException_("The requested file could not be read", "NotReadableError"); } };
  await pick(w, file);
  assert.notEqual(w.$("importNotice").textContent, "");
  untouched(w);
});

function DOMException_(message, name) {
  const e = new Error(message);
  e.name = name;
  return e;
}

test("welcome import: a valid backup applies, counts, and strips install-local keys", async () => {
  const w = renderWelcome({ store: SEED });
  await settle();
  await pick(w, makeFile(JSON.stringify({ enabled: true, timerSeconds: 20, passes: [{ id: "smuggled" }] })));
  assert.equal(w.store.timerSeconds, 20);
  assert.equal(w.store.passes, undefined, "passes never travel in a backup and local ones are cleared");
  assert.match(w.$("importNotice").textContent, /importSuccessNotice|Restored/);
});

test("welcome import: an Android-style backup (themeColors, bare map) restores and does not lie about the theme", async () => {
  const w = renderWelcome({ store: {} });
  await settle();
  const android = {
    enabled: true,
    timerSeconds: 30,
    themeColors: { bg: "#102030", panel: "#203040", text: "#ffffff", accent: "#00ff88", radius: 12 }
  };
  await pick(w, makeFile(JSON.stringify(android)));
  assert.equal(w.store.timerSeconds, 30);
  assert.equal(w.store.themeColors, undefined, "Android key must not be written verbatim");
  assert.ok(w.store.theme && typeof w.store.theme === "object", "themeColors is mapped onto the extension theme");
});

test("welcome import: two imports started back to back both finish and storage holds one whole file", async () => {
  const w = renderWelcome({ store: {} });
  await settle();
  const input = w.$("importInput");
  const slow = { size: 20, text: () => new Promise((r) => setTimeout(() => r(JSON.stringify({ timerSeconds: 60 })), 30)) };
  const fast = makeFile(JSON.stringify({ timerSeconds: 15 }));
  input.files = [slow];
  const first = input.fire("change");
  input.files = [fast];
  const second = input.fire("change");
  await Promise.all([first, second]);
  await settle();
  assert.ok([15, 60].includes(w.store.timerSeconds), "one whole file, never a blend");
  assert.match(w.$("importNotice").textContent, /importSuccessNotice|Restored/);
});

// --- defects ---

test("welcome import: a multi-gigabyte file is refused on size before file.text() loads it into memory",
  { todo: "breaker-15: welcome.js:343 reads file.text() with no file.size guard; backup.js only checks length after the whole file is already a string" },
  async () => {
    const w = renderWelcome({ store: SEED });
    await settle();
    let read = false;
    const huge = { size: 3 * 1024 * 1024 * 1024, text: async () => { read = true; return ""; } };
    await pick(w, huge);
    assert.equal(read, false, "file.text() was called on a 3 GB file");
    assert.match(w.$("importNotice").textContent, /too large/i);
  });

test("welcome import: a storage write that rejects mid-import leaves the user's passes and settings intact",
  { todo: "breaker-15: backup.js:609 removes EXCLUDED_KEYS (passes, siteBypasses, ...) BEFORE the set at :663; if set rejects (quota) the active passes are already gone and the import reports failure" },
  async () => {
    const w = renderWelcome({ store: SEED, failSet: true });
    await settle();
    await pick(w, makeFile(JSON.stringify({ enabled: true, timerSeconds: 20 })));
    assert.notEqual(w.$("importNotice").textContent, "");
    assert.deepEqual(w.store, SEED, "failed import must be all-or-nothing; passes were deleted");
  });

test("welcome import: a refresh failure after a successful write does not report the import as failed",
  { todo: "breaker-15: welcome.js:343-368 one try/catch covers both the import and the UI refresh (loadThemeMode/loadAnswers); a get() rejection AFTER the data was written prints the failure notice although settings were applied" },
  async () => {
    const w = renderWelcome({ store: {}, failGetAfterSet: true });
    await settle();
    await pick(w, makeFile(JSON.stringify({ enabled: true, timerSeconds: 20 })));
    assert.equal(w.store.timerSeconds, 20, "the import was applied");
    assert.match(w.$("importNotice").textContent, /importSuccessNotice|Restored/,
      "settings were restored, so the notice must say so, not show an error");
  });

// ---------------------------------------------------------------------------
// 2. Back/forward cache
// ---------------------------------------------------------------------------

test("welcome: a bfcache restore (pageshow persisted) re-reads stored answers",
  { todo: "breaker-15: welcome.js registers no pageshow handler; a restored wizard keeps the DOM it was frozen with, including answers changed elsewhere and a frozen import notice" },
  async () => {
    const w = renderWelcome({ store: {} });
    await settle();
    const before = w.log.gets;
    const handlers = [...(w.winListeners.pageshow || []), ...(w.document.listeners.pageshow || [])];
    assert.ok(handlers.length > 0, "no pageshow handler on window or document");
    handlers.forEach((fn) => fn({ persisted: true }));
    await settle();
    assert.ok(w.log.gets > before, "restored page did not re-read storage");
  });

test("settings: a bfcache restore (pageshow persisted) re-renders from storage",
  { todo: "breaker-15: settings.js registers no pageshow handler (only warning.js does); a restored settings page shows controls frozen before changes made in another tab or the popup" },
  () => {
    assert.match(read("settings.js"), /["']pageshow["']/);
  });

test("block page: pageshow registers exactly one handler and ignores non-persisted shows", () => {
  const src = read("warning.js");
  assert.equal((src.match(/addEventListener\("pageshow"/g) || []).length, 1);
  assert.match(src, /if \(!event \|\| !event\.persisted\)/);
});

// ---------------------------------------------------------------------------
// 3. Language persistence
// ---------------------------------------------------------------------------

function loadI18n({ failSet }) {
  const store = { uiLanguage: "en" };
  const doc = { documentElement: { lang: "en", dir: "ltr" }, querySelectorAll: () => [] };
  const fitshield = {
    runtime: { getURL: (p) => p },
    storage: {
      get: async (keys) => { const r = {}; keys.forEach((k) => { if (k in store) r[k] = store[k]; }); return r; },
      set: async (obj) => { if (failSet) throw new Error("QUOTA_BYTES exceeded"); Object.assign(store, obj); },
      onChanged() {}
    },
    i18n: { getUILanguage: () => "en" }
  };
  const cat = (m) => Object.fromEntries(Object.entries(m).map(([k, v]) => [k, { message: v }]));
  const catalogs = { en: cat({ hi: "Hello" }), de: cat({ hi: "Hallo" }) };
  const sandbox = {
    fitshield, document: doc, console: quiet, setTimeout, Intl, Object, JSON,
    fetch: async (url) => {
      const c = catalogs[url.split("/")[1]];
      return c ? { ok: true, status: 200, json: async () => c } : { ok: false, status: 404, json: async () => ({}) };
    }
  };
  sandbox.self = sandbox;
  vm.runInNewContext(read("i18n.js"), sandbox);
  return { i18n: sandbox.FitShieldI18n, store, doc };
}

test("language: a successful persisted change is stored and applied", async () => {
  const { i18n, store } = loadI18n({ failSet: false });
  await i18n.ready;
  await i18n.setLanguage("de", { persist: true });
  assert.equal(store.uiLanguage, "de");
  assert.equal(i18n.t("hi"), "Hallo");
});

test("language: when the persist write rejects, the failure is surfaced and the UI does not claim it saved",
  { todo: "breaker-15: i18n.js:568-573 swallows the rejected storage.set (console.error only), then localizes, notifies and resolves normally; settings.js:1612 and welcome.js:107 cannot tell, so the user sees the new language and it silently reverts on next open" },
  async () => {
    const { i18n, store } = loadI18n({ failSet: true });
    await i18n.ready;
    let outcome = "resolved";
    try { await i18n.setLanguage("de", { persist: true }); } catch (e) { outcome = "rejected"; }
    const reverted = i18n.getLanguage() === "en";
    assert.notEqual(store.uiLanguage, "de", "precondition: nothing was stored");
    assert.ok(outcome === "rejected" || reverted,
      "setLanguage resolved normally with the UI in 'de' although the choice was not saved");
  });

// ---------------------------------------------------------------------------
// 4. Worker: onInstalled show-once logic
// ---------------------------------------------------------------------------

const MANIFEST_VERSION = "0.55"; // the harness manifest

async function installed(bg, reason, store) {
  if (store) Object.assign(bg.store, store);
  await bg.listeners.installed({ reason });
  await settle(5);
}
const opened = (bg) => bg.createdTabs().map((t) => t.url.replace("chrome-extension://test/", ""));

test("onInstalled: install opens welcome once and stamps lastSeenVersion", async () => {
  const bg = loadBackground({});
  await installed(bg, "install");
  assert.deepEqual(opened(bg), ["welcome.html"]);
  assert.equal(bg.store.lastSeenVersion, MANIFEST_VERSION);
});

test("onInstalled: chrome_update and shared_module_update never open a page", async () => {
  const bg = loadBackground({ lastSeenVersion: "0.1" });
  await installed(bg, "chrome_update");
  await installed(bg, "shared_module_update");
  await installed(bg, undefined);
  assert.deepEqual(opened(bg), []);
  assert.equal(bg.store.lastSeenVersion, "0.1", "a browser update must not consume the what's-new");
});

test("onInstalled: update shows what's-new once; repeated update events for the same version stay silent", async () => {
  const bg = loadBackground({ lastSeenVersion: "0.1" });
  await installed(bg, "update");
  await installed(bg, "update");
  await installed(bg, "update");
  assert.deepEqual(opened(bg), ["whats-new.html"]);
  assert.equal(bg.store.lastSeenVersion, MANIFEST_VERSION);
});

test("onInstalled: update from a profile with no lastSeenVersion shows what's-new, not welcome", async () => {
  const bg = loadBackground({});
  await installed(bg, "update");
  assert.deepEqual(opened(bg), ["whats-new.html"]);
});

test("onInstalled: update when the stamp is already current opens nothing", async () => {
  const bg = loadBackground({ lastSeenVersion: MANIFEST_VERSION });
  await installed(bg, "update");
  assert.deepEqual(opened(bg), []);
});

test("onInstalled: a malformed event (null details) never throws and opens nothing", async () => {
  const bg = loadBackground({});
  await bg.listeners.installed(null);
  await bg.listeners.installed({});
  assert.deepEqual(opened(bg), []);
});

test("onInstalled: install with an unreadable store still opens welcome",
  { todo: "breaker-15: background.js:1935-1992 runs migration, seed and refresh in one try; any storage failure before showOnboardingOrWhatsNew() (line 1988) skips the welcome page entirely, so a first-time user on a profile whose storage hiccups at install gets no onboarding and no explanation" },
  async () => {
    const bg = loadBackground({}, {
      onStorageGet: () => { throw new Error("storage unavailable"); }
    });
    await bg.listeners.installed({ reason: "install" });
    await settle(5);
    assert.deepEqual(opened(bg), ["welcome.html"]);
  });

// ---------------------------------------------------------------------------
// 5. Worker: getDiagnostics
// ---------------------------------------------------------------------------

const withDeadline = (promise, ms) =>
  Promise.race([promise, new Promise((resolve) => setTimeout(() => resolve({ __timedOut: true }), ms).unref())]);

test("getDiagnostics: happy path reports counts and ok:true", async () => {
  const bg = loadBackground({});
  const r = await bg.message({ type: "getDiagnostics" });
  assert.equal(r.ok, true);
  assert.equal(r.engineLoaded, true);
  assert.equal(r.dynamicRuleError, null);
});

test("getDiagnostics: getDynamicRules throwing synchronously yields an honest dynamicRuleError, never a throw", async () => {
  const bg = loadBackground({});
  bg.context.chrome.declarativeNetRequest.getDynamicRules = () => { throw new Error("dnr gone"); };
  const r = await bg.message({ type: "getDiagnostics" });
  assert.equal(r.ok, true);
  assert.equal(r.dynamicRuleCount, null);
  assert.match(r.dynamicRuleError, /dnr gone/);
});

test("getDiagnostics: a rejected storage read still answers with an error shape, never throws", async () => {
  const bg = loadBackground({});
  bg.context.chrome.storage.local.get = async () => { throw new Error("get rejected"); };
  const r = await withDeadline(bg.message({ type: "getDiagnostics", domain: "mcdonalds.com" }), 3500);
  assert.ok(!r.__timedOut, "no answer");
  assert.equal(typeof r, "object");
  assert.ok(r.ok === true || (r.ok === false && typeof r.error === "string"));
  if (r.test) assert.ok(typeof r.test.error === "string" || typeof r.test.blocked === "boolean");
});

test("getDiagnostics: a missing engine answers ok:false with the boot error", async () => {
  const bg = loadBackground({}, { importScripts: (file, run) => { if (file === "blocklist.js") throw new Error("missing engine"); run(file); } });
  const r = await withDeadline(bg.message({ type: "getDiagnostics", domain: "mcdonalds.com" }), 3500);
  assert.ok(!r.__timedOut);
  assert.equal(typeof r, "object");
  assert.equal(r.engineLoaded === false || r.ok === false || (r.test && r.test.error) !== undefined, true);
});

test("getDiagnostics: a dynamic-rules read that fails (lastError) is reported as unreadable, not as zero rules",
  { todo: "breaker-15: background.js:518-524 getDynamicRules() turns lastError into [] and records .unreadable, but getDiagnostics (1855-1866) ignores that flag: it returns dynamicRuleCount 0 and dynamicRuleError null, so the diagnostics page shows 'no rules, no error' when blocking is in fact unverifiable" },
  async () => {
    const bg = loadBackground({});
    bg.context.chrome.declarativeNetRequest.getDynamicRules = (cb) => {
      bg.context.chrome.runtime.lastError = { message: "DNR unavailable" };
      try { cb(undefined); } finally { bg.context.chrome.runtime.lastError = null; }
    };
    const r = await bg.message({ type: "getDiagnostics" });
    assert.ok(r.dynamicRuleError || r.dynamicRuleCount === null,
      `reported dynamicRuleCount=${r.dynamicRuleCount}, dynamicRuleError=${r.dynamicRuleError}`);
  });

test("getDiagnostics: a getDynamicRules callback that never fires still answers before the page's 4 s deadline",
  { todo: "breaker-15: background.js:518 getDynamicRules() has no timeout; getDiagnostics awaits it unguarded, so a hung DNR call hangs the message forever and the diagnostics page falsely says the whole background service is not responding (diagnostics.js:164 gives up at 4000 ms)" },
  async () => {
    const bg = loadBackground({});
    bg.context.chrome.declarativeNetRequest.getDynamicRules = () => {};
    const r = await withDeadline(bg.message({ type: "getDiagnostics" }), 3500);
    assert.ok(!r.__timedOut, "no answer within 3.5 s");
    assert.equal(typeof r, "object");
  });

test("getDiagnostics: a domain check against a hung blocklist load answers before the page's 4 s deadline",
  { todo: "breaker-15: background.js:1881-1884 awaits ensureBlocklistsLoaded() with no deadline inside getDiagnostics; a stalled fetch hangs the 'Check a site' button's request" },
  async () => {
    const bg = loadBackground({});
    bg.context.fetch = () => new Promise(() => {});
    bg.evalIn("blocklistsLoaded = false; blocklistsLoading = null;");
    const r = await withDeadline(bg.message({ type: "getDiagnostics", domain: "mcdonalds.com" }), 3500);
    assert.ok(!r.__timedOut, "no answer within 3.5 s");
  });
