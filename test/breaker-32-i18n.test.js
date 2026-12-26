"use strict";
/**
 * Breaker round 32 (a): i18n.js and languages.js, beyond rounds 12 and the
 * settings-page test. Real module in a vm with a fake host; real shipped
 * catalogs for the right-to-left languages. Reproduced defects are `todo`.
 */
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");

const ROOT = path.join(__dirname, "..");
const EXT = path.join(ROOT, "extension");
const SRC = fs.readFileSync(path.join(EXT, "i18n.js"), "utf8");
const LANGS = require(path.join(EXT, "languages.js"));
const readLocale = (l) => JSON.parse(fs.readFileSync(path.join(EXT, "_locales", l, "messages.json"), "utf8"));

function load(o = {}) {
  const store = Object.assign({}, o.stored === undefined ? {} : { uiLanguage: o.stored });
  const doc = { documentElement: { lang: "en", dir: "ltr" }, querySelectorAll: () => [] };
  const fitshield = {
    runtime: { getURL: (p) => p },
    storage: {
      get: async (keys) => { const r = {}; keys.forEach((k) => { if (k in store) r[k] = store[k]; }); return r; },
      set: async (obj) => { Object.assign(store, obj); },
      onChanged() {}
    },
    i18n: { getUILanguage: () => o.uiLanguage || "en" }
  };
  if (o.native) fitshield.i18n.getMessage = o.native;
  const sandbox = {
    fitshield, document: doc, console: { error() {}, log() {} }, Intl, Object, JSON,
    fetch: async (url) => {
      const loc = url.split("/")[1];
      const c = (o.catalogs || {})[loc];
      if (c === undefined) return { ok: false, status: 404, json: async () => ({}) };
      return { ok: true, status: 200, json: async () => c };
    }
  };
  sandbox.self = sandbox;
  vm.runInNewContext(SRC, sandbox);
  return { i18n: sandbox.FitShieldI18n, doc };
}
const cat = (m) => Object.fromEntries(Object.entries(m).map(([k, v]) => [k, { message: v }]));
const realCatalogs = (...ls) => Object.fromEntries(ls.map((l) => [l, readLocale(l)]));

test("breaker-32: no shipped message carries a literal '$$' (so the bare-t() escape gap below is latent)", () => {
  const hits = [];
  for (const l of fs.readdirSync(path.join(EXT, "_locales"))) {
    for (const [k, v] of Object.entries(readLocale(l))) if (String(v.message).includes("$$")) hits.push(`${l}.${k}`);
  }
  assert.deepEqual(hits, []);
});

test("breaker-32: '$$' in a message resolves to a single '$' whether or not substitutions are passed", {
  todo: "breaker-32: i18n.js:226-228 applySubstitutions() returns the message untouched when substitutions == null, so t('k') shows '$$' where chrome.i18n.getMessage and t('k', [x]) show '$'. LATENT: no shipped message contains '$$' today"
}, async () => {
  const { i18n } = load({ stored: "ja", android: true, catalogs: { en: cat({ k: "Save 5$$" }), ja: cat({ k: "5$$ off" }) } });
  await i18n.ready;
  assert.equal(i18n.t("k", ["x"]), "5$ off");
  assert.equal(i18n.t("k"), "5$ off");
});

test("breaker-32: bidi, control and 1 MB substitution values are inserted verbatim and not re-expanded", async () => {
  const { i18n } = load({ stored: "ar", catalogs: { en: cat({ k: "a $1 b $2 c" }), ar: cat({ k: "أ $1 ب $2 ج" }) } });
  await i18n.ready;
  const big = "$1$2$$".repeat(200000);
  const vals = ["\u202Eevil.com\u202C", "$1", "$&", "$`", "\u2067x\u2069", big];
  for (const v of vals) {
    const out = i18n.t("k", [v, "$2"]);
    assert.equal(out, `أ ${v} ب $2 ج`, JSON.stringify(v).slice(0, 30));
  }
});

test("breaker-32: every shipped RTL catalog renders every $N message with hostile values and leaves no unresolved '$N'", async () => {
  const rtl = ["ar", "fa", "he", "ur", "ps", "ug"];
  const { i18n, doc } = load({ stored: "", catalogs: realCatalogs("en", ...rtl) });
  await i18n.ready;
  const bad = [];
  for (const l of rtl) {
    await i18n.setLanguage(l);
    assert.equal(doc.documentElement.dir, "rtl", l);
    for (const [k, v] of Object.entries(readLocale(l))) {
      if (!/\$[1-9]/.test(v.message)) continue;
      const out = i18n.t(k, ["\u202Dhttp://a.b\u202C", "\u0661\u0662", "$1", "x", "y", "z", "p", "q", "r"]);
      if (/(?<!\$)\$[1-9]/.test(out.replace(/\$1/g, "")) && !/\$1/.test(out)) bad.push(`${l}.${k}`);
      if (typeof out !== "string" || !out || out === k) bad.push(`${l}.${k}: empty`);
    }
  }
  assert.deepEqual(bad.slice(0, 10), []);
});

test("breaker-32: switching ar -> en -> ar -> ja keeps lang and dir consistent at every step (no stale dir)", async () => {
  const { i18n, doc } = load({ catalogs: realCatalogs("en", "ar", "ja") });
  await i18n.ready;
  const seen = [];
  for (const l of ["ar", "en", "ar", "ja", ""]) {
    await i18n.setLanguage(l);
    seen.push(`${doc.documentElement.lang}:${doc.documentElement.dir}`);
  }
  assert.deepEqual(seen, ["ar:rtl", "en:ltr", "ar:rtl", "ja:ltr", "en:ltr"]);
});

test("breaker-32: browser-default host (native getMessage): dir follows getUILanguage, and a pinned override still wins", async () => {
  const { i18n, doc } = load({ uiLanguage: "he", native: (k) => "N:" + k, catalogs: { en: cat({ k: "E" }), ja: cat({ k: "J" }) } });
  await i18n.ready;
  assert.equal(doc.documentElement.dir, "rtl");
  assert.equal(i18n.t("k"), "N:k");
  await i18n.setLanguage("ja");
  assert.equal(doc.documentElement.dir, "ltr");
  assert.equal(i18n.t("k"), "J");
});

test("breaker-32: a locale whose catalog cannot be loaded must not flip the page to its direction while showing English", {
  todo: "breaker-32: i18n.js:548-562 setLanguage() assigns overrideLocale before the fetch result is known and applyDocumentLanguage() (:480) stamps lang/dir from it even when fetchLocaleMessages() returned null, so a failed ar catalog gives an English UI with lang=ar dir=rtl (mirrored layout, Arabic screen-reader voice). Low: bundled catalogs rarely fail to load"
}, async () => {
  const { i18n, doc } = load({ catalogs: { en: cat({ k: "English" }) } }); // ar is a 404
  await i18n.ready;
  await i18n.setLanguage("ar");
  assert.equal(i18n.t("k"), "English");
  assert.ok(!(doc.documentElement.dir === "rtl" && i18n.t("k") === "English"), `lang=${doc.documentElement.lang} dir=${doc.documentElement.dir} with English text`);
});

test("breaker-32: languages.js and i18n.js SUPPORTED_LOCALES list exactly the same codes, and every entry resolves", () => {
  const { i18n } = load();
  const en = readLocale("en");
  const values = LANGS.map((o) => o.value).filter(Boolean);
  assert.equal(new Set(values).size, values.length, "duplicate language value");
  assert.deepEqual([...values].sort(), [...i18n.SUPPORTED_LOCALES].sort());
  for (const o of LANGS) {
    assert.ok(o.value === "" || fs.existsSync(path.join(EXT, "_locales", o.value, "messages.json")), o.value);
    assert.ok(en[o.labelKey], "missing label key " + o.labelKey);
    assert.ok(o.native || en[o.nativeKey], "no native name for " + o.value);
  }
});

test("breaker-32: all six pages load browser-shim.js then i18n.js before their own script, and none hard-codes a direction", () => {
  const problems = [];
  for (const page of ["popup", "settings", "warning", "welcome", "whats-new", "diagnostics"]) {
    const html = fs.readFileSync(path.join(EXT, page + ".html"), "utf8");
    const scripts = [...html.matchAll(/<script src="([^"]+)"/g)].map((m) => m[1]);
    const idx = (n) => scripts.indexOf(n);
    if (idx("browser-shim.js") < 0 || idx("i18n.js") < 0 || idx("browser-shim.js") > idx("i18n.js")) problems.push(page + ": shim/i18n order");
    if (idx(page + ".js") < idx("i18n.js")) problems.push(page + ": page script before i18n.js");
    if (/<html[^>]*\sdir="/.test(html) || /<body[^>]*\sdir="/.test(html)) problems.push(page + ": hard-coded dir");
  }
  assert.deepEqual(problems, []);
});

test("breaker-32: block-page reason values and the brand name are bidi-isolated (dir=auto) for a right-to-left hostname", async () => {
  const { makeLazyDocument, settle } = require("./helpers/lazy-dom.js");
  const document = makeLazyDocument(fs.readFileSync(path.join(EXT, "warning.html"), "utf8"));
  const win = {
    location: { search: "?site=x", href: "" }, history: { length: 1, back() {} },
    matchMedia: () => ({ matches: true, addEventListener() {}, addListener() {} }),
    requestAnimationFrame: (f) => { f(); return 1; }, setInterval: () => 1, clearInterval() {}, setTimeout: () => 1, clearTimeout() {}, addEventListener() {}
  };
  const sandbox = {
    document, window: win, console: { log() {}, warn() {}, error() {}, info() {} },
    chrome: {
      runtime: {
        getURL: (p) => p,
        sendMessage: async (m) => (m.type === "getBlockContext"
          ? { ok: true, timerSeconds: 5, site: { domain: "مطعم.example", label: "مطعم" }, passDurationMinutes: 5 }
          : { ok: true })
      },
      storage: { local: { get: async () => ({}), set: async () => {} }, onChanged: { addListener() {} } }
    },
    FitShieldI18n: { t: (k) => k, categoryName: (c) => c, countryName: (c) => c, ready: Promise.resolve(), getLanguage: () => "ar", onChange() {} },
    FitShieldRecipes: { loadCatalog: async () => { throw new Error("x"); } },
    sessionStorage: { getItem: () => null, setItem() {}, removeItem() {} },
    URLSearchParams, URL, Intl, Date, Math, JSON, Number, String, Array, Object, Set, Map, Promise, Error, RegExp, isNaN, parseInt, parseFloat,
    setTimeout: win.setTimeout, clearTimeout() {}, setInterval: () => 0, clearInterval() {}, requestAnimationFrame: win.requestAnimationFrame,
    location: win.location, matchMedia: win.matchMedia
  };
  sandbox.self = sandbox; sandbox.globalThis = sandbox;
  vm.createContext(sandbox);
  vm.runInContext(fs.readFileSync(path.join(EXT, "warning.js"), "utf8"), sandbox);
  await settle();
  const rows = document.getElementById("reasonBody").children;
  assert.ok(rows.length > 0, "no reason rows rendered");
  const values = rows.map((r) => r.children[1]);
  assert.ok(values.every((v) => v.dir === "auto"), "a reason value is not isolated");
  assert.ok(values.some((v) => v.textContent === "مطعم.example"));
  const brand = document.getElementById("brand").children.find((c) => c.localName === "strong");
  assert.equal(brand && brand.dir, "auto");
});
