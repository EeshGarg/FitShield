#!/usr/bin/env node
"use strict";
/*
 * Combines the shards of one mutation run into one summary. Each input is a
 * shard's JSON report or its console log (the "shard-result" line). See
 * tools/README.md.
 *
 *   node tools/mutation-merge.js [--report out.json] shard1 shard2 ...
 *
 * Exit status: 0 every mutant of the run is covered exactly once, 1 shards or
 * mutants are missing or incomplete, 2 the inputs cannot be combined.
 */
const fs = require("fs");
const path = require("path");
const { tally, group, RESULT_MARK } = require("./mutation-test");

/** One shard from a report or a log, as { shard, mutantSet, complete, aborted, results }. */
function readShard(text, name) {
  const at = text.lastIndexOf(RESULT_MARK);
  let data;
  try {
    data = JSON.parse(at === -1 ? text.replace(/^\uFEFF/, "") : text.slice(at + RESULT_MARK.length).split("\n")[0]);
  } catch (error) {
    throw new Error(`${name}: no shard report or shard-result line (a run that was killed prints none)`);
  }
  if (!data.shard || !data.mutantSet) throw new Error(`${name}: not a shard of a sharded run`);
  const results = data.rows
    ? data.rows.map(([id, status, fn]) => ({ id, status, function: fn, file: id.replace(/:\d+:\d+:[^:]*$/, "") }))
    : data.results;
  return { name, shard: data.shard, mutantSet: data.mutantSet, complete: data.complete, aborted: data.aborted, results };
}

function mergeShards(shards) {
  if (!shards.length) throw new Error("no shards given");
  const [first] = shards;
  const byIndex = new Map();
  const results = new Map();
  for (const s of shards) {
    if (s.shard.count !== first.shard.count || s.mutantSet.sha1 !== first.mutantSet.sha1) {
      throw new Error(`${s.name} and ${first.name} are shards of different runs (shard count or mutant set differs)`);
    }
    if (byIndex.has(s.shard.index)) throw new Error(`${s.name}: shard ${s.shard.index} given twice`);
    byIndex.set(s.shard.index, s);
    for (const r of s.results) {
      if (results.has(r.id)) throw new Error(`${s.name}: ${r.id} is in two shards`);
      results.set(r.id, r);
    }
  }
  const all = [...results.values()].sort((a, b) => (a.id < b.id ? -1 : 1));
  const missingShards = Array.from({ length: first.shard.count }, (_, i) => i + 1).filter((i) => !byIndex.has(i));
  const missingMutants = first.mutantSet.count - all.length;
  return {
    version: 1,
    complete: !missingShards.length && missingMutants === 0 && shards.every((s) => s.complete),
    shards: first.shard.count,
    missingShards,
    missingMutants,
    mutantSet: first.mutantSet,
    totals: tally(all),
    files: group(all, (r) => r.file),
    functions: group(all, (r) => `${r.file}#${r.function || "(top level)"}`),
    aborted: shards.flatMap((s) => s.aborted || []),
    results: all
  };
}

function summarize(m) {
  const score = (x) => (x.score === null ? "n/a" : `${x.score}%`);
  const line = (name, x) => `  ${score(x).padStart(6)}  ${x.killed + x.timeout}/${x.killed + x.timeout + x.survived}  ${name}`;
  const t = m.totals;
  const out = [
    `mutation-merge: ${t.mutants} of ${m.mutantSet.count} mutant(s) from ${m.shards - m.missingShards.length} of ${m.shards} shard(s): ` +
      `${t.killed} killed, ${t.timeout} timed out (counted as killed), ${t.survived} survived, ${t.error} error(s); score ${score(t)}`
  ];
  if (!m.complete) out.push(`INCOMPLETE: missing shard(s) ${m.missingShards.join(", ") || "none"}; ${m.missingMutants} mutant(s) without a result.`);
  out.push("Score per file:", ...Object.entries(m.files).map(([k, v]) => line(k, v)));
  out.push("Score per function:", ...Object.entries(m.functions).map(([k, v]) => line(k, v)));
  for (const a of m.aborted) out.push(`Not mutated: ${a.file}: ${a.reason}`);
  for (const r of m.results) if (r.status !== "killed") out.push(`${r.status}: ${r.id}`);
  return out.join("\n");
}

function main(argv) {
  let out = null;
  const inputs = [];
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === "--report") {
      if (!argv[++i]) throw new Error("--report needs a value");
      out = path.resolve(argv[i]);
    } else if (argv[i].startsWith("--")) throw new Error(`unknown argument ${argv[i]}`);
    else inputs.push(argv[i]);
  }
  const merged = mergeShards(inputs.map((f) => readShard(fs.readFileSync(f, "utf8"), f)));
  if (out) {
    fs.mkdirSync(path.dirname(out), { recursive: true });
    fs.writeFileSync(out, `${JSON.stringify(merged, null, 2)}\n`);
  }
  console.log(summarize(merged));
  return merged.complete ? 0 : 1;
}

if (require.main === module) {
  try {
    process.exitCode = main(process.argv.slice(2));
  } catch (error) {
    console.error(`mutation-merge: ${error.message}`);
    process.exitCode = 2;
  }
}

module.exports = { readShard, mergeShards, summarize, main };
