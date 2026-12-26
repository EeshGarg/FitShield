"use strict";
/**
 * Which worker message types does a source file actually SEND?
 *
 * A bare `"<type>"` anywhere in a file is not a send: settings.js contains
 * getElementById("addCustomSite"), which once satisfied a guard for a worker
 * handler of the same name that no page sent. Only these call shapes count:
 *
 *   sendMessage({ ..., type: "x" })   a literal message object
 *   send("x", ...)                    the block page's wrapper (warning.js)
 *   ask({ type: "x" })                diagnostics' wrapper
 *
 * Both quote styles are accepted. Comments are stripped first.
 */

const { stripComments } = require("./strip-comments");

const Q = `["']`;
const SHAPES = [
  new RegExp(`sendMessage\\(\\s*\\{[\\s\\S]{0,240}?\\btype\\s*:\\s*${Q}([A-Za-z][A-Za-z0-9]*)${Q}`, "g"),
  new RegExp(`\\bsend\\(\\s*${Q}([A-Za-z][A-Za-z0-9]*)${Q}`, "g"),
  new RegExp(`\\bask\\(\\s*\\{\\s*type\\s*:\\s*${Q}([A-Za-z][A-Za-z0-9]*)${Q}`, "g")
];

function sentTypes(source, { html = false } = {}) {
  const code = html ? String(source) : stripComments(source);
  const found = new Set();

  SHAPES.forEach((re) => {
    re.lastIndex = 0;
    for (const m of code.matchAll(re)) found.add(m[1]);
  });

  return found;
}

module.exports = { sentTypes };
