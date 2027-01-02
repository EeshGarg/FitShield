"use strict";
/**
 * Shared popup harness: renders the real popup.html and popup.js against a
 * storage mock, with the worker answering getBlockState, on a compact fake DOM.
 * Used by test/popup-passes.test.js and test/breaker-schedules.test.js so
 * neither reads the other's source.
 */

const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");
const { handleCustomSiteMessage } = require("./custom-site-worker.js");

const ROOT = path.join(__dirname, "..", "..");
const EXT = path.join(ROOT, "extension");
const core = require("../../extension/fitshield-core.js");

function srcPath(rel) {
  const candidates = [path.join(EXT, rel), path.join(ROOT, "data", rel), path.join(ROOT, rel)];
  return candidates.find((c) => fs.existsSync(c)) || candidates[2];
}

/**
 * Render the real popup (browser-shim.js, i18n.js, fitshield-core.js, popup.js)
 * against `store`, with the worker answering getBlockState with `blockState`.
 * ambient.js is excluded: it is the decorative background and needs a canvas.
 */
function renderPopup(store, blockState) {
  const dom = buildDocument(path.join(EXT, "popup.html"));
  const sent = [];

  const chrome = {
    runtime: {
      getURL: (p) => "chrome-extension://test/" + p,
      getManifest: () => ({ version: "0.55" }),
      sendMessage: async (message) => {
        sent.push(message);
        if (message.type === "getBlockState") {
          return { ok: true, ...blockState };
        }
        const custom = handleCustomSiteMessage(store, message, (o) => chrome.storage.local.set(o));
        if (custom) { return custom; }
        if (message.type === "revokeAllPasses") {
          store.passes = [];
          return { ok: true };
        }
        return { ok: true };
      }
    },
    storage: {
      local: {
        get: async (keys) => {
          const out = {};
          (Array.isArray(keys) ? keys : [keys]).forEach((k) => {
            if (k in store) out[k] = store[k];
          });
          return out;
        },
        set: async (obj) => { Object.assign(store, obj); }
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
    open() {},
    history: { back() {}, length: 1 },
    setInterval: () => 0, clearInterval() {}
  };

  const sandbox = {
    chrome, document: dom.document, window: win, fetch: fetchImpl,
    console: { log() {}, warn() {}, error() {}, info() {} },
    URL, URLSearchParams, Intl,
    Math, Date, Number, String, Array, Object, JSON, Promise, Set, Map, Error, RegExp,
    isNaN, parseInt, parseFloat,
    setTimeout, clearTimeout, setInterval: () => 0, clearInterval: () => {},
    location: win.location, matchMedia: win.matchMedia
  };
  sandbox.self = sandbox;
  sandbox.globalThis = sandbox;

  const ctx = vm.createContext(sandbox);
  for (const file of ["browser-shim.js", "i18n.js", "fitshield-core.js", "popup.js"]) {
    vm.runInContext(fs.readFileSync(path.join(EXT, file), "utf8"), ctx, { filename: file });
  }

  return { ...dom, sandbox, sent, store };
}

async function settle(ms = 60) {
  await new Promise((resolve) => setTimeout(resolve, ms));
}

async function waitFor(predicate, timeoutMs = 20000) {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    if (predicate()) return true;
    await new Promise((r) => setTimeout(r, 10));
  }
  return false;
}

// ===========================================================================
// Compact DOM
// ===========================================================================

// Which element has keyboard focus in the popup stub.
const focusState = { active: null };

function makeElement(tag) {
  const element = {
    tagName: String(tag).toUpperCase(),
    children: [],
    attributes: {},
    dataset: {},
    _listeners: {},
    _text: "",
    writes: 0,
    parentNode: null,
    id: "",
    className: "",
    hidden: false,
    disabled: false,
    checked: false,
    indeterminate: false,
    value: "",
    style: { setProperty() {}, removeProperty() {} },
    classList: { add() {}, remove() {}, toggle() { return false; }, contains() { return false; } },
    addEventListener(type, fn) {
      (element._listeners[type] = element._listeners[type] || []).push(fn);
    },
    removeEventListener() {},
    appendChild(node) {
      if (node && typeof node === "object") node.parentNode = element;
      element.children.push(node);
      return node;
    },
    append(...nodes) {
      nodes.forEach((node) => element.appendChild(node));
    },
    replaceChildren(...nodes) {
      element.children = [];
      element._text = "";
      nodes.forEach((node) => element.appendChild(node));
    },
    insertBefore(node, reference) {
      if (node && typeof node === "object") node.parentNode = element;
      const at = reference ? element.children.indexOf(reference) : -1;
      if (at < 0) element.children.push(node);
      else element.children.splice(at, 0, node);
      return node;
    },
    setAttribute(name, value) { element.attributes[name] = String(value); },
    getAttribute(name) { return name in element.attributes ? element.attributes[name] : null; },
    removeAttribute(name) { delete element.attributes[name]; },
    querySelector() { return null; },
    querySelectorAll() { return []; },
    closest() { return null; },
    focus() { focusState.active = element; },
    remove() {},
    click() { (element._listeners.click || []).forEach((fn) => fn({})); },
    get childElementCount() { return element.children.length; },
    get nextSibling() {
      if (!element.parentNode) return null;
      const at = element.parentNode.children.indexOf(element);
      return at < 0 ? null : element.parentNode.children[at + 1] || null;
    }
  };

  // textContent behaves like the real thing: setting it replaces all children,
  // reading it concatenates them. `writes` counts assignments, which is how the
  // F050 test sees whether the ticker touched the DOM.
  Object.defineProperty(element, "textContent", {
    get() {
      return element._text + element.children.map((child) => (child && child.textContent) || "").join("");
    },
    set(value) {
      element.children = [];
      element._text = String(value);
      element.writes += 1;
    }
  });

  return element;
}

// Only ids that genuinely exist in popup.html resolve through getElementById,
// so a control the page creates at RUNTIME has to be found by walking the tree.
function buildDocument(popupHtmlPath) {
  const html = fs.readFileSync(popupHtmlPath, "utf8");
  const ids = [...html.matchAll(/\sid="([^"]+)"/g)].map((match) => match[1]);

  const byId = new Map();
  const documentElement = makeElement("html");
  const body = makeElement("body");

  documentElement.lang = "en";
  documentElement.dir = "ltr";

  ids.forEach((id) => {
    const element = makeElement(id.toLowerCase().includes("slider") || id.toLowerCase().includes("input") ? "input" : "div");
    element.id = id;
    body.appendChild(element);
    byId.set(id, element);
  });

  const card = makeElement("main");
  card.className = "card";
  body.appendChild(card);

  const document = {
    documentElement,
    body,
    head: makeElement("head"),
    hidden: false,
    readyState: "complete",
    getElementById: (id) => (byId.has(id) ? byId.get(id) : null),
    querySelector: (selector) => (selector === ".card" ? card : null),
    querySelectorAll: () => [],
    createElement: (tag) => makeElement(tag),
    createTextNode: (text) => ({ nodeType: 3, textContent: String(text), parentNode: null }),
    createDocumentFragment: () => makeElement("fragment"),
    addEventListener() {},
    removeEventListener() {}
  };

  // Depth-first lookup over everything actually in the tree, including nodes the
  // page inserted after load.
  function find(id) {
    const seen = new Set();
    const walk = (node) => {
      if (!node || typeof node !== "object" || seen.has(node)) return null;
      seen.add(node);
      if (node.id === id) return node;
      for (const child of node.children || []) {
        const hit = walk(child);
        if (hit) return hit;
      }
      return null;
    };
    return walk(body);
  }

  return { document, find, byId };
}

module.exports = { srcPath, renderPopup, settle, waitFor, buildDocument, makeElement, focusState };
