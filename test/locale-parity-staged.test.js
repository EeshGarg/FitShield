"use strict";
/**
 * A [staged: file] key gets one warning that is true: "does not read it yet" while
 * it has no reader, "remove the note" once it has one. Never both.
 */
const test = require("node:test");
const assert = require("node:assert/strict");
const prune = require("../tools/locale-prune.js");
const localeParity = require("../tools/locale-parity.js");

test("a fulfilled staged key is not also reported as unread", (t) => {
  t.mock.method(prune, "stagedKeys", () => new Map([["readKey", "settings.js"], ["unreadKey", "settings.js"]]));
  t.mock.method(prune, "stagedFulfilled", () => [{ key: "readKey", file: "settings.js" }]);
  t.mock.method(prune, "stagedInvalid", () => []);

  const about = (key) => localeParity().warnings.filter((w) => w.startsWith(`"${key}"`));

  const read = about("readKey");
  assert.equal(read.length, 1, read.join("\n"));
  assert.match(read[0], /already reads it/);

  const unread = about("unreadKey");
  assert.equal(unread.length, 1, unread.join("\n"));
  assert.match(unread[0], /does not read it yet/);
});
