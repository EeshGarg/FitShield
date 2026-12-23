"use strict";
/**
 * Adversarial matching tests (QA lane).
 *
 * Compares the canonical JS matcher (FS Engine) against the declarativeNetRequest
 * rules the real background worker generates, using a faithful model of Chrome's
 * `requestDomains` semantics: a rule matches the listed domain and its subdomains on a
 * label boundary (each rule lists every domain bare and with a trailing dot).
 *
 * Tests named "regression:" pin defects that were found and fixed.
 */

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");

const { loadBackground } = require("./helpers/background-harness.js");
const hostnames = require("../FS Engine/hostnames.js");
const { getEntryDomains, entryMatchesHost } = require("../FS Engine/entries.js");
const core = require("../extension/fitshield-core.js");

const ROOT = path.join(__dirname, "..");
const ENTRIES = ["fast-food", "delivery"].flatMap((file) =>
  JSON.parse(fs.readFileSync(path.join(ROOT, "data", "blocklists", `${file}.json`), "utf8")).entries
);

// Model of declarativeNetRequest `requestDomains`: a rule matches a request when the host
// equals a listed domain or ends with ".<listed domain>" (label boundary, case-insensitive).
// Indexed so thousands of probes stay fast: walk the host's label suffixes against a set.
function indexRules(all) {
  const domains = new Set();
  all.forEach((r) => (r.condition.requestDomains || []).forEach((d) => domains.add(String(d).toLowerCase())));
  return { domains };
}
function dnrHit(index, url) {
  let host = new URL(url).hostname.toLowerCase();
  // requestDomains compares the request host with a single trailing dot stripped.
  if (host.endsWith('.')) host = host.slice(0, -1);
  for (let i = 0; i < host.length; i++) {
    if (i !== 0 && host[i - 1] !== '.') continue;
    if (index.domains.has(host.slice(i))) return true;
  }
  return false;
}

let cachedRules = null;
let cachedIndex = null;
async function rules() {
  if (!cachedRules) {
    const bg = loadBackground();
    await bg.context.queueRefreshBlockingState();
    cachedRules = bg.rules();
    cachedIndex = indexRules(cachedRules);
  }
  return cachedIndex;
}
const dnrBlocks = (index, host) => dnrHit(index, 'https://' + host + '/');
// Fast equivalent of entryMatchesHost over the whole catalog: normalize once, then walk
// label suffixes against a set. Cross-checked against the real matcher in a test below.
const JS_DOMAINS = new Set(ENTRIES.filter((e) => e.enabled !== false).flatMap((e) => getEntryDomains(e)));
function jsBlocks(host) {
  const h = hostnames.normalizeHostname(host);
  const labels = h.split('.');
  for (let i = 0; i < labels.length; i++) {
    if (h && JS_DOMAINS.has(labels.slice(i).join('.'))) return true;
  }
  return false;
}

// ---------------------------------------------------------------------------
// JS matcher
// ---------------------------------------------------------------------------

test("JS matcher: subdomains, case, www, trailing dots, ports match; siblings do not", () => {
  const yes = ["KFC.COM", "m.kfc.com", "a.b.c.kfc.com", "kfc.com.", "kfc.com:8080", "https://user:pw@kfc.com/x", "www.www.kfc.com", "  kfc.com\t"];
  const no = ["notkfc.com", "kfc.com.evil.net", "evil.net/?kfc.com", "https://kfc.com:443@evil.com/", "wwwkfc.com", "kfc.co", "xkfc.com", ""];
  yes.forEach((h) => assert.equal(hostnames.domainMatches(h, "kfc.com"), true, h));
  no.forEach((h) => assert.equal(hostnames.domainMatches(h, "kfc.com"), false, JSON.stringify(h)));
  assert.equal(hostnames.domainMatches("kfc.com", ""), false);
  assert.equal(hostnames.domainMatches("", ""), false);
});

test("regression: JS matcher treats unicode and punycode forms of one IDN as different hosts", () => {
  // Browsers hand extensions punycode hostnames; the curated data stores one entry unicode.
  const idn = ENTRIES.find((e) => /[^\x00-\x7f]/.test(e.domain));
  assert.ok(idn, "expected an IDN entry in the curated data");
  const ascii = new URL(`https://${idn.domain}`).hostname;
  assert.notEqual(ascii, idn.domain);
  assert.equal(entryMatchesHost(idn, ascii), true, `punycode ${ascii} should match entry ${idn.domain}`);
  assert.equal(entryMatchesHost(idn, `m.${ascii}`), true);
  assert.equal(entryMatchesHost(idn, idn.domain.toUpperCase()), true);
  // Symmetric: an ASCII entry must match its unicode spelling.
  assert.equal(hostnames.domainMatches("bücher.de", "xn--bcher-kva.de"), true);
  assert.equal(hostnames.domainMatches("xn--bcher-kva.de", "bücher.de"), true);
});

// ---------------------------------------------------------------------------
// JS matcher vs generated DNR rules
// ---------------------------------------------------------------------------

test("DNR rules block apex, www, m., deep subdomains and uppercase of every JS-blocked catalog domain", async () => {
  const all = await rules();
  const misses = [];
  for (const entry of ENTRIES) {
    for (const d of getEntryDomains(entry)) {
      const ascii = new URL(`https://${d}`).hostname;
      for (const host of [ascii, `www.${ascii}`, `m.${ascii}`, `a.b.c.${ascii}`, ascii.toUpperCase()]) {
        if (!dnrBlocks(all, host)) misses.push(host);
      }
    }
  }
  assert.deepEqual(misses.slice(0, 10), []);
});

test("regression: DNR rules are label-boundary host matches, so look-alike hosts the JS matcher allows are redirected", async () => {
  const all = await rules();
  const falsePositives = [];
  for (const entry of ENTRIES) {
    for (const d of getEntryDomains(entry)) {
      const ascii = new URL(`https://${d}`).hostname;
      for (const host of [`${ascii}.evil.example`, `${ascii}x.example`]) {
        if (!jsBlocks(host) && dnrBlocks(all, host)) falsePositives.push(`${host} (rule ${ascii})`);
      }
    }
  }
  assert.equal(falsePositives.length, 0, `${falsePositives.length} look-alike hosts blocked by DNR only, e.g. ${falsePositives.slice(0, 5).join("; ")}`);
});

test("regression: short TLD-style entries (kfc.co, ele.me, jet.dk, ...) block unrelated registrable domains", async () => {
  const all = await rules();
  // Real, unrelated-looking hosts that merely START with a curated domain at a label boundary.
  const probes = ["kfc.community", "kfc.codes", "hugoapp.company", "justo.company", "ele.media", "ele.me.evil.example", "oda.community", "max.se.evil.example"];
  const wrong = probes.filter((h) => !jsBlocks(h) && dnrBlocks(all, h));
  assert.deepEqual(wrong, [], "these hosts are not on the blocklist but the generated rules redirect them");
});

test("regression: look-alikes are not matched, but a trailing-dot FQDN of a blocked host is", async () => {
  const all = await rules();
  for (const host of ["kfc.community", "kfc.co.evil.example", "notkfc.com", "kfc.com.evil.example"]) {
    assert.equal(dnrBlocks(all, host), false, host);
  }
  for (const host of ["kfc.com", "kfc.com.", "www.kfc.com.", "KFC.COM."]) {
    assert.equal(dnrBlocks(all, host), true, host);
    assert.equal(jsBlocks(host), true, `${host} (JS matcher)`);
  }
});

test("DNR and JS agree on every sibling suffix-sharing host (notX.com, xX.com)", async () => {
  const all = await rules();
  const disagreements = [];
  for (const entry of ENTRIES) {
    const d = getEntryDomains(entry)[0];
    if (!d || !/^[a-z0-9.-]+$/.test(d) || d.split(".")[0].length > 28) continue;
    const ascii = new URL(`https://${d}`).hostname;
    const parses = (h) => { try { return new URL(`https://${h}`).hostname === h; } catch { return false; } };
    // Prefixing a punycode (xn--) host yields an invalid label, so those probes are skipped.
    for (const host of [`not${ascii}`, `x-${ascii}`, `${ascii.split(".")[0]}-${ascii}`].filter((h) => h.split(".")[0].length <= 63 && !h.includes("xn--") && parses(h))) {
      if (jsBlocks(host) !== dnrBlocks(all, host)) disagreements.push(host);
    }
  }
  assert.deepEqual(disagreements.slice(0, 10), []);
});

test("generated rules: ids unique, requestDomains ASCII, IDN domain punycoded and still blocked", async () => {
  const all = await rules();
  const list = cachedRules;
  assert.equal(new Set(list.map((r) => r.id)).size, list.length);
  list.forEach((r) => (r.condition.requestDomains || []).forEach((d) => assert.match(d, /^[a-z0-9][a-z0-9.-]*$/)));
  const idn = ENTRIES.find((e) => /[^\x00-\x7f]/.test(e.domain));
  const ascii = new URL(`https://${idn.domain}`).hostname;
  assert.equal(dnrBlocks(all, ascii), true);
  assert.equal(dnrBlocks(all, `www.${ascii}`), true);
});

// ---------------------------------------------------------------------------
// Custom sites (user input -> rules)
// ---------------------------------------------------------------------------

test("custom sites: case, trailing dot, scheme, path, www are normalized", () => {
  const norm = (v) => core.normalizeCustomSites([v]).map((s) => s.domain);
  assert.deepEqual(norm("KFC.com"), ["kfc.com"]);
  assert.deepEqual(norm("kfc.com."), ["kfc.com"]);
  assert.deepEqual(norm("https://www.kfc.com/menu?x=1#y"), ["kfc.com"]);
  assert.deepEqual(norm(""), []);
  assert.deepEqual(norm("   "), []);
  assert.deepEqual(norm(null), []);
  assert.deepEqual(core.normalizeCustomSites([" kfc.com", "KFC.COM", "kfc.com/"]).map((s) => s.domain), ["kfc.com"]);
  assert.deepEqual(core.normalizeCustomSites("not an array"), []);
});

test("regression: custom site pasted with a port or credentials is silently discarded", () => {
  const norm = (v) => core.normalizeCustomSites([v]).map((s) => s.domain);
  assert.deepEqual(norm("kfc.com:8080"), ["kfc.com"]);
  assert.deepEqual(norm("https://m.kfc.com:8080/x"), ["m.kfc.com"]);
  assert.deepEqual(norm("https://user:pw@kfc.com/"), ["kfc.com"]);
});

test("regression: unicode IDN custom site is dropped though its punycode form is accepted", () => {
  const norm = (v) => core.normalizeCustomSites([v]).map((s) => s.domain);
  assert.deepEqual(norm("xn--bcher-kva.de"), ["xn--bcher-kva.de"]);
  assert.deepEqual(norm("bücher.de"), ["xn--bcher-kva.de"]);
  assert.deepEqual(norm("BÜCHER.DE"), ["xn--bcher-kva.de"]);
});

// ---------------------------------------------------------------------------
// Curated data hygiene
// ---------------------------------------------------------------------------

test("curated data: domains are lowercase hostnames with no scheme, path, port, www or whitespace", () => {
  const bad = [];
  for (const e of ENTRIES) {
    for (const d of [e.domain, ...(e.aliases || [])]) {
      if (typeof d !== "string" || d !== d.trim() || d !== d.toLowerCase() || /[/:?#@\s]|^www\.|\.$/.test(d) || !d.includes(".")) bad.push(d);
    }
  }
  assert.deepEqual(bad, []);
});

test("curated data: no domain is listed by two entries with different brand names", () => {
  const seen = new Map();
  const clashes = [];
  for (const e of ENTRIES) {
    for (const d of getEntryDomains(e)) {
      if (seen.has(d) && seen.get(d) !== e.name) clashes.push(`${d}: ${seen.get(d)} / ${e.name}`);
      seen.set(d, e.name);
    }
  }
  assert.deepEqual(clashes, []);
});

test("curated data: no entry is a public suffix or a generic shared-host apex", () => {
  const forbidden = new Set(["co.uk", "com.au", "co.jp", "com.br", "github.io", "herokuapp.com", "blogspot.com", "wixsite.com", "myshopify.com", "cloudfront.net", "amazonaws.com", "azurewebsites.net", "web.app", "firebaseapp.com", "vercel.app", "netlify.app", "wordpress.com", "weebly.com", "squarespace.com", "facebook.com", "instagram.com", "google.com", "youtube.com"]);
  const bad = ENTRIES.flatMap((e) => getEntryDomains(e)).filter((d) => forbidden.has(d));
  assert.deepEqual(bad, []);
});

test("malformed entries never throw and never match", () => {
  const junk = [null, undefined, 0, "", "kfc.com", {}, { domain: "" }, { domain: "   " }, { domain: null }, { domain: 5 }, { domain: "kfc.com", aliases: "x" }, { domain: "kfc.com", aliases: [null, "", " ", 3] }];
  junk.forEach((e) => {
    assert.doesNotThrow(() => entryMatchesHost(e, "kfc.com"));
  });
  assert.equal(entryMatchesHost({ domain: "" }, ""), false);
  assert.equal(entryMatchesHost({ domain: "   " }, "anything.com"), false);
  assert.equal(entryMatchesHost({ domain: "kfc.com", aliases: [null, "", " "] }, "evil.com"), false);
  assert.deepEqual(getEntryDomains({ domain: "KFC.com", aliases: ["kfc.com", "WWW.kfc.com", "https://kfc.com/"] }), ["kfc.com"]);
});

test('fast catalog walk agrees with entryMatchesHost on a sample', () => {
  const sample = ENTRIES.filter((_, i) => i % 50 === 0).flatMap((e) => getEntryDomains(e).flatMap((d) => [d, 'm.' + d, 'x' + d, d + '.evil.example']));
  sample.forEach((h) => assert.equal(jsBlocks(h), ENTRIES.some((e) => e.enabled !== false && entryMatchesHost(e, h)), h));
});
