"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const os = require("os");
const path = require("path");
const bh = require("../tools/bench-history.js");

const rec = (ms, extra = {}) => ({
  schema: 1, at: "2026-01-01T00:00:00.000Z", sha: "abc123", node: "v24", os: "linux", arch: "x64", cpu: "Test CPU",
  results: { m: { median_ms: ms, p95_ms: ms * 1.2, iterations: 10 } }, ...extra
});
const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), "fs-bench-"));

test("median and p95 are computed correctly", () => {
  assert.equal(bh.median([3, 1, 2]), 2);
  assert.equal(bh.median([4, 1, 3, 2]), 2.5);
  assert.equal(bh.median([]), 0);
  assert.equal(bh.p95(Array.from({ length: 20 }, (_, i) => i + 1)), 19);
  assert.equal(bh.p95([7]), 7);
});

test("the PRNG is deterministic", () => {
  const a = bh.prng(1), b = bh.prng(1);
  for (let i = 0; i < 5; i += 1) assert.equal(a(), b());
});

test("buildRecord matches the schema and measure() output validates", () => {
  const r = bh.buildRecord({ x: bh.measure(() => 1 + 1, { warmup: 1, iterations: 5 }) });
  assert.deepEqual(bh.validateRecord(r), []);
  assert.deepEqual(bh.validateRecord({ ...r, schema: 2 }), ["schema"]);
  assert.ok(bh.validateRecord({ ...r, results: { x: { median_ms: "1", p95_ms: 1, iterations: 1 } } }).length);
  assert.ok(bh.validateRecord(null).length);
});

test("comparison uses the median of the last N runs", () => {
  const history = [rec(1000), rec(100), rec(100), rec(110), rec(90)];
  const [row] = bh.compare(rec(100), history, 4);
  assert.equal(row.baseline, 100);
  assert.equal(row.runs, 4);
  assert.equal(row.change, 0);
  const [all] = bh.compare(rec(100), history, 5);
  assert.equal(all.baseline, 100);
  const [none] = bh.compare(rec(100), []);
  assert.equal(none.baseline, null);
  assert.equal(none.regressed, false);
});

test("a 20% slowdown is flagged, a 5% one is not, a speedup never is", () => {
  const history = [rec(100), rec(100), rec(100)];
  assert.equal(bh.compare(rec(120), history)[0].regressed, true);
  assert.equal(bh.compare(rec(105), history)[0].regressed, false);
  assert.equal(bh.compare(rec(60), history)[0].regressed, false);
  assert.match(bh.formatCompare(bh.compare(rec(120), history)), /SLOWER/);
  assert.doesNotMatch(bh.formatCompare(bh.compare(rec(105), history)), /SLOWER/);
});

test("append writes JSONL only inside the target directory and skips malformed lines on read", () => {
  const dir = tmp();
  const sub = path.join(dir, "nested", "bench");
  const before = fs.readdirSync(dir);
  const file = bh.append(sub, rec(10));
  bh.append(sub, rec(11));
  assert.equal(path.dirname(file), path.resolve(sub));
  assert.deepEqual(fs.readdirSync(dir), ["nested"].concat(before).sort());
  assert.deepEqual(fs.readdirSync(sub), [bh.FILE_NAME]);
  fs.appendFileSync(file, "not json\n{\"schema\":9}\n");
  const back = bh.readHistory(file);
  assert.equal(back.length, 2);
  assert.equal(back[1].results.m.median_ms, 11);
  fs.rmSync(dir, { recursive: true, force: true });
});

test("a record contains no hostname, username or absolute path", () => {
  const r = bh.buildRecord({ m: { median_ms: 1, p95_ms: 2, iterations: 3 } });
  const text = JSON.stringify(r);
  const user = os.userInfo().username;
  const host = os.hostname();
  if (user.length > 2) assert.ok(!text.toLowerCase().includes(user.toLowerCase()), "username leaked");
  if (host.length > 2) assert.ok(!text.toLowerCase().includes(host.toLowerCase()), "hostname leaked");
  assert.ok(!text.includes(os.homedir()), "home path leaked");
  assert.ok(!text.includes(path.resolve(__dirname, "..")), "repo path leaked");
  assert.deepEqual(Object.keys(r).sort(), ["arch", "at", "cpu", "node", "os", "results", "schema", "sha"]);
});
