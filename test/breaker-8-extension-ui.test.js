"use strict";
/**
 * Breaker round 8: the extension's user-facing pages as a user experiences them.
 *
 * Every test drives the REAL page scripts (popup.js, settings.js + preferences.js,
 * warning.js) on the repo's compact DOM harnesses and asserts what the user would
 * see or what storage would hold. A test that is red encodes a confirmed defect
 * and asserts the CORRECT behaviour; the defect, file and owning lane are in the
 * comment above it. Tests that pass record an attack the pages survived.
 *
 * Deterministic: no PRNG, no clock dependence beyond short settle delays.
 */

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");

const ROOT = path.join(__dirname, "..");
const EXT = path.join(ROOT, "extension");

const { renderSettings, waitFor } = require("./helpers/settings-dom.js");
const { buildDocument, srcPath, settle } = require("./helpers/popup-dom.js");
const { makeLazyDocument, settle: lazySettle } = require("./helpers/lazy-dom.js");
const { handleCustomSiteMessage } = require("./helpers/custom-site-worker.js");

const read = (f) => fs.readFileSync(path.join(EXT, f), "utf8");
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// Collect promise rejections nobody handled while `fn` runs: in a browser these
// are console errors and, more to the point, mean the handler stopped halfway.
async function collectRejections(fn) {
  const seen = [];
  const on = (reason) => seen.push(String((reason && reason.message) || reason));
  process.on("unhandledRejection", on);
  try {
    await fn();
    await sleep(80);
  } finally {
    process.off("unhandledRejection", on);
  }
  return seen;
}

// ===========================================================================
// Popup harness with a controllable worker and a controllable storage
// ===========================================================================

function renderPopupWith(store, { onMessage, hooks = {} }) {
  const dom = buildDocument(path.join(EXT, "popup.html"));
  const sent = [];
  const chrome = {
    runtime: {
      getURL: (p) => "chrome-extension://test/" + p,
      getManifest: () => ({ version: "0.55" }),
      sendMessage: async (message) => {
        sent.push(message);
        const reply = await onMessage(message);
        return message.type === "addCustomSite" && !(reply && Array.isArray(reply.customSites)) ? handleCustomSiteMessage(store, message, (o) => chrome.storage.local.set(o)) : reply;
      }
    },
    storage: {
      local: {
        get: async (keys) => {
          const out = {};
          (keys === null || keys === undefined ? Object.keys(store) : Array.isArray(keys) ? keys : [keys])
            .forEach((k) => { if (k in store) out[k] = store[k]; });
          return out;
        },
        set: async (obj) => {
          if (hooks.failSets) throw new Error("QUOTA_BYTES quota exceeded");
          Object.assign(store, obj);
        }
      },
      onChanged: { addListener: () => {} }
    },
    i18n: { getMessage: () => "", getUILanguage: () => "en" }
  };
  const fetchImpl = async (url) => {
    const rel = url.replace("chrome-extension://test/", "");
    return { ok: true, status: 200, json: async () => JSON.parse(fs.readFileSync(srcPath(rel), "utf8")) };
  };
  const win = {
    location: { search: "", href: "" },
    matchMedia: () => ({ matches: false, addEventListener() {}, addListener() {} }),
    open() {}, history: { back() {}, length: 1 }, setInterval: () => 0, clearInterval() {}
  };
  const sandbox = {
    chrome, document: dom.document, window: win, fetch: fetchImpl,
    console: { log() {}, warn() {}, error() {}, info() {} },
    URL, URLSearchParams, Intl, Math, Date, Number, String, Array, Object, JSON, Promise, Set, Map, Error, RegExp,
    isNaN, parseInt, parseFloat, setTimeout, clearTimeout, setInterval: () => 0, clearInterval: () => {},
    location: win.location, matchMedia: win.matchMedia
  };
  sandbox.self = sandbox;
  sandbox.globalThis = sandbox;
  const ctx = vm.createContext(sandbox);
  for (const file of ["browser-shim.js", "i18n.js", "fitshield-core.js", "popup.js"]) {
    vm.runInContext(read(file), ctx, { filename: file });
  }
  return { ...dom, sandbox, sent, store, hooks };
}

function blockState(overrides = {}) {
  return {
    ok: true, enabled: true, timerSeconds: 60, passDurationMinutes: 5,
    scheduleEnabled: false, scheduleActive: true, scheduleSimple: true,
    deliverySitesEnabled: true, fastFoodSitesEnabled: true, customSitesEnabled: true,
    deliverySites: [{ key: "delivery-doordash-com", label: "DoorDash", domain: "doordash.com", enabled: true }],
    fastFoodSites: [], customSites: [], passes: [], bypassUntil: 0, recap: null,
    ...overrides
  };
}

// ===========================================================================
// POPUP
// ===========================================================================

// Defect P1 (popup.js quickAddSite, ~L1150): the site IS written, then
// saveSettings() awaits loadState(); a worker that is restarting makes that
// sendMessage reject, the catch reports "Couldn't save that site. Your blocklist
// was not changed." - a failure message for something that happened.
// Lane: ui-ux-engineer. Fix: in saveSettings treat a loadState failure as
// non-fatal (try/catch around loadState, as reportSaveFailure already does).
test("popup quick add: a site that was saved is not reported as 'not changed' because the worker is restarting", async () => {
  const store = { customSites: [] };
  let workerUp = true;
  const page = renderPopupWith(store, {
    onMessage: async (m) => {
      if (!workerUp && m.type !== "addCustomSite") throw new Error("Could not establish connection. Receiving end does not exist.");
      return m.type === "getBlockState" ? blockState() : { ok: true };
    }
  });
  await settle(120);
  workerUp = false;
  page.byId.get("quickAddInput").value = "newsite.example";
  await collectRejections(async () => { page.byId.get("quickAddButton").click(); await settle(150); });

  assert.equal(JSON.stringify((store.customSites || []).map((s) => s.domain)), '["newsite.example"]', "premise: the write landed");
  const out = page.byId.get("quickAddResult");
  assert.doesNotMatch(out.textContent, /not changed|Couldn.t save/i, `claims failure for a saved site: "${out.textContent}"`);
  assert.doesNotMatch(out.className, /\berror\b/);
});

// Defect P2 (popup.js reportSaveFailure, ~L1015): it writes the failure sentence
// into #quickAddResult but never resets its class, so after a successful quick
// add ("quick-add-result ok") a later rejected write shows its failure in the
// success styling. Lane: ui-ux-engineer. Fix: showQuickAddResult(msg, "error")
// inside reportSaveFailure.
test("popup: a rejected write after a successful quick add is not styled as success", async () => {
  const store = { customSites: [] };
  const page = renderPopupWith(store, { onMessage: async (m) => (m.type === "getBlockState" ? blockState() : { ok: true }) });
  await settle(120);
  page.byId.get("quickAddInput").value = "first.example";
  page.byId.get("quickAddButton").click();
  await settle(150);
  const out = page.byId.get("quickAddResult");
  assert.match(out.className, /\bok\b/, "premise: success styling is on");

  page.hooks.failSets = true;
  const toggle = page.byId.get("deliverySitesEnabled");
  toggle.checked = false;
  await collectRejections(async () => { (toggle._listeners.change || []).forEach((fn) => fn({})); await settle(150); });

  assert.ok(out.textContent.trim().length > 0, "a failure sentence must be announced");
  assert.doesNotMatch(out.className, /\bok\b/, `failure announced with success styling: "${out.className}"`);
});

// Defect P3 (popup.js load, ~L992/L1290): with the worker unreachable at open
// (rejects) the popup shows no status sentence at all and every control at its
// HTML default - the master switch reads OFF, i.e. "FitShield is not blocking" -
// and the rejection is unhandled. Settings falls back to storage and says
// nothing false; the popup neither falls back nor explains.
// Lane: ui-ux-engineer. Fix: catch in loadState, render from storage (as
// settings.js buildLocalBlockState does) or show a "background service is not
// responding" sentence in #status.
test("popup opened while the worker is unreachable explains itself instead of showing a blank, switched-off panel", async () => {
  const store = { enabled: true, uiLanguage: "en" };
  let rejections;
  let page;
  rejections = await collectRejections(async () => {
    page = renderPopupWith(store, { onMessage: async () => { throw new Error("Receiving end does not exist."); } });
    await settle(200);
  });
  const status = page.byId.get("status");
  assert.ok(status.textContent.trim().length > 0, "status line is empty: the user sees an OFF switch and no reason");
  assert.deepEqual(rejections, [], "loadState rejection is unhandled");
});

// Same attack, worker answers {ok:false}: loadState silently ignores it.
test("popup opened while the worker answers {ok:false} does not leave the status empty", async () => {
  const page = renderPopupWith({ enabled: true }, { onMessage: async () => ({ ok: false, error: "boot" }) });
  await settle(200);
  assert.ok(page.byId.get("status").textContent.trim().length > 0, "empty status with an unresponsive worker");
});

// Defect P4 (popup.js endPass handler, ~L572): "Cancel that" ignores a refused
// ({ok:false}) or failed revoke: the button re-enables, state reloads, the pass
// is still running, and the user is told nothing. Lane: ui-ux-engineer.
test("popup: ending a pass that the worker refuses to end says so", async () => {
  const exp = Date.now() + 30 * 60000;
  const pass = { id: "pall", preset: "all30", scope: "all", target: "", createdAt: Date.now(), expiresAt: exp };
  const page = renderPopupWith({ passes: [pass] }, {
    onMessage: async (m) => (m.type === "getBlockState" ? blockState({ passes: [pass], bypassUntil: exp })
      : m.type === "revokeAllPasses" ? { ok: false, reason: "busy" } : { ok: true })
  });
  await settle(150);
  const btn = page.find("endPass");
  assert.ok(btn && btn.hidden === false, "premise: end-pass control is visible");
  btn.click();
  await settle(150);
  const announced = page.byId.get("quickAddResult").textContent + " " + page.byId.get("status").textContent;
  assert.match(announced, /could not|couldn.t|try again|failed|still/i, `silent failure; live text: "${announced}"`);
});

// Attack that holds: a rejected write on every popup control re-renders from the
// worker's state and announces (round 5). Recorded so a regression is visible.
test("popup: rejected write on each control announces and re-renders (sound after round 5)", async () => {
  const page = renderPopupWith({}, { onMessage: async (m) => (m.type === "getBlockState" ? blockState() : { ok: true }), hooks: { failSets: true } });
  await settle(120);
  const failures = [];
  for (const id of ["toggle", "deliverySitesEnabled", "fastFoodSitesEnabled", "customSitesEnabled", "scheduleEnabled"]) {
    const el = page.byId.get(id);
    if (!el) continue;
    page.byId.get("quickAddResult").textContent = "";
    const rej = await collectRejections(async () => { (el._listeners.change || []).forEach((fn) => fn({})); await settle(120); });
    if (rej.length || !page.byId.get("quickAddResult").textContent) failures.push(`${id}: rejections=${rej.length}`);
  }
  assert.deepEqual(failures, []);
});

// ===========================================================================
// SETTINGS: rejected writes, honesty, stale second page
// ===========================================================================

async function boot(store, worker) {
  const doc = renderSettings(store, worker);
  assert.ok(await waitFor(() => doc.getById("timerDisplay") && doc.getById("timerDisplay").textContent !== ""), "settings did not render");
  await sleep(400);
  return doc;
}

function liveText(doc) {
  const out = [];
  const walk = (n) => {
    for (const c of n.children || []) {
      if (c && c.attributes && (c.attributes["aria-live"] || c.attributes.role === "status" || c.attributes.role === "alert")) {
        out.push(`${c.attributes.id || c.tagName}=${c.textContent}`);
      }
      walk(c);
    }
  };
  walk(doc.document.documentElement);
  return out.join("|");
}

async function fire(el, type, ev = {}) {
  const results = (el._listeners[type] || []).map((fn) => Promise.resolve().then(() => fn({ target: el, currentTarget: el, preventDefault() {}, ...ev })));
  const rejected = [];
  await Promise.all(results.map((p) => p.catch((e) => rejected.push(String(e && e.message)))));
  await sleep(150);
  return rejected;
}

function failWrites(doc) {
  const local = doc.globals.chrome.storage.local;
  const real = local.set;
  local.set = async () => { throw new Error("QUOTA_BYTES quota exceeded"); };
  return () => { local.set = real; };
}

// Defect S1 (preferences.js save(), L48, and every wired control: recapEnabled
// L729, dietSelect L441, repeatFrictionToggle, friction chips L126, kitchen
// chips L400-429, schedule L177, custom alternatives L638): `save()` has no
// failure path. A rejected write leaves the checkbox/select showing the NEW value
// while storage holds the OLD one, and nothing is announced.
// Lane: ui-ux-engineer (preferences.js is a page script). Fix: try/catch in
// save(), re-render from `load()`, announce tOr("saveFailedNotice").
for (const [id, kind, value] of [["recapEnabled", "change", false], ["repeatFrictionToggle", "change", true], ["dietSelect", "change", "vegan"]]) {
  test(`settings: rejected write on #${id} does not leave the control showing a value storage does not hold`, async () => {
    const store = { uiLanguage: "en", recapEnabled: true, repeatFrictionEnabled: false, dietPreference: "omnivore" };
    const doc = await boot(store);
    const ctl = doc.getById(id);
    assert.ok(ctl, `#${id} missing`);
    const before = liveText(doc);
    const storedBefore = JSON.stringify(store);
    const restore = failWrites(doc);
    if (typeof value === "boolean") ctl.checked = value; else ctl.value = value;
    const rejected = await fire(ctl, kind);
    restore();
    assert.equal(JSON.stringify(store), storedBefore, "premise: nothing was written");
    assert.deepEqual(rejected, [], "handler threw (unhandled rejection) instead of reporting");
    assert.notEqual(liveText(doc), before, "no live-region announcement of the failed save");
    const shown = typeof value === "boolean" ? ctl.checked : ctl.value;
    const held = id === "recapEnabled" ? true : id === "repeatFrictionToggle" ? false : "omnivore";
    assert.equal(shown, held, "control shows a state that storage does not hold");
  });
}

// Defect S2 (settings.js saveTheme L246, setThemeMode L275, resetTheme L841):
// the theme is applied to the page and THEN written; a rejected write is an
// unhandled rejection with no message, the page keeps the unsaved colours and the
// next open reverts. Lane: ui-ux-engineer. Fix: catch, announce saveFailedNotice.
test("settings: a rejected theme write is announced (colour input, mode button, reset)", async () => {
  const store = { uiLanguage: "en" };
  const doc = await boot(store);
  const restore = failWrites(doc);
  const problems = [];
  const bg = doc.getById("bgColor") || doc.getById("bgColorInput");
  const mode = doc.document.querySelectorAll("[data-theme-mode]")[1];
  const reset = doc.getById("resetTheme");
  for (const [name, el, type] of [["color input", bg, "input"], ["theme mode button", mode, "click"], ["reset theme", reset, "click"]]) {
    if (!el) { problems.push(`${name}: control not found`); continue; }
    const before = liveText(doc);
    const rejected = await fire(el, type);
    if (rejected.length) problems.push(`${name}: unhandled rejection`);
    if (liveText(doc) === before) problems.push(`${name}: silent`);
  }
  restore();
  assert.deepEqual(problems, []);
});

// Defect S3 (settings.js L2203-2224): currency select, average meal cost and the
// estimates toggle write without a failure path. The toggle keeps its new state
// (and the estimate is shown) though storage says otherwise. Lane: ui-ux-engineer.
test("settings: a rejected write on the estimates toggle neither throws nor leaves it on", async () => {
  const store = { uiLanguage: "en", showEstimates: false };
  const doc = await boot(store);
  const t = doc.getById("showEstimates");
  const before = liveText(doc);
  const restore = failWrites(doc);
  t.checked = true;
  const rejected = await fire(t, "change");
  restore();
  assert.deepEqual(rejected, [], "unhandled rejection");
  assert.equal(t.checked, false, "toggle shows ON, storage holds OFF");
  assert.notEqual(liveText(doc), before, "no announcement");
});

// Defect S4 (settings.js addCustomSiteButton handler L1114-1116): saveSettings()
// returns false after announcing the failure, but the caller ignores the return
// value, clears the input and overwrites the notice with "<site> was added to
// your custom sites." A success message for something that did not happen.
// Lane: ui-ux-engineer. Fix: `if (!(await saveSettings(...))) return;`.
test("settings: adding a custom site whose write is rejected does not announce 'added'", async () => {
  const store = { uiLanguage: "en", customSites: [] };
  const doc = await boot(store);
  const restore = failWrites(doc);
  doc.getById("customSiteInput").value = "ghost.example";
  await fire(doc.getById("addCustomSite"), "click");
  restore();
  const notice = doc.getById("blocklistNotice").textContent;
  assert.doesNotMatch(notice, /was added|ghost\.example/i, `success claimed for a write that failed: "${notice}"`);
  assert.equal(doc.getById("customSiteInput").value, "ghost.example", "the user's typed site was discarded although nothing was saved");
});

// Defect S5 (settings.js L1085, L1139, L1159): add / enable-toggle / remove build
// the new list from `latestBlockState`, a snapshot taken at the last render. The
// popup's quick add (or a second Settings tab) writes storage directly and this
// page has no onChanged re-render, so the next edit here overwrites the other
// page's site: silent loss of a custom site. The popup's own quick add reads
// storage for exactly this reason (its comment says so). Lane: ui-ux-engineer.
// Fix: read `customSites` from storage inside the handlers (as popup quickAddSite).
test("settings: adding a site does not erase a site another page added meanwhile", async () => {
  const store = { uiLanguage: "en", customSites: [{ domain: "alpha.example", enabled: true }] };
  const doc = await boot(store);
  // The popup quick-adds beta.example while Settings stays open.
  store.customSites = [{ domain: "alpha.example", enabled: true }, { domain: "beta.example", enabled: true }];
  doc.getById("customSiteInput").value = "gamma.example";
  await fire(doc.getById("addCustomSite"), "click");
  const domains = (store.customSites || []).map((s) => s.domain).sort();
  assert.equal(JSON.stringify(domains), JSON.stringify(["alpha.example", "beta.example", "gamma.example"]), "beta.example was silently dropped");
});

// Attack that holds: 500 custom sites render and the 501st is refused, naming the cap.
test("settings: 500 custom sites render; the 501st add is refused with the limit sentence and nothing is written", async () => {
  const sites = Array.from({ length: 500 }, (_, i) => ({ domain: `site${i}.example`, enabled: true }));
  const store = { uiLanguage: "en", customSites: sites };
  const doc = await boot(store);
  doc.getById("customSiteInput").value = "overflow.example";
  const before = JSON.stringify(store.customSites);
  await fire(doc.getById("addCustomSite"), "click");
  assert.equal(JSON.stringify(store.customSites), before, "write happened past the cap");
  assert.match(doc.getById("blocklistNotice").textContent, /500/);
});

// Attack that holds: the page renders with every list empty and a worker that is down.
test("settings: empty storage and a silent worker render every section without throwing", async () => {
  const rej = await collectRejections(async () => { await boot({ uiLanguage: "en" }, undefined); });
  assert.deepEqual(rej, []);
});

// ===========================================================================
// BLOCK PAGE (warning.js): friction cannot be multiplied or skipped via the UI
// ===========================================================================

async function renderWarning(context, onMessage) {
  const document = makeLazyDocument(read("warning.html"));
  const intervals = [];
  const sent = [];
  const win = {
    location: { search: "?site=doordash.com", href: "" },
    history: { length: 1, back() {} },
    matchMedia: () => ({ matches: true, addEventListener() {}, addListener() {} }),
    requestAnimationFrame: (fn) => { fn(); return 1; },
    setInterval: (fn) => { intervals.push(fn); return intervals.length; }, clearInterval() {}, setTimeout, clearTimeout
  };
  const sandbox = {
    document, window: win, console: { log() {}, warn() {}, error() {}, info() {} },
    chrome: {
      runtime: {
        getURL: (p) => p,
        sendMessage: async (m) => {
          sent.push(m);
          if (onMessage) { const r = await onMessage(m); if (r !== undefined) return r; }
          if (m.type === "getBlockContext") return { ok: true, timerSeconds: 1, site: { domain: "doordash.com", label: "DoorDash" }, passDurationMinutes: 5, ...context };
          if (m.type === "grantPass") return { ok: true, destination: "https://doordash.com/" };
          return { ok: true };
        }
      },
      storage: { local: { get: async () => ({}), set: async () => {} }, onChanged: { addListener() {} } }
    },
    FitShieldI18n: { t: (k) => k, categoryName: (c) => c, countryName: (c) => c, ready: Promise.resolve(), getLanguage: () => "en", onChange() {} },
    FitShieldRecipes: { loadCatalog: async () => { throw new Error("no catalog"); } },
    sessionStorage: { getItem: () => null, setItem() {}, removeItem() {} },
    URLSearchParams, URL, Intl, Date, Math, JSON, Number, String, Array, Object, Set, Map, Promise, Error, RegExp, isNaN, parseInt, parseFloat,
    setTimeout, clearTimeout, setInterval: () => 0, clearInterval() {}, requestAnimationFrame: win.requestAnimationFrame,
    location: win.location, matchMedia: win.matchMedia
  };
  sandbox.self = sandbox; sandbox.globalThis = sandbox;
  vm.createContext(sandbox);
  vm.runInContext(read("warning.js"), sandbox, { filename: "warning.js" });
  await lazySettle();
  const finishPause = async () => { for (let i = 0; i < 5; i += 1) intervals.forEach((fn) => fn()); await lazySettle(); };
  return { $: (id) => document.getElementById(id), finishPause, win, sent };
}

// Defect W1 (warning.js grantPass L1049, renderPassOptions L1032): only the
// pressed option is disabled while its request is in flight. Pressing a second
// option (or Enter on another focused option) sends a second grantPass, so one
// decision can mint two passes and spend two of a limited daily allowance; the
// loser's navigation also races the winner's. Lane: ui-ux-engineer.
// Fix: disable every option (and Never mind) while any grant is pending.
test("block page: pressing a second pass option while the first grant is pending does not request a second pass", async () => {
  let release;
  const gate = new Promise((r) => { release = r; });
  const p = await renderWarning({}, async (m) => {
    if (m.type === "grantPass") { await gate; return { ok: true, destination: "https://doordash.com/" }; }
    return undefined;
  });
  await p.finishPause();
  await p.$("continue").click();
  const options = p.$("passOptions").children;
  assert.ok(options.length >= 2);
  options[0].click();
  options[1].click();
  await lazySettle();
  release();
  await lazySettle();
  const grants = p.sent.filter((m) => m.type === "grantPass");
  assert.equal(grants.length, 1, `${grants.length} grantPass requests for one decision`);
});

// Attack that holds: Continue cannot be used before the countdown ends.
test("block page: Continue before the countdown finishes opens nothing", async () => {
  const p = await renderWarning({ timerSeconds: 30 });
  assert.equal(p.$("continue").disabled, true);
  await p.$("continue").click();
  assert.equal(p.$("passOptions").children.length, 0, "pass chooser opened while locked");
});

// Attack that holds: the worker restarting during a grant leaves a retryable page.
test("block page: a grant that rejects re-enables the option and tells the user", async () => {
  const p = await renderWarning({}, async (m) => { if (m.type === "grantPass") throw new Error("Receiving end does not exist."); return undefined; });
  await p.finishPause();
  await p.$("continue").click();
  const options = p.$("passOptions").children;
  await options[0].click();
  await lazySettle();
  assert.equal(options[0].disabled, false, "stuck disabled after a failed grant");
  assert.notEqual(p.$("passNote").textContent, "", "no explanation");
  assert.equal(p.win.location.href, "", "navigated without a pass");
});
