"use strict";
/**
 * Every message a test sends to the real background worker must name a handler
 * that exists in HANDLERS.
 *
 * A type with no handler makes the worker's onMessage listener return false, so
 * the harness resolves null and the "racing read" or "hostile write" the test
 * believes it sent never ran: the test passes while checking nothing. This was
 * true of a `getSettings` race in breaker-10-upgrade.test.js.
 *
 * Scope: tests that load the real worker (they require background-harness or
 * security-verification-harness) and send `{ type: "<x>" }` through
 * `.message(` / `.messageFrom(` / `.messageFromBlockPage(`.
 */

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");

const { stripComments } = require("./helpers/strip-comments.js");

const ROOT = path.join(__dirname, "..");
const background = stripComments(fs.readFileSync(path.join(ROOT, "extension", "background.js"), "utf8"));

function handlerKeys() {
  const start = background.indexOf("const HANDLERS = {");
  assert.ok(start >= 0, "HANDLERS table not found in background.js");
  const end = background.indexOf("\n};", start);
  const body = background.slice(start, end);
  return new Set([...body.matchAll(/^  ([A-Za-z][A-Za-z0-9]*):/gm)].map((m) => m[1]));
}

// Types sent on purpose to exercise the unknown-message path, with the reason.
// Key: "<file>:<type>".
const ALLOW = {
  "blocking.test.js:notARealMessage": "tests that an unknown message type is ignored (listener returns false, response null)"
};

const SEND = /\.(?:message|messageFrom|messageFromBlockPage)\(\s*\{[\s\S]{0,300}?\btype\s*:\s*(["'])([A-Za-z][A-Za-z0-9_]*)\1/g;

function sends() {
  const found = [];
  for (const file of fs.readdirSync(__dirname).filter((f) => f.endsWith(".js") && f !== path.basename(__filename))) {
    const raw = fs.readFileSync(path.join(__dirname, file), "utf8");
    if (!/background-harness|security-verification-harness/.test(raw)) continue;
    const src = stripComments(raw);
    for (const m of src.matchAll(SEND)) {
      const line = src.slice(0, m.index).split("\n").length;
      found.push({ file, type: m[2], line });
    }
  }
  return found;
}

test("the HANDLERS table is parsed (guards the guard)", () => {
  const keys = handlerKeys();
  assert.ok(keys.has("getBlockState") && keys.has("recordInterruption") && keys.size >= 10, [...keys].join(","));
});

test("every message type a test sends to the real worker has a handler, or is allowlisted with a reason", () => {
  const keys = handlerKeys();
  const all = sends();
  assert.ok(all.length > 20, `expected to find many sends, found ${all.length}`);

  const bad = all.filter((s) => !keys.has(s.type) && !ALLOW[`${s.file}:${s.type}`]);
  assert.deepEqual(
    bad.map((s) => `test/${s.file}:${s.line} sends "${s.type}", which is not in HANDLERS`),
    []
  );

  // An allowlist entry that no longer matches a send is stale.
  const used = new Set(all.map((s) => `${s.file}:${s.type}`));
  const stale = Object.keys(ALLOW).filter((k) => !used.has(k));
  assert.deepEqual(stale, [], "stale allowlist entries");
  // An allowlisted type that later becomes a real handler no longer needs the entry.
  assert.deepEqual(Object.keys(ALLOW).filter((k) => keys.has(k.split(":")[1])), []);
});
