"use strict";

// tools/mutation-test.js, run for real on a tiny fixture project in a temp dir.
// Free memory is injected so the result never depends on the machine's load.
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const os = require("os");
const path = require("path");

const tool = require("../tools/mutation-test");
const pool = require("../tools/lib/mutation-pool");
const { generateMutants, tokenize, functionRanges } = require("../tools/lib/mutation-mutants");

const PLENTY = () => 64 * pool.GIB;
const quiet = { log: () => {}, freemem: PLENTY, jobs: 2 };

const LIB = `"use strict";
function isAdult(age) {
  return age >= 18;
}
function isSmall(n) {
  return n < 10;
}
module.exports = { isAdult, isSmall };
`;
const LIB_TEST = `"use strict";
const test = require("node:test");
const assert = require("node:assert");
const { isAdult, isSmall } = require("../lib");
test("adult boundary", () => {
  assert.strictEqual(isAdult(18), true);
  assert.strictEqual(isAdult(17), false);
});
test("small, but never at the boundary", () => {
  assert.strictEqual(isSmall(1), true);
  assert.strictEqual(isSmall(50), false);
});
`;

async function withFixture(files, body) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "fs-mutfix-"));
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

const contents = (dir) =>
  Object.fromEntries(
    fs.readdirSync(dir, { recursive: true, withFileTypes: true })
      .filter((e) => e.isFile())
      .map((e) => path.join(e.parentPath || e.path, e.name))
      .filter((f) => !f.includes(".test-results"))
      .map((f) => [path.relative(dir, f), fs.readFileSync(f, "utf8")])
  );

test("caught mutants are killed, uncaught ones survive, and the tree is untouched", async () => {
  await withFixture({ "lib.js": LIB, "test/lib.test.js": LIB_TEST }, async (dir) => {
    const before = contents(dir);
    let work;
    const { exitCode, report, reportPath } = await tool.run({ ...quiet, root: dir, files: ["lib.js"], onWorkDir: (w) => (work = w) });
    const status = Object.fromEntries(report.results.map((r) => [r.id, r.status]));
    assert.equal(status["lib.js:3:14:ge-to-gt"], "killed");
    assert.equal(status["lib.js:3:17:num-plus-1"], "killed");
    assert.equal(status["lib.js:3:17:num-minus-1"], "killed");
    assert.equal(status["lib.js:6:12:lt-to-le"], "survived");
    assert.equal(exitCode, 0, "survivors are findings, not failures");
    assert.equal(report.totals.survived, report.results.filter((r) => r.status === "survived").length);
    assert.equal(report.functions["lib.js#isAdult"].score, 100);
    assert.ok(report.functions["lib.js#isSmall"].score < 100);
    assert.deepEqual(report.selections.S1.filter((t) => t === "test/lib.test.js"), ["test/lib.test.js"]);
    assert.equal(JSON.parse(fs.readFileSync(reportPath, "utf8")).complete, true);
    assert.match(tool.summary(report), /lib\.js:6:12 \[lt-to-le\] < -> <= {2}\(isSmall\)/);
    assert.deepEqual(contents(dir), before);
    assert.equal(fs.existsSync(work), false, "temporary copies are removed");

    const strict = await tool.run({ ...quiet, root: dir, files: ["lib.js"], failUnder: 100 });
    assert.equal(strict.exitCode, 1);
  });
});

test("a mutant that never finishes is a timeout, counted as killed and listed", async () => {
  const loop = `function count(n) {\n  let i = 0;\n  while (i !== n) i = i + 1;\n  return i;\n}\nmodule.exports = count;\n`;
  const check = `const test = require("node:test");\nconst assert = require("node:assert");\ntest("counts", () => assert.strictEqual(require("../loop")(3), 3));\n`;
  await withFixture({ "loop.js": loop, "test/loop.test.js": check }, async (dir) => {
    const { report } = await tool.run({ ...quiet, root: dir, files: ["loop.js"], minTimeoutMs: 3000 });
    const stuck = report.results.find((r) => r.operator === "add-to-sub");
    assert.equal(stuck.status, "timeout");
    assert.ok(report.totals.timeout >= 2);
    const { killed, timeout, survived, score } = report.totals;
    assert.equal(score, Math.round((1000 * (killed + timeout)) / (killed + timeout + survived)) / 10, "timeouts count as killed");
    assert.match(tool.summary(report), /Timed out \(counted as killed\): loop\.js:3:25:add-to-sub/);
  });
});

test("a target whose tests fail before mutation is reported and not mutated", async () => {
  const failing = LIB_TEST.replace("isAdult(17), false", "isAdult(17), true");
  await withFixture({ "lib.js": LIB, "test/lib.test.js": failing }, async (dir) => {
    const { exitCode, report } = await tool.run({ ...quiet, root: dir, files: ["lib.js"] });
    assert.equal(exitCode, 2);
    assert.equal(report.results.length, 0);
    assert.match(report.aborted[0].reason, /clean run failed: test\/lib\.test\.js: adult boundary/);
  });
});

test("a test file runs for a mutant only if it can execute that code", async () => {
  const lib = 'function used(a) {\n  return a > 1;\n}\nfunction unused(a) {\n  return a > 2;\n}\nfunction cut(a) {\n  return a > 3;\n}\nmodule.exports = { used, unused };\n';
  const runs = 'const test = require("node:test");\nconst assert = require("node:assert");\ntest("used", () => assert.strictEqual(require("../lib").used(1), false));\n';
  // Cuts a function out of the source text, so coverage cannot attribute it.
  const cuts = [
    'const test = require("node:test");',
    'const assert = require("node:assert");',
    'const fs = require("fs");',
    'const src = fs.readFileSync(require("path").join(__dirname, "..", "lib.js"), "utf8");',
    'const at = src.indexOf("function cut");',
    'const cut = new Function(src.slice(at, src.indexOf("module.exports")) + "return cut;")();',
    'test("cut", () => assert.strictEqual(cut(3), false));'
  ].join("\n");
  await withFixture({ "lib.js": lib, "test/runs.test.js": runs, "test/cuts.test.js": cuts }, async (dir) => {
    const { report } = await tool.run({ ...quiet, root: dir, files: ["lib.js"] });
    const by = (fn) => report.results.filter((r) => r.function === fn && r.operator === "gt-to-ge")[0];
    assert.equal(by("used").status, "killed");
    assert.deepEqual(report.selections[by("used").selection], ["test/runs.test.js"]);
    assert.equal(by("cut").status, "killed", "an extracting test still runs for the function it names");
    assert.equal(by("unused").status, "survived");
    assert.deepEqual(report.selections[by("unused").selection], []);
    assert.match(tool.summary(report), /\(unused\); tests: none/);

    const all = await tool.run({ ...quiet, root: dir, files: ["lib.js"], functions: ["unused"], allSelected: true });
    assert.equal(all.report.selections.S1.length, 2);
  });
});

test("cancellation stops the running tests and removes the temporary copies", async () => {
  const slow = `const test = require("node:test");\nrequire("../lib");\ntest("slow", () => new Promise((r) => setTimeout(r, 120000)));\n`;
  await withFixture({ "lib.js": LIB, "test/lib.test.js": slow }, async (dir) => {
    const controller = new AbortController();
    let work;
    const from = Date.now();
    const { exitCode, report } = await tool.run({
      ...quiet, root: dir, files: ["lib.js"], signal: controller.signal,
      onWorkDir: (w) => {
        work = w;
        setTimeout(() => controller.abort(), 1500);
      }
    });
    assert.equal(exitCode, 130);
    assert.equal(report.cancelled, true);
    assert.equal(report.results.length, 0);
    assert.ok(Date.now() - from < 60000, "did not wait for the slow test");
    assert.equal(fs.existsSync(work), false);
  });
});

test("strings, comments, regex and template literals are never mutated", () => {
  const source = [
    "// a && b === true <= 1",
    "/* if (x) false || 2 */",
    'const s = "true && 1 < 2 \\" === false";',
    "const t = `x ${a > 1 ? `y ${true}` : \"}\"} <= 3`;",
    "const r = /true|[/<=]&&2\\//g;",
    "if (x) /a||b/.test(s);",
    'const u = "v" + s + 1;',
    "const d = total / 2; // false"
  ].join("\n");
  const { mutants, discarded } = generateMutants(source, { file: "f.js" });
  assert.deepEqual(mutants.map((m) => `${m.line}:${m.original}:${m.operator}`), [
    "6:x:negate-if",
    "7:1:num-plus-1",
    "7:1:num-minus-1",
    "8:2:num-plus-1",
    "8:2:num-minus-1"
  ]);
  assert.equal(discarded, 0);
});

test("operators: swaps, numeric arithmetic, booleans and ids are deterministic", () => {
  const source = "function f(a) {\n  if (a - 1 >= 0 && a != 2) return true;\n  return { true: a + 500 };\n}\n";
  const ops = generateMutants(source, { file: "f.js" }).mutants.map((m) => m.operator).sort();
  assert.deepEqual(ops, [
    "add-to-sub", "and-to-or", "ge-to-gt", "ne-to-eq", "negate-if",
    "num-minus-1", "num-minus-1", "num-minus-1", "num-plus-1", "num-plus-1", "num-plus-1",
    "sub-to-add", "true-to-false"
  ]);
  assert.deepEqual(generateMutants(source, { file: "f.js" }), generateMutants(source, { file: "f.js" }));
  assert.equal(generateMutants(source, { file: "f.js", functions: ["g"] }).mutants.length, 0);
});

test("the default function list names functions that exist in the engine core", () => {
  const source = fs.readFileSync(path.join(__dirname, "..", "extension", "fitshield-core.js"), "utf8");
  const names = functionRanges(tokenize(source)).map((r) => r.name);
  assert.deepEqual(tool.CORE_FUNCTIONS.filter((n) => !names.includes(n)), []);
});

test("sampling and sharding split the mutants deterministically", () => {
  const all = Array.from({ length: 30 }, (_, i) => ({ id: `f.js:${i}` }));
  const sample = tool.sampleMutants(all, 10);
  assert.equal(sample.length, 10);
  assert.deepEqual(sample, tool.sampleMutants(all, 10));
  const parts = [1, 2, 3].map((index) => tool.shardMutants(sample, { index, count: 3 }));
  assert.deepEqual(parts.flat().map((m) => m.id).sort(), sample.map((m) => m.id).sort());
  assert.deepEqual(tool.parseArgs([], { SHARD_INDEX: "1", SHARD_COUNT: "3" }).shard, { index: 2, count: 3 });
  assert.deepEqual(tool.parseArgs(["--shard", "1/2"], {}).shard, { index: 1, count: 2 });
  assert.throws(() => tool.parseArgs(["--shard", "0/2"], {}), /shard/);
  assert.throws(() => tool.parseArgs([], { SHARD_INDEX: "1" }), /shard/);
});

test("admission refuses at or below the base plus 1 GiB per running worker", () => {
  const G = pool.GIB;
  for (const running of [0, 1, 7]) {
    const limit = (2.5 + running) * G;
    assert.equal(pool.canAdmit({ freeBytes: limit - 1, running }), false);
    assert.equal(pool.canAdmit({ freeBytes: limit, running }), false);
    assert.equal(pool.canAdmit({ freeBytes: limit + 1, running }), true);
  }
  assert.equal(pool.canAdmit({ freeBytes: 4 * G, running: 0, minFreeBytes: 8 * G }), false);
  assert.equal(tool.parseArgs(["--min-free-gib", "4"], {}).minFreeGib, 4);
  assert.equal(pool.poolSize(64, 8), 6);
  assert.equal(pool.poolSize(2, 8), 2);
  assert.equal(pool.poolSize(undefined, 1), 1);
});

test("the pool re-checks memory before every start and waits with a bounded backoff", async () => {
  const G = pool.GIB;
  // Room for one worker only, and none at all for the first eight checks.
  let checks = 0;
  const freemem = () => (++checks <= 8 ? 2 * G : 3 * G);
  const delays = [];
  const sleep = (ms) => {
    delays.push(ms);
    return new Promise((r) => setTimeout(r, 1));
  };
  let active = 0;
  let peak = 0;
  const done = [];
  await pool.runPool({
    items: [1, 2, 3], size: 4, freemem, sleep,
    task: async (item) => {
      peak = Math.max(peak, ++active);
      await new Promise((r) => setTimeout(r, 20));
      active--;
      done.push(item);
    }
  });
  assert.deepEqual(done, [1, 2, 3]);
  assert.equal(peak, 1);
  assert.deepEqual(delays.slice(0, 8), [250, 500, 1000, 2000, 4000, 5000, 5000, 5000]);

  const controller = new AbortController();
  setTimeout(() => controller.abort(), 30);
  await pool.runPool({ items: [1], size: 1, freemem: () => 0, signal: controller.signal, task: () => assert.fail("started without memory") });
});
