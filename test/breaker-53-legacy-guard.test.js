"use strict";

// SettingsJson.restoreTooLarge refuses a restore when the merged `legacy` is
// longer than the stored one and SettingsSchema rejects it. It never asks whether
// the STORED one was already rejected, so such a profile refuses every file that
// adds to `legacy`, as "file is too large", although nothing is over the byte cap.
// The extension (backup.js) refuses on size only. Source assertion (Kotlin).

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");

const source = fs.readFileSync(path.join(__dirname, "..", "android", "app", "src", "main",
  "java", "com", "usha", "fitshield", "SettingsJson.kt"), "utf8").replace(/\r\n/g, "\n");

test("the legacy guard only refuses a legacy the restore itself made unreadable", () => {
  const start = source.indexOf("fun restoreTooLarge(");
  const body = source.slice(start, source.indexOf("private fun exportBytes", start));
  const checks = body.match(/SettingsSchema\.sanitize\(\s*"legacy"/g) || [];
  assert.ok(checks.length >= 2,
    "only the merged legacy is checked; the stored one must be checked too");
});
