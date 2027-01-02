"use strict";
/**
 * A saved public-suffix custom site ("com.zm") is kept but blocks nothing
 * (tooBroad). The pages must say so: Settings marks the row and describes its
 * controls, the popup does not count it as an active site, and diagnostics
 * answers "too broad" instead of "not on the blocklist".
 */
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");

const { renderSettings, waitFor } = require("./helpers/settings-dom.js");
const popup = require("./helpers/popup-dom.js");

const EXT = path.join(__dirname, "..", "extension");
const read = (f) => fs.readFileSync(path.join(EXT, f), "utf8");
const all = (node, out = []) => { out.push(node); (node.children || []).forEach((c) => all(c, out)); return out; };
const broadRows = (doc) => doc.getById("customSiteList").children;

function assertHonestRows(rows) {
  const [broad, ordinary] = rows;
  assert.match(broad.textContent, /Too broad, not blocked/);
  assert.match(broad.className, /\bnot-blocking\b/);
  const note = all(broad).find((n) => n.id && /Too broad/.test(n.textContent) && /site-note/.test(n.className));
  assert.ok(note, "the line has an id to be referenced by");
  const controls = all(broad).filter((n) => n.tagName === "INPUT" || n.tagName === "BUTTON");
  assert.equal(controls.length, 2, "switch and remove are still there");
  controls.forEach((c) => {
    assert.equal(c.getAttribute("aria-describedby"), note.id, c.tagName);
    assert.ok(!c.disabled, `${c.tagName} still works`);
  });
  assert.doesNotMatch(ordinary.textContent, /Too broad/);
  assert.doesNotMatch(ordinary.className, /not-blocking/);
}

test("Settings: a tooBroad row from the worker says it is not blocked and keeps its controls", async () => {
  const state = {
    ok: true, deliverySites: [], fastFoodSites: [],
    customSites: [{ domain: "com.zm", enabled: true, tooBroad: true }, { domain: "kfc.com", enabled: true }]
  };
  const doc = renderSettings({ uiLanguage: "en" }, state);
  assert.ok(await waitFor(() => broadRows(doc).length === 2), "rows rendered");
  assertHonestRows(broadRows(doc));
});

test("Settings: without the worker, a stored suffix is still listed and marked", async () => {
  const doc = renderSettings({ uiLanguage: "en", customSites: ["com.zm", "kfc.com"] }, undefined);
  assert.ok(await waitFor(() => broadRows(doc).length === 2), "both stored entries are shown");
  assertHonestRows(broadRows(doc));
});

test("popup: a tooBroad entry is not counted as an active site", async () => {
  const customSites = [{ domain: "com.zm", enabled: true, tooBroad: true }];
  const page = popup.renderPopup({ uiLanguage: "en" }, {
    enabled: true, deliverySites: [], fastFoodSites: [], customSites, passes: []
  });
  const status = () => page.document.getElementById("status").textContent;
  assert.ok(await popup.waitFor(() => /every individual site is switched off/.test(status())), status());
  assert.equal(page.sandbox.countEnabled([...customSites, { domain: "kfc.com", enabled: true }]), 1);
});

test("diagnostics: a public-suffix answer is not reported as 'not on the blocklist'", async () => {
  const el = () => {
    const listeners = {};
    return {
      attributes: {}, dataset: {}, style: {}, className: "", value: "", textContent: "",
      classList: { add() {}, remove() {}, toggle() {} },
      addEventListener(type, fn) { (listeners[type] = listeners[type] || []).push(fn); },
      fire(type) { (listeners[type] || []).forEach((fn) => fn({ preventDefault() {} })); },
      appendChild() {}, append() {},
      replaceChildren(...n) { this.textContent = n.map((x) => (x && x.textContent) || "").join(""); },
      setAttribute() {}, removeAttribute() {}, getAttribute: () => null, focus() {}
    };
  };
  const byId = new Map([...read("diagnostics.html").matchAll(/\sid="([^"]+)"/g)].map((m) => [m[1], el()]));
  const answer = { input: "shop.com.zm", host: "shop.com.zm", blocked: false, reason: "public-suffix" };
  const chrome = {
    runtime: {
      getURL: (p) => "chrome-extension://test/" + p,
      getManifest: () => ({ version: "1" }),
      sendMessage: (message, cb) => setTimeout(() => cb(message.domain ? { test: answer } : {}), 0),
      onMessage: { addListener() {} }
    },
    storage: { local: { get: async () => ({}), set: async () => {} }, onChanged: { addListener() {} } },
    i18n: { getMessage: () => "", getUILanguage: () => "en" },
    tabs: { create() {} }
  };
  const sandbox = {
    chrome,
    document: {
      documentElement: el(), body: el(), getElementById: (id) => byId.get(id) || null,
      querySelector: () => null, querySelectorAll: () => [], createElement: el,
      createTextNode: (v) => ({ textContent: String(v) }), addEventListener() {}
    },
    window: { addEventListener() {} },
    navigator: { language: "en-US", languages: ["en-US"] },
    fetch: async (url) => ({ ok: true, json: async () => JSON.parse(read(String(url).replace("chrome-extension://test/", ""))) }),
    console: { log() {}, warn() {}, error() {}, info() {} },
    URL, Intl, setTimeout, clearTimeout, setInterval: () => 0, clearInterval() {}
  };
  sandbox.self = sandbox;
  sandbox.globalThis = sandbox;
  const ctx = vm.createContext(sandbox);
  for (const f of ["browser-shim.js", "i18n.js", "diagnostics.js"]) vm.runInContext(read(f), ctx, { filename: f });
  await vm.runInContext("FitShieldI18n.ready", ctx);
  byId.get("domain").value = "shop.com.zm";
  byId.get("test").fire("click");
  const out = byId.get("test-result");
  assert.ok(await waitFor(() => /shop\.com\.zm/.test(out.textContent)), "an answer was shown");
  assert.match(out.textContent, /too broad to block, so it would open normally/);
  assert.doesNotMatch(out.textContent, /not on the blocklist/);
});
