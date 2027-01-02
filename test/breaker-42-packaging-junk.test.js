"use strict";
/**
 * breaker-42 (c): build.copyInto copies EVERY file under icons/, blocklists/ and
 * _locales/ into both store packages. `npm run build` does not run the test suite,
 * so an OS or editor leftover present at build time ships.
 * The leftovers live in a temp directory added to build.DIRS; the repo is not touched.
 */
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const build = require("../build.js");

test("breaker-42 (c): OS and editor leftovers in a packaged directory are not staged", (t) => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "fs-breaker42-"));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  const source = path.join(tmp, "source");
  const stage = path.join(tmp, "stage");
  fs.mkdirSync(source);
  const junk = [".DS_Store", "Thumbs.db", ".icon-16.png.swp", "icon-16.png.orig"];
  for (const name of junk) fs.writeFileSync(path.join(source, name), "leftover");

  build.DIRS.push([source, "icons"]);
  t.after(() => build.DIRS.pop());

  let refused = false;
  try {
    build.copyInto(stage);
  } catch (error) {
    // Refusing to stage is an acceptable fix too, if it names the file.
    refused = junk.some((name) => error.message.includes(name));
    if (!refused) throw error;
  }
  if (!refused) {
    assert.deepEqual(junk.filter((name) => fs.existsSync(path.join(stage, "icons", name))), []);
  }
});
