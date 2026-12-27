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
const KINDS = ["SCHED_PARSE", "SCHED_WINDOW", "SCHED_WINDOW_AT", "TZ_RULES", "SETTINGS_TIME", "CLAMP_INT", "PASS_EVAL", "PASS_APPEND", "PASS_REQUEST"];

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
    // TZ_RULES is one tzdata fingerprint per SCHED_WINDOW_AT zone, not a case list.
    if (kind !== "TZ_RULES") assert.ok(counts[kind] >= 100, `${kind} has real coverage (${counts[kind]})`);
  });
  assert.deepEqual(Object.keys(counts).sort(), KINDS.slice().sort(), "no kind the Kotlin side does not replay");
});

test("every SCHED_WINDOW_AT zone has a well-formed TZ_RULES fingerprint", () => {
  const rows = fs.readFileSync(FIXTURE, "utf8").split("\n").filter((l) => !l.startsWith("#") && l);
  const atZones = new Set(rows.filter((l) => l.startsWith("SCHED_WINDOW_AT\t")).map((l) => l.split("\t")[1]));
  const rules = rows.filter((l) => l.startsWith("TZ_RULES\t")).map((l) => l.split("\t"));
  assert.deepEqual(rules.map((f) => f[1]).sort(), [...atZones].sort(), "one fingerprint per AT zone");
  rules.forEach((f) => {
    assert.equal(f.length, 6, `${f[1]} has six fields`);
    assert.match(f[2], /^\d{4}[a-z]$|^unknown$/, `${f[1]} tz version`);
    assert.ok(Number(f[3]) < Number(f[4]), "scan window ordered");
    if (f[5] === "-") return;
    let last = Number(f[3]);
    f[5].split(",").forEach((t) => {
      const [at, before, after] = t.split(":").map(Number);
      assert.ok(Number.isInteger(at) && at > last && at < Number(f[4]), `${f[1]} transition inside the window, ascending`);
      assert.ok(Number.isInteger(before) && Number.isInteger(after) && before !== after, `${f[1]} offsets differ`);
      last = at;
    });
  });
  // Asia/Kolkata never changes; a New York year has exactly the two US transitions.
  assert.equal(rules.find((f) => f[1] === "Asia/Kolkata")[5], "-");
  assert.equal(rules.find((f) => f[1] === "America/New_York")[5].split(",").length, 2);
});

test("the Kotlin side replays every kind from the classpath resource, and :logic packages it", () => {
  const kt = fs.readFileSync(path.join(ROOT, "android", "logic", "src", "main", "kotlin", "com", "usha", "fitshield", "LogicTests.kt"), "utf8");
  assert.match(kt, /getResourceAsStream\("parity-cases\.txt"\)/);
  KINDS.filter((k) => k !== "TZ_RULES").forEach((kind) => assert.match(kt, new RegExp(`replay\\("${kind}"`), `${kind} replayed`));
  assert.match(kt, /cases\["TZ_RULES"\]/, "TZ_RULES fingerprints compared against the JVM's tzdb");
  assert.match(kt, /parityTests\(\)\s*\n\s*println\("1\.\./, "parityTests runs from main");
  const gradle = fs.readFileSync(path.join(ROOT, "android", "logic", "build.gradle"), "utf8");
  assert.doesNotMatch(gradle, /resources\.exclude|sourceSets\.main\.resources\.srcDirs\s*=\s*\[\s*\]/, "resources not excluded");
});
