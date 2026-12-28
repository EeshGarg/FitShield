"use strict";

// tools/mutation-test.js on a source snapshot with no .git: what travels into the
// temporary copy, and what happens when a file cannot be copied. The failure is
// injected through the copy function, so it behaves the same on every platform.
const test = require("node:test");
const assert = require("node:assert/strict");
const { spawnSync } = require("child_process");
const fs = require("fs");
const os = require("os");
const path = require("path");

const tool = require("../tools/mutation-test");
const pool = require("../tools/lib/mutation-pool");
const { parseIgnore, isIgnored } = require("../tools/lib/snapshot-files");

const LOCKED = "held.lock";
const FILES = {
  ".gitignore": "# comment\nscratch/\n*.log\n/private-notes/\n.tool/*\n!.tool/shared/\n",
  "lib.js": "module.exports = (age) => age >= 18;\n",
  "test/lib.test.js":
    'const test = require("node:test");\nconst assert = require("node:assert");\ntest("adult", () => assert.strictEqual(require("../lib")(18), true));\n',
  "docs/note.md": "kept\n",
  [LOCKED]: "busy\n",
  "debug.log": "ignored\n",
  "scratch/big.bin": "ignored\n",
  "deep/scratch/x.txt": "ignored\n",
  "private-notes/a.txt": "ignored\n",
  ".tool/settings.json": "ignored\n",
  ".tool/shared/role.md": "kept\n",
  "node_modules/dep/index.js": "ignored\n",
  "site/page.html": "private even without a rule\n"
};
const KEPT = [".gitignore", ".tool/shared/role.md", "docs/note.md", LOCKED, "lib.js", "test/lib.test.js"];

async function withSnapshot(body) {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), "fs-nogit-"));
  const root = path.join(base, "snapshot");
  try {
    for (const [rel, text] of Object.entries(FILES)) {
      fs.mkdirSync(path.dirname(path.join(root, rel)), { recursive: true });
      fs.writeFileSync(path.join(root, rel), text);
    }
    await body(root, path.join(base, "copy"));
  } finally {
    fs.rmSync(base, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
}

const list = (dir) =>
  fs.readdirSync(dir, { recursive: true, withFileTypes: true })
    .filter((e) => e.isFile())
    .map((e) => path.relative(dir, path.join(e.parentPath || e.path, e.name)).replace(/\\/g, "/"))
    .filter((f) => !f.startsWith(".git/"))
    .sort();

/** A copy function for which the named files are held open by another process. */
const holding = (code, ...rels) => (from, to) => {
  if (rels.some((rel) => from.endsWith(path.join(...rel.split("/"))))) {
    fs.writeFileSync(to, "partial");
    throw Object.assign(new Error(`${code}: resource busy or locked, copyfile '${from}'`), { code });
  }
  fs.copyFileSync(from, to);
};

test("without git, only files that .gitignore does not exclude are copied", async () => {
  await withSnapshot(async (root, copy) => {
    const skipped = tool.makeTemplate(root, copy, { log: assert.fail });
    assert.deepEqual(skipped, []);
    assert.deepEqual(list(copy), [...KEPT].sort());
    const tracked = spawnSync("git", ["ls-files", "-z"], { cwd: copy, env: pool.childEnv(os.tmpdir()), encoding: "utf8" });
    assert.equal(tracked.status, 0, "the copy has a repository of its own");
    assert.deepEqual(tracked.stdout.split("\0").filter(Boolean).sort(), [...KEPT].sort());
  });
});

test("a file that cannot be copied is skipped with one warning naming it", async () => {
  for (const code of ["EBUSY", "EPERM", "EACCES"]) {
    await withSnapshot(async (root, copy) => {
      const warnings = [];
      const skipped = tool.makeTemplate(root, copy, { log: (s) => warnings.push(s), copyFile: holding(code, LOCKED) });
      assert.deepEqual(skipped, [{ rel: LOCKED, code }]);
      assert.equal(warnings.length, 1);
      assert.match(warnings[0], new RegExp(`skipped held\\.lock \\(${code}:`));
      assert.doesNotMatch(warnings[0], /\n/);
      assert.deepEqual(list(copy), KEPT.filter((f) => f !== LOCKED).sort());
    });
  }
});

test("any other copy error still stops the copy", async () => {
  await withSnapshot(async (root, copy) => {
    assert.throws(() => tool.makeTemplate(root, copy, { log: () => {}, copyFile: holding("ENOSPC", LOCKED) }), /ENOSPC/);
  });
});

const run = (root, log, copyFile) =>
  tool.run({ root, files: ["lib.js"], jobs: 1, freemem: () => 64 * pool.GIB, log, copyFile });

test("the run continues past an unrelated file that cannot be copied", async () => {
  await withSnapshot(async (root) => {
    const lines = [];
    const { exitCode, report } = await run(root, (s) => lines.push(s), holding("EBUSY", LOCKED));
    assert.equal(exitCode, 0);
    assert.equal(report.complete, true);
    assert.ok(report.totals.killed >= 1);
    assert.equal(lines.filter((s) => s.includes(`skipped ${LOCKED}`)).length, 1);
  });
});

test("the run stops when a mutation target or a selected test cannot be copied", async () => {
  for (const rel of ["lib.js", "test/lib.test.js"]) {
    await withSnapshot(async (root) => {
      await assert.rejects(run(root, () => {}, holding("EBUSY", rel)), {
        message: `cannot copy what the run needs: ${rel}`
      });
    });
  }
});

test("ignore rules: anchoring, folder-only patterns, globs and negation", () => {
  const rules = parseIgnore("/top\nany/\n*.zip\r\nmid/dir\n**/cache\nf?le[0-9]\n");
  const ignored = (rel, isDir = false) => isIgnored(rules, rel, isDir);
  assert.equal(ignored("top"), true);
  assert.equal(ignored("a/top"), false);
  assert.equal(ignored("a/any", true), true);
  assert.equal(ignored("any"), false, "a trailing slash matches folders only");
  assert.equal(ignored("a/b.zip"), true);
  assert.equal(ignored("mid/dir"), true);
  assert.equal(ignored("a/mid/dir"), false);
  assert.equal(ignored("a/b/cache"), true);
  assert.equal(ignored("file7"), true);
  assert.equal(ignored("filex"), false);
});

test("this repository's own rules keep local and generated folders at home", () => {
  const rules = parseIgnore(fs.readFileSync(path.join(__dirname, "..", ".gitignore"), "utf8"));
  const folders = [
    "node_modules", ".test-results", ".local", "dist", "site", "engine-mirror", "releases",
    "reports", "competitors", "graphify-out", "android/.gradle", "android/app/build"
  ];
  // node_modules is left to the walk itself, which never lists it.
  assert.deepEqual(folders.filter((f) => !isIgnored(rules, f, true)), ["node_modules"]);
  assert.equal(isIgnored(rules, ".claude/settings.local.json", false), true);
  assert.equal(isIgnored(rules, ".claude/agents", true), false);
});
