"use strict";

// BackupExport.writeVerified deletes the picked document on any failure. The
// picker also lets the user choose an EXISTING backup to overwrite (MainActivity
// deleteIfEmpty says so). If openOutputStream returns null or throws, nothing
// was written or truncated, yet the older good backup is deleted.
// Kotlin cannot run here: the first test is a source assertion.

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");

const source = fs.readFileSync(path.join(__dirname, "..", "android", "app", "src", "main",
  "java", "com", "usha", "fitshield", "BackupExport.kt"), "utf8").replace(/\r\n/g, "\n");

test("a failed export never deletes a document it did not write to", () => {
  const body = source.slice(source.indexOf("fun writeVerified("));
  assert.ok(body.includes("openOutputStream"), "writeVerified found");
  assert.doesNotMatch(body, /if\s*\(\s*!ok\s*\)\s*runCatching\s*\{\s*DocumentsContract\.deleteDocument/,
    "deleteDocument runs even when the output stream never opened, so an existing backup chosen for overwrite is destroyed");
});
