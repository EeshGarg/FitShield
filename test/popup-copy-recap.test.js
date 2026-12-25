"use strict";
/**
 * Popup "Copy recap": the text matches the Android app's wording, a figure the
 * engine did not provide says it is not recorded (never a zero), and a failed
 * clipboard write is reported rather than swallowed.
 */
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");

const EXT = path.join(__dirname, "..", "extension");
const src = fs.readFileSync(path.join(EXT, "popup.js"), "utf8").replace(/\r\n/g, "\n");
const html = fs.readFileSync(path.join(EXT, "popup.html"), "utf8");

function load() {
  const figures = /const RECAP_FIGURES = \[[\s\S]*?\n\];/.exec(src)[0];
  const fns = /function recapLabel[\s\S]*?\nasync function copyRecap/.exec(src)[0].replace(/\nasync function copyRecap$/, "");
  const ctx = vm.createContext({ t: (k) => k });
  vm.runInContext(figures.replace("const ", "var ") + "\n" + fns, ctx);
  return ctx;
}

test("markup: a real button, a live status region, existing locale keys", () => {
  assert.match(html, /<button id="popupRecapCopy"[^>]*type="button"[^>]*data-i18n="androidRecapCopy"/);
  assert.match(html, /id="popupRecapNotice"[^>]*role="status"[^>]*aria-live="polite"/);
  assert.match(src, /popupRecapCopy\.addEventListener\("click", copyRecap\)/);
});

test("text lists all five figures with the fallback labels and counts", () => {
  const ctx = load();
  const text = vm.runInContext(`buildRecapText({ from: "2026-12-19", to: "2026-12-25", totals: { interruptions: 4, left: 3, continued: 1, alternativesSelected: 0, alternativesMade: 2 } })`, ctx);
  assert.equal(text.split("\n").length, 6);
  assert.match(text, /^Last 7 days \(2026-12-19 \u2013 2026-12-25\)\n/);
  assert.match(text, /Ordering pages interrupted: 4\n/);
  assert.match(text, /Alternatives you chose: 0\n/);
  assert.match(text, /Alternatives you marked as made: 2$/);
});

test("an unrecorded figure says so and is never a zero", () => {
  const ctx = load();
  const text = vm.runInContext(`buildRecapText({ totals: { interruptions: 1, left: undefined, continued: NaN, alternativesSelected: "x", alternativesMade: -3 } })`, ctx);
  assert.match(text, /Ordering pages interrupted: 1\n/);
  for (const label of ["Times you left", "Times you continued", "Alternatives you chose", "Alternatives you marked as made"]) {
    assert.match(text, new RegExp(label + ": Not recorded on this device"));
  }
  assert.doesNotMatch(vm.runInContext(`buildRecapText(null)`, ctx), /: 0/);
});

test("clipboard failure returns false (shown as an error), success true", async () => {
  const ctx = load();
  const doc = { createElement: () => ({ setAttribute() {}, style: {}, select() {}, remove() {} }), body: { appendChild() {} } };
  ctx.doc = doc;
  ctx.okNav = { clipboard: { writeText: async (t) => { ctx.written = t; } } };
  ctx.badNav = { clipboard: { writeText: async () => { throw new Error("denied"); } } };
  assert.equal(await vm.runInContext(`writeClipboardText("hi", okNav, doc)`, ctx), true);
  assert.equal(ctx.written, "hi");
  assert.equal(await vm.runInContext(`writeClipboardText("hi", badNav, doc)`, ctx), false);
  assert.equal(await vm.runInContext(`writeClipboardText("hi", null, doc)`, ctx), false);
});
