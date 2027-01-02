"use strict";
/**
 * Breaker round 46, Android. SOURCE-READ, NOT RUN: there is no JDK here, so
 * these read MainActivity.kt and assert the guard that each path is missing.
 */
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");

const main = fs.readFileSync(
  path.join(__dirname, "..", "android", "app", "src", "main", "java", "com", "usha", "fitshield", "MainActivity.kt"),
  "utf8"
).replace(/\r\n/g, "\n");

function body(signature) {
  const at = main.indexOf(signature);
  assert.ok(at >= 0, `missing ${signature}`);
  const end = main.indexOf("\n    }\n", at);
  return main.slice(at, end).replace(/\/\/[^\n]*/g, "");
}

test("breaker-46 (source-read): a recreated Activity must not write a plaintext file for an encrypted export", () => {
  // The picker result is re-delivered to the new instance, where pendingExportText
  // is null, and `sealed ?: BackupExport.build(this)` then writes plaintext into
  // fitshield-settings-encrypted.json and reports success.
  const chosen = body("private fun onExportDestinationChosen(");
  const fallsBackToPlain = /sealed\s*\?:\s*BackupExport\.build/.test(chosen);
  const remembersEncryption = /override fun onSaveInstanceState\(/.test(main);
  assert.ok(!fallsBackToPlain || remembersEncryption,
    "nothing records across recreation that the export in the picker was meant to be encrypted");
});

test("breaker-46 (source-read): bytes read after onStop/onDestroy/cancelImport must not be held", () => {
  // clearHeldBackup() bumps importGeneration, but the file read on ioExecutor never
  // looks at it: a slow provider delivers after onStop() and heldBackup is set anyway.
  const read = body("private fun importSettingsFrom(uri: Uri)") + body("private fun onImportBytesRead(");
  assert.match(read, /importGeneration|isDestroyed|lifecycle\.currentState/,
    "the read result is applied with no check that the import is still wanted or the Activity alive");
});
