"use strict";
const test = require("node:test");
const assert = require("node:assert");
const { spawnSync } = require("child_process");
const path = require("path");
const { chooseConcurrency, explicitFromArgs, DEFAULT_PER_FILE_BYTES } = require("../tools/lib/test-concurrency");

const GIB = 1024 ** 3;

test("a CI runner (4 vCPU, 14 GiB free) gets Node's own default of 3", () => {
  assert.strictEqual(chooseConcurrency({ cpus: 4, freeBytes: 14 * GIB }).value, 3);
});

test("low free RAM bounds the count below the CPU count", () => {
  // 3.5 GiB free - 2 GiB reserve = 1.5 GiB -> 2 files at 768 MiB
  const r = chooseConcurrency({ cpus: 24, freeBytes: 3.5 * GIB });
  assert.strictEqual(r.value, 2);
  assert.match(r.reason, /memory/);
});

test("never below one, even with no free RAM or a bogus CPU count", () => {
  assert.strictEqual(chooseConcurrency({ cpus: 24, freeBytes: 0 }).value, 1);
  assert.strictEqual(chooseConcurrency({ cpus: 1, freeBytes: 64 * GIB }).value, 1);
  assert.strictEqual(chooseConcurrency({ cpus: NaN, freeBytes: 64 * GIB }).value, 1);
  assert.strictEqual(chooseConcurrency({ cpus: 8, freeBytes: -5 }).value, 1);
});

test("plenty of RAM leaves the CPU bound", () => {
  assert.strictEqual(chooseConcurrency({ cpus: 8, freeBytes: 64 * GIB }).value, 7);
});

test("FS_TEST_CONCURRENCY overrides; garbage is ignored", () => {
  assert.strictEqual(chooseConcurrency({ cpus: 4, freeBytes: 0, env: { FS_TEST_CONCURRENCY: "6" } }).value, 6);
  for (const bad of ["0", "-1", "abc", "2.5", "", "1e3"]) {
    assert.strictEqual(chooseConcurrency({ cpus: 4, freeBytes: 14 * GIB, env: { FS_TEST_CONCURRENCY: bad } }).value, 3, bad);
  }
});

test("FS_TEST_FILE_MB changes the per-file budget; the choice is deterministic", () => {
  const input = { cpus: 24, freeBytes: 10 * GIB, env: { FS_TEST_FILE_MB: "2048" } };
  assert.strictEqual(chooseConcurrency(input).value, 4);
  assert.deepStrictEqual(chooseConcurrency(input), chooseConcurrency(input));
  assert.ok(DEFAULT_PER_FILE_BYTES > 0);
});

test("an explicit --test-concurrency in the arguments is detected", () => {
  assert.ok(explicitFromArgs(["--test-concurrency=2"]));
  assert.ok(explicitFromArgs(["x.js", "--test-concurrency", "2"]));
  assert.strictEqual(explicitFromArgs(["test/a.test.js"]), null);
});

test("run-tests --dry-run prints the choice and runs nothing", () => {
  const r = spawnSync(process.execPath, [path.join(__dirname, "..", "tools", "run-tests.js"), "--dry-run"], {
    encoding: "utf8", env: { ...process.env, FS_TEST_CONCURRENCY: "5" }
  });
  assert.strictEqual(r.status, 0);
  assert.match(r.stdout, /file concurrency 5 \(FS_TEST_CONCURRENCY/);
});
