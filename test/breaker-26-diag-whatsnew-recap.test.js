"use strict";
/**
 * breaker-26: hostile data and clipboard failures against diagnostics.js,
 * whats-new.js and the popup "Copy recap". Defects are `todo` (they fail on
 * current code); guards pass.
 */
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");
const { makeLazyDocument, settle } = require("./helpers/lazy-dom.js");

const EXT = path.join(__dirname, "..", "extension");
const read = (f) => fs.readFileSync(path.join(EXT, f), "utf8").replace(/\r\n/g, "\n");
const popupSrc = read("popup.js");

// ---------------------------------------------------------------- diagnostics
function diag({ answer, ids } = {}) {
  const html = read("diagnostics.html");
  const doc = makeLazyDocument(html, { strict: true });
  const created = [];
  const mk = doc.createElement;
  doc.createElement = (tag) => { created.push(tag); return mk(tag); };
  const calls = [];
  const sandbox = {
    document: doc,
    window: {},
    chrome: {
      runtime: {
        lastError: null,
        sendMessage: (msg, cb) => { calls.push(msg); answer(msg, cb, calls.length); }
      },
      storage: { local: { get: async () => ({}) } }
    },
    console: { log() {}, error() {} },
    setTimeout: (fn, ms) => (ms >= 1000 ? setTimeout(fn, 20) : setTimeout(fn, ms)),
    clearTimeout, Array, Object, String, Number, JSON, Promise, Math, RegExp, Error
  };
  sandbox.self = sandbox;
  vm.createContext(sandbox);
  vm.runInContext(read("diagnostics.js"), sandbox, { filename: "diagnostics.js" });
  return { doc, created, calls, el: (id) => doc.getElementById(id) };
}
const healthy = (extra = {}) => ({
  ok: true, manifestVersion: "1.0", manifestName: "FitShield", engineLoaded: true, blockPageUrl: "chrome-extension://x/warning.html",
  blocklistCount: 10, deliveryCount: 5, fastFoodCount: 5, dynamicRuleCount: 3, lastDecision: "active - 3", lastError: null, ...extra
});
const reply = (d) => (msg, cb) => setImmediate(() => cb(d));

test("guard: no HTML sink anywhere in the three targets", () => {
  const sink = /\.(innerHTML|outerHTML)\s*=|insertAdjacentHTML|document\.write|new Function|\beval\(/;
  for (const f of ["diagnostics.js", "whats-new.js"]) assert.doesNotMatch(read(f), sink, f);
  const recap = /function renderRecap[\s\S]*?\nif \(popupRecapCopy\)/.exec(popupSrc)[0];
  assert.doesNotMatch(recap, sink);
});

test("guard: hostile worker answers never throw and are never painted as healthy", async () => {
  const shapes = [null, undefined, 7, "ok", [], [healthy()], { ok: 1 }, JSON.parse('{"__proto__":{"ok":true},"ok":false}'), { ok: true, lastError: "x", dynamicRuleCount: "3" }];
  for (const s of shapes) {
    const p = diag({ answer: reply(s) });
    await settle(8);
    const b = p.el("banner");
    assert.notEqual(b.className, "banner good", JSON.stringify(s));
    assert.equal(({}).ok, undefined, "Object.prototype untouched");
  }
});

test("guard: XSS strings from the worker reach the DOM as text only", async () => {
  const x = '<img src=x onerror=alert(1)>';
  const p = diag({ answer: reply(healthy({ lastDecision: x, manifestName: x, lastError: { message: x, detail: x }, dynamicRuleError: x, bootError: x })) });
  await settle(8);
  assert.deepEqual([...new Set(p.created)].filter((t) => !["a", "code", "span"].includes(t)), []);
  assert.equal(p.el("v-error").textContent, x + ` (${x})`);
});

test("guard: a worker that never answers ends in the not-responding state, not a stuck page", async () => {
  const p = diag({ answer: () => {} });
  await new Promise((r) => setTimeout(r, 150));
  assert.match(p.el("banner").textContent, /not responding/);
  assert.equal(p.el("banner").hidden, false);
});

test("block-page link only ever points at an extension page", { todo: "breaker-26: diagnostics.js:~203 link.href = d.blockPageUrl accepts javascript:/https: from the answer" }, async () => {
  const p = diag({ answer: reply(healthy({ blockPageUrl: "javascript:alert(1)" })) });
  await settle(8);
  const link = p.el("v-blockurl").children[0];
  assert.ok(!link || !/^javascript:/i.test(link.href), "javascript: URL set on the link");
});

test("a stale Refresh answer cannot overwrite a newer one", { todo: "breaker-26: diagnostics.js refresh() has no sequence guard (testDomain has one)" }, async () => {
  let slowCb = null;
  const p = diag({
    answer: (msg, cb, n) => {
      if (n === 1) { slowCb = cb; return; }          // first request: held
      setImmediate(() => cb(healthy({ engineLoaded: false, bootError: "newer" })));
    }
  });
  await settle(2);
  // second refresh (click) gets the newer (failing) answer, then the old one lands
  await p.el("refresh").fire("click");
  await settle(8);
  const newer = p.el("banner").textContent;
  slowCb(healthy());
  await settle(8);
  assert.equal(p.el("banner").textContent, newer, "older answer repainted the page");
});

test("non-string worker fields never print [object Object]", { todo: "breaker-26: diagnostics.js render() concatenates lastError.message/detail, dynamicRuleError without String-checking" }, async () => {
  const p = diag({ answer: reply(healthy({ lastError: { message: { a: 1 }, detail: { b: 2 } } })) });
  await settle(8);
  assert.doesNotMatch(p.el("v-error").textContent, /\[object Object\]/);
});

// ------------------------------------------------------------------ whats-new
function whatsNew({ changelog, version = "1.0", store = {}, fetchImpl, manifestThrows = false }) {
  const doc = makeLazyDocument(read("whats-new.html"), { strict: true });
  const sandbox = {
    document: doc,
    window: { matchMedia: () => ({ matches: false }), location: { href: "" }, close() {} },
    FitShieldI18n: { ready: Promise.resolve(), t: (k, s) => (k === "whatsNewVersion" ? "v" + (s && s[0]) : k) },
    chrome: {
      runtime: { getURL: (p) => "x/" + p, getManifest: () => { if (manifestThrows) throw new Error("gone"); return { version }; } },
      storage: { local: { get: async (k) => { const o = {}; [].concat(k).forEach((x) => { if (x in store) o[x] = store[x]; }); return o; }, set: async (o) => { Object.assign(store, o); } } }
    },
    fetch: fetchImpl || (async () => ({ ok: true, json: async () => changelog })),
    console: { error() {}, log() {} },
    Array, Object, String, Number, JSON, Promise, Math, RegExp
  };
  sandbox.self = sandbox;
  vm.createContext(sandbox);
  vm.runInContext(read("fitshield-core.js"), sandbox);
  vm.runInContext(read("whats-new.js"), sandbox, { filename: "whats-new.js" });
  const texts = () => { const out = []; const walk = (n) => { if (n.textContent) out.push(String(n.textContent)); (n.children || []).forEach(walk); }; walk(doc.getElementById("releases")); return out; };
  return { doc, store, texts, releases: () => doc.getElementById("releases") };
}

test("guard: hostile entries, huge lists and HTML strings render as text and survive", async () => {
  const entries = [null, 5, "x", [], { version: "1.0", title: "<b>t</b>", changes: ["<script>1</script>", { a: 1 }, null, 3] }];
  for (let i = 0; i < 3000; i++) entries.push({ version: "0." + i, changes: ["c"] });
  const w = whatsNew({ changelog: { entries }, store: { lastSeenVersion: { __proto__: { x: 1 } }, theme: "str" } });
  await settle(10);
  assert.equal(w.releases().children.length, 3001);
  assert.ok(w.texts().includes("<script>1</script>"));
  assert.equal(w.store.lastSeenVersion, "1.0");
});

test("guard: hostile stored theme values never reach a CSS property as injection", async () => {
  const bad = 'red; background:url(http://evil/x)';
  const w = whatsNew({ changelog: { entries: [] }, store: { theme: { bg: bad, text: "url(javascript:1)", accent: "expression(1)", panel: bad, border: bad, muted: bad } } });
  await settle(10);
  const style = w.doc.documentElement.style;
  for (const [k, v] of Object.entries(style)) {
    if (typeof v === "string" && k.startsWith("--")) assert.doesNotMatch(v, /url\(|expression|;/, k + "=" + v);
  }
});

test("entry date/title/version that are not strings print as text, not [object Object]", { todo: "breaker-26: whats-new.js:~143,~151,~129 date/title/version are written without a type check (changes[] has one)" }, async () => {
  const w = whatsNew({ changelog: { entries: [{ version: { a: 1 }, date: { y: 2026 }, title: { t: 1 }, changes: ["ok"] }] } });
  await settle(10);
  assert.ok(!w.texts().some((t) => /\[object Object\]/.test(t)), JSON.stringify(w.texts()));
});

test("an entry without a version is not labelled 'vundefined'", { todo: "breaker-26: whats-new.js passes entry.version straight into whatsNewVersion" }, async () => {
  const w = whatsNew({ changelog: { entries: [{ changes: ["x"] }] } });
  await settle(10);
  assert.ok(!w.texts().some((t) => /undefined/.test(t)), JSON.stringify(w.texts()));
});

test("a changelog response the browser flagged !ok does not consume the update notice", { todo: "breaker-26: whats-new.js init() never checks response.ok; {entries:[]}/error JSON marks the version seen" }, async () => {
  const w = whatsNew({ changelog: null, store: { lastSeenVersion: "0.9" }, fetchImpl: async () => ({ ok: false, status: 500, json: async () => ({}) }) });
  await settle(10);
  assert.equal(w.store.lastSeenVersion, "0.9");
});

test("an unreadable manifest never writes an empty lastSeenVersion", { todo: "breaker-26: whats-new.js currentVersion falls back to '' then storage.set({lastSeenVersion:''}); also badges an entry whose version is ''" }, async () => {
  const w = whatsNew({ changelog: { entries: [{ version: "", changes: ["x"] }] }, store: { lastSeenVersion: "0.9" }, manifestThrows: true });
  await settle(10);
  assert.equal(w.store.lastSeenVersion, "0.9");
});

test("guard: missing/garbage changelog bodies show the empty state", async () => {
  for (const data of [null, {}, { entries: "x" }, { entries: {} }, []]) {
    const w = whatsNew({ changelog: data });
    await settle(10);
    assert.equal(w.releases().children.length, 1);
    assert.equal(w.releases().children[0].className, "empty");
  }
});

// ----------------------------------------------------------------- popup recap
function recapCtx() {
  const figures = /const RECAP_FIGURES = \[[\s\S]*?\n\];/.exec(popupSrc)[0].replace("const ", "var ");
  const render = /function renderRecap[\s\S]*?\n}\n/.exec(popupSrc)[0];
  const fns = /function recapLabel[\s\S]*?\nif \(popupRecapCopy\)/.exec(popupSrc)[0].replace(/\nif \(popupRecapCopy\)$/, "");
  const notice = { _writes: [], _t: "", classList: { toggle() {} } };
  Object.defineProperty(notice, "textContent", { get() { return this._t; }, set(v) { this._t = v; this._writes.push(v); } });
  const grid = { items: [], replaceChildren() { this.items = []; }, append(...n) { this.items.push(...n); } };
  const ctx = vm.createContext({
    t: (k) => k, popupRecapNotice: notice, popupRecapGrid: grid, popupRecap: { hidden: true },
    document: { createElement: () => ({ textContent: "" }), body: { appendChild() {} } },
    String, Number, Math
  });
  vm.runInContext(figures + "\nvar currentRecap = null;\n" + render + "\n" + fns.replace("let currentRecap = null;", ""), ctx);
  return { ctx, notice, grid };
}
const run = (ctx, code) => vm.runInContext(code, ctx);
const GOOD = { from: "a", to: "b", hasActivity: true, totals: { interruptions: 1, left: 1, continued: 0, alternativesSelected: 0, alternativesMade: 0 } };
const race = (p, ms) => Promise.race([p.then(() => "done"), new Promise((r) => setTimeout(() => r("hung"), ms))]);

test("guard: missing clipboard / rejecting writeText fall back; both failing reports false", async () => {
  const { ctx } = recapCtx();
  ctx.ok = { execCommand: () => true, createElement: () => ({ setAttribute() {}, style: {}, select() {}, remove() {} }), body: { appendChild() {} } };
  ctx.no = { execCommand: () => false, createElement: ctx.ok.createElement, body: ctx.ok.body };
  ctx.rej = { clipboard: { writeText: () => Promise.reject(new Error("d")) } };
  ctx.thr = { clipboard: { writeText: () => { throw new Error("sync"); } } };
  assert.equal(await run(ctx, `writeClipboardText("x", rej, ok)`), true);
  assert.equal(await run(ctx, `writeClipboardText("x", thr, ok)`), true);
  assert.equal(await run(ctx, `writeClipboardText("x", {}, no)`), false);
  assert.equal(await run(ctx, `writeClipboardText("x", rej, no)`), false);
});

test("a clipboard write that never settles ends in an error notice", { todo: "breaker-26: popup.js writeClipboardText awaits writeText with no deadline; button silently does nothing, no fallback" }, async () => {
  const { ctx, notice } = recapCtx();
  ctx.navigator = { clipboard: { writeText: () => new Promise(() => {}) } };
  run(ctx, `currentRecap = ${JSON.stringify(GOOD)};`);
  const r = await race(run(ctx, "copyRecap()"), 300);
  assert.equal(r, "done", "copyRecap still pending after 300ms");
  assert.notEqual(notice.textContent, "");
});

test("the legacy path removes its textarea even when execCommand throws", { todo: "breaker-26: popup.js writeClipboardText skips area.remove() when execCommand throws, leaking a node per click" }, async () => {
  const { ctx } = recapCtx();
  const live = new Set();
  ctx.doc = {
    execCommand: () => { throw new Error("blocked"); },
    createElement: () => { const a = { setAttribute() {}, style: {}, select() {}, remove() { live.delete(a); } }; return a; },
    body: { appendChild: (a) => live.add(a) }
  };
  assert.equal(await run(ctx, `writeClipboardText("x", null, doc)`), false);
  assert.equal(live.size, 0, "textarea left in the document");
});

test("rapid double click: the last click's outcome is what stays on screen", { todo: "breaker-26: popup.js copyRecap has no latest-wins guard; a slow first failure overwrites a later success" }, async () => {
  const { ctx, notice } = recapCtx();
  let n = 0;
  ctx.navigator = {
    clipboard: {
      writeText: () => (++n === 1
        ? new Promise((_, rej) => setTimeout(() => rej(new Error("late")), 40))
        : Promise.resolve())
    }
  };
  ctx.document.execCommand = () => false;
  run(ctx, `currentRecap = ${JSON.stringify(GOOD)};`);
  const a = run(ctx, "copyRecap()");
  const b = run(ctx, "copyRecap()");
  await Promise.all([a, b]);
  assert.doesNotMatch(notice.textContent, /Could not copy/, "success was replaced by the earlier failure");
});

test("a repeated successful copy is re-announced (the live region is cleared first)", { todo: "breaker-26: popup.js copyRecap writes identical text on the second click, so the polite live region says nothing" }, async () => {
  const { ctx, notice } = recapCtx();
  ctx.navigator = { clipboard: { writeText: async () => {} } };
  run(ctx, `currentRecap = ${JSON.stringify(GOOD)};`);
  await run(ctx, "copyRecap()");
  notice._writes.length = 0;
  await run(ctx, "copyRecap()");
  assert.ok(notice._writes.length >= 2 && notice._writes[0] === "", JSON.stringify(notice._writes));
});

test("guard: copy text keeps exactly six lines for engine-shaped recaps", () => {
  const { ctx } = recapCtx();
  ctx.r = GOOD;
  assert.equal(run(ctx, "buildRecapText(r)").split("\n").length, 6);
});

test("renderRecap survives an activity recap with no totals object", { todo: "breaker-26: popup.js renderRecap reads recap.totals[event] unguarded; buildRecapText guards the same field" }, () => {
  const { ctx } = recapCtx();
  ctx.s = { recap: { hasActivity: true }, recapEnabled: true };
  assert.doesNotThrow(() => run(ctx, "renderRecap(s)"));
});

test("an unrecorded figure is not drawn as 0 on screen while the copy says 'not recorded'", { todo: "breaker-26: popup.js renderRecap uses String(totals[event] || 0); buildRecapText says Not recorded" }, () => {
  const { ctx, grid } = recapCtx();
  ctx.s = { recap: { hasActivity: true, totals: { interruptions: 2 } }, recapEnabled: true };
  run(ctx, "renderRecap(s)");
  const dd = grid.items.filter((_, i) => i % 2 === 1).map((e) => e.textContent);
  assert.equal(dd[0], "2");
  assert.ok(dd.slice(1).every((v) => v !== "0"), JSON.stringify(dd));
});
