"use strict";
/**
 * A forgiving fake DOM for driving whole extension page scripts in a vm: any id
 * a script asks for resolves to a recording element, so a test reads back what a
 * page DID rather than grepping what it says. Pages whose shipped markup must
 * carry an id use `ids` (parsed from the real HTML) to make a missing one null.
 */
class LazyEl {
  constructor(tag = "div", id = "") {
    this.tagName = tag.toUpperCase();
    this.localName = tag;
    this.id = id;
    this.children = [];
    this.parentNode = null;
    this.hidden = false;
    this.disabled = false;
    this.value = "";
    this.checked = false;
    this.textContent = "";
    this.className = "";
    this.dataset = {};
    this.style = { setProperty(k, v) { this[k] = v; }, removeProperty() {} };
    this.attrs = {};
    this.listeners = {};
    this.focused = false;
    const self = this;
    this.classList = {
      add: (...c) => { const s = new Set(self.className.split(/\s+/).filter(Boolean)); c.forEach((x) => s.add(x)); self.className = [...s].join(" "); },
      remove: (...c) => { self.className = self.className.split(/\s+/).filter((x) => x && !c.includes(x)).join(" "); },
      toggle: (c, f) => { const has = self.className.split(/\s+/).includes(c); const want = f === undefined ? !has : !!f; self.classList[want ? "add" : "remove"](c); return want; },
      contains: (c) => self.className.split(/\s+/).includes(c)
    };
  }
  setAttribute(k, v) { this.attrs[k] = String(v); }
  getAttribute(k) { return k in this.attrs ? this.attrs[k] : null; }
  removeAttribute(k) { delete this.attrs[k]; }
  hasAttribute(k) { return k in this.attrs; }
  addEventListener(type, fn) { (this.listeners[type] = this.listeners[type] || []).push(fn); }
  removeEventListener() {}
  async fire(type, extra = {}) {
    for (const fn of this.listeners[type] || []) await fn({ type, target: this, currentTarget: this, preventDefault() {}, stopPropagation() {}, ...extra });
  }
  click() { return this.fire("click"); }
  focus() { this.focused = true; }
  blur() {}
  appendChild(c) { if (c) { c.parentNode = this; this.children.push(c); } return c; }
  append(...cs) { cs.forEach((c) => this.appendChild(typeof c === "string" ? { nodeType: 3, textContent: c } : c)); }
  prepend(...cs) { this.append(...cs); }
  replaceChildren(...cs) { this.children = []; this.append(...cs); }
  remove() {}
  insertBefore(c) { return this.appendChild(c); }
  contains() { return false; }
  closest() { return null; }
  matches() { return false; }
  querySelector(sel) { return this.querySelectorAll(sel)[0] || null; }
  querySelectorAll(sel) {
    const out = [];
    const want = /^[a-z]+$/i.test(sel) ? sel.toLowerCase() : null;
    const walk = (n) => { (n.children || []).forEach((c) => { if (want ? c.localName === want : false) out.push(c); walk(c); }); };
    walk(this);
    return out;
  }
  getBoundingClientRect() { return { top: 0, left: 0, width: 0, height: 0 }; }
  scrollIntoView() {}
}

function makeLazyDocument(html, { strict = false } = {}) {
  const ids = new Set([...html.matchAll(/\sid="([^"]+)"/g)].map((m) => m[1]));
  const byId = new Map();
  const doc = {
    documentElement: new LazyEl("html"),
    body: new LazyEl("body"),
    head: new LazyEl("head"),
    hidden: false,
    readyState: "complete",
    activeElement: null,
    listeners: {},
    elements: byId,
    getElementById(id) {
      if (strict && !ids.has(id) && !byId.has(id)) return null;
      if (!byId.has(id)) byId.set(id, new LazyEl("div", id));
      return byId.get(id);
    },
    querySelector(sel) {
      if (sel[0] === "#") return doc.getElementById(sel.slice(1));
      return new LazyEl("div");
    },
    querySelectorAll() { return []; },
    createElement: (tag) => new LazyEl(tag),
    createTextNode: (text) => ({ nodeType: 3, textContent: String(text) }),
    createDocumentFragment: () => new LazyEl("fragment"),
    addEventListener(type, fn) { (doc.listeners[type] = doc.listeners[type] || []).push(fn); },
    removeEventListener() {}
  };
  doc.documentElement.lang = "en";
  return doc;
}

const settle = async (n = 30) => { for (let i = 0; i < n; i++) { await Promise.resolve(); await new Promise((r) => setImmediate(r)); } };

module.exports = { LazyEl, makeLazyDocument, settle };
