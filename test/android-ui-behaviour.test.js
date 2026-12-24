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
    location: { reload() { sb.__reloaded = true; } },
    matchMedia: (q) => ({
      get matches() { return !!(opts.matches && opts.matches(q)); },
      addEventListener(type, fn) { if (opts.mediaListeners) opts.mediaListeners.push(fn); },
      addListener(fn) { if (opts.mediaListeners) opts.mediaListeners.push(fn); }
    }),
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
    theme: { getMode: async () => o.themeMode || "dark", setMode: async (m) => { o.themeMode = m; } },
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
    matches: o.matches,
    mediaListeners: o.mediaListeners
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

const reduceMotion = (q) => /prefers-reduced-motion:\s*reduce/.test(q);

// ---------------------------------------------------------------------------
// 1. block.js countdown under reduced motion
// ---------------------------------------------------------------------------

test("block: markup has a polite status region for the countdown", () => {
  const html = read(path.join(WEB, "block.html"));
  const doc = {};
  const root = parseHtml(html, doc);
  const node = root.querySelector("#timerAnnounce");
  assert.ok(node, "#timerAnnounce exists");
  assert.equal(node.getAttribute("role"), "status");
});

test("block: reduced motion keeps the countdown; Open anyway stays disabled until it ends", async () => {
  const N = 12;
  const p = await loadBlock(N, reduceMotion);
  assert.equal(p.sb.matchMedia("(prefers-reduced-motion: reduce)").matches, true);
  const btn = p.$("openAnyway");
  assert.ok(btn.disabled, "disabled at start");
  assert.equal(btn.textContent, `${realT("openButton")} Foodly · ${N}s`);
  await p.advance(1000);
  assert.ok(btn.disabled);
  assert.equal(btn.textContent, `${realT("openButton")} Foodly · ${N - 1}s`, "label shows the countdown");
  await p.advance((N - 2) * 1000);
  assert.ok(btn.disabled, "still disabled one second before the end");
  assert.equal(btn.textContent, `${realT("openButton")} Foodly · 1s`);
  btn.click();
  assert.deepEqual(Array.from(p.calls), [], "a disabled button does not unlock");
  await p.advance(1000);
  assert.ok(!btn.disabled, "enabled once N seconds have passed");
  assert.equal(btn.textContent, `${realT("openButton")} Foodly`);
  btn.click();
  assert.deepEqual(Array.from(p.calls), ["unlock:5"]);
});

test("block: #timerAnnounce speaks at 60/30/10/5 and the done message at 0", async () => {
  const N = 60;
  const p = await loadBlock(N, reduceMotion);
  const live = p.$("timerAnnounce");
  const spoken = new Map();      // seconds left -> text showing at that moment
  const changes = [];
  let last = "";   // nothing spoken before the page started
  const sample = (left) => {
    spoken.set(left, live.textContent);
    if (live.textContent !== last) { changes.push([left, live.textContent]); last = live.textContent; }
  };
  sample(N);
  for (let left = N - 1; left >= 0; left--) { await p.advance(1000); sample(left); }
  assert.deepEqual(changes.map((c) => c[0]), [60, 30, 10, 5, 0], "exactly the milestone ticks announce");
  [60, 30, 10, 5].forEach((s) => {
    const want = realT("timerRemainingAnnounce", [String(s)]);
    assert.ok(want.includes(String(s)), "message carries the number");
    assert.equal(spoken.get(s), want, `announce at ${s}`);
  });
  assert.equal(spoken.get(0), realT("timerDoneAnnounce"));
  assert.equal(spoken.get(45), realT("timerRemainingAnnounce", ["60"]), "no announcement between milestones");
});

test("block: a short timer announces only the milestones it reaches", async () => {
  const p = await loadBlock(8, reduceMotion);
  const live = p.$("timerAnnounce");
  assert.equal(live.textContent, "", "8 s start is not a milestone");
  for (let i = 0; i < 3; i++) await p.advance(1000);        // left = 5
  assert.equal(live.textContent, realT("timerRemainingAnnounce", ["5"]));
  await p.advance(5000);
  assert.equal(live.textContent, realT("timerDoneAnnounce"));
  assert.ok(!p.$("openAnyway").disabled);
});

test("block: no timer configured enables Open anyway immediately", async () => {
  const p = await loadBlock(0, reduceMotion);
  assert.ok(!p.$("openAnyway").disabled);
});

// ---------------------------------------------------------------------------
// 2 + 3. aria-pressed state on pills
// ---------------------------------------------------------------------------

test("app: every category pill's aria-pressed matches stored state, and clicking flips it", async () => {
  const p = await loadApp({ stored: { androidWelcomed: true, appBlockCoffee: false, appBlockDelivery: true, appBlockMealKit: false } });
  const pills = p.doc.querySelectorAll(".pill[data-cat]");
  assert.equal(pills.length, 7);
  const keyOf = { delivery: "appBlockDelivery", fast_food: "appBlockFastFood", restaurant: "appBlockRestaurant", grocery: "appBlockGrocery", coffee: "appBlockCoffee", dessert: "appBlockDessert", meal_kit: "appBlockMealKit" };
  pills.forEach((pill) => {
    const stored = p.storage.data[keyOf[pill.dataset.cat]];
    const want = stored === undefined ? true : !!stored;
    assert.equal(pill.getAttribute("aria-pressed"), String(want), pill.dataset.cat);
    assert.equal(pill.classList.contains("on"), want, pill.dataset.cat + " .on");
  });
  const coffee = pills.find((x) => x.dataset.cat === "coffee");
  coffee.click(); await p.settle();
  assert.equal(coffee.getAttribute("aria-pressed"), "true");
  assert.ok(coffee.classList.contains("on"));
  assert.equal(p.storage.data.appBlockCoffee, true, "persisted");
  const delivery = pills.find((x) => x.dataset.cat === "delivery");
  delivery.click(); await p.settle();
  assert.equal(delivery.getAttribute("aria-pressed"), "false");
  assert.ok(!delivery.classList.contains("on"));
  assert.equal(p.storage.data.appBlockDelivery, false);
  delivery.click(); await p.settle();
  assert.equal(delivery.getAttribute("aria-pressed"), "true");
});

test("app list: pills carry aria-pressed and a '<name>: Blocked|Allowed' label, kept in step on click", async () => {
  const list = async () => [{ displayName: "Zed Pizza", brandId: "zed" }, { displayName: "Alpha Burger", brandId: "alpha" }];
  const p = await loadApp({ stored: { androidWelcomed: true, appAllowBrands: ["zed"] }, list });
  const get = (brand) => p.doc.querySelectorAll("button[data-brand]").find((b) => b.dataset.brand === brand);
  const alpha = get("alpha"), zed = get("zed");
  assert.equal(alpha.getAttribute("aria-label"), "Alpha Burger: Blocked");
  assert.equal(alpha.getAttribute("aria-pressed"), "true");
  assert.equal(zed.getAttribute("aria-label"), "Zed Pizza: Allowed");
  assert.equal(zed.getAttribute("aria-pressed"), "false");
  alpha.click(); await p.settle();
  const alpha2 = get("alpha");
  assert.equal(alpha2.getAttribute("aria-label"), "Alpha Burger: Allowed");
  assert.equal(alpha2.getAttribute("aria-pressed"), "false");
  assert.deepEqual(Array.from(p.storage.data.appAllowBrands).sort(), ["alpha", "zed"]);
  assert.equal(p.doc.activeElement, alpha2, "focus returns to the rebuilt control");
});

test("language buttons: aria-pressed marks the current language and the name is in the label", async () => {
  const p = await loadApp({ stored: { androidWelcomed: true } });
  const opts = p.sb.FITSHIELD_LANGUAGE_OPTIONS.filter((o) => o.value);
  const nameOf = (o) => { const n = realT(o.labelKey); return n && n !== o.labelKey ? n : (o.native || o.value); };
  const btns = p.doc.querySelectorAll("#langResults button[data-lang]");
  assert.ok(btns.length > 10);
  const en = btns.find((b) => b.dataset.lang === "en");
  const ja = btns.find((b) => b.dataset.lang === "ja");
  assert.equal(en.getAttribute("aria-pressed"), "true");
  assert.equal(en.getAttribute("aria-label"), `${nameOf(opts.find((o) => o.value === "en"))} (selected)`);
  assert.equal(ja.getAttribute("aria-pressed"), "false");
  const jaName = nameOf(opts.find((o) => o.value === "ja"));
  assert.equal(ja.getAttribute("aria-label"), jaName);
  assert.ok(jaName.length > 0 && jaName !== "Use", "label is the language name, not the visible 'Use'");
  ja.click(); await p.settle();
  const again = p.doc.querySelectorAll("#langResults button[data-lang]");
  assert.equal(again.find((b) => b.dataset.lang === "ja").getAttribute("aria-pressed"), "true");
  assert.equal(again.find((b) => b.dataset.lang === "en").getAttribute("aria-pressed"), "false");
  assert.equal(p.doc.activeElement, again.find((b) => b.dataset.lang === "ja"));
});

// ---------------------------------------------------------------------------
// 4. load failures are not reported as empty
// ---------------------------------------------------------------------------

test("recipes: a rejected load is not '0 alternatives.' and offers Try again, which recovers", async () => {
  let fail = true;
  const rows = [{ id: "a", title: "A", totalMinutes: 5, ingredients: [], steps: [] }, { id: "b", title: "B", totalMinutes: 5, ingredients: [], steps: [] }];
  const p = await loadApp({ stored: { androidWelcomed: true }, loadEntries: async () => { if (fail) throw new Error("bridge down"); return rows; } });
  const count = p.$("recipeCount");
  assert.notEqual(count.textContent, "0 alternatives.");
  assert.ok(count.textContent.length > 0, "the failure is stated");
  const retry = p.$("recipeList").querySelectorAll("button").find((b) => b.textContent === "Try again");
  assert.ok(retry, "Try again button exists");
  fail = false;
  retry.click(); await p.settle();
  assert.equal(count.textContent, "2 alternatives.");
  assert.equal(p.$("recipeList").querySelectorAll("button").filter((b) => b.textContent === "Try again").length, 0);
});

test("app list: a rejected list() is not 'No apps mapped yet.' and offers Try again, which recovers", async () => {
  let fail = true;
  const list = async () => { if (fail) throw new Error("bridge down"); return [{ displayName: "Alpha", brandId: "alpha" }]; };
  const p = await loadApp({ stored: { androidWelcomed: true }, list });
  const ul = p.$("appList");
  assert.ok(!/No apps mapped yet\./.test(ul.textContent), ul.textContent);
  const retry = ul.querySelectorAll("button").find((b) => b.textContent === "Try again");
  assert.ok(retry, "Try again button exists");
  fail = false;
  retry.click(); await p.settle();
  assert.ok(ul.querySelectorAll("button[data-brand]").length === 1, "list recovered");
});

test("app list: an empty (successful) list still says 'No apps mapped yet.'", async () => {
  const p = await loadApp({ stored: { androidWelcomed: true }, list: async () => [] });
  assert.ok(/No apps mapped yet\./.test(p.$("appList").textContent));
});

// ---------------------------------------------------------------------------
// 5. status honesty
// ---------------------------------------------------------------------------

test("status: enabled but accessibility not granted is not announced as On", async () => {
  const p = await loadApp({ enabled: true, a11y: false, stored: { androidWelcomed: true } });
  assert.ok(!/^On/.test(p.$("statusText").textContent), p.$("statusText").textContent);
  assert.ok(!p.$("status").classList.contains("on"), "status dot not lit");
  assert.ok(!p.doc.documentElement.classList.contains("on"), "accent bloom not lit");
});

test("status: accessibility granted reads On, switched off reads the catalog Off wording", async () => {
  const on = await loadApp({ enabled: true, a11y: true, stored: { androidWelcomed: true } });
  assert.ok(/^On/.test(on.$("statusText").textContent));
  assert.ok(on.$("status").classList.contains("on"));
  const off = await loadApp({ enabled: false, a11y: true, stored: { androidWelcomed: true } });
  assert.equal(off.$("statusText").textContent, MESSAGES.androidStatusOff.message);
  assert.ok(!off.$("status").classList.contains("on"));
});

// ---------------------------------------------------------------------------
// 6. first-run dialog
// ---------------------------------------------------------------------------

test("welcome: first run opens a modal dialog, focuses Get started, inerts the rest; dismissing restores", async () => {
  const p = await loadApp({ preFocus: "toggle" });
  const dlg = p.$("welcome");
  assert.ok(!dlg.hidden, "shown on first run");
  assert.equal(dlg.getAttribute("role"), "dialog");
  assert.equal(dlg.getAttribute("aria-modal"), "true");
  const labelled = p.$(dlg.getAttribute("aria-labelledby"));
  assert.ok(labelled && labelled.textContent.trim().length > 0, "aria-labelledby resolves to a heading with text");
  assert.equal(p.doc.activeElement, p.$("welcomeGo"));
  const others = p.doc.body.children.filter((n) => n !== dlg && n.localName !== "script");
  assert.ok(others.length > 2);
  others.forEach((n) => assert.ok(n.hasAttribute("inert"), `<${n.localName}${n.id ? "#" + n.id : ""}> is inert`));
  assert.ok(!dlg.hasAttribute("inert"));
  p.$("welcomeGo").click(); await p.settle();
  assert.ok(dlg.hidden);
  p.doc.body.children.forEach((n) => assert.ok(!n.hasAttribute("inert"), "inert removed"));
  assert.equal(p.doc.activeElement, p.$("toggle"), "focus restored to where it was");
  assert.equal(p.storage.data.androidWelcomed, true, "dismissal persisted");
});

test("welcome: not shown again once androidWelcomed is set", async () => {
  const p = await loadApp({ stored: { androidWelcomed: true } });
  assert.ok(p.$("welcome").hidden);
  p.doc.body.children.forEach((n) => assert.ok(!n.hasAttribute("inert")));
});

// ---------------------------------------------------------------------------
// 7. destructive-action arming is spoken
// ---------------------------------------------------------------------------

test("reset: #resetNote is a status region and receives the 'removes' text when armed", async () => {
  const p = await loadApp({ stored: { androidWelcomed: true, blockedVisits: 4 } });
  const note = p.$("resetNote");
  assert.equal(note.getAttribute("role"), "status");
  for (const id of ["resetStats", "resetSettings", "factoryReset"]) {
    note.textContent = "";
    const btn = p.$(id);
    const original = btn.textContent;
    btn.click(); await p.settle();
    assert.match(note.textContent, /removes/, id);
    assert.equal(btn.textContent, "Tap again to confirm");
    await p.advance(3000);
    assert.equal(btn.textContent, original, id + " disarms after 3 s");
    assert.equal(note.textContent, MESSAGES.androidResetCancelled.message.replace("$1", original), id + " announces the disarm");
  }
  assert.equal(p.storage.calls.remove.length, 0, "arming alone removes nothing");
  p.$("resetStats").click(); await p.settle();
  p.$("resetStats").click(); await p.settle();
  assert.equal(p.storage.calls.remove.length, 1, "second tap performs it");
  assert.ok(p.storage.calls.remove[0].includes("blockedVisits"));
  assert.equal(note.textContent, "Stats reset.");
});

// ---------------------------------------------------------------------------
// 8. static CSS / resources
// ---------------------------------------------------------------------------

const stripCssComments = (s) => s.replace(/\/\*[\s\S]*?\*\//g, "");
const CSS = stripCssComments(read(path.join(WEB, "fitshield.css")));
function cssRules(css) {
  const out = [];
  const re = /([^{}]+)\{([^{}]*)\}/g;
  let m;
  while ((m = re.exec(css))) out.push({ selector: m[1].trim(), body: m[2] });
  return out;
}
const RULES = cssRules(CSS);
const decl = (body, prop) => { const m = new RegExp("(?:^|;|\\s)" + prop + "\\s*:\\s*([^;]+)", "i").exec(body); return m ? m[1].trim() : null; };

test("css: logical properties only (no margin-left / margin-right / padding-left)", () => {
  for (const prop of ["margin-left", "margin-right", "padding-left", "padding-right"]) {
    assert.ok(!new RegExp("(^|[;{\\s])" + prop + "\\s*:").test(CSS), prop + " breaks RTL");
  }
});

test("css: .pill, button and details>summary have min-height of at least 44px", () => {
  const minFor = (re) => {
    const heights = RULES.filter((r) => re.test(r.selector) && decl(r.body, "min-height")).map((r) => parseFloat(decl(r.body, "min-height")));
    assert.ok(heights.length > 0, "a min-height rule for " + re);
    return Math.max(...heights);
  };
  assert.ok(minFor(/(^|,)\s*\.pill\s*(,|$)/) >= 44, ".pill");
  assert.ok(minFor(/(^|,)\s*button\s*(,|$)/) >= 44, "button");
  assert.ok(minFor(/summary\s*(,|$)/) >= 44, "summary");
});

test("css: the title gradients animate once, never infinitely", () => {
  ["header h1", "h2[data-i18n=\"protectionStatusHeading\"]"].forEach((sel) => {
    const rule = RULES.find((r) => r.selector === sel);
    assert.ok(rule, sel + " rule exists");
    const anim = decl(rule.body, "animation");
    assert.ok(anim, sel + " has an animation");
    assert.ok(!/infinite/.test(anim), sel + " animation: " + anim);
  });
  const reduced = /@media \(prefers-reduced-motion: reduce\)\s*\{\s*\*[^{}]*\{[^{}]*animation-iteration-count:\s*1\s*!important/.test(CSS);
  assert.ok(reduced, "reduced-motion rule caps every animation to one iteration");
});

test("res: values-night theme sets a windowBackground that resolves to a defined colour", () => {
  const xml = read(path.join(RES, "values-night", "themes.xml"));
  const m = /<item name="android:windowBackground">@color\/([\w]+)<\/item>/.exec(xml);
  assert.ok(m, "windowBackground item present");
  const colors = read(path.join(RES, "values", "colors.xml"));
  assert.match(colors, new RegExp(`<color name="${m[1]}">`), "referenced colour is defined");
  assert.equal(m[1], "fitshield_bg_dark");
});

test("res: no XML comment under res/ contains a double hyphen", () => {
  const files = [];
  (function walk(dir) {
    for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
      const p = path.join(dir, e.name);
      if (e.isDirectory()) walk(p); else if (/\.xml$/i.test(e.name)) files.push(p);
    }
  })(RES);
  assert.ok(files.length > 3);
  files.forEach((f) => {
    const text = read(f);
    const re = /<!--([\s\S]*?)-->/g;
    let m;
    while ((m = re.exec(text))) {
      assert.ok(!m[1].includes("--"), `${path.relative(ROOT, f)} has "--" inside a comment`);
      assert.ok(!m[1].endsWith("-"), `${path.relative(ROOT, f)} comment ends with a hyphen`);
    }
  });
});

// ---------------------------------------------------------------------------
// 9. WCAG contrast, computed
// ---------------------------------------------------------------------------

function parseColor(s) {
  s = s.trim();
  let m = /^#([0-9a-f]{3}|[0-9a-f]{6})$/i.exec(s);
  if (m) {
    let h = m[1];
    if (h.length === 3) h = h.split("").map((c) => c + c).join("");
    return { r: parseInt(h.slice(0, 2), 16), g: parseInt(h.slice(2, 4), 16), b: parseInt(h.slice(4, 6), 16), a: 1 };
  }
  m = /^rgba?\(\s*([\d.]+)\s*,\s*([\d.]+)\s*,\s*([\d.]+)\s*(?:,\s*([\d.]+)\s*)?\)$/i.exec(s);
  if (m) return { r: +m[1], g: +m[2], b: +m[3], a: m[4] === undefined ? 1 : +m[4] };
  throw new Error("unparseable colour: " + s);
}
function splitTop(s) {
  const parts = []; let depth = 0, cur = "";
  for (const ch of s) {
    if (ch === "(") depth++;
    if (ch === ")") depth--;
    if (ch === "," && depth === 0) { parts.push(cur.trim()); cur = ""; } else cur += ch;
  }
  parts.push(cur.trim());
  return parts;
}
function mixColors(a, pa, b) {
  const pb = 1 - pa;
  const alpha = a.a * pa + b.a * pb;
  const ch = (k) => (alpha === 0 ? 0 : (a[k] * a.a * pa + b[k] * b.a * pb) / alpha);
  return { r: ch("r"), g: ch("g"), b: ch("b"), a: alpha };
}
function substituteVars(value, vars, depth = 0) {
  if (depth > 20) throw new Error("var() cycle");
  return value.replace(/var\(\s*(--[\w-]+)\s*(?:,[^)]*)?\)/g, (_, name) => {
    if (!(name in vars)) throw new Error("undefined custom property " + name);
    return substituteVars(vars[name], vars, depth + 1);
  });
}
function evalColor(expr) {
  expr = expr.trim();
  const m = /^color-mix\((.*)\)$/s.exec(expr);
  if (!m) return parseColor(expr);
  const [space, A, B] = splitTop(m[1]);
  assert.match(space, /^in srgb$/);
  const pct = (s) => { const x = /\s([\d.]+)%\s*$/.exec(s); return x ? { c: s.slice(0, x.index), p: +x[1] / 100 } : { c: s, p: null }; };
  const a = pct(A), b = pct(B);
  const pa = a.p !== null ? a.p : (b.p !== null ? 1 - b.p : 0.5);
  return mixColors(evalColor(a.c), pa, evalColor(b.c));
}
const over = (fg, bg) => ({ r: fg.r * fg.a + bg.r * (1 - fg.a), g: fg.g * fg.a + bg.g * (1 - fg.a), b: fg.b * fg.a + bg.b * (1 - fg.a), a: 1 });
const lin = (v) => { v /= 255; return v <= 0.03928 ? v / 12.92 : Math.pow((v + 0.055) / 1.055, 2.4); };
const lum = (c) => 0.2126 * lin(c.r) + 0.7152 * lin(c.g) + 0.0722 * lin(c.b);
const ratio = (a, b) => { const [hi, lo] = [lum(a), lum(b)].sort((x, y) => y - x); return (hi + 0.05) / (lo + 0.05); };
const hex = (c) => "#" + [c.r, c.g, c.b].map((v) => Math.round(v).toString(16).padStart(2, "0")).join("");

function declarations(body) {
  const out = {};
  body.split(";").forEach((d) => { const i = d.indexOf(":"); if (i > 0) out[d.slice(0, i).trim()] = d.slice(i + 1).trim(); });
  return out;
}
const ruleVars = (selector) => {
  const r = RULES.find((x) => x.selector === selector);
  assert.ok(r, "CSS rule " + selector);
  const all = declarations(r.body);
  return Object.fromEntries(Object.entries(all).filter(([k]) => k.startsWith("--")));
};

// Runtime values theme.js writes inline on <html> for a preset (what a user who
// never touches the colour pickers actually gets).
function runtimeVars(mode) {
  const sb = { document: { documentElement: { style: { setProperty(k, v) { out[k] = v; } } } }, self: null, matchMedia: () => ({ matches: false }) };
  const out = {};
  sb.self = sb;
  vm.createContext(sb);
  vm.runInContext(read(path.join(WEB, "theme.js")), sb);
  const T = sb.FitShieldTheme;
  T.applyThemeColors({ ...T.PRESETS[mode] });
  return { out, presets: T.PRESETS[mode] };
}

function themeModel(mode, runtime, accentOverride) {
  let vars = { ...ruleVars(":root") };
  if (mode === "light") Object.assign(vars, ruleVars("html[data-theme=\"light\"]"));
  if (runtime) Object.assign(vars, runtimeVars(mode).out);
  if (accentOverride) vars["--accent"] = accentOverride;
  const get = (name) => evalColor(substituteVars(vars[name], vars));
  const bg = get("--bg");
  const panel = over(get("--panel"), bg);
  const soft = over(get("--panel-soft"), panel);
  const bloom = get("--glass-bloom");
  const surfaces = {
    bg,
    panel,
    "panel+bloom": over(bloom, panel),
    soft,
    "soft+bloom": over(bloom, soft)
  };
  return { vars, get, surfaces, bg };
}

const CONTRAST_CASES = [];
for (const mode of ["dark", "light"]) for (const runtime of [false, true]) CONTRAST_CASES.push({ mode, runtime });


for (const { mode, runtime } of CONTRAST_CASES) {
  const where = `${mode} theme, ${runtime ? "runtime preset from theme.js" : "stylesheet defaults"}`;

  test(`contrast (${where}): --text on --bg and every glass surface is at least 4.5:1`, (t) => {
    const m = themeModel(mode, runtime);
    const text = m.get("--text");
    for (const [name, surf] of Object.entries(m.surfaces)) {
      const r = ratio(text, surf);
      t.diagnostic(`${where}: --text ${hex(text)} on ${name} ${hex(surf)} = ${r.toFixed(2)}`);
      assert.ok(r >= 4.5, `--text on ${name}: ${r.toFixed(2)}`);
    }
  });

  // --accent-text is body-size text (.item .c at .9rem, .ok), so the normal-text
  // threshold of 4.5 applies on every surface it can sit on.
  test(`contrast (${where}): --accent-text on --bg and panel/card surfaces is at least 4.5:1`, (t) => {
    const m = themeModel(mode, runtime);
    const ink = m.get("--accent-text");
    for (const [name, surf] of Object.entries(m.surfaces)) {
      const r = ratio(ink, surf);
      t.diagnostic(`${where}: --accent-text ${hex(ink)} on ${name} ${hex(surf)} = ${r.toFixed(2)}`);
      assert.ok(r >= 4.5, `--accent-text ${hex(ink)} on ${name} ${hex(surf)}: ${r.toFixed(2)}`);
    }
  });

  // --muted is used for .note / .l / footer at .74-.88rem: normal text.
  test(`contrast (${where}): --muted on --bg and glass surfaces is at least 4.5:1`, (t) => {
    const m = themeModel(mode, runtime);
    const mutedRaw = m.get("--muted");
    for (const [name, surf] of Object.entries(m.surfaces)) {
      const fg = over(mutedRaw, surf);
      const r = ratio(fg, surf);
      t.diagnostic(`${where}: --muted ${hex(fg)} on ${name} ${hex(surf)} = ${r.toFixed(2)}`);
      assert.ok(r >= 4.5, `--muted on ${name}: ${r.toFixed(2)}`);
    }
  });

  test(`contrast (${where}): text on accent fills (--accent-ink on --accent) is at least 4.5:1`, (t) => {
    const m = themeModel(mode, runtime);
    const r = ratio(m.get("--accent-ink"), m.get("--accent"));
    t.diagnostic(`${where}: --accent-ink ${hex(m.get("--accent-ink"))} on --accent ${hex(m.get("--accent"))} = ${r.toFixed(2)}`);
    assert.ok(r >= 4.5, r.toFixed(2));
  });

  // Gradient headings. The h1 (1.4rem bold = large text) needs 3:1 and sits on
  // --bg. The stats h2 is 1rem bold (NOT large text) and sits on a panel, so
  // each of its stops needs 4.5:1 on every panel surface.
  const stopsOf = (selector, m) => {
    const rule = RULES.find((r) => r.selector === selector);
    assert.ok(rule, selector);
    const g = decl(rule.body, "background");
    const names = [...g.matchAll(/var\((--[\w-]+)\)/g)].map((x) => x[1]);
    assert.ok(names.length >= 3, "gradient stops found in " + selector);
    return names.map((n) => [n, m.get(n)]);
  };
  test(`contrast (${where}): header h1 gradient stops are at least 3:1 on --bg (large text)`, (t) => {
    const m = themeModel(mode, runtime);
    for (const [name, c] of stopsOf("header h1", m)) {
      const r = ratio(c, m.bg);
      t.diagnostic(`${where}: h1 stop ${name} ${hex(c)} on bg ${hex(m.bg)} = ${r.toFixed(2)}`);
      assert.ok(r >= 3, `${name}: ${r.toFixed(2)}`);
    }
  });
  test(`contrast (${where}): stats h2 gradient stops are at least 4.5:1 on --bg and panel surfaces`, (t) => {
    const m = themeModel(mode, runtime);
    for (const [name, c] of stopsOf("h2[data-i18n=\"protectionStatusHeading\"]", m)) {
      for (const [sn, surf] of Object.entries(m.surfaces)) {
        const r = ratio(c, surf);
        if (sn === "bg" || sn === "panel") t.diagnostic(`${where}: h2 stop ${name} ${hex(c)} on ${sn} ${hex(surf)} = ${r.toFixed(2)}`);
        assert.ok(r >= 4.5, `${name} ${hex(c)} on ${sn} ${hex(surf)}: ${r.toFixed(2)}`);
      }
    }
  });
}

test("contrast: theme.js has no selectable accent palette; the only accent is the preset, and it is covered above", () => {
  const sb = { document: {}, self: null, matchMedia: () => ({ matches: false }) };
  sb.self = sb;
  vm.createContext(sb);
  vm.runInContext(read(path.join(WEB, "theme.js")), sb);
  const T = sb.FitShieldTheme;
  assert.deepEqual(Object.keys(T.PRESETS).sort(), ["dark", "light"]);
  assert.equal(T.PRESETS.dark.accent, T.PRESETS.light.accent);
});

// ---------------------------------------------------------------------------
// "System" theme keeps following the phone
//
// Choosing System stored the light or dark preset of that moment as the
// custom colors, and anything with a stored background reads as a custom
// palette, so the app and the block screen never followed the phone again.
// ---------------------------------------------------------------------------

function phone(light) {
  const state = { light, listeners: [] };
  state.matches = (q) => /prefers-color-scheme:\s*light/.test(q) && state.light;
  state.flip = (next) => { state.light = next; state.listeners.slice().forEach((fn) => fn({ matches: next })); };
  return state;
}

test("theme: choosing System stores no colors, only the radius", async () => {
  const dark = phone(false);
  const page = await loadApp({ themeMode: "dark", matches: dark.matches, mediaListeners: dark.listeners });
  const select = page.$("themeMode");
  select.value = "system";
  select.dispatch("change");
  await page.settle();

  const stored = page.storage.data.themeColors || {};
  assert.equal(stored.bg, undefined, "a stored background would pin today's light or dark for good");
  assert.equal(stored.radius, 16, "the chosen radius is kept");
});

test("theme: the block screen follows the phone after System was chosen", async () => {
  const p = phone(true);
  const page = loadPage({ html: "block.html", scripts: ["theme.js"], matches: p.matches, mediaListeners: p.listeners });
  const t = page.sb.FitShieldTheme;
  // What the dashboard now stores for System: the radius alone.
  const storage = makeStorage({ themeMode: "system", themeColors: { radius: 20 } });
  await t.applyStored(storage);
  const bg = () => page.doc.documentElement.style["--bg"];
  assert.equal(bg(), t.PRESETS.light.bg, "a light phone gets the light colors");
  assert.equal(page.doc.documentElement.style["--radius"], "20px", "with the chosen radius");

  p.flip(false);
  await page.settle();
  assert.equal(bg(), t.PRESETS.dark.bg, "and the dark ones once the phone turns dark");
});

test("theme: the open dashboard follows the phone switching to dark", async () => {
  const p = phone(true);
  const page = await loadApp({ themeMode: "system", matches: p.matches, mediaListeners: p.listeners });
  assert.equal(page.$("bgColor").value, page.sb.FitShieldTheme.PRESETS.light.bg, "precondition: light phone, light colors");

  p.flip(false);
  await page.settle();
  assert.equal(page.$("bgColor").value, page.sb.FitShieldTheme.PRESETS.dark.bg, "the page follows without a reload");
});

test("theme: colors the user edited are kept when the phone switches", async () => {
  const p = phone(true);
  const custom = { bg: "#203040", panel: "#304050", text: "#ffffff", accent: "#ff8800", radius: 12 };
  const page = await loadApp({ themeMode: "system", matches: p.matches, mediaListeners: p.listeners, stored: { themeColors: custom } });
  assert.equal(page.$("bgColor").value, "#203040");

  p.flip(false);
  await page.settle();
  assert.equal(page.$("bgColor").value, "#203040", "an edited palette is the user's choice, not the phone's");
});
