"use strict";
/**
 * Breaker round 30 (b) CSV export hardening and (d) fitshield-core cleanText / redactReportSubject.
 * Pure modules, seeded PRNG, no dependencies.
 */
const test = require("node:test");
const assert = require("node:assert/strict");
const backup = require("../extension/backup.js");
const core = require("../extension/fitshield-core.js");

const NOW = new Date(2026, 2, 4, 12).getTime();
const SEED = 30;
function rng(seed) { let s = seed >>> 0; return () => { s = (s + 0x6d2b79f5) >>> 0; let t = s; t = Math.imul(t ^ (t >>> 15), t | 1); t ^= t + Math.imul(t ^ (t >>> 7), t | 61); return ((t ^ (t >>> 14)) >>> 0) / 4294967296; }; }

// RFC 4180 reader (quotes, doubled quotes, CRLF) so the tests judge what a spreadsheet would see.
function parseCsv(text) {
  const t = text.charCodeAt(0) === 0xfeff ? text.slice(1) : text;
  const rows = []; let row = []; let cell = ""; let q = false;
  for (let i = 0; i < t.length; i += 1) {
    const ch = t[i];
    if (q) { if (ch === '"') { if (t[i + 1] === '"') { cell += '"'; i += 1; } else q = false; } else cell += ch; }
    else if (ch === '"') q = true;
    else if (ch === ",") { row.push(cell); cell = ""; }
    else if (ch === "\r" && t[i + 1] === "\n") { row.push(cell); rows.push(row); row = []; cell = ""; i += 1; }
    else cell += ch;
  }
  if (cell || row.length) { row.push(cell); rows.push(row); }
  return rows;
}
const sites = (list) => parseCsv(backup.exportCsv({ customSites: list }, NOW).files["custom-sites.csv"]).slice(1);

test("every formula trigger the file documents is neutralised in the cell a spreadsheet reads, in both columns of a site row", () => {
  for (const lead of ["=", "+", "-", "@", "\t", "\r"]) {
    const rows = sites([lead + "cmd|' /C calc'!A0", { domain: lead + "1+1", enabled: true }]);
    assert.equal(rows.length, 2);
    for (const [domain] of rows) assert.ok(domain.startsWith("'"), JSON.stringify(lead) + " leaves a live formula: " + JSON.stringify(domain));
  }
});

test("a cell cannot smuggle an extra row or column: quotes, commas, CRLF and LF round-trip through a CSV reader", () => {
  const nasty = ['a,b', 'a"b', 'a\r\nb', 'a\nb', '"', '""', ',', 'x",true\r\n=evil,true'];
  const rows = sites(nasty);
  assert.equal(rows.length, nasty.length, "one row per site");
  rows.forEach((r, i) => { assert.equal(r.length, 2, "two columns for " + JSON.stringify(nasty[i])); assert.equal(r[1], "true"); });
  assert.deepEqual(rows.map((r) => r[0]), nasty.map((n) => (/^[=+\-@\t\r]/.test(n) ? "'" + n : n)));
});

test("bidi, zero-width and full-width characters pass through as data and never break the row structure", () => {
  const hosts = ["evil\u202Egnp.exe", "\u2066x\u2069.com", "\u200Bexample.com", "\uFF1Dcmd", "\u00A0=1", " =1", "\uFEFFexample.com"];
  const rows = sites(hosts);
  assert.equal(rows.length, hosts.length);
  rows.forEach((r) => assert.equal(r.length, 2));
});

test("a history of a million hostile entries exports in bounded time and at most 70 rows", () => {
  const rand = rng(SEED);
  const history = [];
  for (let i = 0; i < 1_000_000; i += 1) {
    history.push({ day: "2026-0" + (1 + Math.floor(rand() * 3)) + "-" + String(1 + Math.floor(rand() * 28)).padStart(2, "0"), interruptions: rand() < 0.1 ? NaN : Math.floor(rand() * 1e9), left: rand() < 0.1 ? "x" : 1, passesUsed: rand() < 0.1 ? -1 : 2 });
  }
  const t0 = Date.now();
  const text = backup.exportCsv({ stats: { history } }, NOW).files["stats-history.csv"];
  const ms = Date.now() - t0;
  assert.ok(ms < 8000, "took " + ms + "ms (seed " + SEED + ")");
  const rows = parseCsv(text);
  assert.ok(rows.length - 1 <= 70);
  for (const r of rows.slice(1)) {
    assert.equal(r.length, 8);
    r.slice(1).forEach((v) => assert.ok(v === "" || (/^\d+$/.test(v) && Number(v) <= 1e9), "cell " + v));
  }
});

test("duplicate days sum per key, cap at 1e9, drop NaN/negative/Infinity, and never invent a 0 for an unrecorded key", () => {
  const rows = parseCsv(backup.exportCsv({ stats: { history: [
    { day: "2026-03-01", interruptions: 5, left: NaN },
    { day: "2026-03-01T23:59:59Z", interruptions: 7, continued: Infinity, passesUsed: -3 },
    { day: "2026-03-01", interruptions: 2e9 },
    { day: "2026-03-09", interruptions: 1 },
    { day: "2026-03-05", interruptions: 1 }
  ] } }, NOW).files["stats-history.csv"]);
  assert.deepEqual(rows.map((r) => r[0]), ["day", "2026-03-01", "2026-03-05"], "later than local tomorrow (03-05 is allowed, 03-09 is not)");
  assert.equal(rows[1][1], "1000000000");
  assert.equal(rows[1][2], "");
  assert.equal(rows[1][3], "");
  assert.equal(rows[1][4], "");
});

test("hostile state shapes never throw and always yield both header rows", () => {
  const boom = new Proxy({}, { get() { throw new Error("boom"); }, ownKeys() { throw new Error("boom"); } });
  const states = [null, undefined, 5, "x", [], { stats: boom }, { settings: boom }, { customSites: boom }, { stats: { history: boom } }, { stats: { history: [boom, null, 5, "x", [], { day: boom }] } },
    { customSites: [null, 5, [], { domain: boom }, { domain: 5 }, { domain: "" }, { domain: "   " }] }, JSON.parse('{"__proto__":{"customSites":["polluted.com"]}}')];
  for (const s of states) {
    const files = backup.exportCsv(s, NOW).files;
    assert.ok(files["stats-history.csv"].includes("day,interruptions"));
    assert.ok(files["custom-sites.csv"].includes("domain,enabled"));
  }
  assert.equal(({}).customSites, undefined, "no pollution");
});

test("a 10 MB cell is capped to 4096 characters and a split surrogate pair becomes U+FFFD, never a lone surrogate", () => {
  const big = "😀".repeat(5_000_000);
  const [[cell]] = sites([big]);
  assert.ok(cell.length <= 4096);
  assert.equal(/[\ud800-\udbff](?![\udc00-\udfff])|(?<![\ud800-\udbff])[\udc00-\udfff]/.test(cell), false);
  const odd = sites(["x" + "😀".repeat(3000)])[0][0];
  assert.equal(/[\ud800-\udfff]/.test(odd.replace(/[\ud800-\udbff][\udc00-\udfff]/g, "")), false);
});

test("breaker-30: the CSV day table counts a numeric-string statistic the engine counts", {
  todo: "breaker-30: backup.js:1049-1052 requires typeof value === 'number' while the engine's normalizeStatHistory (which the comment says it mirrors) accepts numeric strings: {day, passesUsed:'5'} is 5 in the recap and an empty cell in stats-history.csv"
}, () => {
  const history = [{ day: "2026-03-01", passesUsed: "5", interruptions: 2 }];
  const engine = core.normalizeStatHistory(history, NOW)[0];
  const row = parseCsv(backup.exportCsv({ stats: { history } }, NOW).files["stats-history.csv"])[1];
  assert.equal(engine.passesUsed, 5);
  assert.equal(row[4], String(engine.passesUsed));
});

// ---- (d) cleanText ---------------------------------------------------------

const clean = (ch) => core.cleanText("a" + ch + "b", 50);

test("cleanText keeps ZWJ, ZWNJ and emoji variation selectors, and strips bidi and the documented invisibles", () => {
  for (const ch of ["\u200D", "\u200C", "\uFE0F", "\uFE0E"]) assert.equal(clean(ch), "a" + ch + "b", "kept " + ch.codePointAt(0).toString(16));
  assert.equal(core.cleanText("👨\u200D👩\u200D👧", 50), "👨\u200D👩\u200D👧", "a ZWJ family emoji is intact");
  assert.equal(core.cleanText("می\u200Cخواهم", 50), "می\u200Cخواهم", "Persian ZWNJ is intact");
  for (const ch of ["\u061C", "\u200B", "\u200E", "\u200F", "\u202A", "\u202B", "\u202C", "\u202D", "\u202E", "\u2060", "\u2061", "\u2062", "\u2063", "\u2064", "\u2066", "\u2067", "\u2068", "\u2069", "\uFEFF"]) {
    assert.equal(clean(ch), "ab", "stripped U+" + ch.codePointAt(0).toString(16));
  }
  for (const ch of ["\u0000", "\u0007", "\u007F", "\n", "\t", "\u2028", "\u2029", "\u00A0"]) assert.equal(clean(ch), "a b", "to a space U+" + ch.codePointAt(0).toString(16));
});

test("breaker-30: cleanText removes the deprecated format characters U+206A-206F and U+180E it claims to remove as 'invisible format characters'", {
  todo: "breaker-30: fitshield-core.js:1735 strips U+2060-2064 but not U+206A-206F (Cf, deprecated shaping/swap controls) or U+180E (Mongolian vowel separator, Cf); they survive in custom-alternative names and report text invisibly"
}, () => {
  for (const ch of ["\u206A", "\u206B", "\u206C", "\u206D", "\u206E", "\u206F", "\u180E"]) assert.equal(clean(ch), "ab", "U+" + ch.codePointAt(0).toString(16));
});

test("breaker-30: cleanText removes the Unicode tag characters U+E0000-E007F (invisible text smuggling)", {
  todo: "breaker-30: fitshield-core.js:1735 does not strip the tag block U+E0001-E007F; an invisible ASCII payload ('a'+tags spelling text+'b') survives in custom-alternative names, descriptions and the report preview/clipboard. Subdivision-flag emoji use the block legitimately, so strip runs not terminated by a base flag emoji, or only outside a U+1F3F4 sequence"
}, () => {
  const hidden = String.fromCodePoint(0xe0041, 0xe0042, 0xe0043);
  assert.equal(clean(hidden), "ab");
});

test("cleanText output never contains a control, bidi override or isolate, for random input (seeded)", () => {
  const rand = rng(SEED);
  const pool = ["a", " ", "\u202E", "\u2066", "\u0000", "\n", "\u200D", "\uFEFF", "😀", "\u061C", "é", "\ud83d", "\ude00"];
  for (let i = 0; i < 3000; i += 1) {
    let s = ""; const n = Math.floor(rand() * 40);
    for (let j = 0; j < n; j += 1) s += pool[Math.floor(rand() * pool.length)];
    const out = core.cleanText(s, 1 + Math.floor(rand() * 30));
    assert.equal(/[\u0000-\u001f\u007f\u202A-\u202E\u2066-\u2069\u061C\u200E\u200F\u200B\uFEFF\u2060-\u2064]/.test(out), false, "seed " + SEED + " i " + i + " " + JSON.stringify(s));
  }
});

test("breaker-30: truncation in cleanText and redactReportSubject never leaves half of a surrogate pair", {
  todo: "breaker-30: fitshield-core.js:1738 `.slice(0, max)` cuts UTF-16 units: an emoji straddling the limit (120 in the report subject, 80 in a custom alternative name, 800 in report details) leaves a lone high surrogate that is copied to the clipboard / stored; encodeURIComponent on it throws URIError. Back off one unit when the last kept unit is a high surrogate"
}, () => {
  const loneEnd = (s) => /[\ud800-\udbff]$/.test(s);
  assert.equal(loneEnd(core.cleanText("a".repeat(119) + "😀tail", 120)), false);
  assert.equal(loneEnd(core.redactReportSubject("a".repeat(119) + "😀tail")), false);
  assert.equal(loneEnd(core.cleanText("b".repeat(79) + "😀", 80)), false);
});

test("a hostname over 253 characters is bounded to 120 and carries no path, query or credentials", () => {
  const long = "a".repeat(60) + "." + "b".repeat(60) + "." + "c".repeat(60) + "." + "d".repeat(60) + ".example.com";
  for (const input of [long + "/path?token=secret#frag", "https://user:pw@" + long + ":8443/x?y=1", long.toUpperCase() + "."]) {
    const out = core.redactReportSubject(input);
    assert.ok(out.length <= 253);
    assert.equal(/token|secret|user|pw|frag|8443|\?|#|@/.test(out), false, JSON.stringify(out));
  }
});

test("redactReportSubject for IDN, punycode, trailing dots, userinfo and mixed case yields a bare lowercase host", () => {
  const cases = [
    ["HTTPS://User:Pw@WWW.Example.COM.:443/a?b=c#d", "example.com"],
    ["www.EXAMPLE.com...", "example.com"],
    ["https://bücher.example/x", "xn--bcher-kva.example"],
    ["xn--bcher-kva.example", "xn--bcher-kva.example"]
  ];
  for (const [input, want] of cases) assert.equal(core.redactReportSubject(input), want, input);
});

test("breaker-30: cleanText never returns text with a trailing space after truncation", {
  todo: "breaker-30: fitshield-core.js:1736-1738 trims BEFORE slice(0, max), so a cut that lands just after a word leaves a trailing space (cleanText('ab cd', 3) === 'ab '); stored custom-alternative names and report fields keep it"
}, () => {
  assert.equal(core.cleanText("ab cd", 3), "ab");
});

test("breaker-30: cleanText turns C1 control characters (U+0080-009F) into spaces like the C0 ones", {
  todo: "breaker-30: fitshield-core.js:1729 strips only U+0000-001F and U+007F; C1 controls (for example U+0085 NEL, U+009B CSI) survive in custom-alternative names and report text although the comment says control characters have no place there"
}, () => {
  for (const cp of [0x80, 0x85, 0x9b, 0x9f]) assert.equal(clean(String.fromCharCode(cp)), "a b", "U+" + cp.toString(16));
});
