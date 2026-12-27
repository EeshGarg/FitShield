#!/usr/bin/env node
"use strict";
/**
 * Decide whether a push touched only documentation / reporting files, so the
 * workflow can run one light job instead of the full matrix.
 *
 *   node .github/ci/classify-changes.js [--before <sha>] [--base <ref>]
 *
 * Prints `docs_only=true|false` (the GITHUB_OUTPUT format) and a reason line on
 * stderr. Pure logic lives in classify(); the CLI only gathers the file list
 * with plain git.
 *
 * Fail safe: the only way to get `true` is a computed, non-empty file list in
 * which EVERY path is documentation. An empty list, a failed diff, a missing or
 * all-zero `before`, an unknown input type, or a path that looks odd (absolute,
 * traversal, control characters) all yield `false` -- run everything.
 *
 * Docs are tested (docs-claims, doc-links, doc-counts, governance read them), so
 * docs-only does not mean untested: the light job runs those tests.
 *
 * Node built-ins only.
 */

const { spawnSync } = require("child_process");

const ZERO_SHA = /^0+$/;
// Trees whose Markdown/text is code or shipped content, not reporting.
const CODE_ROOTS = ["extension/", "android/", "FS Engine/", "data/"];

function normalise(file) {
  return String(file).replace(/\\/g, "/");
}

/** True when this one path is documentation / reporting only. */
function isDocsPath(raw) {
  if (typeof raw !== "string" || raw === "") return false;
  // eslint-disable-next-line no-control-regex
  if (/[\u0000-\u001f]/.test(raw)) return false;
  const file = normalise(raw);
  if (file.startsWith("/") || /^[A-Za-z]:/.test(file) || file.split("/").includes("..")) return false;
  if (CODE_ROOTS.some((root) => file.startsWith(root))) return false;
  if (/^(docs|changelog|competitors|reports)\//.test(file)) return true;
  if (/^brand\/.+\.(md|txt)$/i.test(file)) return true;
  return /\.md$/i.test(file);
}

/**
 * @param {unknown} files changed paths
 * @returns {{docsOnly: boolean, reason: string}}
 */
function classify(files) {
  if (!Array.isArray(files)) return { docsOnly: false, reason: "no file list: running everything" };
  if (files.length === 0) return { docsOnly: false, reason: "empty diff: running everything" };
  const code = files.filter((f) => !isDocsPath(f));
  if (code.length) {
    return { docsOnly: false, reason: `${code.length} non-docs file(s), first: ${String(code[0]).slice(0, 120)}` };
  }
  return { docsOnly: true, reason: `${files.length} file(s), all docs/reporting` };
}

function git(args) {
  const r = spawnSync("git", args, { encoding: "utf8", maxBuffer: 64 * 1024 * 1024 });
  return r.status === 0 ? r.stdout : null;
}

/** The changed paths, or null when they cannot be computed. */
function changedFiles({ before, base }) {
  let range;
  if (before && !ZERO_SHA.test(before)) {
    if (git(["cat-file", "-e", `${before}^{commit}`]) === null) return null; // force-push dropped it
    range = `${before}...HEAD`;
  } else if (base) {
    range = `${base}...HEAD`;
  } else {
    return null;
  }
  const out = git(["diff", "--name-only", "-z", "--no-renames", range]);
  if (out === null) return null;
  return out.split("\0").filter(Boolean);
}

function main(argv) {
  const arg = (name) => {
    const i = argv.indexOf(name);
    return i >= 0 ? argv[i + 1] : undefined;
  };
  let result;
  try {
    result = classify(changedFiles({ before: arg("--before"), base: arg("--base") }));
  } catch (error) {
    result = { docsOnly: false, reason: `classifier error (${error.message}): running everything` };
  }
  process.stderr.write(`classify-changes: ${result.reason}\n`);
  process.stdout.write(`docs_only=${result.docsOnly ? "true" : "false"}\n`);
}

if (require.main === module) main(process.argv.slice(2));

module.exports = { classify, isDocsPath, changedFiles, ZERO_SHA };
