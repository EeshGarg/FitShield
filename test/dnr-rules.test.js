"use strict";
/**
 * Shape and failure handling of the declarativeNetRequest rules the worker installs.
 *
 * One rule per site, matched by requestDomains (label-boundary host match), each domain
 * listed bare and with a trailing dot. These tests drive the real background worker.
 */
const test = require("node:test");
const assert = require("node:assert/strict");

const { loadBackground } = require("./helpers/background-harness.js");
const { requestDomains, bareDomains, isDotted } = require("./helpers/dnr.js");

const siteKey = (rule) => new URL(rule.action.redirect.url).searchParams.get("site");

test("one rule per site, no urlFilter, main_frame only", async () => {
  const bg = loadBackground();
  await bg.context.queueRefreshBlockingState();
  const rules = Array.from(bg.rules());

  assert.ok(rules.length > 2000);
  const keys = rules.map(siteKey);
  assert.equal(new Set(keys).size, rules.length, "rule count must equal site count (no site split over two rules)");
  assert.ok(keys.every(Boolean));
  rules.forEach((rule) => {
    assert.equal("urlFilter" in rule.condition, false);
    assert.deepEqual(Array.from(rule.condition.resourceTypes), ["main_frame"]);
  });
});

test("every bare domain has a dotted copy, and nothing ends in two dots", async () => {
  const bg = loadBackground();
  await bg.context.queueRefreshBlockingState();

  for (const rule of Array.from(bg.rules())) {
    const list = requestDomains(rule);
    assert.ok(list.length > 0 && list.length % 2 === 0, `${siteKey(rule)} lists an odd number of entries`);
    bareDomains(rule).forEach((d) => assert.ok(list.includes(`${d}.`), `${d} has no trailing-dot copy`));
    list.filter(isDotted).forEach((d) => {
      assert.equal(d.endsWith(".."), false, d);
      assert.ok(list.includes(d.slice(0, -1)), `${d} has no bare counterpart`);
    });
  }
});

test("over the browser's rule cap: nothing is written, the previous rules stay, diagnostics say why", async () => {
  const bg = loadBackground({}, { ruleCap: 5 });
  await bg.context.queueRefreshBlockingState().catch(() => {});

  assert.equal(bg.updateCalls().length, 0, "updateDynamicRules must not be called over the cap");
  assert.equal(bg.rules().length, 0);
  const diag = bg.diag();
  assert.match(diag.lastDecision, /rules NOT updated .* exceeds the browser limit of 5/);
  assert.ok(diag.lastError && /Too many blocking rules/.test(diag.lastError.message));

});

test("shrinking the cap after rules are installed keeps the previous rules untouched", async () => {
  const bg = loadBackground();
  await bg.context.queueRefreshBlockingState();
  const before = bg.rules();
  const callsBefore = bg.updateCalls().length;
  assert.ok(before.length > 2000);

  bg.setRuleCap(10);
  await bg.changeStorage({ deliverySitesEnabled: false }); // would normally drop the delivery rules

  assert.equal(bg.updateCalls().length, callsBefore, "no update may be attempted over the cap");
  assert.equal(bg.rules(), before, "the previously installed rules are kept as they were");
  assert.match(bg.diag().lastDecision, /rules NOT updated/);
});

test("a browser that rejects dotted entries gets one retry without them, and blocking stays on", async () => {
  const bg = loadBackground({}, {
    rejectUpdate: (config) =>
      (config.addRules || []).some((r) => r.condition.requestDomains.some(isDotted)) ? "invalid requestDomains" : undefined
  });
  await bg.context.queueRefreshBlockingState();

  const calls = bg.updateCalls();
  assert.equal(calls.length, 2, "exactly one retry");
  assert.ok(bg.rules().length > 2000, "blocking is active after the retry");
  assert.ok(bg.rules().every((r) => requestDomains(r).every((d) => !isDotted(d))));
  const diag = bg.diag();
  assert.match(diag.lastDecision, /active — \d+ redirect rule\(s\) \(trailing-dot coverage unavailable in this browser\)/);
  assert.ok(diag.lastError && /trailing-dot/.test(diag.lastError.message), "the first error is recorded");
});

test("when the retry fails too, the error is rethrown, recorded, and nothing is installed", async () => {
  const bg = loadBackground({}, { rejectUpdate: () => "quota exceeded" });
  await assert.rejects(() => bg.context.queueRefreshBlockingState(), /quota exceeded/);

  assert.equal(bg.updateCalls().length, 2);
  assert.equal(bg.rules().length, 0);
  const diag = bg.diag();
  assert.equal(diag.lastDecision, "rules NOT updated — the browser rejected the rule update");
  assert.ok(diag.lastError && /Failed to install blocking rules/.test(diag.lastError.message));
  assert.match(diag.lastError.detail, /quota exceeded/);
});
