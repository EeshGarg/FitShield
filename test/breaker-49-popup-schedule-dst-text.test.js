"use strict";

// The popup formats the stored "HH:MM" by putting it on TODAY's date. On the
// spring-forward day a time inside the skipped hour does not exist, so the
// popup shows a different time than the one the user saved.

process.env.TZ = "America/New_York";

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const vm = require("node:vm");
const path = require("node:path");

test("the popup shows the saved schedule times on a spring-forward day", () => {
  const source = fs.readFileSync(path.join(__dirname, "..", "extension", "popup.js"), "utf8").replace(/\r\n/g, "\n");
  const fn = /function formatScheduleText\([\s\S]*?\n}\n/.exec(source);
  assert.ok(fn, "formatScheduleText not found in popup.js");

  const gapDay = Date.parse("2026-03-08T12:00:00-04:00");
  class GapDate extends Date {
    constructor(...args) { super(...(args.length ? args : [gapDay])); }
  }
  const sandbox = {
    Date: GapDate,
    t: (key, subs) => subs.join(" - "),
    clockText: (when) => `${String(when.getHours()).padStart(2, "0")}:${String(when.getMinutes()).padStart(2, "0")}`
  };
  vm.runInNewContext(`${fn[0]}; out = formatScheduleText("02:30", "05:00");`, sandbox);

  assert.equal(sandbox.out, "02:30 - 05:00");
});
