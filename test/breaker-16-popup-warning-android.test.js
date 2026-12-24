"use strict";
/**
 * Breaker round 16: the popup, the block page and the Android WebView UI under
 * hostile bridge/worker behaviour.
 *
 * The REAL page scripts run on the repo's fake-DOM harnesses
 * (test/helpers/popup-dom.js, lazy-dom.js, android-page.js). Each test asserts
 * the CORRECT behaviour. A confirmed defect is marked
 * `{ todo: "breaker-16: <file:line> <what goes wrong>" }` so the suite stays
 * green until the owning lane fixes it (node:test then reports it as a todo;
 * when the fix lands the todo starts passing and the marker can be removed).
 * Tests without a marker are invariants that held.
 *
 * Deterministic: seeded PRNG (mulberry32), captured timers instead of waiting.
 */

// A scenario whose defect IS an unhandled rejection in the page cannot run inside
// node:test (the runner turns it into a process failure even for a todo), so it is
// run by a child copy of this file (B16_CHILD) that prints what the page showed.
const CHILD = process.env.B16_CHILD || "";
const test = CHILD ? () => {} : require("node:test");
const { spawnSync } = require("node:child_process");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");

const ROOT = path.join(__dirname, "..");
const EXT = path.join(ROOT, "extension");
const WEB = path.join(ROOT, "android", "app", "src", "main", "assets", "web");

const { buildDocument, srcPath, settle } = require("./helpers/popup-dom.js");
const { makeLazyDocument, settle: lazySettle } = require("./helpers/lazy-dom.js");
const { loadPage, makeStorage } = require("./helpers/android-page.js");

const read = (f) => fs.readFileSync(path.join(EXT, f), "utf8");
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
// The Android page leaves its 2 s poll un-awaited; a rejection there is asserted on
// inside collectRejections, and must not be reported against a later test.
process.on("unhandledRejection", () => {});
const NEVER = () => new Promise(() => {});

const SEED = 0x16b4ea;
function mulberry32(a) {
  return function () {
    a |= 0; a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

async function collectRejections(fn) {
  const seen = [];
  const on = (reason) => seen.push(String((reason && reason.message) || reason));
  process.on("unhandledRejection", on);
  let thrown = null;
  try { await fn(); } catch (e) { thrown = e; }
  try { await sleep(120); } finally { process.off("unhandledRejection", on); }
  if (thrown) throw thrown;
  return seen;
}

// ===========================================================================
// POPUP harness: controllable worker, storage and timers
// ===========================================================================

function renderPopup(store, { onMessage, hooks = {} }) {
  const dom = buildDocument(path.join(EXT, "popup.html"));
  const sent = [];
  const timers = [];
  const chrome = {
    runtime: {
      getURL: (p) => "chrome-extension://test/" + p,
      getManifest: () => ({ version: "0.55" }),
      sendMessage: async (message) => { sent.push(message); return onMessage(message); }
    },
    storage: {
      local: {
        get: async (keys) => {
          if (hooks.failGets) throw new Error("storage unavailable");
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
    isNaN, parseInt, parseFloat,
    setTimeout: (fn, ms) => { timers.push({ fn, ms }); return timers.length; },
    clearTimeout: () => {}, setInterval: () => 0, clearInterval: () => {},
    location: win.location, matchMedia: win.matchMedia
  };
  sandbox.self = sandbox; sandbox.globalThis = sandbox;
  const ctx = vm.createContext(sandbox);
  for (const file of ["browser-shim.js", "i18n.js", "fitshield-core.js", "popup.js"]) {
    vm.runInContext(read(file), ctx, { filename: file });
  }
  const flushTimers = async () => {
    const batch = timers.splice(0);
    batch.forEach((t) => { try { t.fn(); } catch (e) { /* page's problem */ } });
    await settle(60);
  };
  return { ...dom, sandbox, sent, store, hooks, flushTimers };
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
const okWorker = (state) => async (m) => (m.type === "getBlockState" ? (typeof state === "function" ? state() : state) : { ok: true });
const change = (el) => (el._listeners.change || []).forEach((fn) => fn({}));

// ---------------------------------------------------------------------------
// popup: a worker that never answers
// ---------------------------------------------------------------------------

test("popup: a worker that never answers getBlockState is eventually reported, not left blank and switched off", {
  todo: "breaker-16: extension/popup.js:1004-1022 loadState() awaits sendMessage with no timeout; a worker that hangs (not rejects) never reaches renderUnreachable(), so #status stays empty and the master switch reads its HTML default (OFF)"
}, async () => {
  const page = renderPopup({ enabled: true }, { onMessage: NEVER });
  await settle(100);
  await page.flushTimers();
  await settle(100);
  assert.ok(page.byId.get("status").textContent.trim().length > 0, "status empty while the worker is hung: user sees an OFF switch and no reason");
});

test("popup: quick add whose follow-up state read never answers does not leave the Add button disabled forever", {
  todo: "breaker-16: extension/popup.js:1060-1073,1139-1185 saveSettings() awaits loadState() (no timeout) inside quickAddSite, so quickAddBusy stays true and #quickAddButton stays disabled with no result sentence although the site was saved"
}, async () => {
  const store = { customSites: [] };
  let hang = false;
  const page = renderPopup(store, { onMessage: async (m) => { if (hang) return NEVER(); return m.type === "getBlockState" ? blockState() : { ok: true }; } });
  await settle(120);
  hang = true;
  page.byId.get("quickAddInput").value = "slow.example";
  page.byId.get("quickAddButton").click();
  await settle(100);
  await page.flushTimers();
  await settle(100);
  assert.equal(JSON.stringify((store.customSites || []).map((s) => s.domain)), '["slow.example"]', "premise: the write landed");
  assert.equal(page.byId.get("quickAddButton").disabled, false, "Add button locked forever");
  assert.ok(page.byId.get("quickAddResult").textContent.trim().length > 0, "no result sentence for a saved site");
});

// ---------------------------------------------------------------------------
// popup: malformed worker answers
// ---------------------------------------------------------------------------

test("popup: a bare {ok:true} worker answer renders with defaults and does not throw", async () => {
  const rej = await collectRejections(async () => {
    const page = renderPopup({}, { onMessage: async (m) => (m.type === "getBlockState" ? { ok: true } : { ok: true }) });
    await settle(150);
    assert.ok(page.byId.get("status").textContent.trim().length > 0);
  });
  assert.deepEqual(rej, []);
});

test("popup: a worker state with null / wrong-typed lists renders instead of throwing inside loadState", {
  todo: "breaker-16: extension/popup.js:923-944,978-981 updateUI() destructures defaults only for undefined; deliverySites/fastFoodSites/customSites === null (or a non-array), or a non-string scheduleStart/scheduleEnd with scheduleEnabled (formatScheduleText L228 start.split), make updateUI throw, so loadState() (documented 'Never rejects') rejects, the popup keeps its HTML defaults and nothing is announced"
}, async () => {
  const shapes = [
    { deliverySites: null }, { fastFoodSites: null }, { customSites: null },
    { deliverySites: "x" }, { customSites: {} }, { passes: "x" }, { passes: null },
    { scheduleEnabled: true, scheduleStart: 540, scheduleEnd: 1020 }, { scheduleEnabled: true, scheduleStart: null }
  ];
  const bad = [];
  for (const shape of shapes) {
    const rej = await collectRejections(async () => {
      const page = renderPopup({}, { onMessage: okWorker(blockState(shape)) });
      await settle(120);
      if (!page.byId.get("status").textContent.trim()) bad.push(`${JSON.stringify(shape)}: empty status`);
    });
    if (rej.length) bad.push(`${JSON.stringify(shape)}: ${rej[0]}`);
  }
  assert.deepEqual(bad, []);
});

test("popup: seeded fuzz of scalar fields in the worker state never throws and always states something", async () => {
  const rnd = mulberry32(SEED);
  const junk = [null, "", "abc", "9e999", -1, 0, 1e21, NaN, Infinity, [], {}, true, "x".repeat(10000), 8.64e15 + 1];
  const keys = ["enabled", "bypassUntil", "timerSeconds", "passDurationMinutes", "scheduleEnabled",
    "deliverySitesEnabled", "passDailyLimit", "passesLeftToday", "nextPassAt", "passLimitReason"];
  const failures = [];
  for (let i = 0; i < 25; i += 1) {
    const over = {};
    for (let k = 0; k < 3; k += 1) over[keys[Math.floor(rnd() * keys.length)]] = junk[Math.floor(rnd() * junk.length)];
    const rej = await collectRejections(async () => {
      const page = renderPopup({}, { onMessage: okWorker(blockState(over)) });
      await settle(80);
      if (!page.byId.get("status").textContent.trim()) failures.push(`seed ${SEED} #${i} ${JSON.stringify(over)}: empty status`);
    });
    if (rej.length) failures.push(`seed ${SEED} #${i} ${JSON.stringify(over)}: ${rej[0]}`);
  }
  assert.deepEqual(failures, []);
});

test("popup: a state response that arrives late does not overwrite a newer one", {
  todo: "breaker-16: extension/popup.js:1004-1018 loadState() applies every response in arrival order with no sequence check; two quick toggles whose getBlockState answers cross leave the switch showing the OLDER state while storage holds the newer"
}, async () => {
  const store = { enabled: true };
  const pending = [];
  const page = renderPopup(store, {
    onMessage: async (m) => {
      if (m.type !== "getBlockState") return { ok: true };
      if (pending.hold) return new Promise((resolve) => pending.push({ resolve, enabled: store.enabled }));
      return blockState({ enabled: store.enabled });
    }
  });
  await settle(120);
  pending.hold = true;
  const toggle = page.byId.get("toggle");
  toggle.checked = false; change(toggle); await settle(40);   // stores enabled:false, state read #1 in flight
  toggle.checked = true; change(toggle); await settle(40);    // stores enabled:true,  state read #2 in flight
  assert.equal(pending.length, 2, "premise: two reads in flight");
  pending[1].resolve(blockState({ enabled: true }));
  await settle(40);
  pending[0].resolve(blockState({ enabled: false }));          // the OLDER answer lands last
  await settle(60);
  assert.equal(store.enabled, true, "premise: storage holds ON");
  assert.equal(toggle.checked, true, "master switch shows OFF (stale) while storage holds ON");
});

// ---------------------------------------------------------------------------
// popup: rejected storage reads and writes
// ---------------------------------------------------------------------------

test("popup: a rejected storage READ on a friction edit is reported, not an unhandled rejection", {
  todo: "breaker-16: extension/popup.js:1240-1245 saveFrictionValues() calls chrome.storage.local.get with no try/catch (unlike saveSettings/reportSaveFailure); a rejected read makes the timer/pass-duration change handlers reject silently: nothing saved, control keeps the unsaved value, no sentence"
}, async () => {
  const store = {};
  const page = renderPopup(store, { onMessage: okWorker(blockState()) });
  await settle(120);
  page.hooks.failGets = true;
  const input = page.byId.get("timerSecondsInput");
  input.value = "120";
  const rej = await collectRejections(async () => { change(input); await settle(100); });
  assert.deepEqual(rej, [], "handler rejected");
  assert.ok(page.byId.get("quickAddResult").textContent.trim().length > 0, "failure not announced");
});

test("popup: quick add with a rejected storage read reports failure and unlocks the button", async () => {
  const page = renderPopup({}, { onMessage: okWorker(blockState()) });
  await settle(120);
  page.hooks.failGets = true;
  page.byId.get("quickAddInput").value = "readfail.example";
  const rej = await collectRejections(async () => { page.byId.get("quickAddButton").click(); await settle(100); });
  assert.deepEqual(rej, []);
  assert.equal(page.byId.get("quickAddButton").disabled, false);
  assert.match(page.byId.get("quickAddResult").className, /\berror\b/);
});

test("popup: a rejected write on the live sliders announces once the control is released", async () => {
  const page = renderPopup({}, { onMessage: okWorker(blockState()), hooks: { failSets: true } });
  await settle(120);
  const slider = page.byId.get("timerSlider");
  slider.value = "200";
  const rej = await collectRejections(async () => { (slider._listeners.input || []).forEach((fn) => fn({})); await settle(100); });
  assert.deepEqual(rej, []);
  assert.ok(page.byId.get("quickAddResult").textContent.trim().length > 0);
});

// ---------------------------------------------------------------------------
// popup: hostile quick-add input and hostile stored values
// ---------------------------------------------------------------------------

test("popup quick add: scheme and control-character input never reaches storage as a site", async () => {
  const hostile = ["javascript:alert(1)", "data:text/html,<script>1</script>", "file:///etc/passwd", "   ", "\u202eevil.com",
    "a b.com", "http://", "..", "-.com", "a".repeat(300) + ".com", "x\u0000y.com", "chrome://settings", "about:blank"];
  const wrote = [];
  for (const input of hostile) {
    const store = { customSites: [] };
    const page = renderPopup(store, { onMessage: okWorker(blockState()) });
    await settle(60);
    page.byId.get("quickAddInput").value = input;
    await collectRejections(async () => { page.byId.get("quickAddButton").click(); await settle(60); });
    if ((store.customSites || []).length) wrote.push(`${JSON.stringify(input)} -> ${JSON.stringify(store.customSites)}`);
  }
  assert.deepEqual(wrote, []);
});

test("popup quick add: a 1 MB input is refused quickly and nothing is written", async () => {
  const store = { customSites: [] };
  const page = renderPopup(store, { onMessage: okWorker(blockState()) });
  await settle(60);
  page.byId.get("quickAddInput").value = "a".repeat(1 << 20) + ".com";
  const t0 = Date.now();
  await collectRejections(async () => { page.byId.get("quickAddButton").click(); await settle(60); });
  assert.ok(Date.now() - t0 < 3000, "pathological slowness on a long input");
  assert.equal((store.customSites || []).length, 0);
});

test("popup quick add: userinfo in a pasted URL blocks the host the browser would actually visit", async () => {
  const store = { customSites: [] };
  const page = renderPopup(store, { onMessage: okWorker(blockState()) });
  await settle(60);
  page.byId.get("quickAddInput").value = "https://doordash.com@victim.example:8443/path?x=1";
  await collectRejections(async () => { page.byId.get("quickAddButton").click(); await settle(60); });
  const domains = (store.customSites || []).map((s) => s.domain);
  assert.ok(!domains.includes("doordash.com"), `userinfo taken for the host: ${JSON.stringify(domains)}`);
});

test("popup quick add: non-array / huge stored customSites does not crash and 600 stored sites are capped", async () => {
  for (const bad of ["not an array", { 0: 1 }, 42, null]) {
    const store = { customSites: bad };
    const page = renderPopup(store, { onMessage: okWorker(blockState()) });
    await settle(60);
    page.byId.get("quickAddInput").value = "fine.example";
    const rej = await collectRejections(async () => { page.byId.get("quickAddButton").click(); await settle(80); });
    assert.deepEqual(rej, [], `stored ${JSON.stringify(bad)}`);
    assert.equal(JSON.stringify(store.customSites.map((s) => s.domain)), '["fine.example"]');
  }
  const many = Array.from({ length: 5000 }, (_, i) => ({ domain: `s${i}.example`, enabled: true }));
  const store = { customSites: many };
  const page = renderPopup(store, { onMessage: okWorker(blockState()) });
  await settle(60);
  page.byId.get("quickAddInput").value = "overflow.example";
  await collectRejections(async () => { page.byId.get("quickAddButton").click(); await settle(80); });
  assert.ok(!(store.customSites || []).some((s) => s.domain === "overflow.example"), "added past the cap");
});

// ---------------------------------------------------------------------------
// popup: double presses and another context changing state
// ---------------------------------------------------------------------------

test("popup: pressing 'Cancel that' twice quickly revokes once", async () => {
  const exp = Date.now() + 30 * 60000;
  const pass = { id: "p", preset: "all30", scope: "all", target: "", createdAt: Date.now(), expiresAt: exp };
  let release;
  const gate = new Promise((r) => { release = r; });
  const page = renderPopup({ passes: [pass] }, {
    onMessage: async (m) => {
      if (m.type === "getBlockState") return blockState({ passes: [pass], bypassUntil: exp });
      if (m.type === "revokeAllPasses") { await gate; return { ok: true }; }
      return { ok: true };
    }
  });
  await settle(150);
  const btn = page.find("endPass");
  assert.ok(btn && btn.hidden === false, "premise: visible");
  btn.click();
  if (!btn.disabled) btn.click(); // a real browser drops clicks on a disabled button
  await settle(30);
  release();
  await settle(80);
  assert.equal(page.sent.filter((m) => m.type === "revokeAllPasses").length, 1);
});

test("popup quick add pressed twice quickly adds the site once and keeps a site another context added", async () => {
  const store = { customSites: [{ domain: "alpha.example", enabled: true }] };
  const page = renderPopup(store, { onMessage: okWorker(blockState()) });
  await settle(100);
  store.customSites = [{ domain: "alpha.example", enabled: true }, { domain: "beta.example", enabled: true }]; // other context
  page.byId.get("quickAddInput").value = "gamma.example";
  page.byId.get("quickAddButton").click();
  page.byId.get("quickAddButton").click();
  await settle(150);
  const domains = store.customSites.map((s) => s.domain).sort();
  assert.equal(JSON.stringify(domains), JSON.stringify(["alpha.example", "beta.example", "gamma.example"]));
});

test("popup opened over state changed elsewhere writes only the key the user touched", async () => {
  const store = { enabled: true, customSitesEnabled: true, timerSeconds: 60 };
  const page = renderPopup(store, { onMessage: okWorker(() => blockState({ enabled: store.enabled })) });
  await settle(120);
  store.enabled = false;                       // another context turned blocking off
  const el = page.byId.get("deliverySitesEnabled");
  el.checked = false; change(el); await settle(80);
  assert.equal(store.enabled, false, "a stale popup resurrected the master switch");
  assert.equal(store.deliverySitesEnabled, false);
});

// ===========================================================================
// BLOCK PAGE (warning.js)
// ===========================================================================

async function renderWarning({ search = "?site=doordash.com", context = {}, onMessage, withPageshow = true } = {}) {
  const document = makeLazyDocument(read("warning.html"));
  const intervals = [];
  const timeouts = [];
  const sent = [];
  const listeners = {};
  const win = {
    location: { search, href: "" },
    history: { length: 1, back() {} },
    matchMedia: () => ({ matches: true, addEventListener() {}, addListener() {} }),
    requestAnimationFrame: (fn) => { fn(); return 1; },
    setInterval: (fn) => { intervals.push(fn); return intervals.length; }, clearInterval() {},
    setTimeout: (fn, ms) => { timeouts.push({ fn, ms }); return timeouts.length; }, clearTimeout() {}
  };
  if (withPageshow) win.addEventListener = (t, fn) => { (listeners[t] = listeners[t] || []).push(fn); };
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
    setTimeout: win.setTimeout, clearTimeout() {}, setInterval: () => 0, clearInterval() {}, requestAnimationFrame: win.requestAnimationFrame,
    location: win.location, matchMedia: win.matchMedia
  };
  sandbox.self = sandbox; sandbox.globalThis = sandbox;
  vm.createContext(sandbox);
  vm.runInContext(read("warning.js"), sandbox, { filename: "warning.js" });
  await lazySettle();
  const finishPause = async () => { for (let i = 0; i < 1100; i += 1) { intervals.forEach((fn) => fn()); if (i % 100 === 99) await lazySettle(); } await lazySettle(); };
  const flushTimeouts = async () => { const b = timeouts.splice(0); b.forEach((t) => { try { t.fn(); } catch (e) { /* page */ } }); await lazySettle(); };
  return { $: (id) => document.getElementById(id), finishPause, flushTimeouts, win, sent, listeners };
}

test("block page: a worker that never answers getBlockContext still shows a countdown (fail toward friction)", {
  todo: "breaker-16: extension/warning.js:1361 initialize() awaits send('getBlockContext') with no timeout; a worker that hangs (not rejects) never reaches fallbackTimerSeconds()/renderStaticText()/startTimer(), so the page shows no countdown, no copy, and Continue is never offered"
}, async () => {
  const p = await renderWarning({ onMessage: (m) => (m.type === "getBlockContext" ? NEVER() : undefined) });
  await p.flushTimeouts();
  await lazySettle();
  assert.ok(String(p.$("timer").textContent).trim().length > 0, "no countdown rendered");
});

test("block page: a worker that rejects getBlockContext counts down from a non-zero fallback", async () => {
  const p = await renderWarning({ onMessage: (m) => { if (m.type === "getBlockContext") throw new Error("Receiving end does not exist."); } });
  assert.ok(Number(p.$("timer").textContent) >= 10, `fallback ${p.$("timer").textContent}`);
  assert.equal(p.$("continue").disabled, true);
});

test("block page: a negative or non-finite timerSeconds from the worker does not unlock Continue instantly", {
  todo: "breaker-16: extension/warning.js:1370 state.secondsLeft = Number(context.timerSeconds) || 60 keeps a negative number (only 0/NaN fall back), then startTimer() (L301-304) sees secondsLeft <= 0 and unlock()s at once: a malformed worker answer is zero friction. block.js pauseSeconds() already fails closed for the same input on Android"
}, async () => {
  const bad = [];
  for (const timerSeconds of [-5, -1, "-30"]) {
    const p = await renderWarning({ context: { timerSeconds } });
    if (p.$("continue").disabled === false) bad.push(JSON.stringify(timerSeconds));
  }
  assert.deepEqual(bad, [], "Continue available with no pause for: " + bad.join(", "));
});

test("block page: hostile or malformed ?site= and ?preview= values neither throw nor skip the pause", async () => {
  const long = "a".repeat(200000);
  const queries = [
    "", "?", "?site=", "?site=%E0%A4%A", "?site=javascript:alert(1)", "?site=data:text/html,<script>1</script>",
    "?site=" + encodeURIComponent("<img src=x onerror=alert(1)>"), "?site=" + encodeURIComponent(long),
    "?site=%F0%9F%8D%94.example&site=second.example", "?site=\u202eevil.com", "?preview=1&site=doordash.com", "?__proto__[x]=1&site=a.com"
  ];
  const problems = [];
  for (const search of queries) {
    const rej = await collectRejections(async () => {
      const p = await renderWarning({ search, context: { timerSeconds: 30 } });
      if (p.$("continue").disabled !== true) problems.push(`${search.slice(0, 40)}: Continue open at t=0`);
      if (p.win.location.href !== "") problems.push(`${search.slice(0, 40)}: navigated to ${p.win.location.href}`);
    });
    if (rej.length) problems.push(`${search.slice(0, 40)}: ${rej[0]}`);
  }
  assert.deepEqual(problems, []);
});

test("block page: a stale surface token sends the user back to the site, not to a dead end", async () => {
  const p = await renderWarning({ onMessage: (m) => (m.type === "grantPass" ? { ok: false, reason: "staleSurface" } : undefined) });
  await p.finishPause();
  await p.$("continue").click();
  await p.$("passOptions").children[0].click();
  await lazySettle();
  assert.equal(p.win.location.href, "https://doordash.com/");
});

test("block page: a stale surface answer with no known site re-enables the options with an explanation", async () => {
  const p = await renderWarning({
    context: { site: null },
    onMessage: (m) => (m.type === "grantPass" ? { ok: false, reason: "staleSurface" } : undefined)
  });
  await p.finishPause();
  await p.$("continue").click();
  const options = p.$("passOptions").children;
  assert.ok(options.length > 0);
  await options[0].click();
  await lazySettle();
  assert.equal(options[0].disabled, false);
  assert.notEqual(p.$("passNote").textContent, "");
  assert.equal(p.win.location.href, "");
});

test("block page: exhausted daily limit locks every option, keeps Never mind, and never navigates", async () => {
  const at = Date.now() + 3600000;
  const p = await renderWarning({
    onMessage: (m) => (m.type === "grantPass"
      ? { ok: false, reason: "daily-limit", passesLeftToday: 0, nextPassAt: at, resetsAt: at } : undefined)
  });
  await p.finishPause();
  await p.$("continue").click();
  const options = p.$("passOptions").children;
  await options[0].click();
  await lazySettle();
  assert.ok(Array.from(p.$("passOptions").children).every((b) => b.disabled), "an option is still pressable");
  assert.equal(p.$("passCancel").disabled, false);
  assert.equal(p.win.location.href, "");
  assert.equal(p.sent.filter((m) => m.type === "grantPass").length, 1);
  assert.equal(p.$("continue").disabled, true, "Continue must stay locked while the limit stands");
});

test("block page: an insane nextPassAt (device clock in the far future) is not rendered as 'Invalid Date'", {
  todo: "breaker-16: extension/warning.js:330 formatClock() does new Date(Number(ms)).toLocaleTimeString() with no range check; nextPassAt beyond +/-8.64e15 ms (a device clock set to year 275760, plus the cooldown) renders 'Next pass available at Invalid Date.' / 'More are available at Invalid Date.'. popup.js:905 renderPassLimitLine has the same shape"
}, async () => {
  const p = await renderWarning({
    onMessage: (m) => (m.type === "grantPass" ? { ok: false, reason: "cooldown", passesLeftToday: null, nextPassAt: 8.64e15 + 3600000 } : undefined)
  });
  await p.finishPause();
  await p.$("continue").click();
  await p.$("passOptions").children[0].click();
  await lazySettle();
  assert.doesNotMatch(p.$("passNote").textContent, /Invalid/i, `note: "${p.$("passNote").textContent}"`);
});

test("block page: clockError and a malformed grant answer leave a retryable page, never a navigation", async () => {
  for (const answer of [{ ok: false, reason: "clockError" }, null, "garbage", { ok: false }, { ok: false, reason: 42 }, []]) {
    const q = await renderWarning({ onMessage: async (m) => { if (m.type === "grantPass") return answer === null ? null : answer; return undefined; } });
    await q.finishPause();
    await q.$("continue").click();
    const options = q.$("passOptions").children;
    await options[0].click();
    await lazySettle();
    assert.equal(q.win.location.href, "", `navigated for ${JSON.stringify(answer)}`);
    assert.equal(options[0].disabled, false, `stuck for ${JSON.stringify(answer)}`);
  }
});

test("block page: Continue pressed twice opens one chooser", async () => {
  const p = await renderWarning();
  await p.finishPause();
  await p.$("continue").click();
  const first = p.$("passOptions").children.length;
  await p.$("continue").click();
  assert.equal(p.$("passOptions").children.length, first);
});

test("block page: a bfcache restore while a grant is frozen mid-flight re-enables the chooser", async () => {
  const p = await renderWarning({ onMessage: (m) => (m.type === "grantPass" ? NEVER() : undefined) });
  await p.finishPause();
  await p.$("continue").click();
  p.$("passOptions").children[0].click();
  await lazySettle();
  assert.ok(Array.from(p.$("passOptions").children).every((b) => b.disabled), "premise: frozen mid-grant");
  assert.ok(p.listeners.pageshow && p.listeners.pageshow.length, "no pageshow listener");
  p.listeners.pageshow.forEach((fn) => fn({ persisted: true }));
  await lazySettle();
  assert.ok(Array.from(p.$("passOptions").children).some((b) => !b.disabled), "chooser still dead after bfcache restore");
  assert.equal(p.$("passCancel").disabled, false);
});

test("block page: a non-persisted pageshow does not reset a grant that is genuinely in flight", async () => {
  const p = await renderWarning({ onMessage: (m) => (m.type === "grantPass" ? NEVER() : undefined) });
  await p.finishPause();
  await p.$("continue").click();
  p.$("passOptions").children[0].click();
  await lazySettle();
  p.listeners.pageshow.forEach((fn) => fn({ persisted: false }));
  p.$("passOptions").children[1].click();
  await lazySettle();
  assert.equal(p.sent.filter((m) => m.type === "grantPass").length, 1);
});

// ===========================================================================
// ANDROID WebView UI through android-shim.js
// ===========================================================================

// A bridge the real shim runs against. Every method can be replaced, removed or
// made to throw/return garbage per test.
function makeBridge(over = {}) {
  const kv = { ...(over.kv || {}) };
  const bridge = {
    storageGet: (k) => (k in kv ? kv[k] : null),
    storageSet: (k, v) => { kv[k] = v; return JSON.stringify({ ok: true }); },
    storageRemove: (k) => { delete kv[k]; },
    storageKeys: () => JSON.stringify(Object.keys(kv)),
    storageClear: () => { Object.keys(kv).forEach((k) => delete kv[k]); },
    getVersion: () => "1.0",
    getUiLanguage: () => "en",
    accessibilityEnabled: () => true,
    appPackageCount: () => 10,
    blockableApps: () => "[]",
    overlayEnabled: () => true,
    ...over.methods
  };
  Object.keys(over.methods || {}).forEach((k) => { if (over.methods[k] === undefined) delete bridge[k]; });
  return { bridge, kv };
}

function loadShim(bridge) {
  const sb = { Android: bridge, console, Promise, JSON, Object, Array, Number, String, Math, Error, isFinite, fetch: async () => ({ json: async () => ({}) }) };
  sb.self = sb; sb.globalThis = sb;
  vm.createContext(sb);
  vm.runInContext(fs.readFileSync(path.join(WEB, "android-shim.js"), "utf8"), sb, { filename: "android-shim.js" });
  return sb.fitshield;
}

test("android shim: read methods return a promise even when the bridge throws (Promise-based contract)", {
  todo: "breaker-16: android/web-src/android-shim.js:41-43,101-130,264,290 readKey/storageGet/blocking.isEnabled/appBlocking.packageCount call the bridge outside any try/catch and outside a promise, so a throwing Android method throws SYNCHRONOUSLY out of fitshield.storage.get() etc. (only writes via callNative and a few helpers are guarded). Callers that .catch() a returned promise (app.js renderAppList storage read, theme getMode) never see it"
}, async () => {
  const boom = () => { throw new Error("bridge dead"); };
  const fs_ = loadShim(makeBridge({ methods: { storageGet: boom, storageGetMany: undefined, appPackageCount: boom, accessibilityEnabled: boom } }).bridge);
  const calls = {
    "storage.get": () => fs_.storage.get(["a"]),
    "blocking.isEnabled": () => fs_.blocking.isEnabled(),
    "appBlocking.packageCount": () => fs_.appBlocking.packageCount(),
    "appBlocking.accessibilityEnabled": () => fs_.appBlocking.accessibilityEnabled()
  };
  const syncThrow = [];
  for (const [name, fn] of Object.entries(calls)) {
    try { const r = fn(); if (r && r.catch) r.catch(() => {}); } catch (e) { syncThrow.push(name); }
  }
  assert.deepEqual(syncThrow, [], "threw synchronously instead of returning a (rejected or fallback) promise");
});

test("android shim: garbage bridge payloads read as absent / empty and never throw", async () => {
  const rnd = mulberry32(SEED + 1);
  const garbage = ["", "{", "undefined", "[1,2", "\u0000", "{\"a\":", "{{{{", "[]]", "0x", "NaN", "true false", "x".repeat(100000), undefined, null];
  const problems = [];
  for (let i = 0; i < 40; i += 1) {
    const g = garbage[Math.floor(rnd() * garbage.length)];
    const f = loadShim(makeBridge({ methods: { storageGet: () => g, storageGetMany: () => g, storageKeys: () => g, blockableApps: () => g, getVersion: () => g } }).bridge);
    try {
      await f.storage.get(["a", "b"]);
      await f.storage.get(null);
      await f.theme.getMode();
      await f.blocking.isEnabled();
      await f.appBlocking.list(); // wrong-typed answers are covered by the list() todo below
    } catch (e) {
      problems.push(`seed ${SEED + 1} #${i} garbage ${JSON.stringify(String(g)).slice(0, 30)}: ${e.message}`);
    }
  }
  assert.deepEqual(problems, []);
});

test("android shim: storageKeys answering valid JSON that is not an array does not reject storage.get(null)", {
  todo: "breaker-16: android/web-src/android-shim.js:92-98,107-108 allKeys() returns JSON.parse(A.storageKeys()) unchecked; '17', '{}' or '\"x\"' make storage.get(null) throw 'keys.forEach is not a function' (readMany) and a 'null' payload throws on list.forEach, so a misbehaving bridge takes down every caller that reads all keys (export/reset paths)"
}, async () => {
  const bad = [];
  for (const raw of ["17", "{}", "\"x\"", "null", "true"]) {
    const f = loadShim(makeBridge({ methods: { storageKeys: () => raw } }).bridge);
    try { await f.storage.get(null); } catch (e) { bad.push(raw + ": " + e.message); }
  }
  assert.deepEqual(bad, []);
});

test("android shim: blockableApps answering valid JSON that is not an array resolves an empty list", {
  todo: "breaker-16: android/web-src/android-shim.js:265 appBlocking.list() returns JSON.parse(...) unchecked, so valid-but-wrong JSON ('{}', '5', '\"x\"', 'null') resolves a non-array; callers must each re-guard (app.js does, a future caller will not)"
}, async () => {
  const bad = [];
  for (const raw of ["{}", "5", "\"x\"", "null", "{\"apps\":[]}"]) {
    const f = loadShim(makeBridge({ methods: { blockableApps: () => raw } }).bridge);
    const list = await f.appBlocking.list();
    if (!Array.isArray(list)) bad.push(raw);
  }
  assert.deepEqual(bad, []);
});

test("android shim: a missing bridge method never throws (older APK shell)", async () => {
  const f = loadShim(makeBridge({ methods: { storageGetMany: undefined, storageSetChecked: undefined, blockableApps: undefined,
    appPackageCount: undefined, accessibilityEnabled: undefined, overlayEnabled: undefined, sdkInt: undefined, installedFromPlayStore: undefined,
    openAccessibilitySettings: undefined, setKeepAlive: undefined, exportSettings: undefined, importSettings: undefined } }).bridge);
  await f.appBlocking.accessibilityEnabled();
  await f.appBlocking.sdkInt();
  await f.appBlocking.installedFromPlayStore();
  await f.appBlocking.packageCount();
  await f.appBlocking.list();
  await f.appBlocking.openSettings();
  await f.appBlocking.setKeepAlive(true);
  await f.importExport.export();
  await f.importExport.import();
  await f.storage.set({ a: 1 });
});

test("android shim: a native write failure rejects with its reason, and a thrown bridge write is bridge_error", async () => {
  const f = loadShim(makeBridge({ methods: { storageSet: () => JSON.stringify({ ok: false, reason: "disk_full", action: "storageSet" }) } }).bridge);
  await assert.rejects(f.storage.set({ a: 1 }), (e) => e.reason === "disk_full");
  const g = loadShim(makeBridge({ methods: { storageSet: () => { throw new Error("x"); } } }).bridge);
  await assert.rejects(g.storage.set({ a: 1 }), (e) => e.reason === "bridge_error");
});

test("android shim: storage.set with a prototype-pollution key does not pollute Object.prototype", async () => {
  const f = loadShim(makeBridge().bridge);
  await f.storage.set(JSON.parse('{"__proto__": {"polluted": true}, "constructor": {"x": 1}}'));
  const out = await f.storage.get(["__proto__", "constructor", "polluted"]);
  assert.equal({}.polluted, undefined);
  assert.equal(out.polluted, undefined);
});

// ---- app.js on top of the shim ---------------------------------------------

async function bootApp(methodOver = {}, kv = {}) {
  const { bridge } = makeBridge({ kv: Object.fromEntries(Object.entries({ androidWelcomed: true, ...kv }).map(([k, v]) => [k, JSON.stringify(v)])), methods: methodOver });
  const page = loadPage({ html: "index.html", scripts: [], android: bridge, fitshield: undefined });
  vm.runInContext(fs.readFileSync(path.join(WEB, "android-shim.js"), "utf8"), page.sb, { filename: "android-shim.js" });
  page.sb.fitshield = page.sb.fitshield; // set by the shim on `self`
  for (const f of ["languages.js", "theme.js", "app.js"]) vm.runInContext(fs.readFileSync(path.join(WEB, f), "utf8"), page.sb, { filename: f });
  await page.settle();
  return { page, bridge };
}

test("android app: an isEnabled read that throws still leaves the headline saying something", {
  todo: "breaker-16: android/app/src/main/assets/web/app.js:200 renderStatus() awaits fs.blocking.isEnabled() outside its try/catch (only accessibilityEnabled is guarded); a throwing bridge makes every 2 s poll reject (unhandled) and #statusText is never written, so the dashboard keeps its loading placeholder instead of an error"
}, async () => {
  const child = spawnSync(process.execPath, [__filename], { env: { ...process.env, B16_CHILD: "status" }, encoding: "utf8", timeout: 60000 });
  const out = JSON.parse((child.stdout.match(/B16RESULT (.*)/) || [, "null"])[1]);
  assert.ok(out, "child scenario did not report: " + child.stderr.slice(0, 300));
  assert.ok(out.statusText.trim().length > 0 && !/^\.+$/.test(out.statusText.trim()), "statusText blank: " + JSON.stringify(out.statusText));
  assert.equal(out.rejections, 0, out.rejections + " unhandled rejection(s) from the 2 s poll / start()");
});

test("android app: a huge app list renders 60 rows and a truthful 'Showing 60 of N' line", async () => {
  const apps = Array.from({ length: 20000 }, (_, i) => ({ brandId: `b${i}`, displayName: `App ${i}`, packageName: `p.${i}` }));
  const t0 = Date.now();
  const { page } = await bootApp({ blockableApps: () => JSON.stringify(apps) });
  assert.ok(Date.now() - t0 < 8000, "render of 20000 apps too slow");
  const rows = page.$("appList").children;
  assert.equal(rows.filter((r) => r.querySelector && r.querySelector("button")).length, 60);
});

test("android app: app list entries that are null or lack names do not blank the whole list", {
  todo: "breaker-16: android/app/src/main/assets/web/app.js:1032-1040 renderAppList() sorts with a.displayName on every entry; one null/primitive entry in the bridge's JSON throws a TypeError outside the try/catch, so the whole list (and its retry affordance) is never drawn"
}, async () => {
  const apps = [null, 5, { brandId: "ok", displayName: "Good App" }, "str"];
  const rej = await collectRejections(async () => {
    const { page } = await bootApp({ blockableApps: () => JSON.stringify(apps) });
    const text = page.$("appList").children.map((r) => r.textContent).join("|");
    assert.match(text, /Good App/, `list shows: ${text}`);
  });
  assert.deepEqual(rej, []);
});

test("android app: rapid master-switch taps end in the parity of the taps and never throw", async () => {
  const { page, bridge } = await bootApp({}, { appBlockingEnabled: true });
  const rej = await collectRejections(async () => {
    for (let i = 0; i < 7; i += 1) page.$("toggle").dispatch("click");
    await page.settle(30);
  });
  assert.deepEqual(rej, []);
  const raw = bridge.storageGet("appBlockingEnabled");
  assert.equal(String(raw).replace(/"/g, ""), "false", "7 taps from ON must end OFF; got " + raw);
});

test("android app: rapid taps on one app pill write each state in order and finish consistent", async () => {
  const apps = [{ brandId: "alpha", displayName: "Alpha" }, { brandId: "beta", displayName: "Beta" }];
  const { page, bridge } = await bootApp({ blockableApps: () => JSON.stringify(apps) });
  const pill = () => page.$("appList").querySelectorAll("button[data-brand]").find((b) => b.dataset.brand === "alpha");
  for (let i = 0; i < 5; i += 1) { pill().dispatch("click"); await page.settle(6); }
  const stored = JSON.parse(bridge.storageGet("appAllowBrands") || "[]");
  assert.equal(JSON.stringify(stored), JSON.stringify(["alpha"]), "5 taps from blocked => allowed");
  assert.equal(pill().getAttribute("aria-pressed"), "false");
});

// ---- block.js ---------------------------------------------------------------

async function bootBlock({ getInfo, unlock } = {}) {
  const calls = [];
  const page = loadPage({
    html: "block.html",
    scripts: ["theme.js", "block.js"],
    fitshield: { storage: makeStorage(), stats: { get: async () => ({ blockedVisits: 0 }) }, recipes: { load: async () => null }, tabs: { create() {} } },
    androidBlock: {
      getInfo: getInfo || (() => JSON.stringify({ displayName: "Foodly", category: "delivery", timerSeconds: 0, unlockMinutes: 5 })),
      leave: () => calls.push("leave"),
      unlock: (m) => { calls.push("unlock:" + m); return unlock ? unlock(m) : JSON.stringify({ ok: true }); },
      openFitShield: () => calls.push("openFs")
    }
  });
  await page.settle();
  page.calls = calls;
  return page;
}

test("android block screen: getInfo returning null, garbage or throwing fails closed to the default pause", async () => {
  const bad = [];
  for (const getInfo of [() => null, () => "", () => "{", () => "[]", () => "42", () => { throw new Error("dead"); }, () => "\"str\"", () => undefined]) {
    const rej = await collectRejections(async () => {
      const p = await bootBlock({ getInfo });
      if (p.$("openAnyway").disabled !== true) bad.push(String(getInfo).slice(0, 30) + ": open button live at t=0");
    });
    if (rej.length) bad.push(String(getInfo).slice(0, 30) + ": " + rej[0]);
  }
  assert.deepEqual(bad, []);
});

test("android block screen: a negative, text or infinite timerSeconds is a 60 s pause, not none", async () => {
  const bad = [];
  for (const timerSeconds of [-1, "abc", null, "Infinity", {}]) {
    const p = await bootBlock({ getInfo: () => JSON.stringify({ displayName: "Foodly", category: "delivery", timerSeconds, unlockMinutes: 5 }) });
    if (p.$("openAnyway").disabled !== true) bad.push(JSON.stringify(timerSeconds));
  }
  assert.deepEqual(bad, []);
});

test("android block screen: an empty-string or blank timerSeconds is an unreadable setting, so the pause is the default, not zero", {
  todo: "breaker-16: android/app/src/main/assets/web/block.js:38-42 pauseSeconds() takes Number(meta.timerSeconds) and accepts n >= 0; Number('') === 0 and Number('  ') === 0 and Number([]) === 0, so a blank value (not null) from getInfo means NO pause although the comment above it says 'friction fails closed, so an unreadable setting never means no pause'. Kotlin sends an Int today, so this is a latent hole, not a live one"
}, async () => {
  const bad = [];
  for (const timerSeconds of ["", "  ", []]) {
    const p = await bootBlock({ getInfo: () => JSON.stringify({ displayName: "Foodly", category: "delivery", timerSeconds, unlockMinutes: 5 }) });
    if (p.$("openAnyway").disabled !== true) bad.push(JSON.stringify(timerSeconds));
  }
  assert.deepEqual(bad, []);
});

test("android block screen: a pure cooldown (no daily limit) is not described as 'today's passes are used up'", {
  todo: "breaker-16: android/app/src/main/assets/web/block.js:311-314 applyInfoLimit() decides the reason with Number(meta.passesLeftToday) === 0, but BlockActivity.kt:205,280-283 sends passesLeftToday = JSONObject.NULL when no daily limit is set, and Number(null) === 0: a cooldown-only user is told 'You've used today's passes. More are available at ...' instead of 'Next pass available at ...'"
}, async () => {
  const at = Date.now() + 20 * 60000;
  const p = await bootBlock({ getInfo: () => JSON.stringify({ displayName: "Foodly", category: "delivery", timerSeconds: 0, unlockMinutes: 5, passesLeftToday: null, nextPassAt: at }) });
  const msg = p.$("passLimitMsg").textContent;
  assert.ok(msg.length > 0, "premise: a refusal is shown");
  assert.doesNotMatch(msg, /today.s passes/i, `cooldown described as daily limit: "${msg}"`);
});

test("android block screen: one tap spends one pass even when native answers slowly and the user hammers the button", async () => {
  const p = await bootBlock({ unlock: () => JSON.stringify({ ok: true }) });
  for (let i = 0; i < 6; i += 1) p.$("openAnyway").dispatch("click");
  await p.settle();
  assert.equal(p.calls.filter((c) => c.startsWith("unlock:")).length, 1);
});

test("android block screen: a throwing or garbage unlock answer re-enables the button and says so, and a refusal locks it", async () => {
  const thrown = await bootBlock({ unlock: () => { throw new Error("native"); } });
  thrown.$("openAnyway").dispatch("click"); await thrown.settle();
  assert.equal(thrown.$("openAnyway").disabled, false);
  assert.notEqual(thrown.$("passLimitMsg").textContent, "");

  const refused = await bootBlock({ unlock: () => JSON.stringify({ ok: false, reason: "cooldown", nextPassAt: Date.now() + 600000 }) });
  refused.$("openAnyway").dispatch("click"); await refused.settle();
  assert.equal(refused.$("openAnyway").disabled, true);
  refused.$("openAnyway").dispatch("click"); await refused.settle();
  assert.equal(refused.calls.filter((c) => c.startsWith("unlock:")).length, 1, "a locked button reached native again");
});

test("android block screen: a huge or hostile displayName renders as text only", async () => {
  const name = "<img src=x onerror=alert(1)>" + "N".repeat(100000);
  const rej = await collectRejections(async () => {
    const p = await bootBlock({ getInfo: () => JSON.stringify({ displayName: name, category: "delivery", timerSeconds: 0, unlockMinutes: 5 }) });
    assert.ok(!/<img/i.test(String(p.$("title").innerHTML || "")), "markup interpreted");
  });
  assert.deepEqual(rej, []);
});

if (CHILD === "status") {
  let rejections = 0;
  process.removeAllListeners("unhandledRejection");
  process.on("unhandledRejection", () => { rejections += 1; });
  (async () => {
    const { page } = await bootApp({ storageGet: (k) => { if (k === "appBlockingEnabled") throw new Error("bridge dead"); return null; }, storageGetMany: undefined });
    await page.advance(2100);
    await sleep(100);
    console.log("B16RESULT " + JSON.stringify({ statusText: page.$("statusText").textContent, rejections }));
    process.exit(0);
  })();
}
