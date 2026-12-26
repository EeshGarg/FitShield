"use strict";
/**
 * breaker-33: two Settings tabs on one profile, and hostile pass-limit input.
 *
 * Each tab is the real settings.html + scripts in its own vm, sharing one
 * storage object. A write from either tab is delivered to every tab's
 * storage.onChanged listeners (as the browser does), after a configurable
 * storage latency so two read-modify-write handlers can interleave.
 *
 * `todo` tests reproduce a defect on current code; the rest are guards.
 */
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const vm = require("node:vm");

const build = require("../build.js");
const { srcPath, buildDocument } = require("./helpers/settings-dom.js");
const { emulateAddCustomSite } = require("./helpers/add-custom-site.js");

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function waitFor(pred, ms = 5000) {
  const t0 = Date.now();
  while (Date.now() - t0 < ms) { if (pred()) return true; await sleep(5); }
  return false;
}

function makeProfile(initial, { latency = 0 } = {}) {
  const store = { uiLanguage: "en", ...initial };
  const queue = { tail: Promise.resolve() };
  const tabs = [];
  const emit = (changes) => tabs.forEach((tab) => tab.listeners.forEach((fn) => fn(changes, "local")));
  return { store, tabs, emit, latency, queue };
}

function openTab(profile, workerState) {
  const doc = buildDocument(srcPath("settings.html"));
  const listeners = [];
  const sent = [];
  const chrome = {
    runtime: {
      getURL: (p) => "chrome-extension://test/" + p,
      getManifest: () => ({ version: "0.54" }),
      sendMessage: async (m) => {
        sent.push(m);
        const reply = typeof workerState === "function" ? workerState(m) : undefined;
        if (m.type === "addCustomSite" && !(reply && Array.isArray(reply.customSites))) {
          // The worker serialises each add as one read-modify-write.
          const run = profile.queue.tail.then(() => emulateAddCustomSite(profile.store, m.domain, (o) => chrome.storage.local.set(o)));
          profile.queue.tail = run.catch(() => {});
          return run;
        }
        return reply;
      }
    },
    storage: {
      local: {
        get: async (keys) => {
          const snap = (keys === null || keys === undefined)
            ? { ...profile.store }
            : Object.fromEntries((Array.isArray(keys) ? keys : [keys]).filter((k) => k in profile.store).map((k) => [k, JSON.parse(JSON.stringify(profile.store[k]))]));
          if (profile.latency) await sleep(profile.latency);
          return snap;
        },
        set: async (obj) => {
          if (profile.latency) await sleep(profile.latency);
          const changes = {};
          Object.keys(obj).forEach((k) => { changes[k] = { oldValue: profile.store[k], newValue: obj[k] }; });
          Object.assign(profile.store, JSON.parse(JSON.stringify(obj)));
          profile.emit(changes);
        },
        remove: async () => {}, clear: async () => {}
      },
      onChanged: { addListener: (fn) => listeners.push(fn) }
    },
    i18n: { getMessage: () => "", getUILanguage: () => "en" }
  };
  const win = {
    location: { search: "", href: "", reload() {} },
    matchMedia: () => ({ matches: false, addEventListener() {}, addListener() {} }),
    setInterval: () => 0, clearInterval() {}, history: { back() {} },
    requestAnimationFrame: () => 0, addEventListener() {}, removeEventListener() {}
  };
  const sandbox = {
    chrome, document: doc.document, window: win, console: { log() {}, error() {}, warn() {}, info() {} },
    fetch: async (url) => ({ ok: true, status: 200, json: async () => JSON.parse(fs.readFileSync(srcPath(url.replace("chrome-extension://test/", "")), "utf8")) }),
    URL, URLSearchParams, Math, Date, Number, String, Array, Object, JSON, Promise, Intl,
    setTimeout, clearTimeout, setInterval: () => 0, clearInterval: () => {},
    requestAnimationFrame: () => 0, cancelAnimationFrame: () => {},
    navigator: { language: "en-US" }, location: win.location, matchMedia: win.matchMedia
  };
  sandbox.self = sandbox; sandbox.globalThis = sandbox;
  const ctx = vm.createContext(sandbox);
  vm.runInContext(build.bundleEngine(), ctx, { filename: "blocklist.js" });
  for (const f of ["blocklist-records.js", "languages.js", "currency.js", "fitshield-core.js", "backup.js", "browser-shim.js", "i18n.js", "settings.js", "preferences.js"]) {
    vm.runInContext(fs.readFileSync(srcPath(f), "utf8"), ctx, { filename: f });
  }
  const tab = { doc, listeners, sent, getById: doc.getById, setStore: (o) => chrome.storage.local.set(o) };
  profile.tabs.push(tab);
  return tab;
}

const fire = (el, type, extra) => Promise.all((el._listeners[type] || []).map((fn) => fn({ target: el, preventDefault() {}, ...extra })));
const rowFor = (tab, domain) => tab.getById("customSiteList").query("input").find((i) => i.dataset.key === domain);
const cleanRows = (tab, n) => tab.getById("customSiteList").query("input").length === n;

test("guard: a custom site added in tab A appears in tab B without a reload", async () => {
  const p = makeProfile({});
  const a = openTab(p); const b = openTab(p);
  await sleep(150);
  a.getById("customSiteInput").value = "alpha.fixture.test";
  await fire(a.getById("addCustomSite"), "click");
  assert.ok(await waitFor(() => rowFor(b, "alpha.fixture.test")), "tab B never showed the site tab A added");
});

test("guard: an add in tab A and an add in tab B (seconds apart, stale snapshots) both survive", async () => {
  const p = makeProfile({});
  const a = openTab(p); const b = openTab(p);
  await sleep(150);
  a.getById("customSiteInput").value = "one.fixture.test";
  await fire(a.getById("addCustomSite"), "click");
  b.getById("customSiteInput").value = "two.fixture.test";
  await fire(b.getById("addCustomSite"), "click");
  assert.deepEqual(p.store.customSites.map((s) => s.domain).sort(), ["one.fixture.test", "two.fixture.test"]);
});

test("guard: the same site typed in two tabs at once is stored once", async () => {
  const p = makeProfile({}, { latency: 5 });
  const a = openTab(p); const b = openTab(p);
  await sleep(250);
  a.getById("customSiteInput").value = "same.fixture.test";
  b.getById("customSiteInput").value = "SAME.fixture.test.";
  await Promise.all([fire(a.getById("addCustomSite"), "click"), fire(b.getById("addCustomSite"), "click")]);
  await sleep(100);
  const sites = require("../extension/fitshield-core.js").normalizeCustomSites(p.store.customSites);
  assert.equal(sites.filter((s) => s.domain === "same.fixture.test").length, 1);
});

test("guard: a rapid double click on Add writes the site once", async () => {
  const p = makeProfile({}, { latency: 5 });
  const a = openTab(p);
  await sleep(250);
  const orig = a.getById("addCustomSite");
  a.getById("customSiteInput").value = "dbl.fixture.test";
  const set = p.store;
  await Promise.all([fire(orig, "click"), fire(orig, "click")]);
  await sleep(100);
  assert.equal(set.customSites.filter((s) => s.domain === "dbl.fixture.test").length, 1);
});

// Two read-modify-write handlers that each rebuild the WHOLE list from a storage
// read, then write it back. Both reads happen before either write, so the second
// write erases the first. The popup/Settings handlers carry a comment saying the
// list is rebuilt from storage precisely to avoid lost updates, but the read and
// the write are not one step, and only Add has a busy guard.
test("two switches flipped in the same instant (or in two tabs) both persist",
  async () => {
    const sites = [{ domain: "a.fixture.test", enabled: true }, { domain: "b.fixture.test", enabled: true }];
    const p = makeProfile({ customSites: sites }, { latency: 5 });
    // The worker applies each toggle as one serialised read-modify-write, as background.js does.
    let chain = Promise.resolve();
    const worker = (m) => {
      if (m.type !== "setCustomSiteEnabled") return undefined;
      const run = chain.then(async () => {
        const sites = JSON.parse(JSON.stringify(p.store.customSites));
        sites.forEach((x) => { if (x.domain === m.domain) x.enabled = m.enabled; });
        await p.tabs[0].setStore({ customSites: sites });
        return { ok: true, customSites: sites };
      });
      chain = run.catch(() => {});
      return run;
    };
    const a = openTab(p, worker); const b = openTab(p, worker);
    assert.ok(await waitFor(() => rowFor(a, "a.fixture.test") && rowFor(b, "b.fixture.test")));
    const ia = rowFor(a, "a.fixture.test"); ia.checked = false;
    const ib = rowFor(b, "b.fixture.test"); ib.checked = false;
    const list = (t) => t.getById("customSiteList");
    await Promise.all([
      fire(list(a), "change", { target: { closest: () => ia } }),
      fire(list(b), "change", { target: { closest: () => ib } })
    ]);
    await sleep(100);
    const byDomain = Object.fromEntries(p.store.customSites.map((s) => [s.domain, s.enabled]));
    assert.deepEqual(byDomain, { "a.fixture.test": false, "b.fixture.test": false });
  });

test("guard: the blocklist refresh listener still watches customSites", () => {
  // Not a behaviour claim: pins what the refresh listener watches so a change is deliberate.
  const src = fs.readFileSync(srcPath("settings.js"), "utf8").replace(/\r\n/g, "\n");
  const m = /storage\.onChanged\.addListener\(\(changes, area\) => \{\n\s+if \(area === "local" && \(([^)]*)\)\)/.exec(src);
  assert.ok(m, "blocklist refresh listener not found");
  assert.match(m[1], /changes\.customSites/);
});

test("a pass limit or master toggle changed in tab A is shown in tab B",
  async () => {
    const state = (p) => (m) => (m.type === "getBlockState"
      ? { ok: true, enabled: p.store.enabled !== false, timerSeconds: p.store.timerSeconds || 60, passDurationMinutes: 5,
          deliverySitesEnabled: p.store.deliverySitesEnabled !== false, fastFoodSitesEnabled: true, customSitesEnabled: true,
          deliverySites: [], fastFoodSites: [], customSites: [], passDailyLimit: p.store.passDailyLimit || 0, passCooldownMinutes: 0 }
      : undefined);
    const p = makeProfile({});
    const b = openTab(p, state(p));
    await sleep(150);
    assert.equal(b.getById("deliverySitesEnabled").checked, true);
    // Tab A's writes, delivered the way the browser delivers them.
    p.store.deliverySitesEnabled = false; p.store.passDailyLimit = 3;
    p.emit({ deliverySitesEnabled: { oldValue: true, newValue: false }, passDailyLimit: { oldValue: 0, newValue: 3 } });
    await sleep(150);
    assert.equal(b.getById("deliverySitesEnabled").checked, false, "master group toggle is stale");
    assert.equal(String(b.getById("passDailyLimit").value), "3", "pass limit is stale");
  });

// ---------------------------------------------------------------------------
// Pass-limit inputs: the page shows the clamped value it actually sent.
// ---------------------------------------------------------------------------
const core = require("../extension/fitshield-core.js");

test("guard: hostile pass-limit text is clamped with the engine normaliser, sent as a number, and echoed back clamped", async () => {
  const cases = ["", "   ", "-5", "2.7", "1e9", "99999999999999999999", "abc", "0x10", "NaN", "Infinity", "-0", "٣"];
  for (const raw of cases) {
    const p = makeProfile({});
    const tab = openTab(p, (m) => {
      if (m.type === "getBlockState") return { ok: true, enabled: true, deliverySites: [], fastFoodSites: [], customSites: [] };
      if (m.type === "setPassLimits") return { ok: true, effective: { passDailyLimit: core.normalizePassDailyLimit(m.passDailyLimit), passCooldownMinutes: 0 }, pending: null };
      return undefined;
    });
    await sleep(120);
    const input = tab.getById("passDailyLimit");
    input.value = raw;
    await fire(input, "change");
    await sleep(30);
    const msg = tab.sent.find((m) => m.type === "setPassLimits");
    assert.ok(msg, `no message for ${JSON.stringify(raw)}`);
    assert.equal(typeof msg.passDailyLimit, "number");
    assert.ok(Number.isInteger(msg.passDailyLimit) && msg.passDailyLimit >= 0 && msg.passDailyLimit <= core.MAX_PASS_DAILY_LIMIT, `${JSON.stringify(raw)} -> ${msg.passDailyLimit}`);
    assert.equal(String(input.value), String(core.normalizePassDailyLimit(raw)), `input shows ${input.value} for ${JSON.stringify(raw)}`);
    assert.equal("passDailyLimit" in p.store, false, "page must not write the limit to storage itself");
  }
});

test("guard: when the worker refuses or is asleep the input falls back to the stored limit, not the typed one", async () => {
  for (const reply of [undefined, { ok: false }, null]) {
    const p = makeProfile({ passDailyLimit: 2 });
    const tab = openTab(p, (m) => {
      if (m.type === "getBlockState") return { ok: true, enabled: true, deliverySites: [], fastFoodSites: [], customSites: [], passDailyLimit: 2, passCooldownMinutes: 0 };
      if (m.type === "setPassLimits") return reply;
      return undefined;
    });
    await sleep(120);
    const input = tab.getById("passDailyLimit");
    assert.equal(String(input.value), "2");
    input.value = "9";
    await fire(input, "change");
    await sleep(60);
    assert.equal(String(input.value), "2", `typed 9 stays on screen after a refused save (${JSON.stringify(reply)})`);
  }
});
