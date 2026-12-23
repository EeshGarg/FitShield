"use strict";
/**
 * Property-based / fuzz tests for hostname normalization, domain matching and
 * custom-site parsing (QA lane). Zero dependencies: a seeded mulberry32 PRNG.
 *
 * Reproduce a failure with:  FS_PROP_SEED=<seed printed> node --test test/property-matching.test.js
 */

const test = require("node:test");
const assert = require("node:assert/strict");

const engine = require("../FS Engine/hostnames.js");
require("../extension/blocklist.js");
const bundle = globalThis.FitShieldBlocklist;
const core = require("../extension/fitshield-core.js");

const DEFAULT_SEED = 0xf17511d;
const SEED = process.env.FS_PROP_SEED !== undefined ? Number(process.env.FS_PROP_SEED) >>> 0 : DEFAULT_SEED;
const N = 1500;

function mulberry32(a) {
  return function () {
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function makeGen(seed) {
  const rnd = mulberry32(seed);
  const int = (lo, hi) => lo + Math.floor(rnd() * (hi - lo + 1));
  const pick = (arr) => arr[int(0, arr.length - 1)];
  const ALNUM = "abcdefghijklmnopqrstuvwxyz0123456789";
  const str = (alphabet, len) => Array.from({ length: len }, () => alphabet[int(0, alphabet.length - 1)]).join("");
  const label = () => {
    const len = int(1, 12);
    let s = str(ALNUM + "-", len);
    s = s.replace(/^-/, "a").replace(/-$/, "z");
    return s;
  };
  const tld = () => str("abcdefghijklmnopqrstuvwxyz", int(2, 6));
  // Valid ASCII domain, 2..4 labels, never starting with "www" label or xn-- to keep it simple.
  const domain = () => {
    const labels = Array.from({ length: int(1, 3) }, label).map((l) => (l === "www" || l.startsWith("xn--") ? "w1" + l : l));
    return [...labels, tld()].join(".");
  };
  // Arbitrary hostile text.
  const junk = () => {
    const kind = int(0, 5);
    if (kind === 0) return str("./:@?#\\ -_%[]*\t\n\u0000", int(0, 40));
    if (kind === 1) return Array.from({ length: int(0, 60) }, () => String.fromCodePoint(int(0, 0x2ff))).join("");
    if (kind === 2) return Array.from({ length: int(0, 30) }, () => String.fromCodePoint(pick([int(0x4e00, 0x9fff), int(0x1f300, 0x1f64f), int(0x600, 0x6ff), 0xd7ff, 0xe000, 0xfffd]))).join("");
    if (kind === 3) return domain() + str("./:@?#% \u0000\u200b", int(0, 6)) + domain();
    if (kind === 4) return str("a.", int(250, 400));
    return pick(["", " ", "xn--", "xn--a.com", "..", "a..b.com", "http://", "https://@", "ftp://[::1]/", "-.com", "a-.com", "\u00e9.\u00e9", "ß.de", "①.com"]) + str(ALNUM + ".-", int(0, 20));
  };
  return { rnd, int, pick, str, label, domain, junk };
}

function forAll(name, count, body, opts = {}) {
  test(name, opts, () => {
    const g = makeGen(SEED ^ (name.length * 2654435761));
    for (let i = 0; i < count; i++) {
      const state = { input: undefined };
      try {
        body(g, state, i);
      } catch (error) {
        error.message = `[FS_PROP_SEED=${SEED} case=${i} input=${JSON.stringify(state.input)}] ${error.message}`;
        throw error;
      }
    }
  });
}

const label63 = (c) => c.repeat(63);

forAll("normalizeHostname never throws and always returns a string on hostile input", N, (g, s) => {
  s.input = g.junk();
  for (const fn of [engine.normalizeHostname, bundle.normalizeHostname]) {
    assert.equal(typeof fn(s.input), "string");
  }
  assert.equal(typeof engine.normalizeHostname(null), "string");
  assert.equal(typeof engine.normalizeHostname(undefined), "string");
});

forAll("normalizeHostname is idempotent on valid domains", N, (g, s) => {
  s.input = g.domain();
  const once = engine.normalizeHostname(s.input);
  assert.equal(engine.normalizeHostname(once), once);
});

// DEFECT: normalize strips trailing dots and a leading "www." in a single pass, in an order that
// exposes new matches. "www.www.a.com" -> "www.a.com" -> "a.com"; "a.com\t." -> "a.com\t" -> "a.com".
// Cause: FS Engine/hostnames.js (lines 27-29, `replace(/^www\./, "")` is not applied to a fixpoint and
// whitespace is trimmed before, not after, trailing-dot removal); same code in extension/blocklist.js.
const IDEMPOTENT_DEFECT = { todo: "DEFECT: normalizeHostname is not idempotent (www.www.a.com, 'a.com<TAB>.') - FS Engine/hostnames.js:27-29" };
test("normalizeHostname is idempotent: repeated www. prefix (minimal repro)", IDEMPOTENT_DEFECT, () => {
  for (const x of ["www.www.a.com", "http://www.www.a.com/", "a.com\t."]) {
    const once = engine.normalizeHostname(x);
    assert.equal(engine.normalizeHostname(once), once, JSON.stringify(x));
  }
});
forAll("normalizeHostname is idempotent on arbitrary input", N, (g, s) => {
  s.input = g.junk();
  const once = engine.normalizeHostname(s.input);
  assert.equal(engine.normalizeHostname(once), once);
}, IDEMPOTENT_DEFECT);

forAll("normalizeHostname is invariant under case, whitespace, trailing dots, port, path, scheme and www", N, (g, s) => {
  const d = g.domain();
  s.input = d;
  const base = engine.normalizeHostname(d);
  assert.equal(base, d);
  const variants = [
    d.toUpperCase(),
    ` \t${d}\n `,
    d + ".".repeat(g.int(1, 4)),
    `${d}:${g.int(1, 65535)}`,
    `${d}/${g.str("abc/-_", g.int(0, 10))}`,
    `${d}?q=${g.str("abc", 3)}`,
    `${d}#${g.str("abc", 3)}`,
    `https://${d}/`,
    `HTTP://${d.toUpperCase()}:${g.int(1, 65535)}/x?y#z`,
    `www.${d}`,
    `WWW.${d.toUpperCase()}.`,
    `https://user:pw@${d}/`
  ];
  for (const v of variants) {
    s.input = v;
    assert.equal(engine.normalizeHostname(v), base, `variant ${JSON.stringify(v)}`);
  }
});

forAll("engine and generated bundle agree on normalizeHostname and domainMatches", N, (g, s) => {
  s.input = g.rnd() < 0.5 ? g.junk() : g.domain();
  const other = g.rnd() < 0.5 ? g.junk() : g.domain();
  assert.equal(bundle.normalizeHostname(s.input), engine.normalizeHostname(s.input));
  assert.equal(bundle.domainMatches(s.input, other), engine.domainMatches(s.input, other));
});

forAll("a subdomain of a domain, in any decoration, always matches", N, (g, s) => {
  const apex = g.domain();
  const sub = Array.from({ length: g.int(1, 3) }, () => g.label()).join(".");
  const host = `${sub}.${apex}`;
  s.input = [host, apex];
  assert.ok(engine.domainMatches(host, apex));
  assert.ok(engine.domainMatches(apex, apex));
  assert.ok(engine.domainMatches(host.toUpperCase() + ".", apex.toUpperCase()));
  assert.ok(engine.domainMatches(`https://${host}:8443/p?q#f`, `www.${apex}`));
  assert.ok(bundle.domainMatches(host, apex));
});

forAll("look-alikes that share a suffix string but not a label boundary never match", N, (g, s) => {
  const apex = g.domain();
  const prefix = g.str("abcdefghij0123456789-", g.int(1, 8)).replace(/-/g, "x");
  const lookalikes = [
    prefix + apex,
    `${prefix}-${apex}`,
    `${apex}.${g.tld ? "" : ""}${g.str("abcdefgh", 3)}.evil.test`.replace("..", "."),
    `${apex}evil.com`,
    `${apex}.evil.com`.replace(/^/, ""),
    apex.slice(1)
  ];
  s.input = [apex, lookalikes];
  for (const host of lookalikes) {
    // Anything that really is apex or a subdomain of it is out of scope for this property.
    const h = engine.normalizeHostname(host);
    if (h === apex || h.endsWith("." + apex)) continue;
    assert.equal(engine.domainMatches(host, apex), false, `host ${host}`);
  }
  // Parent never matches child.
  const child = `${g.label()}.${apex}`;
  assert.equal(engine.domainMatches(apex, child), false);
  // Sibling under same parent.
  assert.equal(engine.domainMatches(`a${apex}`, apex), false);
});

forAll("domainMatches is false for empty/whitespace on either side and never throws", N, (g, s) => {
  s.input = [g.junk(), g.junk()];
  assert.equal(typeof engine.domainMatches(s.input[0], s.input[1]), "boolean");
  assert.equal(engine.domainMatches("", g.domain()), false);
  assert.equal(engine.domainMatches(g.domain(), "   "), false);
});

forAll("domainMatches is reflexive and transitive over subdomain chains", N, (g, s) => {
  const a = g.domain();
  const b = `${g.label()}.${a}`;
  const c = `${g.label()}.${b}`;
  s.input = [a, b, c];
  assert.ok(engine.domainMatches(c, b) && engine.domainMatches(b, a) && engine.domainMatches(c, a));
  assert.ok(!engine.domainMatches(a, b) && !engine.domainMatches(b, c));
});

const IDN_LABELS = ["bücher", "münchen", "café", "日本語", "пример", "ελληνικά", "straße", "mañana", "例え", "한국"];
forAll("IDN unicode and punycode forms normalize and match identically", 400, (g, s) => {
  const uni = `${g.pick(IDN_LABELS)}.${g.pick(IDN_LABELS)}.${g.pick(["de", "com", "jp", "org"])}`;
  const ascii = new URL(`http://${uni}`).hostname;
  s.input = [uni, ascii];
  assert.match(ascii, /^[\x00-\x7f]+$/);
  assert.equal(engine.normalizeHostname(uni), ascii);
  assert.equal(engine.normalizeHostname(ascii), ascii);
  // Upper-casing is not invertible for sharp s ("STRASSE" lowercases to "strasse"); not an engine property.
  if (!uni.includes("\u00df")) assert.equal(engine.normalizeHostname(uni.toUpperCase()), ascii);
  assert.ok(engine.domainMatches(uni, ascii));
  assert.ok(engine.domainMatches(ascii, uni));
  assert.ok(engine.domainMatches(`sub.${ascii}`, uni));
  assert.ok(engine.domainMatches(`sub.${uni}`, ascii));
  assert.ok(engine.domainMatches(`https://${uni}/x`, `www.${ascii}`));
});

// normalizeCustomDomainValue is private; the public path is normalizeCustomSites.
const customDomain = (value) => {
  const out = core.normalizeCustomSites([value]);
  return out.length ? out[0].domain : "";
};
const isValidDns = (d) =>
  d.length <= 253 &&
  d.split(".").length >= 2 &&
  d.split(".").every((l) => /^[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?$/.test(l));

forAll("custom-site parsing never throws on arbitrary input and non-empty output is a valid DNS name", N, (g, s) => {
  s.input = g.junk();
  const d = customDomain(s.input);
  assert.equal(typeof d, "string");
  if (d) {
    assert.ok(isValidDns(d), `invalid output ${d}`);
    assert.equal(d, d.toLowerCase());
  }
  for (const odd of [null, undefined, 0, NaN, {}, [], [1], true, () => 1, Symbol.iterator.description, 10n]) {
    assert.doesNotThrow(() => core.normalizeCustomSites([odd]));
  }
});

forAll("custom-site parsing is idempotent: output re-normalizes to itself", N, (g, s) => {
  s.input = g.rnd() < 0.5 ? g.junk() : g.domain() + g.str("/:?#", 1) + g.junk();
  const d = customDomain(s.input);
  if (d) assert.equal(customDomain(d), d);
});

forAll("custom-site parsing is decoration-invariant for valid domains", N, (g, s) => {
  const d = g.domain();
  for (const v of [d.toUpperCase(), ` ${d} `, `www.${d}`, `${d}.`, `https://${d}/a/b?c#d`, `http://u:p@${d}:8080/`, `${d}:443`, `HTTPS://WWW.${d.toUpperCase()}./`]) {
    s.input = v;
    assert.equal(customDomain(v), d, `variant ${JSON.stringify(v)}`);
  }
});

forAll("custom-site parsing agrees with the matcher: the parsed domain blocks its subdomains", 600, (g, s) => {
  const d = g.domain();
  const parsed = customDomain(`https://www.${d.toUpperCase()}/menu`);
  s.input = d;
  assert.equal(parsed, d);
  assert.ok(engine.domainMatches(`m.${d}`, parsed));
  assert.equal(engine.domainMatches(`m${d}`, parsed), false);
});

forAll("custom-site parsing: IDN input yields the punycode form and matches the unicode host", 300, (g, s) => {
  const uni = `${g.pick(IDN_LABELS)}.${g.pick(["de", "com", "jp"])}`;
  const ascii = new URL(`http://${uni}`).hostname;
  s.input = uni;
  assert.equal(customDomain(uni), ascii);
  assert.equal(customDomain(ascii), ascii);
  assert.equal(customDomain(`https://${uni}/`), ascii);
  assert.ok(engine.domainMatches(uni, customDomain(uni)));
});

test("custom-site parsing: DNS length limits are enforced at the boundary", () => {
  const ok253 = [label63("a"), label63("b"), label63("c"), "d".repeat(61)].join(".");
  assert.equal(ok253.length, 253);
  assert.equal(customDomain(ok253), ok253);
  assert.equal(customDomain("a" + ok253), "");
  assert.equal(customDomain(`${label63("a")}.com`), `${label63("a")}.com`);
  assert.equal(customDomain(`${"a".repeat(64)}.com`), "");
  assert.equal(customDomain("a".repeat(100000)), "");
  assert.equal(customDomain("a.".repeat(100000) + "com"), "");
  assert.equal(customDomain("x".repeat(200000) + ".com"), "");
});

test("custom-site parsing: structural rejects", () => {
  for (const bad of ["localhost", "a", "-a.com", "a-.com", "a..b.com", ".com", "a.c", "a.123", "a b.com", "a_b.com", "a.com\u0000", "[::1]", "1.2.3.4x", "a.-com"]) {
    assert.equal(customDomain(bad), "", bad);
  }
});

test("normalizeCustomSites: caps at 500, dedupes by domain, keeps enabled flag", () => {
  const input = [];
  for (let i = 0; i < 700; i++) input.push(`site${i}.com`);
  const out = core.normalizeCustomSites(input);
  assert.equal(out.length, 500);
  const dup = core.normalizeCustomSites(["A.com", "https://www.a.com/", { domain: "a.com", enabled: false }, { domain: "b.com", enabled: false }]);
  assert.deepEqual(dup, [{ domain: "a.com", enabled: true }, { domain: "b.com", enabled: false }]);
  assert.deepEqual(core.normalizeCustomSites("nope"), []);
  assert.deepEqual(core.normalizeCustomSites(null), []);
});

console.log(`# property-matching seed=${SEED} (override with FS_PROP_SEED)`);
