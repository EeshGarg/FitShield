"use strict";
/*
 * Chooses how many test FILES node --test runs at once.
 *
 * Node's default is availableParallelism() - 1 regardless of memory. Several
 * files start a Firefox or a large vm context, so on a machine that is short
 * of RAM an unbounded default pushes it into swap. The choice here is
 *
 *   min(cpus - 1, floor((freeBytes - reserveBytes) / perFileBytes)), floor 1
 *
 * On a 4 vCPU / 16 GB CI runner that is 3, which is also Node's default, so CI
 * behaviour is unchanged. The result only affects scheduling: every file still
 * runs in its own process, so pass/fail is the same at any value.
 *
 * Pure: every input is a parameter (see test/test-concurrency.test.js).
 */
const MIB = 1024 * 1024;
const DEFAULT_PER_FILE_BYTES = 768 * MIB;
const DEFAULT_RESERVE_BYTES = 2048 * MIB;

function parsePositiveInt(value) {
  if (typeof value !== "string" || !/^\s*\d+\s*$/.test(value)) return null;
  const n = Number(value);
  return n >= 1 && Number.isSafeInteger(n) ? n : null;
}

/** A --test-concurrency[=n] already present in the arguments wins over all. */
function explicitFromArgs(args) {
  for (let i = 0; i < args.length; i += 1) {
    const a = String(args[i]);
    if (a === "--test-concurrency") return parsePositiveInt(String(args[i + 1])) || true;
    if (a.startsWith("--test-concurrency=")) return parsePositiveInt(a.slice(a.indexOf("=") + 1)) || true;
  }
  return null;
}

/**
 * @param {{cpus:number, freeBytes:number, env?:object, perFileBytes?:number, reserveBytes?:number}} input
 * @returns {{value:number, reason:string}}
 */
function chooseConcurrency(input) {
  const env = input.env || {};
  const override = parsePositiveInt(env.FS_TEST_CONCURRENCY);
  if (override !== null) return { value: override, reason: "FS_TEST_CONCURRENCY" };

  const cpus = Number.isFinite(input.cpus) && input.cpus >= 1 ? Math.floor(input.cpus) : 1;
  const perFile = parsePositiveInt(String(env.FS_TEST_FILE_MB)) !== null
    ? parsePositiveInt(String(env.FS_TEST_FILE_MB)) * MIB
    : input.perFileBytes || DEFAULT_PER_FILE_BYTES;
  const reserve = input.reserveBytes === undefined ? DEFAULT_RESERVE_BYTES : input.reserveBytes;
  const free = Number.isFinite(input.freeBytes) ? input.freeBytes : Infinity;

  const byCpu = Math.max(1, cpus - 1);
  const byMem = Math.max(1, Math.floor(Math.max(0, free - reserve) / perFile));
  const value = Math.min(byCpu, byMem);
  return { value, reason: byMem < byCpu ? `memory (${byMem} by RAM, ${byCpu} by CPU)` : `cpu (${byCpu} by CPU, ${byMem} by RAM)` };
}

module.exports = { chooseConcurrency, explicitFromArgs, parsePositiveInt, DEFAULT_PER_FILE_BYTES, DEFAULT_RESERVE_BYTES };
