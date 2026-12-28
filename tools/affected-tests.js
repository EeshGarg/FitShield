#!/usr/bin/env node
"use strict";
/*
 * Picks the test files a change could affect, so a machine that cannot run the
 * whole suite does not select them by hand (twice a hand pick missed a test
 * that greps the whole shipped tree, or a storage-key allowlist).
 *
 *   node tools/affected-tests.js [--base <ref>] [--list|--run] [--explain]
 *
 * Changed files = `git diff --name-only <base>...HEAD` (default base
 * origin/main) + uncommitted changes + untracked files. Selection is static
 * analysis of the test sources (Node built-ins only) and deliberately
 * OVER-selects: a test is chosen if it
 *   (a) names a changed file (basename or path, in a require, a string
 *       literal, a path.join/resolve call or even a comment), or names a
 *       directory the changed file sits in;
 *   (b) scans a tree (readdirSync, walk, build.FILES/DIRS, ...) that contains
 *       the changed file, directly or through a test helper it loads;
 *   (c) loads a changed module, transitively (test/helpers, tools/, build.js);
 *   (d) is itself changed;
 *   (e) is in the always-run core set.
 * `--run` runs the selection through tools/run-tests.js (adaptive concurrency).
 */
const fs = require("fs");
const path = require("path");
const { spawnSync } = require("child_process");

const ROOT = path.join(__dirname, "..");
const CORE = ["docs-claims", "governance", "test-isolation", "tools"].map((n) => `test/${n}.test.js`);
const TOP_ROOTS = ["extension", "android", "data", "docs", "tools", "test", "FS Engine", "changelog", "brand", ".github", ".claude"];
// What build.js reads when a test requires it or uses build.FILES / DIRS.
const BUILD_ROOTS = ["extension", "data", "FS Engine", "changelog.json", "package.json"];
const SCAN_RE = /readdirSync|readdir\(|\bwalk\w*\(|\bglob\w*\(|\bbuild\.(?:FILES|DIRS)\b|ls-files|\blistFiles\w*\(/;

const norm = (p) => String(p).replace(/\\/g, "/").replace(/^\.\//, "");

function literals(src) {
  const out = [];
  const re = /'((?:[^'\\\n]|\\.)*)'|"((?:[^"\\\n]|\\.)*)"|`((?:[^`\\$]|\\.)*)`/g;
  let m;
  while ((m = re.exec(src))) out.push(m[1] !== undefined ? m[1] : m[2] !== undefined ? m[2] : m[3]);
  return out;
}

function joinCalls(src) {
  const out = [];
  const re = /path\.(?:join|resolve)\(([^()]*)\)/g;
  let m;
  while ((m = re.exec(src))) out.push(literals(m[1]).map(norm).filter((l) => l && l !== ".." && l !== "."));
  return out;
}

function joinedPieces(src) {
  const out = [];
  const re = /path\.(?:join|resolve)\(([^()]*)\)/g;
  let m;
  while ((m = re.exec(src))) {
    const lits = literals(m[1]).map(norm).filter((l) => l && l !== ".." && l !== ".");
    if (lits.length > 1) out.push(lits.join("/"));
  }
  return out;
}

function localRequires(file, src, exists) {
  const dir = path.posix.dirname(file);
  const found = [];
  const re = /require\(\s*["'](\.{1,2}\/[^"']+)["']\s*\)/g;
  let m;
  while ((m = re.exec(src))) {
    const base = path.posix.normalize(path.posix.join(dir, m[1]));
    const cand = [base, `${base}.js`, `${base}.json`, `${base}/index.js`];
    const hit = cand.find((c) => exists(c));
    if (hit) found.push(hit);
  }
  return found;
}

function loadTree(root) {
  const read = (rel) => {
    try {
      return fs.readFileSync(path.join(root, rel), "utf8");
    } catch (e) {
      return null;
    }
  };
  const exists = (rel) => {
    try {
      return fs.statSync(path.join(root, rel)).isFile();
    } catch (e) {
      return false;
    }
  };
  const tests = fs.readdirSync(path.join(root, "test")).filter((n) => n.endsWith(".test.js")).sort().map((n) => `test/${n}`);
  return { read, exists, tests };
}

/** All files a module loads through relative require, transitively (itself included). */
function closure(start, tree, cache) {
  if (cache.has(start)) return cache.get(start);
  const seen = new Set();
  const stack = [start];
  while (stack.length) {
    const f = stack.pop();
    if (seen.has(f)) continue;
    seen.add(f);
    if (!f.endsWith(".js")) continue;
    const src = tree.read(f);
    if (src) for (const r of localRequires(f, src, tree.exists)) stack.push(r);
  }
  cache.set(start, seen);
  return seen;
}

function escapeRe(s) {
  return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/**
 * select({ changed: [repo-relative paths], root }) -> { files, reasons: Map }
 * Pure apart from reading test sources from `root`.
 */
function select({ changed, root = ROOT, tree = loadTree(root) }) {
  const files = [...new Set(changed.map(norm).filter(Boolean))];
  const reasons = new Map();
  const add = (t, why) => {
    if (!reasons.has(t)) reasons.set(t, []);
    if (!reasons.get(t).includes(why)) reasons.get(t).push(why);
  };
  const cache = new Map();

  for (const t of CORE) if (tree.exists(t)) add(t, "always-run core");

  for (const test of tree.tests) {
    if (files.includes(test)) add(test, "(d) test file itself changed");
    const clos = closure(test, tree, cache);
    // (c) loads a changed module, transitively
    for (const c of clos) if (c !== test && files.includes(c)) add(test, `(c) loads changed ${c}`);

    // Text that can name files or scan trees: the test and the helpers it loads.
    const texts = [tree.read(test) || ""];
    let loadsBuild = false;
    for (const c of clos) {
      if (c !== test && c.startsWith("test/helpers/")) texts.push(tree.read(c) || "");
      if (c === "build.js") loadsBuild = true;
    }
    const text = texts.join("\n");
    const lits = new Set(literals(text).map(norm));
    const joins = joinedPieces(text);

    const scanner = SCAN_RE.test(text) || loadsBuild;
    // A root counts as scanned whole unless every use of it is a deeper path.join
    // (path.join(ROOT, "extension", "_locales") scans _locales, not extension).
    const calls = joinCalls(text);
    const allLits = literals(text).map(norm);
    const wholeRoot = (r) => {
      const uses = allLits.filter((l) => l === r).length;
      if (!uses) return false;
      const inJoin = calls.reduce((n, c) => n + c.filter((l) => l === r).length, 0);
      const bareCall = calls.some((c) => c.length === 1 && c[0] === r);
      return uses > inJoin || bareCall || !calls.some((c) => c.indexOf(r) >= 0 && c.indexOf(r) < c.length - 1);
    };
    const roots = TOP_ROOTS.filter((r) => wholeRoot(r));
    if (loadsBuild || /\bbuild\.(?:FILES|DIRS)\b/.test(text)) for (const r of BUILD_ROOTS) roots.push(r);

    for (const p of files) {
      const segs = p.split("/");
      const base = segs[segs.length - 1];
      // (a) names the file
      if (new RegExp(`(^|[^\\w.-])${escapeRe(base)}($|[^\\w-])`).test(text)) add(test, `(a) names ${base} (${p})`);
      else if (text.includes(p)) add(test, `(a) names ${p}`);
      // (a) names a directory the file is in (below the top level)
      for (const seg of segs.slice(1, -1)) if (lits.has(seg)) add(test, `(a) names directory "${seg}" (${p})`);
      for (const j of joins) if (p.startsWith(`${j}/`)) add(test, `(a) path.join "${j}" contains ${p}`);
      // (b) scans a tree containing it
      if (scanner) {
        for (const r of roots) if (p === r || p.startsWith(`${r}/`)) add(test, `(b) scans ${r}/ (${p})`);
      }
    }
  }
  const selected = [...reasons.keys()].sort();
  return { files: selected, reasons, changed: files, total: tree.tests.length };
}

function gitLines(args, cwd) {
  const r = spawnSync("git", args, { cwd, encoding: "utf8" });
  if (r.status !== 0) throw new Error(`git ${args.join(" ")} failed: ${(r.stderr || "").trim()}`);
  return r.stdout.split(/\r?\n/).filter(Boolean);
}

function changedFiles({ base = "origin/main", cwd = ROOT } = {}) {
  const all = [
    ...gitLines(["diff", "--name-only", `${base}...HEAD`], cwd),
    ...gitLines(["diff", "--name-only", "HEAD"], cwd),
    ...gitLines(["ls-files", "--others", "--exclude-standard"], cwd)
  ];
  return [...new Set(all.map(norm))];
}

function parseArgs(argv) {
  const o = { base: "origin/main", mode: "list", explain: false };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--base") o.base = argv[++i];
    else if (a === "--list") o.mode = "list";
    else if (a === "--run") o.mode = "run";
    else if (a === "--explain") o.explain = true;
    else throw new Error(`unknown argument ${a}`);
  }
  return o;
}

function main(argv) {
  const opts = parseArgs(argv);
  const changed = changedFiles({ base: opts.base });
  const res = select({ changed });
  console.error(
    `affected-tests: ${changed.length} changed file(s) vs ${opts.base}; selected ${res.files.length} of ${res.total} test files. ` +
      `Static analysis that deliberately over-selects (a comment naming a file counts).`
  );
  for (const f of res.files) {
    console.log(opts.explain ? `${f}\n    ${res.reasons.get(f).join("\n    ")}` : f);
  }
  if (opts.mode === "run") return require("./run-tests").run(res.files);
  return 0;
}

if (require.main === module) {
  try {
    process.exitCode = main(process.argv.slice(2));
  } catch (e) {
    console.error(`affected-tests: ${e.message}`);
    process.exitCode = 2;
  }
}

module.exports = { select, changedFiles, parseArgs, loadTree, closure, CORE };
