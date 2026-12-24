"use strict";
/**
 * Breaker round 12: runtime i18n (extension/i18n.js, identical Android copy).
 * Loads the real module in a vm with a fake host, fake fetch and a tiny DOM.
 * Defects are { todo } repros asserting the CORRECT behaviour; invariants that
 * hold are plain tests.
 */
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");

const ROOT = path.join(__dirname, "..");
const SRC = fs.readFileSync(path.join(ROOT, "extension", "i18n.js"), "utf8");
const ANDROID_SRC = fs.readFileSync(path.join(ROOT, "android", "app", "src", "main", "assets", "web", "i18n.js"), "utf8");

function el(data) {
  const e = { dataset: data || {}, attrs: {}, textContent: "", innerHTML: undefined };
  e.setAttribute = (k, v) => { e.attrs[k] = v; };
  return e;
}

// opts: catalogs {loc: object|string(raw body)|number(status)}, native (getMessage), uiLanguage,
// stored (uiLanguage value), elements, delay {loc: ms}
function load(opts) {
  const o = opts || {};
  const store = Object.assign({}, o.stored === undefined ? {} : { uiLanguage: o.stored });
  const listeners = [];
  const doc = {
    documentElement: { lang: "en", dir: "ltr" },
    querySelectorAll: () => o.elements || []
  };
  const fitshield = {
    runtime: { getURL: (p) => p },
    storage: {
      get: async (keys) => { const r = {}; keys.forEach((k) => { if (k in store) r[k] = store[k]; }); return r; },
      set: async (obj) => {
        if (o.setDelay) await new Promise((r) => setTimeout(r, o.setDelay(obj)));
        Object.assign(store, obj);
      },
      onChanged: (fn) => listeners.push(fn)
    },
    i18n: { getUILanguage: () => o.uiLanguage || "en" }
  };
  if (o.native) fitshield.i18n.getMessage = o.native;
  const sandbox = {
    fitshield, document: doc, console: { error() {}, log() {} }, setTimeout, Intl, Object, JSON,
    fetch: async (url) => {
      const loc = url.split("/")[1];
      const d = o.delay && o.delay[loc];
      if (d) await new Promise((r) => setTimeout(r, d));
      const c = (o.catalogs || {})[loc];
      if (c === undefined || typeof c === "number") return { ok: false, status: c || 404, json: async () => ({}) };
      return { ok: true, status: 200, json: async () => (typeof c === "string" ? JSON.parse(c) : c) };
    }
  };
  sandbox.self = sandbox;
  vm.runInNewContext(o.android ? ANDROID_SRC : SRC, sandbox);
  return { i18n: sandbox.FitShieldI18n, doc, store, listeners };
}
const cat = (m) => Object.fromEntries(Object.entries(m).map(([k, v]) => [k, { message: v }]));
const EN = cat({ a: "A $1 B $2", plain: "plain", html: "<b>x</b><img src=x onerror=alert(1)>", only: "en only" });

test("copy of i18n.js shipped to Android is byte-identical", () => {
  assert.equal(ANDROID_SRC, SRC);
});

test("substitution values are inserted literally, never re-expanded or treated as replace() patterns", async () => {
  const { i18n } = load({ stored: "en", android: true, catalogs: { en: EN } });
  await i18n.ready;
  const hostile = ["$1", "$2", "$$", "$&", "$'", "$`", "$NAME$", "$<x>", "x".repeat(200000)];
  for (const v of hostile) {
    assert.equal(i18n.t("a", [v, "Z"]), `A ${v} B Z`, JSON.stringify(v).slice(0, 20));
  }
  assert.equal(i18n.t("a", ["$2", "Z"]), "A $2 B Z", "value containing $2 must not pull the second arg");
  assert.equal(i18n.t("a"), "A $1 B $2", "no substitutions leaves the message untouched");
  assert.equal(i18n.t("a", null), "A $1 B $2");
  assert.equal(i18n.t("a", ["only"]), "A only B ");
  assert.equal(i18n.t("a", [0, false]), "A 0 B false");
  assert.equal(i18n.t("a", 7), "A 7 B ");
  assert.equal(i18n.t("a", [undefined, null]), "A  B ");
});

test("translated markup is written as text, never as HTML", async () => {
  const e = el({ i18n: "html", i18nTitle: "html", i18nAriaLabel: "html" });
  const { i18n } = load({ stored: "en", android: true, catalogs: { en: EN }, elements: [e] });
  await i18n.ready;
  assert.equal(e.textContent, "<b>x</b><img src=x onerror=alert(1)>");
  assert.equal(e.innerHTML, undefined);
});

test("missing key in the chosen locale falls back to English; corrupt, missing and null-valued catalogs also fall back", async () => {
  for (const ja of [cat({ plain: "JA" }), "{not json", 500, undefined, { plain: null, only: 5 }, []]) {
    const { i18n } = load({ stored: "ja", android: true, catalogs: { en: EN, ja } });
    await i18n.ready;
    assert.equal(i18n.t("only"), "en only");
    assert.equal(i18n.t("nokey"), "nokey");
  }
});

test("unknown, proto-ish and non-string overrides are rejected to system default", async () => {
  for (const bad of ["__proto__", "constructor", "xx", "EN", "en-US", "de_DE", "", "system", "../en", 5, null, {}]) {
    const { i18n } = load({ stored: bad, native: (k) => `N:${k}`, catalogs: { en: EN } });
    await i18n.ready;
    assert.equal(i18n.getLanguage(), "", String(bad));
    assert.equal(i18n.t("plain"), "N:plain");
  }
});

test("RTL: dir follows the language when switching ar -> en -> he -> ja at runtime; every RTL locale is flagged", async () => {
  const c = { en: EN, ar: cat({ plain: "ع" }), he: cat({ plain: "ע" }), ja: cat({ plain: "日" }) };
  const { i18n, doc } = load({ stored: "ar", android: true, catalogs: c });
  await i18n.ready;
  assert.equal(doc.documentElement.dir, "rtl");
  for (const [l, dir] of [["en", "ltr"], ["he", "rtl"], ["ja", "ltr"]]) {
    await i18n.setLanguage(l);
    assert.equal(doc.documentElement.dir, dir, l);
    assert.equal(doc.documentElement.lang, l);
  }
  for (const l of ["ar", "he", "fa", "ur", "ps", "ug"]) assert.equal(i18n.isRtl(l), true, l);
  for (const l of ["en", "es_419", "zh_TW", "pt_BR", "yue"]) assert.equal(i18n.isRtl(l), false, l);
  assert.equal(i18n.isRtl("ar_EG"), true);
});

test("runtime switch re-localizes data-i18n, title and aria-label targets and a late subtree; onChange fires", async () => {
  const e = el({ i18n: "plain", i18nTitle: "plain", i18nAriaLabel: "plain", i18nPlaceholder: "plain", i18nAlt: "plain" });
  const late = el({ i18n: "plain" });
  const c = { en: EN, de: cat({ plain: "DE" }) };
  const { i18n } = load({ stored: "en", android: true, catalogs: c, elements: [e] });
  await i18n.ready;
  let seen = null;
  i18n.onChange((l) => { seen = l; });
  await i18n.setLanguage("de");
  assert.equal(e.textContent, "DE");
  assert.deepEqual(e.attrs, { title: "DE", "aria-label": "DE", placeholder: "DE", alt: "DE" });
  assert.equal(seen, "de");
  // a dynamically created element localizes through the root-scoped call
  const root = { querySelectorAll: () => [late] };
  i18n.localizeDocument(root);
  assert.equal(late.textContent, "DE");
});

test("an unresolved key leaves authored fallback text in place", async () => {
  const e = el({ i18n: "nokey" });
  e.textContent = "Authored";
  const { i18n } = load({ stored: "en", android: true, catalogs: { en: EN }, elements: [e] });
  await i18n.ready;
  assert.equal(e.textContent, "Authored");
});

// ---------------------------------------------------------------- defects

test("t() answers with a string for keys that collide with Object.prototype members", { todo: "breaker-12: t('constructor'/'toString'/'__proto__') returns a non-string (function or object, or throws in applySubstitutions) while an override locale is active (i18n.js:198, messages map is a plain {} so messages[key] is an inherited function)" }, async () => {
  const { i18n } = load({ stored: "en", android: true, catalogs: { en: EN } });
  await i18n.ready;
  for (const k of ["constructor", "toString", "__proto__", "hasOwnProperty"]) {
    assert.equal(typeof i18n.t(k), "string", k);
  }
});

test("Android: a device locale with a region subtag resolves to its bundled language", { todo: "breaker-12: init() normalizeLocale(getUiLanguage()) only accepts exact codes, so de_DE, fr_FR, ja_JP, es_MX, zh_Hans_CN, zh_Hant_TW, nb_NO, fil all land on English (i18n.js:133, :503; bridge WebAppBridge.kt:236 emits toLanguageTag with _)" }, async () => {
  const want = { de_DE: "de", fr_FR: "fr", ja_JP: "ja", es_MX: "es_419", es_ES: "es", zh_Hans_CN: "zh_CN", zh_Hant_TW: "zh_TW", pt_BR: "pt_BR", pt_PT: "pt_PT", nb_NO: "no", fil_PH: "tl", en_US: "en" };
  const got = {};
  for (const [dev] of Object.entries(want)) {
    const { i18n } = load({ android: true, uiLanguage: dev, catalogs: { en: EN } });
    await i18n.ready;
    got[dev] = i18n.getLanguage();
  }
  assert.deepEqual(got, want);
});

test("Android: pt_BR / zh_TW device codes that are exact codes are honoured (invariant)", async () => {
  for (const dev of ["pt_BR", "zh_TW", "es_419", "yue"]) {
    const { i18n } = load({ android: true, uiLanguage: dev, catalogs: { en: EN, [dev]: cat({ plain: "L" }) } });
    await i18n.ready;
    assert.equal(i18n.getLanguage(), dev);
    assert.equal(i18n.t("plain"), "L");
  }
});

test("Android: t() never returns raw keys after the stored language is garbage or cleared", { todo: "breaker-12: with no host getMessage, a stored/synced uiLanguage that normalizes to '' (garbage, 'system', or onChanged newValue '') leaves overrideLocale '' so t() answers with the raw key instead of English (i18n.js:501-506, :517-520)" }, async () => {
  for (const stored of ["garbage", "system", "EN", "de_DE"]) {
    const { i18n } = load({ android: true, stored, catalogs: { en: EN } });
    await i18n.ready;
    assert.equal(i18n.t("only"), "en only", `stored=${stored}`);
  }
  const { i18n, listeners } = load({ android: true, stored: "en", catalogs: { en: EN } });
  await i18n.ready;
  listeners.forEach((fn) => fn({ uiLanguage: { newValue: "" } }));
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(i18n.t("only"), "en only", "cross-context clear");
});

test("rapid language changes: the persisted value equals the last choice", { todo: "breaker-12: setLanguage(a,{persist}) then setLanguage(b,{persist}) while a's catalog is slow writes b then a, leaving storage (and, via onChanged, the UI) on the stale choice (i18n.js:457-481 has no sequence guard)" }, async () => {
  const c = { en: EN, ja: cat({ plain: "JA" }), de: cat({ plain: "DE" }) };
  const { i18n, store, listeners } = load({ stored: "en", android: true, catalogs: c, delay: { ja: 60 } });
  await i18n.ready;
  const p1 = i18n.setLanguage("ja", { persist: true });
  const p2 = i18n.setLanguage("de", { persist: true });
  await Promise.all([p1, p2]);
  listeners.forEach((fn) => fn({ uiLanguage: { newValue: store.uiLanguage } }));
  await new Promise((r) => setTimeout(r, 120));
  assert.equal(store.uiLanguage, "de");
  assert.equal(i18n.getLanguage(), "de");
});

test("override path substitutes declared named placeholders like chrome.i18n does", { todo: "breaker-12: fetchLocaleMessages keeps only .message and drops .placeholders, so a $NAME$ placeholder renders literally in override mode (i18n.js:175-177, :145); latent, no shipped locale uses one" }, async () => {
  const c = { en: { greet: { message: "Hi $NAME$", placeholders: { name: { content: "$1" } } } } };
  const { i18n } = load({ stored: "en", android: true, catalogs: c });
  await i18n.ready;
  assert.equal(i18n.t("greet", ["Sam"]), "Hi Sam");
});
