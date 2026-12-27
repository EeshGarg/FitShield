"use strict";

// tools/affected-tests.js picks the test files a change could affect. These
// cases are the real misses a hand selection produced, run against the real
// test sources with a synthetic changed-file list (no git call).
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const path = require("path");
const os = require("os");

const { select, parseArgs, CORE } = require("../tools/affected-tests");

const pick = (changed) => select({ changed }).files;

test("a settings.js change selects the tests that walk the shipped tree", () => {
  const files = pick(["extension/settings.js"]);
  for (const n of [1, 2, 3, 4]) {
    assert.ok(files.some((f) => f.startsWith(`test/security-verification-${n}-`)), `security-verification part ${n} walks extension/** for message senders`);
  }
  assert.ok(files.includes("test/security.test.js"), "reads build.FILES");
});

test("a background.js change selects the storage-key allowlist and budget tests", () => {
  const files = pick(["extension/background.js"]);
  assert.ok(files.includes("test/property-longrun-weeks.test.js"), "loads background through the harness helper");
  assert.ok(files.includes("test/property-longrun-clock-and-restart.test.js"), "loads background through the harness helper");
  assert.ok(files.includes("test/performance-budgets.test.js"));
});

test("a helper change selects every test that requires it, transitively", () => {
  // test/helpers/settings-dom.js is not in this tree, so every helper that
  // exists is checked against the tests that require it.
  let checked = 0;
  for (const helper of fs.readdirSync(path.join(__dirname, "helpers")).filter((n) => n.endsWith(".js"))) {
    const stem = helper.replace(/\.js$/, "");
    const files = pick([`test/helpers/${helper}`]);
    const needle = new RegExp("require\\(\\s*[\"']\\./helpers/" + stem + "(\\.js)?[\"']\\s*\\)");
    for (const n of fs.readdirSync(__dirname).filter((f) => f.endsWith(".test.js"))) {
      if (!needle.test(fs.readFileSync(path.join(__dirname, n), "utf8"))) continue;
      assert.ok(files.includes(`test/${n}`), `${n} requires ${helper}`);
      checked++;
    }
  }
  assert.ok(checked > 0, "fixture: some test requires a helper");

  // Transitive: a test that only loads the harness is selected when what the harness loads changes.
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "fs-affected-"));
  try {
    fs.mkdirSync(path.join(tmp, "test", "helpers"), { recursive: true });
    fs.writeFileSync(path.join(tmp, "test", "helpers", "inner.js"), "module.exports = 1;\n");
    fs.writeFileSync(path.join(tmp, "test", "helpers", "outer.js"), 'module.exports = require("./inner");\n');
    fs.writeFileSync(path.join(tmp, "test", "a.test.js"), 'require("./helpers/outer");\n');
    fs.writeFileSync(path.join(tmp, "test", "b.test.js"), "// unrelated\n");
    const got = select({ changed: ["test/helpers/inner.js"], root: tmp }).files;
    assert.deepEqual(got, ["test/a.test.js"]);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("a locale change selects the locale tests and accessibility", () => {
  const files = pick(["extension/_locales/fr/messages.json"]);
  for (const n of ["locales", "locales-parity", "accessibility"]) assert.ok(files.includes(`test/${n}.test.js`), n);
});

test("the core set always runs, even for a change nothing references", () => {
  const files = pick(["docs/NO-SUCH-DOC-xyz.md"]);
  for (const c of CORE) assert.ok(files.includes(c), c);
});

test("a changed test file selects itself and says why", () => {
  const r = select({ changed: ["test/schedule.test.js"] });
  assert.ok(r.files.includes("test/schedule.test.js"));
  assert.ok(r.reasons.get("test/schedule.test.js").some((x) => x.startsWith("(d)")));
});

test("a docs-only change selects far fewer tests than a worker change", () => {
  assert.ok(pick(["docs/NO-SUCH-DOC-xyz.md"]).length < pick(["extension/background.js"]).length);
});

test("an unscanned directory is not credited as a whole-tree scan", () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "fs-affected-"));
  try {
    fs.mkdirSync(path.join(tmp, "test"), { recursive: true });
    fs.writeFileSync(
      path.join(tmp, "test", "loc.test.js"),
      'const path = require("path"); const fs = require("fs");\nfs.readdirSync(path.join(__dirname, "..", "extension", "_locales"));\n'
    );
    assert.deepEqual(select({ changed: ["extension/background.js"], root: tmp }).files, []);
    assert.deepEqual(select({ changed: ["extension/_locales/fr/messages.json"], root: tmp }).files, ["test/loc.test.js"]);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("argument parsing", () => {
  assert.deepEqual(parseArgs([]), { base: "origin/main", mode: "list", explain: false });
  assert.deepEqual(parseArgs(["--base", "x", "--run", "--explain"]), { base: "x", mode: "run", explain: true });
  assert.throws(() => parseArgs(["--nope"]));
});
