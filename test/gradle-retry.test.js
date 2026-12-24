"use strict";
const test = require("node:test");
const assert = require("node:assert");
const { classifyFailure, decide, runWithRetry } = require("../tools/lib/gradle-retry");

const RESOLUTION = `FAILURE: Build failed with an exception.
* What went wrong:
Execution failed for task ':app:checkDebugAarMetadata'.
> Could not resolve all files for configuration ':app:debugRuntimeClasspath'.
   > Could not resolve com.google.errorprone:error_prone_annotations:2.3.1.
     > Could not GET 'https://dl.google.com/x.pom'. Read timed out`;
const KOTLIN = `> Task :app:compileDebugKotlin FAILED
e: file:///a/MainActivity.kt:12:5 Unresolved reference: foo
FAILURE: Build failed with an exception.`;
const TESTFAIL = `> Task :logic:logicTest FAILED
ScheduleTest > opens FAILED
3 tests completed, 1 failed`;

test("a dependency resolution failure is transient", () => {
  assert.strictEqual(classifyFailure(RESOLUTION).transient, true);
  const d = decide({ status: 1, output: RESOLUTION, attempt: 1 });
  assert.strictEqual(d.action, "retry");
  assert.ok(d.delayMs > 0);
});

test("a Kotlin compile error is never retried", () => {
  assert.strictEqual(decide({ status: 1, output: KOTLIN, attempt: 1 }).action, "fail");
});

test("a failing test is never retried", () => {
  assert.strictEqual(decide({ status: 1, output: TESTFAIL, attempt: 1 }).action, "fail");
});

test("a code failure vetoes a retry even beside a resolution message", () => {
  assert.strictEqual(decide({ status: 1, output: RESOLUTION + "\n" + KOTLIN, attempt: 1 }).action, "fail");
});

test("an unknown failure and empty output are not retried; success is done", () => {
  assert.strictEqual(decide({ status: 1, output: "boom", attempt: 1 }).action, "fail");
  assert.strictEqual(decide({ status: 1, output: undefined, attempt: 1 }).action, "fail");
  assert.strictEqual(decide({ status: 0, output: RESOLUTION, attempt: 1 }).action, "done");
});

test("exhausted retries fail", () => {
  assert.strictEqual(decide({ status: 1, output: RESOLUTION, attempt: 3 }).action, "fail");
  assert.strictEqual(decide({ status: 1, output: RESOLUTION, attempt: 2 }).action, "retry");
});

function drive(outputs) {
  let i = 0; const sleeps = [];
  const res = runWithRetry("x", {
    run: () => outputs[Math.min(i++, outputs.length - 1)],
    sleep: (ms) => sleeps.push(ms), log: () => {},
  });
  return { res, calls: i, sleeps };
}

test("loop: transient then success returns 0 after a backoff", () => {
  const r = drive([{ status: 1, output: RESOLUTION }, { status: 0, output: "" }]);
  assert.deepStrictEqual([r.res.status, r.res.attempts, r.calls, r.sleeps.length], [0, 2, 2, 1]);
});

test("loop: persistent resolution failure stops at 3 attempts with the failing status", () => {
  const r = drive([{ status: 1, output: RESOLUTION }]);
  assert.deepStrictEqual([r.res.status, r.calls, r.sleeps.length], [1, 3, 2]);
});

test("loop: compile and test failures run exactly once", () => {
  assert.strictEqual(drive([{ status: 1, output: KOTLIN }]).calls, 1);
  assert.strictEqual(drive([{ status: 1, output: TESTFAIL }]).calls, 1);
});
