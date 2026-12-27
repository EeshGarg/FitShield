"use strict";
/*
 * A node --test reporter that records how long each test file took, so a slow
 * suite can be grouped by file (the TAP reporter does not name the file).
 *
 * Output (one JSON document, written to the reporter destination at the end):
 *   { "files": { "<repo-relative path>": <ms>, ... } }
 * A file's figure is the sum of its top-level tests' durations, which is the
 * time the file spent running tests; process start-up is not included.
 */
const path = require("path");

const ROOT = path.join(__dirname, "..", "..");

module.exports = async function* fileDurationsReporter(source) {
  const files = Object.create(null);
  for await (const event of source) {
    if (event.type !== "test:pass" && event.type !== "test:fail") continue;
    const data = event.data;
    if (!data || data.nesting !== 0 || !data.file) continue;
    const ms = data.details && Number.isFinite(data.details.duration_ms) ? data.details.duration_ms : 0;
    const name = path.relative(ROOT, data.file).split(path.sep).join("/");
    files[name] = (files[name] || 0) + ms;
  }
  yield JSON.stringify({ files }) + "\n";
};
