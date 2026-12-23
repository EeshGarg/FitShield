"use strict";
/*
 * The counted figures the acceptance report states: number of validate-all
 * audits and number of test files. One implementation, used by
 * tools/update-doc-counts.js (writer) and test/docs-claims.test.js (assertion).
 */
const fs = require("fs");
const path = require("path");

const ROOT = path.join(__dirname, "..", "..");
const REPORT = path.join(ROOT, "docs", "history", "SKEPTICAL_BUYER_ACCEPTANCE_REPORT.md");

function countAudits() {
  const src = fs.readFileSync(path.join(ROOT, "tools", "validate-all.js"), "utf8");
  const block = src.match(/const AUDITS = \[([\s\S]*?)\n\];/);
  if (!block) throw new Error("tools/validate-all.js no longer declares an AUDITS array");
  const audits = [...block[1].matchAll(/require\("\.\/([a-zA-Z0-9-]+)"\)/g)];
  if (!audits.length) throw new Error("no audits parsed out of validate-all.js");
  return audits.length;
}

function countTestFiles() {
  return fs.readdirSync(path.join(ROOT, "test")).filter((f) => f.endsWith(".test.js")).length;
}

/** Returns the report text with both figures set to the real values. */
function rewrite(text, audits, testFiles) {
  const a = /\*\*\d[\d,]* audits\*\*/;
  const t = /\d[\d,]* test files/;
  if (!a.test(text)) throw new Error("report has no '**N audits**' figure to update");
  if (!t.test(text)) throw new Error("report has no 'N test files' figure to update");
  return text.replace(a, `**${audits} audits**`).replace(t, `${testFiles} test files`);
}

module.exports = { ROOT, REPORT, countAudits, countTestFiles, rewrite };
