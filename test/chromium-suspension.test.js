"use strict";
/**
 * The Chromium circuit breaker (tools/lib/cdp.js). Pure node: child_process.spawn
 * is stubbed, so no browser is ever started by this file.
 */

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const childProcess = require("node:child_process");

const ENV_KEYS = ["FS_CHROMIUM_SUSPEND_FILE", "FS_CHROMIUM_SUSPENDED", "FS_CHROMIUM_ALLOWED", "CI", "FS_CHROME"];

function withEnv(env, fn) {
  const saved = {};
  ENV_KEYS.forEach((k) => {
    saved[k] = process.env[k];
    delete process.env[k];
  });
  Object.assign(process.env, env);

  return Promise.resolve(fn()).finally(() => {
    ENV_KEYS.forEach((k) => (saved[k] === undefined ? delete process.env[k] : (process.env[k] = saved[k])));
  });
}

/** Load cdp.js with spawn replaced by a recorder that throws if reached. */
function loadCdp() {
  const calls = [];
  const realSpawn = childProcess.spawn;

  childProcess.spawn = (...args) => {
    calls.push(args);
    throw new Error("stub spawn reached");
  };

  const file = require.resolve("../tools/lib/cdp.js");
  delete require.cache[file];
  const cdp = require(file);

  return { cdp, calls, restore: () => (childProcess.spawn = realSpawn) };
}

function scratch() {
  return fs.mkdtempSync(path.join(os.tmpdir(), "fs-suspend-test-"));
}

// A stand-in binary path that exists, so a missing marker reaches spawn.
const FAKE_BINARY = process.execPath;

test("marker file present: launch rejects with CHROMIUM_SUSPENDED before any spawn", async () => {
  const dir = scratch();
  const marker = path.join(dir, "marker");
  fs.writeFileSync(marker, "incident reason text\n");
  const { cdp, calls, restore } = loadCdp();

  try {
    await withEnv({ FS_CHROMIUM_SUSPEND_FILE: marker }, async () => {
      await assert.rejects(cdp.launch({ chrome: FAKE_BINARY }), (error) => {
        assert.equal(error.code, "CHROMIUM_SUSPENDED");
        assert.match(error.message, /incident reason text/);
        assert.match(error.message, /delete/i);
        return true;
      });
      assert.match(cdp.browserSkipReason(), /^SUSPENDED \(Chromium automation suspended on this machine: incident reason text/);
    });
    assert.equal(calls.length, 0, "spawn must never be called while suspended");
  } finally {
    restore();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("FS_CHROMIUM_SUSPENDED set: same refusal, no spawn", async () => {
  const dir = scratch();
  const { cdp, calls, restore } = loadCdp();

  try {
    await withEnv({ FS_CHROMIUM_SUSPEND_FILE: path.join(dir, "absent"), FS_CHROMIUM_SUSPENDED: "1" }, async () => {
      await assert.rejects(cdp.launch({ chrome: FAKE_BINARY }), { code: "CHROMIUM_SUSPENDED" });
    });
    await withEnv({ FS_CHROMIUM_SUSPEND_FILE: path.join(dir, "absent"), FS_CHROMIUM_SUSPENDED: "0", FS_CHROMIUM_ALLOWED: "1" }, async () => {
      assert.equal(cdp.chromiumSuspension(), null, "an explicit 0 does not suspend");
    });
    assert.equal(calls.length, 0);
  } finally {
    restore();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// Launching is opt-in: "no suspension" alone no longer permits a spawn.
test("allowed and not suspended: launch proceeds to spawn", async () => {
  const dir = scratch();
  const { cdp, calls, restore } = loadCdp();

  try {
    await withEnv({ FS_CHROMIUM_SUSPEND_FILE: path.join(dir, "absent"), FS_CHROMIUM_ALLOWED: "1" }, async () => {
      assert.equal(cdp.chromiumSuspension(), null);
      await assert.rejects(cdp.launch({ chrome: FAKE_BINARY }), /stub spawn reached/);
    });
    assert.equal(calls.length, 1, "the stubbed spawn is reached exactly once");
  } finally {
    restore();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("CI: a suspension fails instead of skipping", async () => {
  const dir = scratch();
  const marker = path.join(dir, "marker");
  fs.writeFileSync(marker, "reason");
  const { cdp, restore } = loadCdp();
  const { Reporter } = require("../tools/lib/report");

  try {
    await withEnv({ FS_CHROMIUM_SUSPEND_FILE: marker, CI: "true", FS_CHROME: FAKE_BINARY }, async () => {
      assert.equal(cdp.browserSkipReason(), null, "tests must not skip in CI; launch() then fails them");
      const r = cdp.reportSuspended(new Reporter("x"), "some audit", new Error("boom"));
      assert.equal(r.errors.length, 1);
      assert.equal(r.warnings.length, 0);
    });
    await withEnv({ FS_CHROMIUM_SUSPEND_FILE: marker }, async () => {
      const r = cdp.reportSuspended(new Reporter("x"), "some audit", new Error("boom"));
      assert.equal(r.errors.length, 0);
      assert.match(r.warnings[0], /SUSPENDED/);
    });
  } finally {
    restore();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("validate-all names suspended audits distinctly from plain skips", () => {
  const { classify } = require("../tools/validate-all.js");
  const { Reporter } = require("../tools/lib/report");

  const clean = new Reporter("clean");
  const suspended = new Reporter("a11y").warn("computed-tree accessibility audit SUSPENDED (Chromium automation suspended on this machine: r)");
  const plain = new Reporter("ff").warn("no Firefox found — checks skipped");
  const result = classify([clean, suspended, plain]);

  assert.deepEqual(result.suspended.map((r) => r.name), ["a11y"]);
  assert.deepEqual(result.skipped.map((r) => r.name), ["a11y", "ff"]);
});

// ---------------------------------------------------------------------------
// Browser reuse and process hygiene: spawn and WebSocket are faked, so no
// browser is started by anything below.
// ---------------------------------------------------------------------------
const { EventEmitter } = require("node:events");

// The stubbed launches below are not real browsers; keep them out of the
// "chromium launches: N" figure that real runs print at exit.
process.env.FS_QUIET_LAUNCH_COUNT = "1";

const REUSE_ENV_KEYS = ["FS_CHROMIUM_SUSPEND_FILE", "FS_CHROMIUM_SUSPENDED", "FS_CHROMIUM_ALLOWED", "FS_CHROME"];

function fakeEnvironment() {
  const saved = {};
  REUSE_ENV_KEYS.forEach((k) => {
    saved[k] = process.env[k];
    delete process.env[k];
  });
  // Point the marker at a path that cannot exist so a real marker on the host
  // does not interfere with the logic under test.
  process.env.FS_CHROMIUM_SUSPEND_FILE = require("node:path").join(require("node:os").tmpdir(), "fs-no-such-marker-xyz");

  // These tests exercise launch mechanics, so they opt in; spawn is faked below.
  process.env.FS_CHROMIUM_ALLOWED = "1";

  const procs = [];
  const sent = [];
  const realSpawn = childProcess.spawn;
  const realWebSocket = global.WebSocket;
  let ctx = 0;
  let tgt = 0;

  childProcess.spawn = () => {
    const proc = new EventEmitter();
    proc.stderr = new EventEmitter();
    proc.killed = false;
    proc.kill = () => {
      proc.killed = true;
      proc.emit("exit", 0);
    };
    procs.push(proc);
    setImmediate(() => proc.stderr.emit("data", Buffer.from("DevTools listening on ws://127.0.0.1:1/devtools/browser/x\n")));
    return proc;
  };

  global.WebSocket = class {
    constructor() {
      this.l = {};
      setImmediate(() => (this.l.open || []).forEach((f) => f()));
    }

    addEventListener(type, fn) {
      (this.l[type] = this.l[type] || []).push(fn);
    }

    close() {}

    send(data) {
      const msg = JSON.parse(data);
      sent.push(msg);
      const results = {
        "Target.createBrowserContext": () => ({ browserContextId: `ctx${++ctx}` }),
        "Target.createTarget": () => ({ targetId: `t${++tgt}` }),
        "Target.attachToTarget": () => ({ sessionId: `s${tgt}` })
      };
      const result = (results[msg.method] || (() => ({})))();
      setImmediate(() => (this.l.message || []).forEach((f) => f({ data: JSON.stringify({ id: msg.id, result }) })));
    }
  };

  const file = require.resolve("../tools/lib/cdp.js");
  delete require.cache[file];
  const cdp = require(file);

  return {
    cdp,
    procs,
    sent,
    restore() {
      childProcess.spawn = realSpawn;
      global.WebSocket = realWebSocket;
      REUSE_ENV_KEYS.forEach((k) => (saved[k] === undefined ? delete process.env[k] : (process.env[k] = saved[k])));
      delete require.cache[file];
    }
  };
}

const BIN = process.execPath;

test("shared() starts one process for equal options and a new one for different options", async () => {
  const env = fakeEnvironment();

  try {
    const a = await env.cdp.shared({ chrome: BIN });
    const b = await env.cdp.shared({ chrome: BIN });
    assert.equal(a, b, "same options reuse the same browser");
    assert.equal(env.procs.length, 1);
    assert.equal(env.cdp.launchCount(), 1);

    await env.cdp.shared({ chrome: BIN, headless: false });
    assert.equal(env.procs.length, 2, "different options need a different browser");

    await env.cdp.shared({ chrome: BIN, headless: false, profileDir: require("node:os").tmpdir() });
    assert.equal(env.procs.length, 3, "a different profile directory needs a different browser");

    await env.cdp.closeShared();
    assert.ok(env.procs.every((p) => p.killed), "closeShared() leaves no browser running");

    await env.cdp.shared({ chrome: BIN });
    assert.equal(env.procs.length, 4, "after closeShared a new browser is started");
    await env.cdp.closeShared();
  } finally {
    env.restore();
  }
});

test("shared(): concurrent callers get one launch", async () => {
  const env = fakeEnvironment();

  try {
    const [a, b, c] = await Promise.all([env.cdp.shared({ chrome: BIN }), env.cdp.shared({ chrome: BIN }), env.cdp.shared({ chrome: BIN })]);
    assert.ok(a === b && b === c);
    assert.equal(env.procs.length, 1);
    await env.cdp.closeShared();
  } finally {
    env.restore();
  }
});

test("shared() never bypasses the circuit breaker and does not cache the refusal", async () => {
  const env = fakeEnvironment();

  try {
    process.env.FS_CHROMIUM_SUSPENDED = "1";
    await assert.rejects(env.cdp.shared({ chrome: BIN }), { code: "CHROMIUM_SUSPENDED" });
    await assert.rejects(env.cdp.shared({ chrome: BIN }), { code: "CHROMIUM_SUSPENDED" });
    assert.equal(env.procs.length, 0, "no spawn while suspended");
    assert.equal(env.cdp.launchCount(), 0);

    delete process.env.FS_CHROMIUM_SUSPENDED;
    await env.cdp.shared({ chrome: BIN });
    assert.equal(env.procs.length, 1, "after the marker is lifted a launch works");
    await env.cdp.closeShared();
  } finally {
    env.restore();
  }
});

test("isolated pages get their own browser context in the one process, disposed on close", async () => {
  const env = fakeEnvironment();

  try {
    const browser = await env.cdp.shared({ chrome: BIN });
    const p1 = await browser.newPage({ isolated: true });
    const p2 = await browser.newPage({ isolated: true });
    const plain = await browser.newPage();

    const creates = env.sent.filter((m) => m.method === "Target.createTarget");
    assert.equal(creates[0].params.browserContextId, "ctx1");
    assert.equal(creates[1].params.browserContextId, "ctx2");
    assert.equal(creates[2].params.browserContextId, undefined, "a plain page stays in the default context");

    await p1.close();
    await p2.close();
    await plain.close();

    const disposed = env.sent.filter((m) => m.method === "Target.disposeBrowserContext").map((m) => m.params.browserContextId);
    assert.deepEqual(disposed, ["ctx1", "ctx2"]);
    assert.equal(env.procs.length, 1, "three pages, one process");
    await env.cdp.closeShared();
  } finally {
    env.restore();
  }
});

test("close() kills the process it owns", async () => {
  const env = fakeEnvironment();

  try {
    const browser = await env.cdp.launch({ chrome: BIN });
    await browser.close();
    assert.equal(env.procs[0].killed, true);
  } finally {
    env.restore();
  }
});
