"use strict";
// One table for the Kotlin boolOf(raw, def) rule (SettingsRules.kt), shared by every JS
// test that checks a surface against it. `undefined` = key absent. Rule: default true is
// ON unless the value, trimmed of whitespace and quotes, is "false" (any case); default
// false is ON only when it is "true" (any case).
const RAWS = ["1", "yes", "", "null", "banana", "0", "\"false\"", " FALSE ", "false", "\" false\"",
  "true", "\"true\"", " TRUE ", undefined];

function boolOf(raw, def) {
  if (raw === undefined) return def;
  const v = raw.trim().replace(/^"+|"+$/g, "").trim().toLowerCase();
  return def ? v !== "false" : v === "true";
}

module.exports = { RAWS, boolOf };
