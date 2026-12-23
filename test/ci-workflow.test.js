"use strict";

/**
 * What CI is obliged to run, asserted on the parsed workflow rather than on
 * grep over its text.
 *
 * The test suite deliberately runs only the NON-browser audits in-process
 * (test/tools.test.js) so that every audit executes once per CI run, not three
 * times. That is only sound if CI really runs the full suite somewhere else.
 * These tests are that guarantee: removing the Validators step, or pointing it
 * at something that is not the full suite, fails here.
 */

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

const { parse } = require("../.github/ci/yaml.js");
const checksum = require("../.github/ci/dist-checksum.js");
const runValidate = require("../.github/ci/run-validate.js");

const ROOT = path.join(__dirname, "..");
const workflow = parse(fs.readFileSync(path.join(ROOT, ".github", "workflows", "verify.yml"), "utf8"));
const pkg = JSON.parse(fs.readFileSync(path.join(ROOT, "package.json"), "utf8"));

const stepsOf = (job) => workflow.jobs[job].steps;
const runs = (job) => stepsOf(job).filter((s) => typeof s.run === "string");

test("the gate job runs the full validator suite on every Node version in its matrix", () => {
  const step = runs("gate").find((s) => /\.github\/ci\/run-validate\.js/.test(s.run));
  assert.ok(step, "gate has no step running .github/ci/run-validate.js - the in-process tests only cover non-browser audits");
  assert.equal(step.if, undefined, "the validator step must not be conditional");
  assert.ok(workflow.jobs.gate.strategy.matrix.node.map(Number).includes(22), "Node 22 (the floor) must stay in the matrix");
});

test("the guard the gate runs wraps exactly `npm run validate`, which is every audit", () => {
  assert.equal(pkg.scripts.validate, runValidate.EXPECTED_SCRIPT);
  const { AUDITS } = require("../tools/validate-all.js");
  const names = new Set(AUDITS.map((a) => a.name));
  for (const browser of ["browserA11yAudit", "announcementAudit", "firefoxAudit"]) {
    assert.ok(names.has(browser), `${browser} must be part of validate-all, or the CI run does not cover it`);
  }
});

test("build.js gates packaging on validateAll before any zip is written", () => {
  const source = fs.readFileSync(path.join(ROOT, "build.js"), "utf8");
  const validate = source.indexOf("await validateAll()");
  const zip = source.indexOf("zipDir(chromeStage");
  assert.ok(validate > 0 && zip > validate, "validateAll() must run before the archives are written");
});

test("the real-browsers job builds only when it cannot reuse verified packages", () => {
  const steps = stepsOf("real-browsers");
  const build = steps.find((s) => s.run === "node build.js");
  assert.ok(build, "real-browsers must still be able to build");
  assert.match(String(build.if), /cache-hit != 'true'/, "the build must run on a cache miss");
  assert.match(String(build.if), /verify\.outcome != 'success'/, "the build must run when verification of the restored copy failed");

  const verify = steps.find((s) => s.id === "verify");
  assert.ok(verify && /dist-checksum\.js verify/.test(verify.run), "a restored copy must be checksum-verified before use");

  const names = steps.map((s) => s.run || s.uses || "");
  const iBuild = names.findIndex((n) => n === "node build.js");
  const iA11y = names.findIndex((n) => /run-a11y\.js/.test(n));
  const iFirefox = names.findIndex((n) => /run-firefox\.js/.test(n));
  assert.ok(iBuild >= 0 && iBuild < iA11y && iBuild < iFirefox, "both real-browser checks run after the packages exist");
});

test("gate saves, and real-browsers restores, under the same key from Node 22", () => {
  const save = stepsOf("gate").find((s) => /actions\/cache\/save/.test(s.uses || ""));
  const restore = stepsOf("real-browsers").find((s) => /actions\/cache\/restore/.test(s.uses || ""));
  assert.ok(save && restore);
  assert.equal(save.with.key, restore.with.key, "save and restore keys must match");
  assert.equal(String(save.if).replace(/\s/g, ""), "matrix.node==22");
  assert.equal(save.with.path, restore.with.path);

  // The save must come after the validators AND the re-verification, so only
  // bytes the gate has graded are ever offered for reuse.
  const order = stepsOf("gate").map((s) => s.run || s.uses || "");
  const iValidate = order.findIndex((n) => /run-validate\.js/.test(n));
  const iVerify = order.findIndex((n) => /dist-checksum\.js verify/.test(n));
  const iSave = order.findIndex((n) => /actions\/cache\/save/.test(n));
  assert.ok(iValidate >= 0 && iVerify > iValidate && iSave > iVerify, "validate, then verify, then save");
});

test("dist-checksum detects a changed, a missing and an extra file", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "fs-dist-"));
  try {
    for (const stage of ["chrome", "firefox"]) {
      fs.mkdirSync(path.join(dir, stage, "sub"), { recursive: true });
      fs.writeFileSync(path.join(dir, stage, "manifest.json"), `{"s":"${stage}"}`);
      fs.writeFileSync(path.join(dir, stage, "sub", "a.js"), "a");
    }
    const recorded = checksum.parse(checksum.serialise(checksum.hashStages(dir)));
    assert.equal(recorded.size, 4);
    assert.deepEqual(checksum.compare(recorded, checksum.hashStages(dir)), []);

    fs.writeFileSync(path.join(dir, "chrome", "sub", "a.js"), "b");
    assert.deepEqual(checksum.compare(recorded, checksum.hashStages(dir)), ["changed: chrome/sub/a.js"]);

    fs.unlinkSync(path.join(dir, "firefox", "manifest.json"));
    fs.writeFileSync(path.join(dir, "firefox", "extra.js"), "x");
    const problems = checksum.compare(recorded, checksum.hashStages(dir));
    assert.ok(problems.includes("missing: firefox/manifest.json"));
    assert.ok(problems.includes("extra: firefox/extra.js"));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("the package cache key covers every repository path build.js reads", () => {
  const source = fs.readFileSync(path.join(ROOT, "build.js"), "utf8");

  // Every root-relative path build.js touches: path.join(ROOT, "a", "b", ...)
  // and the *_DIR constants derived from ROOT, which is where the package
  // bytes come from. A new read that the key misses would restore a stale dist
  // that the checksum still accepts, because the checksums are self-consistent.
  const read = new Set();
  for (const m of source.matchAll(/path\.join\(ROOT((?:\s*,\s*"[^"]+")+)\s*\)/g)) {
    const parts = [...m[1].matchAll(/"([^"]+)"/g)].map((p) => p[1]);
    if (parts[0] !== "dist") read.add(parts.join("/"));
  }
  assert.ok(read.has("extension") && read.has("FS Engine") && read.has("data") && read.has("changelog.json"), "the path scan went blind");
  assert.ok(read.has("android/app/src/main/assets/web"), "the Android web assets feed androidOnlyKeys()");

  const key = stepsOf("real-browsers").find((s) => /actions\/cache\/restore/.test(s.uses || "")).with.key;
  const globs = [...key.matchAll(/'([^']+)'/g)].map((g) => g[1]);

  for (const rel of read) {
    const covered = globs.some((g) => g === rel || g.startsWith(rel + "/") || (g.endsWith("/**") && (rel + "/").startsWith(g.slice(0, -2))));
    assert.ok(covered, `build.js reads ${rel} but the dist cache key (${globs.join(", ")}) does not hash it`);
  }
  for (const own of ["build.js", "package.json"]) {
    assert.ok(globs.includes(own), `${own} shapes the package and must be in the key`);
  }
});
