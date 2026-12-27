#!/usr/bin/env node
"use strict";
/*
 * Benchmark history: deterministic micro-benchmarks whose results are appended,
 * one JSON line per run, to an untracked file so a slowdown shows up over time.
 * Builds on tools/bench-hotpaths.js (one-off numbers) and adds the history.
 * Local only: no network, no hostname, no username, no paths in the record.
 *
 *   node tools/bench-history.js                 run, append to .local/bench/history.jsonl
 *   node tools/bench-history.js --compare [N]   also compare with the median of the last N runs (default 5)
 *   node tools/bench-history.js --fail-on-regress   exit 1 when any metric is >15% slower
 *   node tools/bench-history.js --dir <path>    write under <path> instead of .local/bench
 *   node tools/bench-history.js --no-write      measure and print without appending
 */
const fs = require("fs");
const os = require("os");
const path = require("path");
const { execFileSync } = require("child_process");

const ROOT = path.join(__dirname, "..");
const SCHEMA = 1;
const FILE_NAME = "history.jsonl";
const THRESHOLD = 0.15;
const DEFAULT_LAST = 5;

function median(values) {
  const s = values.slice().sort((a, b) => a - b);
  if (!s.length) return 0;
  const mid = s.length >> 1;
  return s.length % 2 ? s[mid] : (s[mid - 1] + s[mid]) / 2;
}

function p95(values) {
  const s = values.slice().sort((a, b) => a - b);
  if (!s.length) return 0;
  return s[Math.min(s.length - 1, Math.ceil(s.length * 0.95) - 1)];
}

const round = (n) => +n.toFixed(4);

/** Fixed-seed PRNG (mulberry32): identical inputs on every run and machine. */
function prng(seed) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function measure(fn, { warmup = 3, iterations = 15 } = {}) {
  for (let i = 0; i < warmup; i += 1) fn();
  const t = [];
  for (let i = 0; i < iterations; i += 1) {
    const s = process.hrtime.bigint();
    fn();
    t.push(Number(process.hrtime.bigint() - s) / 1e6);
  }
  return { median_ms: round(median(t)), p95_ms: round(p95(t)), iterations };
}

function benchmarks() {
  const out = {};
  const rand = prng(20261225);
  const read = (p) => fs.readFileSync(path.join(ROOT, p), "utf8");
  const corePath = require.resolve("../extension/fitshield-core.js");

  // Cold load: drop the module cache each time so the file is read and compiled again.
  out["core.cold_load"] = measure(() => {
    delete require.cache[corePath];
    require(corePath);
  }, { warmup: 2, iterations: 12 });
  const core = require(corePath);

  // Engine match throughput over the shipped blocklists: 150 lookups per call (about 7 ms each over the 2500-entry catalog).
  const engine = require("../FS Engine/index.js");
  const entries = ["delivery", "fast-food"].flatMap((n) => JSON.parse(read(`data/blocklists/${n}.json`)).entries);
  const domains = entries.flatMap((e) => (typeof engine.getEntryDomains === "function" ? engine.getEntryDomains(e) : []));
  const hosts = [];
  for (let i = 0; i < 150; i += 1) {
    const d = domains.length ? domains[Math.floor(rand() * domains.length)] : "example.com";
    hosts.push(rand() < 0.5 ? d : `sub${i % 13}.${d.split("").reverse().join("")}.test`);
  }
  out["engine.match_150_hosts"] = measure(() => {
    let hits = 0;
    for (let i = 0; i < hosts.length; i += 1) if (engine.isBlockedHost(hosts[i], { entries })) hits += 1;
    return hits;
  }, { warmup: 1, iterations: 9 });

  // Backup export/import round trip (pure part: serialise, parse, validate, normalise).
  const backup = require("../extension/backup.js");
  const custom = Array.from({ length: 200 }, (_, i) => ({ domain: `site-${i}.example${i % 7}.com`, enabled: rand() < 0.8 }));
  const doc = { _type: backup.BACKUP_TYPE, schema: backup.SCHEMA_VERSION, version: "0.0.0", exportedAt: "2026-01-01T00:00:00.000Z", keyCount: 1, settings: { customSites: custom } };
  out["backup.round_trip"] = measure(() => {
    backup.normalizeImported(backup.parseBackup(JSON.stringify(doc)));
  }, { warmup: 3, iterations: 15 });

  // cleanText throughput: mixed ASCII, emoji, joiners and whitespace, 3000 calls.
  const alphabet = ["a", "b", " ", "  ", "\n", "\u{1F600}", "\u200D", "\u00e9", "x", "Z"];
  const texts = Array.from({ length: 3000 }, () => {
    let s = "";
    const n = 20 + Math.floor(rand() * 200);
    for (let i = 0; i < n; i += 1) s += alphabet[Math.floor(rand() * alphabet.length)];
    return s;
  });
  out["core.cleanText_3000"] = measure(() => {
    let n = 0;
    for (let i = 0; i < texts.length; i += 1) n += core.cleanText(texts[i], 80).length;
    return n;
  }, { warmup: 3, iterations: 15 });
  return out;
}

function gitSha() {
  try {
    return execFileSync("git", ["rev-parse", "--short=12", "HEAD"], { cwd: ROOT, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim();
  } catch (e) {
    return "unknown";
  }
}

function buildRecord(results, now = new Date()) {
  const cpus = os.cpus();
  return {
    schema: SCHEMA,
    at: now.toISOString(),
    sha: gitSha(),
    node: process.version,
    os: os.platform(),
    arch: os.arch(),
    cpu: cpus && cpus[0] ? String(cpus[0].model).replace(/\s+/g, " ").trim() : "unknown",
    results
  };
}

function validateRecord(r) {
  const errors = [];
  if (!r || typeof r !== "object" || Array.isArray(r)) return ["record is not an object"];
  if (r.schema !== SCHEMA) errors.push("schema");
  for (const k of ["at", "sha", "node", "os", "arch", "cpu"]) if (typeof r[k] !== "string" || !r[k]) errors.push(k);
  if (!r.results || typeof r.results !== "object") errors.push("results");
  else {
    for (const [name, v] of Object.entries(r.results)) {
      if (!v || !Number.isFinite(v.median_ms) || !Number.isFinite(v.p95_ms) || !Number.isInteger(v.iterations) || v.median_ms < 0 || v.p95_ms < v.median_ms) errors.push(`results.${name}`);
    }
  }
  return errors;
}

function readHistory(file) {
  if (!fs.existsSync(file)) return [];
  return fs.readFileSync(file, "utf8").split("\n").filter(Boolean).map((line) => {
    try { return JSON.parse(line); } catch (e) { return null; }
  }).filter((r) => r && validateRecord(r).length === 0);
}

/** Compare a record with the median of the median_ms of the previous `last` records. */
function compare(current, history, last = DEFAULT_LAST, threshold = THRESHOLD) {
  const prior = history.slice(-last);
  const rows = [];
  for (const [name, v] of Object.entries(current.results)) {
    const base = prior.map((h) => h.results[name] && h.results[name].median_ms).filter(Number.isFinite);
    if (!base.length) { rows.push({ name, current: v.median_ms, baseline: null, change: null, regressed: false, runs: 0 }); continue; }
    const b = median(base);
    const change = b > 0 ? (v.median_ms - b) / b : 0;
    rows.push({ name, current: v.median_ms, baseline: round(b), change: round(change), regressed: change > threshold, runs: base.length });
  }
  return rows;
}

function formatCompare(rows) {
  return rows.map((r) => r.baseline === null
    ? `${r.name.padEnd(28)} ${String(r.current).padStart(10)} ms   (no history)`
    : `${r.name.padEnd(28)} ${String(r.current).padStart(10)} ms   vs ${String(r.baseline).padStart(10)} ms (${r.runs} runs)  ${r.change >= 0 ? "+" : ""}${(r.change * 100).toFixed(1)}%${r.regressed ? "  SLOWER >15%" : ""}`).join("\n");
}

function append(dir, record) {
  const target = path.resolve(dir);
  fs.mkdirSync(target, { recursive: true });
  const file = path.join(target, FILE_NAME);
  fs.appendFileSync(file, JSON.stringify(record) + "\n");
  return file;
}

function main(argv) {
  const arg = (name) => argv.indexOf(name);
  const dirIdx = arg("--dir");
  const dir = dirIdx >= 0 && argv[dirIdx + 1] ? argv[dirIdx + 1] : path.join(ROOT, ".local", "bench");
  const cmpIdx = arg("--compare");
  const doCompare = cmpIdx >= 0 || argv.includes("--fail-on-regress");
  let last = DEFAULT_LAST;
  if (cmpIdx >= 0 && /^\d+$/.test(argv[cmpIdx + 1] || "")) last = Math.max(1, parseInt(argv[cmpIdx + 1], 10));

  const history = readHistory(path.join(path.resolve(dir), FILE_NAME));
  const record = buildRecord(benchmarks());
  for (const [name, v] of Object.entries(record.results)) console.log(`${name.padEnd(28)} median ${String(v.median_ms).padStart(10)} ms   p95 ${String(v.p95_ms).padStart(10)} ms   (${v.iterations} iterations)`);
  let regressed = false;
  if (doCompare) {
    const rows = compare(record, history, last);
    console.log("\n" + formatCompare(rows));
    regressed = rows.some((r) => r.regressed);
  }
  if (!argv.includes("--no-write")) append(dir, record);
  if (regressed && argv.includes("--fail-on-regress")) process.exitCode = 1;
}

module.exports = { median, p95, prng, measure, buildRecord, validateRecord, readHistory, compare, formatCompare, append, FILE_NAME, THRESHOLD, SCHEMA };

if (require.main === module) main(process.argv.slice(2));
