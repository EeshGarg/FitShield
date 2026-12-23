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

const ENV_KEYS = ["FS_CHROMIUM_SUSPEND_FILE", "FS_CHROMIUM_SUSPENDED", "CI", "FS_CHROME"];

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
    await withEnv({ FS_CHROMIUM_SUSPEND_FILE: path.join(dir, "absent"), FS_CHROMIUM_SUSPENDED: "0" }, async () => {
      assert.equal(cdp.chromiumSuspension(), null, "an explicit 0 does not suspend");
    });
    assert.equal(calls.length, 0);
  } finally {
    restore();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("no marker and no env: launch proceeds to spawn", async () => {
  const dir = scratch();
  const { cdp, calls, restore } = loadCdp();

  try {
    await withEnv({ FS_CHROMIUM_SUSPEND_FILE: path.join(dir, "absent") }, async () => {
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
