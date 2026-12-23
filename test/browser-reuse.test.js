"use strict";
/**
 * Browser reuse and process hygiene in tools/lib/cdp.js. Pure node: spawn and
 * WebSocket are faked, so no browser is ever started by this file.
 */

const test = require("node:test");
const assert = require("node:assert/strict");
const { EventEmitter } = require("node:events");
const childProcess = require("node:child_process");

const ENV_KEYS = ["FS_CHROMIUM_SUSPEND_FILE", "FS_CHROMIUM_SUSPENDED", "FS_CHROME"];

function fakeEnvironment() {
  const saved = {};
  ENV_KEYS.forEach((k) => {
    saved[k] = process.env[k];
    delete process.env[k];
  });
  // Point the marker at a path that cannot exist so a real marker on the host
  // does not interfere with the logic under test.
  process.env.FS_CHROMIUM_SUSPEND_FILE = require("node:path").join(require("node:os").tmpdir(), "fs-no-such-marker-xyz");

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
      ENV_KEYS.forEach((k) => (saved[k] === undefined ? delete process.env[k] : (process.env[k] = saved[k])));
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

    await env.cdp.closeShared();
    assert.ok(env.procs.every((p) => p.killed), "closeShared() leaves no browser running");

    await env.cdp.shared({ chrome: BIN });
    assert.equal(env.procs.length, 3, "after closeShared a new browser is started");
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
