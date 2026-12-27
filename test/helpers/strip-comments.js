"use strict";
/**
 * Remove // and block comments from JavaScript source, leaving code intact.
 *
 * A small tokenizer, not a regex: "https://x.example" in a string, a `//` inside
 * a regex literal, and template-literal text (including `${ ... }` code) are
 * preserved byte for byte. Newlines inside comments are kept so line numbers
 * stay stable. Used by source-text scans that must judge code, not prose.
 */

const REGEX_PRECEDERS = new Set(["", "(", ",", "=", ":", "[", "!", "&", "|", "?", "{", "}", ";", "+", "-", "*", "%", "<", ">", "~", "^"]);
const REGEX_KEYWORDS = new Set(["return", "typeof", "case", "do", "else", "in", "of", "void", "delete", "throw", "new", "instanceof", "yield", "await"]);

function stripComments(source) {
  const src = String(source);
  let out = "";
  let i = 0;
  let last = ""; // last significant (non-space, non-comment) character emitted
  let lastWord = "";
  const templateStack = []; // brace depth markers for ${ } nesting
  let braceDepth = 0;

  const regexAllowed = () => last === "" || (REGEX_PRECEDERS.has(last) && last !== ")" ) || REGEX_KEYWORDS.has(lastWord);

  function readString(quote) {
    let j = i + 1;
    while (j < src.length && src[j] !== quote && src[j] !== "\n") {
      j += src[j] === "\\" ? 2 : 1;
    }
    j = Math.min(j + 1, src.length);
    out += src.slice(i, j);
    i = j;
    last = quote;
    lastWord = "";
  }

  // Reads template text from i (just after "`" or "}") until "`" or "${".
  function readTemplate() {
    let j = i;
    while (j < src.length) {
      if (src[j] === "\\") { j += 2; continue; }
      if (src[j] === "`") { out += src.slice(i, j + 1); i = j + 1; last = "`"; lastWord = ""; return; }
      if (src[j] === "$" && src[j + 1] === "{") {
        out += src.slice(i, j + 2);
        i = j + 2;
        templateStack.push(braceDepth);
        braceDepth += 1;
        last = "{";
        lastWord = "";
        return;
      }
      j += 1;
    }
    out += src.slice(i);
    i = src.length;
  }

  while (i < src.length) {
    const ch = src[i];
    const next = src[i + 1];

    if (ch === "/" && next === "/") {
      while (i < src.length && src[i] !== "\n") { i += 1; }
      continue;
    }
    if (ch === "/" && next === "*") {
      const end = src.indexOf("*/", i + 2);
      const stop = end === -1 ? src.length : end + 2;
      out += src.slice(i, stop).replace(/[^\n]/g, "");
      out += " ";
      i = stop;
      continue;
    }
    if (ch === "'" || ch === '"') { readString(ch); continue; }
    if (ch === "`") { i += 1; out += "`"; readTemplate(); continue; }
    if (ch === "/" && regexAllowed()) {
      let j = i + 1;
      let inClass = false;
      while (j < src.length && src[j] !== "\n") {
        if (src[j] === "\\") { j += 2; continue; }
        if (src[j] === "[") { inClass = true; } else if (src[j] === "]") { inClass = false; } else if (src[j] === "/" && !inClass) { break; }
        j += 1;
      }
      j = Math.min(j + 1, src.length);
      while (/[a-z]/i.test(src[j] || "")) { j += 1; }
      out += src.slice(i, j);
      i = j;
      last = "/";
      lastWord = "";
      continue;
    }
    if (ch === "{") { braceDepth += 1; }
    if (ch === "}") {
      braceDepth -= 1;
      if (templateStack.length && templateStack[templateStack.length - 1] === braceDepth) {
        templateStack.pop();
        out += "}";
        i += 1;
        readTemplate();
        continue;
      }
    }
    out += ch;
    i += 1;
    if (/\s/.test(ch)) { continue; }
    if (/[\w$]/.test(ch)) {
      lastWord = /[\w$]/.test(src[i - 2] || "") && lastWord ? lastWord + ch : ch;
    } else {
      lastWord = "";
    }
    last = ch;
  }
  return out;
}

module.exports = { stripComments };
