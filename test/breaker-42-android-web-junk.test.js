"use strict";
/**
 * breaker-42 (c), Android side: bundleWeb copied extension/_locales wholesale, so
 * editor and OS leftovers shipped in the APK assets. It and the drift check now
 * use build.js's filter. Everything here is a temp fixture tree; the repo is not
 * touched.
 */
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { bundleWeb, WEB_COPIES } = require("../tools/lib/android-web");

function write(file, text) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, text);
}

function fixture(t, strays) {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "fs-breaker42-android-"));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  const root = path.join(tmp, "root");
  const webDir = path.join(tmp, "web");
  const locales = path.join(root, "extension", "_locales");
  for (const [src] of WEB_COPIES) write(path.join(root, src), src);
  write(path.join(locales, "en", "messages.json"), "{}");
  for (const name of strays) write(path.join(locales, "en", name), "leftover");
  return { root, webDir, locales, bundled: path.join(webDir, "_locales") };
}

test("dot-files and OS junk in _locales are not copied into the APK assets", (t) => {
  const junk = [".DS_Store", "Thumbs.db", ".messages.json.swp"];
  const f = fixture(t, junk);
  bundleWeb({ root: f.root, webDir: f.webDir });
  assert.deepEqual(fs.readdirSync(path.join(f.bundled, "en")), ["messages.json"]);
});

test("any other stray file in _locales stops the copy by name", (t) => {
  const f = fixture(t, ["messages.json.orig"]);
  assert.throws(() => bundleWeb({ root: f.root, webDir: f.webDir }), /messages\.json\.orig/);
  assert.ok(!fs.existsSync(path.join(f.bundled, "en", "messages.json.orig")));
});

test("the drift check filters the same way and sees extra bundled files", (t) => {
  const { compareTree } = require("../tools/android-audit");
  const f = fixture(t, []);
  bundleWeb({ root: f.root, webDir: f.webDir });
  write(path.join(f.locales, "en", ".DS_Store"), "leftover");
  assert.equal(compareTree(f.locales, f.bundled, ".json"), 0);

  write(path.join(f.bundled, "en", "messages.json.orig"), "leftover");
  assert.equal(compareTree(f.locales, f.bundled, ".json"), 1);
  fs.rmSync(path.join(f.bundled, "en", "messages.json.orig"));

  write(path.join(f.locales, "en", "messages.json.orig"), "leftover");
  assert.throws(() => compareTree(f.locales, f.bundled, ".json"), /messages\.json\.orig/);
});
