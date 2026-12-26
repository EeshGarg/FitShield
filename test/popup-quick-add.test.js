"use strict";
/**
 * Popup quick-add of a custom blocked site (popup.html #quickAddInput /
 * #quickAddButton / #quickAddResult, popup.js quickAddSite).
 *
 * Drives the real popup.js against a stubbed chrome API and a compact DOM (no
 * jsdom, no browser). The assertions are about what is WRITTEN to storage and
 * what the user is TOLD, compared against FitShieldCore.normalizeCustomSites,
 * the normalizer the Settings page also uses.
 */

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");

const ROOT = path.join(__dirname, "..");
const EXT = path.join(ROOT, "extension");
const core = require("../extension/fitshield-core.js");
const { handleCustomSiteMessage } = require("./helpers/custom-site-worker.js");

function makeElement(tag) {
  const el = {
    tagName: String(tag).toUpperCase(), children: [], attributes: {}, dataset: {}, _listeners: {},
    _text: "", parentNode: null, id: "", className: "", hidden: false, disabled: false,
    checked: false, indeterminate: false, value: "", focused: 0,
    style: { setProperty() {}, removeProperty() {} },
    classList: { add() {}, remove() {}, toggle() { return false; }, contains() { return false; } },
    addEventListener(type, fn) { (el._listeners[type] = el._listeners[type] || []).push(fn); },
    removeEventListener() {},
    appendChild(n) { if (n && typeof n === "object") n.parentNode = el; el.children.push(n); return n; },
    append(...ns) { ns.forEach((n) => el.appendChild(n)); },
    replaceChildren(...ns) { el.children = []; el._text = ""; ns.forEach((n) => el.appendChild(n)); },
    insertBefore(n, ref) {
      if (n && typeof n === "object") n.parentNode = el;
      const at = ref ? el.children.indexOf(ref) : -1;
      if (at < 0) el.children.push(n); else el.children.splice(at, 0, n);
      return n;
    },
    setAttribute(k, v) { el.attributes[k] = String(v); },
    getAttribute(k) { return k in el.attributes ? el.attributes[k] : null; },
    removeAttribute(k) { delete el.attributes[k]; },
    querySelector() { return null; }, querySelectorAll() { return []; }, closest() { return null; },
    focus() { el.focused += 1; }, remove() {},
    // A real disabled button never receives a click.
    click() { if (!el.disabled) (el._listeners.click || []).forEach((fn) => fn({})); },
    get childElementCount() { return el.children.length; }
  };
  Object.defineProperty(el, "textContent", {
    get() { return el._text + el.children.map((c) => (c && c.textContent) || "").join(""); },
    set(v) { el.children = []; el._text = String(v); }
  });
  return el;
}

function buildDocument() {
  const html = fs.readFileSync(path.join(EXT, "popup.html"), "utf8");
  const ids = [...html.matchAll(/\sid="([^"]+)"/g)].map((m) => m[1]);
  const byId = new Map();
  const body = makeElement("body");
  ids.forEach((id) => {
    const el = makeElement(/slider|input/i.test(id) ? "input" : "div");
    el.id = id; body.appendChild(el); byId.set(id, el);
  });
  const card = makeElement("main");
  body.appendChild(card);
  const documentElement = makeElement("html");
  documentElement.lang = "en"; documentElement.dir = "ltr";
  return {
    byId,
    document: {
      documentElement, body, head: makeElement("head"), hidden: false, readyState: "complete",
      getElementById: (id) => (byId.has(id) ? byId.get(id) : null),
      querySelector: (s) => (s === ".card" ? card : null),
      querySelectorAll: () => [],
      createElement: (t) => makeElement(t),
      createTextNode: (t) => ({ nodeType: 3, textContent: String(t), parentNode: null }),
      createDocumentFragment: () => makeElement("fragment"),
      addEventListener() {}, removeEventListener() {}
    }
  };
}

function srcPath(rel) {
  const c = [path.join(EXT, rel), path.join(ROOT, "data", rel), path.join(ROOT, rel)];
  return c.find((p) => fs.existsSync(p)) || c[2];
}

// `hooks.beforeSet` runs (awaited) at the start of every storage.local.set, so
// a test can make storage change "underneath" the popup or slow a write down.
async function openPopup(store, hooks = {}) {
  const dom = buildDocument();
  const sets = [];
  const state = () => ({
    ok: true, enabled: true, timerSeconds: 60, passDurationMinutes: 5, scheduleEnabled: false,
    scheduleActive: true, scheduleSimple: true, deliverySitesEnabled: true, fastFoodSitesEnabled: true,
    customSitesEnabled: store.customSitesEnabled !== false, deliverySites: [], fastFoodSites: [],
    customSites: core.normalizeCustomSites(store.customSites), passes: [], bypassUntil: 0, recap: null
  });
  const chrome = {
    runtime: {
      getURL: (p) => "chrome-extension://test/" + p,
      getManifest: () => ({ version: "0" }),
      sendMessage: async (m) => (m.type === "getBlockState" ? state()
        : handleCustomSiteMessage(store, m, (o) => chrome.storage.local.set(o)) || { ok: true })
    },
    storage: {
      local: {
        get: async (keys) => {
          const out = {};
          (Array.isArray(keys) ? keys : [keys]).forEach((k) => { if (k in store) out[k] = JSON.parse(JSON.stringify(store[k])); });
          return out;
        },
        set: async (obj) => {
          if (hooks.beforeSet) await hooks.beforeSet(obj);
          sets.push(JSON.parse(JSON.stringify(obj)));
          Object.assign(store, JSON.parse(JSON.stringify(obj)));
        }
      },
      onChanged: { addListener() {} }
    },
    i18n: { getMessage: () => "", getUILanguage: () => "en" }
  };
  const win = {
    location: { search: "", href: "" },
    matchMedia: () => ({ matches: false, addEventListener() {}, addListener() {} }),
    open() {}, history: { back() {}, length: 1 }, setInterval: () => 0, clearInterval() {}
  };
  const sandbox = {
    chrome, document: dom.document, window: win,
    fetch: async (url) => ({ ok: true, status: 200, json: async () => JSON.parse(fs.readFileSync(srcPath(url.replace("chrome-extension://test/", "")), "utf8")) }),
    console: { log() {}, warn() {}, error() {}, info() {} },
    URL, URLSearchParams, Intl, Math, Date, Number, String, Array, Object, JSON, Promise, Set, Map, Error, RegExp,
    isNaN, parseInt, parseFloat, setTimeout, clearTimeout, setInterval: () => 0, clearInterval: () => {},
    location: win.location, matchMedia: win.matchMedia
  };
  sandbox.self = sandbox; sandbox.globalThis = sandbox;
  const ctx = vm.createContext(sandbox);
  for (const f of ["browser-shim.js", "i18n.js", "fitshield-core.js", "popup.js"]) {
    vm.runInContext(fs.readFileSync(path.join(EXT, f), "utf8"), ctx, { filename: f });
  }
  await sleep(80);
  const input = dom.byId.get("quickAddInput");
  const button = dom.byId.get("quickAddButton");
  const result = dom.byId.get("quickAddResult");
  return {
    store, sets, input, button, result,
    async add(value) {
      input.value = value;
      button.click();
      await settleAdd();
    },
    enter() { (input._listeners.keydown || []).forEach((fn) => fn({ key: "Enter", preventDefault() {} })); }
  };
  async function settleAdd() { await sleep(60); }
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const normalized = (value) => core.normalizeCustomSites([{ domain: value, enabled: true }]);
const customSetCount = (page) => page.sets.filter((s) => "customSites" in s).length;

test("the quick-add controls exist and are wired for assistive tech", async () => {
  const page = await openPopup({ uiLanguage: "en" });
  assert.ok(page.input && page.button && page.result);
  assert.equal(page.result.getAttribute("role"), null, "role lives in the markup, checked below");
  const html = fs.readFileSync(path.join(EXT, "popup.html"), "utf8");
  assert.match(html, /id="quickAddResult"[^>]*role="status"[^>]*aria-live="polite"/);
  assert.match(html, /<label for="quickAddInput"/);
  assert.match(html, /id="quickAddInput"[^>]*aria-describedby="quickAddResult"/);
});

test("valid inputs are stored exactly as Settings' normalizer produces them", async () => {
  const inputs = [
    "example.com", "EXAMPLE.COM", "https://www.Example.com/menu?x=1#y", "example.com.",
    "  example.com  ", "http://user:pw@example.com:8080/a", "sub.example.co.uk"
  ];
  for (const raw of inputs) {
    const page = await openPopup({ uiLanguage: "en", customSites: [] });
    const [expected] = normalized(raw);
    assert.ok(expected, `precondition: ${JSON.stringify(raw)} is valid for the core normalizer`);
    await page.add(raw);
    assert.deepEqual(page.store.customSites, [{ domain: expected.domain, enabled: true }], `input ${JSON.stringify(raw)}`);
    assert.equal(page.input.value, "", "field cleared after success");
    assert.equal(page.input.getAttribute("aria-invalid"), null);
    assert.ok(page.result.textContent.includes(expected.domain), `result names the stored domain: "${page.result.textContent}"`);
    assert.doesNotMatch(page.result.textContent, /^(addedToBlocklist|alreadyOnBlocklist)/, "message key resolved");
  }
});

test("an internationalised name is stored as punycode, like Settings", async () => {
  const page = await openPopup({ uiLanguage: "en", customSites: [] });
  const [expected] = normalized("bücher.de");
  assert.ok(expected && /^xn--/.test(expected.domain));
  await page.add("bücher.de");
  assert.deepEqual(page.store.customSites, [{ domain: expected.domain, enabled: true }]);
});

test("a duplicate re-enables the existing entry and does not duplicate it", async () => {
  const page = await openPopup({
    uiLanguage: "en",
    customSites: [{ domain: "other.com", enabled: true }, { domain: "example.com", enabled: false }]
  });
  await page.add("https://WWW.example.com/");
  assert.deepEqual(page.store.customSites, [
    { domain: "other.com", enabled: true },
    { domain: "example.com", enabled: true }
  ]);
  assert.match(page.result.textContent, /already on the blocklist|re-enabled/i);

  await page.add("example.com");
  assert.equal(page.store.customSites.filter((s) => s.domain === "example.com").length, 1);
});

test("invalid inputs write nothing, flag the field and say so", async () => {
  const bad = [
    "", "   ", "two words.com", "localhost", "javascript:alert(1)", "http://", "example", ".com",
    "a".repeat(300) + ".com", "x".repeat(64) + ".com", "-bad-.com", "exa mple.com",
    "example.c", "example.123", "not a url at all"
  ];
  for (const raw of bad) {
    const page = await openPopup({ uiLanguage: "en", customSites: [{ domain: "keep.com", enabled: true }], customSitesEnabled: false });
    assert.deepEqual(normalized(raw), [], `precondition: ${JSON.stringify(raw.slice(0, 40))} is rejected by the core normalizer`);
    await page.add(raw);
    assert.equal(page.sets.length, 0, `nothing written for ${JSON.stringify(raw.slice(0, 40))}`);
    assert.deepEqual(page.store.customSites, [{ domain: "keep.com", enabled: true }]);
    assert.equal(page.store.customSitesEnabled, false, "switch untouched by a rejected add");
    assert.equal(page.input.getAttribute("aria-invalid"), "true");
    assert.match(page.result.textContent, /does not look valid/i);
    assert.ok(page.input.focused > 0, "focus stays in the field");
  }
});

test("IP addresses are rejected like in Settings (no write)", async () => {
  for (const raw of ["192.168.1.1", "http://10.0.0.1/", "[::1]"]) {
    const page = await openPopup({ uiLanguage: "en", customSites: [] });
    await page.add(raw);
    assert.equal(page.sets.length, 0, raw);
    assert.equal(page.input.getAttribute("aria-invalid"), "true", raw);
  }
});

test("aria-invalid clears as soon as the user edits the field", async () => {
  const page = await openPopup({ uiLanguage: "en", customSites: [] });
  await page.add("localhost");
  assert.equal(page.input.getAttribute("aria-invalid"), "true");
  (page.input._listeners.input || []).forEach((fn) => fn({}));
  assert.equal(page.input.getAttribute("aria-invalid"), null);
});

test("a site added in Settings after the popup opened is not lost", async () => {
  const store = { uiLanguage: "en", customSites: [{ domain: "a.com", enabled: true }] };
  const page = await openPopup(store);
  // Settings (another page) writes while the popup is open and stale.
  store.customSites = [
    { domain: "a.com", enabled: true },
    { domain: "from-settings.com", enabled: true },
    { domain: "off.com", enabled: false }
  ];
  await page.add("c.com");
  assert.deepEqual(page.store.customSites, [
    { domain: "a.com", enabled: true },
    { domain: "from-settings.com", enabled: true },
    { domain: "off.com", enabled: false },
    { domain: "c.com", enabled: true }
  ]);
});

test("customSitesEnabled becomes true, and the message tells the user when it was off", async () => {
  const page = await openPopup({ uiLanguage: "en", customSites: [], customSitesEnabled: false });
  await page.add("example.com");
  assert.equal(page.store.customSitesEnabled, true, "the added site must actually block");
  assert.deepEqual(page.store.customSites, [{ domain: "example.com", enabled: true }]);
  // UX truthfulness: the switch was off and has been flipped on as a side effect.
  assert.match(
    page.result.textContent,
    /turned on|switched on|enabled the custom|custom (urls|sites|list) (is|are|was) (now )?on/i,
    `the success text hides that the Custom URLs switch was turned on: "${page.result.textContent}"`
  );
});

test("Enter in the field submits", async () => {
  const page = await openPopup({ uiLanguage: "en", customSites: [] });
  page.input.value = "enter.com";
  page.enter();
  await sleep(60);
  assert.deepEqual(page.store.customSites, [{ domain: "enter.com", enabled: true }]);
});

test("rapid double click writes once and the button is disabled while saving", async () => {
  let release;
  const gate = new Promise((r) => { release = r; });
  const page = await openPopup({ uiLanguage: "en", customSites: [] }, { beforeSet: () => gate });
  page.input.value = "once.com";
  page.button.click();
  await sleep(20);
  assert.equal(page.button.disabled, true, "disabled while the write is in flight");
  page.button.click(); // a disabled button receives no click
  release();
  await sleep(80);
  assert.equal(customSetCount(page), 1);
  assert.equal(page.button.disabled, false, "re-enabled afterwards");
});

test("rapid double Enter does not write twice", async () => {
  let release;
  const gate = new Promise((r) => { release = r; });
  const page = await openPopup({ uiLanguage: "en", customSites: [] }, { beforeSet: () => gate });
  page.input.value = "twice.com";
  page.enter();
  await sleep(20);
  page.enter(); // Enter bypasses the disabled button
  release();
  await sleep(80);
  assert.equal(customSetCount(page), 1, "the second Enter re-ran the whole add while the first write was in flight");
  assert.deepEqual(page.store.customSites, [{ domain: "twice.com", enabled: true }]);
});

test("a failing storage write leaves the button usable and tells the user", async () => {
  let fail = true;
  const page = await openPopup({ uiLanguage: "en", customSites: [] }, {
    beforeSet: () => { if (fail) throw new Error("quota"); }
  });
  page.input.value = "fail.com";
  const unhandled = [];
  const onUnhandled = (e) => unhandled.push(e);
  process.on("unhandledRejection", onUnhandled);
  page.button.click();
  await sleep(60);
  process.off("unhandledRejection", onUnhandled);
  fail = false;
  assert.equal(page.button.disabled, false, "button re-enabled after failure");
  assert.equal(page.input.value, "fail.com", "typed value kept so the user can retry");
  assert.ok(page.result.textContent.length > 0, "the user is told the add did not happen");
  assert.equal(unhandled.length, 0, "no unhandled rejection from a failed save");
});

test("at the 500-site cap a quick add never claims success for a site the engine will drop", async () => {
  const many = Array.from({ length: 500 }, (_, i) => ({ domain: `site${i}.com`, enabled: true }));
  const page = await openPopup({ uiLanguage: "en", customSites: many });
  await page.add("extra.com");
  const effective = core.normalizeCustomSites(page.store.customSites);
  const kept = effective.some((s) => s.domain === "extra.com");
  assert.ok(
    kept || !/was added/i.test(page.result.textContent),
    "popup says extra.com was added, but normalizeCustomSites (slice 500) discards it on the next read"
  );
});

// Error replies from the worker contract (test/helpers/custom-site-worker.js), seen by the user.
test("a whole public suffix is refused with the public-suffix message and nothing is written", async () => {
  for (const raw of ["co.uk", "com.au"]) {
    const page = await openPopup({ uiLanguage: "en", customSites: [{ domain: "keep.com", enabled: true }] });
    await page.add(raw);
    assert.equal(page.sets.length, 0, raw);
    assert.match(page.result.textContent, /whole domain ending like/, raw);
    assert.equal(page.input.getAttribute("aria-invalid"), "true", raw);
  }
});

test("at the cap the worker's limit reply shows the limit message, keeps the list and does not touch the switch", async () => {
  const many = Array.from({ length: core.MAX_CUSTOM_SITES }, (_, i) => ({ domain: `site${i}.com`, enabled: true }));
  const page = await openPopup({ uiLanguage: "en", customSites: many, customSitesEnabled: false });
  await page.add("extra.com");
  assert.match(page.result.textContent, new RegExp(`limit of ${core.MAX_CUSTOM_SITES} custom sites`));
  assert.equal(page.store.customSites.length, core.MAX_CUSTOM_SITES);
  assert.ok(!page.store.customSites.some((s) => s.domain === "extra.com"));
  assert.equal(page.store.customSitesEnabled, false, "a refused add must not switch Custom sites on");
  assert.equal(page.sets.length, 0);
});

test("at the cap an existing site is still accepted and reported as already on the list", async () => {
  const many = Array.from({ length: core.MAX_CUSTOM_SITES }, (_, i) => ({ domain: `site${i}.com`, enabled: true }));
  const page = await openPopup({ uiLanguage: "en", customSites: many });
  await page.add("site0.com");
  assert.doesNotMatch(page.result.textContent, /limit of/);
  assert.match(page.result.textContent, /site0\.com/);
  assert.equal(page.store.customSites.length, core.MAX_CUSTOM_SITES);
});
