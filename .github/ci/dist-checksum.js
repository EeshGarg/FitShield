#!/usr/bin/env node
"use strict";
/**
 * Record and verify the sha256 of the staged packages.
 *
 *   node .github/ci/dist-checksum.js write    (writes dist/dist.sha256)
 *   node .github/ci/dist-checksum.js verify   (exit 1 on any difference)
 *
 * The real-browsers job reuses dist/chrome and dist/firefox that the Gate job
 * validated. This is what makes "reuses" mean "the same bytes": every file under
 * both stages is hashed, and verify fails on a changed, missing OR extra file.
 *
 * Node built-ins only.
 */

const crypto = require("crypto");
const fs = require("fs");
const path = require("path");

const ROOT = path.resolve(__dirname, "..", "..");
const DIST = path.join(ROOT, "dist");
const SUMS = path.join(DIST, "dist.sha256");
const STAGES = ["chrome", "firefox"];

function walk(dir, base, out) {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      walk(full, base, out);
    } else if (entry.isFile()) {
      out.push(path.relative(base, full).split(path.sep).join("/"));
    }
  }
  return out;
}

/** @returns {Map<string,string>} relative path -> sha256 hex, sorted by path */
function hashStages(dist) {
  const files = [];
  for (const stage of STAGES) {
    const dir = path.join(dist, stage);
    if (!fs.existsSync(dir)) {
      throw new Error(`dist/${stage} does not exist`);
    }
    walk(dir, dist, files);
  }
  files.sort();
  const map = new Map();
  for (const rel of files) {
    map.set(rel, crypto.createHash("sha256").update(fs.readFileSync(path.join(dist, rel))).digest("hex"));
  }
  return map;
}

function serialise(map) {
  return [...map].map(([rel, hash]) => `${hash}  ${rel}`).join("\n") + "\n";
}

function parse(text) {
  const map = new Map();
  for (const line of text.split("\n")) {
    if (!line) continue;
    const m = /^([0-9a-f]{64})  (.+)$/.exec(line);
    if (!m) throw new Error(`malformed checksum line: ${line}`);
    map.set(m[2], m[1]);
  }
  return map;
}

/** @returns {string[]} human-readable differences; empty means identical */
function compare(expected, actual) {
  const problems = [];
  for (const [rel, hash] of expected) {
    if (!actual.has(rel)) problems.push(`missing: ${rel}`);
    else if (actual.get(rel) !== hash) problems.push(`changed: ${rel}`);
  }
  for (const rel of actual.keys()) {
    if (!expected.has(rel)) problems.push(`extra: ${rel}`);
  }
  return problems;
}

function main(argv) {
  const mode = argv[2];
  if (mode === "write") {
    const map = hashStages(DIST);
    if (map.size === 0) throw new Error("no files staged under dist/chrome and dist/firefox");
    fs.writeFileSync(SUMS, serialise(map));
    console.log(`recorded sha256 of ${map.size} staged files in dist/dist.sha256`);
    return 0;
  }
  if (mode === "verify") {
    if (!fs.existsSync(SUMS)) {
      console.error("dist/dist.sha256 is missing");
      return 1;
    }
    const problems = compare(parse(fs.readFileSync(SUMS, "utf8")), hashStages(DIST));
    if (problems.length) {
      console.error(`staged packages differ from the recorded checksums:\n  ${problems.slice(0, 20).join("\n  ")}`);
      return 1;
    }
    console.log("staged packages match the recorded sha256");
    return 0;
  }
  console.error("usage: dist-checksum.js write|verify");
  return 2;
}

if (require.main === module) {
  try {
    process.exit(main(process.argv));
  } catch (error) {
    console.error(error.message);
    process.exit(1);
  }
}

module.exports = { hashStages, serialise, parse, compare };
