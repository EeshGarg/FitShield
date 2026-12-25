"use strict";
/**
 * Breaker round 22: appearance/theme, the block-page alternatives picker and the
 * version / what's-new logic.
 *
 * Every test asserts the CORRECT behaviour. A confirmed defect is marked
 * `{ todo: "breaker-22: <file:line> <what goes wrong>" }` so it is reported but
 * does not fail the run until the owning lane fixes it; held invariants are plain
 * tests. Deterministic: seeded PRNG (mulberry32), no browser, no network.
 */

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");

const ROOT = path.join(__dirname, "..");
const EXT = path.join(ROOT, "extension");
const WEB = path.join(ROOT, "android", "app", "src", "main", "assets", "web");

const core = require("../extension/fitshield-core.js");
const recipes = require("../extension/recipes.js");
const { makeLazyDocument, settle } = require("./helpers/lazy-dom.js");
const { loadBackground } = require("./helpers/background-harness.js");

const SEED = 0x22b4ea;
function mulberry32(a) {
  return function () {
    a |= 0; a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}
const rnd = mulberry32(SEED);
const hex6 = () => "#" + Array.from({ length: 3 }, () => Math.floor(rnd() * 256).toString(16).padStart(2, "0")).join("");

// ===========================================================================
// 1. Theme: the stored `theme` object (fitshield-core.js normalizeTheme)
// ===========================================================================

const HOSTILE_COLOURS = [
  "red;background:url(http://evil.example/x)",
  "expression(alert(1))",
  "url(http://evil.example/beacon)",
  "#fff;color:red",
  "#fff} body{display:none",
  "rgb(0,0,0);x:y",
  "var(--x)",
  "javascript:alert(1)",
  "red",
  "transparent",
  "",
  "   ",
  123,
  null,
  { toString() { return "#fff"; } },
  ["#fff"]
];

test("normalizeTheme: hostile / non-colour values never reach the stored theme", () => {
  for (const bad of HOSTILE_COLOURS) {
    const out = core.normalizeTheme({ bg: bad, panel: bad, border: bad, text: bad, muted: bad, accent: bad });
    assert.deepEqual(Object.keys(out), [], `seed ${SEED.toString(16)}: ${JSON.stringify(bad)} survived`);
  }
});

test("normalizeTheme: prototype-pollution keys neither pollute nor survive", () => {
  const parsed = JSON.parse('{"__proto__":{"bg":"#fff","polluted":"#000"},"constructor":{"bg":"#fff"},"bg":"#abc"}');
  const out = core.normalizeTheme(parsed);
  assert.equal(Object.getPrototypeOf(out), Object.prototype);
  assert.equal(({}).polluted, undefined);
  assert.equal(out.bg, "#abc");
  assert.equal(Object.keys(out).includes("constructor"), false);
});

test("normalizeTheme: a theme stored as a string, array, number or null yields an empty theme", () => {
  for (const bad of ["dark", ["#fff"], 7, null, undefined, true]) {
    assert.deepEqual(core.normalizeTheme(bad), {}, JSON.stringify(bad));
  }
});

test("normalizeTheme: radius and popupWidth are clamped, NaN and Infinity dropped", () => {
  const out = core.normalizeTheme({ radius: 1e9, popupWidth: -5 });
  assert.equal(out.radius, 1000);
  assert.equal(out.popupWidth, core.MIN_LAYOUT_WIDTH || 420);
  assert.deepEqual(core.normalizeTheme({ radius: NaN, popupWidth: Infinity, bg: "#FFF" }), { bg: "#FFF" });
});

test("normalizeTheme: #fff and #ffffff are both accepted and kept as written", () => {
  assert.equal(core.normalizeTheme({ bg: " #fff " }).bg, "#fff");
  assert.equal(core.normalizeTheme({ bg: "#FFFFFF" }).bg, "#FFFFFF");
  assert.equal(core.normalizeTheme({ bg: "rgba(0, 0, 0, 0.5)" }).bg, "rgba(0, 0, 0, 0.5)");
});

test("normalizeTheme: only colours CSS would parse are kept (no #12345, #1234567, rgb(.,.,.))",
  { todo: "breaker-22: extension/fitshield-core.js:1842 COLOR_PATTERN accepts 5- and 7-digit hex and rgb()/rgb(.,.,.) that no CSS parser accepts; the value is stored and every colour derived from it is invalid" },
  () => {
    for (const bad of ["#12345", "#1234567", "rgb()", "rgb(.,.,.)", "rgba(,,,)", "hsl(deg)", "rgb(%%%)"]) {
      assert.deepEqual(core.normalizeTheme({ bg: bad }), {}, `${bad} was stored`);
    }
  });

test("normalizeTheme: a megabyte colour string is bounded",
  { todo: "breaker-22: extension/fitshield-core.js:1842 COLOR_PATTERN has no length cap, so a 1 MB rgba(0,0,0,...) string is stored and copied into every page's style" },
  () => {
    const huge = "rgba(" + "0,".repeat(500000) + "0)";
    const out = core.normalizeTheme({ bg: huge });
    assert.ok(!out.bg || out.bg.length <= 128, `stored ${out.bg && out.bg.length} chars`);
  });

test("hexToRgba never emits NaN for any colour normalizeTheme accepts",
  { todo: "breaker-22: extension/fitshield-core.js:1906 hexToRgba only understands #rgb and #rrggbb; #rgba, rgb(...) and hsl(...) (all accepted by normalizeTheme) give rgba(NaN, ...) which the browser drops, so panelSoft/shadow/accentDim vanish" },
  () => {
    for (const ok of ["#fff8", "rgb(1,2,3)", "rgba(1,2,3,0.5)", "hsl(120,50%,50%)", "#ffffff80"]) {
      assert.equal(core.normalizeTheme({ accent: ok }).accent, ok, "precondition: accepted");
      assert.ok(!/NaN/.test(core.hexToRgba(ok, 0.22)), `hexToRgba(${ok}) = ${core.hexToRgba(ok, 0.22)}`);
    }
  });

test("hexToRgba: #rgb and #rrggbb are exact", () => {
  assert.equal(core.hexToRgba("#fff", 0.5), "rgba(255, 255, 255, 0.5)");
  assert.equal(core.hexToRgba("#7ef0a8", 1), "rgba(126, 240, 168, 1)");
});

// ---------------------------------------------------------------------------
// Light / dark / system resolution (core)
// ---------------------------------------------------------------------------

test("theme mode: system follows prefers-color-scheme live; garbage modes fall back to the default mode (dark)", () => {
  assert.equal(core.resolveThemeMode("system", true), "light");
  assert.equal(core.resolveThemeMode("system", false), "dark");
  assert.equal(core.resolveThemeMode("dark", true), "dark");
  assert.equal(core.resolveThemeMode("light", false), "light");
  for (const bad of ["", null, undefined, 3, {}, "__proto__"]) {
    assert.equal(core.normalizeThemeMode(bad), "dark", JSON.stringify(bad));
    assert.ok(["system", "light", "dark"].includes(core.normalizeThemeMode(bad)));
  }
});

test("theme mode: an untouched preset follows the OS flip, a hand-picked palette never does", () => {
  const P = core.THEME_MODE_PRESETS;
  assert.equal(core.shouldUseResolvedPreset(P.dark, "system"), true);
  assert.equal(core.shouldUseResolvedPreset({ ...P.light, bg: P.light.bg.toUpperCase() }, "system"), true);
  assert.equal(core.shouldUseResolvedPreset({ ...P.dark, accent: "#123456" }, "system"), false);
  assert.equal(core.shouldUseResolvedPreset(P.dark, "dark"), false);
  assert.equal(core.shouldUseResolvedPreset(undefined, "system"), true);
  assert.equal(core.shouldUseResolvedPreset("dark", "system"), false, "a string theme is not a preset");
});

// ---------------------------------------------------------------------------
// Contrast: the extension pages (popup/settings/warning/whats-new)
// ---------------------------------------------------------------------------

function lum(h) {
  const x = h.length === 4 ? h.slice(1).split("").map((c) => c + c).join("") : h.slice(1);
  const [r, g, b] = [0, 2, 4].map((i) => parseInt(x.slice(i, i + 2), 16) / 255)
    .map((s) => (s <= 0.03928 ? s / 12.92 : Math.pow((s + 0.055) / 1.055, 2.4)));
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}
const ratio = (a, b) => (Math.max(lum(a), lum(b)) + 0.05) / (Math.min(lum(a), lum(b)) + 0.05);

// whats-new.js is the one page script that loads in a lazy DOM without its siblings.
function runWhatsNew({ theme, themeMode, changelog, version = "1.0" }) {
  const html = fs.readFileSync(path.join(EXT, "whats-new.html"), "utf8");
  const document = makeLazyDocument(html, { strict: true });
  const store = { theme, themeMode };
  const sandbox = {
    document,
    window: { matchMedia: () => ({ matches: false }), location: { href: "" }, close() {} },
    chrome: {
      runtime: { getURL: (p) => "chrome-extension://test/" + p, getManifest: () => ({ version }) },
      storage: {
        local: {
          get: async (keys) => { const o = {}; [].concat(keys).forEach((k) => { if (k in store) o[k] = store[k]; }); return o; },
          set: async (o) => { Object.assign(store, o); }
        }
      }
    },
    fetch: async () => ({ ok: true, json: async () => changelog }),
    console: { error() {}, log() {} },
    Array, Object, String, Number, JSON, Promise, Math, RegExp
  };
  sandbox.self = sandbox;
  vm.createContext(sandbox);
  vm.runInContext(fs.readFileSync(path.join(EXT, "whats-new.js"), "utf8"), sandbox, { filename: "whats-new.js" });
  return { document, store, done: () => settle(20) };
}

test("what's-new page: element ids the script needs exist in whats-new.html", () => {
  const html = fs.readFileSync(path.join(EXT, "whats-new.html"), "utf8");
  for (const id of ["releases", "openSettings", "close"]) {
    assert.match(html, new RegExp(`id="${id}"`), id);
  }
});

test("what's-new page: a text colour equal to the background is still readable",
  { todo: "breaker-22: extension/whats-new.js:~100 (and settings.js:190, popup.js, warning.js:252) applyTheme writes --text and --bg verbatim; with text == bg (accepted by normalizeTheme, no readableText guard unlike Android theme.js:90) every label is invisible" },
  async () => {
    const run = runWhatsNew({
      theme: { bg: "#222222", text: "#222222", panel: "#222222", accent: "#7ef0a8", muted: "#222222", border: "#222222" },
      themeMode: "dark", changelog: { entries: [] }
    });
    await run.done();
    const s = run.document.documentElement.style;
    assert.ok(ratio(s["--text"], s["--bg"]) >= 4.5, `--text ${s["--text"]} on --bg ${s["--bg"]} = ${ratio(s["--text"], s["--bg"]).toFixed(2)}`);
  });

test("what's-new page: hostile stored theme / garbage themeMode / string theme never throws and the page still renders", async () => {
  const shapes = [
    { theme: "dark", themeMode: "light" },
    { theme: ["x"], themeMode: 5 },
    { theme: { bg: "red;background:url(x)", text: "expression(1)", accent: "#zzz" }, themeMode: "system" },
    { theme: null, themeMode: null },
    { theme: { bg: "rgba(0,0,0,0)", text: "rgba(0,0,0,0)" }, themeMode: "dark" }
  ];
  for (const shape of shapes) {
    const run = runWhatsNew({ ...shape, changelog: { entries: [{ version: "1.0", date: "d", title: "t", changes: ["a"] }] } });
    await run.done();
    assert.equal(run.document.getElementById("releases").children.length, 1, JSON.stringify(shape));
  }
});

test("what's-new page: HTML in a changelog entry renders as text, a non-string title never prints [object Object]", async () => {
  const run = runWhatsNew({
    changelog: { entries: [
      { version: "<img src=x onerror=alert(1)>", date: "<b>d</b>", title: "<script>alert(1)</script>", changes: ["<a href=\"javascript:alert(1)\">x</a>", 5, null, {}] },
      { version: "0.9", title: { a: 1 }, changes: "nope" },
      null, 7, "str", []
    ] }
  });
  await run.done();
  const rel = run.document.getElementById("releases");
  const all = [];
  const walk = (n) => { all.push(n); (n.children || []).forEach(walk); };
  walk(rel);
  for (const n of all) {
    assert.ok(!("innerHTML" in n) || n.innerHTML === undefined, "no innerHTML was assigned");
    assert.ok(!/^(A|IMG|SCRIPT|B)$/.test(n.tagName), `${n.tagName} element created from data`);
  }
  assert.equal(rel.children.length, 2, "null/number/string/array entries skipped, the two objects rendered");
  const texts = all.map((n) => n.textContent);
  assert.ok(!texts.some((t) => t === "[object Object]"), "[object Object] printed for a non-string title");
});

// ---------------------------------------------------------------------------
// Android theme.js (hand-written)
// ---------------------------------------------------------------------------

function loadAndroidTheme({ prefersLight = false } = {}) {
  const attrs = {};
  const style = { setProperty(k, v) { this[k] = v; } };
  const sandbox = {
    document: { documentElement: { style, setAttribute: (k, v) => { attrs[k] = String(v); } } },
    matchMedia: (q) => ({ matches: /light/.test(q) ? prefersLight : false })
  };
  sandbox.self = sandbox;
  vm.createContext(sandbox);
  vm.runInContext(fs.readFileSync(path.join(WEB, "theme.js"), "utf8"), sandbox, { filename: "theme.js" });
  return { T: sandbox.FitShieldTheme, style, attrs, sandbox };
}

test("android theme.js: mode resolution follows prefers-color-scheme and re-resolves per call", () => {
  const dark = loadAndroidTheme({ prefersLight: false }).T;
  const light = loadAndroidTheme({ prefersLight: true }).T;
  assert.equal(dark.resolveMode("system"), "dark");
  assert.equal(light.resolveMode("system"), "light");
  assert.equal(light.resolveMode("dark"), "dark");
  assert.equal(dark.resolveMode("light"), "light");
  for (const bad of ["", null, undefined, 4, {}, "__proto__"]) {
    assert.equal(dark.resolveMode(bad), "dark");
    assert.equal(light.resolveMode(bad), "light");
  }
});

test("android theme.js: text equal or near-equal to the background is lifted to about 4.5:1, or to the best a mid-tone background allows (property run)", () => {
  const { T, style } = loadAndroidTheme();
  for (let i = 0; i < 300; i++) {
    const bg = hex6();
    const text = i % 3 === 0 ? bg : i % 3 === 1 ? hex6() : "#" + bg.slice(1).replace(/./g, (c) => ((parseInt(c, 16) + (rnd() < 0.5 ? 1 : 0)) & 15).toString(16));
    T.applyThemeColors({ bg, panel: bg, text, accent: hex6(), radius: 16 });
    const best = Math.max(ratio("#000000", bg), ratio("#ffffff", bg));
    assert.ok(ratio(style["--text"], style["--bg"]) >= Math.min(4.4, best * 0.85), `seed ${SEED.toString(16)} i=${i} bg=${bg} text=${text} -> ${style["--text"]}`);
  }
});

test("android theme.js: the emitted --text clears WCAG 4.5:1 after hex rounding",
  { todo: "breaker-22: android/app/src/main/assets/web/theme.js:73-81 readableText/readableMix test the UNROUNDED mix against 4.5 and then rgbToHex rounds it; bg #e73831 with text #af5c5c emits --text #1a0e0e at 4.499:1, just under the bar the code claims" },
  () => {
    const { T, style } = loadAndroidTheme();
    T.applyThemeColors({ bg: "#e73831", panel: "#e73831", text: "#af5c5c", accent: "#00ff00", radius: 16 });
    assert.ok(ratio(style["--text"], style["--bg"]) >= 4.5, "ratio " + ratio(style["--text"], style["--bg"]));
  });

test("android theme.js: #fff and #ffffff produce identical output; alpha-0 hex8 does not change the colour", () => {
  const a = loadAndroidTheme(), b = loadAndroidTheme();
  a.T.applyThemeColors({ bg: "#fff", panel: "#fff", text: "#000", accent: "#0f0", radius: 16 });
  b.T.applyThemeColors({ bg: "#ffffff", panel: "#ffffff", text: "#000000", accent: "#00ff00", radius: 16 });
  for (const k of ["--panel", "--panel-soft", "--border", "--muted", "--accent-text", "--accent-text-2", "--accent-ink", "--glass-hi"]) {
    assert.equal(a.style[k], b.style[k], k);
  }
});

test("android theme.js: applyStored with garbage stored values never throws and falls back to the preset", async () => {
  const shapes = [
    { themeMode: "dark", themeColors: "dark" },
    { themeMode: "light", themeColors: ["#fff"] },
    { themeMode: 7, themeColors: 5 },
    { themeMode: null, themeColors: null },
    { themeMode: "light", themeColors: {} },
    { themeMode: "light", themeColors: { bg: "#000000" } },
    JSON.parse('{"themeMode":"dark","themeColors":{"__proto__":{"bg":"#ff0000"}}}')
  ];
  for (const shape of shapes) {
    const { T, style } = loadAndroidTheme();
    const colors = await T.applyStored({ get: async () => shape });
    assert.equal(typeof colors.bg, "string", JSON.stringify(shape));
    assert.ok(ratio(style["--text"], style["--bg"]) >= 4.5, JSON.stringify(shape));
  }
});

test("android theme.js: only literal colours reach the document style",
  { todo: "breaker-22: android/app/src/main/assets/web/theme.js:99-113 applyThemeColors writes c.bg, c.text and c.accent into style custom properties unvalidated (the extension normalizes with COLOR_PATTERN); a restored/imported themeColors of url(http://...) or 'red;background:url(x)' lands verbatim" },
  async () => {
    const { T, style } = loadAndroidTheme();
    await T.applyStored({ get: async () => ({ themeMode: "dark", themeColors: { bg: "url(http://evil.example/b)", text: "#ffffff", accent: "red;background:url(x)", panel: "expression(1)" } }) });
    for (const k of ["--bg", "--text", "--accent"]) {
      assert.match(String(style[k]), /^(#[0-9a-f]{3,8}|rgba?\([0-9.,\s%]+\))$/i, `${k} = ${style[k]}`);
    }
  });

test("android theme.js: --radius stays inside 0..1000px",
  { todo: "breaker-22: android/app/src/main/assets/web/theme.js:111 --radius = (Number(c.radius)||16)+'px' has no clamp (extension clamps 0..1000); -5 and 1e9 are applied as-is" },
  () => {
    for (const radius of [-5, 1e9, 99999]) {
      const { T, style } = loadAndroidTheme();
      T.applyThemeColors({ bg: "#000000", panel: "#111111", text: "#ffffff", accent: "#00ff00", radius });
      const px = parseFloat(style["--radius"]);
      assert.ok(px >= 0 && px <= 1000, `radius ${radius} -> ${style["--radius"]}`);
    }
  });

test("android theme.js: 4-digit hex (#rgba) is read as a colour, not as yellow",
  { todo: "breaker-22: android/app/src/main/assets/web/theme.js:16-19 hexToRgb only expands 3-digit hex; '#0f08' is parsed as 6 digits (0f,08,NaN->0) giving rgb(15,8,0)" },
  () => {
    const { T } = loadAndroidTheme();
    assert.deepEqual(JSON.parse(JSON.stringify(T.hexToRgb("#0f08"))), { r: 0, g: 255, b: 0 });
  });

// ===========================================================================
// 2. Block-page alternatives picker (recipes.js, custom alternatives)
// ===========================================================================

const catalogData = JSON.parse(fs.readFileSync(path.join(ROOT, "data", "recipes.json"), "utf8"));
const INFO = { key: "mcdonalds.com", domain: "mcdonalds.com", category: "fastfood" };

function withCatalog(data, fn) {
  const before = recipes.getCatalog();
  recipes.primeCatalog(data);
  try { return fn(); } finally { if (before) { recipes.primeCatalog({ recipes: before.entries, taxonomy: before.taxonomy }); } }
}
const custom = (id, extra = {}) => ({
  id, kind: "custom", title: "T " + id, description: "", ingredients: [], steps: ["s"],
  totalMinutes: 5, activeMinutes: 5, equipment: [], diet: "omnivore", categories: [], cravings: [], ...extra
});
const walkAll = (settings, opts = {}) => {
  const n = recipes.rankAlternatives(INFO, settings, opts).matches.length;
  const seen = [];
  for (let r = 0; r < n; r++) seen.push(recipes.selectAlternative(INFO, settings, { ...opts, rotation: r }).entry.id);
  return seen;
};

test("alternatives: an empty catalog with no custom entries is an explicit exhausted state, not a throw", () => {
  withCatalog({}, () => {
    for (const settings of [{}, null, undefined, { customAlternatives: "x" }, { customAlternatives: [{}] }]) {
      const pick = recipes.selectAlternative(INFO, settings, { rotation: 0 });
      assert.equal(pick.entry, null);
      assert.equal(pick.exhausted, true);
      assert.equal(pick.count, 0);
    }
  });
});

test("alternatives: a null or primitive entry in the custom list is skipped, not a TypeError",
  { todo: "breaker-22: extension/recipes.js:566-567 the eligibility filter reads entry.diet on every element of customAlternatives, so one null in the stored list throws and the block page shows no alternative at all" },
  () => {
    withCatalog({}, () => {
      const pick = recipes.selectAlternative(INFO, { customAlternatives: [null, 5, "s", custom("ok")] }, { rotation: 0 });
      assert.equal(pick.entry && pick.entry.id, "ok");
    });
  });

test("alternatives: custom alternatives are offered when the catalog is empty", () => {
  withCatalog({}, () => {
    const pick = recipes.selectAlternative(INFO, { customAlternatives: [custom("c1")] }, { rotation: 0 });
    assert.equal(pick.entry && pick.entry.id, "c1");
  });
});

test("alternatives: everything filtered by diet or allergen yields entry null, never a forbidden entry", () => {
  withCatalog({ recipes: [custom("m1", { diet: "omnivore", allergens: ["milk"] }), custom("m2", { diet: "omnivore", allergens: ["milk", "egg"] })] }, () => {
    const vegan = recipes.selectAlternative(INFO, { dietPreference: "vegan" }, { rotation: 0 });
    assert.equal(vegan.entry, null);
    const allergic = recipes.selectAlternative(INFO, { avoidAllergens: ["MILK "] }, { rotation: 0 });
    assert.equal(allergic.entry, null);
  });
});

test("alternatives: an entry whose allergen data is malformed (object, number, mixed list) is never offered to an allergen avoider", () => {
  const bad = [{}, 7, ["milk", 3], { 0: "milk" }, true];
  withCatalog({ recipes: bad.map((a, i) => custom("b" + i, { allergens: a })) }, () => {
    assert.equal(recipes.selectAlternative(INFO, { avoidAllergens: ["peanut"] }, { rotation: 0 }).entry, null);
  });
});

// Missing allergen data is a different question for the two sources. A CATALOG
// entry is ours: with no allergen data it is unknown, and unknown is never offered
// to an allergen avoider. A CUSTOM alternative is the user's own entry and has no
// allergen field to fill in (core sanitizeCustomAlternative carries none), so
// failing it closed would hide every alternative the user wrote the moment they
// set any allergen filter. It stays offered, by an explicit rule keyed on the
// entry being custom; malformed allergen data still fails closed for both.
test("alternatives: a catalog entry with NO allergen data is unknown, and unknown is not offered to an allergen avoider", () => {
  withCatalog({ recipes: [custom("nodata")] }, () => {
    const pick = recipes.selectAlternative(INFO, { avoidAllergens: ["peanut"] }, { rotation: 0 });
    assert.equal(pick.entry, null);
  });
});

test("alternatives: the user's own custom alternative (which carries no allergen field) stays offered to an allergen avoider", () => {
  withCatalog({}, () => {
    const pick = recipes.selectAlternative(INFO, { avoidAllergens: ["peanut"], customAlternatives: [custom("mine")] }, { rotation: 0 });
    assert.ok(pick.entry, "a user-authored alternative was hidden by a missing allergen field");
  });
});

test("alternatives: rotation 0..n-1 visits every eligible entry exactly once; hostile rotations never throw (seeded)", () => {
  const list = Array.from({ length: 40 }, (_, i) => custom("c" + i, { totalMinutes: 1 + (i % 7) }));
  withCatalog({}, () => {
    const seen = walkAll({ customAlternatives: list });
    assert.equal(new Set(seen).size, 40);
    for (let i = 0; i < 200; i++) {
      const rotation = [rnd() * 1e6, -rnd() * 100, NaN, Infinity, "7", null, undefined, {}, 1e308][Math.floor(rnd() * 9)];
      const pick = recipes.selectAlternative(INFO, { customAlternatives: list }, { rotation });
      assert.ok(pick.entry && list.some((e) => e.id === pick.entry.id), `seed ${SEED.toString(16)} rotation ${rotation}`);
    }
  });
});

test("alternatives: a huge custom list (5000) ranks quickly and every entry is reachable", () => {
  const list = Array.from({ length: 5000 }, (_, i) => custom("h" + i));
  withCatalog({}, () => {
    const t0 = Date.now();
    const r = recipes.rankAlternatives(INFO, { customAlternatives: list }, {});
    assert.equal(r.matches.length, 5000);
    assert.ok(Date.now() - t0 < 3000, "ranking 5000 took " + (Date.now() - t0) + "ms");
  });
});

test("alternatives: duplicate ids never put the same id on the walk twice",
  { todo: "breaker-22: extension/recipes.js:562 pool = [...catalog.entries, ...custom] is not de-duplicated by id; two customs (or a custom and a catalog entry) with one id appear twice, so 'show another' repeats a dish and favourites/recents keyed by id act on both" },
  () => {
    const settings = { customAlternatives: [custom("dup"), custom("dup"), custom("other")] };
    withCatalog({}, () => {
      const seen = walkAll(settings);
      assert.equal(new Set(seen).size, seen.length, "walk: " + seen.join(","));
    });
    withCatalog({ recipes: [custom("dup")] }, () => {
      const seen = walkAll({ customAlternatives: [custom("dup")] });
      assert.equal(new Set(seen).size, seen.length, "catalog id collided with a custom id: " + seen.join(","));
    });
  });

test("alternatives: sanitizeCustomAlternative carries no link field, so no javascript:/data: URL can become clickable", () => {
  const r = core.sanitizeCustomAlternative({
    name: "x", steps: ["s"], url: "javascript:alert(1)", link: "data:text/html,<script>1</script>", href: "javascript:1",
    source: "javascript:1", ingredients: [{ text: "i", url: "javascript:1" }]
  });
  assert.ok(r.ok);
  const json = JSON.stringify(r.value);
  assert.ok(!/javascript:|data:text/i.test(json), json);
  for (const k of ["url", "link", "href", "source"]) { assert.equal(k in r.value, false, k); }
});

test("block page: warning.js assigns no HTML from data and creates no anchors", () => {
  const src = fs.readFileSync(path.join(EXT, "warning.js"), "utf8").replace(/\/\*[\s\S]*?\*\//g, "").replace(/\/\/.*$/gm, "");
  assert.ok(!/\.(innerHTML|outerHTML)\s*=|insertAdjacentHTML|document\.write/.test(src));
  assert.ok(!/createElement\(\s*["']a["']\s*\)/.test(src), "an anchor is created");
  const hrefs = src.split("\n").filter((l) => /\.href\s*=[^=]/.test(l) && !/window\.location\.href\s*=/.test(l));
  assert.deepEqual(hrefs, [], "href assigned on something other than window.location");
});

test("custom alternatives: HTML in a name/ingredient/step is stored as text only and bounded", () => {
  const out = core.normalizeCustomAlternatives([
    { name: "<img src=x onerror=alert(1)>" + "A".repeat(10000), steps: ["<b>1</b>"], ingredients: ["<script>x</script>"], description: "<a href='javascript:1'>d</a>".repeat(500) }
  ]);
  assert.equal(out.length, 1);
  assert.ok(out[0].title.length <= 200, "title length " + out[0].title.length);
  assert.ok(out[0].description.length <= 2000, "description length " + out[0].description.length);
});

test("custom alternatives: a huge list is truncated, prototype keys and bogus entries are dropped", () => {
  const big = Array.from({ length: 5000 }, (_, i) => ({ name: "n" + i, steps: ["s"], id: "id" + (i % 3) }));
  big.push(JSON.parse('{"name":"p","steps":["s"],"__proto__":{"id":"x","kind":"hacked"}}'), null, 5, "s", []);
  const out = core.normalizeCustomAlternatives(big);
  assert.ok(out.length <= core.CUSTOM_LIMITS?.total || out.length <= 500, "length " + out.length);
  assert.ok(out.every((e) => e.kind === "custom"));
  assert.equal(({}).kind, undefined);
});

// ===========================================================================
// 3. Versions and what's-new
// ===========================================================================

const MANIFEST_VERSION = "0.55"; // the background harness manifest
const opened = (bg) => bg.createdTabs().map((t) => t.url.replace("chrome-extension://test/", ""));
async function update(store, options) {
  const bg = loadBackground(store, options);
  await bg.listeners.installed({ reason: "update" });
  await settle(5);
  return bg;
}

test("onInstalled update: a numerically older stamp shows what's-new and stamps the current version", async () => {
  for (const seen of ["0.9", "0.5", "0.54", "0.9.9"]) {
    const bg = await update({ lastSeenVersion: seen });
    assert.deepEqual(opened(bg), ["whats-new.html"], seen);
    assert.equal(bg.store.lastSeenVersion, MANIFEST_VERSION, seen);
  }
});

test("onInstalled update: a downgrade (stamp newer than the manifest) does not show what's-new",
  { todo: "breaker-22: extension/background.js:2063 `lastSeenVersion !== currentVersion` is an inequality, not an ordering: installing 0.55 over a stamped 0.56/1.0/0.100 opens what's-new for the LOWER version and re-stamps it, so the next real upgrade is judged against the downgrade" },
  async () => {
    for (const seen of ["0.56", "1.0", "0.100", "1.0.0"]) {
      const bg = await update({ lastSeenVersion: seen });
      assert.deepEqual(opened(bg), [], `stamp ${seen}`);
    }
  });

test("onInstalled update: '0.55.0' is the same version as '0.55' and shows nothing",
  { todo: "breaker-22: extension/background.js:2063 string inequality treats '0.55.0' and '0.55' (and '00.55') as different releases, so what's-new re-opens for an identical version" },
  async () => {
    for (const seen of ["0.55.0", "0.55.0.0", "00.55"]) {
      const bg = await update({ lastSeenVersion: seen });
      assert.deepEqual(opened(bg), [], `stamp ${seen}`);
    }
  });

test("onInstalled update: a garbage stamp shows what's-new once and is replaced by the manifest string", async () => {
  for (const seen of [42, null, "", "abc", {}, ["0.55"], "__proto__", "9".repeat(10000), true]) {
    const bg = await update({ lastSeenVersion: seen });
    assert.deepEqual(opened(bg), ["whats-new.html"], JSON.stringify(seen) && String(seen).slice(0, 20));
    assert.equal(bg.store.lastSeenVersion, MANIFEST_VERSION);
    await bg.listeners.installed({ reason: "update" });
    await settle(5);
    assert.equal(opened(bg).length, 1, "second update event stays silent");
  }
});

test("onInstalled update: an unreadable store never makes the listener reject or open a page", async () => {
  const bg = loadBackground({ lastSeenVersion: "0.1" }, { onStorageGet: () => { throw new Error("storage unavailable"); } });
  await assert.doesNotReject(async () => { await bg.listeners.installed({ reason: "update" }); await settle(5); });
  assert.deepEqual(opened(bg), []);
});

test("onInstalled: install never opens what's-new, and stamps a string", async () => {
  const bg = loadBackground({ lastSeenVersion: "0.1" });
  await bg.listeners.installed({ reason: "install" });
  await settle(5);
  assert.deepEqual(opened(bg), ["welcome.html"]);
  assert.equal(typeof bg.store.lastSeenVersion, "string");
});

// ---------------------------------------------------------------------------
// changelog.json
// ---------------------------------------------------------------------------

const cmp = (a, b) => {
  const pa = String(a).split(".").map(Number), pb = String(b).split(".").map(Number);
  for (let i = 0; i < Math.max(pa.length, pb.length); i++) {
    const d = (pa[i] || 0) - (pb[i] || 0);
    if (d) return d;
  }
  return 0;
};
const changelog = JSON.parse(fs.readFileSync(path.join(EXT, "changelog.json"), "utf8"));
const manifest = JSON.parse(fs.readFileSync(path.join(EXT, "manifest.json"), "utf8"));

test("changelog.json: entries are strictly newest-first by NUMERIC version (1.0 > 0.57 > 0.9 style)", () => {
  const v = changelog.entries.map((e) => e.version);
  for (let i = 1; i < v.length; i++) {
    assert.ok(cmp(v[i - 1], v[i]) > 0, `${v[i - 1]} must be newer than ${v[i]} (index ${i})`);
  }
  assert.equal(new Set(v).size, v.length, "duplicate version");
});

test("changelog.json: the manifest version has an entry and it is the newest, spelled exactly as the manifest spells it", () => {
  assert.equal(changelog.entries[0].version, manifest.version);
  assert.equal(changelog.entries.filter((e) => e.version === manifest.version).length, 1);
});

test("changelog.json: every entry has a version string, an ISO date, a title and a non-empty list of text changes; dates never increase down the list", () => {
  let previous = "9999-99-99";
  for (const e of changelog.entries) {
    assert.match(String(e.version), /^\d+(\.\d+)*$/, "version " + e.version);
    assert.match(String(e.date), /^\d{4}-\d{2}-\d{2}$/, "date of " + e.version);
    assert.ok(!Number.isNaN(Date.parse(e.date)), "date parses " + e.version);
    assert.ok(e.date <= previous, `${e.version} dated ${e.date} after ${previous}`);
    previous = e.date;
    assert.equal(typeof e.title, "string", "title of " + e.version);
    assert.ok(Array.isArray(e.changes) && e.changes.length > 0, "changes of " + e.version);
    assert.ok(e.changes.every((c) => typeof c === "string" && c.trim() && !/<[a-z][^>]*>/i.test(c)), "change text of " + e.version);
  }
});

test("changelog.json: the manifest version is a plain dotted-number string the stamp comparison can rely on", () => {
  assert.match(manifest.version, /^\d+(\.\d+){0,3}$/);
});
