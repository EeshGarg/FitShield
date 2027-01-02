"use strict";

// The signing-material guard in play-release.test.js must still protect a plain
// snapshot of the tree (no .git), where `git ls-files` has nothing to say.
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

const { committedSigningMaterial } = require("./helpers/signing-material");

function withSnapshot(files, run) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "fs-signing-snapshot-"));
  // Never look above the temp dir for a repository, wherever TMPDIR points.
  const ceiling = process.env.GIT_CEILING_DIRECTORIES;
  process.env.GIT_CEILING_DIRECTORIES = path.dirname(fs.realpathSync(dir));
  try {
    for (const file of files) {
      const target = path.join(dir, file);
      fs.mkdirSync(path.dirname(target), { recursive: true });
      fs.writeFileSync(target, "fake");
    }
    run(dir);
  } finally {
    if (ceiling === undefined) delete process.env.GIT_CEILING_DIRECTORIES;
    else process.env.GIT_CEILING_DIRECTORIES = ceiling;
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

const CLEAN = ["package.json", "android/app/build.gradle", "test/helpers/keystore-fixture.js"];

test("a snapshot without git flags signing material wherever it sits", () => {
  const planted = [
    "upload.jks",
    "android/app/release.KEYSTORE",
    "android/keystore.properties",
    "test/fixtures/build/debug.jks"
  ];
  withSnapshot([...CLEAN, ...planted], (dir) => {
    assert.deepEqual(committedSigningMaterial(dir).sort(), [...planted].sort());
  });
});

test("a clean snapshot passes, and build output and dependencies are not scanned", () => {
  const output = ["node_modules/pkg/a.jks", "dist/a.jks", "android/app/build/a.keystore"];
  withSnapshot([...CLEAN, ...output], (dir) => {
    assert.deepEqual(committedSigningMaterial(dir), []);
  });
});
