"use strict";

// minSdk is 26 and there is no core library desugaring, so a java.time method
// that Android only added later compiles against compileSdk 36, passes the JVM
// :logic tests, and throws NoSuchMethodError on the older phone.
// LocalDate.ofInstant is API 34 (platforms/android-36/data/api-versions.xml).
// StatsHistoryRules.dayKey calls it, and BlockActivity.onCreate reaches it
// through StatsStore.recordHistory with nothing catching an Error.

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");

const app = path.join(__dirname, "..", "android", "app");

// Static call -> the API level that added it.
const ADDED_IN = {
  "LocalDate.ofInstant": 34,
  "LocalTime.ofInstant": 34,
  "LocalDate.EPOCH": 34
};

function kotlin(dir) {
  return fs.readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const file = path.join(dir, entry.name);
    if (entry.isDirectory()) return kotlin(file);
    return file.endsWith(".kt") && entry.name !== "LogicTests.kt" ? [file] : [];
  });
}

test("no app source calls a java.time member newer than minSdk", () => {
  const gradle = fs.readFileSync(path.join(app, "build.gradle"), "utf8");
  const minSdk = Number(/^\s*minSdk\s+(\d+)/m.exec(gradle)[1]);
  if (/coreLibraryDesugaringEnabled\s*(=\s*)?true/.test(gradle)) return;

  const found = [];
  for (const file of kotlin(path.join(app, "src", "main", "java"))) {
    fs.readFileSync(file, "utf8").split(/\r?\n/).forEach((line, index) => {
      const code = line.replace(/^\s*(\*|\/\*).*$/, "").replace(/\/\/.*$/, "");
      for (const [call, level] of Object.entries(ADDED_IN)) {
        if (level > minSdk && code.includes(call)) {
          found.push(`${path.basename(file)}:${index + 1} ${call} (API ${level}, minSdk ${minSdk})`);
        }
      }
    });
  }
  assert.deepEqual(found, []);
});
