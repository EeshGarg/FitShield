"use strict";
/*
 * Mutant generation for tools/mutation-test.js: a small JavaScript tokenizer
 * (not a parser) and the mutation operators that run over its tokens.
 *
 * Strings, comments, regex literals and template literals (including the code
 * inside `${ }`) are single opaque tokens, so nothing inside them is ever
 * mutated. Every mutant is compile-checked; one that would not parse is
 * discarded, because a syntax error would otherwise count as a "killed" mutant.
 */
const vm = require("vm");

const PUNCTUATORS = [
  ">>>=", "===", "!==", ">>>", "<<=", ">>=", "**=", "&&=", "||=", "??=", "...",
  "=>", "==", "!=", "<=", ">=", "&&", "||", "??", "?.", "++", "--", "+=", "-=",
  "*=", "/=", "%=", "&=", "|=", "^=", "<<", ">>", "**"
];
// A "/" after one of these words starts a regex, not a division.
const KEYWORDS_BEFORE_EXPRESSION = new Set([
  "return", "typeof", "instanceof", "in", "of", "new", "delete", "void", "throw",
  "case", "do", "else", "yield", "await"
]);
const SWAPS = {
  "<": "<=", "<=": "<", ">": ">=", ">=": ">",
  "===": "!==", "!==": "===", "==": "!=", "!=": "==",
  "&&": "||", "||": "&&"
};
const OPERATOR_NAMES = {
  "<": "lt-to-le", "<=": "le-to-lt", ">": "gt-to-ge", ">=": "ge-to-gt",
  "===": "seq-to-sne", "!==": "sne-to-seq", "==": "eq-to-ne", "!=": "ne-to-eq",
  "&&": "and-to-or", "||": "or-to-and", "+": "add-to-sub", "-": "sub-to-add",
  true: "true-to-false", false: "false-to-true"
};
// Integer literals above this are not boundary-mutated.
const MAX_NUMBER = 100;

const isIdentStart = (c) => /[A-Za-z_$\\]/.test(c) || (c > "\u007f" && /[\p{ID_Start}]/u.test(c));
const isIdentPart = (c) => /[A-Za-z0-9_$\\]/.test(c) || (c > "\u007f" && /[\p{ID_Continue}\u200c\u200d]/u.test(c));

function scanString(src, i) {
  const quote = src[i];
  let j = i + 1;
  while (j < src.length && src[j] !== quote && src[j] !== "\n") j += src[j] === "\\" ? 2 : 1;
  return j + 1;
}

function scanRegex(src, i) {
  let j = i + 1;
  let inClass = false;
  while (j < src.length && src[j] !== "\n") {
    const c = src[j];
    if (c === "\\") {
      j += 2;
      continue;
    }
    if (inClass) inClass = c !== "]";
    else if (c === "[") inClass = true;
    else if (c === "/") break;
    j++;
  }
  j++;
  while (j < src.length && isIdentPart(src[j])) j++;
  return j;
}

/** End of the template literal starting at the backtick `i`. */
function scanTemplate(src, i) {
  let j = i + 1;
  while (j < src.length) {
    if (src[j] === "\\") j += 2;
    else if (src[j] === "`") return j + 1;
    else if (src[j] === "$" && src[j + 1] === "{") j = lex(src, j + 2, true).end;
    else j++;
  }
  return j;
}

/**
 * Tokenizes from `start`. With `untilBrace`, stops after the "}" that closes an
 * enclosing template substitution. Comments and whitespace are dropped.
 */
function lex(src, start, untilBrace) {
  const tokens = [];
  const parens = []; // true when the "(" belongs to if/while/for/with
  let braces = 0;
  let regexOk = true;
  let i = start;
  const push = (type, from, to) => tokens.push({ type, value: src.slice(from, to), start: from, end: to });
  while (i < src.length) {
    const c = src[i];
    const next = src[i + 1];
    if (/\s/.test(c)) {
      i++;
      continue;
    }
    if (c === "/" && next === "/") {
      const nl = src.indexOf("\n", i);
      i = nl === -1 ? src.length : nl;
      continue;
    }
    if (c === "/" && next === "*") {
      const close = src.indexOf("*/", i + 2);
      i = close === -1 ? src.length : close + 2;
      continue;
    }
    let j;
    let after = false; // may a regex follow this token?
    if (c === '"' || c === "'") {
      j = scanString(src, i);
      push("string", i, j);
    } else if (c === "`") {
      j = scanTemplate(src, i);
      push("template", i, j);
    } else if (c === "/" && regexOk) {
      j = scanRegex(src, i);
      push("regex", i, j);
    } else if (/[0-9]/.test(c) || (c === "." && /[0-9]/.test(next || ""))) {
      const m = /^(?:0[xXbBoO][0-9a-fA-F_]+n?|(?:\d[\d_]*(?:\.[\d_]*)?|\.\d[\d_]*)(?:[eE][+-]?\d+)?n?)/.exec(src.slice(i, i + 80));
      j = i + m[0].length;
      push("number", i, j);
    } else if (isIdentStart(c) || c === "#") {
      j = i + 1;
      while (j < src.length && isIdentPart(src[j])) j++;
      push("ident", i, j);
      const prev = tokens[tokens.length - 2];
      after = KEYWORDS_BEFORE_EXPRESSION.has(src.slice(i, j)) && !(prev && (prev.value === "." || prev.value === "?."));
    } else {
      let p = PUNCTUATORS.find((candidate) => src.startsWith(candidate, i)) || c;
      if (p === "?." && /[0-9]/.test(src[i + 2] || "")) p = "?";
      j = i + p.length;
      after = true;
      if (p === "(") {
        const prev = tokens[tokens.length - 1];
        parens.push(Boolean(prev && /^(if|while|for|with)$/.test(prev.value)));
      } else if (p === ")") {
        after = parens.pop() === true;
      } else if (p === "]") {
        after = false;
      } else if (p === "{") {
        braces++;
      } else if (p === "}") {
        if (braces === 0 && untilBrace) return { tokens, end: j };
        braces--;
      } else if (p === "++" || p === "--") {
        after = false;
      }
      push("punct", i, j);
    }
    regexOk = after;
    i = j;
  }
  return { tokens, end: src.length };
}

const tokenize = (src) => lex(src, 0, false).tokens;

const OPEN = new Set(["(", "[", "{"]);
const CLOSE = new Set([")", "]", "}"]);

function matching(tokens, open) {
  let depth = 0;
  for (let i = open; i < tokens.length; i++) {
    if (tokens[i].type !== "punct") continue;
    if (OPEN.has(tokens[i].value)) depth++;
    else if (CLOSE.has(tokens[i].value) && --depth === 0) return i;
  }
  return -1;
}

/**
 * Named functions as token ranges: `function name(…) {…}` and
 * `name = function (…) {…}` / `name = (…) => {…}`.
 */
function functionRanges(tokens) {
  const ranges = [];
  const add = (name, from, parenOrArrow) => {
    let i = parenOrArrow;
    if (tokens[i] && tokens[i].value === "(") i = matching(tokens, i) + 1;
    if (tokens[i] && tokens[i].value === "=>") i++;
    if (tokens[i] && tokens[i].value === "{") {
      const end = matching(tokens, i);
      if (end !== -1) ranges.push({ name, from, to: end });
    }
  };
  for (let i = 0; i < tokens.length; i++) {
    const t = tokens[i];
    if (t.type !== "ident") continue;
    if (t.value === "function") {
      let n = i + 1;
      if (tokens[n] && tokens[n].value === "*") n++;
      if (tokens[n] && tokens[n].type === "ident") add(tokens[n].value, i, n + 1);
      continue;
    }
    if (!tokens[i + 1] || (tokens[i + 1].value !== "=" && tokens[i + 1].value !== ":")) continue;
    let v = i + 2;
    if (tokens[v] && tokens[v].value === "async") v++;
    if (!tokens[v]) continue;
    if (tokens[v].value === "function" && tokens[v + 1] && tokens[v + 1].value === "(") add(t.value, i, v + 1);
    else if (tokens[v].value === "(") {
      const close = matching(tokens, v);
      if (close !== -1 && tokens[close + 1] && tokens[close + 1].value === "=>") add(t.value, i, v);
    }
  }
  return ranges;
}

const endsOperand = (t) =>
  Boolean(t) &&
  (t.type === "number" || t.type === "string" || t.type === "template" || t.type === "regex" ||
    (t.type === "ident" && !KEYWORDS_BEFORE_EXPRESSION.has(t.value)) || t.value === ")" || t.value === "]" || t.value === "}");

const BOUNDS = new Set([
  ",", ";", "=", "+=", "-=", "?", ":", "&&", "||", "??", "=>", "return",
  "===", "!==", "==", "!=", "<", "<=", ">", ">="
]);

/** Does the additive chain around tokens[at] have a string or template operand? */
function touchesString(tokens, at) {
  for (const step of [-1, 1]) {
    let depth = 0;
    for (let i = at + step; i >= 0 && i < tokens.length; i += step) {
      const t = tokens[i];
      if (t.type === "string" || t.type === "template") {
        if (depth === 0) return true;
        continue;
      }
      if (t.type === "punct" && (step > 0 ? OPEN : CLOSE).has(t.value)) depth++;
      else if (t.type === "punct" && (step > 0 ? CLOSE : OPEN).has(t.value)) {
        if (depth-- === 0) break;
      } else if (depth === 0 && BOUNDS.has(t.value)) break;
    }
  }
  return false;
}

/** `{ true: 1 }`, `a.false`, `{ 0: x }`: a name, not a value. */
function isPropertyName(tokens, i) {
  const prev = tokens[i - 1] && tokens[i - 1].value;
  if (prev === "." || prev === "?.") return true;
  return Boolean(tokens[i + 1]) && tokens[i + 1].value === ":" && (prev === "{" || prev === ",");
}

function compiles(source) {
  try {
    new vm.Script(source.replace(/^#!.*/, ""));
    return true;
  } catch (e) {
    return false;
  }
}

/** Offsets -> 1-based line and column. */
function locator(source) {
  const starts = [0];
  for (let i = source.indexOf("\n"); i !== -1; i = source.indexOf("\n", i + 1)) starts.push(i + 1);
  return (offset) => {
    let lo = 0;
    let hi = starts.length - 1;
    while (lo < hi) {
      const mid = (lo + hi + 1) >> 1;
      if (starts[mid] <= offset) lo = mid;
      else hi = mid - 1;
    }
    return { line: lo + 1, column: offset - starts[lo] + 1 };
  };
}

const applyMutant = (source, m) => source.slice(0, m.start) + m.replacement + source.slice(m.end);

/**
 * generateMutants(source, { file, functions }) ->
 *   { mutants, discarded, functionNames }
 * `functions` (names) restricts mutants to code inside those functions.
 * Mutants are in source order; `id` is file:line:column:operator.
 */
function generateMutants(source, options = {}) {
  const file = options.file || "<source>";
  const only = options.functions && options.functions.length ? new Set(options.functions) : null;
  const tokens = tokenize(source);
  const ranges = functionRanges(tokens).sort((a, b) => a.from - b.from);
  const locate = locator(source);
  const mutants = [];
  let discarded = 0;

  const emit = (i, operator, start, end, original, mutated, replacement = mutated) => {
    const around = ranges.filter((r) => i >= r.from && i <= r.to);
    if (only && !around.some((r) => only.has(r.name))) return;
    const at = locate(tokens[i].start);
    const m = {
      id: `${file}:${at.line}:${at.column}:${operator}`,
      file, line: at.line, column: at.column, operator,
      function: around.length ? around[0].name : null,
      start, end, original, mutated, replacement
    };
    if (compiles(applyMutant(source, m))) mutants.push(m);
    else discarded++;
  };

  for (let i = 0; i < tokens.length; i++) {
    const t = tokens[i];
    const v = t.value;
    if (t.type === "punct" && Object.prototype.hasOwnProperty.call(SWAPS, v)) {
      emit(i, OPERATOR_NAMES[v], t.start, t.end, v, SWAPS[v]);
    } else if (t.type === "punct" && (v === "+" || v === "-")) {
      if (endsOperand(tokens[i - 1]) && !touchesString(tokens, i)) {
        const other = v === "+" ? "-" : "+";
        // Spaces keep `a+-b` from becoming the `--` operator.
        emit(i, OPERATOR_NAMES[v], t.start, t.end, v, other, ` ${other} `);
      }
    } else if (t.type === "ident" && (v === "true" || v === "false")) {
      if (!isPropertyName(tokens, i)) emit(i, OPERATOR_NAMES[v], t.start, t.end, v, v === "true" ? "false" : "true");
    } else if (t.type === "number" && /^\d[\d_]*$/.test(v)) {
      const n = Number(v.replace(/_/g, ""));
      if (n <= MAX_NUMBER && !isPropertyName(tokens, i)) {
        emit(i, "num-plus-1", t.start, t.end, v, String(n + 1));
        emit(i, "num-minus-1", t.start, t.end, v, String(n - 1), n === 0 ? "(-1)" : String(n - 1));
      }
    } else if (t.type === "ident" && v === "if" && tokens[i + 1] && tokens[i + 1].value === "(" && !isPropertyName(tokens, i)) {
      const close = matching(tokens, i + 1);
      if (close !== -1) {
        const start = tokens[i + 1].end;
        const end = tokens[close].start;
        const cond = source.slice(start, end);
        emit(i, "negate-if", start, end, cond, `!(${cond})`);
      }
    }
  }
  return { mutants, discarded, functionNames: [...new Set(ranges.map((r) => r.name))] };
}

module.exports = { tokenize, functionRanges, generateMutants, applyMutant, MAX_NUMBER };
