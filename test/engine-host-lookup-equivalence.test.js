"use strict";
// Property test: the memoised isBlockedHost / entryMatchesHost in FS Engine
// must answer exactly like the original per-call implementation (reproduced
// below as the reference) on seeded random hosts, and must never serve a stale
// answer for an entry mutated in place.

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");

const engine = require("../FS Engine/index.js");
const { normalizeHostname, domainMatches } = require("../FS Engine/hostnames.js");

const ROOT = path.join(__dirname, "..");
const entries = ["delivery", "fast-food"].flatMap(
  (name) => JSON.parse(fs.readFileSync(path.join(ROOT, "data", "blocklists", `${name}.json`), "utf8")).entries
);

function refDomains(entry) {
  if (!entry || typeof entry !== "object") return [];
  const domains = [normalizeHostname(entry.domain)];
  if (Array.isArray(entry.aliases)) entry.aliases.forEach((a) => domains.push(normalizeHostname(a)));
  return [...new Set(domains.filter((d) => d && d.includes(".")))];
}
const refEntryMatches = (entry, host) => refDomains(entry).some((d) => domainMatches(host, d));
function refBlocked(host, options) {
  const { onlyEnabled = true, entries: list, ...filters } = options || {};
  const pool = onlyEnabled ? (list || []).filter((e) => e && e.enabled !== false) : list || [];
  return engine.filterEntries(filters, pool).some((e) => refEntryMatches(e, host));
}

function prng(seed) {
  let s = seed >>> 0;
  return () => {
    s = (Math.imul(s, 1664525) + 1013904223) >>> 0;
    return s / 4294967296;
  };
}

test("memoised host lookup equals the reference on seeded random hosts", () => {
  const rand = prng(20261225);
  const pick = (a) => a[Math.floor(rand() * a.length)];
  const domains = entries.flatMap((e) => refDomains(e));
  assert.ok(domains.length > 1000, "real catalog domains present");
  const decorate = [
    (d) => d,
    (d) => d.toUpperCase(),
    (d) => `www.${d}`,
    (d) => `${d}.`,
    (d) => `sub${Math.floor(rand() * 99)}.${d}`,
    (d) => `a.b.${d}`,
    (d) => `https://${d}/path?q=1#f`,
    (d) => `${d}:8080`,
    (d) => `user:pw@${d}`,
    (d) => `fake-${d}`,
    (d) => `${d}.evil.test`,
    (d) => `x${d}`,
    (d) => d.split(".").slice(1).join(".") || d,
    (d) => d.split("").reverse().join(""),
    (d) => `bücher.${d}`,
    (d) => `xn--bcher-kva.${d}`,
    (d) => `${d}\t.`,
    (d) => `www.www.${d}`
  ];
  const optionSets = [{}, { onlyEnabled: false }, { type: "fast-food" }, { country: "US" }, { category: "pizza" }];
  let hits = 0;
  const N = 1500;

  for (let i = 0; i < N; i += 1) {
    const host = rand() < 0.1 ? `${Math.floor(rand() * 1e6).toString(36)}.example.org` : pick(decorate)(pick(domains));
    const opts = { ...pick(optionSets), entries };
    const expected = refBlocked(host, opts);
    assert.equal(engine.isBlockedHost(host, opts), expected, `isBlockedHost ${host}`);
    hits += expected ? 1 : 0;

    const entry = pick(entries);
    assert.equal(engine.entryMatchesHost(entry, host), refEntryMatches(entry, host), `entryMatchesHost ${host}`);
  }

  assert.ok(hits > N * 0.2 && hits < N * 0.95, `mix of blocked and allowed inputs (hits=${hits})`);
});

test("degenerate hosts and entries match the reference", () => {
  const odd = [undefined, null, "", " ", ".", "com", "..", 5, {}, "a..b", "[::1]", "http://", "\u0000"];
  const bad = [null, undefined, 3, "str", {}, { domain: "com" }, { domain: "a.com", aliases: "x.com" }, { domain: "a.com", aliases: [null, "b.org", 4] }];
  for (const h of odd) {
    assert.equal(engine.isBlockedHost(h, { entries }), refBlocked(h, { entries }));
    for (const e of bad) assert.equal(engine.entryMatchesHost(e, h), refEntryMatches(e, h));
  }
  assert.equal(engine.isBlockedHost("a.com", { entries: bad }), refBlocked("a.com", { entries: bad }));
});

test("in-place mutation of an entry is never answered from a stale memo", () => {
  const entry = { domain: "first.com", aliases: ["alias.org"], enabled: true };
  const list = [entry];
  assert.equal(engine.isBlockedHost("x.first.com", { entries: list }), true);
  assert.equal(engine.isBlockedHost("alias.org", { entries: list }), true);
  entry.domain = "second.com";
  assert.equal(engine.isBlockedHost("x.first.com", { entries: list }), false);
  assert.equal(engine.isBlockedHost("second.com", { entries: list }), true);
  entry.aliases.push("third.net");
  assert.equal(engine.isBlockedHost("third.net", { entries: list }), true);
  entry.aliases[0] = "renamed.org";
  assert.equal(engine.isBlockedHost("alias.org", { entries: list }), false);
  delete entry.aliases;
  assert.equal(engine.isBlockedHost("renamed.org", { entries: list }), false);
  entry.enabled = false;
  assert.equal(engine.isBlockedHost("second.com", { entries: list }), false);
  assert.equal(engine.isBlockedHost("second.com", { entries: list, onlyEnabled: false }), true);
});
