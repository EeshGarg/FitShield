"use strict";
/**
 * Breaker round 6: the core blocking path, end to end.
 *
 * Runs the real worker (test/helpers/background-harness.js) against the real
 * engine bundle and datasets, then asks the question that matters: is a host
 * that should be blocked blocked, and is a host the user was just let into
 * actually reachable? Tests tagged DEFECT assert the CORRECT behaviour and fail
 * until the owning lane fixes the cause; the rest pin behaviour found sound.
 */

const test = require("node:test");
const assert = require("node:assert/strict");

const { loadBackground } = require("./helpers/background-harness.js");
const { ruleMatchesHost } = require("./helpers/dnr.js");

const siteKeyOf = (rule) => rule.action.redirect.url.split("site=")[1].split("&")[0];
const blocked = (bg, host) => bg.rules().some((rule) => ruleMatchesHost(rule, host));

function pass(id, target, expiresAt, extra) {
  const now = Date.now();
  return {
    id,
    preset: "site10",
    scope: "site",
    target,
    createdAt: now - 60 * 1000,
    expiresAt,
    maxDurationMs: 3600 * 1000,
    tabId: null,
    ...(extra || {})
  };
}

// ---------------------------------------------------------------------------
// DEFECTS
// ---------------------------------------------------------------------------

test("DEFECT: a pass for a custom subdomain of a blocked brand actually opens that subdomain", async () => {
  // m.kfc.com is a custom site; kfc.com is a catalog brand. requestDomains on the
  // kfc.com rule matches m.kfc.com too, and the refresh only drops rules for
  // sites the pass covers (m.kfc.com's own), so "Continue" lands on a fresh block page.
  const bg = loadBackground({ customSites: [{ domain: "m.kfc.com", enabled: true }] });
  await bg.context.queueRefreshBlockingState();
  assert.ok(blocked(bg, "m.kfc.com"));

  const granted = await bg.message({ type: "grantPass", site: "custom-m-kfc-com", presetId: "site10" });
  assert.equal(granted.ok, true);
  assert.equal(granted.destination, "https://m.kfc.com/");

  const stillMatching = Array.from(bg.rules()).filter((rule) => ruleMatchesHost(rule, "m.kfc.com")).map(siteKeyOf);
  assert.deepEqual(stillMatching, [], `m.kfc.com is still redirected by: ${stillMatching.join(", ")}`);
});

test("DEFECT: a pass that expires while a refresh is installing rules does not leave the site open for a safety period", async () => {
  // The refresh decides "pass is live" at its start, installs ~2,500 rules, then
  // prunes the pass list at its end. A pass expiring in between is excluded from
  // the rules AND pruned before syncAlarms, so no pass alarm is armed: the site
  // stays reachable until the 15 minute safety alarm.
  const expiresAt = Date.now() + 400;
  let slept = false;
  const bg = loadBackground(
    { passes: [pass("p1", "kfc.com", expiresAt)] },
    {
      rejectUpdate: () => {
        if (!slept) {
          slept = true;
          const end = Date.now() + 600;
          while (Date.now() < end) { /* the install takes longer than the pass has left */ }
        }
        return undefined;
      }
    }
  );

  await bg.context.queueRefreshBlockingState();
  assert.ok(Date.now() > expiresAt, "precondition: the pass expired during the refresh");

  const rearmed = bg.alarms().temporaryPassExpired;
  assert.ok(
    blocked(bg, "kfc.com") || (rearmed && rearmed.when <= Date.now() + 1000),
    `kfc.com is open with an expired pass and no pass alarm (alarms: ${JSON.stringify(bg.alarms())})`
  );
});

test("DEFECT: an unreadable dynamic-rule list does not abort the whole rule install with a TypeError", async () => {
  // getDynamicRules resolves undefined (chrome.runtime.lastError set) and the
  // worker calls .map on it. The refresh rejects, no rules are installed and no
  // alarms are armed.
  const bg = loadBackground({});
  bg.evalIn(
    "chrome.declarativeNetRequest.getDynamicRules=(cb)=>{chrome.runtime.lastError={message:'busy'};try{cb();}finally{chrome.runtime.lastError=null}}"
  );

  let failure = null;
  await bg.context.queueRefreshBlockingState().catch((error) => { failure = error; });

  assert.ok(failure == null, `refresh threw: ${failure && failure.message}`);
  assert.ok(bg.rules().length > 0, "blocking rules must still be installed");
});

test("DEFECT: a per-brand exception (disabledFastFoodSiteKeys) beats a country selection", async () => {
  // docs/STORAGE.md calls these keys "Per-site exceptions". With US selected,
  // the exception is ignored and kfc.com is blocked while Settings shows it off.
  const bg = loadBackground({ disabledFastFoodSiteKeys: ["fast-food-kfc-com"], enabledCountries: ["US"] });
  await bg.context.queueRefreshBlockingState();

  assert.ok(blocked(bg, "mcdonalds.com"), "the country selection still blocks other US brands");
  assert.equal(blocked(bg, "kfc.com"), false, "the user's explicit exception for KFC was overridden");
});

// ---------------------------------------------------------------------------
// Sound behaviour, pinned
// ---------------------------------------------------------------------------

test("catalog rules never overlap: no domain is listed by two rules, so one pass unblocks exactly one brand", async () => {
  const bg = loadBackground({});
  await bg.context.queueRefreshBlockingState();
  const owner = new Map();

  for (const rule of bg.rules()) {
    for (const domain of rule.condition.requestDomains.filter((d) => !d.endsWith("."))) {
      assert.ok(!owner.has(domain), `${domain} is in rules ${owner.get(domain)} and ${rule.id}`);
      owner.set(domain, rule.id);
      assert.match(domain, /^[a-z0-9.-]+$/);
      assert.ok(!/(^\.|\.\.|^-)/.test(domain), `malformed host ${domain}`);
    }
  }

  const ids = bg.rules().map((rule) => rule.id);
  assert.equal(new Set(ids).size, ids.length, "rule ids are unique");
  assert.ok(bg.rules().length <= 5000, "within the Chrome/Firefox dynamic rule cap");
});

test("every brand's home page is blocked only by its own rule (Continue can never loop into another brand)", async () => {
  const bg = loadBackground({});
  await bg.context.queueRefreshBlockingState();
  const settings = await bg.evalIn("getSettings()");
  const byKey = new Map(bg.rules().map((rule) => [siteKeyOf(rule), rule]));

  for (const site of [...settings.deliverySites, ...settings.fastFoodSites]) {
    const own = byKey.get(site.key);
    if (!own) continue;
    const host = new URL(site.home).hostname;
    const matching = bg.rules().filter((rule) => ruleMatchesHost(rule, host));
    assert.ok(matching.length === 1 && matching[0].id === own.id, `${site.key} home ${host} matched ${matching.map(siteKeyOf).join(",")}`);
  }
});

test("two simultaneous passes: only the earliest arms the alarm, both sites open, an expired one is blocked again", async () => {
  const now = Date.now();
  const bg = loadBackground({
    passes: [
      pass("a", "kfc.com", now + 5 * 60 * 1000),
      pass("b", "doordash.com", now + 9 * 60 * 1000),
      pass("c", "mcdonalds.com", now - 1000)
    ]
  });
  await bg.context.queueRefreshBlockingState();

  assert.equal(blocked(bg, "kfc.com"), false);
  assert.equal(blocked(bg, "doordash.com"), false);
  assert.equal(blocked(bg, "mcdonalds.com"), true);
  assert.equal(bg.alarms().temporaryPassExpired.when, now + 5 * 60 * 1000);
  assert.equal(bg.store.passes.map((p) => p.id).join(), "a,b");
});

test("a browser restart with an expired pass restores its rule and prunes the record", async () => {
  const bg = loadBackground({ passes: [pass("a", "kfc.com", Date.now() + 10 * 60 * 1000)] });
  await bg.context.queueRefreshBlockingState();
  assert.equal(blocked(bg, "kfc.com"), false);

  bg.store.passes = [pass("a", "kfc.com", Date.now() - 1)];
  await bg.listeners.startup();
  await bg.evalIn("refreshChain");

  assert.equal(blocked(bg, "kfc.com"), true);
  assert.deepEqual(bg.store.passes, []);
});

test("hostile site keys and preset ids never grant anything or reach a different brand", async () => {
  const bg = loadBackground({});
  await bg.context.queueRefreshBlockingState();
  const hostile = ["__proto__", "constructor", "toString", ["x"], {}, null, "a".repeat(100000), "custom-", "FAST-FOOD-KFC-COM"];

  for (const site of hostile) {
    const result = await bg.message({ type: "grantPass", site, presetId: "site10" });
    assert.equal(result.ok, false, `site ${String(site).slice(0, 12)}`);
  }
  assert.equal((bg.store.passes || []).length, 0);

  for (const presetId of ["__proto__", "constructor"]) {
    const result = await bg.message({ type: "grantPass", site: "fast-food-kfc-com", presetId });
    assert.equal(result.ok, true);
    assert.equal(result.pass.scope, "site", "an unknown preset degrades to the narrow site pass");
    assert.equal(result.pass.target, "kfc.com");
  }
});

test("preview block pages (no token) write nothing through any durable-state message", async () => {
  const bg = loadBackground({});
  await bg.context.queueRefreshBlockingState();
  const before = JSON.stringify(bg.store);
  const sender = { id: "test", url: "chrome-extension://test/warning.html?site=fast-food-kfc-com&preview=1", frameId: 0 };
  const messages = [
    { type: "recordInterruption" },
    { type: "recordLeft" },
    { type: "recordBlockedBrand", meta: { domain: "kfc.com", category: "chicken", countries: ["US"] } },
    { type: "recordAlternativeShown", id: "x" },
    { type: "recordAlternativeSelected", id: "x" },
    { type: "recordAlternativeDismissed", id: "x" },
    { type: "markAlternativeMade", id: "x" },
    { type: "grantPass", site: "fast-food-kfc-com", presetId: "all30" },
    { type: "revokeAllPasses" },
    { type: "setPassLimits", passDailyLimit: 1, passCooldownMinutes: 5 }
  ];

  for (const message of messages) {
    await bg.messageFrom(message, sender);
    assert.equal(JSON.stringify(bg.store), before, `${message.type} wrote from a preview page`);
  }
});

test("a framed or wrong-token block page is refused; a stale token is told to ask again", async () => {
  const bg = loadBackground({});
  await bg.context.queueRefreshBlockingState();
  const token = await bg.evalIn("ensureBlockPageToken()");

  const framed = await bg.messageFrom(
    { type: "grantPass", site: "fast-food-kfc-com" },
    { id: "test", url: `chrome-extension://test/warning.html?k=${token}`, frameId: 3 }
  );
  assert.equal(framed.ok, false);

  const stale = await bg.messageFrom(
    { type: "grantPass", site: "fast-food-kfc-com" },
    { id: "test", url: "chrome-extension://test/warning.html?k=deadbeef", frameId: 0 }
  );
  assert.equal(stale.reason, "staleSurface");

  const lookalike = await bg.messageFrom(
    { type: "grantPass", site: "fast-food-kfc-com" },
    { id: "test", url: `chrome-extension://test.evil/warning.html?k=${token}`, frameId: 0 }
  );
  assert.equal(lookalike.ok, false);
  assert.equal(blocked(bg, "kfc.com"), true);
});

test("hostile custom sites: only valid lowercase ASCII hosts reach requestDomains", async () => {
  const inputs = [
    "EXAMPLE.com", "example.com:8080", "1.2.3.4", "[::1]", "http://user:pw@Foo.com:81/x?y#z",
    "m\u00fcnchen.de", "a..b.com", ".a.com", "-a.com", "foo.com.", "*.foo.com", "foo_bar.com",
    "%66oo.com", "\uff46\uff4f\uff4f.com", "fo\u200bo.com", "a".repeat(70) + ".com", "ex ample.com",
    "foo.com\u0000", "javascript:alert(1)//x.com"
  ];
  const bg = loadBackground({
    customSites: inputs, customSitesEnabled: true, deliverySitesEnabled: false, fastFoodSitesEnabled: false
  });
  await bg.context.queueRefreshBlockingState();

  for (const rule of bg.rules()) {
    for (const domain of rule.condition.requestDomains) {
      assert.match(domain, /^[a-z0-9]([a-z0-9-]*[a-z0-9])?(\.[a-z0-9]([a-z0-9-]*[a-z0-9])?)*\.?$/, `bad requestDomain ${domain}`);
    }
  }
  assert.ok(blocked(bg, "example.com") && blocked(bg, "sub.example.com") && blocked(bg, "example.com."));
  assert.ok(blocked(bg, "xn--mnchen-3ya.de"));
  assert.equal(blocked(bg, "notexample.com"), false, "a look-alike suffix is not matched");
  assert.equal(blocked(bg, "example.com.evil.test"), false);
});

// Retired assertion: "earlier set kept / NOT updated" (b728f2e, when the browser rejected
// an over-cap update whole and blocking would have stopped). 0901b9a added truncation
// and 8a6c110 applies it on incremental refresh, so the update is cut to the cap.
test("over the browser rule cap the update is truncated to the cap, custom site kept, and the decision is reported", async () => {
  const bg = loadBackground({}, { ruleCap: 5000 });
  await bg.context.queueRefreshBlockingState();
  assert.ok(bg.rules().length > 100);
  bg.setRuleCap(100);
  await bg.changeStorage({ customSites: [{ domain: "extra.example", enabled: true }] });

  assert.equal(bg.rules().length, 100, "exactly the cap: neither dropped nor over");
  assert.ok(blocked(bg, "extra.example"), "the user's own site survives the cut");
  assert.match(bg.diag().lastDecision, /lower-priority rules left out/);
  assert.doesNotMatch(bg.diag().lastDecision, /NOT updated/);
  const cold = loadBackground({ customSites: [{ domain: "extra.example", enabled: true }] }, { ruleCap: 100 });
  await cold.context.queueRefreshBlockingState();
  const strip = (r) => JSON.stringify(r).replace(/&k=[0-9a-f]+/g, "");
  assert.equal(strip(bg.rules()), strip(cold.rules()), "equals a cold boot of the same storage");
});
