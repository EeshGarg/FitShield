#!/usr/bin/env node
"use strict";
/*
 * Mutation tester: how many deliberately planted bugs in the blocking engine
 * does the test suite notice? `npm run check` (all mutants of the default
 * targets) and `npm run check:quick` (a 40-mutant sample). Node built-ins only.
 *
 * Run with --help for options. See tools/README.md.
 *
 * Nothing may wait for ever: every test child has its stdin closed, no real
 * browser, and a hard timeout that kills its whole process tree; the run itself
 * has a wall-clock budget.
 *
 * Isolation: the working tree is never written. Each worker has its own copy of
 * the repository (tracked and untracked-but-not-ignored files; without git, what
 * .gitignore does not exclude) under the OS temp directory, removed on exit and
 * on SIGINT/SIGTERM. A file that cannot be copied is skipped with a warning
 * unless the run needs it.
 *
 * Test selection: tools/affected-tests.js maps each target to test files. Running
 * all of them for every surviving mutant takes over twenty minutes, so each file
 * first runs once, unmutated, recording V8 block coverage (built into Node). A
 * mutant then runs only the mapped files that executed the mutated code (or that
 * evaluate source text and name the function, which coverage cannot trace).
 * --all-selected turns that narrowing off.
 *
 * Generated engine bundle: tests load the engine two ways, by requiring
 * "FS Engine/" and by loading the generated extension/blocklist.js. So a mutant
 * in "FS Engine/" is applied to the source AND the bundle is rebuilt in the copy
 * with the copy's own build.bundleEngine(), the function `npm run sync` uses.
 * The rest of sync (datasets, Android web assets) does not depend on engine
 * sources, so it is not run. Editing only the bundle would miss the tests that
 * require the sources; editing only the sources would miss the bundle tests.
 */
const crypto = require("crypto");
const fs = require("fs");
const os = require("os");
const path = require("path");
const { spawnSync } = require("child_process");
const affected = require("./affected-tests");
const { generateMutants, applyMutant } = require("./lib/mutation-mutants");
const pool = require("./lib/mutation-pool");
const coverage = require("./lib/mutation-coverage");
const { walkRepository, isUnreadable } = require("./lib/snapshot-files");

const ROOT = path.join(__dirname, "..");
const CORE_FILE = "extension/fitshield-core.js";
const BUNDLE = "extension/blocklist.js";
const BASELINE_TIMEOUT_S = 900;
const MIN_TIMEOUT_S = 30;
const DEFAULT_BUDGET_MIN = 720;
const MAX_SHARDS = 64;
const HEARTBEAT_MS = 60000;
const GIT_TIMEOUT_MS = 120000;
const RESULT_MARK = "mutation-test: shard-result ";

// The decision logic in fitshield-core.js: hostnames and custom sites, passes
// and their limits, repeat friction, schedules, normalizers and migrations.
// (Theming, colour, statistics and recipe helpers are not blocking decisions.)
const CORE_FUNCTIONS = [
  "isPlainObject", "str", "num", "safeObject", "clampInt", "toStringList",
  "normalizeTimerSeconds", "normalizePassDurationMinutes", "normalizePassDailyLimit",
  "normalizePassCooldownMinutes", "localMidnight", "isSaneClock", "normalizePassLedger",
  "evaluatePassLimit", "appendPassLedger", "passLimitPair", "isPassLimitPairShape",
  "normalizePassLimitPending", "resolvePassLimits", "detectFrictionProfile",
  "frictionProfileValues", "normalizeTime", "timeToMinutes", "normalizeDays",
  "normalizeWindow", "normalizeSchedule", "scheduleFromLegacy", "scheduleToLegacy",
  "scheduleIsFlatExpressible", "windowCoversMoment", "evaluateSchedule",
  "scheduleOverrideActive", "localWallMinutes", "localMomentAt", "lastLocalMomentAt",
  "nextScheduleBoundary", "nextLocalMidnight", "schedulePresetValues", "copyScheduleDay",
  "makePassId", "createPass", "normalizePass", "activePasses", "findCoveringPass",
  "findCoveringActivePass", "repeatWindowMinutesFor", "repeatHistoryRetentionMs",
  "normalizeRepeatHistory", "recordContinue", "repeatFrictionFor", "stripDots",
  "parseCustomDomain", "normalizeCustomSites", "legacyBypassDomainCandidates",
  "recoverLegacyBypassDomain", "defaultState", "migrateV1toV2", "storedVersion",
  "migrateState", "readSettings"
];

// Used (with the always-run core) when the affected-tests mapping finds nothing
// beyond that core for a target.
const DEFAULT_TESTS = [
  "blocking", "blocklist", "matching-adversarial", "property-matching",
  "core-schema", "schedule", "passes"
].map((n) => `test/${n}.test.js`);

const HELP = `Usage: node tools/mutation-test.js [options]

  --files a,b          target files, repo-relative (default: "FS Engine/*.js" and
                       the decision functions of ${CORE_FILE})
  --functions x,y      only mutate inside these functions (replaces the default list)
  --jobs N             parallel workers, capped at CPUs - 2 (default: that cap)
  --min-free-gib G     keep this much memory free: a test run starts only while free
                       memory is above G + 1 GiB per running worker (default ${pool.DEFAULT_MIN_FREE_GIB})
  --sample N           a deterministic sample of N mutants
  --shard i/N          part i of N, i counted from 1 (1 <= i <= N)
                       Or by environment, as a job runner sets it: SHARD_INDEX counted
                       from 0 (0 to SHARD_COUNT - 1) and SHARD_COUNT (1 to ${MAX_SHARDS}), so
                       SHARD_INDEX=0 is --shard 1/N. --shard wins over the environment.
                       Each shard runs the whole baseline and its own part of the mutants.
                       Combine the reports or logs with tools/mutation-merge.js
  --baseline-timeout S hard limit for one test file's clean run (default ${BASELINE_TIMEOUT_S}); a file
                       that exceeds it stops the run and is named
  --timeout-factor F   mutant timeout = F x the clean run of its tests (default 3)
  --min-timeout S      lower bound of a mutant timeout (default ${MIN_TIMEOUT_S})
  --budget M           wall-clock limit for the whole run in minutes (default ${DEFAULT_BUDGET_MIN}, or
                       env FS_MUTATION_BUDGET_MIN); the report so far is written
  --real-browser       let tests launch a real browser (off: FS_REAL_BROWSER=0)
  --all-selected       run every mapped test file for each mutant, not only those
                       whose clean run executed the mutated code (far slower)
  --fail-under S       exit 1 when the mutation score (percent) is below S
  --report PATH        JSON report (default .test-results/mutation/report.json, or
                       report.shard-i-of-N.json; run-mutation-shard-i-of-N.json in the
                       repository root under such a runner, which keeps only run-* files)
  --root DIR           repository to test (default: this one)
  --list               print the mutant ids and stop

A mutant that times out counts as detected (killed), and is listed.

Exit status: 0 ran (survivors are findings, not failures), 1 below --fail-under,
2 usage error, or a target whose tests fail or hang before mutation,
3 budget exhausted, 130 cancelled.

Measured on Windows, 24 logical CPUs, other work running on the machine:
  \`npm run check:quick\` (40 mutants, 185 test files)   --jobs 2   3360 s
  40 mutants in three engine files, 10 test files       --jobs 1    445 s
                                                        --jobs 2    206 s
Both job counts gave the same verdict for the same sample (27 killed, 13 survived).
Surviving mutants dominate the time: each runs all of its covering tests.
`;

function parseShard(value) {
  const m = /^(\d+)\/(\d+)$/.exec(String(value));
  const shard = m && { index: Number(m[1]), count: Number(m[2]) };
  if (!shard || shard.index < 1 || shard.index > shard.count) throw new Error(`shard must be i/N with 1 <= i <= N, got "${value}"`);
  return shard;
}

/**
 * SHARD_INDEX (from 0) and SHARD_COUNT to the 1-based shard used elsewhere, or
 * undefined when neither is set. Anything else throws: a bad value must never
 * fall back to running every mutant.
 */
function shardFromEnv({ SHARD_INDEX: index, SHARD_COUNT: count }) {
  if (index === undefined && count === undefined) return undefined;
  const whole = (v) => (/^\d+$/.test(v || "") ? Number(v) : NaN);
  const i = whole(index);
  const n = whole(count);
  if (!(n >= 1 && n <= MAX_SHARDS && i >= 0 && i < n)) {
    const shown = (v) => (v === undefined ? "unset" : `"${v}"`);
    throw new Error(`shard environment needs SHARD_COUNT from 1 to ${MAX_SHARDS} and SHARD_INDEX from 0 to SHARD_COUNT - 1, got SHARD_INDEX ${shown(index)} and SHARD_COUNT ${shown(count)}`);
  }
  return { index: i + 1, count: n };
}

function parseArgs(argv, env = process.env) {
  const o = {};
  const list = (v) => v.split(",").map((s) => s.trim()).filter(Boolean);
  const number = (name, v, min) => {
    const n = Number(v);
    if (String(v).trim() === "" || !Number.isFinite(n) || n < min) throw new Error(`${name} needs a number >= ${min}, got "${v}"`);
    return n;
  };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    const value = () => {
      if (i + 1 >= argv.length) throw new Error(`${a} needs a value`);
      return argv[++i];
    };
    if (a === "--files") o.files = list(value());
    else if (a === "--functions") o.functions = list(value());
    else if (a === "--jobs") o.jobs = Math.floor(number(a, value(), 1));
    else if (a === "--min-free-gib") o.minFreeGib = number(a, value(), 0);
    else if (a === "--sample") o.sample = Math.floor(number(a, value(), 1));
    else if (a === "--shard") o.shard = parseShard(value());
    else if (a === "--timeout-factor") o.timeoutFactor = number(a, value(), 1);
    else if (a === "--baseline-timeout") o.baselineTimeoutMs = number(a, value(), 1) * 1000;
    else if (a === "--min-timeout") o.minTimeoutMs = number(a, value(), 1) * 1000;
    else if (a === "--budget") o.budgetMs = number(a, value(), 0.01) * 60000;
    else if (a === "--real-browser") o.realBrowser = true;
    else if (a === "--fail-under") o.failUnder = number(a, value(), 0);
    else if (a === "--report") o.reportPath = path.resolve(value());
    else if (a === "--root") o.root = path.resolve(value());
    else if (a === "--list") o.list = true;
    else if (a === "--all-selected") o.allSelected = true;
    else if (a === "--help" || a === "-h") o.help = true;
    else throw new Error(`unknown argument ${a}`);
  }
  const fromEnv = o.shard ? undefined : shardFromEnv(env);
  if (fromEnv) o.shard = fromEnv;
  if (o.budgetMs === undefined && env.FS_MUTATION_BUDGET_MIN) o.budgetMs = number("FS_MUTATION_BUDGET_MIN", env.FS_MUTATION_BUDGET_MIN, 0.01) * 60000;
  return o;
}

const posix = (p) => String(p).replace(/\\/g, "/").replace(/^\.\//, "");

function defaultTargets(root) {
  const engine = path.join(root, "FS Engine");
  const files = fs.existsSync(engine)
    ? fs.readdirSync(engine).filter((n) => n.endsWith(".js")).sort().map((n) => `FS Engine/${n}`)
    : [];
  if (fs.existsSync(path.join(root, CORE_FILE))) files.push(CORE_FILE);
  return files;
}

function collectMutants(root, options) {
  const files = (options.files || defaultTargets(root)).map(posix);
  if (!files.length) throw new Error("no target files");
  const mutants = [];
  let discarded = 0;
  const seen = new Set();
  for (const file of files) {
    const source = fs.readFileSync(path.join(root, file), "utf8");
    const functions = options.functions || (file === CORE_FILE ? CORE_FUNCTIONS : null);
    const made = generateMutants(source, { file, functions });
    for (const name of made.functionNames) seen.add(name);
    discarded += made.discarded;
    mutants.push(...made.mutants);
  }
  const unknown = (options.functions || []).filter((n) => !seen.has(n));
  if (unknown.length) throw new Error(`no such function in the target files: ${unknown.join(", ")}`);
  return { files, mutants, discarded };
}

/** A sample spread across files by hashing ids, returned in the original order. */
function sampleMutants(mutants, n) {
  if (!n || n >= mutants.length) return mutants;
  const hash = (m) => crypto.createHash("sha1").update(m.id).digest("hex");
  const picked = new Set([...mutants].sort((a, b) => (hash(a) < hash(b) ? -1 : 1)).slice(0, n));
  return mutants.filter((m) => picked.has(m));
}

const shardMutants = (mutants, shard) => (shard ? mutants.filter((_, k) => k % shard.count === shard.index - 1) : mutants);

/** The test files for one target, with those that name or load it flagged. */
function selectTests(root, file) {
  const changed = [file];
  if (file.startsWith("FS Engine/") && fs.existsSync(path.join(root, BUNDLE))) changed.push(BUNDLE);
  const { files, reasons } = affected.select({ changed, root });
  const exists = (f) => fs.existsSync(path.join(root, f));
  const meaningful = files.some((f) => !affected.CORE.includes(f));
  const tests = meaningful ? files : [...new Set([...DEFAULT_TESTS, ...affected.CORE])].filter(exists).sort();
  const direct = new Set(tests.filter((t) => (reasons.get(t) || []).some((why) => /^\((a|c|d)\)/.test(why))));
  return { tests, direct, fallback: !meaningful };
}

/* ---- the temporary copies ------------------------------------------------ */

const EXCLUDED_DIRS = new Set([".git", "node_modules", "dist", ".test-results"]);

function excluded(rel) {
  const parts = rel.split("/");
  if (parts.some((p) => EXCLUDED_DIRS.has(p))) return true;
  if (parts[0] === "android" && parts.slice(1, -1).includes("build")) return true;
  return /(^|\/)(keystore\.properties|[^/]*\.(jks|keystore))$/.test(rel);
}

function git(cwd, args) {
  return spawnSync("git", args, { cwd, env: pool.childEnv(os.tmpdir()), encoding: "utf8", maxBuffer: 64 * 1024 * 1024, timeout: GIT_TIMEOUT_MS });
}

const isCheckout = (root) => {
  const r = git(root, ["rev-parse", "--show-prefix"]);
  return r.status === 0 && r.stdout.trim() === "";
};

/**
 * Copies the repository into `target` and gives the copy a throwaway repository
 * of its own, which some tests need for `git ls-files`. The files are git's list
 * in a checkout (so ignored material never travels), else a walk that honours
 * .gitignore. Returns what could not be copied, as [{ rel, code }].
 */
function makeTemplate(root, target, { log = console.error, copyFile = fs.copyFileSync } = {}) {
  const listed = isCheckout(root)
    ? { files: git(root, ["ls-files", "-z", "--cached", "--others", "--exclude-standard"]).stdout.split("\0").filter(Boolean), unreadable: [] }
    : walkRepository(root);
  const skipped = [];
  const skip = (rel, code) => {
    skipped.push({ rel, code });
    log(`mutation-test: warning: skipped ${rel} (${code}: held open by another process, or not permitted)`);
  };
  for (const { rel, code } of listed.unreadable) skip(rel, code);
  fs.mkdirSync(target, { recursive: true });
  for (const rel of listed.files) {
    if (excluded(rel)) continue;
    const from = path.join(root, rel);
    const to = path.join(target, rel);
    try {
      if (!fs.statSync(from).isFile()) continue;
      fs.mkdirSync(path.dirname(to), { recursive: true });
      copyFile(from, to);
    } catch (error) {
      if (error.code === "ENOENT" && !fs.existsSync(from)) continue; // listed, since deleted
      if (!isUnreadable(error)) throw error;
      fs.rmSync(to, { force: true }); // never leave half a file behind
      skip(rel, error.code);
    }
  }
  const identity = ["-c", "user.name=mutation", "-c", "user.email=mutation@example.invalid", "-c", "commit.gpgsign=false"];
  for (const args of [["init", "-q"], ["add", "-A"], [...identity, "commit", "-q", "--no-verify", "--allow-empty", "-m", "copy"]]) {
    const r = git(target, args);
    if (r.error && r.error.code === "ENOENT") {
      log("mutation-test: warning: git is not installed, so the copy has no repository of its own");
      break;
    }
    if (r.status !== 0) throw new Error(`git ${args.join(" ")} failed in the temporary copy: ${r.error ? r.error.message : r.stderr}`);
  }
  return skipped;
}

/**
 * Stops the run if something it cannot do without was not copied: a mutation
 * target, a selected test file, anything either loads, or a bundle input. A file
 * a test only reads by path is caught by that test's clean run.
 */
function requireCopied(skipped, root, targets) {
  if (!skipped.length) return;
  const tree = affected.loadTree(root);
  const cache = new Map();
  const bundled = fs.existsSync(path.join(root, "build.js")) && fs.existsSync(path.join(root, BUNDLE));
  const starts = [...targets.keys(), ...[...targets.values()].flatMap((s) => s.tests), ...(bundled ? ["build.js", BUNDLE] : [])];
  const needed = new Set(starts.flatMap((f) => [...affected.closure(f, tree, cache)]));
  const missing = skipped
    .map((s) => s.rel)
    .filter((rel) =>
      needed.has(rel) ||
      (bundled && rel.startsWith("FS Engine/")) ||
      (rel.endsWith("/") && [...needed].some((n) => n.startsWith(rel)))
    );
  if (missing.length) throw new Error(`cannot copy what the run needs: ${missing.join(", ")}`);
}

function syncBundle(copy) {
  const build = path.join(copy, "build.js");
  if (!fs.existsSync(build) || !fs.existsSync(path.join(copy, BUNDLE))) return;
  fs.writeFileSync(path.join(copy, BUNDLE), require(build).bundleEngine());
}

/** Applies a mutant in a copy and returns a function that restores the files. */
function plant(copy, mutant) {
  const engine = mutant.file.startsWith("FS Engine/");
  const touched = [mutant.file, ...(engine ? [BUNDLE] : [])].map((rel) => path.join(copy, rel)).filter((f) => fs.existsSync(f));
  const saved = touched.map((f) => [f, fs.readFileSync(f)]);
  const restore = () => saved.forEach(([f, bytes]) => fs.writeFileSync(f, bytes));
  try {
    const target = path.join(copy, mutant.file);
    fs.writeFileSync(target, applyMutant(fs.readFileSync(target, "utf8"), mutant));
    if (engine) syncBundle(copy);
  } catch (error) {
    restore();
    throw error;
  }
  return restore;
}

/** Cheap and likely tests first, in growing batches, so most mutants die early. */
function batches(tests, direct, durations) {
  const ms = (t) => durations.get(t) || 0;
  const ordered = [...tests].sort((a, b) => Number(direct.has(b)) - Number(direct.has(a)) || ms(a) - ms(b) || (a < b ? -1 : 1));
  const out = [];
  for (let at = 0, size = 4; at < ordered.length; at += size, size *= 2) out.push(ordered.slice(at, at + size));
  return out;
}

/* ---- the run -------------------------------------------------------------- */

const round = (n) => Math.round(n * 10) / 10;

function tally(results) {
  const t = { mutants: results.length, killed: 0, survived: 0, timeout: 0, error: 0, score: null };
  for (const r of results) t[r.status]++;
  const scored = t.killed + t.timeout + t.survived;
  if (scored) t.score = round((100 * (t.killed + t.timeout)) / scored);
  return t;
}

function group(results, key) {
  const groups = new Map();
  for (const r of results) {
    const k = key(r);
    if (!groups.has(k)) groups.set(k, []);
    groups.get(k).push(r);
  }
  return Object.fromEntries([...groups].sort(([a], [b]) => (a < b ? -1 : 1)).map(([k, v]) => [k, tally(v)]));
}

function buildReport(state) {
  const order = new Map(state.planned.map((m, i) => [m.id, i]));
  const results = [...state.results].sort((a, b) => order.get(a.id) - order.get(b.id));
  return {
    version: 1,
    complete: state.complete,
    cancelled: state.cancelled,
    budgetExhausted: state.budgetExhausted,
    mutantSet: state.mutantSet,
    jobs: state.jobs,
    shard: state.shard || null,
    sample: state.sample || null,
    planned: state.planned.length,
    discardedAsSyntaxErrors: state.discarded,
    seconds: round((Date.now() - state.started) / 1000),
    totals: tally(results),
    files: group(results, (r) => r.file),
    functions: group(results, (r) => `${r.file}#${r.function || "(top level)"}`),
    selections: state.selections,
    aborted: state.aborted,
    results
  };
}

function writeReport(file, report) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(`${file}.tmp`, `${JSON.stringify(report, null, 2)}\n`);
  fs.renameSync(`${file}.tmp`, file);
}

function summary(report) {
  const t = report.totals;
  const score = (x) => (x.score === null ? "n/a" : `${x.score}%`);
  const line = (name, x) => `  ${score(x).padStart(6)}  ${x.killed + x.timeout}/${x.killed + x.timeout + x.survived}  ${name}`;
  const out = [
    `mutation-test: ${t.mutants} of ${report.planned} mutant(s) in ${report.seconds} s with ${report.jobs} job(s): ` +
      `${t.killed} killed, ${t.timeout} timed out, ${t.survived} survived, ${t.error} error(s); score ${score(t)}`,
    "A timed out mutant counts as detected (killed)."
  ];
  if (report.budgetExhausted) out.push("BUDGET EXHAUSTED: the figures cover only the mutants that ran.");
  else if (report.cancelled) out.push("CANCELLED: the figures cover only the mutants that ran.");
  out.push("Score per file:", ...Object.entries(report.files).map(([k, v]) => line(k, v)));
  out.push("Score per function:", ...Object.entries(report.functions).map(([k, v]) => line(k, v)));
  for (const a of report.aborted) out.push(`Not mutated: ${a.file}: ${a.reason}`);
  for (const r of report.results) {
    if (r.status === "timeout") out.push(`Timed out (counted as killed): ${r.id}`);
    if (r.status === "error") out.push(`Error: ${r.id}: ${r.message}`);
  }
  const survivors = report.results.filter((r) => r.status === "survived");
  if (survivors.length) out.push(`Survived (${survivors.length}):`);
  const used = new Set();
  for (const r of survivors) {
    const tests = report.selections[r.selection];
    if (tests.length > 8) used.add(r.selection);
    const shown = !tests.length
      ? "none (no mapped test executes this code)"
      : tests.length > 8 ? `the ${tests.length} files of ${r.selection}, listed below` : tests.join(" ");
    const clip = (s) => (s.length > 70 ? `${s.slice(0, 67)}...` : s).replace(/\s+/g, " ");
    out.push(`  ${r.file}:${r.line}:${r.column} [${r.operator}] ${clip(r.original)} -> ${clip(r.mutated)}  (${r.function || "top level"}); tests: ${shown}`);
  }
  for (const name of used) out.push(`${name}: ${report.selections[name].join(" ")}`);
  return out.join("\n");
}

/** One ASCII line for the log, from which tools/mutation-merge.js rebuilds a shard. */
function resultLine(report) {
  const { shard, mutantSet, complete, aborted, results, seconds, jobs, planned } = report;
  const rows = results.map((r) => [r.id, r.status, r.function || null]);
  const json = JSON.stringify({ version: 1, shard, mutantSet, complete, aborted, seconds, jobs, planned, rows });
  return RESULT_MARK + json.replace(/[^\x20-\x7e]/g, (c) => `\\u${c.charCodeAt(0).toString(16).padStart(4, "0")}`);
}

function defaultReportPath(root, shard, env = process.env) {
  const dir = path.join(root, ".test-results", "mutation");
  if (!shard) return path.join(dir, "report.json");
  const part = `${shard.index}-of-${shard.count}`;
  return env.SHARD_COUNT !== undefined ? path.join(root, `run-mutation-shard-${part}.json`) : path.join(dir, `report.shard-${part}.json`);
}

/**
 * Runs the whole measurement. Resolves to { exitCode, report }.
 * Options are those of the command line plus `signal`, `freemem`, `log`,
 * `copyFile`, `onWorkDir` and `heartbeatMs`. There is no budget unless `budgetMs` is given.
 */
async function run(options = {}) {
  const root = path.resolve(options.root || ROOT);
  const log = options.log || ((s) => console.error(s));
  // Stops everything: the caller's signal, the budget, or a hung baseline.
  const stop = new AbortController();
  const signal = stop.signal;
  const cancel = () => stop.abort();
  const external = options.signal;
  const aborted = () => signal.aborted;
  const { mutants, discarded } = collectMutants(root, options);
  const sampled = sampleMutants(mutants, options.sample);
  const planned = shardMutants(sampled, options.shard);
  const childOptions = options.realBrowser ? { FS_REAL_BROWSER: "1" } : {};
  const baselineMs = options.baselineTimeoutMs || BASELINE_TIMEOUT_S * 1000;
  const floorMs = options.minTimeoutMs === undefined ? MIN_TIMEOUT_S * 1000 : options.minTimeoutMs;
  const jobs = pool.poolSize(options.jobs);
  const state = {
    planned, discarded, jobs, shard: options.shard, sample: options.sample, started: Date.now(),
    results: [], selections: {}, aborted: [], complete: false, cancelled: false, budgetExhausted: false,
    mutantSet: { count: sampled.length, sha1: crypto.createHash("sha1").update(sampled.map((m) => m.id).join("\n")).digest("hex") }
  };
  const reportPath = options.reportPath || defaultReportPath(root, options.shard);
  const admission = {
    signal,
    freemem: options.freemem,
    minFreeBytes: (options.minFreeGib === undefined ? pool.DEFAULT_MIN_FREE_GIB : options.minFreeGib) * pool.GIB
  };
  let lastWaitNotice = 0;
  admission.onWait = (running) => {
    if (Date.now() - lastWaitNotice < 60000) return;
    lastWaitNotice = Date.now();
    log(`mutation-test: waiting for free memory (${running} worker(s) running)`);
  };

  log(`mutation-test: ${planned.length} mutant(s) (${mutants.length} generated), up to ${jobs} job(s)`);
  const work = fs.mkdtempSync(path.join(os.tmpdir(), "fs-mutation-"));
  if (external && external.aborted) cancel();
  else if (external) external.addEventListener("abort", cancel);
  const budget = options.budgetMs && setTimeout(() => {
    state.budgetExhausted = true;
    log(`mutation-test: budget of ${round(options.budgetMs / 60000)} min exhausted, stopping`);
    cancel();
  }, options.budgetMs);
  // Names what is still running, so a slow or stuck file is visible in the log.
  const running = new Map(); // what -> start time
  const heartbeat = setInterval(() => {
    for (const [what, from] of running) {
      if (Date.now() - from >= (options.heartbeatMs || HEARTBEAT_MS)) log(`mutation-test: still running ${what} (${Math.round((Date.now() - from) / 1000)} s)`);
    }
  }, options.heartbeatMs || HEARTBEAT_MS);
  try {
    if (options.onWorkDir) options.onWorkDir(work);
    const template = path.join(work, "template");
    const skipped = makeTemplate(root, template, { log, copyFile: options.copyFile });

    // The mapping's choice per target file.
    const targets = new Map(); // file -> selection
    for (const file of [...new Set(planned.map((m) => m.file))]) targets.set(file, selectTests(root, file));
    requireCopied(skipped, root, targets);
    syncBundle(template);

    const copies = [];
    const slotDirs = (slot) => {
      if (!copies[slot]) {
        const dir = { copy: path.join(work, `w${slot}`), tmp: path.join(work, `t${slot}`) };
        fs.cpSync(template, dir.copy, { recursive: true });
        fs.mkdirSync(dir.tmp, { recursive: true });
        copies[slot] = dir;
      }
      return copies[slot];
    };

    const bundlePath = path.join(template, BUNDLE);
    const bundle = fs.existsSync(bundlePath) ? fs.readFileSync(bundlePath, "utf8") : null;
    const wanted = [];
    for (const file of targets.keys()) {
      const source = fs.readFileSync(path.join(template, file), "utf8");
      const mine = planned.filter((m) => m.file === file);
      for (const s of coverage.scriptsFor(file, source, bundle)) {
        const offsets = mine.map((m) => ({ id: m.id, offset: s.offset(m.start) })).sort((a, b) => a.offset - b.offset);
        wanted.push({ name: s.name, length: s.length, targets: offsets });
      }
    }

    // Each mapped test file runs once, unmutated, before anything is mutated.
    const allTests = [...new Set([...targets.values()].flatMap((s) => s.tests))].sort();
    const clean = new Map(); // test -> { ms, executed, problem }
    log(`mutation-test: clean run of ${allTests.length} test file(s)`);
    await pool.runPool({
      ...admission,
      items: allTests,
      size: jobs,
      task: async (testFile, slot) => {
        const dirs = slotDirs(slot);
        const record = path.join(dirs.tmp, "coverage");
        const from = Date.now();
        running.set(testFile, from);
        const r = await pool.runTests({
          cwd: dirs.copy, files: [testFile], tmpDir: dirs.tmp, timeoutMs: baselineMs, signal, failFast: false,
          env: { ...childOptions, NODE_V8_COVERAGE: record }
        });
        running.delete(testFile);
        const ms = Date.now() - from;
        if (r.status === "cancelled" || aborted()) return;
        if (r.status === "timeout") {
          cancel();
          throw new Error(`baseline timed out: ${testFile} did not finish within ${round(baselineMs / 1000)} s unmutated; its process tree was killed (--baseline-timeout raises the limit)`);
        }
        const problem = r.status === "passed" ? null : `clean run ${r.status}: ${testFile}: ${r.failed.slice(0, 5).join("; ") || r.message || "no test name"}`;
        clean.set(testFile, { ms, problem, executed: coverage.executedIds(record, wanted) });
        fs.rmSync(record, { recursive: true, force: true });
        log(`mutation-test: clean ${clean.size}/${allTests.length} ${r.status} ${testFile} (${round(ms / 1000)} s)`);
      }
    });

    for (const [file, selection] of targets) {
      let reason = selection.tests.length ? null : "no test files";
      reason = reason || selection.tests.map((t) => clean.get(t) && clean.get(t).problem).find(Boolean) || null;
      if (reason && !aborted()) {
        state.aborted.push({ file, reason });
        targets.delete(file);
        log(`mutation-test: not mutating ${file}: ${reason}`);
      }
    }

    const durations = new Map([...clean].map(([t, c]) => [t, c.ms]));
    const texts = new Map(allTests.map((t) => [t, fs.readFileSync(path.join(root, t), "utf8")]));
    const testsFor = (m) => {
      const { tests } = targets.get(m.file);
      if (options.allSelected) return tests;
      return tests.filter((t) => clean.get(t).executed.has(m.id) || coverage.mayExtract(texts.get(t), m.function));
    };
    const selectionNames = new Map();
    const selectionName = (tests) => {
      const key = tests.join("\n");
      if (!selectionNames.has(key)) {
        selectionNames.set(key, `S${selectionNames.size + 1}`);
        state.selections[selectionNames.get(key)] = tests;
      }
      return selectionNames.get(key);
    };

    let done = 0;
    await pool.runPool({
      ...admission,
      items: aborted() ? [] : planned.filter((m) => targets.has(m.file)),
      size: jobs,
      task: async (mutant, slot) => {
        const dirs = slotDirs(slot);
        const tests = testsFor(mutant);
        const expected = tests.reduce((ms, t) => ms + durations.get(t), 0);
        const factor = options.timeoutFactor || 3;
        const limit = Math.max(floorMs, expected * factor);
        const from = Date.now();
        let status = "survived";
        let killedBy = null;
        let message;
        let restore = null;
        try {
          restore = tests.length ? plant(dirs.copy, mutant) : null;
          for (const files of batches(tests, targets.get(mutant.file).direct, durations)) {
            // Each child is also held to its own files, so a hang is caught early.
            const own = Math.max(floorMs, factor * files.reduce((ms, t) => ms + durations.get(t), 0));
            const timeoutMs = Math.max(1, Math.min(own, from + limit - Date.now()));
            running.set(mutant.id, Date.now());
            const r = await pool.runTests({ cwd: dirs.copy, files, tmpDir: dirs.tmp, timeoutMs, signal, env: childOptions });
            running.delete(mutant.id);
            // Ctrl-C can reach a child before the handler here has run.
            if (r.status === "cancelled" || aborted()) return;
            if (r.status === "passed") continue;
            status = r.status === "failed" ? "killed" : r.status;
            killedBy = r.failed[0] || null;
            message = r.message;
            break;
          }
        } catch (error) {
          status = "error";
          message = error.message;
        } finally {
          if (restore) restore();
        }
        const { start, end, replacement, ...about } = mutant;
        const result = { ...about, status, killedBy, message, selection: selectionName(tests), seconds: round((Date.now() - from) / 1000) };
        state.results.push(result);
        done++;
        log(`mutation-test: ${done}/${planned.length} ${status} ${mutant.id} (${tests.length} test file(s), ${result.seconds} s)`);
        if (done % 25 === 0) writeReport(reportPath, buildReport(state));
      }
    });
    state.cancelled = aborted();
    state.complete = !state.cancelled;
  } finally {
    clearTimeout(budget);
    clearInterval(heartbeat);
    if (external) external.removeEventListener("abort", cancel);
    try {
      fs.rmSync(work, { recursive: true, force: true, maxRetries: 20, retryDelay: 250 });
    } catch (error) {
      log(`mutation-test: warning: could not remove ${work} (${error.code || error.message})`);
    }
  }

  const report = buildReport(state);
  writeReport(reportPath, report);
  let exitCode = 0;
  if (state.cancelled) exitCode = state.budgetExhausted ? 3 : 130;
  else if (state.aborted.length) exitCode = 2;
  else if (options.failUnder !== undefined && (report.totals.score === null || report.totals.score < options.failUnder)) exitCode = 1;
  return { exitCode, report, reportPath };
}

async function main(argv) {
  const options = parseArgs(argv);
  if (options.help) {
    console.log(HELP);
    return 0;
  }
  if (options.list) {
    const { mutants } = collectMutants(options.root || ROOT, options);
    for (const m of shardMutants(sampleMutants(mutants, options.sample), options.shard)) console.log(m.id);
    return 0;
  }
  const budgetMs = options.budgetMs || DEFAULT_BUDGET_MIN * 60000;
  // Last resort: if winding down itself hangs, give the slot back anyway.
  setTimeout(() => {
    console.error("mutation-test: did not stop within its budget, exiting");
    process.exit(3);
  }, budgetMs + 5 * 60000).unref();
  const controller = new AbortController();
  const cancel = () => controller.abort();
  const signals = ["SIGINT", "SIGTERM", "SIGHUP"];
  for (const s of signals) process.on(s, cancel);
  try {
    const { exitCode, report, reportPath } = await run({ ...options, budgetMs, signal: controller.signal });
    console.log(summary(report));
    console.log(`Report: ${reportPath}`);
    if (report.shard) console.log(resultLine(report)); // last, so a log tail keeps it
    return exitCode;
  } finally {
    for (const s of signals) process.removeListener(s, cancel);
  }
}

if (require.main === module) {
  main(process.argv.slice(2)).then(
    (code) => {
      process.exitCode = code;
    },
    (error) => {
      console.error(`mutation-test: ${error.message}`);
      process.exitCode = 2;
    }
  );
}

module.exports = { run, main, makeTemplate, parseArgs, collectMutants, sampleMutants, shardMutants, selectTests, batches, summary, tally, group, resultLine, defaultReportPath, RESULT_MARK, CORE_FUNCTIONS, DEFAULT_TESTS, HELP };
