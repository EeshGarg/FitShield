"use strict";
/**
 * The diagnostics "domain check" names when a temporary pass ends. That time
 * must be formatted in the language pinned in FitShield (not the browser's),
 * and a missing, invalid or already-past expiry must give a sentence with no
 * time in it ("until ," / "until Invalid Date" before).
 * Real browser-shim.js, i18n.js and diagnostics.js in a vm with a stub DOM.
 */
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");

const EXT = path.join(__dirname, "..", "extension");
const read = (f) => fs.readFileSync(path.join(EXT, f), "utf8");

function el(id) {
  const listeners = {};
  return {
    id, children: [], attributes: {}, dataset: {}, style: {}, className: "", hidden: false, value: "", textContent: "",
    classList: { add() {}, remove() {}, toggle() {} },
    addEventListener(type, fn) { (listeners[type] = listeners[type] || []).push(fn); },
    removeEventListener() {},
    fire(type) { (listeners[type] || []).forEach((fn) => fn({ key: "Enter", preventDefault() {} })); },
    appendChild(n) { this.children.push(n); return n; },
    append(...n) { this.children.push(...n); },
    replaceChildren(...n) { this.children = n; this.textContent = n.map((x) => (x && x.textContent) || "").join(""); },
    setAttribute(k, v) { this.attributes[k] = String(v); },
    getAttribute(k) { return this.attributes[k] === undefined ? null : this.attributes[k]; },
    removeAttribute(k) { delete this.attributes[k]; },
    focus() {}, click() {}
  };
}

async function runCheck({ pinned, passExpiresAt, hasExpiry = true }) {
  const byId = new Map();
  for (const m of read("diagnostics.html").matchAll(/\sid="([^"]+)"/g)) byId.set(m[1], el(m[1]));
  const document = {
    documentElement: el("html"), body: el("body"), head: el("head"), hidden: false, readyState: "complete",
    getElementById: (id) => byId.get(id) || null, querySelector: () => null, querySelectorAll: () => [],
    createElement: (t) => el(t), createTextNode: (v) => ({ textContent: String(v) }),
    addEventListener() {}, removeEventListener() {}
  };
  const store = { uiLanguage: pinned };
  const test = { input: "pizza.example", host: "pizza.example", blocked: false, reason: "pass" };
  if (hasExpiry) test.passExpiresAt = passExpiresAt;
  const chrome = {
    runtime: {
      lastError: null, getURL: (p) => "chrome-extension://test/" + p,
      getManifest: () => ({ version: "1", name: "FitShield" }),
      sendMessage: (message, cb) => setTimeout(() => cb(message.domain ? { test } : {}), 0),
      onMessage: { addListener() {} }
    },
    storage: {
      local: {
        get: async (keys) => Object.fromEntries((Array.isArray(keys) ? keys : [keys]).filter((k) => k in store).map((k) => [k, store[k]])),
        set: async (o) => Object.assign(store, o)
      },
      onChanged: { addListener() {} }
    },
    i18n: { getMessage: () => "", getUILanguage: () => "en" },
    tabs: { create() {} }
  };
  const sandbox = {
    chrome, document, window: { addEventListener() {}, removeEventListener() {} },
    navigator: { language: "en-US", languages: ["en-US"] },
    fetch: async (url) => ({ ok: true, status: 200, json: async () => JSON.parse(fs.readFileSync(path.join(EXT, String(url).replace("chrome-extension://test/", "")), "utf8")) }),
    console: { log() {}, warn() {}, error() {}, info() {} },
    URL, URLSearchParams, Math, Date, JSON, Promise, Number, String, Array, Object, Set, Map, Error, RegExp, Boolean, Intl,
    isNaN, parseInt, parseFloat,
    setTimeout: (fn, ms) => { const t = setTimeout(fn, ms < 1000 ? ms : 5); if (ms >= 1000 && t.unref) t.unref(); return t; },
    clearTimeout, setInterval: () => 0, clearInterval() {}
  };
  sandbox.self = sandbox; sandbox.globalThis = sandbox;
  const ctx = vm.createContext(sandbox);
  for (const f of ["browser-shim.js", "i18n.js", "diagnostics.js"]) vm.runInContext(read(f), ctx, { filename: f });
  await vm.runInContext("FitShieldI18n.ready", ctx);
  await new Promise((r) => setTimeout(r, 50));
  byId.get("domain").value = "pizza.example";
  byId.get("test").fire("click");
  const out = byId.get("test-result");
  for (let i = 0; i < 200 && !/pizza\.example/.test(out.textContent); i++) await new Promise((r) => setTimeout(r, 10));
  return { text: out.textContent, language: vm.runInContext("FitShieldI18n.getLanguage()", ctx) };
}

const future = () => Date.now() + 90 * 60 * 1000;

test("pass end time follows the pinned language, not navigator.language", async () => {
  const at = future();
  const { text, language } = await runCheck({ pinned: "de", passExpiresAt: at });
  assert.match(language, /^de/);
  const expected = new Date(at).toLocaleTimeString("de", { hour: "numeric", minute: "2-digit" });
  const browser = new Date(at).toLocaleTimeString("en-US", { hour: "numeric", minute: "2-digit" });
  assert.notEqual(expected, browser, "fixture must distinguish the two locales");
  assert.ok(text.includes(expected), `${text} should contain ${expected}`);
  assert.ok(!text.includes(browser), `${text} must not use the browser format ${browser}`);
});

for (const [name, opts] of [
  ["missing", { hasExpiry: false }],
  ["zero", { passExpiresAt: 0 }],
  ["NaN", { passExpiresAt: NaN }],
  ["non-numeric", { passExpiresAt: "soon" }],
  ["in the past", { passExpiresAt: Date.now() - 60 * 1000 }]
]) {
  test(`pass with ${name} expiry gives a sentence without a time`, async () => {
    const { text } = await runCheck({ pinned: "en", ...opts });
    assert.match(text, /pizza\.example/);
    assert.ok(!/Invalid Date/.test(text), text);
    assert.ok(!/until\s*[,.]/.test(text) && !/until\s*$/.test(text), text);
    assert.ok(!/\d:\d\d/.test(text), text);
    assert.ok(!/\buntil\b/.test(text), text);
  });
}
