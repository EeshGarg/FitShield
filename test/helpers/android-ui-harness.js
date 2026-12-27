"use strict";
/**
 * Shared harness for the Android WebView UI tests: a small DOM, the real page
 * markup and scripts run in a vm, stubbed bridges, a fake clock. Extracted from
 * android-ui-behaviour.test.js so that android-encrypted-backup-ui.test.js can
 * require it instead of reading another test's source (test-isolation).
 */
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");
const ROOT = path.join(__dirname, "..", "..");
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

// ---------------------------------------------------------------------------
// Bridge stubs
// ---------------------------------------------------------------------------

const { boolOf } = require("./bool-of-table");

function appBridge(o = {}) {
  const storage = o.storage || makeStorage(o.stored);
  const state = { enabled: o.enabled !== false, a11y: !!o.a11y };
  const fitshield = {
    storage,
    blocking: {
      isEnabled: async () => state.enabled,
      flags: async (spec) => { // the shim's rule: Kotlin boolOf over the stored value
        const out = {};
        for (const k of Object.keys(spec)) {
          const v = (await storage.get(k))[k];
          out[k] = v === undefined ? !!spec[k] : boolOf(typeof v === "string" ? v : JSON.stringify(v), !!spec[k]);
        }
        return out;
      },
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

async function loadBlock(seconds, matches) {
  const calls = [];
  const info = { displayName: "Foodly", category: "delivery", timerSeconds: seconds, unlockMinutes: 5 };
  const page = loadPage({
    html: "block.html",
    scripts: ["theme.js", "block.js"],
    matches,
    fitshield: {
      storage: makeStorage(),
      stats: { get: async () => ({ blockedVisits: 3 }) },
      recipes: { load: async () => null },
      tabs: { create() {} }
    },
    androidBlock: { getInfo: () => JSON.stringify(info), leave: () => calls.push("leave"), unlock: (m) => calls.push("unlock:" + m), openFitShield: () => calls.push("openFs") }
  });
  await page.settle();
  page.calls = calls;
  return page;
}


module.exports = { loadApp, loadBlock, Element, TextNode, MESSAGES, RES, ROOT, VOID, WEB, kebab, read, settle, boolOf, appBridge, loadPage, makeStorage, matchChain, matchCompound, parseCompound, parseHtml, realT };
