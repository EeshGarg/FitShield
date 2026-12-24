"use strict";
/*
 * The cross-engine parity fixture (android/logic/src/main/resources/parity-cases.txt)
 * holds the JS engine's answers for the Kotlin side to replay. This test keeps it
 * honest from the JS side: it must equal what the engine says today, so editing
 * the engine without regenerating fails here, and the Kotlin replay on CI then
 * compares Kotlin against the current engine, never against a stale copy.
 */
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { spawnSync } = require("node:child_process");

const ROOT = path.join(__dirname, "..");
const FIXTURE = path.join(ROOT, "android", "logic", "src", "main", "resources", "parity-cases.txt");
const KINDS = ["SCHED_PARSE", "SCHED_WINDOW", "SCHED_WINDOW_AT", "SETTINGS_TIME", "CLAMP_INT", "PASS_EVAL", "PASS_APPEND", "PASS_REQUEST"];

test("the committed fixture equals the JS engine's answers (gen-logic-parity --check)", () => {
  const r = spawnSync(process.execPath, [path.join(ROOT, "tools", "gen-logic-parity.js"), "--check"], { encoding: "utf8" });
  assert.equal(r.status, 0, r.stderr + r.stdout);
});

test("the fixture is LF text, deterministic, and its header counts match its body", () => {
  const text = fs.readFileSync(FIXTURE, "utf8");
  assert.ok(!text.includes("\r"), "LF only");
  const lines = text.split("\n").filter(Boolean);
  const counts = {};
  lines.filter((l) => !l.startsWith("#")).forEach((l) => { const k = l.split("\t")[0]; counts[k] = (counts[k] || 0) + 1; });
  KINDS.forEach((kind) => {
    const header = lines.find((l) => l.startsWith(`# count ${kind} `));
    assert.ok(header, `header count for ${kind}`);
    assert.equal(Number(header.split(" ")[3]), counts[kind], `${kind} header matches body`);
    assert.ok(counts[kind] >= 100, `${kind} has real coverage (${counts[kind]})`);
  });
  assert.deepEqual(Object.keys(counts).sort(), KINDS.slice().sort(), "no kind the Kotlin side does not replay");
});

test("the Kotlin side replays every kind from the classpath resource, and :logic packages it", () => {
  const kt = fs.readFileSync(path.join(ROOT, "android", "logic", "src", "main", "kotlin", "com", "usha", "fitshield", "LogicTests.kt"), "utf8");
  assert.match(kt, /getResourceAsStream\("parity-cases\.txt"\)/);
  KINDS.forEach((kind) => assert.match(kt, new RegExp(`replay\\("${kind}"\\)`), `${kind} replayed`));
  assert.match(kt, /parityTests\(\)\s*\n\s*println\("1\.\./, "parityTests runs from main");
  const gradle = fs.readFileSync(path.join(ROOT, "android", "logic", "build.gradle"), "utf8");
  assert.doesNotMatch(gradle, /resources\.exclude|sourceSets\.main\.resources\.srcDirs\s*=\s*\[\s*\]/, "resources not excluded");
});
