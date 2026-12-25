#!/usr/bin/env node
"use strict";
// Usage: node tools/gradle-retry.js <dir> -- <command...>
// Runs the command in <dir> with the bounded dependency-resolution retry from
// tools/lib/gradle-retry.js and exits with the final attempt's status.
const path = require("path");
const { runWithRetry, resolveInvocation } = require("./lib/gradle-retry");
const sep = process.argv.indexOf("--");
if (sep < 3 || sep === process.argv.length - 1) {
  console.error("usage: node tools/gradle-retry.js <dir> -- <command...>");
  process.exit(2);
}
const cwd = path.resolve(process.argv[2]);
const invocation = resolveInvocation(process.argv.slice(sep + 1), { cwd });
const result = runWithRetry(invocation, { cwd, env: process.env });
process.exit(result.status);
