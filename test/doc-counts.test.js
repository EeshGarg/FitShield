"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const { rewrite, countAudits, countTestFiles } = require("../tools/lib/doc-counts");

test("rewrite sets both counted figures and leaves the rest alone", () => {
  const src = "x\n| T | `npm test` — 3 test files |\n| V | **2 audits**, gating |\ny";
  assert.equal(
    rewrite(src, 19, 70),
    "x\n| T | `npm test` — 70 test files |\n| V | **19 audits**, gating |\ny"
  );
});

test("rewrite is idempotent and refuses a report missing a figure", () => {
  const once = rewrite("1 test files **1 audits**", 5, 6);
  assert.equal(rewrite(once, 5, 6), once);
  assert.throws(() => rewrite("no figures", 1, 1), /audits/);
});

test("real counts are positive integers", () => {
  assert.ok(countAudits() > 0);
  assert.ok(countTestFiles() > 0);
});
