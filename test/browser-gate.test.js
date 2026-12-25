"use strict";
/** The memory gate that keeps real-browser runs off a machine short of RAM (pure decisions). */
const test = require("node:test");
const assert = require("node:assert/strict");

const { decideRealBrowser, SKIP_REASON } = require("../tools/lib/browser-gate.js");

const GIB = 1024 * 1024 * 1024;

test("plenty of free memory allows a real browser", () => {
  const d = decideRealBrowser({ freeBytes: 8 * GIB, env: {} });
  assert.equal(d.allowed, true);
  assert.equal(d.reason, "");
});

test("under reserve + 4 GiB the browser is refused with the visible reason", () => {
  const d = decideRealBrowser({ freeBytes: 5 * GIB, env: {} });
  assert.equal(d.allowed, false);
  assert.match(d.reason, /real browser not launched under memory pressure/);
  assert.match(d.reason, /runs on CI/);
  assert.equal(d.reason, SKIP_REASON);
});

test("the threshold is exactly reserve + need", () => {
  assert.equal(decideRealBrowser({ freeBytes: 6 * GIB, env: {} }).allowed, true);
  assert.equal(decideRealBrowser({ freeBytes: 6 * GIB - 1, env: {} }).allowed, false);
});

test("CI always runs real browsers, even with no memory", () => {
  assert.equal(decideRealBrowser({ freeBytes: 0, env: { CI: "true" } }).allowed, true);
  assert.equal(decideRealBrowser({ freeBytes: 0, env: { CI: "1", FS_REAL_BROWSER: "0" } }).allowed, true, "CI beats the local override");
});

test("FS_REAL_BROWSER forces the decision either way locally", () => {
  assert.equal(decideRealBrowser({ freeBytes: 0, env: { FS_REAL_BROWSER: "1" } }).allowed, true);
  const off = decideRealBrowser({ freeBytes: 64 * GIB, env: { FS_REAL_BROWSER: "0" } });
  assert.equal(off.allowed, false);
  assert.match(off.reason, /^skipped:/);
});

test("an empty or false CI value is not CI", () => {
  assert.equal(decideRealBrowser({ freeBytes: 0, env: { CI: "" } }).allowed, false);
  assert.equal(decideRealBrowser({ freeBytes: 0, env: { CI: "false" } }).allowed, false);
});
