#!/usr/bin/env node
"use strict";
/*
 * Rewrites the counted figures (audits, test files) in
 * docs/history/SKEPTICAL_BUYER_ACCEPTANCE_REPORT.md from the real data, so
 * adding a test file or an audit never needs a hand edit. Runs as part of
 * `npm run sync`; `--check` only reports drift (exit 1) without writing.
 */
const fs = require("fs");
const { REPORT, countAudits, countTestFiles, rewrite } = require("./lib/doc-counts");

const check = process.argv.includes("--check");
const before = fs.readFileSync(REPORT, "utf8");
const after = rewrite(before, countAudits(), countTestFiles());
if (after === before) {
  console.log("doc counts: acceptance report already current");
} else if (check) {
  console.error("doc counts: acceptance report is stale; run `npm run docs:counts`");
  process.exit(1);
} else {
  fs.writeFileSync(REPORT, after);
  console.log("doc counts: acceptance report updated");
}
