"use strict";

// Tests run concurrently (tools/run-tests.js passes every file to one
// `node --test`), so a test that writes a tracked file, even temporarily,
// corrupts what a neighbouring file reads. This file holds the cheap static
// half of that guard (the behavioural half is the before/after tracked-file
// hash in tools/run-tests.js) and the guard's own behaviour.
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const os = require("os");
const path = require("path");
const { spawnSync } = require("child_process");

const guard = require("../tools/lib/tree-guard");

const ROOT = path.join(__dirname, "..");
const WRITERS =
  /\bfs\.(writeFileSync|appendFileSync|renameSync|rmSync|unlinkSync|copyFileSync|cpSync|mkdirSync|truncateSync|rmdirSync)\(/;
// A first argument that names a repository location rather than a temp dir.
const REPO_TARGET = /\b(MANIFEST_FILE|MANIFEST_PATH|DATA_DIR|EXT_DIR|EXTENSION_DIR|REPO_ROOT|ROOT)\b|__dirname|["'`]\.\.[\\/]/;
// dist/ is a build output (untracked) that the build-gate suite deliberately
// parks and restores; nothing else may write there.
const ALLOWED = new Set(["test/build-gate.test.js"]);

function testFiles(dir) {
  return fs.readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) return testFiles(full);
    return entry.name.endsWith(".js") ? [full] : [];
  });
}

test("no test writes, renames or deletes a path inside the repository", () => {
  const offenders = [];
  for (const file of testFiles(__dirname)) {
    const rel = path.relative(ROOT, file).split(path.sep).join("/");
    if (ALLOWED.has(rel) || rel === "test/test-isolation.test.js") continue;
    fs.readFileSync(file, "utf8")
      .split(/\r?\n/)
      .forEach((line, i) => {
        const match = WRITERS.exec(line);
        if (!match) return;
        const args = line.slice(match.index + match[0].length);
        if (REPO_TARGET.test(args) && !/tmp|stage|probe|os\.tmpdir/i.test(args)) {
          offenders.push(`${rel}:${i + 1}: ${line.trim()}`);
        }
      });
  }
  assert.deepEqual(offenders, [], `tests must use a temp dir or inject input:\n${offenders.join("\n")}`);
});

test("tree-guard reports a tracked file that changed, appeared or vanished", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "fs-treeguard-"));
  try {
    const git = (...args) => spawnSync("git", args, { cwd: dir, encoding: "utf8" });
    git("init", "-q");
    fs.writeFileSync(path.join(dir, "a.txt"), "one");
    fs.writeFileSync(path.join(dir, "b.txt"), "two");
    git("add", "a.txt", "b.txt");

    const before = guard.snapshot(dir);
    assert.ok(before, "git must be available to snapshot");
    assert.deepEqual(guard.diff(before, guard.snapshot(dir)), [], "an untouched tree reports nothing");

    fs.writeFileSync(path.join(dir, "a.txt"), "changed");
    fs.rmSync(path.join(dir, "b.txt"));
    assert.deepEqual(guard.diff(before, guard.snapshot(dir)), ["a.txt", "b.txt"]);

    // A temporary mutation that is restored is invisible to the guard, which is
    // why the static check above exists as well.
    fs.writeFileSync(path.join(dir, "a.txt"), "one");
    fs.writeFileSync(path.join(dir, "b.txt"), "two");
    assert.deepEqual(guard.diff(before, guard.snapshot(dir)), []);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// A test file must not read another test file's (or a helper's) source to
// borrow code from it: slicing text between markers breaks silently when the
// donor is restructured and hides the shared code from review. Shared builders
// live in test/helpers/ as modules, and every consumer require()s them.
const SOURCE_BORROW =
  /\b(?:readFileSync|readFile)\s*\([^)]*(?:__dirname\s*,\s*["'`][^"'`]*\.test\.js["'`]|["'`]helpers["'`]|test[\\/]helpers[\\/])/;
const BORROWED_PATH = /__dirname\s*,\s*["'`](?:[^"'`]*\.test\.js|helpers)["'`]/;

// Tests that read test or helper sources to ANALYSE them, never to borrow code.
// Named, each with its reason; the next test proves they really do not extract.
const ANALYSIS_TESTS = {
  "test/affected-tests.test.js": "reads test sources to verify the selector's require-graph analysis; extracts no code"
};
const EXTRACTION = /\bvm\.|new Function|\beval\(|\.slice\(/;

test("the source-reading allowlist is explicit, justified and extracts nothing", () => {
  for (const [rel, reason] of Object.entries(ANALYSIS_TESTS)) {
    assert.ok(reason.trim().length > 10, `${rel} needs a reason`);
    const lines = fs.readFileSync(path.join(ROOT, rel), "utf8").split(/\r?\n/);
    const hits = lines.map((l, i) => (EXTRACTION.test(l) ? `${rel}:${i + 1}: ${l.trim()}` : null)).filter(Boolean);
    assert.deepEqual(hits, [], `${rel} is allowlisted as analysis-only but evals, vm-runs or slices`);
  }
});

test("no test file reads another test file's or a helper's source to extract code", () => {
  const offenders = [];
  for (const file of testFiles(__dirname)) {
    const rel = path.relative(ROOT, file).split(path.sep).join("/");
    if (rel === "test/test-isolation.test.js" || ANALYSIS_TESTS[rel]) continue;
    fs.readFileSync(file, "utf8")
      .split(/\r?\n/)
      .forEach((line, i) => {
        if (SOURCE_BORROW.test(line) || BORROWED_PATH.test(line)) offenders.push(`${rel}:${i + 1}: ${line.trim()}`);
      });
  }
  assert.deepEqual(offenders, [], `move the shared code into a test/helpers/ module and require() it:\n${offenders.join("\n")}`);
});

test("the source-borrowing lint recognises the patterns it exists to stop", () => {
  const bad = [
    'const src = fs.readFileSync(path.join(__dirname, "settings-blocklist.test.js"), "utf8");',
    'const HARNESS = path.join(__dirname, "helpers", "background-harness.js");',
    'fs.readFileSync(path.join(__dirname, "helpers", "x.js"), "utf8")'
  ];
  const good = [
    'const { loadBackground } = require("./helpers/background-harness.js");',
    'const text = fs.readFileSync(path.join(__dirname, "..", "extension", "popup.js"), "utf8");',
    'const f = path.join(work, "pass.test.js");'
  ];
  bad.forEach((l) => assert.ok(SOURCE_BORROW.test(l) || BORROWED_PATH.test(l), l));
  good.forEach((l) => assert.ok(!(SOURCE_BORROW.test(l) || BORROWED_PATH.test(l)), l));
});
