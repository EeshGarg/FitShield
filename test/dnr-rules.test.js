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

test("over the browser's rule cap on a fresh install: the highest-priority subset up to the cap is installed", async () => {
  const bg = loadBackground({}, { ruleCap: 5 });
  await bg.context.queueRefreshBlockingState();

  const rules = Array.from(bg.rules());
  assert.equal(rules.length, 5, "exactly the cap is installed, not zero and not over");
  assert.equal(bg.updateCalls().length, 1);
  const diag = bg.diag();
  assert.match(diag.lastDecision, /browser limit/);
  assert.match(diag.lastDecision, /active/);
});

// Retired assertions: "no update attempted / previous rules untouched / NOT updated"
// (b728f2e, when the browser rejected an over-cap update whole). 0901b9a added truncation
// and 8a6c110 applies it on incremental refresh: one atomic update, already within the cap.
test("shrinking the cap after rules are installed installs a truncated set within the cap, equal to a cold boot", async () => {
  const bg = loadBackground();
  await bg.context.queueRefreshBlockingState();
  const callsBefore = bg.updateCalls().length;
  assert.ok(bg.rules().length > 2000);

  bg.setRuleCap(10);
  await bg.changeStorage({ deliverySitesEnabled: false });

  const calls = bg.updateCalls();
  assert.equal(calls.length, callsBefore + 1, "one atomic update");
  assert.ok(calls.at(-1).addRules.length <= 10, "the browser is never sent an over-cap batch");
  const rules = Array.from(bg.rules());
  assert.ok(rules.length > 0 && rules.length <= 10, "never empty, never over the cap");
  assert.deepEqual(rules.map((r) => r.id), rules.map((_, i) => i + 1));
  const diag = bg.diag();
  assert.match(diag.lastDecision, /lower-priority rules left out/);
  assert.doesNotMatch(diag.lastDecision, /NOT updated/);
  const cold = loadBackground({ deliverySitesEnabled: false }, { ruleCap: 10 });
  await cold.context.queueRefreshBlockingState();
  const strip = (r) => JSON.stringify(r).replace(/&k=[0-9a-f]+/g, "");
  assert.equal(strip(rules), strip(cold.rules()), "equals a cold boot of the same storage");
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

test("a non-requestDomains error (quota) fails after one update call and records the real error", async () => {
  const bg = loadBackground({}, { rejectUpdate: () => "quota exceeded" });
  await assert.rejects(() => bg.context.queueRefreshBlockingState(), /quota exceeded/);

  assert.equal(bg.updateCalls().length, 1, "only requestDomains-shaped errors are retried");
  assert.equal(bg.rules().length, 0);
  const diag = bg.diag();
  assert.equal(diag.lastDecision, "rules NOT updated — the browser rejected the rule update");
  assert.ok(diag.lastError && /Failed to install blocking rules/.test(diag.lastError.message));
  assert.match(diag.lastError.detail, /quota exceeded/);
});

test("a requestDomains-shaped error that also fails on retry still retries once, then fails", async () => {
  const bg = loadBackground({}, { rejectUpdate: () => "invalid requestDomains entry" });
  await assert.rejects(() => bg.context.queueRefreshBlockingState(), /requestDomains/);

  assert.equal(bg.updateCalls().length, 2, "exactly one retry without the dotted entries");
  assert.equal(bg.rules().length, 0);
  assert.equal(bg.diag().lastDecision, "rules NOT updated — the browser rejected the rule update");
});
