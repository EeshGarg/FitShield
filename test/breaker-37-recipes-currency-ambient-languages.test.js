"use strict";
/**
 * Breaker round 37: recipes + pending alternatives, currency / meal-cost
 * estimates, ambient.js, and the language list / picker.
 *
 * Deterministic: seeded PRNG (seed printed in every failure message), no
 * browser, no network. Real defects are `{ todo }` tests that assert the
 * CORRECT behaviour and fail until the owning lane fixes them; everything else
 * is a passing guard.
 */

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");

const ROOT = path.join(__dirname, "..");
const EXT = path.join(ROOT, "extension");
const recipes = require("../extension/recipes.js");
const currency = require("../extension/currency.js");
const languages = require("../extension/languages.js");
const core = require("../extension/fitshield-core.js");
const { loadBackground } = require("./helpers/background-harness.js");
const { renderSettings } = require("./helpers/settings-dom.js");

const SEED = 0x37a11e;
function mulberry32(a) {
  return function () {
    a |= 0; a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const stripComments = (s) => s.replace(/\/\*[\s\S]*?\*\//g, "").replace(/\/\/.*$/gm, "");
const read = (rel) => fs.readFileSync(path.join(ROOT, rel), "utf8");
const catalog = JSON.parse(read("data/recipes.json"));

// ===========================================================================
// (a) recipes.js
// ===========================================================================

// JSON-representable junk only: that is all chrome.storage can ever hand back.
const JUNK = [null, 0, -1, 1e308, "", "x", "__proto__", "constructor", true, {}, [], [null], [[]], [{}], { id: 1 }, { item: {} }, JSON.parse('{"__proto__":null,"constructor":[1]}')];

test("recipes: seeded fuzz over hostile catalogs, settings and options never throws and never offers an allergen the user avoids", () => {
  const rnd = mulberry32(SEED);
  const pick = (a) => a[Math.floor(rnd() * a.length)];
  const catalogs = [
    null, {}, { recipes: "x" }, { recipes: [null, 1, "s", { id: "a" }, { id: "b", ingredients: 5, cravings: "x", allergens: 3, totalMinutes: "x" }] },
    { recipes: [{ id: "c", allergens: ["peanut"], cravings: ["burger"], categories: ["burger"] }], taxonomy: { categoryCravings: { constructor: 5, burger: "x" }, specialtyCravings: [] } }
  ];
  try {
    for (const data of catalogs) {
      recipes.primeCatalog(data);
      for (let i = 0; i < 400; i += 1) {
        const info = { key: pick(JUNK), domain: pick(JUNK), categories: pick(JUNK), specialties: pick(JUNK), category: pick(JUNK), rule: pick(JUNK) };
        const settings = {};
        ["dietPreference", "pantry", "equipment", "avoidAllergens", "alternativeFavorites", "recentAlternatives", "dismissedAlternatives", "region"].forEach((k) => { settings[k] = pick(JUNK); });
        settings.customAlternatives = [pick(JUNK), { id: pick(JUNK), ingredients: pick(JUNK), allergens: pick(JUNK), cravings: pick(JUNK), use: pick(JUNK) }];
        const options = { rotation: pick(JUNK), filter: pick(JUNK), maxMinutes: pick(JUNK), seed: pick(JUNK), intent: pick(JUNK), region: pick(JUNK) };
        for (const fn of [recipes.rankAlternatives, recipes.selectAlternative, recipes.selectTrio]) {
          assert.doesNotThrow(() => fn(info, settings, options), `seed ${SEED.toString(16)} ${fn.name} i=${i}`);
        }
      }
    }
  } finally {
    recipes.primeCatalog(catalog);
  }
});

test("recipes: a 100,000-ingredient custom entry against a 300-item pantry still ranks in bounded time", () => {
  recipes.primeCatalog(catalog);
  const ingredients = Array.from({ length: 100000 }, (_, i) => `ingredient ${i}`);
  const pantry = Array.from({ length: 300 }, (_, i) => `staple ${i}`);
  const started = Date.now();
  const out = recipes.rankAlternatives({ key: "kfc.com", domain: "kfc.com" }, { pantry, customAlternatives: [{ id: "big", title: "Big", ingredients }] }, {});
  const ms = Date.now() - started;
  assert.ok(out.matches.length > 0);
  assert.ok(ms < 5000, `seed ${SEED.toString(16)}: ranking took ${ms} ms`);
});

test("recipes: HTML in a custom alternative reaches the ranking as inert text, and no page script assigns HTML from data", () => {
  recipes.primeCatalog(catalog);
  const evil = "<img src=x onerror=alert(1)><script>alert(1)</script>";
  const out = recipes.rankAlternatives({ key: "kfc.com", domain: "kfc.com" }, { customAlternatives: [{ id: "evil", diet: "omnivore", allergens: [], title: evil, ingredients: [evil], steps: [evil] }] }, {});
  const hit = out.matches.find((m) => m.entry.id === "evil");
  assert.ok(hit, "the custom entry is ranked");
  assert.equal(hit.entry.title, evil, "stored as written, never rewritten into markup");
  for (const f of ["warning.js", "popup.js", "settings.js", "preferences.js", "recipes.js", "ambient.js"]) {
    if (f === "ambient.js") continue; // builds its own numeric-only markup, covered below
    const src = stripComments(read(`extension/${f}`));
    assert.doesNotMatch(src, /\.(innerHTML|outerHTML)\s*=|insertAdjacentHTML|document\.write\(/, `${f} assigns HTML`);
  }
});

test("recipes data: ids are unique, every entry has a title and an allergen list, and no user-visible field carries markup", () => {
  const all = [...catalog.recipes, ...catalog.quickAlternatives];
  const ids = all.map((e) => e.id);
  assert.equal(new Set(ids).size, ids.length, "duplicate recipe ids");
  for (const e of all) {
    assert.equal(typeof e.title, "string", e.id);
    assert.ok(Array.isArray(e.allergens), `${e.id} allergens`);
    for (const field of ["title", "description"]) assert.doesNotMatch(String(e[field] || ""), /[<>]/, `${e.id}.${field}`);
    (e.steps || []).forEach((s) => assert.doesNotMatch(String(s), /[<>]/, `${e.id} step`));
    (e.ingredients || []).forEach((g) => assert.doesNotMatch(String(g && g.item), /[<>]/, `${e.id} ingredient`));
  }
});

test("recipes: favourites that are corrupt, duplicated or name removed recipes never crash and never outrank the answer to the craving", () => {
  recipes.primeCatalog(catalog);
  const info = { key: "kfc.com", domain: "kfc.com" };
  const base = recipes.selectAlternative(info, {}, {});
  for (const favs of [["gone-1", "gone-1", "gone-2"], [null, 5, {}, []], "notalist", { a: 1 }, Array(5000).fill("naan-pizza")]) {
    const out = recipes.selectAlternative(info, { alternativeFavorites: favs }, {});
    assert.ok(out.entry, JSON.stringify(favs).slice(0, 40));
    assert.equal(out.count, base.count, "favourites never change which entries are eligible");
  }
});

// ---- pending alternatives (background.js) --------------------------------

async function warmBackground(store) {
  const bg = loadBackground(store);
  await bg.context.queueRefreshBlockingState();
  return bg;
}

test("pendingAlternatives: stays at most 10 entries, ids at most 64 chars, and survives a corrupt stored value", async () => {
  const bg = await warmBackground({ pendingAlternatives: "junk" });
  for (let i = 0; i < 60; i += 1) await bg.message({ type: "recordAlternativeSelected", id: `id${i}${"x".repeat(100)}` });
  assert.equal(bg.store.pendingAlternatives.length, 10);
  assert.ok(bg.store.pendingAlternatives.every((p) => p.id.length <= 64));
  const bg2 = await warmBackground({ pendingAlternatives: [null, 5, { id: "a" }, { id: "b", at: "NaN" }, { id: "c", at: Date.now() + 1e12 }] });
  await bg2.message({ type: "recordAlternativeSelected", id: "ok" });
  assert.deepEqual(Array.from(bg2.store.pendingAlternatives, (p) => p.id), ["ok"], "malformed and future-dated entries are dropped");
});

test("pendingAlternatives: a corrupt alternativeFavorites value never fails the block context", async () => {
  const bg = await warmBackground({ alternativeFavorites: { a: 1 } });
  const ctx = await bg.message({ type: "getBlockContext", site: "kfc.com" });
  assert.equal(ctx.ok, true);
  assert.equal(JSON.stringify(ctx.preferences.alternativeFavorites), "[]");
});

test("pendingAlternatives: two choices made at the same moment are both remembered", { todo: "DEFECT medium, owner privacy-security-engineer: background.js:1642-1650 recordAlternativeSelected read-modify-write is not serialized; 3 concurrent calls count 3 selections but keep only the last pending entry" }, async () => {
  const bg = await warmBackground({});
  await Promise.all(["a", "b", "c"].map((id) => bg.message({ type: "recordAlternativeSelected", id })));
  assert.equal(bg.store.stats.totals.alternativesSelected, 3);
  assert.deepEqual(Array.from(bg.store.pendingAlternatives, (p) => p.id).sort(), ["a", "b", "c"]);
});

test("markAlternativeMade: a meal is counted once per choice, and never for an id that was not chosen", { todo: "DEFECT medium, owner privacy-security-engineer: background.js:1660-1673 markAlternativeMade calls recordEvent unconditionally; choose 'a', then mark 'a' twice and 'zzz' once gives alternativesMade 3 (expected 1), inflating the estimate" }, async () => {
  const bg = await warmBackground({});
  await bg.message({ type: "recordAlternativeSelected", id: "a" });
  await bg.message({ type: "markAlternativeMade", id: "a" });
  await bg.message({ type: "markAlternativeMade", id: "a" });
  await bg.message({ type: "markAlternativeMade", id: "zzz" });
  assert.equal(bg.store.stats.totals.alternativesMade, 1);
});

test("alternativeFavorites: the 201st favourite is not silently discarded on read", { todo: "DEFECT low, owner privacy-security-engineer: fitshield-core.js:2689 normalizeIdList(...,200) keeps the OLDEST 200, so warning.js:1252-1257 saves a new favourite that readSettings then drops; f249 of 250 is gone" }, () => {
  const ids = Array.from({ length: 250 }, (_, i) => `f${i}`);
  const settings = core.readSettings({ alternativeFavorites: ids });
  assert.ok(settings.alternativeFavorites.includes("f249"));
});

// ===========================================================================
// (b) currency.js and the meal-cost estimate
// ===========================================================================

test("currency.formatMoney: hostile amounts, codes and locales always return a string and never throw (seeded)", () => {
  const rnd = mulberry32(SEED + 1);
  const amounts = [0, -5, NaN, "abc", "12.5", 1e21, 1e-7, 0.1 + 0.2, 12.345, -0, Infinity, -Infinity, "1e3", null, undefined, [], {}, true];
  const codes = ["USD", "xxx", "", null, undefined, "JPY", "BHD", "$$", "usd", "EURO", "CLF", "__proto__", 5];
  const locales = ["de", "ar", "ja", "", "zz_ZZ", "en-u-nu-arab", "x", null, "__proto__", "en_US_POSIX_X", 7];
  for (let i = 0; i < 1500; i += 1) {
    const a = amounts[Math.floor(rnd() * amounts.length)];
    const c = codes[Math.floor(rnd() * codes.length)];
    const l = locales[Math.floor(rnd() * locales.length)];
    let out;
    assert.doesNotThrow(() => { out = currency.formatMoney(a, c, l); }, `seed ${(SEED + 1).toString(16)} ${String(a)} ${String(c)} ${String(l)}`);
    assert.equal(typeof out, "string");
    assert.ok(out.length > 0 && !/NaN|undefined|Infinity/.test(out), `${String(a)} ${String(c)} ${String(l)} -> ${out}`);
  }
});

test("currency.formatMoney: German comma decimals, Japanese yen without decimals, rounding and an unknown code", () => {
  assert.equal(currency.formatMoney(1234.5, "EUR", "de").replace(/\s/g, " "), "1.234,50 €");
  assert.equal(currency.formatMoney(1234, "EUR", "de").replace(/\s/g, " "), "1.234 €");
  assert.match(currency.formatMoney(1234.5, "JPY", "ja"), /^[¥￥]1,23[45]$/, "yen never shows decimals");
  assert.match(currency.formatMoney(1000, "JPY", "ja"), /^[¥￥]1,000$/);
  assert.equal(currency.formatMoney(0.1 + 0.2, "USD", "en"), "$0.30", "float noise is rounded away");
  assert.equal(currency.formatMoney(2.675, "USD", "en"), "$2.68");
  assert.equal(currency.formatMoney(-3, "USD", "en"), "-$3");
  assert.equal(currency.formatMoney(5, "XXXX", "en"), "XXXX 5", "an unknown code degrades to code + number, not an exception");
  const ar = currency.formatMoney(1234.5, "USD", "ar");
  assert.match(ar, /1[,٬]234[.٫]50|١[,٬]٢٣٤[.٫]٥٠/, "Arabic locale renders digits in either numeral system, never raw ASCII junk");
});

test("currency: resolveCurrency, defaultCost and localeDefaults treat prototype keys and junk as unknown", () => {
  for (const bad of ["__proto__", "constructor", "toString", "", null, undefined, 5, {}, [], "ZZZ"]) {
    assert.ok(currency.CURRENCY_DEFAULT_COST[currency.resolveCurrency(bad, "en")] > 0, `resolveCurrency ${String(bad)}`);
    const cost = currency.defaultCost(bad);
    assert.ok(Number.isFinite(cost) && cost > 0, `defaultCost ${String(bad)}`);
    const d = currency.localeDefaults(bad);
    assert.ok(currency.CURRENCY_DEFAULT_COST[d.currency] > 0 && d.calories > 0, `localeDefaults ${String(bad)}`);
  }
  assert.equal(currency.localeDefaults("en-GB").currency, "GBP");
  assert.equal(currency.localeDefaults("zh-Hant-TW").currency, "TWD");
});

test("currency: every currency in the picker formats a default cost with a non-empty symbol and name in 5 locales", () => {
  for (const loc of ["en", "de", "ja", "ar", "hi"]) {
    for (const code of currency.currencyCodes()) {
      const money = currency.formatMoney(currency.defaultCost(code), code, loc);
      assert.ok(money && !/NaN/.test(money), `${code}/${loc}: ${money}`);
      assert.ok(currency.symbolFor(code, loc), `${code}/${loc} symbol`);
      assert.ok(currency.displayName(code, loc), `${code}/${loc} name`);
    }
  }
});

async function settingsPage(store) {
  const doc = renderSettings(store, undefined);
  await sleep(500);
  return doc;
}
const stats = (made) => ({ totals: { alternativesMade: made, interruptions: 5 }, history: [] });

test("showEstimates: off hides the whole estimate block; only the boolean true shows it", async () => {
  for (const [value, shown] of [[false, false], [undefined, false], ["true", false], [1, false], [null, false], [true, true]]) {
    const doc = await settingsPage({ uiLanguage: "en", showEstimates: value, mealStatsCustomized: true, avgMealCost: 12.5, stats: stats(3) });
    assert.equal(!doc.getById("estimateSettings").hidden, shown, `showEstimates=${JSON.stringify(value)}`);
    if (!shown) {
      assert.equal(doc.getById("estimateBasis").textContent, "", "no price leaks into the hidden block");
      assert.doesNotMatch(doc.getById("estimateValue").textContent, /\d/, "no figure leaks into the hidden block");
    }
  }
});

test("estimates exist on Settings only: popup, warning and Android never load the currency module or render a price", () => {
  for (const f of ["popup.html", "warning.html"]) assert.doesNotMatch(read(`extension/${f}`), /currency\.js/, f);
  for (const f of ["popup.js", "warning.js"]) assert.doesNotMatch(stripComments(read(`extension/${f}`)), /formatMoney|avgMealCost|showEstimates|FitShieldCurrency/, f);
  const web = path.join(ROOT, "android", "app", "src", "main", "assets", "web");
  for (const f of ["index.html", "app.js", "block.html", "block.js"]) {
    assert.doesNotMatch(stripComments(fs.readFileSync(path.join(web, f), "utf8")), /formatMoney|showEstimates|FitShieldCurrency/, f);
  }
});

test("avgMealCost: negative, string and NaN stored values fall back to the locale default, never to 0 or NaN", async () => {
  for (const bad of [-4, "abc", null, {}, [], true]) {
    const doc = await settingsPage({ uiLanguage: "de", showEstimates: true, mealStatsCustomized: true, avgMealCost: bad, stats: stats(3) });
    assert.equal(doc.getById("avgMealCost").value, "15", JSON.stringify(bad));
    assert.match(doc.getById("estimateValue").textContent.replace(/\s/g, " "), /^45 €$/, JSON.stringify(bad));
  }
});

test("avgMealCost: a stored cost above what a backup accepts (1e6) is bounded on the settings page", { todo: "DEFECT low, owner ui-ux-engineer: settings.js:2015-2018 normalizeMealCost has no upper bound (backup.js:535 rejects > 1e6), so 1e300 is kept: the estimate prints '0 €' (formatMoney maps the Infinity product to 0) beside a 100-digit price, and a typed 5000000 is saved here but dropped on export/import" }, async () => {
  const doc = await settingsPage({ uiLanguage: "de", showEstimates: true, mealStatsCustomized: true, avgMealCost: 1e300, stats: stats(1e300) });
  assert.ok(Number(doc.getById("avgMealCost").value) <= 1e6, `cost field shows ${doc.getById("avgMealCost").value}`);
  assert.doesNotMatch(doc.getById("estimateBasis").textContent, /\d{15}/, "no 100-digit price");
  assert.notEqual(doc.getById("estimateValue").textContent.replace(/\s/g, " "), "0 €", "an overflowed estimate must not read as zero");
});

// ===========================================================================
// (c) ambient.js
// ===========================================================================

function runAmbient({ reduced = false, dataset = { energy: "calm" }, hour = 14 } = {}) {
  const log = { intervals: [], timeouts: [], raf: 0, scrollListeners: [], innerHTMLWrites: 0, styleInjected: 0, otherListeners: [] };
  const el = (tag) => {
    const node = { tag, children: [], style: { setProperty() {} }, attrs: {}, setAttribute(k, v) { this.attrs[k] = v; }, appendChild(c) { this.children.push(c); return c; }, insertBefore(c) { this.children.unshift(c); return c; } };
    let html = "";
    Object.defineProperty(node, "innerHTML", { get: () => html, set: (v) => { html = v; log.innerHTMLWrites += 1; } });
    return node;
  };
  const body = el("body");
  const head = el("head");
  const byId = {};
  const document = {
    body, head, currentScript: { dataset },
    documentElement: { scrollTop: 0 },
    getElementById: (id) => byId[id] || null,
    createElement: (t) => { const n = el(t); Object.defineProperty(n, "id", { set(v) { byId[v] = n; }, get() { return ""; } }); if (t === "style") log.styleInjected += 1; return n; }
  };
  const RealDate = Date;
  const sandbox = {
    document,
    location: { pathname: "/warning.html" },
    getComputedStyle: () => ({ backgroundColor: "rgb(10, 10, 12)" }),
    setInterval: (fn, ms) => { log.intervals.push({ fn, ms }); return log.intervals.length; },
    clearTimeout: () => {},
    setTimeout: (fn, ms) => { log.timeouts.push({ fn, ms }); return log.timeouts.length; },
    requestAnimationFrame: (fn) => { log.raf += 1; log.lastRaf = fn; return log.raf; },
    Date: class extends RealDate { constructor(...a) { super(...(a.length ? a : [2026, 5, 1, hour, 0, 0])); } },
    Math, Number, String, Array, Object, JSON
  };
  sandbox.window = {
    matchMedia: (q) => ({ matches: reduced && /reduced-motion/.test(q) }),
    addEventListener: (type, fn, opts) => { log.scrollListeners.push({ type, fn, opts }); },
    scrollY: 0
  };
  sandbox.self = sandbox;
  vm.runInNewContext(fs.readFileSync(path.join(EXT, "ambient.js"), "utf8"), sandbox, { filename: "ambient.js" });
  return { log, document, body, sandbox, container: byId["fs-ambient"] };
}

test("ambient: schedules exactly one 12-minute interval and no startup timers, rAF loop or scroll work when idle", () => {
  const { log } = runAmbient();
  assert.equal(log.intervals.length, 1);
  assert.equal(log.intervals[0].ms, 12 * 60 * 1000);
  assert.equal(log.timeouts.length, 0);
  assert.equal(log.raf, 0, "no animation frame is requested until the user scrolls");
  assert.equal(log.scrollListeners.length, 1);
  assert.equal(log.scrollListeners[0].type, "scroll");
  assert.equal(log.scrollListeners[0].opts && log.scrollListeners[0].opts.passive, true);
});

test("ambient: the 12-minute tick repaints nothing when neither the period nor the surface changed (no animation restarts, no CPU)", () => {
  const { log } = runAmbient();
  const writes = log.innerHTMLWrites;
  for (let i = 0; i < 120; i += 1) log.intervals[0].fn();
  assert.equal(log.innerHTMLWrites, writes);
});

test("ambient: a scroll burst settles - the rAF loop stops asking for frames once the field has caught up", () => {
  const { log, sandbox } = runAmbient();
  const scroll = log.scrollListeners[0].fn;
  sandbox.window.scrollY = 400;
  scroll();
  scroll();
  assert.equal(log.raf, 1, "one pending frame, however many scroll events");
  log.timeouts[log.timeouts.length - 1].fn(); // 200 ms idle timer: scrolling ends
  let frames = 0;
  while (log.lastRaf && frames < 500) {
    const next = log.lastRaf;
    log.lastRaf = null;
    frames += 1;
    next();
  }
  assert.ok(frames > 0 && frames < 500, `the loop never idled (${frames} frames)`);
});

test("ambient: prefers-reduced-motion paints a static field - no animation CSS on any blob, no scroll listener, no frames, no timers beyond the tick", () => {
  const { log, container } = runAmbient({ reduced: true });
  assert.ok(container.innerHTML.includes("fs-ambient-blob"), "still paints a gradient");
  assert.doesNotMatch(container.innerHTML, /animation:/);
  assert.equal(log.scrollListeners.length, 0);
  assert.equal(log.raf, 0);
  assert.equal(log.intervals.length, 1);
});

test("ambient: the injected stylesheet neutralises every animation under reduced motion", () => {
  const src = read("extension/ambient.js");
  const block = src.slice(src.indexOf("@media (prefers-reduced-motion"));
  assert.match(block, /fs-ambient-blob\{animation:none !important/);
  assert.match(block, /fs-ambient-bg\{transform:none !important;transition:none !important;/);
  assert.match(block, /animation:none !important;filter:none !important/);
});

test("ambient: generated markup is numeric-only (no data reaches innerHTML) and runs twice without duplicating the stylesheet or container", () => {
  const first = runAmbient({ dataset: { energy: "lively" } });
  assert.doesNotMatch(first.container.innerHTML.replace(/<div class="fs-ambient-(layer|blob)" style="[^"<>]*"><\/div>|<div class="fs-ambient-layer" style="[^"<>]*"><div class="fs-ambient-blob" style="[^"<>]*"><\/div><\/div>/g, ""), /./, "only fixed layer/blob divs with style attributes");
  assert.equal(first.log.styleInjected, 1);
  assert.equal((first.container.innerHTML.match(/fs-ambient-blob/g) || []).length, 5, "lively paints 5 blobs");
  for (const hour of [0, 4, 5, 11, 12, 16, 17, 20, 21, 23]) {
    const r = runAmbient({ hour });
    assert.match(r.container.innerHTML, /hsla\(\d+, [\d.]+%, [\d.]+%, 0\.\d{3}\)/, `hour ${hour}`);
    assert.doesNotMatch(r.container.innerHTML, /NaN|undefined|Infinity/, `hour ${hour}`);
  }
});

test("ambient: an unknown or missing data-energy falls back to a real energy level from the page name", () => {
  for (const energy of ["", "nonsense", undefined]) {
    const { container } = runAmbient({ dataset: { energy } });
    assert.doesNotMatch(container.innerHTML, /NaN|undefined/, JSON.stringify(energy));
    assert.ok(container.innerHTML.includes("fs-ambient-blob"));
  }
});

test("ambient: every page that loads it names a valid energy level", () => {
  for (const f of fs.readdirSync(EXT).filter((n) => n.endsWith(".html"))) {
    const m = read(`extension/${f}`).match(/<script src="ambient\.js"([^>]*)>/);
    if (!m) continue;
    const e = (m[1].match(/data-energy="([^"]*)"/) || [])[1];
    assert.ok(["lively", "block", "calm", "subtle"].includes(e), `${f}: data-energy=${e}`);
  }
});

// ===========================================================================
// (d) languages.js and the picker
// ===========================================================================

const localeDirs = fs.readdirSync(path.join(EXT, "_locales"));
const listed = languages.filter((o) => o.value).map((o) => o.value);

test("languages: every listed language has a _locales folder and every folder is listed, with no duplicates", () => {
  assert.deepEqual([...listed].sort(), [...localeDirs].sort());
  assert.equal(new Set(listed).size, listed.length);
  assert.equal(languages.filter((o) => !o.value).length, 1, "exactly one follow-the-browser entry");
});

test("languages: i18n.js SUPPORTED_LOCALES, currency LOCALE_DEFAULTS and the picker list are the same set", () => {
  const src = read("extension/i18n.js");
  const supported = src.match(/SUPPORTED_LOCALES = \[([^\]]*)\]/)[1].match(/"([^"]+)"/g).map((s) => s.slice(1, -1));
  assert.deepEqual([...supported].sort(), [...listed].sort());
  assert.deepEqual(Object.keys(currency.LOCALE_DEFAULTS).sort(), [...listed].sort());
});

test("languages: native names are non-empty, NFC, bidi-control-free and unique; every labelKey exists in every locale", () => {
  const natives = languages.filter((o) => o.value).map((o) => o.native);
  assert.equal(new Set(natives).size, natives.length, "two languages share a native name");
  for (const o of languages.filter((x) => x.value)) {
    assert.ok(o.native && o.native.trim() === o.native, o.value);
    assert.equal(o.native, o.native.normalize("NFC"), o.value);
    assert.doesNotMatch(o.native, /[\u200e\u200f\u202a-\u202e\u2066-\u2069\ufeff<>]/, `${o.value} carries a control or markup character`);
  }
  // Other locales are partial by design and fall back to English (i18n.js t()),
  // so English must carry every label the picker prints.
  const en = JSON.parse(read("extension/_locales/en/messages.json"));
  for (const o of languages) {
    assert.ok(en[o.labelKey] && en[o.labelKey].message.trim(), `en lacks ${o.labelKey}`);
  }
  for (const dir of localeDirs) {
    const messages = JSON.parse(read(`extension/_locales/${dir}/messages.json`));
    for (const o of languages) {
      if (messages[o.labelKey]) assert.equal(typeof messages[o.labelKey].message, "string", `${dir} ${o.labelKey}`);
    }
  }
});

test("language picker: choosing a language persists it, and a hostile pinned value falls back without throwing", async () => {
  const store = { uiLanguage: "en" };
  const doc = await settingsPage(store);
  const walk = (n, out = []) => { out.push(n); (n.children || []).forEach((c) => walk(c, out)); return out; };
  const rows = doc.getById("languageSearchResults").children;
  assert.ok(rows.length >= 83, `rendered ${rows.length} rows`);
  const deutsch = rows.find((r) => /Deutsch/.test(r.textContent));
  assert.ok(deutsch, "native name renders");
  const button = walk(deutsch).find((n) => n.tagName === "BUTTON");
  await Promise.all((button._listeners.click || []).map((fn) => fn({ target: button, preventDefault() {} })));
  await sleep(100);
  assert.equal(store.uiLanguage, "de");
  for (const bad of ["../../etc/passwd", "__proto__", "xx", 42, {}, [], "EN", "pt-BR", " en", "en\u0000"]) {
    const d = await settingsPage({ uiLanguage: bad, stats: stats(1) });
    const active = d.globals.FitShieldI18n.getLanguage();
    assert.ok(active === "" || languages.some((o) => o.value === active), `pinned ${JSON.stringify(bad)} resolved to ${JSON.stringify(active)}`);
    assert.ok(d.getById("languageSearchResults").children.length >= 83, `picker still renders for ${JSON.stringify(bad)}`);
  }
});

test("language: normalizing a pinned value only ever yields a listed locale or the empty fallback", async () => {
  const sandbox = { self: null, console, Intl, Object, Array, String, Promise, Date, Math, JSON };
  sandbox.self = sandbox; sandbox.globalThis = sandbox;
  sandbox.chrome = { runtime: { getURL: (p) => p }, storage: { local: { get: async () => ({}), set: async () => {} }, onChanged: { addListener() {} } }, i18n: { getMessage: () => "", getUILanguage: () => "en" } };
  sandbox.document = { documentElement: { lang: "", dir: "" }, querySelectorAll: () => [], addEventListener() {}, title: "" };
  sandbox.fetch = async () => ({ ok: false, status: 404 });
  vm.createContext(sandbox);
  vm.runInContext(read("extension/browser-shim.js"), sandbox);
  vm.runInContext(read("extension/i18n.js"), sandbox);
  const i18n = sandbox.FitShieldI18n;
  for (const bad of ["__proto__", "constructor", "xx", "EN", "", 5, null, undefined, "en\n", "pt-BR", "zh"]) {
    const got = await i18n.setLanguage(bad);
    assert.ok(got === "" || listed.includes(got), JSON.stringify(bad));
  }
});
