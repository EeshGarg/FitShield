"use strict";
/**
 * A problem report copied from Settings names the catalog version it is about.
 *
 * The report's "Catalog version" line is what ties a "broken alternative" or
 * "bad instructions" report to a dataset. It read FitShieldRecipes.getCatalog(),
 * but settings.html never loaded recipes.js and nothing on the page asked for
 * the catalog, so every report ever copied from Settings said "Catalog version:
 * not loaded".
 */

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");

const ROOT = path.join(__dirname, "..");
const EXT = path.join(ROOT, "extension");
const SETTINGS_HTML = fs.readFileSync(path.join(EXT, "settings.html"), "utf8");
const EN = JSON.parse(fs.readFileSync(path.join(EXT, "_locales", "en", "messages.json"), "utf8"));
const CATALOG = JSON.parse(fs.readFileSync(path.join(EXT, "data", "recipes.json"), "utf8"));

function makeElement(tag) {
  return {
    tagName: String(tag).toUpperCase(),
    children: [],
    attributes: {},
    listeners: {},
    value: "",
    _text: "",
    get textContent() {
      return this._text + this.children.map((child) => child.textContent || "").join("");
    },
    set textContent(value) {
      this.children = [];
      this._text = String(value);
    },
    appendChild(child) {
      this.children.push(child);
      return child;
    },
    replaceChildren() {
      this.children = [];
    },
    setAttribute(name, value) {
      this.attributes[name] = String(value);
    },
    getAttribute(name) {
      return this.attributes[name] ?? null;
    },
    addEventListener(type, fn) {
      (this.listeners[type] = this.listeners[type] || []).push(fn);
    },
    focus() {}
  };
}

const IDS = ["reportType", "reportSubject", "reportDetails", "reportCopy", "reportNotice", "reportPreview"];

async function settingsReport({ withRecipes, fetchFails } = {}) {
  const elements = new Map(IDS.map((id) => [id, Object.assign(makeElement(id === "reportType" ? "select" : "div"), { id })]));
  elements.get("reportType").value = "broken-alternative";

  const sandbox = {
    document: {
      getElementById: (id) => elements.get(id) || null,
      createElement: (tag) => makeElement(tag),
      documentElement: { lang: "en" },
      querySelectorAll: () => [],
      addEventListener() {}
    },
    console: { error() {}, warn() {}, log() {} },
    chrome: {
      runtime: { id: "test", getURL: (p) => `chrome-extension://test/${p}`, getManifest: () => ({ version: "1.0" }) },
      storage: { local: { get: async () => ({}), set: async () => {} }, onChanged: { addListener() {} } }
    },
    fetch: async (url) => {
      if (fetchFails) {
        throw new Error("offline");
      }
      const rel = String(url).replace("chrome-extension://test/", "");
      return { ok: true, status: 200, json: async () => JSON.parse(fs.readFileSync(path.join(EXT, rel), "utf8")) };
    },
    navigator: { language: "en-US", userAgent: "test", clipboard: { writeText: async () => {} } },
    FitShieldI18n: {
      t: (key, subs) =>
        EN[key] ? String(EN[key].message).replace(/\$(\d)/g, (_, n) => String((subs || [])[Number(n) - 1] ?? "")) : key,
      ready: Promise.resolve(),
      onChange() {}
    },
    Date,
    Intl,
    Math,
    URL,
    setTimeout,
    clearTimeout,
    Promise
  };
  sandbox.window = sandbox;
  sandbox.self = sandbox;
  sandbox.globalThis = sandbox;
  vm.createContext(sandbox);

  const scripts = ["fitshield-core.js", ...(withRecipes ? ["recipes.js"] : []), "preferences.js"];
  scripts.forEach((file) => vm.runInContext(fs.readFileSync(path.join(EXT, file), "utf8"), sandbox, { filename: file }));

  for (let i = 0; i < 5; i += 1) {
    await new Promise((resolve) => setTimeout(resolve, 10));
  }

  return elements.get("reportPreview").textContent;
}

test("settings.html loads recipes.js after the core and before preferences.js", () => {
  const order = [...SETTINGS_HTML.matchAll(/<script src="([^"]+)"/g)].map((m) => m[1]);
  const at = (file) => order.indexOf(file);

  assert.ok(at("recipes.js") > -1, "the report has no catalog to read without recipes.js");
  assert.ok(at("fitshield-core.js") < at("recipes.js"));
  assert.ok(at("recipes.js") < at("preferences.js"));
});

test("a report copied from Settings names the packaged catalog's version", async () => {
  assert.ok(CATALOG._version, "precondition: the packaged catalog carries a version");
  const preview = await settingsReport({ withRecipes: true });

  assert.ok(preview.includes(`Catalog version: ${CATALOG._version}`), preview);
  assert.ok(!preview.includes("not loaded"));
});

test("a catalog that cannot be read still leaves a usable report", async () => {
  const preview = await settingsReport({ withRecipes: true, fetchFails: true });
  assert.ok(preview.includes("Catalog version: not loaded"), preview);
});

test("without recipes.js the report still renders, as before", async () => {
  const preview = await settingsReport({ withRecipes: false });
  assert.ok(preview.includes("Catalog version: not loaded"));
});
