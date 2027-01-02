"use strict";
/**
 * Which files would put signing material into the repository.
 *
 * In a git checkout the answer is about what is TRACKED: an operator's ignored
 * android/keystore.properties sits in the working tree on purpose. A plain
 * snapshot (a tar of the committed tree, no .git) has no index to ask, and
 * everything in it is committed content, so its files are walked instead.
 */
const fs = require("node:fs");
const path = require("node:path");
const { execFileSync } = require("node:child_process");

// Dependency and build-output directories, relative to the root. Only these
// are pruned: signing files are themselves ignored by name, so filtering FILES
// through .gitignore would hide exactly what is being looked for.
const PRUNED_ANYWHERE = new Set([".git", "node_modules"]);
const PRUNED_PATHS = new Set([
  "dist",
  ".test-results",
  "android/.gradle",
  "android/build",
  "android/app/build",
  "android/logic/build"
]);

const isSigningMaterial = (file) =>
  /\.(jks|keystore)$/i.test(file) || path.basename(file) === "keystore.properties";

function walkFiles(root, relative = "") {
  return fs.readdirSync(path.join(root, relative), { withFileTypes: true }).flatMap((entry) => {
    const child = relative ? `${relative}/${entry.name}` : entry.name;
    if (!entry.isDirectory()) return [child];
    if (PRUNED_ANYWHERE.has(entry.name) || PRUNED_PATHS.has(child)) return [];
    return walkFiles(root, child);
  });
}

/** Tracked files, or null when `root` is not in a git repository at all. */
function trackedFiles(root) {
  try {
    return execFileSync("git", ["ls-files", "-z"], {
      cwd: root,
      encoding: "utf8",
      maxBuffer: 64 * 1024 * 1024,
      stdio: ["ignore", "pipe", "pipe"],
      env: { ...process.env, LC_ALL: "C" }
    })
      .split("\0")
      .filter(Boolean);
  } catch (error) {
    // Only this one failure means "snapshot". A missing git binary, a refused
    // (dubious ownership) or a damaged repository still fails the caller.
    if (error.status === 128 && /not a git repository/i.test(String(error.stderr))) return null;
    throw error;
  }
}

/** Committed signing material under `root`, as root-relative paths. */
function committedSigningMaterial(root) {
  const tracked = trackedFiles(root);
  // An empty list is a snapshot unpacked inside some other repository's
  // ignored folder: git answers for that repository, and passing on nothing
  // would not be a check.
  const files = tracked && tracked.length > 0 ? tracked : walkFiles(root);
  return files.filter(isSigningMaterial);
}

module.exports = { committedSigningMaterial };
