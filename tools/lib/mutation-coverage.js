"use strict";
/*
 * Which mutants a test file can observe. The clean run of each test file records
 * V8 block coverage (NODE_V8_COVERAGE, built into Node); code a test never
 * executes cannot change that test's outcome, so it need not run for a mutant
 * there.
 */
const fs = require("fs");
const path = require("path");

// A test that cuts code out of a source file and evaluates the piece produces
// coverage that cannot be traced back to the file.
const EVALUATES_SOURCE = /runIn\w*Context|new Function|\beval\(|vm\.Script|compileFunction/;

const mayExtract = (testSource, functionName) =>
  Boolean(functionName) && EVALUATES_SOURCE.test(testSource) && new RegExp(`\\b${functionName.replace(/\$/g, "\\$")}\\b`).test(testSource);

/**
 * The scripts whose coverage counts for a mutated file: the file itself, and for
 * an engine module its verbatim (LF) copy inside the generated bundle.
 * `offset(o)` maps an offset in the file to an offset in the script.
 */
function scriptsFor(file, source, bundle) {
  const own = { name: path.posix.basename(file), length: source.length, offset: (o) => o };
  if (!bundle || !file.startsWith("FS Engine/")) return [own];
  const lf = source.replace(/\r\n/g, "\n");
  const at = bundle.indexOf(lf.replace(/\n+$/, ""));
  if (at === -1) return [own];
  const offset = (o) => at + source.slice(0, o).replace(/\r\n/g, "\n").length;
  return [own, { name: "blocklist.js", length: bundle.length, offset }];
}

/** Adds to `hit` the ids of the targets whose offset ran in one coverage script. */
function markExecuted(script, targets, hit) {
  const ranges = script.functions.flatMap((f) => f.ranges).sort((a, b) => a.startOffset - b.startOffset || b.endOffset - a.endOffset);
  const ran = new Array(targets.length).fill(false);
  for (const range of ranges) {
    let lo = 0;
    let hi = targets.length;
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      if (targets[mid].offset < range.startOffset) lo = mid + 1;
      else hi = mid;
    }
    // Ranges are outer-first, so the innermost one has the last word.
    for (let i = lo; i < targets.length && targets[i].offset < range.endOffset; i++) ran[i] = range.count > 0;
  }
  targets.forEach((t, i) => ran[i] && hit.add(t.id));
}

/**
 * Reads one coverage directory. `wanted` is [{ name, length, targets }] with
 * targets [{ id, offset }] sorted by offset. A script matches by its source
 * length plus its file name (require, or vm with a filename) or the vm default.
 */
function executedIds(dir, wanted) {
  const hit = new Set();
  if (!fs.existsSync(dir)) return hit;
  for (const name of fs.readdirSync(dir)) {
    let result;
    try {
      result = JSON.parse(fs.readFileSync(path.join(dir, name), "utf8")).result;
    } catch (e) {
      continue; // a process killed while writing
    }
    for (const script of result || []) {
      const whole = script.functions[0] && script.functions[0].ranges[0];
      if (!whole) continue;
      const url = script.url.replace(/%20/g, " ").replace(/\\/g, "/");
      for (const w of wanted) {
        if (whole.endOffset !== w.length) continue;
        if (url === w.name || url.endsWith(`/${w.name}`) || url.startsWith("evalmachine.")) markExecuted(script, w.targets, hit);
      }
    }
  }
  return hit;
}

module.exports = { mayExtract, scriptsFor, markExecuted, executedIds };
