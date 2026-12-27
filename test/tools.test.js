"use strict";

// Runs the full validator suite (tools/) as part of `node --test`, so dataset,
// locale, documentation, and asset problems fail CI just like a unit test.
const test = require("node:test");
const assert = require("node:assert/strict");

const { AUDITS, BROWSER_AUDITS, validateAll } = require("../tools/validate-all");

// ONE in-process run of every audit that needs no browser, shared by the tests
// below. This file used to run the suite three times over (here, in
// "each individual audit is runnable", and in test/validator-contract.test.js),
// and CI runs it again in the Validators step and in build.js's gate.
//
// What this still proves: every non-browser audit returns a well-formed reporter
// and the combined result has 0 errors. The three browser audits are excluded
// because they need dist/ and a real browser; they run in `npm run validate`,
// which the CI Validators step executes through .github/ci/run-validate.js.
// test/ci-workflow.test.js fails if that step is removed or made conditional.
const NON_BROWSER = AUDITS.filter((audit) => !BROWSER_AUDITS.includes(audit.name));
let shared;
const sharedRun = () => (shared = shared || validateAll({ quiet: true, audits: NON_BROWSER }));

test("the browser audits are exactly the three that drive a real browser", () => {
  assert.equal(AUDITS.length - NON_BROWSER.length, BROWSER_AUDITS.length, "every named browser audit must exist in AUDITS");
  assert.ok(NON_BROWSER.length >= 12, `expected the full non-browser audit set, got ${NON_BROWSER.length}`);
});

test("validate-all passes with no errors (every audit that needs no browser)", async () => {
  const result = await sharedRun();
  const failing = result.reporters
    .filter((r) => !r.ok)
    .map((r) => `${r.name}: ${r.errors.join("; ")}`)
    .join("\n");
  assert.equal(result.errors, 0, `validators reported errors:\n${failing}`);
});

test("every audit in validate-all is callable and returns a well-formed reporter", async () => {
  const result = await sharedRun();
  assert.equal(result.reporters.length, NON_BROWSER.length);

  NON_BROWSER.forEach((audit, i) => {
    assert.equal(typeof audit, "function", "every entry must be callable");
    const reporter = result.reporters[i];
    assert.ok(Array.isArray(reporter.errors), `${audit.name} must report errors as an array`);
    assert.ok(Array.isArray(reporter.warnings), `${audit.name} must report warnings as an array`);
    assert.equal(typeof reporter.ok, "boolean", `${audit.name} must report ok`);
    assert.equal(typeof reporter.name, "string", `${audit.name} must name itself`);
  });
});

// Both docs stated the Firefox event page loads `["blocklist.js",
// "background.js"]`. It has loaded `fitshield-core.js` between the two since the
// shared decision layer was split out — background.js references the
// FitShieldCore global, so a Firefox build with the documented two-entry list
// would throw at registration and block NOTHING. The docs are what a
// contributor reads before touching the manifest derivation, and PRODUCT_AUDIT
// listed it as a "hard contract ... must not be broken silently", which is
// exactly what the wrong value invited.
//
// tools/extension-audit.js already pins the BEHAVIOUR against
// build.BACKGROUND_SCRIPTS. This pins the PROSE against the same constant, so
// the docs cannot drift from it again — which is the failure that actually
// happened.
test("the docs state the real Firefox background.scripts value", () => {
  const fs = require("node:fs");
  const path = require("node:path");
  const build = require("../build.js");
  const ROOT = path.join(__dirname, "..");

  // Guard the guard: if the constant were ever emptied these assertions would
  // pass vacuously against any prose at all.
  assert.ok(build.BACKGROUND_SCRIPTS.length >= 3, "the engine bundle, the core, and the worker");
  assert.equal(
    build.BACKGROUND_SCRIPTS[build.BACKGROUND_SCRIPTS.length - 1],
    "background.js",
    "background.js loads last — it needs the globals the others define"
  );

  // Every script must be named, and the docs must not print a list that omits
  // one. Both spellings the two files use are accepted; the ordering claim is
  // covered by extension-audit.js and test/block-page.test.js.
  const spellings = [
    build.BACKGROUND_SCRIPTS.map((s) => `"${s}"`).join(", "),
    build.BACKGROUND_SCRIPTS.map((s) => `"${s}"`).join(",")
  ];

  for (const doc of ["docs/EXTENSION.md", "docs/history/PRODUCT_AUDIT.md"]) {
    const text = fs.readFileSync(path.join(ROOT, doc), "utf8");

    assert.ok(
      /background\.scripts/.test(text),
      `${doc} no longer mentions background.scripts — this check has gone vacuous`
    );
    assert.ok(
      spellings.some((list) => text.includes(list)),
      `${doc} does not state the real background.scripts value (${spellings[0]})`
    );

    // And it must not still carry the stale two-entry list.
    assert.ok(
      !/"blocklist\.js"\s*,\s*"background\.js"/.test(text),
      `${doc} still documents the old two-entry background.scripts list`
    );
  }
});

// A raw control byte in a source file makes grep and ripgrep classify it as
// BINARY and skip it silently. Two test files carried literal NUL bytes inside
// string and regex literals (hostile-input fixtures written as raw bytes rather
// than as escapes), and the cost was not hypothetical: a repo-wide dead-code
// audit run in this project reported those two files as unsearchable and had to
// be re-run with `grep -a`, which changed four of its conclusions. A symbol used
// only inside an unsearchable file looks dead to every tool anyone will reach
// for.
//
// `"\u0000"` and a raw NUL are the same string at runtime, so the escaped form
// costs nothing and keeps the file greppable, diffable, and safe to paste.
test("no source file contains raw control bytes", () => {
  const fs = require("node:fs");
  const path = require("node:path");
  const ROOT = path.join(__dirname, "..");

  // Tab (0x09), LF (0x0a) and CR (0x0d) are legitimate whitespace.
  const isRawControl = (byte) => byte < 0x20 && byte !== 0x09 && byte !== 0x0a && byte !== 0x0d;

  const dirs = ["test", "tools", "tools/lib", "extension", "FS Engine"];
  const offenders = [];

  for (const dir of dirs) {
    const full = path.join(ROOT, dir);
    if (!fs.existsSync(full)) continue;

    for (const name of fs.readdirSync(full)) {
      if (!/\.(js|json|html)$/.test(name)) continue;

      const file = path.join(full, name);
      if (!fs.statSync(file).isFile()) continue;

      const buf = fs.readFileSync(file);
      const found = [];
      for (let i = 0; i < buf.length; i++) {
        if (isRawControl(buf[i])) {
          const line = buf.subarray(0, i).toString("utf8").split("\n").length;
          found.push(`0x${buf[i].toString(16).padStart(2, "0")} at line ${line}`);
        }
      }
      if (found.length) {
        offenders.push(`${dir}/${name}: ${found.slice(0, 5).join(", ")}`);
      }
    }
  }

  assert.deepEqual(
    offenders,
    [],
    `raw control bytes make these files invisible to grep/ripgrep — write them as \\uXXXX escapes instead:\n  ${offenders.join("\n  ")}`
  );
});

// tools/README.md is the map a new contributor reads before touching anything
// here. It had drifted badly — 14 of 24 tools were missing and it pointed at
// three files that do not exist — which is worse than no map, because the
// missing tools are the ones nobody knows to run. Keep it honest mechanically.
test("tools/README.md documents every tool and cites only real commands", () => {
  const fs = require("node:fs");
  const path = require("node:path");
  const ROOT = path.join(__dirname, "..");

  const readme = fs.readFileSync(path.join(ROOT, "tools", "README.md"), "utf8");
  const scripts = Object.keys(JSON.parse(fs.readFileSync(path.join(ROOT, "package.json"), "utf8")).scripts);
  const tools = fs.readdirSync(path.join(ROOT, "tools")).filter((f) => f.endsWith(".js"));

  const undocumented = tools.filter((tool) => !readme.includes(tool));
  assert.deepEqual(undocumented, [], `tools missing from tools/README.md: ${undocumented.join(", ")}`);

  const citedCommands = [...new Set((readme.match(/npm run [a-z:0-9-]+/g) || []).map((s) => s.slice(8)))];
  const unreal = citedCommands.filter((name) => !scripts.includes(name));
  assert.deepEqual(unreal, [], `tools/README.md cites npm scripts that do not exist: ${unreal.join(", ")}`);

  const citedFiles = [...new Set((readme.match(/`([a-z0-9.-]+\.js)`/g) || []).map((s) => s.replace(/`/g, "")))];
  const ghosts = citedFiles.filter(
    (file) =>
      !tools.includes(file) &&
      !fs.existsSync(path.join(ROOT, file)) &&
      !fs.existsSync(path.join(ROOT, "tools", "lib", file))
  );
  assert.deepEqual(ghosts, [], `tools/README.md cites files that do not exist: ${ghosts.join(", ")}`);
});


// `npm test` is tools/run-tests.js: the same node --test run, with a TAP record
// kept on disk so an intermittent failure survives the console. These tests
// drive the recording against temporary directories and real child processes,
// because what must not regress is what lands on disk.
test("the failure history keeps the newest ten records and the TAP of each failed run", (t) => {
  const fs = require("node:fs");
  const os = require("node:os");
  const path = require("node:path");
  const history = require("../tools/lib/failure-history");

  assert.equal(history.stamp(new Date("2026-12-23T14:05:09.123Z")), "2026-12-23T14-05-09-123Z");
  assert.equal(history.hasFailure("TAP version 13\n1..1\nok 1 - a\n"), false);
  assert.equal(history.hasFailure("TAP version 13\n# Subtest: s\n    not ok 1 - nested\n"), true, "nested failures count");
  assert.equal(history.hasFailure("ok 1 - fine\nnot ok 2 - broke\n"), true);

  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "fs-history-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const tap = "TAP version 13\nnot ok 1 - flaky\n";
  fs.writeFileSync(path.join(dir, history.LAST_FILE), tap);

  // A passing run is not archived, even when its TAP is the only evidence.
  fs.writeFileSync(path.join(dir, history.LAST_FILE), "TAP version 13\nok 1 - fine\n");
  const passing = history.recordRun({ dir, exitCode: 0, now: new Date("2026-01-01T00:00:00Z") });
  fs.writeFileSync(path.join(dir, history.LAST_FILE), tap);
  assert.equal(passing.failed, false);
  assert.equal(passing.archived, null);
  assert.deepEqual(history.listFailed(dir), []);

  // A run whose TAP reports a failure is archived byte for byte under a UTC stamp.
  const failing = history.recordRun({ dir, exitCode: 1, now: new Date("2026-12-23T14:05:09.123Z") });
  assert.equal(failing.failed, true);
  assert.equal(path.basename(failing.archived), "failed-2026-12-23T14-05-09-123Z.tap");
  assert.equal(fs.readFileSync(failing.archived, "utf8"), tap);

  // A non-zero exit with no TAP at all has nothing to copy, and says so.
  fs.rmSync(path.join(dir, history.LAST_FILE));
  const crashed = history.recordRun({ dir, exitCode: 7, now: new Date("2026-12-23T14:06:00Z") });
  assert.equal(crashed.failed, true);
  assert.equal(crashed.archived, null);

  // Twelve failed runs, then pruning: exactly the newest ten remain, and files
  // that are not failure records are never touched.
  const pruneDir = fs.mkdtempSync(path.join(os.tmpdir(), "fs-prune-"));
  t.after(() => fs.rmSync(pruneDir, { recursive: true, force: true }));
  fs.writeFileSync(path.join(pruneDir, history.LAST_FILE), tap);
  fs.writeFileSync(path.join(pruneDir, "unrelated.txt"), "keep me");
  for (let i = 0; i < 12; i++) {
    const when = new Date(Date.UTC(2026, 0, 1, 0, i));
    history.recordRun({ dir: pruneDir, exitCode: 1, now: when, keep: 100 });
  }
  assert.equal(history.listFailed(pruneDir).length, 12);
  const removed = history.prune(pruneDir);
  const remaining = history.listFailed(pruneDir);
  assert.equal(removed.length, 2, "two oldest removed");
  assert.equal(remaining.length, 10, "newest ten kept");
  assert.equal(remaining[0], "failed-2026-01-01T00-11-00-000Z.tap", "newest first");
  assert.equal(remaining[9], "failed-2026-01-01T00-02-00-000Z.tap", "tenth newest is the oldest kept");
  assert.ok(fs.existsSync(path.join(pruneDir, "unrelated.txt")));
  assert.ok(fs.existsSync(path.join(pruneDir, history.LAST_FILE)));
});

test("npm test writes last.tap, keeps the console reporter, and passes the exit status through", () => {
  const fs = require("node:fs");
  const os = require("node:os");
  const path = require("node:path");
  const { spawnSync } = require("node:child_process");
  const history = require("../tools/lib/failure-history");
  const ROOT = path.join(__dirname, "..");
  const work = fs.mkdtempSync(path.join(os.tmpdir(), "fs-runner-"));
  try {
    const passing = path.join(work, "pass.test.js");
    const failing = path.join(work, "fail.test.js");
    fs.writeFileSync(passing, "const { test } = require('node:test');\ntest('fine', () => {});\n");
    fs.writeFileSync(failing, "const { test } = require('node:test');\ntest('broke', () => { throw new Error('x'); });\n");
    const results = path.join(work, "results");
    // Run under node --test, as the suite is, so NODE_TEST_CONTEXT is set and the
    // runner must still write the file itself.
    const env = { ...process.env, FS_TEST_RESULTS_DIR: results };
    const runner = path.join(ROOT, "tools", "run-tests.js");

    const ok = spawnSync(process.execPath, [runner, passing], { cwd: ROOT, env, encoding: "utf8" });
    assert.equal(ok.status, 0, ok.stderr);
    assert.match(fs.readFileSync(path.join(results, "last.tap"), "utf8"), /^ok 1 - fine/m);
    assert.match(ok.stdout, /pass\s+1\b/, "the spec reporter still writes the console summary");
    assert.deepEqual(history.listFailed(results), []);

    const bad = spawnSync(process.execPath, [runner, failing], { cwd: ROOT, env, encoding: "utf8" });
    assert.equal(bad.status, 1, "the child's exit status is the wrapper's");
    assert.match(fs.readFileSync(path.join(results, "last.tap"), "utf8"), /^not ok 1 - broke/m);
    const archived = history.listFailed(results);
    assert.equal(archived.length, 1, "a failing run is archived");
    assert.match(bad.stderr, /failure recorded at .*failed-.*\.tap/);
    assert.equal(
      fs.readFileSync(path.join(results, archived[0]), "utf8"),
      fs.readFileSync(path.join(results, "last.tap"), "utf8"),
      "the archive is the TAP of the failing run"
    );
  } finally {
    fs.rmSync(work, { recursive: true, force: true });
  }
});

test("the console output is the reporter plain node --test prints, so the CI log does not change", () => {
  const fs = require("node:fs");
  const os = require("node:os");
  const path = require("node:path");
  const { spawnSync } = require("node:child_process");
  const ROOT = path.join(__dirname, "..");
  const work = fs.mkdtempSync(path.join(os.tmpdir(), "fs-console-"));
  try {
    const fixture = path.join(work, "console.test.js");
    fs.writeFileSync(fixture, "const { test } = require('node:test');\ntest('one', () => {});\ntest('two', () => { throw new Error('two'); });\n");
    const env = { ...process.env, FS_TEST_RESULTS_DIR: path.join(work, "results") };
    // Both children must see a non-TTY stdout, as CI does, and neither may inherit
    // the reporter channel of this very test run.
    delete env.NODE_TEST_CONTEXT;
    const plain = spawnSync(process.execPath, ["--test", fixture], { cwd: ROOT, env, encoding: "utf8" });
    const wrapped = spawnSync(process.execPath, [path.join(ROOT, "tools", "run-tests.js"), fixture], { cwd: ROOT, env, encoding: "utf8" });
    // Durations and counts vary run to run; the shape of the log must not.
    const shape = (text) => text.replace(/\d+(\.\d+)?/g, "N");
    assert.equal(shape(wrapped.stdout), shape(plain.stdout));
    assert.equal(wrapped.status, plain.status);
  } finally {
    fs.rmSync(work, { recursive: true, force: true });
  }
});

// ---- per-file duration summary printed by `npm test` (tools/run-tests.js) ----
{
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
  const reporter = require("../tools/lib/file-durations-reporter.js");
  const { slowestFiles } = require("../tools/run-tests.js");

  function tmpFile(body) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "fs-durations-"));
    const file = path.join(dir, "d.json");
    if (body !== undefined) fs.writeFileSync(file, body);
    return { dir, file };
  }

  test("slowestFiles lists the slowest first, ties by path, capped at the count", () => {
    const files = {};
    for (let i = 0; i < 20; i++) files[`test/f${String(i).padStart(2, "0")}.test.js`] = i * 10;
    files["test/a-tie.test.js"] = 190;
    const { dir, file } = tmpFile(JSON.stringify({ files }));
    try {
      const rows = slowestFiles(file);
      assert.equal(rows.length, 15);
      assert.match(rows[0], /^\s*190 ms  test\/a-tie\.test\.js$/);
      assert.match(rows[1], /^\s*190 ms  test\/f19\.test\.js$/);
      assert.match(rows[14], /60 ms  test\/f06\.test\.js$/);
      assert.deepEqual(slowestFiles(file), rows, "output must be deterministic");
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  test("slowestFiles is empty for a missing or malformed record", () => {
    const missing = tmpFile();
    const bad = tmpFile("not json");
    try {
      assert.deepEqual(slowestFiles(missing.file), []);
      assert.deepEqual(slowestFiles(bad.file), []);
    } finally {
      fs.rmSync(missing.dir, { recursive: true, force: true });
      fs.rmSync(bad.dir, { recursive: true, force: true });
    }
  });

  test("the reporter sums top-level test durations per file and ignores nested ones", async () => {
    const root = path.join(__dirname, "..");
    const at = (name) => path.join(root, name);
    async function* events() {
      yield { type: "test:pass", data: { nesting: 0, file: at("test/a.test.js"), details: { duration_ms: 10.4 } } };
      yield { type: "test:fail", data: { nesting: 0, file: at("test/a.test.js"), details: { duration_ms: 5 } } };
      yield { type: "test:pass", data: { nesting: 1, file: at("test/a.test.js"), details: { duration_ms: 999 } } };
      yield { type: "test:pass", data: { nesting: 0, file: at("test/b.test.js"), details: {} } };
      yield { type: "test:start", data: { nesting: 0, file: at("test/c.test.js") } };
    }
    let out = "";
    for await (const chunk of reporter(events())) out += chunk;
    const { files } = JSON.parse(out);
    assert.deepEqual(Object.keys(files).sort(), ["test/a.test.js", "test/b.test.js"]);
    assert.equal(Math.round(files["test/a.test.js"] * 10) / 10, 15.4);
    assert.equal(files["test/b.test.js"], 0);
  });
}
