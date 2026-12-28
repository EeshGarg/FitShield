"use strict";
/**
 * Chromium automation is opt-in (tools/lib/cdp.js): nothing is spawned without
 * FS_CHROMIUM_ALLOWED=1, and a suspension beats the opt-in. child_process.spawn
 * is stubbed for the whole file, so no browser can be started by it.
 */

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const childProcess = require("node:child_process");

const spawned = [];
const realSpawn = childProcess.spawn;
childProcess.spawn = (...args) => {
  spawned.push(args);
  throw new Error("stub spawn reached");
};
// cdp.js binds spawn at load time, so it must be loaded after the stub.
delete require.cache[require.resolve("../tools/lib/cdp.js")];
const cdp = require("../tools/lib/cdp.js");
childProcess.spawn = realSpawn;

const OFF = "Chromium automation is off unless FS_CHROMIUM_ALLOWED=1 is set";
const KEYS = ["FS_CHROMIUM_ALLOWED", "FS_CHROMIUM_SUSPENDED", "FS_CHROMIUM_SUSPEND_FILE", "CI"];

async function withEnv(env, fn) {
  const saved = KEYS.map((k) => [k, process.env[k]]);
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "fs-optin-test-"));
  KEYS.forEach((k) => delete process.env[k]);
  // Never read the host's real marker.
  process.env.FS_CHROMIUM_SUSPEND_FILE = path.join(dir, "marker");
  Object.assign(process.env, env);

  try {
    await fn(process.env.FS_CHROMIUM_SUSPEND_FILE);
  } finally {
    saved.forEach(([k, v]) => (v === undefined ? delete process.env[k] : (process.env[k] = v)));
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

/** launch() and shared() refuse before looking for a binary or spawning. */
async function assertRefused(pattern) {
  const realExists = fs.existsSync;
  const probed = [];
  fs.existsSync = (p) => {
    probed.push(String(p));
    return realExists(p);
  };

  try {
    for (const start of [() => cdp.launch(), () => cdp.launch({ chrome: process.execPath }), () => cdp.shared()]) {
      await assert.rejects(start(), (error) => {
        assert.equal(error.code, "CHROMIUM_SUSPENDED");
        assert.match(error.message, pattern);
        return true;
      });
    }
  } finally {
    fs.existsSync = realExists;
  }

  assert.deepEqual(
    probed.filter((p) => p !== process.env.FS_CHROMIUM_SUSPEND_FILE),
    [],
    "only the marker may be checked: no browser binary is resolved"
  );
  assert.equal(spawned.length, 0, "nothing may be spawned");
}

test("without FS_CHROMIUM_ALLOWED the launch is refused and nothing is spawned", async () => {
  await withEnv({}, async () => {
    assert.equal(cdp.chromiumSuspension().reason, OFF);
    assert.equal(cdp.browserSkipReason(), `SUSPENDED (${OFF}.)`);
    await assertRefused(new RegExp(OFF));
  });
});

test("only the exact value 1 allows Chromium", async () => {
  for (const value of ["", "0", "false", "no", "true", "yes", "11", " 1"]) {
    await withEnv({ FS_CHROMIUM_ALLOWED: value }, async () => {
      assert.equal(cdp.chromiumSuspension().reason, OFF, `value ${JSON.stringify(value)}`);
    });
  }
});

test("the marker file beats FS_CHROMIUM_ALLOWED=1", async () => {
  await withEnv({ FS_CHROMIUM_ALLOWED: "1" }, async (marker) => {
    fs.writeFileSync(marker, "incident reason\n");
    await assertRefused(/incident reason/);
  });
});

test("FS_CHROMIUM_SUSPENDED beats FS_CHROMIUM_ALLOWED=1", async () => {
  await withEnv({ FS_CHROMIUM_ALLOWED: "1", FS_CHROMIUM_SUSPENDED: "1" }, async () => {
    await assertRefused(/FS_CHROMIUM_SUSPENDED is set/);
  });
});

test("FS_CHROMIUM_ALLOWED=1 with no suspension passes the gate", async () => {
  // The gate function only: no launch.
  await withEnv({ FS_CHROMIUM_ALLOWED: "1" }, async () => {
    assert.equal(cdp.chromiumSuspension(), null);
  });
});

test("CI without the opt-in fails rather than skips", async () => {
  await withEnv({ CI: "true" }, async () => {
    const { Reporter } = require("../tools/lib/report");
    assert.equal(cdp.browserSkipReason(), null, "tests must run into launch()'s refusal");
    const r = cdp.reportSuspended(new Reporter("x"), "some audit", new Error(cdp.chromiumSuspension().message));
    assert.equal(r.errors.length, 1);
    await assertRefused(new RegExp(OFF));
  });
});

// ---------------------------------------------------------------------------
// The real-browser Chrome checks are a release gate, so CI has to opt in.
// ---------------------------------------------------------------------------

test("every CI job that runs Chrome checks opts in, and only on Linux", () => {
  const { parse } = require("../.github/ci/yaml.js");
  const file = path.join(__dirname, "..", ".github", "workflows", "verify.yml");
  const jobs = parse(fs.readFileSync(file, "utf8")).jobs;
  // Each of these commands reaches tools/lib/cdp.js launch().
  const drivesChrome = /\bnpm test\b|\bnode build\.js\b|run-validate\.js|run-a11y\.js/;
  const allowed = (job) => String((job.env || {}).FS_CHROMIUM_ALLOWED) === "1";

  const needing = Object.keys(jobs).filter((name) => jobs[name].steps.some((s) => drivesChrome.test(s.run || "")));
  assert.deepEqual(needing.sort(), ["gate", "real-browsers"]);
  assert.deepEqual(Object.keys(jobs).filter((name) => allowed(jobs[name])).sort(), needing);

  for (const name of needing) {
    assert.match(jobs[name]["runs-on"], /^ubuntu-/, `${name}: Chromium is only allowed on Linux CI`);
  }
});
