"use strict";
/**
 * Breaker round 23: accessibility and keyboard use on every extension page
 * (popup, settings, warning, welcome, whats-new, diagnostics) and the Android
 * WebView pages (index.html, block.html).
 *
 * Method per check is stated beside it:
 *   STATIC    - the shipped HTML is parsed by the small tokenizer below and the
 *               result is asserted (no behavioural route exists for markup).
 *   BEHAVIOUR - the REAL page script runs on the repo's fake-DOM harness
 *               (test/helpers/settings-dom.js, android-page.js, i18n.js in a vm).
 *
 * Every test asserts the CORRECT behaviour. A confirmed defect is a `todo` test
 * whose label starts "breaker-23:" and names file:line; a held invariant is a
 * plain passing test. Nothing here launches a browser: what only a real browser
 * or a person can confirm is listed in the round report, not asserted here.
 *
 * Deterministic: no clock, no randomness; timers are the harness's captured ones.
 */

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");

const ROOT = path.join(__dirname, "..");
const EXT = path.join(ROOT, "extension");
const WEB = path.join(ROOT, "android", "app", "src", "main", "assets", "web");

const { renderSettings } = require("./helpers/settings-dom.js");
const { loadPage } = require("./helpers/android-page.js");

process.on("unhandledRejection", () => {});
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const read = (p) => fs.readFileSync(p, "utf8");
const EN = JSON.parse(read(path.join(EXT, "_locales", "en", "messages.json")));
const hasMsg = (k) => !!(EN[k] && typeof EN[k].message === "string" && EN[k].message.trim());

// ---------------------------------------------------------------------------
// STATIC: a small HTML tokenizer. Tracks line numbers, skips comments, treats
// <script>/<style> bodies as opaque, accumulates descendant text on ancestors.
// ---------------------------------------------------------------------------
const VOID = new Set("area base br col embed hr img input link meta param source track wbr".split(" "));

function parseHtml(src) {
  const els = [];
  const root = { tag: "#root", attrs: {}, children: [], text: "", line: 1, parent: null };
  const stack = [root];
  const re = /<!--[\s\S]*?-->|<(\/?)([a-zA-Z][a-zA-Z0-9-]*)((?:"[^"]*"|'[^']*'|[^>"'])*)>|([^<]+)/g;
  let m;
  let raw = null;
  let line = 1;
  while ((m = re.exec(src))) {
    const startLine = line;
    line += (m[0].match(/\n/g) || []).length;
    if (raw) { if (m[1] && m[2].toLowerCase() === raw) { raw = null; stack.pop(); } continue; }
    if (m[0].startsWith("<!--")) continue;
    if (m[4] !== undefined) { for (const s of stack) s.text += m[4]; continue; }
    const tag = m[2].toLowerCase();
    if (m[1]) {
      for (let i = stack.length - 1; i > 0; i--) { if (stack[i].tag === tag) { stack.length = i; break; } }
      continue;
    }
    const attrs = {};
    const ar = /([^\s=\/>]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+)))?/g;
    let a;
    while ((a = ar.exec(m[3]))) {
      attrs[a[1].toLowerCase()] = a[2] !== undefined ? a[2] : a[3] !== undefined ? a[3] : a[4] !== undefined ? a[4] : "";
    }
    const el = { tag, attrs, children: [], text: "", line: startLine, parent: stack[stack.length - 1] };
    el.parent.children.push(el);
    els.push(el);
    if (!VOID.has(tag) && !/\/\s*$/.test(m[3])) {
      stack.push(el);
      if (tag === "script" || tag === "style") raw = tag;
    }
  }
  return { els, root };
}

const PAGES = [
  { name: "popup.html", file: path.join(EXT, "popup.html"), scripts: ["popup.js"], dir: EXT },
  { name: "settings.html", file: path.join(EXT, "settings.html"), scripts: ["settings.js", "preferences.js"], dir: EXT },
  { name: "warning.html", file: path.join(EXT, "warning.html"), scripts: ["warning.js"], dir: EXT },
  { name: "welcome.html", file: path.join(EXT, "welcome.html"), scripts: ["welcome.js"], dir: EXT },
  { name: "whats-new.html", file: path.join(EXT, "whats-new.html"), scripts: ["whats-new.js"], dir: EXT },
  { name: "diagnostics.html", file: path.join(EXT, "diagnostics.html"), scripts: ["diagnostics.js"], dir: EXT },
  { name: "android index.html", file: path.join(WEB, "index.html"), scripts: ["app.js"], dir: WEB },
  { name: "android block.html", file: path.join(WEB, "block.html"), scripts: ["block.js"], dir: WEB }
];
const EXT_PAGES = PAGES.filter((p) => p.dir === EXT);
const ANDROID_PAGES = PAGES.filter((p) => p.dir === WEB);
for (const p of PAGES) { p.doc = parseHtml(read(p.file)); p.rel = path.relative(ROOT, p.file).replace(/\\/g, "/"); }

const byId = (doc) => {
  const m = new Map();
  for (const e of doc.els) if (e.attrs.id !== undefined) { if (!m.has(e.attrs.id)) m.set(e.attrs.id, []); m.get(e.attrs.id).push(e); }
  return m;
};
const subtree = (e, fn) => { fn(e); e.children.forEach((c) => subtree(c, fn)); };
// Text a name can come from: literal text, a resolvable data-i18n key, an
// aria-label, or an img alt, anywhere in the subtree. Placeholder is NOT a source.
function textOf(e) {
  let out = "";
  subtree(e, (n) => {
    if (n.attrs["aria-hidden"] === "true" && n !== e) return;
    if (n.attrs["data-i18n"] && hasMsg(n.attrs["data-i18n"])) out += "x";
    if (n.attrs["aria-label"] || (n.attrs["data-i18n-aria-label"] && hasMsg(n.attrs["data-i18n-aria-label"]))) out += "x";
    if (n.tag === "img" && (n.attrs.alt || n.attrs["data-i18n-alt"])) out += "x";
  });
  return (out + e.text.replace(/\s+/g, "")).length > 0;
}

function isInteractive(e) {
  const a = e.attrs;
  if (["button", "select", "textarea", "summary"].includes(e.tag)) return true;
  if (e.tag === "input") return a.type !== "hidden";
  if (e.tag === "a") return a.href !== undefined;
  if (["button", "switch", "checkbox", "tab", "link", "menuitem", "radio"].includes(a.role)) return true;
  return a.tabindex !== undefined && a.tabindex !== "-1" || a.onclick !== undefined;
}

function accessibleNameProblems(page) {
  const { els } = page.doc;
  const ids = byId(page.doc);
  const labelFor = new Set(els.filter((e) => e.tag === "label" && e.attrs.for).map((e) => e.attrs.for));
  const problems = [];
  for (const e of els) {
    if (!isInteractive(e)) continue;
    const a = e.attrs;
    let wrapped = false;
    for (let p = e.parent; p; p = p.parent) if (p.tag === "label") wrapped = true;
    let named = false;
    if (a["aria-label"] && a["aria-label"].trim()) named = true;
    if (a["data-i18n-aria-label"] && hasMsg(a["data-i18n-aria-label"])) named = true;
    if (a["aria-labelledby"]) {
      named = a["aria-labelledby"].split(/\s+/).some((id) => (ids.get(id) || []).some(textOf));
    }
    if (!named && e.tag !== "input" && e.tag !== "select" && e.tag !== "textarea") {
      named = textOf(e) || !!(a.title && a.title.trim()) || !!(a["data-i18n-title"] && hasMsg(a["data-i18n-title"]));
    }
    if (!named && (e.tag === "input" || e.tag === "select" || e.tag === "textarea")) {
      if (["submit", "button", "reset"].includes(a.type) && (a.value || a["data-i18n-value"])) named = true;
      if (a.id && labelFor.has(a.id) && els.some((l) => l.tag === "label" && l.attrs.for === a.id && textOf(l))) named = true;
      if (wrapped && (() => { let p = e.parent; while (p && p.tag !== "label") p = p.parent; return p && textOf(p); })()) named = true;
    }
    if (!named) problems.push(`${page.rel}:${e.line} <${e.tag}${a.type ? " type=" + a.type : ""}${a.id ? " #" + a.id : ""}> has no accessible name` + (a.placeholder || a["data-i18n-placeholder"] ? " (placeholder only)" : ""));
  }
  return problems;
}

// ===========================================================================
// 1. NAMES AND LABELS
// ===========================================================================

test("names (STATIC): every interactive control on the six extension pages and block.html has an accessible name", () => {
  const problems = [...EXT_PAGES, ...ANDROID_PAGES.filter((p) => p.name === "android block.html")].flatMap(accessibleNameProblems);
  assert.deepEqual(problems, []);
});

test("names (STATIC): breaker-23: android index.html search inputs are named by a placeholder alone", { todo: "breaker-23: android/app/src/main/assets/web/index.html:252,294,302 #appSearch, #recipeSearch and #langSearch have only a placeholder, no label or aria-label; the placeholder disappears once text is typed and is not a name, so a screen-reader user hears an unnamed edit field" }, () => {
  const page = ANDROID_PAGES.find((p) => p.name === "android index.html");
  assert.deepEqual(accessibleNameProblems(page), []);
});

test("names (STATIC): no duplicate ids and no aria-labelledby/describedby/controls or label-for pointing at a missing id, on any page", () => {
  const problems = [];
  for (const page of PAGES) {
    const ids = byId(page.doc);
    for (const [id, list] of ids) if (list.length > 1) problems.push(`${page.rel}: duplicate id "${id}" at lines ${list.map((e) => e.line).join(",")}`);
    for (const e of page.doc.els) {
      for (const k of ["aria-labelledby", "aria-describedby", "aria-controls", "aria-owns"]) {
        if (!e.attrs[k]) continue;
        for (const ref of e.attrs[k].split(/\s+/)) if (!ids.has(ref)) problems.push(`${page.rel}:${e.line} ${k} -> missing #${ref}`);
      }
      if (e.tag === "label" && e.attrs.for && !ids.has(e.attrs.for)) problems.push(`${page.rel}:${e.line} label for -> missing #${e.attrs.for}`);
    }
  }
  assert.deepEqual(problems, []);
});

test("names (STATIC): every data-i18n / -aria-label / -title / -alt / -placeholder key in the HTML exists in en (no raw key can be spoken)", () => {
  const problems = [];
  for (const page of PAGES) {
    for (const e of page.doc.els) {
      for (const k of ["data-i18n", "data-i18n-aria-label", "data-i18n-title", "data-i18n-alt", "data-i18n-placeholder"]) {
        if (e.attrs[k] !== undefined && !hasMsg(e.attrs[k])) problems.push(`${page.rel}:${e.line} ${k}="${e.attrs[k]}" is not a key in en/messages.json`);
      }
    }
  }
  assert.deepEqual(problems, []);
});

test("names (STATIC): every message key a page script passes to t()/tr() exists in en, so a dynamic aria-label can never fall back to the raw key", () => {
  const problems = [];
  for (const page of PAGES) {
    for (const s of page.scripts) {
      const file = path.join(page.dir, s);
      if (!fs.existsSync(file)) continue;
      // Comments are not code: strip them so a key mentioned in prose is not read as a call.
      const code = read(file).replace(/\/\*[\s\S]*?\*\//g, "").replace(/(^|[^:])\/\/.*$/gm, "$1");
      const re = /\b(?:t|tr|tOr)\(\s*["']([A-Za-z0-9_]+)["']/g;
      let m;
      while ((m = re.exec(code))) if (!hasMsg(m[1])) problems.push(`${path.relative(ROOT, file)}: t("${m[1]}") is not a key in en`);
    }
  }
  assert.deepEqual([...new Set(problems)], []);
});

test("names (STATIC): no locale defines an empty message or a message equal to its own key for a key the pages use as a label", () => {
  const used = new Set();
  for (const page of PAGES) for (const e of page.doc.els) for (const k of ["data-i18n", "data-i18n-aria-label", "data-i18n-title", "data-i18n-alt"]) if (e.attrs[k]) used.add(e.attrs[k]);
  const problems = [];
  for (const loc of fs.readdirSync(path.join(EXT, "_locales"))) {
    const cat = JSON.parse(read(path.join(EXT, "_locales", loc, "messages.json")));
    for (const k of used) {
      if (!(k in cat)) continue;
      const msg = cat[k] && cat[k].message;
      if (typeof msg !== "string" || !msg.trim()) problems.push(`${loc}/${k}: empty`);
      else if (msg.trim() === k) problems.push(`${loc}/${k}: message is the raw key`);
    }
  }
  assert.deepEqual(problems, []);
});

test("names (STATIC): images carry an alt attribute (decorative ones alt=\"\"), so none is announced by file name", () => {
  const problems = [];
  for (const page of PAGES) for (const e of page.doc.els) {
    if (e.tag === "img" && e.attrs.alt === undefined && e.attrs["data-i18n-alt"] === undefined && e.attrs["aria-hidden"] !== "true" && e.attrs.role !== "presentation") problems.push(`${page.rel}:${e.line} <img> has no alt`);
  }
  assert.deepEqual(problems, []);
});

test("names (BEHAVIOUR): settings rows built by the page are named per site (the checkbox is)", async () => {
  const d = renderSettings({ uiLanguage: "en" }, undefined);
  await sleep(30);
  const row = d.globals.createSiteRow({ domain: "pizza.example", label: "Pizza Place", key: "pizza.example", enabled: true }, "custom");
  const all = [];
  const walk = (n) => { all.push(n); (n.children || []).forEach(walk); };
  walk(row);
  const box = all.find((n) => n.tagName === "INPUT");
  assert.match(box.getAttribute("aria-label") || "", /Pizza Place/);
});

test("names (BEHAVIOUR): breaker-23: the Remove button on each custom-site row has the same name for every site", { todo: "breaker-23: extension/settings.js:468-472 removeButton gets textContent 'Remove' and no aria-label (compare preferences.js:376 and :610, which name the item); with several custom sites a screen-reader user hears 'Remove, button' N times and cannot tell which site it deletes" }, async () => {
  const d = renderSettings({ uiLanguage: "en" }, undefined);
  await sleep(30);
  const nameOf = (site) => {
    const row = d.globals.createSiteRow(site, "custom");
    const all = [];
    const walk = (n) => { all.push(n); (n.children || []).forEach(walk); };
    walk(row);
    const btn = all.find((n) => n.tagName === "BUTTON");
    assert.ok(btn, "custom row has a remove button");
    return String(btn.getAttribute("aria-label") || btn.textContent);
  };
  const a = nameOf({ domain: "pizza.example", label: "pizza.example", key: "pizza.example", enabled: true });
  const b = nameOf({ domain: "burger.example", label: "burger.example", key: "burger.example", enabled: true });
  assert.notEqual(a, b, `both rows are named ${JSON.stringify(a)}`);
  assert.match(a, /pizza\.example/);
});

test("names (STATIC): breaker-23: popup 'View blocklist' buttons for the three categories are indistinguishable", { todo: "breaker-23: extension/popup.html:529,545,561 #toggleDeliveryList, #toggleFastFoodList and #toggleCustomList all read 'View blocklist' with no aria-describedby/labelledby tying each to its category title (#deliveryTitle, #fastFoodTitle, #customTitle); the title is in a sibling div, so the three buttons announce identically" }, () => {
  const page = PAGES.find((p) => p.name === "popup.html");
  const names = ["toggleDeliveryList", "toggleFastFoodList", "toggleCustomList"].map((id) => {
    const e = page.doc.els.find((x) => x.attrs.id === id);
    const ref = e.attrs["aria-describedby"] || e.attrs["aria-labelledby"] || "";
    const label = e.attrs["aria-label"] || "";
    return ref || label;
  });
  assert.ok(names.every(Boolean), "each category button is tied to its category: " + JSON.stringify(names));
  assert.equal(new Set(names).size, 3);
});

// ===========================================================================
// 2. STATE
// ===========================================================================

test("state (STATIC): every aria-pressed/aria-expanded/aria-checked in the HTML starts as a literal true/false and sits on a native button/input/summary", () => {
  const problems = [];
  for (const page of PAGES) for (const e of page.doc.els) {
    for (const k of ["aria-pressed", "aria-expanded", "aria-checked"]) {
      if (e.attrs[k] === undefined) continue;
      if (!["true", "false", "mixed"].includes(e.attrs[k])) problems.push(`${page.rel}:${e.line} ${k}="${e.attrs[k]}"`);
      if (!["button", "input", "summary", "details"].includes(e.tag) && !e.attrs.role) problems.push(`${page.rel}:${e.line} ${k} on <${e.tag}> with no role`);
    }
  }
  assert.deepEqual(problems, []);
});

test("state (STATIC): disclosure buttons in settings.html start aria-expanded=false and the page script rewrites it from state", () => {
  const page = PAGES.find((p) => p.name === "settings.html");
  const toggles = ["toggleDeliveryList", "toggleFastFoodList", "toggleCustomList"].map((id) => page.doc.els.find((e) => e.attrs.id === id));
  for (const t of toggles) assert.equal(t.attrs["aria-expanded"], "false", t.attrs.id);
  assert.match(read(path.join(EXT, "settings.js")), /setAttribute\("aria-expanded", String\(expanded\)\)/);
});

test("state (STATIC): aria-disabled is only ever set together with the native disabled attribute (never a lone, inert-looking control)", () => {
  const problems = [];
  for (const page of PAGES) for (const e of page.doc.els) {
    if (e.attrs["aria-disabled"] !== undefined && ["button", "input", "select", "textarea"].includes(e.tag) && e.attrs["aria-disabled"] === "true" && e.attrs.disabled === undefined) problems.push(`${page.rel}:${e.line}`);
  }
  for (const f of ["preferences.js", "settings.js", "popup.js", "warning.js", "welcome.js"]) {
    const src = read(path.join(EXT, f));
    const re = /(\w+)\.setAttribute\("aria-disabled"[^;]*;/g;
    let m;
    while ((m = re.exec(src))) {
      const ctx = src.slice(Math.max(0, m.index - 200), m.index);
      if (!new RegExp(`${m[1]}\\.disabled\\s*=`).test(ctx)) problems.push(`${f}: ${m[0].slice(0, 60)} without ${m[1]}.disabled beside it`);
    }
  }
  assert.deepEqual(problems, []);
});

// BEHAVIOUR: the real app.js, a bridge whose write is rejected.
function makeBridge(over = {}) {
  const kv = { ...(over.kv || {}) };
  const bridge = {
    storageGet: (k) => (k in kv ? kv[k] : null),
    storageSet: (k, v) => { kv[k] = v; return JSON.stringify({ ok: true }); },
    storageRemove: (k) => { delete kv[k]; },
    storageKeys: () => JSON.stringify(Object.keys(kv)),
    storageClear: () => { Object.keys(kv).forEach((k) => delete kv[k]); },
    getVersion: () => "1.0",
    getUiLanguage: () => "en",
    accessibilityEnabled: () => true,
    appPackageCount: () => 10,
    blockableApps: () => "[]",
    overlayEnabled: () => true,
    ...over.methods
  };
  Object.keys(over.methods || {}).forEach((k) => { if (over.methods[k] === undefined) delete bridge[k]; });
  return { bridge, kv };
}

async function bootApp(methods = {}, kv = {}) {
  const { bridge } = makeBridge({ kv: Object.fromEntries(Object.entries({ androidWelcomed: true, ...kv }).map(([k, v]) => [k, JSON.stringify(v)])), methods });
  const page = loadPage({ html: "index.html", scripts: [], android: bridge, fitshield: undefined });
  vm.runInContext(read(path.join(WEB, "android-shim.js")), page.sb, { filename: "android-shim.js" });
  for (const f of ["languages.js", "theme.js", "app.js"]) vm.runInContext(read(path.join(WEB, f)), page.sb, { filename: f });
  await page.settle();
  return { page, bridge };
}

test("state (BEHAVIOUR): android category pill keeps aria-pressed in step with a click, and a rejected save reverts it AND announces the failure", async () => {
  let failing = false;
  const { page } = await bootApp({
    storageSet: (k, v) => (failing ? JSON.stringify({ ok: false, reason: "save_failed" }) : JSON.stringify({ ok: true }))
  });
  const pills = page.doc.querySelectorAll("#appBlockPanel .pill[data-cat]");
  assert.ok(pills.length >= 2, "category pills present");
  const pill = pills[0];
  assert.equal(pill.getAttribute("aria-pressed"), "true", "categories default ON");
  assert.ok(pill.classList.contains("on"));

  pill.dispatch("click");
  await page.settle(6);
  assert.equal(pill.getAttribute("aria-pressed"), "false", "a successful tap flips the exposed state");
  assert.equal(pill.classList.contains("on"), false);

  failing = true;
  pill.dispatch("click");
  await page.settle(6);
  assert.equal(pill.getAttribute("aria-pressed"), "false", "a rejected save restores the exposed state");
  assert.equal(pill.classList.contains("on"), false, "and the visible one");
  const toast = page.$("nativeToast");
  assert.ok(toast.textContent.trim().length > 0, "the failed save is written to the role=status toast");
  assert.equal(toast.getAttribute("role"), "status");
});

test("state (BEHAVIOUR): android app-row pill reverts aria-pressed after a rejected save", async () => {
  let failing = false;
  const apps = [{ brandId: "alpha", displayName: "Alpha", packageName: "p.a" }];
  const { page } = await bootApp({
    blockableApps: () => JSON.stringify(apps),
    storageSet: () => (failing ? JSON.stringify({ ok: false, reason: "save_failed" }) : JSON.stringify({ ok: true }))
  });
  const pill = () => page.$("appList").querySelectorAll("button[data-brand]")[0];
  assert.equal(pill().getAttribute("aria-pressed"), "true");
  failing = true;
  pill().dispatch("click");
  await page.settle(6);
  assert.equal(pill().getAttribute("aria-pressed"), "true", "state after a failed save is the stored one");
  assert.match(pill().getAttribute("aria-label"), /Alpha/);
});

// ===========================================================================
// 3. LIVE REGIONS
// ===========================================================================

const isLive = (e) => {
  for (let p = e; p; p = p.parent) {
    if (p.attrs && (p.attrs.role === "status" || p.attrs.role === "alert" || (p.attrs["aria-live"] && p.attrs["aria-live"] !== "off"))) return true;
  }
  return false;
};

test("live (STATIC): the result areas the pages write save/failed-save/import/reset/backup messages into are live regions", () => {
  const want = {
    "settings.html": ["backupNotice", "resetNotice", "blocklistNotice", "scheduleStatus", "customAltNotice", "reportNotice"],
    "popup.html": ["quickAddResult"],
    "diagnostics.html": ["banner", "test-result"],
    "android index.html": ["nativeToast", "resetNote"],
    "welcome.html": ["saveNotice"]
  };
  const problems = [];
  for (const [name, ids] of Object.entries(want)) {
    const page = PAGES.find((p) => p.name === name);
    const map = byId(page.doc);
    for (const id of ids) {
      const e = (map.get(id) || [])[0];
      if (!e) { problems.push(`${name}: #${id} missing`); continue; }
      if (!isLive(e)) problems.push(`${page.rel}:${e.line} #${id} is not a live region`);
    }
  }
  assert.deepEqual(problems, []);
});

test("live (STATIC): breaker-23: welcome.html import result is not a live region", { todo: "breaker-23: extension/welcome.html:262 #importNotice is a bare div; welcome.js:367,382,385 write the import success count and every import error into it, and the file chooser has just taken focus away, so nothing is announced to a screen-reader user (settings.html's #backupNotice does carry aria-live)" }, () => {
  const page = PAGES.find((p) => p.name === "welcome.html");
  const e = byId(page.doc).get("importNotice")[0];
  assert.ok(isLive(e), "#importNotice must be role=status or aria-live=polite");
});

test("live (STATIC): per-second text is never inside a live region (popup #status, warning #timer, block button label)", () => {
  const checks = [
    ["popup.html", "status"], ["popup.html", "timerDisplay"], ["warning.html", "timer"], ["warning.html", "timerUnit"],
    ["android block.html", "openAnyway"]
  ];
  const problems = [];
  for (const [name, id] of checks) {
    const page = PAGES.find((p) => p.name === name);
    const e = (byId(page.doc).get(id) || [])[0];
    if (!e) { problems.push(`${name}: #${id} missing`); continue; }
    // role=timer is implicitly aria-live=off and is aria-hidden in warning.html
    const live = (() => { for (let p = e; p; p = p.parent) { if (p.attrs && p.attrs.role === "timer") return false; if (p.attrs && (p.attrs.role === "status" || p.attrs.role === "alert" || (p.attrs["aria-live"] && p.attrs["aria-live"] !== "off"))) return true; } return false; })();
    if (live) problems.push(`${page.rel}:${e.line} #${id} is a live region`);
  }
  assert.deepEqual(problems, []);
});

test("live (BEHAVIOUR): the android block-page countdown announces only at the milestones, not every second", async () => {
  const page = loadPage({
    html: "block.html",
    scripts: ["theme.js", "block.js"],
    fitshield: { storage: { get: async () => ({}), set: async () => {} }, stats: { get: async () => ({ blockedVisits: 0 }) }, recipes: { load: async () => null }, tabs: { create() {} } },
    androidBlock: {
      getInfo: () => JSON.stringify({ displayName: "Foodly", category: "delivery", timerSeconds: 65, unlockMinutes: 5 }),
      leave() {}, unlock: () => JSON.stringify({ ok: true }), openFitShield() {}
    }
  });
  await page.settle();
  const seen = [];
  let last = null;
  for (let s = 0; s <= 66; s += 1) {
    const text = page.$("timerAnnounce").textContent;
    if (text !== last) { seen.push({ s, text }); last = text; }
    await page.advance(1000);
  }
  const announced = seen.filter((x) => x.text);
  // 60, 30, 10, 5 and 0 at most (the pause starts at 65 s so 60 is reached).
  assert.ok(announced.length <= 5, `announced ${announced.length} times: ${JSON.stringify(announced)}`);
  assert.ok(announced.length >= 3, "milestones are announced: " + JSON.stringify(announced));
  assert.equal(page.$("openAnyway").disabled, false, "the pause ends");
});

test("live (STATIC): warning.js announces from ANNOUNCE_AT milestones only and never writes the per-second value to a live node", () => {
  const src = read(path.join(EXT, "warning.js"));
  assert.match(src, /ANNOUNCE_AT = new Set\(\[60, 30, 10, 5, 0\]\)/);
  const writes = src.match(/timerAnnounce\.textContent/g) || [];
  assert.equal(writes.length, 1);
  assert.match(src, /if \(ANNOUNCE_AT\.has\(state\.secondsLeft\)\)\s*\{\s*ui\.timerAnnounce\.textContent/);
});

test("live (BEHAVIOUR): breaker-23: settings custom-site error is tied to its input", { todo: "breaker-23: extension/settings.js:1126-1129 an invalid entry only calls setNotice(); #customSiteInput (settings.html:1864) has no aria-describedby to #blocklistNotice, never gets aria-invalid and does not take focus back, unlike the popup's quickAddSite (popup.js:1195-1199); a screen-reader user is told something via the live region but the field itself never reports an error" }, async () => {
  const d = renderSettings({ uiLanguage: "en" }, undefined);
  await sleep(40);
  const input = d.getById("customSiteInput");
  const add = d.getById("addCustomSite");
  let focused = 0;
  input.focus = () => { focused += 1; };
  input.value = "not a domain !!";
  for (const fn of add._listeners.click || []) fn({ target: add, preventDefault() {} });
  await sleep(40);
  assert.ok(d.getById("blocklistNotice").textContent.trim().length > 0, "the invalid entry is reported");
  assert.equal(input.getAttribute("aria-invalid"), "true", "field is marked invalid");
  assert.match(input.getAttribute("aria-describedby") || "", /blocklistNotice/, "field is described by the message");
  assert.ok(focused > 0, "focus is returned to the field");
});

test("live (STATIC): popup quick-add error is tied to its input (aria-describedby + aria-invalid)", () => {
  const page = PAGES.find((p) => p.name === "popup.html");
  const input = byId(page.doc).get("quickAddInput")[0];
  assert.match(input.attrs["aria-describedby"], /quickAddResult/);
  assert.match(read(path.join(EXT, "popup.js")), /quickAddInput\.setAttribute\("aria-invalid", "true"\)/);
});

// ===========================================================================
// 4. KEYBOARD
// ===========================================================================

test("keyboard (STATIC+SOURCE): no positive tabindex in any page HTML or page script", () => {
  const problems = [];
  for (const page of PAGES) {
    for (const e of page.doc.els) if (e.attrs.tabindex !== undefined && Number(e.attrs.tabindex) > 0) problems.push(`${page.rel}:${e.line} tabindex=${e.attrs.tabindex}`);
    for (const s of page.scripts) {
      const file = path.join(page.dir, s);
      if (!fs.existsSync(file)) continue;
      const src = read(file);
      const re = /tabindex["']\s*,\s*["']?([0-9]+)|tabIndex\s*=\s*["']?([0-9]+)/gi;
      let m;
      while ((m = re.exec(src))) if (Number(m[1] || m[2]) > 0) problems.push(`${path.relative(ROOT, file)}: positive tabindex ${m[0]}`);
    }
  }
  assert.deepEqual(problems, []);
});

test("keyboard (STATIC): nothing is mouse-only - no onclick attribute, and no role=button/link element lacking a tab stop", () => {
  const problems = [];
  for (const page of PAGES) for (const e of page.doc.els) {
    if (e.attrs.onclick !== undefined) problems.push(`${page.rel}:${e.line} inline onclick on <${e.tag}>`);
    if ((e.attrs.role === "button" || e.attrs.role === "link" || e.attrs.role === "switch") && !["button", "a", "input"].includes(e.tag) && e.attrs.tabindex === undefined) problems.push(`${page.rel}:${e.line} role=${e.attrs.role} on <${e.tag}> not focusable`);
    if (e.tag === "a" && e.attrs.href === undefined && e.attrs.role !== "button") problems.push(`${page.rel}:${e.line} <a> with no href is not focusable`);
  }
  assert.deepEqual(problems, []);
});

test("keyboard (SOURCE): page scripts never attach a click handler to a non-interactive element they created (div/span/li/label/img/p)", () => {
  const problems = [];
  for (const page of PAGES) for (const s of page.scripts) {
    const file = path.join(page.dir, s);
    if (!fs.existsSync(file)) continue;
    const src = read(file);
    const re = /(?:const|let)\s+(\w+)\s*=\s*(?:document\.createElement\(\s*["'](div|span|li|label|img|p|td|section)["']\s*\)|el\(\s*["'](div|span|li|label|img|p)["'])/g;
    let m;
    while ((m = re.exec(src))) {
      const v = m[1];
      if (new RegExp(`\\b${v}\\.(addEventListener\\(\\s*["']click["']|onclick\\b)`).test(src)) problems.push(`${path.relative(ROOT, file)}: <${m[2] || m[3]}> ${v} gets a click handler`);
    }
  }
  assert.deepEqual(problems, []);
});

// BEHAVIOUR: the settings confirmation dialog, driven by synthetic key events
// on the real settings.js. The harness document ignores addEventListener and
// has a no-op focus(), so the test supplies both, recording focus.
function wireKeyboard(d) {
  const doc = d.document;
  const listeners = {};
  doc.addEventListener = (t, f) => { (listeners[t] = listeners[t] || []).push(f); };
  doc.removeEventListener = (t, f) => { listeners[t] = (listeners[t] || []).filter((x) => x !== f); };
  doc.activeElement = null;
  const focusable = (el) => { el.focus = () => { doc.activeElement = el; (listeners.focusin || []).slice().forEach((f) => f({ target: el })); }; return el; };
  const emit = (type, ev) => (listeners[type] || []).slice().forEach((f) => f(ev));
  const key = (k, extra) => { let prevented = false; emit("keydown", { key: k, shiftKey: false, ...extra, preventDefault() { prevented = true; } }); return prevented; };
  return { listeners, focusable, key, emit, count: (t) => (listeners[t] || []).length };
}

test("keyboard (BEHAVIOUR): settings confirm dialog opens on the safe button, traps Tab both ways, closes on Escape, returns focus to the opener, and leaves no listeners behind", async () => {
  const d = renderSettings({ uiLanguage: "en" }, undefined);
  await sleep(30);
  const kb = wireKeyboard(d);
  const cancel = kb.focusable(d.getById("confirmCancel"));
  const ok = kb.focusable(d.getById("confirmOk"));
  const opener = kb.focusable(d.getById("factoryReset"));
  const overlay = d.getById("confirmOverlay");
  const outside = kb.focusable(d.getById("openSettings") || d.getById("addCustomSite"));
  const dialog = overlay.children[0];
  // The harness DOM has no contains(); the page's focusin guard needs one.
  overlay.contains = (n) => { for (let p = n; p; p = p.parentNode) if (p === overlay) return true; return false; };
  assert.equal(dialog.getAttribute("role"), "alertdialog");
  assert.equal(dialog.getAttribute("aria-modal"), "true");
  assert.equal(dialog.getAttribute("aria-labelledby"), "confirmMessage");

  opener.focus();
  const result = d.globals.confirmAction("Really erase?");
  assert.equal(overlay.hidden, false);
  assert.equal(d.getById("confirmMessage").textContent, "Really erase?");
  assert.equal(d.document.activeElement, cancel, "focus lands on the non-destructive choice");

  assert.equal(kb.key("Tab"), true, "Tab is handled, not left to move into the page");
  assert.equal(d.document.activeElement, ok);
  kb.key("Tab");
  assert.equal(d.document.activeElement, cancel, "Tab wraps from the last control to the first");
  kb.key("Tab", { shiftKey: true });
  assert.equal(d.document.activeElement, ok, "Shift+Tab wraps backwards");

  outside.focus();
  assert.equal(d.document.activeElement, cancel, "focus that escapes (click on the dimmed page) is pulled back in");

  kb.key("Escape");
  assert.equal(await result, false, "Escape cancels");
  assert.equal(overlay.hidden, true);
  assert.equal(d.document.activeElement, opener, "focus returns to the control that opened the dialog");
  assert.equal(kb.count("keydown"), 0, "keydown handler removed");
  assert.equal(kb.count("focusin"), 0, "focusin handler removed");
});

test("keyboard (BEHAVIOUR): a second confirm opened over the first cancels the first (one Enter can only confirm what is on screen)", async () => {
  const d = renderSettings({ uiLanguage: "en" }, undefined);
  await sleep(30);
  const kb = wireKeyboard(d);
  kb.focusable(d.getById("confirmCancel"));
  const ok = kb.focusable(d.getById("confirmOk"));
  const first = d.globals.confirmAction("first");
  const second = d.globals.confirmAction("second");
  assert.equal(await first, false);
  for (const fn of ok._listeners.click || []) fn({ target: ok });
  assert.equal(await second, true);
  assert.equal(d.getById("confirmMessage").textContent, "second");
});

test("keyboard (SOURCE): the android overlays make the page behind them inert and restore focus on close", () => {
  const src = read(path.join(WEB, "app.js"));
  assert.match(src, /setAttribute\("inert", ""\)/);
  assert.match(src, /function openDialog\(dialog, focusTarget\)/);
  assert.match(src, /back\.focus\(\)/);
  const page = ANDROID_PAGES.find((p) => p.name === "android index.html");
  for (const id of ["welcome", "a11yDisclosure"]) {
    const e = byId(page.doc).get(id)[0];
    assert.equal(e.attrs.role, "dialog", id);
    assert.equal(e.attrs["aria-modal"], "true", id);
    assert.ok(byId(page.doc).has(e.attrs["aria-labelledby"]), id + " labelled");
  }
});

test("keyboard (SOURCE): the section reorder handle is a real button that handles the arrow keys and keeps focus", () => {
  const src = read(path.join(EXT, "settings.js"));
  const i = src.indexOf('const handle = document.createElement("button")');
  assert.ok(i > 0);
  const block = src.slice(i, i + 2200);
  assert.match(block, /handle\.type = "button"/);
  assert.match(block, /ArrowUp[\s\S]*moveSection\(section, -1\)[\s\S]*handle\.focus\(\)/);
  assert.match(block, /aria-label/);
});

// ===========================================================================
// 5. HEADINGS AND LANDMARKS
// ===========================================================================

test("headings (STATIC): exactly one h1 per page, and no heading level is skipped going down the page", () => {
  const problems = [];
  for (const page of PAGES) {
    const hs = page.doc.els.filter((e) => /^h[1-6]$/.test(e.tag));
    const h1 = hs.filter((e) => e.tag === "h1");
    if (h1.length !== 1) problems.push(`${page.rel}: ${h1.length} h1 elements`);
    let prev = 0;
    for (const h of hs) {
      const level = Number(h.tag[1]);
      if (prev && level > prev + 1) problems.push(`${page.rel}:${h.line} <${h.tag}> follows h${prev}`);
      prev = level;
    }
    // A heading inside a hidden panel is filled by the page script when it opens.
    const inHidden = (e) => { for (let p = e; p; p = p.parent) if (p.attrs && p.attrs.hidden !== undefined) return true; return false; };
    for (const h of hs) if (!inHidden(h) && !textOf(h)) problems.push(`${page.rel}:${h.line} empty <${h.tag}>`);
  }
  assert.deepEqual(problems, []);
});

test("landmarks (STATIC): every extension page and android block.html has one <main>, and html has lang", () => {
  const problems = [];
  for (const page of PAGES) {
    const html = page.doc.els.find((e) => e.tag === "html");
    if (!html || !html.attrs.lang) problems.push(`${page.rel}: <html> has no lang`);
    if (page.name === "android index.html") continue;
    const mains = page.doc.els.filter((e) => e.tag === "main" || e.attrs.role === "main");
    if (mains.length !== 1) problems.push(`${page.rel}: ${mains.length} main landmarks`);
  }
  assert.deepEqual(problems, []);
});

test("landmarks (STATIC): breaker-23: android index.html has no <main> landmark", { todo: "breaker-23: android/app/src/main/assets/web/index.html:48-374 the whole dashboard is <header>, bare <div>/<details> panels and <footer> with no <main> (every extension page and block.html has one); TalkBack's landmark navigation has nothing to jump to and the content is outside any region" }, () => {
  const page = ANDROID_PAGES.find((p) => p.name === "android index.html");
  assert.equal(page.doc.els.filter((e) => e.tag === "main" || e.attrs.role === "main").length, 1);
});

// BEHAVIOUR: the real i18n.js in a vm, once per shipped locale, both copies.
function loadI18n(src, locale) {
  const doc = { documentElement: { lang: "en", dir: "ltr" }, querySelectorAll: () => [] };
  const store = { uiLanguage: locale };
  const fitshield = {
    runtime: { getURL: (p) => p },
    storage: {
      get: async (keys) => { const r = {}; keys.forEach((k) => { if (k in store) r[k] = store[k]; }); return r; },
      set: async (o) => { Object.assign(store, o); },
      onChanged: () => {}
    },
    i18n: { getUILanguage: () => "en" }
  };
  const sb = {
    fitshield, document: doc, console: { error() {}, log() {} }, setTimeout, Intl, Object, JSON,
    fetch: async (url) => {
      const loc = url.split("/")[1];
      const file = path.join(EXT, "_locales", loc, "messages.json");
      if (!fs.existsSync(file)) return { ok: false, status: 404, json: async () => ({}) };
      return { ok: true, status: 200, json: async () => JSON.parse(read(file)) };
    }
  };
  sb.self = sb;
  vm.runInNewContext(src, sb);
  return { i18n: sb.FitShieldI18n, doc };
}

test("landmarks (BEHAVIOUR): lang and dir follow every shipped locale on the extension and android copies; ar, fa, he, ps, ug and ur are rtl and nothing else is", async () => {
  const RTL = new Set(["ar", "fa", "he", "ps", "ug", "ur"]);
  const problems = [];
  const locales = fs.readdirSync(path.join(EXT, "_locales"));
  for (const [label, src] of [["extension", read(path.join(EXT, "i18n.js"))], ["android", read(path.join(WEB, "i18n.js"))]]) {
    for (const loc of locales) {
      const { i18n, doc } = loadI18n(src, loc);
      await i18n.ready;
      const want = RTL.has(loc.split("_")[0]) ? "rtl" : "ltr";
      if (doc.documentElement.dir !== want) problems.push(`${label} ${loc}: dir=${doc.documentElement.dir}, want ${want}`);
      if (doc.documentElement.lang !== loc.replace(/_/g, "-")) problems.push(`${label} ${loc}: lang=${doc.documentElement.lang}`);
    }
  }
  assert.deepEqual(problems, []);
});

test("landmarks (BEHAVIOUR): switching language at runtime flips dir both ways (ur -> en -> fa -> en) and keeps lang in step", async () => {
  const { i18n, doc } = loadI18n(read(path.join(EXT, "i18n.js")), "ur");
  await i18n.ready;
  assert.equal(doc.documentElement.dir, "rtl");
  for (const [l, dir] of [["en", "ltr"], ["fa", "rtl"], ["en", "ltr"], ["he", "rtl"]]) {
    await i18n.setLanguage(l);
    assert.equal(doc.documentElement.dir, dir, l);
    assert.equal(doc.documentElement.lang, l);
  }
});

test("landmarks (SOURCE): every page loads i18n.js (so lang/dir are stamped), and android pages ship the same copy", () => {
  const problems = [];
  for (const page of PAGES) {
    if (!page.doc.els.some((e) => e.tag === "script" && /i18n\.js$/.test(e.attrs.src || ""))) problems.push(`${page.rel}: i18n.js not loaded`);
  }
  assert.deepEqual(problems, []);
  assert.equal(read(path.join(WEB, "i18n.js")), read(path.join(EXT, "i18n.js")));
});

// ===========================================================================
// 6. MOTION
// ===========================================================================

// BEHAVIOUR: the real ambient.js against a minimal document.
function runAmbient(reduce) {
  const created = [];
  const listeners = [];
  const mkEl = () => {
    const e = { _html: "", style: { setProperty() {} }, attrs: {}, children: [], setAttribute(k, v) { e.attrs[k] = v; }, appendChild(c) { e.children.push(c); return c; }, insertBefore(c) { e.children.push(c); return c; } };
    Object.defineProperty(e, "innerHTML", { get: () => e._html, set: (v) => { e._html = String(v); } });
    return e;
  };
  const container = mkEl();
  const body = Object.assign(mkEl(), { firstChild: null });
  const doc = {
    body, head: mkEl(), documentElement: mkEl(), currentScript: { dataset: { energy: "lively" } },
    getElementById: () => null,
    createElement: () => { const e = mkEl(); created.push(e); return e; }
  };
  doc.getElementById = (id) => (id === "fs-ambient" ? null : null);
  const sb = {
    document: doc, location: { pathname: "/x.html" }, Math, Date, parseFloat, String, Number, Array, setInterval: () => 0, setTimeout, clearTimeout,
    getComputedStyle: () => ({ backgroundColor: "rgb(10, 10, 10)" }),
    requestAnimationFrame: () => 1
  };
  sb.window = Object.assign(sb, {
    matchMedia: (q) => ({ matches: /reduced-motion/.test(q) ? reduce : false, addEventListener() {}, addListener() {} }),
    addEventListener: (type, fn, opts) => listeners.push({ type, fn, opts }),
    scrollY: 0
  });
  vm.runInNewContext(read(path.join(EXT, "ambient.js")), sb);
  // The container is the created element with the ambient id.
  const field = created.find((e) => e.attrs["aria-hidden"] === "true");
  return { html: field ? field.innerHTML : "", listeners, field };
}

test("motion (BEHAVIOUR): ambient.js under prefers-reduced-motion draws static blobs (no inline animation) and installs no scroll parallax", () => {
  const still = runAmbient(true);
  assert.ok(still.html.includes("fs-ambient-blob"), "the field is still painted");
  assert.equal(/animation:/.test(still.html), false, "no blob carries an animation");
  assert.equal(still.listeners.filter((l) => l.type === "scroll").length, 0, "no scroll listener");
  const moving = runAmbient(false);
  assert.match(moving.html, /animation:/, "without the preference the field does move (the test discriminates)");
  assert.ok(moving.listeners.some((l) => l.type === "scroll"));
});

test("motion (STATIC): ambient's injected stylesheet also has a prefers-reduced-motion block that stops blob animation and layer transforms", () => {
  const src = read(path.join(EXT, "ambient.js"));
  assert.match(src, /@media \(prefers-reduced-motion: reduce\)\{/);
  assert.match(src, /\.fs-ambient-blob\{animation:none !important/);
  assert.match(src, /\.fs-ambient-layer\{transform:none !important/);
});

test("motion (STATIC): every page that declares animation or transition has a reduced-motion rule (own or shared fitshield.css)", () => {
  const problems = [];
  const sharedCss = read(path.join(WEB, "fitshield.css"));
  const sharedHasGuard = /@media \(prefers-reduced-motion: reduce\)\s*\{\s*\*,\s*\*::before,\s*\*::after\s*\{[^}]*animation-duration:[^}]*transition-duration:/.test(sharedCss);
  assert.ok(sharedHasGuard, "fitshield.css blanket guard");
  for (const page of PAGES) {
    const css = read(page.file);
    const moves = /(^|[\s;{])(animation|transition)\s*:/m.test(css.replace(/<script[\s\S]*?<\/script>/g, ""));
    const own = /prefers-reduced-motion/.test(css);
    const linksShared = page.doc.els.some((e) => e.tag === "link" && /fitshield\.css$/.test(e.attrs.href || ""));
    if (moves && !own && !linksShared) problems.push(`${page.rel}: animates with no reduced-motion rule`);
  }
  assert.deepEqual(problems, []);
});
