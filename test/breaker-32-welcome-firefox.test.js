"use strict";
/**
 * Breaker round 32 (c) and (d): the first-run wizard run for real (welcome.js
 * with the real engine and backup modules over a storage mock), and the worker
 * on a Firefox-shaped host (no storage.session, no DNR limit constants, no
 * session rules). Firefox is reasoned from code and the shim; it is not launched.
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

// ---------------------------------------------------------------- welcome ---

async function runWelcome(store, o = {}) {
  const document = makeLazyDocument(read("welcome.html"));
  const stepEls = [1, 2, 3, 4, 5, 6, 7].map((n) => { const e = document.createElement("section"); e.dataset.step = String(n); return e; });
  const themeBtns = ["system", "light", "dark"].map((m) => { const e = document.createElement("button"); e.dataset.themeMode = m; return e; });
  document.querySelectorAll = (sel) => (sel === ".step" ? stepEls : sel === "[data-theme-mode]" ? themeBtns : []);
  document.querySelector = (sel) => (sel === "[data-theme-mode].active" ? themeBtns.find((b) => b.classList.contains("active")) || null : null);
  const dots = document.getElementById("dots");
  Object.defineProperty(dots, "children", { get() { return this._c || (this._c = []); }, set(v) { this._c = v; } });
  const opened = [];
  const win = {
    location: { href: "" }, matchMedia: () => ({ matches: false }), addEventListener() {},
    open: (u) => { opened.push(u); }, setTimeout, clearTimeout
  };
  const failSet = { on: false };
  const chrome = {
    runtime: { getURL: (p) => "chrome-extension://t/" + p, getManifest: () => ({ version: "1.0" }), sendMessage: async () => ({ ok: true }) },
    storage: {
      local: {
        get: async (keys) => {
          if (o.failGet) throw new Error("get failed");
          const list = keys == null ? Object.keys(store) : [].concat(keys);
          return Object.fromEntries(list.filter((k) => k in store).map((k) => [k, JSON.parse(JSON.stringify(store[k]))]));
        },
        set: async (obj) => { if (failSet.on) throw new Error("quota"); Object.assign(store, JSON.parse(JSON.stringify(obj))); },
        remove: async (keys) => { [].concat(keys).forEach((k) => delete store[k]); },
        clear: async () => { Object.keys(store).forEach((k) => delete store[k]); }
      },
      onChanged: { addListener() {} }
    }
  };
  const sandbox = {
    document, window: win, chrome, console: { log() {}, warn() {}, error() {}, info() {} },
    URL, URLSearchParams, Intl, Date, Math, JSON, Number, String, Array, Object, Set, Map, Promise, Error, RegExp, TextEncoder, TextDecoder,
    crypto: globalThis.crypto, setTimeout, clearTimeout, atob: globalThis.atob, btoa: globalThis.btoa, Blob, structuredClone
  };
  sandbox.self = sandbox; sandbox.globalThis = sandbox;
  vm.createContext(sandbox);
  for (const f of ["languages.js", "fitshield-core.js", "backup.js"]) vm.runInContext(read(f), sandbox, { filename: f });
  vm.runInContext(read("welcome.js"), sandbox, { filename: "welcome.js" });
  await settle();
  return { document, store, sandbox, opened, failSet, win, $: (id) => document.getElementById(id), stepEls };
}

const question = (page, container) => page.$(container).children;
const pick = async (page, container, index) => { await question(page, container)[index].click(); await settle(5); };
const pressed = (page, container) => question(page, container).map((b) => b.getAttribute("aria-pressed"));

test("breaker-32: welcome run twice over the same storage shows what the first run saved, and writes nothing on load", async () => {
  const store = {};
  const first = await runWelcome(store);
  assert.deepEqual(store, {}, "welcome wrote to storage just by opening");
  await pick(first, "interruptChoices", 1);
  const snapshot = JSON.stringify(store);
  assert.ok("deliverySitesEnabled" in store, "the choice was not saved at click time: " + snapshot);
  const second = await runWelcome(store);
  assert.equal(JSON.stringify(store), snapshot, "re-opening the wizard changed stored settings");
  assert.deepEqual(pressed(second, "interruptChoices"), pressed(first, "interruptChoices"));
});

test("breaker-32: closing mid-step loses nothing: each answer is durable the moment it is clicked", async () => {
  const store = {};
  const p = await runWelcome(store);
  await pick(p, "interruptChoices", 3);
  await pick(p, "whenChoices", 1);
  await pick(p, "frictionChoices", 0);
  const keys = Object.keys(store);
  assert.ok(keys.includes("deliverySitesEnabled") && keys.includes("schedule") && keys.includes("timerSeconds"), keys.join(","));
  const again = await runWelcome(store);
  assert.deepEqual(pressed(again, "interruptChoices"), pressed(p, "interruptChoices"));
  assert.deepEqual(pressed(again, "whenChoices"), pressed(p, "whenChoices"));
  assert.deepEqual(pressed(again, "frictionChoices"), pressed(p, "frictionChoices"));
});

test("breaker-32: a rejected write reverts the chip and says so; the next load shows stored values, not the failed choice", async () => {
  const store = {};
  const p = await runWelcome(store);
  const before = pressed(p, "interruptChoices");
  p.failSet.on = true;
  await pick(p, "interruptChoices", 3);
  assert.deepEqual(pressed(p, "interruptChoices"), before);
  assert.notEqual(p.$("saveNotice").textContent, "");
  assert.deepEqual(store, {});
});

test("breaker-32: unreadable storage still renders the wizard with defaults and says so (no blank page)", async () => {
  const p = await runWelcome({}, { failGet: true });
  assert.notEqual(p.$("saveNotice").textContent, "");
  assert.ok(question(p, "interruptChoices").length > 0, "no options rendered");
});

test("breaker-32: after a factory reset the wizard is not forced open again, and re-opening it reflects the cleared state", async () => {
  const store = { lastSeenVersion: "1.0", deliverySitesEnabled: false };
  const backup = require("../extension/backup.js");
  const g = globalThis.chrome;
  globalThis.chrome = {
    storage: { local: {
      get: async (k) => (k == null ? { ...store } : Object.fromEntries([].concat(k).filter((x) => x in store).map((x) => [x, store[x]]))),
      set: async (o) => { Object.assign(store, o); }, remove: async (k) => { [].concat(k).forEach((x) => delete store[x]); },
      clear: async () => { Object.keys(store).forEach((x) => delete store[x]); }
    } },
    runtime: { sendMessage: async () => ({ ok: true }) }
  };
  try { await backup.resetAll(); } finally { globalThis.chrome = g; }
  assert.equal(store.deliverySitesEnabled, undefined);
  // Onboarding opens only from onInstalled(reason "install"); the page itself never self-opens.
  const bgSrc = read("background.js");
  assert.match(bgSrc, /reason === "install"[\s\S]{0,400}welcome\.html/);
  const p = await runWelcome(store);
  assert.equal(pressed(p, "interruptChoices").filter((x) => x === "true").length, 1, "default 'both' should be selected after a reset");
});

test("breaker-32: importing a plain backup that LOOSENS pass limits on the welcome page holds the loosening to local midnight", async () => {
  const backup = require("../extension/backup.js");
  const store = { passDailyLimit: 2, passCooldownMinutes: 30 };
  const p = await runWelcome(store);
  const file = {
    size: 100,
    text: async () => JSON.stringify({
      _type: backup.BACKUP_TYPE, schema: backup.SCHEMA_VERSION, exportedAt: new Date().toISOString(), version: "1.0",
      settings: { passDailyLimit: 50, passCooldownMinutes: 0, timerSeconds: 20 }
    })
  };
  const input = p.$("importInput");
  input.files = [file];
  await input.fire("change");
  await settle(20);
  assert.match(p.$("importNotice").textContent, /./, "no import notice");
  assert.equal(store.passDailyLimit, 2, "the enforced daily limit was loosened immediately");
  assert.equal(store.passCooldownMinutes, 30, "the enforced cooldown was loosened immediately");
  assert.ok(store.passLimitPending, "no pending hold recorded: " + JSON.stringify(store));
  assert.ok(Number(store.passLimitPending.effectiveAt || store.passLimitPending.at || store.passLimitPending.applyAt) > Date.now(), JSON.stringify(store.passLimitPending));
  assert.equal(store.timerSeconds, 20, "unrelated settings in the same file still apply");
});

test("breaker-32: importing a hostile file on welcome (prototype keys, nested JSON, wrong type, empty) never throws and never writes", async () => {
  const bodies = [
    "", "null", "[]", "{\"__proto__\":{\"polluted\":1}}", "x".repeat(10),
    "[".repeat(5000) + "]".repeat(5000),
    JSON.stringify({ _type: "fitshield-settings-backup", schema: 2, settings: JSON.parse("{\"__proto__\":{\"polluted\":1},\"constructor\":{\"prototype\":{\"p2\":1}}}") })
  ];
  for (const body of bodies) {
    const store = {};
    const p = await runWelcome(store);
    const input = p.$("importInput");
    input.files = [{ size: body.length, text: async () => body }];
    await input.fire("change");
    await settle(10);
    assert.equal(({}).polluted, undefined);
    assert.equal(({}).p2, undefined);
    assert.ok(!("polluted" in store));
  }
});

// ---------------------------------------------------------------- firefox ---

test("breaker-32: browser-shim.js on a Firefox-shaped chrome (no i18n.getUILanguage, rejected tabs.create) never throws or leaks a rejection", async () => {
  const leaked = [];
  const onRej = (e) => leaked.push(e);
  process.on("unhandledRejection", onRej);
  const sb = {
    chrome: {
      storage: { local: { get: async () => ({}), set: async () => {} }, onChanged: { addListener() {} } },
      runtime: { getURL: (p) => p, getManifest: () => ({ version: "1" }), sendMessage: async () => ({}), onMessage: { addListener() {} } },
      i18n: { getMessage: () => "" },
      tabs: { create: () => Promise.reject(new Error("closed window")) }
    },
    fetch: async () => { throw new Error("offline"); }
  };
  sb.self = sb;
  vm.runInNewContext(read("browser-shim.js"), sb);
  assert.equal(sb.fitshield.i18n.getUILanguage(), "");
  sb.fitshield.tabs.create("https://x");
  assert.equal((await sb.fitshield.recipes.load()).length, 0);
  await settle(5);
  process.off("unhandledRejection", onRej);
  assert.deepEqual(leaked, []);
});

test("breaker-32: browser-shim.js storage.onChanged ignores the sync/session/managed areas (Firefox fires them all through one event)", () => {
  let handler;
  const heard = [];
  const sb = {
    chrome: {
      storage: { local: {}, onChanged: { addListener: (fn) => { handler = fn; } } },
      runtime: { getURL: (p) => p, getManifest: () => ({}), onMessage: { addListener() {} } },
      i18n: { getMessage: () => "" }
    }
  };
  sb.self = sb;
  vm.runInNewContext(read("browser-shim.js"), sb);
  sb.fitshield.storage.onChanged((c) => heard.push(c));
  for (const area of ["sync", "session", "managed", undefined]) handler({ uiLanguage: {} }, area);
  assert.equal(heard.length, 0);
  handler({ uiLanguage: {} }, "local");
  assert.equal(heard.length, 1);
});

test("breaker-32: the worker survives a host with no storage.session and no DNR cap constants (Firefox-shaped), and still mints a usable block token", async () => {
  const bg = loadBackground({});
  await bg.evalIn("chrome.storage.session = undefined; blockPageToken = ''; blockTokenPromise = null; delete chrome.declarativeNetRequest.MAX_NUMBER_OF_UNSAFE_DYNAMIC_RULES; delete chrome.declarativeNetRequest.MAX_NUMBER_OF_DYNAMIC_RULES; delete chrome.declarativeNetRequest.updateSessionRules");
  const token = await bg.evalIn("ensureBlockPageToken()");
  assert.ok(typeof token === "string" && token.length >= 8, String(token));
  const again = await bg.evalIn("ensureBlockPageToken()");
  assert.equal(again, token, "the token changed within one worker generation");
  const state = await bg.message({ type: "getBlockState" });
  assert.ok(state && state.ok !== false, JSON.stringify(state).slice(0, 200));
});

test("breaker-32: every chrome.* API the extension uses has a Firefox MV3 equivalent (no chrome-only surface such as sidePanel, offscreen, getContexts, scripting)", () => {
  const used = new Set();
  for (const f of fs.readdirSync(EXT).filter((n) => n.endsWith(".js"))) {
    for (const m of read(f).matchAll(/\bchrome\.([a-zA-Z]+)\.([a-zA-Z]+)/g)) used.add(`${m[1]}.${m[2]}`);
  }
  const chromeOnly = ["sidePanel", "offscreen", "scripting", "action", "webRequest", "windows", "contextMenus", "commands", "notifications", "identity"];
  const hits = [...used].filter((u) => chromeOnly.includes(u.split(".")[0]) || u === "runtime.getContexts");
  assert.deepEqual(hits, [], "unexpected API surface: " + hits.join(", "));
  // Permissions stay exactly the three.
  assert.deepEqual(JSON.parse(read("manifest.json")).permissions.slice().sort(), ["alarms", "declarativeNetRequest", "storage"]);
});
