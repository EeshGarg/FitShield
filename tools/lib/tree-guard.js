"use strict";
/*
 * Tracked-file guard. The suite runs test files concurrently, so a test that
 * rewrites a tracked file (even temporarily, restoring it in `finally`) makes a
 * neighbouring file read the mutated copy, and leaves the tree corrupted if the
 * process dies. snapshot() hashes every tracked file's working-tree content;
 * diff() names any file whose content changed, appeared or vanished between two
 * snapshots. tools/run-tests.js fails a run in which the suite changed one.
 */
const crypto = require("crypto");
const fs = require("fs");
const path = require("path");
const { spawnSync } = require("child_process");

function trackedFiles(root) {
  const out = spawnSync("git", ["ls-files", "-z"], { cwd: root, maxBuffer: 64 * 1024 * 1024 });
  if (out.status !== 0 || out.error) return null;
  return out.stdout.toString("utf8").split("\0").filter(Boolean);
}

/** Map of relative path -> sha1 (or "<missing>"); null when git is unavailable. */
function snapshot(root) {
  const files = trackedFiles(root);
  if (!files) return null;
  const map = new Map();
  for (const rel of files) {
    try {
      map.set(rel, crypto.createHash("sha1").update(fs.readFileSync(path.join(root, rel))).digest("hex"));
    } catch {
      map.set(rel, "<missing>");
    }
  }
  return map;
}

/** Relative paths that differ between two snapshots. */
function diff(before, after) {
  const changed = [];
  for (const [rel, hash] of after) {
    if (before.get(rel) !== hash) changed.push(rel);
  }
  for (const rel of before.keys()) {
    if (!after.has(rel)) changed.push(rel);
  }
  return changed.sort();
}

module.exports = { snapshot, diff, trackedFiles };
