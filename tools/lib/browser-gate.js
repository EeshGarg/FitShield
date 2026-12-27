"use strict";
/*
 * Decides whether a real browser may be launched on this machine right now.
 *
 * Real-Firefox tests and audits are heavy. On a machine short of RAM they push it
 * into swap, so locally they are skipped, visibly, and run on CI instead.
 *
 *   CI set                      -> always allowed (CI never skips them)
 *   FS_REAL_BROWSER=1           -> allowed (explicit override)
 *   FS_REAL_BROWSER=0           -> refused  (explicit override)
 *   otherwise                   -> allowed when free RAM >= reserve + browser need
 *
 * Pure: every input is a parameter (see test/browser-gate.test.js).
 */
const MIB = 1024 * 1024;
const DEFAULT_RESERVE_BYTES = 2048 * MIB;
const DEFAULT_NEED_BYTES = 4096 * MIB;

const SKIP_REASON = "skipped: real browser not launched under memory pressure — runs on CI";

const isTruthy = (v) => typeof v === "string" && v.trim() !== "" && v.trim() !== "0" && v.trim().toLowerCase() !== "false";

/**
 * @param {{freeBytes:number, env?:object, reserveBytes?:number, needBytes?:number}} input
 * @returns {{allowed:boolean, reason:string, why:string}}
 */
function decideRealBrowser(input) {
  const env = input.env || {};
  const ok = (why) => ({ allowed: true, reason: "", why });
  const no = (why, reason = SKIP_REASON) => ({ allowed: false, reason, why });

  if (isTruthy(env.CI)) return ok("CI");

  const override = String(env.FS_REAL_BROWSER === undefined ? "" : env.FS_REAL_BROWSER).trim().toLowerCase();
  if (override === "1" || override === "true") return ok("FS_REAL_BROWSER=1");
  if (override === "0" || override === "false") return no("FS_REAL_BROWSER=0", "skipped: real browser disabled by FS_REAL_BROWSER=0 — runs on CI");

  const reserve = input.reserveBytes === undefined ? DEFAULT_RESERVE_BYTES : input.reserveBytes;
  const need = input.needBytes === undefined ? DEFAULT_NEED_BYTES : input.needBytes;
  const free = Number.isFinite(input.freeBytes) ? input.freeBytes : Infinity;

  return free >= reserve + need
    ? ok("enough free memory")
    : no(`free ${Math.round(free / MIB)} MiB < ${Math.round((reserve + need) / MIB)} MiB`);
}

/** The decision for this machine, from live free memory and the process environment. */
function realBrowserDecision() {
  return decideRealBrowser({ freeBytes: require("os").freemem(), env: process.env });
}

module.exports = { decideRealBrowser, realBrowserDecision, SKIP_REASON, DEFAULT_RESERVE_BYTES, DEFAULT_NEED_BYTES };
