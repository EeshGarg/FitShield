"use strict";
/**
 * Breaker 55: the native "restore this backup?" dialog is cancelable (Back, tap
 * outside). Only its two buttons report a result; a cancel runs just the dismiss
 * listener, which frees the native flag and tells the page nothing. The page then
 * keeps Export and Import aria-disabled (and ignores taps) until its 5 minute
 * failsafe. Kotlin cannot run here, so this is a source contract on the dialog.
 */
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");

const SRC = fs.readFileSync(path.join(__dirname, "..", "android", "app", "src", "main", "java", "com", "usha", "fitshield", "MainActivity.kt"), "utf8");

test("cancelling the import confirm dialog with Back or an outside tap reports a result", () => {
  const start = SRC.indexOf("importDialog = AlertDialog.Builder(this)");
  assert.ok(start >= 0, "premise: the confirm dialog builder is there");
  const end = SRC.indexOf(".show()", start);
  const builder = SRC.slice(start, end);
  const notCancelable = /\.setCancelable\(false\)/.test(builder);
  const reportsCancel = /\.setOnCancelListener\s*\{[^}]*reportResult\(\s*"importSettings"\s*,\s*false\s*,\s*"cancelled"/.test(builder);
  assert.ok(notCancelable || reportsCancel, "the dialog can be dismissed without the page ever receiving a terminal result");
});
