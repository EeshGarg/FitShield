"use strict";
/**
 * Property tests for locale robustness over all shipped catalogs.
 *
 * Positional-placeholder parity is already covered by test/locales.test.js; this
 * file covers what it does not: the REAL runtime substitution code (i18n.js,
 * loaded in a vm sandbox that serves each real catalog) under hostile values,
 * count formatting, DOM write channel, and bidi / surrogate hygiene.
 *
 * Seeded mulberry32. FS_PROP_SEED and FS_PROP_RUNS override seed and cases.
 */

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");

const SEED = process.env.FS_PROP_SEED && Number.isFinite(Number(process.env.FS_PROP_SEED))
  ? Number(process.env.FS_PROP_SEED) >>> 0
  : 0xf175e1d;
const RUNS = Number(process.env.FS_PROP_RUNS) || 40;

function mulberry32(seed) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const root = path.join(__dirname, "..");
const localesDir = path.join(root, "extension", "_locales");
const codes = fs.readdirSync(localesDir).filter((d) => fs.existsSync(path.join(localesDir, d, "messages.json"))).sort();
const catalogs = {};
for (const c of codes) catalogs[c] = JSON.parse(fs.readFileSync(path.join(localesDir, c, "messages.json"), "utf8"));
const i18nSource = fs.readFileSync(path.join(root, "extension", "i18n.js"), "utf8");
const androidI18n = path.join(root, "android", "app", "src", "main", "assets", "web", "i18n.js");

function load(source, locale, elements) {
  const sandbox = { console: { error() {}, warn() {}, log() {} } };
  sandbox.self = sandbox;
  sandbox.globalThis = sandbox;
  sandbox.document = {
    documentElement: { lang: "en", dir: "" },
    querySelectorAll: () => elements || []
  };
  sandbox.fetch = async (url) => {
    const m = /_locales\/([^/]+)\/messages\.json/.exec(url);
    return m && catalogs[m[1]]
      ? { ok: true, json: async () => JSON.parse(JSON.stringify(catalogs[m[1]])) }
      : { ok: false, status: 404 };
  };
  sandbox.fitshield = {
    storage: { get: async () => ({ uiLanguage: locale }), set: async () => {} },
    runtime: { getURL: (p) => p },
    i18n: { getMessage: () => "", getUILanguage: () => "en" }
  };
  vm.runInContext(source, vm.createContext(sandbox), { filename: "i18n.js" });
  return sandbox.FitShieldI18n;
}

const supported = (() => {
  const i = load(i18nSource, "en");
  return new Set(i.SUPPORTED_LOCALES);
})();

const HOSTILE = [
  "$", "$$", "$1", "$2", "$9", "$$1", "$1$2", "<b>x</b>", "<img src=x onerror=alert(1)>",
  "\u202Eevil\u202C", "\u05E9\u05DC\u05D5\u05DD", "\u0645\u0631\u062D\u0628\u0627", "\u{1F354}", "",
  "a".repeat(5000), "line\nbreak", "%s %d {0}", "\\$1", "$&", "$`", "$'"
];

function pick(rnd, list) { return list[Math.floor(rnd() * list.length)]; }
function hostileValue(rnd) {
  const n = 1 + Math.floor(rnd() * 3);
  let s = "";
  for (let i = 0; i < n; i += 1) s += pick(rnd, HOSTILE);
  return s;
}

const keysOf = (loc) => Object.keys(catalogs[loc]).filter((k) => typeof catalogs[loc][k].message === "string");

test("every shipped catalog is a locale the runtime can select", () => {
  const missing = codes.filter((c) => !supported.has(c));
  assert.deepEqual(missing, [], "catalogs the language picker runtime refuses to load: " + missing);
});

test(`hostile substitution values never throw, resolve every slot and stay literal (seed ${SEED})`, async () => {
  const rnd = mulberry32(SEED);
  const problems = [];
  for (const loc of codes) {
    const i18n = load(i18nSource, loc);
    await i18n.setLanguage(loc);
    const keys = keysOf(loc);
    for (let run = 0; run < RUNS; run += 1) {
      const key = pick(rnd, keys);
      const message = catalogs[loc][key].message;
      const slots = (message.match(/\$[1-9]/g) || []).length;
      // Sentinels contain no "$", so any "$n" left in the output is unresolved.
      const sentinels = Array.from({ length: 9 }, (_, i) => `\u2039S${i + 1}\u203A`);
      let out;
      try { out = i18n.t(key, sentinels); } catch (e) { problems.push(`${loc}.${key} threw ${e.message}`); continue; }
      const stripped = message.replace(/\$\$/g, "");
      for (let n = 1; n <= 9; n += 1) {
        const used = (stripped.match(new RegExp("\\$" + n, "g")) || []).length;
        const seen = out.split(sentinels[n - 1]).length - 1;
        if (used !== seen) problems.push(`${loc}.${key}: $${n} used ${used}x but rendered ${seen}x (seed ${SEED})`);
      }
      if (/\$[1-9]/.test(out)) problems.push(`${loc}.${key}: unresolved $n in ${JSON.stringify(out)}`);

      // Hostile values: each must appear literally exactly as often as its slot is used,
      // and a value holding "$1" must not be substituted a second time.
      const values = Array.from({ length: 9 }, () => hostileValue(rnd));
      let hostile;
      try { hostile = i18n.t(key, values); } catch (e) { problems.push(`${loc}.${key} threw on hostile value: ${e.message} (seed ${SEED})`); continue; }
      // Rebuild expected with a one-pass reference implementation.
      const expected = message.replace(/\$([1-9])|\$\$/g, (m, d) => (m === "$$" ? "$" : values[d - 1]));
      if (hostile !== expected) problems.push(`${loc}.${key}: hostile output differs from one-pass expectation (seed ${SEED})`);
      if (slots === 0 && hostile !== message.replace(/\$\$/g, "$")) problems.push(`${loc}.${key}: slotless message changed`);
    }
  }
  assert.deepEqual(problems.slice(0, 20), [], `${problems.length} faults`);
});

test("missing, null and extra substitutions degrade to empty, never to 'undefined' or throw", async () => {
  for (const loc of codes) {
    const i18n = load(i18nSource, loc);
    await i18n.setLanguage(loc);
    for (const key of keysOf(loc)) {
      for (const subs of [undefined, null, [], [null], [undefined, undefined], "x", 7, ["a", "b", "c", "d", "e", "f", "g", "h", "i", "j", "k"]]) {
        const out = i18n.t(key, subs);
        assert.equal(typeof out, "string", `${loc}.${key}`);
        if (subs !== undefined && subs !== null) {
          assert.ok(!/undefined|null/.test(out) || /undefined|null/.test(catalogs[loc][key].message), `${loc}.${key} printed undefined/null`);
          assert.ok(!/\$[1-9]/.test(out), `${loc}.${key} left an unresolved slot for ${JSON.stringify(subs)}`);
        }
      }
    }
  }
});

test("count-bearing messages carry 0,1,2,5,11,21,100 intact in every locale", async () => {
  const counts = [0, 1, 2, 5, 11, 21, 100];
  const problems = [];
  for (const loc of codes) {
    const i18n = load(i18nSource, loc);
    await i18n.setLanguage(loc);
    for (const key of keysOf("en")) {
      const en = catalogs.en[key].message;
      if (!/\$1/.test(en) || /\$2/.test(en)) continue;
      const hasCountWord = /count|Count|total|Total|days?|Days?|sites|Sites|times|Times|blocked|Blocked/.test(key);
      if (!hasCountWord || !catalogs[loc][key]) continue;
      for (const n of counts) {
        const out = i18n.t(key, [n]);
        if (!out.includes(String(n))) problems.push(`${loc}.${key} lost the count ${n}: ${JSON.stringify(out)}`);
        if (/\$[1-9]/.test(out)) problems.push(`${loc}.${key} unresolved at ${n}`);
      }
    }
  }
  assert.deepEqual(problems.slice(0, 20), [], `${problems.length} faults`);
});

test("a catalog string reaches the DOM only as text or an attribute, never as markup", async () => {
  // Fake elements record every write channel i18n.js uses.
  const writes = [];
  const make = (attr, key) => {
    const el = { dataset: { [attr]: key }, textContent: "", attrs: {} };
    Object.defineProperty(el, "innerHTML", { set() { writes.push("innerHTML"); }, get() { return ""; } });
    Object.defineProperty(el, "outerHTML", { set() { writes.push("outerHTML"); }, get() { return ""; } });
    el.insertAdjacentHTML = () => writes.push("insertAdjacentHTML");
    el.setAttribute = (n, v) => { el.attrs[n] = v; };
    return el;
  };
  for (const loc of ["en", "ar", "ja", "de"]) {
    const keys = keysOf(loc).slice(0, 200);
    const els = [];
    keys.forEach((k, i) => els.push(make(["i18n", "i18nPlaceholder", "i18nTitle", "i18nAriaLabel", "i18nAlt"][i % 5], k)));
    const i18n = load(i18nSource, loc, els);
    await i18n.setLanguage(loc);
    i18n.localizeDocument();
    assert.deepEqual(writes, [], "markup channel used");
    assert.ok(els.some((e) => e.textContent || Object.keys(e.attrs).length), `${loc}: nothing was applied`);
  }
  // And no shipped page script routes the translator through a markup sink.
  for (const f of fs.readdirSync(path.join(root, "extension")).filter((n) => /^(popup|settings|warning|welcome|whats-new|diagnostics|i18n|recipes|currency)\.js$/.test(n))) {
    const src = fs.readFileSync(path.join(root, "extension", f), "utf8").replace(/\/\*[\s\S]*?\*\/|\/\/.*$/gm, "");
    const sinks = src.match(/(innerHTML|outerHTML|insertAdjacentHTML)\s*(=|\()[^;\n]*\b(t|i18n\.t|FitShieldI18n\.t|msg|message)\s*\(/g);
    assert.equal(sinks, null, `${f} feeds a translated string into a markup sink`);
  }
});

test("the Android runtime's i18n substitution behaves identically to the extension's", async () => {
  const rnd = mulberry32(SEED ^ 0xa5);
  const android = load(fs.readFileSync(androidI18n, "utf8"), "en");
  const ext = load(i18nSource, "en");
  await android.setLanguage("en");
  await ext.setLanguage("en");
  for (let i = 0; i < RUNS * 5; i += 1) {
    const key = pick(rnd, keysOf("en"));
    const values = Array.from({ length: 9 }, () => hostileValue(rnd));
    assert.equal(android.t(key, values), ext.t(key, values), key);
  }
});

const BIDI = /[\u202A-\u202E\u2066-\u2069]/g;
const OPEN = new Set(["\u202A", "\u202B", "\u202D", "\u202E"]); // closed by U+202C
const ISO = new Set(["\u2066", "\u2067", "\u2068"]);            // closed by U+2069

test("no message has unbalanced bidi controls or lone surrogates", () => {
  const problems = [];
  for (const loc of codes) {
    for (const key of keysOf(loc)) {
      const m = catalogs[loc][key].message;
      const stack = [];
      for (const ch of m.match(BIDI) || []) {
        if (OPEN.has(ch) || ISO.has(ch)) stack.push(ch);
        else if (ch === "\u202C") { if (!stack.length || !OPEN.has(stack[stack.length - 1])) { problems.push(`${loc}.${key}: stray U+202C`); break; } stack.pop(); }
        else if (ch === "\u2069") { if (!stack.length || !ISO.has(stack[stack.length - 1])) { problems.push(`${loc}.${key}: stray U+2069`); break; } stack.pop(); }
      }
      if (stack.length) problems.push(`${loc}.${key}: unclosed bidi control`);
      if (/[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/.test(m)) problems.push(`${loc}.${key}: lone surrogate`);
      if (/\uFFFD|[\u0000-\u0008\u000B\u000C\u000E-\u001F]/.test(m)) problems.push(`${loc}.${key}: replacement or control character`);
    }
  }
  assert.deepEqual(problems.slice(0, 20), [], `${problems.length} faults`);
});

test("RTL locales keep Latin brand names and placeholders intact", () => {
  const rtl = ["ar", "he", "fa", "ur", "ps", "ug", "yi"].filter((c) => catalogs[c]);
  assert.ok(rtl.length >= 6, "expected the six shipped RTL locales");
  const problems = [];
  for (const loc of rtl) {
    for (const key of keysOf("en")) {
      const en = catalogs.en[key].message;
      const tr = catalogs[loc][key] && catalogs[loc][key].message;
      if (!tr) continue;
      // Brand: if English names FitShield, the translation must too, spelled exactly.
      if (/FitShield/.test(en) && !/FitShield/.test(tr)) problems.push(`${loc}.${key}: brand name FitShield missing`);
      if (/fitshield/i.test(tr) && !/FitShield/.test(tr)) problems.push(`${loc}.${key}: brand name altered`);
      // Any Latin product term English carries (product names, not generic terms like URL that translators legitimately localise) survives.
      for (const term of en.match(/\b(Android|Chrome|Firefox|Edge|Google Play|Play Store)\b/g) || []) {
        if (!tr.includes(term)) problems.push(`${loc}.${key}: "${term}" not preserved`);
      }
      // Placeholders are ASCII and not wrapped in or split by RTL marks.
      if (/\$[\u200E\u200F\u061C\u202A-\u202E\u2066-\u2069]+[1-9]/.test(tr)) problems.push(`${loc}.${key}: bidi mark inside a placeholder`);
    }
  }
  assert.deepEqual(problems.slice(0, 30), [], `${problems.length} faults`);
});
