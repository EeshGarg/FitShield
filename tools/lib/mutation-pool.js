"use strict";
/*
 * Process handling for tools/mutation-test.js: memory-aware admission, a
 * bounded pool, and running one batch of test files that can be stopped.
 * Every external input (free memory, sleep) can be injected.
 */
const os = require("os");
const { spawn, spawnSync } = require("child_process");

const GIB = 1024 * 1024 * 1024;
const DEFAULT_MIN_FREE_GIB = 2.5;
const PER_WORKER_BYTES = GIB;
const FIRST_BACKOFF_MS = 250;
const MAX_BACKOFF_MS = 5000;

/** May another worker start? Free memory must be ABOVE base + 1 GiB per running worker. */
function canAdmit({ freeBytes, running, minFreeBytes = DEFAULT_MIN_FREE_GIB * GIB }) {
  return freeBytes > minFreeBytes + running * PER_WORKER_BYTES;
}

/** min(cpus - 2, requested), never below 1. */
function poolSize(requested, cpus = os.availableParallelism()) {
  const limit = Math.max(1, cpus - 2);
  return Math.max(1, Math.min(limit, requested || limit));
}

const delay = (ms, signal) =>
  new Promise((resolve) => {
    if (signal && signal.aborted) return resolve();
    const done = () => {
      clearTimeout(timer);
      if (signal) signal.removeEventListener("abort", done);
      resolve();
    };
    const timer = setTimeout(done, ms);
    if (signal) signal.addEventListener("abort", done);
  });

/**
 * Runs `task(item, slot)` for every item with at most `size` at once. Memory is
 * re-checked before EVERY start; a refusal waits (bounded backoff, or until a
 * running task ends) and tries again. Aborting stops new starts; the promise
 * settles only after the running tasks have. A task that throws stops the pool.
 */
async function runPool({ items, size, task, signal, minFreeBytes, freemem = os.freemem, sleep = delay, onWait }) {
  const free = Array.from({ length: size }, (_, i) => i);
  const active = new Set();
  let next = 0;
  let failure = null;
  let backoff = FIRST_BACKOFF_MS;
  const stopped = () => failure !== null || Boolean(signal && signal.aborted);

  while (next < items.length && !stopped()) {
    if (!free.length) {
      await Promise.race(active);
      continue;
    }
    if (!canAdmit({ freeBytes: freemem(), running: active.size, minFreeBytes })) {
      if (onWait) onWait(active.size);
      const wake = new AbortController();
      const abort = () => wake.abort();
      if (signal) signal.addEventListener("abort", abort);
      await Promise.race([sleep(backoff, wake.signal), ...active]);
      wake.abort();
      if (signal) signal.removeEventListener("abort", abort);
      backoff = Math.min(MAX_BACKOFF_MS, backoff * 2);
      continue;
    }
    backoff = FIRST_BACKOFF_MS;
    const item = items[next++];
    const slot = free.shift();
    const run = Promise.resolve()
      .then(() => task(item, slot))
      .catch((error) => {
        failure = failure || error;
      })
      .then(() => {
        free.push(slot);
        active.delete(run);
      });
    active.add(run);
  }
  await Promise.all(active);
  if (failure) throw failure;
}

/** Kills a child and everything it started. */
function killTree(child) {
  if (!child.pid) return;
  if (process.platform === "win32") {
    spawnSync("taskkill", ["/pid", String(child.pid), "/T", "/F"], { stdio: "ignore" });
  } else {
    try {
      process.kill(-child.pid, "SIGKILL");
    } catch (e) {
      child.kill("SIGKILL");
    }
  }
}

/** The test child environment: no browsers, no inherited runner or git state. */
function childEnv(tmpDir, extra = {}, base = process.env) {
  const env = { ...base, FS_REAL_BROWSER: "0", TMPDIR: tmpDir, TMP: tmpDir, TEMP: tmpDir };
  // CI would override FS_REAL_BROWSER=0 (tools/lib/browser-gate.js).
  for (const name of ["CI", "FS_CHROMIUM_ALLOWED", "FS_CHROME", "FS_FIREFOX", "NODE_TEST_CONTEXT", "NODE_V8_COVERAGE", "GIT_DIR", "GIT_WORK_TREE", "GIT_INDEX_FILE"]) {
    delete env[name];
  }
  return { ...env, ...extra };
}

const FAILED_LINE = /^\s*not ok \d+(?: - (.*))?$/;

/**
 * Runs `node --test` on `files` in `cwd` and stops at the first failing test
 * unless `failFast` is false. Resolves (never rejects) to
 * { status: "passed"|"failed"|"timeout"|"cancelled"|"error", failed: [names] }.
 */
function runTests({ cwd, files, tmpDir, timeoutMs, signal, failFast = true, env }) {
  return new Promise((resolve) => {
    if (signal && signal.aborted) return resolve({ status: "cancelled", failed: [] });
    const args = ["--test", "--test-concurrency=1", "--test-reporter=tap", "--test-reporter-destination=stdout", ...files];
    let child;
    try {
      child = spawn(process.execPath, args, {
        cwd,
        env: childEnv(tmpDir, env),
        stdio: ["ignore", "pipe", "ignore"],
        detached: process.platform !== "win32",
        windowsHide: true
      });
    } catch (error) {
      return resolve({ status: "error", failed: [], message: error.message });
    }
    const failed = [];
    let pending = "";
    let outcome = null;
    const stop = (why) => {
      if (outcome) return;
      outcome = why;
      killTree(child);
    };
    const onAbort = () => stop("cancelled");
    const timer = setTimeout(() => stop("timeout"), timeoutMs);
    if (signal) signal.addEventListener("abort", onAbort);
    child.stdout.setEncoding("utf8");
    child.stdout.on("data", (chunk) => {
      const lines = (pending + chunk).split("\n");
      pending = lines.pop();
      for (const line of lines) {
        const m = FAILED_LINE.exec(line.replace(/\r$/, ""));
        if (!m || / # (TODO|SKIP)\b/i.test(line)) continue;
        failed.push(m[1] || "(unnamed test)");
        if (failFast) stop("failed");
      }
    });
    const finish = (result) => {
      clearTimeout(timer);
      if (signal) signal.removeEventListener("abort", onAbort);
      resolve(result);
    };
    child.on("error", (error) => finish({ status: "error", failed, message: error.message }));
    child.on("close", (code) => {
      if (outcome) finish({ status: outcome, failed });
      else finish({ status: code === 0 && !failed.length ? "passed" : "failed", failed });
    });
  });
}

module.exports = { GIB, DEFAULT_MIN_FREE_GIB, canAdmit, poolSize, runPool, runTests, killTree, childEnv, delay };
