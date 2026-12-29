"use strict";
/*
 * Process handling for tools/mutation-test.js: memory-aware admission, a
 * bounded pool, and running one batch of test files that can be stopped.
 * Every external input (free memory, sleep) can be injected.
 */
const os = require("os");
const { spawn, spawnSync } = require("child_process");
const fs = require("fs");

const GIB = 1024 * 1024 * 1024;
const DEFAULT_MIN_FREE_GIB = 2.5;
const PER_WORKER_BYTES = GIB;
const FIRST_BACKOFF_MS = 250;
const MAX_BACKOFF_MS = 5000;
// How long a child that has exited, or has been killed, may take to close its
// output before the result is taken without it.
const CLOSE_GRACE_MS = 5000;
const TASKKILL_TIMEOUT_MS = 20000;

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

/** Every descendant of `pid`, from /proc or ps. Test runs may nest process groups. */
function descendants(pid) {
  const parents = [];
  try {
    for (const name of fs.readdirSync("/proc")) {
      if (!/^\d+$/.test(name)) continue;
      try {
        const stat = fs.readFileSync(`/proc/${name}/stat`, "utf8");
        parents.push([Number(name), Number(stat.slice(stat.lastIndexOf(")") + 2).split(" ")[1])]);
      } catch (e) {
        // exited meanwhile
      }
    }
  } catch (e) {
    const r = spawnSync("ps", ["-A", "-o", "pid=,ppid="], { encoding: "utf8", timeout: 10000 });
    for (const line of String(r.stdout || "").split("\n")) parents.push(line.trim().split(/\s+/).map(Number));
  }
  const found = new Set([pid]);
  for (let grew = true; grew; ) {
    grew = false;
    for (const [child, parent] of parents) {
      if (found.has(parent) && !found.has(child)) {
        found.add(child);
        grew = true;
      }
    }
  }
  found.delete(pid);
  return [...found];
}

/**
 * Kills a child and everything it started. Never blocks the event loop, and
 * resolves even when the system kill tool hangs or is refused: the child itself
 * is always terminated directly as well, which on Windows also ends the
 * processes node started from it (libuv puts them in a kill-on-close job).
 */
function killTree(child, { spawnKill = spawn, platform = process.platform, timeoutMs = TASKKILL_TIMEOUT_MS } = {}) {
  if (!child.pid) return Promise.resolve();
  if (platform !== "win32") {
    for (const pid of [-child.pid, ...descendants(child.pid), child.pid]) {
      try {
        process.kill(pid, "SIGKILL");
      } catch (e) {
        // already gone
      }
    }
    return Promise.resolve();
  }
  return new Promise((resolve) => {
    let killer = null;
    let timer = null;
    let done = false;
    const finish = () => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      child.kill("SIGKILL");
      resolve();
    };
    try {
      killer = spawnKill("taskkill", ["/pid", String(child.pid), "/T", "/F"], { stdio: "ignore", windowsHide: true });
    } catch (e) {
      return finish();
    }
    timer = setTimeout(() => {
      killer.kill();
      finish();
    }, timeoutMs);
    killer.on("error", finish);
    killer.on("close", finish);
  });
}

/** The test child environment: no browsers, no inherited runner or git state. */
function childEnv(tmpDir, extra = {}, base = process.env) {
  const env = { ...base, FS_REAL_BROWSER: "0", TMPDIR: tmpDir, TMP: tmpDir, TEMP: tmpDir };
  // A test that runs a tool must not inherit this run's shard.
  for (const name of ["SHARD_INDEX", "SHARD_COUNT"]) delete env[name];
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
 * It resolves even if the process tree cannot be killed or something keeps the
 * output open; `leaked: true` then says so.
 */
function runTests({ cwd, files, tmpDir, timeoutMs, signal, failFast = true, env, kill = killTree, graceMs = CLOSE_GRACE_MS, spawnChild = spawn }) {
  return new Promise((resolve) => {
    if (signal && signal.aborted) return resolve({ status: "cancelled", failed: [] });
    const args = ["--test", "--test-concurrency=1", "--test-reporter=tap", "--test-reporter-destination=stdout", ...files];
    let child;
    try {
      child = spawnChild(process.execPath, args, {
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
    let settled = false;
    let grace = null;
    const judge = (code) => outcome || (code === 0 && !failed.length ? "passed" : "failed");
    // 'close' waits for every holder of the output pipe, so it may never come.
    const abandonAfterGrace = (code) => {
      clearTimeout(grace);
      grace = setTimeout(() => {
        child.stdout.destroy();
        child.unref();
        finish({ status: judge(code), failed, leaked: true });
      }, graceMs);
    };
    const stop = (why) => {
      if (outcome || settled) return;
      outcome = why;
      Promise.resolve(kill(child)).finally(() => {
        if (!settled) abandonAfterGrace(null);
      });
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
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      clearTimeout(grace);
      if (signal) signal.removeEventListener("abort", onAbort);
      resolve(result);
    };
    child.on("error", (error) => finish({ status: "error", failed, message: error.message }));
    child.on("exit", (code) => {
      if (!settled) abandonAfterGrace(code);
    });
    child.on("close", (code) => finish({ status: judge(code), failed }));
  });
}

module.exports = { GIB, DEFAULT_MIN_FREE_GIB, descendants, canAdmit, poolSize, runPool, runTests, killTree, childEnv, delay };
