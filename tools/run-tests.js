#!/usr/bin/env node
"use strict";
/*
 * `npm test`. Runs `node --test` with two reporters and keeps the record:
 *
 *   console  to stdout    the reporter plain `node --test` would print (see
 *                         consoleReporter): the log is the same as before
 *   tap      to .test-results/last.tap    machine-readable, every run
 *
 * A run that fails (non-zero exit, or any `not ok` in its TAP) is also copied
 * to .test-results/failed-<UTC stamp>.tap, and only the newest ten are kept.
 * The exit status of `node --test` is passed through unchanged, so CI sees
 * exactly the result it saw before this wrapper existed.
 *
 * Extra arguments are appended to `node --test`, so a single file can be run
 * through the same recording path: npm test -- test/schedule.test.js
 *
 * FS_TEST_RESULTS_DIR overrides the results directory (used by the tests).
 */
const fs = require("fs");
const path = require("path");
const { spawnSync } = require("child_process");
const history = require("./lib/failure-history");
const treeGuard = require("./lib/tree-guard");

const ROOT = path.join(__dirname, "..");
const RESULTS_DIR = process.env.FS_TEST_RESULTS_DIR
  ? path.resolve(process.env.FS_TEST_RESULTS_DIR)
  : path.join(ROOT, history.RESULTS_DIR_NAME);
const TAP_PATH = path.join(RESULTS_DIR, history.LAST_FILE);

/**
 * The console reporter this Node would have chosen with no reporter flags.
 * Node 23 and later print spec; Node 22 and earlier print spec only to a
 * terminal and TAP into a pipe or file. Naming a reporter explicitly replaces
 * that default, so it is reproduced here: the log CI keeps is the same as
 * before this wrapper, on whichever Node runs it.
 */
function consoleReporter() {
  const major = Number(process.versions.node.split(".")[0]);
  return major >= 23 || process.stdout.isTTY ? "spec" : "tap";
}

function run(extraArgs) {
  // Node creates neither the destination file's directory nor its parents
  // (ENOENT, exit 7), so the directory is made here.
  fs.mkdirSync(RESULTS_DIR, { recursive: true });
  // A run that dies before writing its TAP must not leave the previous run's
  // record behind to be read as its own.
  fs.rmSync(TAP_PATH, { force: true });

  const args = [
    "--test",
    `--test-reporter=${consoleReporter()}`,
    "--test-reporter-destination=stdout",
    "--test-reporter=tap",
    `--test-reporter-destination=${TAP_PATH}`,
    ...extraArgs
  ];
  // NODE_TEST_CONTEXT is set by an enclosing node --test. A child started under
  // it reports to its parent over a private channel and ignores reporter
  // destinations, so last.tap would silently never be written. Strip it.
  const env = { ...process.env };
  delete env.NODE_TEST_CONTEXT;
  // Tests must never write tracked files (files run concurrently, so a
  // temporary mutation is read by a neighbour). FS_TEST_NO_TREE_GUARD is for
  // the guard's own tests.
  const guarded = !process.env.FS_TEST_NO_TREE_GUARD;
  const before = guarded ? treeGuard.snapshot(ROOT) : null;
  const child = spawnSync(process.execPath, args, { cwd: ROOT, env, stdio: "inherit" });
  let exitCode = child.status === null ? 1 : child.status;

  if (before) {
    const changed = treeGuard.diff(before, treeGuard.snapshot(ROOT));
    if (changed.length > 0) {
      console.error(
        `test-run: tracked files changed while the suite ran (tests must use temp dirs or injection):\n  ` +
          changed.slice(0, 20).join("\n  ")
      );
      exitCode = exitCode || 1;
    }
  }

  const record = history.recordRun({ dir: RESULTS_DIR, exitCode });
  if (record.archived) {
    console.error(`test-run: failure recorded at ${record.archived}`);
  }
  return exitCode;
}

if (require.main === module) {
  process.exitCode = run(process.argv.slice(2));
}

module.exports = { run, consoleReporter, RESULTS_DIR, TAP_PATH };
