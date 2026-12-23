"use strict";
/**
 * Behavioural tests for the Android WebView UI (index.html + app.js, block.html
 * + block.js, fitshield.css).
 *
 * The REAL page markup is parsed into a small DOM and the REAL page scripts run
 * in a vm context against it, with the `fitshield.*` / `AndroidBlock` bridges
 * stubbed. Nothing here greps source for a string to prove behaviour; the few
 * static checks (CSS, XML) are on properties that have no runtime to run.
 *
 * Time is a fake clock (advance(ms)); async work is awaited by yielding to the
 * event loop until the page's promise chains drain (settle), never by sleeping.
 */

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");

const ROOT = path.join(__dirname, "..");
const WEB = path.join(ROOT, "android", "app", "src", "main", "assets", "web");
const RES = path.join(ROOT, "android", "app", "src", "main", "res");
const read = (p) => fs.readFileSync(p, "utf8");
const MESSAGES = JSON.parse(read(path.join(ROOT, "extension", "_locales", "en", "messages.json")));

// ---------------------------------------------------------------------------
// Minimal DOM
// ---------------------------------------------------------------------------

const VOID = new Set(["img", "input", "br", "hr", "meta", "link", "source", "area", "base", "col", "wbr"]);
const kebab = (s) => s.replace(/[A-Z]/g, (c) => "-" + c.toLowerCase());

class TextNode {
  constructor(data) { this.nodeType = 3; this.data = data; this.parentNode = null; }
  get textContent() { return this.data; }
}

class Element {
  constructor(tag, doc) {
    this.nodeType = 1;
    this.localName = String(tag).toLowerCase();
    this.tagName = this.localName.toUpperCase();
    this.ownerDocument = doc || null;
    this.parentNode = null;
    this.childNodes = [];
    this.attrs = new Map();
    this.listeners = new Map();
    this.style = { setProperty(k, v) { this[k] = v; } };
    const self = this;
    this.dataset = new Proxy({}, {
      get: (_, p) => (typeof p === "string" && self.attrs.has("data-" + kebab(p))) ? self.attrs.get("data-" + kebab(p)) : undefined,
      set: (_, p, v) => { self.attrs.set("data-" + kebab(String(p)), String(v)); return true; },
      has: (_, p) => self.attrs.has("data-" + kebab(String(p)))
    });
    this.classList = {
      _list: () => (self.attrs.get("class") || "").split(/\s+/).filter(Boolean),
      contains(c) { return this._list().includes(c); },
      add(c) { if (!this.contains(c)) self.attrs.set("class", [...this._list(), c].join(" ")); },
      remove(c) { self.attrs.set("class", this._list().filter((x) => x !== c).join(" ")); },
      toggle(c, force) {
        const want = force === undefined ? !this.contains(c) : !!force;
        if (want) this.add(c); else this.remove(c);
        return want;
      }
    };
  }
  get children() { return this.childNodes.filter((n) => n.nodeType === 1); }
  get id() { return this.attrs.get("id") || ""; }
  get className() { return this.attrs.get("class") || ""; }
  set className(v) { this.attrs.set("class", String(v)); }
  get hidden() { return this.attrs.has("hidden"); }
  set hidden(v) { if (v) this.attrs.set("hidden", ""); else this.attrs.delete("hidden"); }
  get disabled() { return this.attrs.has("disabled"); }
  set disabled(v) { if (v) this.attrs.set("disabled", ""); else this.attrs.delete("disabled"); }
  get isConnected() {
    let n = this;
    while (n.parentNode) n = n.parentNode;
    return n === (this.ownerDocument && this.ownerDocument._root);
  }
  get textContent() { return this.childNodes.map((n) => n.textContent).join(""); }
  set textContent(v) {
    this.childNodes.forEach((n) => { n.parentNode = null; });
    this.childNodes = [];
    const s = v == null ? "" : String(v);
    if (s !== "") this.appendChild(new TextNode(s));
  }
  getAttribute(n) { return this.attrs.has(n) ? this.attrs.get(n) : null; }
  setAttribute(n, v) { this.attrs.set(n, String(v)); }
  removeAttribute(n) { this.attrs.delete(n); }
  hasAttribute(n) { return this.attrs.has(n); }
  appendChild(c) {
    if (c.parentNode) c.parentNode.childNodes = c.parentNode.childNodes.filter((x) => x !== c);
    c.parentNode = this; this.childNodes.push(c); return c;
  }
  append(...items) { items.forEach((i) => this.appendChild(typeof i === "string" ? new TextNode(i) : i)); }
  replaceChildren(...items) {
    this.childNodes.forEach((n) => { n.parentNode = null; });
    this.childNodes = [];
    this.append(...items);
  }
  addEventListener(type, fn) {
    if (!this.listeners.has(type)) this.listeners.set(type, []);
    this.listeners.get(type).push(fn);
  }
  removeEventListener(type, fn) {
    const l = this.listeners.get(type);
    if (l) this.listeners.set(type, l.filter((x) => x !== fn));
  }
  dispatch(type) {
    const ev = { type, target: this, preventDefault() { this.defaultPrevented = true; } };
    (this.listeners.get(type) || []).slice().forEach((fn) => fn(ev));
    return ev;
  }
  click() { if (!this.disabled) this.dispatch("click"); }
  focus() { if (this.ownerDocument) this.ownerDocument.activeElement = this; }
  walk(fn) {
    for (const c of this.children) { fn(c); c.walk(fn); }
  }
  querySelectorAll(sel) {
    const out = [];
    const groups = sel.split(",").map((s) => s.trim()).filter(Boolean).map((g) => g.split(/\s+/).map(parseCompound));
    this.walk((el) => {
      if (groups.some((chain) => matchChain(el, chain, this))) out.push(el);
    });
    return out;
  }
  querySelector(sel) { return this.querySelectorAll(sel)[0] || null; }
}

function parseCompound(str) {
  const c = { tag: null, id: null, classes: [], attrs: [] };
  const re = /^([a-zA-Z][\w-]*)|#([\w-]+)|\.([\w-]+)|\[([\w-]+)(?:=(?:"([^"]*)"|'([^']*)'|([^\]]*)))?\]/y;
  let m;
  re.lastIndex = 0;
  while (re.lastIndex < str.length && (m = re.exec(str))) {
    if (m[1]) c.tag = m[1].toLowerCase();
    else if (m[2]) c.id = m[2];
    else if (m[3]) c.classes.push(m[3]);
    else if (m[4]) c.attrs.push([m[4], m[5] ?? m[6] ?? m[7]]);
  }
  return c;
}
function matchCompound(el, c) {
  if (c.tag && el.localName !== c.tag) return false;
  if (c.id && el.id !== c.id) return false;
  if (!c.classes.every((k) => el.classList.contains(k))) return false;
  return c.attrs.every(([n, v]) => el.attrs.has(n) && (v === undefined || el.attrs.get(n) === v));
}
function matchChain(el, chain, scope) {
  if (!matchCompound(el, chain[chain.length - 1])) return false;
  let i = chain.length - 2;
  let n = el.parentNode;
  while (i >= 0 && n && n !== scope.parentNode) {
    if (n.nodeType === 1 && matchCompound(n, chain[i])) i--;
    n = n.parentNode;
  }
  return i < 0;
}

function parseHtml(src, doc) {
  const root = new Element("#root", doc);
  let cur = root;
  let i = 0;
  const tagRe = /<([a-zA-Z][\w-]*)((?:\s+[^\s=>\/]+(?:\s*=\s*(?:"[^"]*"|'[^']*'|[^\s>]+))?)*)\s*(\/?)>/y;
  const attrRe = /([^\s=>\/]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+)))?/g;
  let textBuf = "";
  const flush = () => {
    if (textBuf.trim()) {
      const decoded = textBuf.replace(/&amp;/g, "&").replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&quot;/g, "\"");
      cur.appendChild(new TextNode(decoded));
    }
    textBuf = "";
  };
  while (i < src.length) {
    if (src.startsWith("<!--", i)) { const e = src.indexOf("-->", i + 4); i = e + 3; continue; }
    if (src.startsWith("<!", i)) { i = src.indexOf(">", i) + 1; continue; }
    if (src[i] === "<" && src[i + 1] === "/") {
      flush();
      const e = src.indexOf(">", i);
      const name = src.slice(i + 2, e).trim().toLowerCase();
      let n = cur;
      while (n && n.localName !== name) n = n.parentNode;
      if (n && n.parentNode) cur = n.parentNode;
      i = e + 1; continue;
    }
    if (src[i] === "<") {
      tagRe.lastIndex = i;
      const m = tagRe.exec(src);
      if (m) {
        flush();
        const el = new Element(m[1], doc);
        let a;
        attrRe.lastIndex = 0;
        while ((a = attrRe.exec(m[2] || ""))) el.attrs.set(a[1].toLowerCase(), a[2] ?? a[3] ?? a[4] ?? "");
        cur.appendChild(el);
        i = tagRe.lastIndex;
        if (el.localName === "script" || el.localName === "style") {
          const close = src.toLowerCase().indexOf("</" + el.localName, i);
          i = src.indexOf(">", close) + 1;
        } else if (!VOID.has(el.localName) && !m[3]) {
          cur = el;
        }
        continue;
      }
    }
    textBuf += src[i++];
  }
  flush();
  return root;
}

// ---------------------------------------------------------------------------
// Page harness: real HTML + real scripts in a vm, stubbed bridges, fake clock
// ---------------------------------------------------------------------------

const settle = async (rounds = 8) => { for (let i = 0; i < rounds; i++) await new Promise((r) => setImmediate(r)); };

function realT(key, subs) {
  const entry = MESSAGES[key];
  if (!entry) return key;
  let text = entry.message;
  const subsArr = Array.isArray(subs) ? subs : (subs == null ? [] : [subs]);
  Object.entries(entry.placeholders || {}).forEach(([name, ph]) => {
    text = text.replace(new RegExp("\\$" + name + "\\$", "gi"), ph.content);
  });
  return text.replace(/\$(\d)/g, (_, d) => (subsArr[Number(d) - 1] != null ? String(subsArr[Number(d) - 1]) : ""));
}

function makeStorage(initial) {
  const data = { ...(initial || {}) };
  const calls = { set: [], remove: [], clear: 0 };
  return {
    data, calls,
    get: async (keys) => {
      if (keys == null) return { ...data };
      const list = Array.isArray(keys) ? keys : [keys];
      const out = {};
      list.forEach((k) => { if (k in data) out[k] = data[k]; });
      return out;
    },
    set: async (obj) => { calls.set.push(obj); Object.assign(data, obj); },
    remove: async (keys) => { calls.remove.push(keys); [].concat(keys).forEach((k) => { delete data[k]; }); },
    clear: async () => { calls.clear++; Object.keys(data).forEach((k) => { delete data[k]; }); }
  };
}

function loadPage(opts) {
  const html = read(path.join(WEB, opts.html));
  const clock = { now: 0, seq: 0, timers: [] };
  const doc = { activeElement: null, hidden: false, listeners: new Map() };
  const root = parseHtml(html, doc);
  doc._root = root;
  const find = (el, name) => { let f = null; el.walk((n) => { if (!f && n.localName === name) f = n; }); return f; };
  doc.documentElement = find(root, "html");
  doc.body = find(root, "body");
  doc.activeElement = doc.body;
  doc.getElementById = (id) => { let f = null; root.walk((n) => { if (!f && n.id === id) f = n; }); return f; };
  doc.createElement = (tag) => new Element(tag, doc);
  doc.querySelectorAll = (s) => root.querySelectorAll(s);
  doc.querySelector = (s) => root.querySelector(s);
  doc.addEventListener = (t, fn) => { if (!doc.listeners.has(t)) doc.listeners.set(t, []); doc.listeners.get(t).push(fn); };
  doc.removeEventListener = () => {};

  const addTimer = (fn, ms, repeat) => {
    const id = ++clock.seq;
    clock.timers.push({ id, at: clock.now + Math.max(0, ms || 0), fn, repeat: repeat ? Math.max(1, ms) : 0 });
    return id;
  };
  const sb = {
    console, Promise, Math, JSON, Date, Number, String, Array, Object, Set, Map, Proxy, Error, parseInt, parseFloat, isFinite,
    setTimeout: (fn, ms) => addTimer(fn, ms, false),
    setInterval: (fn, ms) => addTimer(fn, ms, true),
    clearTimeout: (id) => { clock.timers = clock.timers.filter((t) => t.id !== id); },
    clearInterval: (id) => { clock.timers = clock.timers.filter((t) => t.id !== id); },
    requestAnimationFrame: (fn) => addTimer(fn, 16, false),
    cancelAnimationFrame: (id) => { clock.timers = clock.timers.filter((t) => t.id !== id); },
    performance: { now: () => clock.now },
    document: doc,
    ...(opts.android ? { Android: opts.android } : {}),
    addEventListener: (t, fn) => { (sb.__wl[t] = sb.__wl[t] || []).push(fn); },
    __wl: {},
    __fire(detail) { (sb.__wl["fitshield:native-result"] || []).forEach((fn) => fn({ detail })); },
    location: { reload() { sb.__reloaded = true; } },
    matchMedia: (q) => ({ matches: !!(opts.matches && opts.matches(q)), addEventListener() {}, addListener() {} }),
    fitshield: opts.fitshield,
    AndroidBlock: opts.androidBlock,
    FitShieldI18n: {
      ready: Promise.resolve(),
      t: realT,
      categoryName: (id) => String(id || ""),
      _lang: "en",
      getLanguage() { return this._lang; },
      async setLanguage(code) { this._lang = code; }
    }
  };
  sb.self = sb;
  sb.window = sb;
  sb.globalThis = sb;
  vm.createContext(sb);
  const run = (file) => vm.runInContext(read(path.join(WEB, file)), sb, { filename: file });
  (opts.scripts || []).forEach(run);

  const page = {
    sb, doc, clock, $: (id) => doc.getElementById(id), settle,
    async advance(ms) {
      const target = clock.now + ms;
      for (;;) {
        const due = clock.timers.filter((t) => t.at <= target).sort((a, b) => a.at - b.at || a.id - b.id)[0];
        if (!due) break;
        clock.now = due.at;
        if (due.repeat) due.at += due.repeat; else clock.timers = clock.timers.filter((t) => t !== due);
        due.fn();
        await settle(2);
      }
      clock.now = target;
      await settle();
    }
  };
  return page;
}

function appBridge(o = {}) {
  const storage = o.storage || makeStorage(o.stored);
  const state = { enabled: o.enabled !== false, a11y: !!o.a11y };
  const fitshield = {
    storage,
    blocking: {
      isEnabled: async () => state.enabled,
      enable: async () => { state.enabled = true; },
      disable: async () => { state.enabled = false; },
      rulesVersion: async () => "1.0.0"
    },
    stats: { get: async () => ({ blockedVisits: 0, blockedByApp: {} }) },
    theme: { getMode: async () => "dark", setMode: async () => {} },
    recipes: { loadEntries: o.loadEntries || (async () => [{ id: "a", title: "A", totalMinutes: 5, ingredients: [], steps: [] }, { id: "b", title: "B", totalMinutes: 5, ingredients: [], steps: [] }]) },
    importExport: { export() {}, import() {} },
    tabs: { create() {} },
    appBlocking: {
      available: true,
      accessibilityEnabled: async () => state.a11y,
      overlayEnabled: async () => true,
      packageCount: async () => 10,
      list: o.list || (async () => []),
      openSettings() {}, openOverlaySettings() {},
      consentGiven: async () => true, recordConsent: async () => {}
    }
  };
  return { fitshield, storage, state };
}

async function loadApp(o = {}) {
  const bridge = appBridge(o);
  const page = loadPage({
    html: "index.html",
    scripts: ["languages.js", "theme.js", "app.js"],
    fitshield: bridge.fitshield,
    matches: o.matches
  });
  if (o.preFocus) page.$(o.preFocus).focus();
  await page.settle();
  return Object.assign(page, bridge);
}

// ---------------------------------------------------------------------------
// Part 1: android-shim.js interprets native results
// ---------------------------------------------------------------------------

function loadShim(bridge) {
  const sb = { console, Promise, JSON, Error, Object, Array, String, Boolean, Math, Number, Android: bridge };
  sb.self = sb;
  vm.createContext(sb);
  vm.runInContext(read(path.join(ROOT, "android", "web-src", "android-shim.js")), sb, { filename: "android-shim.js" });
  return sb.fitshield;
}

const asError = async (p) => { try { await p; } catch (e) { return e; } return null; };

for (const [label, ret] of [["undefined", undefined], ["empty string", ""], ["garbage", "garbage"], ["ok:true JSON", '{"action":"x","ok":true}'], ["JSON null", "null"], ["JSON number", "42"]]) {
  test(`shim: storageSet resolves when the bridge returns ${label}`, async () => {
    const s = loadShim({ storageSet: () => ret });
    await s.storage.set({ k: 1 });
  });
}

test("shim: ok:false rejects with reason, action and nativeResult", async () => {
  const s = loadShim({ storageSet: () => JSON.stringify({ action: "storageSet", ok: false, reason: "save_failed" }) });
  const e = await asError(s.storage.set({ k: 1 }));
  assert.ok(e instanceof Error);
  assert.equal(e.reason, "save_failed");
  assert.equal(e.action, "storageSet");
  assert.equal(e.nativeResult.ok, false);
});

test("shim: ok:false without a reason rejects with reason 'unknown'", async () => {
  const s = loadShim({ storageSet: () => '{"ok":false}' });
  assert.equal((await asError(s.storage.set({ k: 1 }))).reason, "unknown");
});

test("shim: a throwing bridge rejects with bridge_error and does not throw synchronously", async () => {
  const s = loadShim({ storageSet: () => { throw new Error("boom"); } });
  let p;
  assert.doesNotThrow(() => { p = s.storage.set({ k: 1 }); });
  assert.equal((await asError(p)).reason, "bridge_error");
});

test("shim: storageSetChecked is preferred over storageSet when present", async () => {
  const calls = [];
  const s = loadShim({ storageSet: (k) => { calls.push("set:" + k); }, storageSetChecked: (k) => { calls.push("checked:" + k); } });
  await s.storage.set({ a: 1 });
  assert.deepEqual(calls, ["checked:a"]);
});

test("shim: a failure reported by storageSetChecked rejects", async () => {
  const s = loadShim({ storageSet: () => '{"ok":true}', storageSetChecked: () => '{"action":"storageSet","ok":false,"reason":"save_failed"}' });
  assert.equal((await asError(s.storage.set({ a: 1 }))).reason, "save_failed");
});

test("shim: storageSet is the fallback when storageSetChecked is absent, and values are JSON-encoded", async () => {
  const calls = [];
  const s = loadShim({ storageSet: (k, v) => { calls.push([k, v]); } });
  await s.storage.set({ a: { n: 1 } });
  assert.deepEqual(calls, [["a", '{"n":1}']]);
});

test("shim: multi-key set tries every key and rejects with the FIRST failure", async () => {
  const tried = [];
  const reasons = { b: "protected_key", c: "save_failed" };
  const s = loadShim({
    storageSetChecked: (k) => {
      tried.push(k);
      return reasons[k] ? JSON.stringify({ action: "storageSet", ok: false, reason: reasons[k] }) : '{"ok":true}';
    }
  });
  const e = await asError(s.storage.set({ a: 1, b: 2, c: 3, d: 4 }));
  assert.deepEqual(tried, ["a", "b", "c", "d"], "every key attempted");
  assert.equal(e.reason, "protected_key", "first failure wins");
});

test("shim: remove and clear surface failures too", async () => {
  const s = loadShim({
    storageRemove: (k) => (k === "x" ? '{"action":"storageRemove","ok":false,"reason":"save_failed"}' : undefined),
    storageClear: () => '{"action":"storageClear","ok":false,"reason":"save_failed"}'
  });
  assert.equal((await asError(s.storage.remove(["y", "x"]))).reason, "save_failed");
  await s.storage.remove("y");
  assert.equal((await asError(s.storage.clear())).reason, "save_failed");
});

test("shim: importExport.export/import resolve with the start result", async () => {
  const s = loadShim({
    exportSettings: () => '{"action":"exportSettings","ok":false,"reason":"no_handler"}',
    importSettings: () => '{"action":"importSettings","ok":false,"reason":"no_handler"}'
  });
  const ex = await s.importExport.export();
  assert.equal(ex.ok, false);
  assert.equal(ex.reason, "no_handler");
  const im = await s.importExport.import();
  assert.equal(im.ok, false);
  assert.equal(im.reason, "no_handler");
  const old = loadShim({ exportSettings: () => undefined, importSettings: () => undefined });
  assert.notEqual((await old.importExport.export()).ok, false);
  assert.notEqual((await old.importExport.import()).ok, false);
  const throwing = loadShim({ exportSettings: () => { throw new Error("x"); } });
  assert.equal((await throwing.importExport.export()).reason, "bridge_error");
});

// ---------------------------------------------------------------------------
// Part 2: app.js shows failures and reverts the screen
// ---------------------------------------------------------------------------

const TOAST = "nativeToast";
const failErr = (reason, action) => Object.assign(new Error("native failed"), { reason, action: action || "storageSet" });

async function appWith(storageOverride, stored) {
  const storage = makeStorage(stored);
  Object.assign(storage, storageOverride(storage));
  const p = await loadApp({ a11y: true, storage, stored });
  return p;
}

test("app: the toast is a polite status region", () => {
  const root = parseHtml(read(path.join(WEB, "index.html")), {});
  const n = root.querySelector("#nativeToast");
  assert.ok(n);
  assert.equal(n.getAttribute("role"), "status");
  assert.equal(n.getAttribute("aria-live"), "polite");
});

test("app: a failed category-pill save reverts aria-pressed and announces save_failed", async () => {
  const p = await appWith((st) => ({ set: async () => { throw failErr("save_failed"); } }), { androidWelcomed: true });
  const pill = p.doc.querySelector("#appBlockPanel .pill[data-cat=\"coffee\"]");
  assert.ok(pill, "coffee pill present");
  const before = pill.getAttribute("aria-pressed");
  assert.equal(before, "true", "categories default on");
  pill.click();
  await p.settle();
  assert.equal(pill.getAttribute("aria-pressed"), before, "reverted to the real state");
  assert.equal(pill.classList.contains("on"), before === "true");
  assert.match(p.$(TOAST).textContent, /Couldn.t save that/);
  assert.equal(p.$(TOAST).dataset.kind, "error");
});

test("app: a successful category-pill save flips the pill and shows nothing", async () => {
  const p = await loadApp({ a11y: true, stored: { androidWelcomed: true } });
  const pill = p.doc.querySelector("#appBlockPanel .pill[data-cat=\"coffee\"]");
  pill.click();
  await p.settle();
  assert.equal(pill.getAttribute("aria-pressed"), "false");
  assert.equal(p.$(TOAST).textContent, "");
});

test("app: failed reset buttons say 'not reset' / 'did not complete', never success", async () => {
  const p = await appWith((st) => ({
    remove: async () => { throw failErr("save_failed", "storageRemove"); },
    clear: async () => { throw failErr("save_failed", "storageClear"); }
  }), { androidWelcomed: true });
  const confirm = async (id) => { p.$(id).click(); await p.settle(); p.$(id).click(); await p.settle(); return p.$("resetNote").textContent; };
  const stats = await confirm("resetStats");
  assert.match(stats, /not reset/i);
  assert.doesNotMatch(stats, /^Stats reset\.?$/);
  const settings = await confirm("resetSettings");
  assert.match(settings, /not reset/i);
  assert.ok(!p.sb.__reloaded, "no reload after a failed reset");
  const factory = await confirm("factoryReset");
  assert.match(factory, /did not complete/i);
  assert.ok(!p.sb.__reloaded);
  assert.match(p.$(TOAST).textContent, /Couldn.t save/);
});

test("app: a successful reset still says it was reset", async () => {
  const p = await loadApp({ a11y: true, stored: { androidWelcomed: true, blockedVisits: 3 } });
  p.$("resetStats").click(); await p.settle();
  p.$("resetStats").click(); await p.settle();
  assert.equal(p.$("resetNote").textContent, "Stats reset.");
});

test("app: a native-result with reason cancelled shows nothing", async () => {
  const p = await loadApp({ a11y: true, stored: { androidWelcomed: true } });
  p.sb.__fire({ action: "importSettings", ok: false, reason: "cancelled" });
  p.sb.__fire({ action: "exportSettings", ok: false, reason: "cancelled" });
  assert.equal(p.$(TOAST).textContent, "");
});

test("app: identical native-result events announce once (text not rewritten)", async () => {
  const p = await loadApp({ a11y: true, stored: { androidWelcomed: true } });
  const node = p.$(TOAST);
  p.sb.__fire({ action: "openUrl", ok: false, reason: "cannot_open" });
  const first = node.childNodes[0];
  assert.ok(first, "text node created");
  p.sb.__fire({ action: "openUrl", ok: false, reason: "cannot_open" });
  assert.equal(node.childNodes[0], first, "same text node: no second announcement");
  assert.equal(node.textContent, "Couldn\u2019t open that on this device.");
});

test("app: a failed save and the matching native-result event announce once", async () => {
  const p = await appWith(() => ({ set: async () => { throw failErr("save_failed"); } }), { androidWelcomed: true });
  p.doc.querySelector("#appBlockPanel .pill[data-cat=\"coffee\"]").click();
  await p.settle();
  const node = p.$(TOAST);
  const first = node.childNodes[0];
  p.sb.__fire({ action: "storageSet", ok: false, reason: "save_failed" });
  assert.equal(node.childNodes[0], first);
});

const REASONS = ["consent_required", "no_activity", "cannot_open", "blocked_url", "protected_key", "save_failed", "write_failed", "no_handler", "too_large", "newer_format", "no_settings", "invalid_backup", "bridge_error"];

test("app: every reason maps to non-empty, distinct text", async () => {
  const p = await loadApp({ a11y: true, stored: { androidWelcomed: true } });
  const seen = new Map();
  for (const reason of REASONS) {
    // clear by firing something different first so identical text is not deduped away
    p.sb.__fire({ action: "x", ok: false, reason: "__reset" + reason });
    p.sb.__fire({ action: "otherAction", ok: false, reason });
    const text = p.$(TOAST).textContent;
    assert.ok(text.trim().length > 0, `${reason} has text`);
    assert.ok(!seen.has(text), `${reason} duplicates ${seen.get(text)}`);
    seen.set(text, reason);
    assert.equal(p.$(TOAST).dataset.kind, "error");
  }
});

test("app: no_handler and save_failed are action-specific for export/import", async () => {
  const p = await loadApp({ a11y: true, stored: { androidWelcomed: true } });
  const say = (action, reason) => { p.sb.__fire({ action: "zz", ok: false, reason: "__" }); p.sb.__fire({ action, ok: false, reason }); return p.$(TOAST).textContent; };
  const gen = say("other", "no_handler");
  const exp = say("exportSettings", "no_handler");
  const imp = say("importSettings", "no_handler");
  assert.equal(new Set([gen, exp, imp]).size, 3);
  assert.match(exp, /save or share/);
  assert.match(imp, /file picker/);
  const saveGen = say("storageSet", "save_failed");
  const saveImp = say("importSettings", "save_failed");
  assert.notEqual(saveGen, saveImp);
  assert.match(saveImp, /imported settings/);
});

test("app: an unknown reason shows the generic text, and a missing reason does too", async () => {
  const p = await loadApp({ a11y: true, stored: { androidWelcomed: true } });
  p.sb.__fire({ action: "x", ok: false, reason: "never_heard_of_it" });
  assert.equal(p.$(TOAST).textContent, "Something went wrong. Try again.");
  p.sb.__fire({ action: "y", ok: false });
  assert.equal(p.$(TOAST).textContent, "Something went wrong. Try again.");
});

test("app: malformed native-result details are ignored", async () => {
  const p = await loadApp({ a11y: true, stored: { androidWelcomed: true } });
  for (const d of [null, undefined, "str", 5]) p.sb.__fire(d);
  assert.equal(p.$(TOAST).textContent, "");
});

test("app: success events for export/import show nothing in-page (native toasts own them)", async () => {
  const p = await loadApp({ a11y: true, stored: { androidWelcomed: true } });
  p.sb.__fire({ action: "exportSettings", ok: true });
  assert.equal(p.$(TOAST).textContent, "");
  p.sb.__fire({ action: "importSettings", ok: true, count: 3 });
  assert.equal(p.$(TOAST).textContent, "");
  assert.equal(p.doc.querySelector(".dialog-toast"), null);
});

test("app: the toast clears itself after the timeout", async () => {
  const p = await loadApp({ a11y: true, stored: { androidWelcomed: true } });
  p.sb.__fire({ action: "x", ok: false, reason: "cannot_open" });
  await p.advance(9001);
  assert.equal(p.$(TOAST).textContent, "");
});

// ---------------------------------------------------------------------------
// Part 3: other saves revert on rejection
// ---------------------------------------------------------------------------

async function loadAppPatched(o, patch) {
  const bridge = appBridge(o);
  patch(bridge.fitshield, bridge.storage);
  const page = loadPage({ html: "index.html", scripts: ["languages.js", "theme.js", "app.js"], fitshield: bridge.fitshield });
  await page.settle();
  return Object.assign(page, bridge);
}

const APPS = async () => [{ brandId: "foodly", displayName: "Foodly" }, { brandId: "bitez", displayName: "Bitez" }];
const brandPill = (p, id) => p.doc.querySelector(`#appList button[data-brand="${id}"]`);

test("app: a rejected per-app allow-list save leaves the app Blocked and says so", async () => {
  const p = await loadAppPatched({ a11y: true, list: APPS, stored: { androidWelcomed: true } }, (fsh, st) => {
    st.set = async () => { throw failErr("save_failed"); };
  });
  const pill = brandPill(p, "foodly");
  assert.ok(pill, "Foodly row present");
  assert.equal(pill.getAttribute("aria-pressed"), "true");
  pill.click();
  await p.settle();
  const after = brandPill(p, "foodly");
  assert.equal(after.getAttribute("aria-pressed"), "true", "still blocked: the allow was not stored");
  assert.equal(after.textContent, "Blocked");
  assert.match(after.getAttribute("aria-label"), /Foodly: Blocked/);
  assert.match(p.$(TOAST).textContent, /Couldn.t save that/);
});

test("app: a rejected un-allow leaves a previously allowed app Allowed", async () => {
  const p = await loadAppPatched({ a11y: true, list: APPS, stored: { androidWelcomed: true, appAllowBrands: ["foodly"] } }, (fsh, st) => {
    st.set = async () => { throw failErr("save_failed"); };
  });
  assert.equal(brandPill(p, "foodly").getAttribute("aria-pressed"), "false");
  brandPill(p, "foodly").click();
  await p.settle();
  assert.equal(brandPill(p, "foodly").getAttribute("aria-pressed"), "false");
  assert.equal(brandPill(p, "foodly").textContent, "Allowed");
  assert.match(p.$(TOAST).textContent, /Couldn.t save that/);
});

test("app: a successful allow flips the row to Allowed", async () => {
  const p = await loadApp({ a11y: true, list: APPS, stored: { androidWelcomed: true } });
  brandPill(p, "foodly").click();
  await p.settle();
  assert.equal(brandPill(p, "foodly").textContent, "Allowed");
  assert.deepEqual(Array.from(p.storage.data.appAllowBrands), ["foodly"]);
});

test("app: a rejected theme-mode save puts the selector and theme back", async () => {
  const p = await loadAppPatched({ a11y: true, stored: { androidWelcomed: true } }, (fsh) => {
    fsh.theme.setMode = async () => { throw failErr("save_failed"); };
  });
  const sel = p.$("themeMode");
  assert.equal(sel.value, "dark");
  const bgBefore = p.$("bgColor").value;
  const themeBefore = p.doc.documentElement.getAttribute("data-theme");
  sel.value = "light";
  await sel.dispatch("change");
  await p.settle();
  assert.equal(sel.value, "dark", "selector reverted");
  assert.equal(p.doc.documentElement.getAttribute("data-theme"), themeBefore, "theme not switched");
  assert.equal(p.$("bgColor").value, bgBefore, "colour inputs untouched");
  assert.match(p.$(TOAST).textContent, /Couldn.t save that/);
});

test("app: a successful theme-mode change applies it", async () => {
  const p = await loadApp({ a11y: true, stored: { androidWelcomed: true } });
  p.$("themeMode").value = "light";
  await p.$("themeMode").dispatch("change");
  await p.settle();
  assert.equal(p.doc.documentElement.getAttribute("data-theme"), "light");
  assert.equal(p.$(TOAST).textContent, "");
});

test("app: a rejected theme reset keeps the user's colours and says so; success restores the preset", async () => {
  const mk = async (failRemove) => {
    const p = await loadAppPatched({ a11y: true, stored: { androidWelcomed: true } }, (fsh, st) => {
      if (failRemove) st.remove = async () => { throw failErr("save_failed", "storageRemove"); };
    });
    const bg = p.$("bgColor");
    const preset = bg.value;
    bg.value = "#123456";
    await bg.dispatch("input");
    await p.settle();
    p.$(TOAST).textContent = "";
    p.$("resetTheme").click();
    await p.settle();
    return { p, bg, preset };
  };
  const bad = await mk(true);
  assert.equal(bad.bg.value, "#123456", "custom colour kept when the reset did not stick");
  assert.match(bad.p.$(TOAST).textContent, /Couldn.t save that/);
  const good = await mk(false);
  assert.equal(good.bg.value, good.preset, "preset restored when the reset stuck");
  assert.equal(good.p.$(TOAST).textContent, "");
});

// ---------------------------------------------------------------------------
// Part 4: listener-ready handshake and dialog-scoped failures
// ---------------------------------------------------------------------------

async function loadAppWithAndroid(android, stored) {
  const bridge = appBridge({ a11y: true, stored });
  const page = loadPage({ html: "index.html", scripts: ["languages.js", "theme.js", "app.js"], fitshield: bridge.fitshield, android });
  await page.settle();
  return Object.assign(page, bridge);
}

test("app: Android.resultListenerReady is called exactly once per page load", async () => {
  let n = 0;
  const p = await loadAppWithAndroid({ resultListenerReady() { n++; } }, { androidWelcomed: true });
  await p.advance(5000);
  assert.equal(n, 1);
  assert.equal((p.sb.__wl["fitshield:native-result"] || []).length, 1, "listener registered");
  let m = 0;
  await loadAppWithAndroid({ resultListenerReady() { m++; } }, { androidWelcomed: true });
  assert.equal(m, 1, "a fresh load signals again");
});

test("app: a bridge without resultListenerReady, or one that throws, does not break the page", async () => {
  const bare = await loadAppWithAndroid({}, { androidWelcomed: true });
  bare.sb.__fire({ action: "x", ok: false, reason: "cannot_open" });
  assert.match(bare.$(TOAST).textContent, /open that/);
  const thrower = await loadAppWithAndroid({ resultListenerReady() { throw new Error("boom"); } }, { androidWelcomed: true });
  thrower.sb.__fire({ action: "x", ok: false, reason: "cannot_open" });
  assert.match(thrower.$(TOAST).textContent, /open that/);
  const none = await loadApp({ a11y: true, stored: { androidWelcomed: true } });
  assert.equal(none.sb.__wl["fitshield:native-result"].length, 1);
});

test("app: while a dialog is open failures go to its .dialog-toast, not #nativeToast; closing clears it", async () => {
  const p = await loadApp({ a11y: true });   // not welcomed: the welcome dialog opens
  const dlg = p.$("welcome");
  assert.ok(!dlg.hidden, "welcome dialog open");
  assert.equal(p.doc.querySelector(".dialog-toast"), null, "created lazily");
  p.sb.__fire({ action: "x", ok: false, reason: "cannot_open" });
  const dt = dlg.querySelector(".dialog-toast");
  assert.ok(dt, "dialog toast created inside the dialog");
  assert.equal(dt.getAttribute("role"), "status");
  assert.equal(dt.getAttribute("aria-live"), "polite");
  assert.equal(dt.getAttribute("aria-atomic"), "true");
  assert.equal(dt.parentNode, dlg);
  assert.equal(dt.textContent, "Couldn\u2019t open that on this device.");
  assert.equal(p.$(TOAST).textContent, "", "page toast not used (announced once)");
  p.sb.__fire({ action: "y", ok: false, reason: "blocked_url" });
  assert.equal(dlg.querySelectorAll(".dialog-toast").length, 1, "one live region reused");
  assert.equal(p.$(TOAST).textContent, "");
  p.$("welcomeGo").click();
  await p.settle();
  assert.ok(dlg.hidden, "dialog closed");
  assert.equal(dt.textContent, "", "closeDialog clears the dialog toast");
  p.sb.__fire({ action: "z", ok: false, reason: "no_activity" });
  assert.match(p.$(TOAST).textContent, /isn.t ready/);
  assert.equal(dt.textContent, "", "dialog toast stays empty after close");
});

// ---------------------------------------------------------------------------
// Part 4: the dashboard shows what is true, and all of it
// ---------------------------------------------------------------------------

test("app: the unlock field shows the length Open anyway will grant after an extension backup restore", async () => {
  // AppBlockPolicy.unlockMinutes reads appUnlockMinutes and falls back to
  // passDurationMinutes, which an imported extension backup carries alone. The
  // field read only appUnlockMinutes and showed 5 while the block screen
  // granted 15.
  const p = await loadApp({ a11y: true, stored: { androidWelcomed: true, passDurationMinutes: 15 } });
  assert.equal(String(p.$("appUnlockMinutes").value), "15");
});

test("app: an explicit app unlock length still wins over the extension pass length", async () => {
  const p = await loadApp({ a11y: true, stored: { androidWelcomed: true, appUnlockMinutes: 7, passDurationMinutes: 15 } });
  assert.equal(String(p.$("appUnlockMinutes").value), "7");
});

test("app: a stored unlock length is shown inside the range the policy honours", async () => {
  const p = await loadApp({ a11y: true, stored: { androidWelcomed: true, appUnlockMinutes: 99999 } });
  const shown = Number(p.$("appUnlockMinutes").value);
  assert.ok(shown >= 1 && shown <= 240, `showed ${shown}, which AppBlockPolicy would clamp`);
});

const manyApps = (count) => async () =>
  Array.from({ length: count }, (_, i) => ({ brandId: `b${i}`, displayName: `App ${String(i).padStart(4, "0")}` }));

test("app: a long app list says how much of it is showing", async () => {
  const p = await loadApp({ a11y: true, list: manyApps(300), stored: { androidWelcomed: true } });
  const rows = p.doc.querySelectorAll("#appList button[data-brand]");
  assert.ok(rows.length > 0 && rows.length < 300, "precondition: the list is capped");
  assert.match(p.$("appList").textContent, new RegExp(`Showing ${rows.length} of 300 apps`));
});

test("app: an app the user allowed is listed even when it sorts past the cap", async () => {
  const p = await loadApp({ a11y: true, list: manyApps(300), stored: { androidWelcomed: true, appAllowBrands: ["b250"] } });
  const pill = brandPill(p, "b250");
  assert.ok(pill, "an Allowed app must be visible without searching for it");
  assert.equal(pill.textContent, "Allowed");
});

test("app: a short app list has no 'showing' line", async () => {
  const p = await loadApp({ a11y: true, list: APPS, stored: { androidWelcomed: true } });
  assert.doesNotMatch(p.$("appList").textContent, /Showing/);
});

test("app: every language is in the picker without typing", async () => {
  const p = await loadApp({ a11y: true, stored: { androidWelcomed: true } });
  const offered = (p.sandbox || p.window || p.ctx || {}).FITSHIELD_LANGUAGE_OPTIONS;
  const rows = p.doc.querySelectorAll("#langResults button[data-lang]").map((b) => b.dataset.lang);
  const expected = (offered || []).filter((o) => o.value).length;
  assert.ok(rows.length >= 83, `only ${rows.length} languages drawn`);
  if (expected) {
    assert.equal(rows.length, expected);
  }
  ["pt_BR", "sw", "am"].forEach((code) => assert.ok(rows.includes(code), `${code} is not reachable without typing`));
});

test("app: the corner radius slider can be set to 0", async () => {
  const p = await loadApp({ a11y: true, stored: { androidWelcomed: true } });
  const range = p.$("radiusRange");
  range.value = "0";
  if (range.dispatch) {
    await range.dispatch("input");
  } else {
    (range._listeners && range._listeners.input || []).forEach((fn) => fn({ target: range }));
  }
  await p.settle();

  assert.equal(String(p.$("radiusValue").textContent), "0");
  assert.equal(p.storage.data.themeColors.radius, 0);
});
