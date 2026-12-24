#!/usr/bin/env node
"use strict";
/*
 * Micro-benchmarks of the product's hot paths, for docs/PARALLELISM.md.
 * Not a test and not part of validate: wall-clock numbers are evidence for a
 * decision, never an assertion (see test/performance-budgets.test.js for the
 * deterministic budgets). Each case is a few hundred ms. Usage:
 *   node tools/bench-hotpaths.js [--json]
 * Reports the median and minimum of N runs, in milliseconds.
 */
const fs = require("fs");
const path = require("path");
const vm = require("vm");

const ROOT = path.join(__dirname, "..");
const { loadBackground } = require("../test/helpers/background-harness.js");
const core = require("../extension/fitshield-core.js");

function measure(label, fn, runs = 15) {
  fn(); // warm up
  const t = [];
  for (let i = 0; i < runs; i += 1) {
    const s = process.hrtime.bigint();
    fn();
    t.push(Number(process.hrtime.bigint() - s) / 1e6);
  }
  t.sort((a, b) => a - b);
  return { label, median: +t[t.length >> 1].toFixed(3), min: +t[0].toFixed(3), runs };
}

const results = [];
const read = (p) => fs.readFileSync(path.join(ROOT, p), "utf8");

// 1. Blocklist parse + record build (what the worker does on every cold start).
const entriesAll = ["delivery", "fast-food"].flatMap((n) => JSON.parse(read(`data/blocklists/${n}.json`)).entries);
results.push(measure("blocklist JSON.parse (2 files)", () => {
  ["delivery", "fast-food"].forEach((n) => JSON.parse(read(`data/blocklists/${n}.json`)));
}));
const records = require("../extension/blocklist-records.js");
const engine = require("../FS Engine/index.js");
results.push(measure(`buildSiteRecords (${entriesAll.length} entries)`, () => records.buildSiteRecords(entriesAll, engine)));

// 2. Rule generation: the real worker, catalog + createRules over every brand.
const bg = loadBackground();
const run = async () => { await bg.evalIn("ensureBlocklistsLoaded()"); return bg; };
run().then(async () => {
  const body = `(function(){const s=Object.assign({},FitShieldCore.readSettings({}),{deliverySites:DELIVERY_SITES,fastFoodSites:FAST_FOOD_SITES});return createRules(s,"0123456789abcdef").length;})()`;
  const n = await bg.evalIn(body);
  const ctx = bg.context;
  const script = new vm.Script(body);
  results.push(measure(`createRules (${n} rules, default settings)`, () => script.runInContext(ctx)));

  // 3. Normalising a large custom list (cap 500) and a 5,000-line paste.
  const list = Array.from({ length: 500 }, (_, i) => ({ domain: `https://WWW.Site-${i}.Example${i % 7}.com/path?x=1`, enabled: true }));
  results.push(measure("normalizeCustomSites (500 entries)", () => core.normalizeCustomSites(list)));
  const paste = Array.from({ length: 5000 }, (_, i) => `site-${i}.example.com`);
  results.push(measure("normalizeCustomSites (5000-line paste, capped at 500)", () => core.normalizeCustomSites(paste)));
  results.push(measure("readSettings (default + 500 custom)", () => core.readSettings({ customSites: list })));

  // 4. i18n: parse the largest locale file; en (the fallback) as well.
  const dirs = fs.readdirSync(path.join(ROOT, "extension/_locales"));
  const sizes = dirs.map((d) => [d, fs.statSync(path.join(ROOT, `extension/_locales/${d}/messages.json`)).size]).sort((a, b) => b[1] - a[1]);
  results.push(measure(`locale JSON.parse (largest: ${sizes[0][0]}, ${sizes[0][1]} B)`, () => JSON.parse(read(`extension/_locales/${sizes[0][0]}/messages.json`))));
  results.push(measure(`locale JSON.parse (en, ${sizes.find((s) => s[0] === "en")[1]} B)`, () => JSON.parse(read("extension/_locales/en/messages.json"))));

  // 5. Android package matching: JVM parses with org.json; this is the same shape in JS.
  const raw = read("android/app/src/main/assets/android-packages.json");
  const parsed = JSON.parse(raw);
  const pk = parsed.packages || parsed;
  const keys = Object.keys(pk);
  results.push(measure(`android-packages JSON.parse (${keys.length} packages, ${raw.length} B)`, () => JSON.parse(raw)));
  const map = new Map(Object.entries(pk));
  results.push(measure("android package match x10000 (Map lookup)", () => { let h = 0; for (let i = 0; i < 10000; i += 1) if (map.get(keys[i % keys.length] + (i & 1 ? "x" : ""))) h += 1; return h; }));

  if (process.argv.includes("--json")) console.log(JSON.stringify(results, null, 2));
  else for (const r of results) console.log(`${r.label.padEnd(62)} median ${String(r.median).padStart(8)} ms   min ${String(r.min).padStart(8)} ms`);
}).catch((e) => { console.error(e); process.exitCode = 1; });
