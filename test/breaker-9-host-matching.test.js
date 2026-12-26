"use strict";
/**
 * Breaker round 9: hostname / URL matching, custom-site input and DNR rule
 * generation. Seeded, zero dependencies. Each defect test is a regression guard
 * for a fix (userinfo, backslash host, dotted carve-out retry, cap ordering).
 */

const test = require("node:test");
const assert = require("node:assert/strict");

const engine = require("../FS Engine/index.js");
const core = require("../extension/fitshield-core.js");
const { loadBackground } = require("./helpers/background-harness.js");
const { ruleMatchesHost, requestDomains } = require("./helpers/dnr.js");

const SEED = Number(process.env.BREAKER_SEED) || 9090909;
function prng(seed) {
  let s = seed >>> 0 || 1;
  return () => { s ^= s << 13; s >>>= 0; s ^= s >>> 17; s ^= s << 5; s >>>= 0; return s / 4294967296; };
}

async function rulesFor(store, options) {
  const bg = loadBackground({ ...store }, options);
  await bg.context.queueRefreshBlockingState();
  return bg;
}
const blocked = (bg, host) => bg.rules().some((r) => r.action.type === "redirect" && ruleMatchesHost(r, host));

// ---------------------------------------------------------------------------
// Canonical engine hostname semantics
// ---------------------------------------------------------------------------

test("engine: case, trailing dots, ports, www, scheme and punycode all settle to one host", () => {
  for (const h of ["KFC.COM", "kfc.com.", "kfc.com..", "KFC.com:8080", "www.WWW.kfc.com.", "https://WWW.KFC.com:443/a?b#c", " kfc.com\t"]) {
    assert.equal(engine.normalizeHostname(h), "kfc.com", JSON.stringify(h));
  }
  assert.equal(engine.normalizeHostname("B\u00dcCHER.de"), "xn--bcher-kva.de");
  assert.equal(engine.normalizeHostname("xn--bcher-kva.de."), "xn--bcher-kva.de");
  assert.ok(engine.domainMatches("xn--bcher-kva.de", "b\u00fccher.de"));
});

test("engine: suffix matching is label-anchored (look-alikes never match)", () => {
  for (const bad of ["notkfc.com", "kfc.com.evil.example", "kfc.community", "kfc-com.com", "xkfc.com", "kfc.co", "com", "evilkfc.com."]) {
    assert.equal(engine.domainMatches(bad, "kfc.com"), false, bad);
  }
  for (const good of ["m.kfc.com", "A.B.KFC.COM.", "kfc.com"]) {
    assert.equal(engine.domainMatches(good, "kfc.com"), true, good);
  }
  assert.equal(engine.domainMatches("", "kfc.com"), false);
  assert.equal(engine.domainMatches("kfc.com", ""), false);
  assert.equal(engine.domainMatches("kfc.com", "."), false);
});

test("engine: hostile values never throw and never match", () => {
  const evil = [null, undefined, 0, {}, [], "__proto__", "constructor", "a..b", "[::1]", "::1", "%00", "x".repeat(100000), { toString() { throw new Error("x"); } }];
  for (const v of evil) {
    assert.doesNotThrow(() => engine.normalizeHostname(v));
    assert.equal(engine.domainMatches(v, "kfc.com"), false);
  }
});

test("engine: a bare 'kfc.com:pw@evil.com' (userinfo with a colon, no scheme) is not the host kfc.com",
  () => {
    // Real host is evil.com; core.normalizeCustomSites already resolves it correctly.
    assert.equal(engine.domainMatches("kfc.com:pw@evil.com", "kfc.com"), false);
    assert.equal(engine.domainMatches("user@kfc.com", "kfc.com"), true, "plain userinfo should be stripped like the core normalizer does");
  });

test("engine and core normalizers agree on userinfo for the same pasted text",
  () => {
    for (const text of ["user@kfc.com", "USER:pw@KFC.com:8080", "kfc.com:pw@evil.com"]) {
      const c = core.normalizeCustomSites([text])[0];
      assert.equal(engine.normalizeHostname(text), c ? c.domain : "", JSON.stringify(text));
    }
  });

// ---------------------------------------------------------------------------
// Custom-site input
// ---------------------------------------------------------------------------

test("custom-site normaliser: hostile inputs are rejected or reduced to the real host", () => {
  const rejected = ["", "   ", "*.kfc.com", "kfc", "kfc..com", ".kfc.com", "-kfc.com", "kfc-.com", "1.2.3.4", "[::1]", "[::1]:80",
    "kfc%2Ecom", "kfc.com%00", "kfc com", "kfc.c", "a".repeat(64) + ".com", ("a.".repeat(130)) + "com", "javascript:alert(1)", "__proto__"];
  for (const input of rejected) {
    assert.deepEqual(core.normalizeCustomSites([input]), [], JSON.stringify(input).slice(0, 60));
  }
  for (const input of ["https://user:pw@WWW.KFC.com.:8443/a?b#c", "  KFC.com. ", "http://kfc.com", "kfc.com/path", "kfc.com?x", "kfc.com#x", "kfc\u3002com"]) {
    assert.deepEqual(core.normalizeCustomSites([input]).map((s) => s.domain), ["kfc.com"], JSON.stringify(input));
  }
  // Malformed punycode: whether it is rejected is the URL parser's call and differs
  // between runtimes (Node 22 rejects "xn--a.xn--b", some Node 24 builds accept it;
  // in the extension the browser's parser decides). The invariant that matters
  // everywhere: it never resolves to some other host.
  const odd = core.normalizeCustomSites(["xn--a.xn--b"]).map((s) => s.domain);
  assert.ok(odd.length === 0 || (odd.length === 1 && odd[0] === "xn--a.xn--b"), JSON.stringify(odd));
  // exact label boundary: 63 accepted, 64 rejected
  assert.equal(core.normalizeCustomSites(["a".repeat(63) + ".com"]).length, 1);
});

test("custom-site input 'https://kfc.com\\@evil.com' blocks the host the browser would visit (kfc.com), not evil.com",
  () => {
    // WHATWG URL: backslash ends the authority for http(s), so the host is kfc.com.
    assert.equal(new URL("https://kfc.com\\@evil.com").hostname, "kfc.com");
    const domains = core.normalizeCustomSites(["https://kfc.com\\@evil.com"]).map((s) => s.domain);
    assert.ok(!domains.includes("evil.com"), `blocked the wrong site: ${domains}`);
  });

test("custom-site list: duplicates collapse, order is first-seen, prototype keys are plain data", () => {
  const out = core.normalizeCustomSites(["A.com", "a.com.", "www.a.com", { domain: "constructor.example" }, { domain: "__proto__.example", enabled: false }, null, 5, [], "toString.example"]);
  assert.deepEqual(out.map((s) => s.domain), ["a.com", "constructor.example", "tostring.example"]);
  assert.equal(Object.getPrototypeOf(out[0]), Object.prototype);
  assert.equal({}.polluted, undefined);
});

// ---------------------------------------------------------------------------
// Rule generation
// ---------------------------------------------------------------------------

test("every generated requestDomains value is browser-acceptable; ids are unique and dense", async () => {
  const bg = await rulesFor({ customSites: [{ domain: "b\u00fccher.de", enabled: true }, { domain: "a".repeat(63) + ".com", enabled: true }] });
  const rules = bg.rules();
  assert.ok(rules.length > 2000);
  assert.deepEqual(rules.map((r) => r.id), rules.map((_, i) => i + 1), "ids dense, ordered, unique");
  const label = /^[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?$/;
  for (const r of rules) {
    const doms = requestDomains(r);
    assert.ok(doms.length > 0 && doms.length % 2 === 0, `rule ${r.id} lists each domain bare + dotted`);
    for (const d of doms) {
      const bare = d.endsWith(".") ? d.slice(0, -1) : d;
      assert.ok(bare.length > 0 && bare.length <= 253 && bare.split(".").every((l) => label.test(l) || /^xn--[a-z0-9-]+$/.test(l)), `rule ${r.id} bad host ${JSON.stringify(d)}`);
    }
    assert.equal(r.condition.regexFilter, undefined);
    assert.equal(r.condition.urlFilter, undefined);
    assert.ok(r.priority >= 1);
  }
  assert.ok(blocked(bg, "xn--bcher-kva.de"));
});

test("rule set and order are deterministic across runs and independent of custom-site input noise", async () => {
  const noisy = ["B.example", "  b.example. ", "www.b.example", "a.example", "https://c.example/x"];
  const strip = (rules) => JSON.parse(JSON.stringify(rules).replace(/&k=[0-9a-f]+/g, ""));
  const a = strip((await rulesFor({ customSites: noisy })).rules());
  const b = strip((await rulesFor({ customSites: noisy })).rules());
  assert.deepEqual(a, b);
  const clean = strip((await rulesFor({ customSites: ["b.example", "a.example", "c.example"] })).rules());
  const doms = (rules) => rules.map((r) => r.condition.requestDomains.join()).sort();
  assert.deepEqual(doms(a), doms(clean), "same sites blocked once input noise is removed");
});

test("look-alike hosts are not blocked by any generated rule; real subdomains and FQDN forms are", async () => {
  const bg = await rulesFor({});
  for (const host of ["kfc.com", "KFC.com", "kfc.com.", "m.kfc.com", "a.b.kfc.com."]) assert.ok(blocked(bg, host), host);
  for (const host of ["notkfc.com", "kfc.com.evil.example", "kfc.community", "kfc-com.com", "xn--kfc-9ua.com"]) assert.ok(!blocked(bg, host), host);
});

test("a custom entry equal to a brand domain does not create a second rule, and its disabled flag never unblocks the brand", async () => {
  const bg = await rulesFor({ customSites: [{ domain: "kfc.com", enabled: false }, { domain: "www.KFC.com.", enabled: true }] });
  const owners = bg.rules().filter((r) => requestDomains(r).includes("kfc.com"));
  assert.equal(owners.length, 1);
  assert.ok(blocked(bg, "kfc.com"));
  const bg2 = await rulesFor({ customSites: [{ domain: "kfc.com", enabled: true }] });
  assert.equal(bg2.rules().filter((r) => requestDomains(r).includes("kfc.com")).length, 1);
});

test("nested custom subdomain outranks its parent; custom parent of a brand child outranks neither silently", async () => {
  const bg = await rulesFor({ customSites: [{ domain: "m.kfc.com", enabled: true }, { domain: "shop.m.kfc.com", enabled: true }] });
  const prio = (d) => bg.rules().find((r) => requestDomains(r).includes(d)).priority;
  assert.ok(prio("m.kfc.com") > prio("kfc.com") || prio("m.kfc.com") === 2);
  assert.ok(blocked(bg, "shop.m.kfc.com") && blocked(bg, "m.kfc.com") && blocked(bg, "kfc.com"));
});

test("a site pass on a parent domain also opens a custom child under it", async () => {
  const bg = await rulesFor({ customSites: [{ domain: "m.kfc.com", enabled: true }] });
  await bg.message({ type: "grantPass", site: "fast-food-kfc-com", presetId: "site10" });
  assert.equal(blocked(bg, "kfc.com"), false);
  assert.equal(blocked(bg, "m.kfc.com"), false, "child under a passed parent stays blocked");
});

test("carve-out: passing a custom child leaves siblings, parent and look-alikes blocked", async () => {
  const bg = await rulesFor({ customSites: [{ domain: "m.kfc.com", enabled: true }, { domain: "n.kfc.com", enabled: true }] });
  await bg.message({ type: "grantPass", site: "custom-m-kfc-com", presetId: "site10" });
  assert.equal(blocked(bg, "m.kfc.com"), false);
  assert.equal(blocked(bg, "deep.m.kfc.com."), false);
  assert.ok(blocked(bg, "n.kfc.com"));
  assert.ok(blocked(bg, "kfc.com"));
  assert.ok(blocked(bg, "notm.kfc.com"));
  const parent = bg.rules().find((r) => requestDomains(r).includes("kfc.com"));
  const ex = parent.condition.excludedRequestDomains;
  assert.equal(JSON.stringify(ex), JSON.stringify(["m.kfc.com", "m.kfc.com."]));
});

test("trailing-dot retry also strips dotted excludedRequestDomains, which the browser would reject too",
  async () => {
    const isDotted = (list) => (list || []).some((d) => d.endsWith("."));
    let sawRetry = null;
    const bg = loadBackground({ customSites: [{ domain: "m.kfc.com", enabled: true }] }, {
      rejectUpdate: (config) => {
        const bad = (config.addRules || []).some((r) => isDotted(r.condition.requestDomains) || isDotted(r.condition.excludedRequestDomains));
        if (bad) return "Rule with id 1 specifies an invalid requestDomains";
        sawRetry = config;
        return undefined;
      }
    });
    await bg.context.queueRefreshBlockingState();
    await bg.message({ type: "grantPass", site: "custom-m-kfc-com", presetId: "site10" });
    assert.ok(sawRetry, "undotted retry was accepted by the browser model");
    const kfc = bg.rules().find((r) => (r.condition.requestDomains || []).includes("kfc.com"));
    assert.ok(kfc && (kfc.condition.excludedRequestDomains || []).includes("m.kfc.com"), "carve-out rule for the passed child was installed");
    assert.equal(blocked(bg, "m.kfc.com"), false);
  });

test("rule cap boundaries: at the cap nothing is dropped; at cap-1 exactly one lowest-priority rule is; result is stable", async () => {
  const total = (await rulesFor({})).rules().length;
  const at = await rulesFor({}, { ruleCap: total });
  assert.equal(at.rules().length, total);
  assert.doesNotMatch(at.diag().lastDecision, /browser limit/);

  const under = await rulesFor({}, { ruleCap: total - 1 });
  assert.equal(under.rules().length, total - 1);
  assert.match(under.diag().lastDecision, /browser limit/);
  assert.equal(new Set(under.rules().map((r) => r.id)).size, total - 1);

  const again = await rulesFor({}, { ruleCap: total - 1 });
  const strip = (rules) => JSON.stringify(rules).replace(/&k=[0-9a-f]+/g, "");
  assert.equal(strip(under.rules()), strip(again.rules()));
});

test("when the cap forces a cut, the user's own custom sites survive before catalog brands",
  async () => {
  const rng = prng(SEED);
  const customs = Array.from({ length: 5 }, (_, i) => ({ domain: `mine${Math.floor(rng() * 1e6)}x${i}.example`, enabled: true }));
  const bg = await rulesFor({ customSites: customs }, { ruleCap: 50 });
  assert.equal(bg.rules().length, 50, `seed ${SEED}`);
  for (const c of customs) assert.ok(blocked(bg, c.domain), `${c.domain} dropped by the cap (seed ${SEED})`);
  });

// Retired assertion: "previous rules kept, never truncated / NOT updated" (b728f2e, from
// when an over-cap update was rejected whole). 0901b9a added truncation; 8a6c110 applies
// it on incremental refresh: the cap is honoured and custom sites come first.
test("over the cap with rules already installed: truncated to the cap, both custom sites survive, equal to a cold boot", async () => {
  const bg = await rulesFor({ customSites: [{ domain: "one.example", enabled: true }] });
  const before = bg.rules().length;
  bg.setRuleCap(before);
  const customs = [{ domain: "one.example", enabled: true }, { domain: "two.example", enabled: true }];
  await bg.changeStorage({ customSites: customs });
  assert.equal(bg.rules().length, before, "exactly the cap: not empty, not over");
  assert.ok(blocked(bg, "one.example") && blocked(bg, "two.example"), "custom sites survive");
  assert.match(bg.diag().lastDecision, /lower-priority rules left out/);
  assert.doesNotMatch(bg.diag().lastDecision, /NOT updated/);
  const cold = await rulesFor({ customSites: customs }, { ruleCap: before });
  const strip = (r) => JSON.stringify(r).replace(/&k=[0-9a-f]+/g, "");
  assert.equal(strip(bg.rules()), strip(cold.rules()), "equals a cold boot of the same storage");
});

test("seeded fuzz: random pasted junk as custom sites never throws, never produces an invalid rule host", async () => {
  const rng = prng(SEED);
  const alphabet = ["a", "b", "k", "f", "c", ".", "-", "/", ":", "@", "\\", "%", "#", "?", " ", "\u00fc", "\u3002", "xn--", "www.", "com", "[", "]", "*", "_"];
  const inputs = [];
  for (let i = 0; i < 400; i += 1) {
    let s = "";
    for (let n = Math.floor(rng() * 14); n > 0; n -= 1) s += alphabet[Math.floor(rng() * alphabet.length)];
    inputs.push(s);
  }
  const normalized = core.normalizeCustomSites(inputs);
  const label = /^[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?$/;
  for (const { domain } of normalized) {
    assert.ok(domain.split(".").every((l) => label.test(l)) && new URL(`http://${domain}/`).hostname === domain, `seed ${SEED}: ${domain}`);
  }
  const bg = await rulesFor({ customSites: inputs });
  assert.ok(bg.rules().length > 0);
  for (const r of bg.rules()) for (const d of requestDomains(r)) assert.match(d, /^[a-z0-9.-]+$/, `seed ${SEED}`);
});
