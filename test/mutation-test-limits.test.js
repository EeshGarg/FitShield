"use strict";

// tools/mutation-test.js must never wait for ever: timeouts that kill the whole
// process tree, the budget, the child environment, and sharding with its merge.
const test = require("node:test");
const assert = require("node:assert/strict");
const { spawnSync } = require("child_process");
const { EventEmitter } = require("events");
const fs = require("fs");
const os = require("os");
const path = require("path");

const tool = require("../tools/mutation-test");
const merge = require("../tools/mutation-merge");
const pool = require("../tools/lib/mutation-pool");

const quiet = { log: () => {}, freemem: () => 64 * pool.GIB, jobs: 2 };
const LIB = "module.exports = (age) => age >= 18;\n";

async function withFixture(files, body) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "fs-mutlim-"));
  try {
    for (const [rel, text] of Object.entries(files)) {
      fs.mkdirSync(path.dirname(path.join(dir, rel)), { recursive: true });
      fs.writeFileSync(path.join(dir, rel), text);
    }
    await body(dir);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
}

const alive = (pid) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error.code === "EPERM";
  }
};

async function gone(pid) {
  for (let i = 0; i < 100 && alive(pid); i++) await pool.delay(100);
  return !alive(pid);
}

// A test file that starts a process of its own and then never exits.
const HANGS = (record) => `const test = require("node:test");
const { spawn } = require("child_process");
const fs = require("fs");
test("never finishes", () => {
  const child = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { stdio: "ignore" });
  fs.writeFileSync(${JSON.stringify(record)}, JSON.stringify([process.pid, child.pid]));
  setInterval(() => {}, 1000);
});
`;

test("a timeout kills the whole process tree of a test that never exits", async () => {
  await withFixture({}, async (dir) => {
    const record = path.join(dir, "pids.json");
    fs.writeFileSync(path.join(dir, "hang.test.js"), HANGS(record));
    const r = await pool.runTests({ cwd: dir, files: ["hang.test.js"], tmpDir: dir, timeoutMs: 8000 });
    assert.equal(r.status, "timeout");
    for (const pid of JSON.parse(fs.readFileSync(record, "utf8"))) assert.ok(await gone(pid), `process ${pid} survived`);
  });
});

test("a run resolves even when the kill does nothing", async () => {
  await withFixture({ "hang.test.js": "setInterval(() => {}, 1000);\n" }, async (dir) => {
    let child;
    const r = await pool.runTests({
      cwd: dir, files: ["hang.test.js"], tmpDir: dir, timeoutMs: 500, graceMs: 500, kill: (c) => (child = c)
    });
    try {
      assert.equal(r.status, "timeout");
      assert.equal(r.leaked, true);
    } finally {
      await pool.killTree(child);
    }
  });
});

test("a refused or hanging taskkill still terminates the child", async () => {
  const fakeChild = () => ({ pid: 1234, killed: 0, kill() { this.killed++; } });
  const refused = fakeChild();
  await pool.killTree(refused, {
    platform: "win32",
    spawnKill: () => {
      const k = new EventEmitter();
      setImmediate(() => k.emit("close", 1));
      return k;
    }
  });
  assert.equal(refused.killed, 1);
  const stuck = fakeChild();
  let abandoned = false;
  await pool.killTree(stuck, {
    platform: "win32", timeoutMs: 50,
    spawnKill: () => Object.assign(new EventEmitter(), { kill: () => (abandoned = true) })
  });
  assert.equal(stuck.killed, 1);
  assert.equal(abandoned, true);
});

test("a baseline test that hangs stops the run and is named", async () => {
  await withFixture({ "lib.js": LIB, "test/lib.test.js": 'require("../lib");\nsetInterval(() => {}, 1000);\n' }, async (dir) => {
    let work;
    await assert.rejects(
      tool.run({ ...quiet, root: dir, files: ["lib.js"], baselineTimeoutMs: 3000, onWorkDir: (w) => (work = w) }),
      /baseline timed out: test\/lib\.test\.js did not finish within 3 s/
    );
    assert.equal(fs.existsSync(work), false);
  });
});

test("the budget stops the run, names what was running and writes a report", async () => {
  await withFixture({ "lib.js": LIB, "test/lib.test.js": 'require("../lib");\nsetInterval(() => {}, 1000);\n' }, async (dir) => {
    const lines = [];
    const { exitCode, report, reportPath } = await tool.run({
      ...quiet, log: (s) => lines.push(s), root: dir, files: ["lib.js"], budgetMs: 5000, heartbeatMs: 1000
    });
    assert.equal(exitCode, 3);
    assert.equal(report.budgetExhausted, true);
    assert.equal(report.complete, false);
    assert.ok(lines.some((s) => s.startsWith("mutation-test: still running test/lib.test.js")));
    assert.equal(JSON.parse(fs.readFileSync(reportPath, "utf8")).budgetExhausted, true);
  });
});

test("test children get no browser and no shard", async () => {
  const reads = `const test = require("node:test");
const fs = require("fs");
test("environment", () => {
  const e = process.env;
  fs.writeFileSync("seen.json", JSON.stringify([e.FS_REAL_BROWSER, e.CI, e.SHARD_INDEX, e.SHARD_COUNT]));
});
`;
  await withFixture({ "env.test.js": reads }, async (dir) => {
    const before = { ...process.env };
    Object.assign(process.env, { FS_REAL_BROWSER: "1", CI: "1", SHARD_INDEX: "0", SHARD_COUNT: "4" });
    try {
      const r = await pool.runTests({ cwd: dir, files: ["env.test.js"], tmpDir: dir, timeoutMs: 60000 });
      assert.equal(r.status, "passed");
    } finally {
      for (const name of ["FS_REAL_BROWSER", "CI", "SHARD_INDEX", "SHARD_COUNT"]) {
        if (before[name] === undefined) delete process.env[name];
        else process.env[name] = before[name];
      }
    }
    assert.deepEqual(JSON.parse(fs.readFileSync(path.join(dir, "seen.json"), "utf8")), ["0", null, null, null]);
  });
});

test("the test child is started with its stdin closed", async () => {
  let stdio;
  const r = await pool.runTests({
    cwd: ".", files: [], tmpDir: os.tmpdir(), timeoutMs: 1000,
    spawnChild: (command, args, options) => {
      stdio = options.stdio;
      throw new Error("not started");
    }
  });
  assert.equal(r.status, "error");
  assert.equal(stdio[0], "ignore");
});

test("shards cover every mutant exactly once, whatever their number", () => {
  const all = Array.from({ length: 97 }, (_, i) => ({ id: `f.js:${i}` }));
  for (const count of [1, 2, 3, 4, 7, 96, 97, 101]) {
    const ids = Array.from({ length: count }, (_, i) => tool.shardMutants(all, { index: i + 1, count })).flat().map((m) => m.id);
    assert.equal(ids.length, all.length, `disjoint for ${count}`);
    assert.deepEqual(new Set(ids), new Set(all.map((m) => m.id)), `union for ${count}`);
  }
});

test("shard environment is zero-based, the flag is one-based and wins", () => {
  const env = (SHARD_INDEX, SHARD_COUNT) => tool.parseArgs([], { SHARD_INDEX, SHARD_COUNT }).shard;
  assert.deepEqual(env("0", "4"), { index: 1, count: 4 });
  assert.deepEqual(env("3", "4"), { index: 4, count: 4 });
  assert.deepEqual(env("0", "1"), { index: 1, count: 1 });
  assert.deepEqual(env("63", "64"), { index: 64, count: 64 });
  assert.deepEqual(tool.parseArgs(["--shard", "2/3"], { SHARD_INDEX: "0", SHARD_COUNT: "4" }).shard, { index: 2, count: 3 });
  assert.equal(tool.parseArgs([], {}).shard, undefined);
  assert.equal(tool.parseArgs([], { FS_MUTATION_BUDGET_MIN: "90" }).budgetMs, 90 * 60000);
  const shard = { index: 2, count: 4 };
  assert.match(tool.defaultReportPath("r", shard, {}).replace(/\\/g, "/"), /r\/\.test-results\/mutation\/report\.shard-2-of-4\.json$/);
  assert.match(tool.defaultReportPath("r", shard, { SHARD_COUNT: "4" }), /run-mutation-shard-2-of-4\.json$/);
});

test("a bad shard environment is an error, never a run of everything", () => {
  const bad = [
    ["4", "4"], ["-1", "4"], ["1.5", "4"], ["a", "4"], ["", "4"], ["0", "0"], ["0", "65"], ["0", "2.0"],
    ["0", ""], ["", ""], [" 0", "4"], ["0", undefined], [undefined, "4"]
  ];
  for (const [SHARD_INDEX, SHARD_COUNT] of bad) {
    assert.throws(() => tool.parseArgs([], { SHARD_INDEX, SHARD_COUNT }), /shard environment/, `${SHARD_INDEX}/${SHARD_COUNT}`);
  }
  const r = spawnSync(process.execPath, [path.join(__dirname, "..", "tools", "mutation-test.js"), "--list"], {
    env: { ...process.env, SHARD_INDEX: "4", SHARD_COUNT: "4" }, encoding: "utf8", timeout: 60000
  });
  assert.equal(r.status, 2);
  assert.equal(r.stdout, "");
  assert.match(r.stderr, /^mutation-test: shard environment needs SHARD_COUNT/);
});

const shardOf = (index, rows, extra = {}) => ({
  name: `s${index}`, shard: { index, count: 2 }, mutantSet: { count: 4, sha1: "a" }, complete: true, aborted: [],
  results: rows.map(([line, status]) => ({ id: `f.js:${line}:1:op`, file: "f.js", function: "g", status })), ...extra
});

test("merging sums the shards and reports what is missing", () => {
  const one = shardOf(1, [[1, "killed"], [3, "survived"]]);
  const two = shardOf(2, [[2, "timeout"], [4, "error"]]);
  const whole = merge.mergeShards([two, one]);
  assert.equal(whole.complete, true);
  assert.deepEqual(whole.totals, { mutants: 4, killed: 1, survived: 1, timeout: 1, error: 1, score: 66.7 });
  assert.equal(whole.functions["f.js#g"].mutants, 4);
  const half = merge.mergeShards([one]);
  assert.equal(half.complete, false);
  assert.deepEqual([half.missingShards, half.missingMutants], [[2], 2]);
  assert.match(merge.summarize(half), /INCOMPLETE: missing shard\(s\) 2; 2 mutant\(s\)/);
  assert.throws(() => merge.mergeShards([one, one]), /given twice/);
  assert.throws(() => merge.mergeShards([one, shardOf(2, [[1, "killed"]])]), /in two shards/);
  assert.throws(() => merge.mergeShards([one, shardOf(2, [], { mutantSet: { count: 4, sha1: "b" } })]), /different runs/);
});

test("real shards merge to the same verdicts as one run, from a report or a log", async () => {
  const check = 'const test = require("node:test");\nconst assert = require("node:assert");\ntest("adult", () => assert.strictEqual(require("../lib")(18), true));\n';
  await withFixture({ "lib.js": LIB, "test/lib.test.js": check }, async (dir) => {
    const options = { ...quiet, root: dir, files: ["lib.js"] };
    const whole = (await tool.run(options)).report;
    const first = await tool.run({ ...options, shard: { index: 1, count: 2 } });
    const second = await tool.run({ ...options, shard: { index: 2, count: 2 } });
    assert.notEqual(first.reportPath, second.reportPath);
    const log = `> npm run check\n${tool.summary(second.report)}\n${tool.resultLine(second.report)}\n`;
    const merged = merge.mergeShards([
      merge.readShard(fs.readFileSync(first.reportPath, "utf8"), "report"),
      merge.readShard(log, "log")
    ]);
    assert.equal(merged.complete, true);
    const verdicts = (results) => results.map((r) => `${r.id} ${r.status}`).sort();
    assert.deepEqual(verdicts(merged.results), verdicts(whole.results));
    assert.deepEqual(merged.totals, whole.totals);
    assert.throws(() => merge.readShard("cut off", "x"), /no shard report/);
  });
});
