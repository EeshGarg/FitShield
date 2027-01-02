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
const { loadApp, loadBlock, Element, TextNode, MESSAGES, RES, ROOT, VOID, WEB, kebab, read, settle, boolOf, appBridge, loadPage, makeStorage, matchChain, matchCompound, parseCompound, parseHtml, realT } = require("./helpers/android-ui-harness");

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
  p.$("resetStats").click(); await p.advance(500);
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
  // Each mode has its own accent: mint on dark, the website green on light.
  assert.equal(T.presetFor("dark").accent, "#7ef0a8");
  assert.equal(T.presetFor("light").accent, "#22b14c");
});

// ---------------------------------------------------------------------------
// The per-app list agrees with the category switches
//
// AppBlockPolicy checks an app's category before its own row, so with Coffee
// switched off Starbucks opens with no pause. The list still said "Blocked".
// ---------------------------------------------------------------------------

const COFFEE_APPS = [
  { brandId: "starbucks", displayName: "Starbucks", category: "coffee" },
  { brandId: "doordash", displayName: "DoorDash", category: "delivery" }
];

function appRow(page, brand) {
  return Array.from(page.$("appList").querySelectorAll("button[data-brand]")).find((b) => b.dataset.brand === brand);
}

test("app list: an app whose category is off does not claim to be blocked", async () => {
  const page = await loadApp({ stored: { appBlockCoffee: false }, list: async () => COFFEE_APPS });
  await page.settle();

  const starbucks = appRow(page, "starbucks");
  assert.ok(starbucks, "the row is drawn");
  assert.doesNotMatch(starbucks.textContent, /^Blocked$/, "Coffee is off, so Starbucks is not blocked");
  assert.equal(starbucks.getAttribute("aria-pressed"), "false");
  assert.equal(appRow(page, "doordash").textContent, "Blocked", "an app in a category that is on still is");
});

test("app list: turning the category back on redraws its apps as blocked", async () => {
  const page = await loadApp({ stored: { appBlockCoffee: false }, list: async () => COFFEE_APPS });
  await page.settle();
  assert.notEqual(appRow(page, "starbucks").textContent, "Blocked", "precondition: Coffee is off");

  const coffee = Array.from(page.doc.querySelectorAll("#appBlockPanel .pill[data-cat]")).find((p) => p.dataset.cat === "coffee");
  coffee.click();
  await page.settle();

  assert.equal(page.storage.data.appBlockCoffee, true, "precondition: the switch was saved");
  assert.equal(appRow(page, "starbucks").textContent, "Blocked", "and the list follows without a reload");
});
