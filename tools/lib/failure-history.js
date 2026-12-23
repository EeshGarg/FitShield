"use strict";
/*
 * Keeps the record of every `npm test` run so an intermittent failure is not
 * lost once the console scrolls away.
 *
 *   .test-results/last.tap                   the TAP of the most recent run
 *   .test-results/failed-<UTC stamp>.tap     a copy, kept only for failed runs
 *
 * The newest KEEP failure records are retained; older ones are deleted. Pure
 * file-system helpers: tools/run-tests.js is the only caller, and the tests in
 * test/tools.test.js drive these functions against a temporary directory.
 */
const fs = require("fs");
const path = require("path");

const RESULTS_DIR_NAME = ".test-results";
const LAST_FILE = "last.tap";
const FAILED_PREFIX = "failed-";
const FAILED_SUFFIX = ".tap";
const KEEP = 10;

/** True when a TAP document contains a failing test at any nesting depth. */
function hasFailure(tap) {
  return /^\s*not ok\b/m.test(tap);
}

/**
 * A sortable, filesystem-safe UTC stamp: 2026-12-23T14-05-09-123Z. Colons are
 * not allowed in Windows file names, and fixed width means that a plain string
 * sort is a chronological sort.
 */
function stamp(date) {
  return date.toISOString().replace(/[:.]/g, "-");
}

function failedName(date) {
  return `${FAILED_PREFIX}${stamp(date)}${FAILED_SUFFIX}`;
}

function isFailedRecord(name) {
  return name.startsWith(FAILED_PREFIX) && name.endsWith(FAILED_SUFFIX);
}

/** Failed-run records in dir, newest first. A missing directory has none. */
function listFailed(dir) {
  let names;
  try {
    names = fs.readdirSync(dir);
  } catch (err) {
    if (err.code === "ENOENT") return [];
    throw err;
  }
  return names.filter(isFailedRecord).sort().reverse();
}

/** Deletes every failed-run record beyond the newest `keep`. Returns the names removed. */
function prune(dir, keep = KEEP) {
  const doomed = listFailed(dir).slice(Math.max(0, keep));
  for (const name of doomed) fs.unlinkSync(path.join(dir, name));
  return doomed;
}

/**
 * Archives the run that just finished. A run counts as failed when the process
 * exited non-zero or its TAP reports a `not ok` anywhere; a run that failed
 * with no TAP at all leaves nothing to copy and is reported as such.
 *
 * Returns { failed, archived, pruned }: `archived` is the path written or null.
 */
function recordRun({ dir, exitCode, now = new Date(), keep = KEEP }) {
  const lastPath = path.join(dir, LAST_FILE);
  const tap = fs.existsSync(lastPath) ? fs.readFileSync(lastPath, "utf8") : null;
  const failed = exitCode !== 0 || (tap !== null && hasFailure(tap));
  if (!failed || tap === null) {
    return { failed, archived: null, pruned: [] };
  }

  let target = path.join(dir, failedName(now));
  // Two runs inside one millisecond must not overwrite each other.
  for (let n = 1; fs.existsSync(target); n++) {
    target = path.join(dir, failedName(now).replace(FAILED_SUFFIX, `-${n}${FAILED_SUFFIX}`));
  }
  fs.writeFileSync(target, tap);
  return { failed, archived: target, pruned: prune(dir, keep) };
}

module.exports = {
  RESULTS_DIR_NAME,
  LAST_FILE,
  KEEP,
  hasFailure,
  stamp,
  listFailed,
  prune,
  recordRun
};
