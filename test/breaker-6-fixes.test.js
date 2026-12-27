"use strict";
/**
 * Behaviour tests for the breaker-6 fixes in the worker: carve-outs for passed
 * subdomains, deterministic overlap, tab-scoped session rules and their honest
 * fallback, the fresh-install rule cap, and error-specific retries.
 */

const test = require("node:test");
const assert = require("node:assert/strict");

const { loadBackground } = require("./helpers/background-harness.js");

// requestDomains matching that also honours excludedRequestDomains, like the browser.
const matches = (rule, host) => {
  const hit = (list) => (list || []).some((d) => host === d || host.endsWith(`.${d}`));
  return hit(rule.condition.requestDomains) && !hit(rule.condition.excludedRequestDomains);
};
const blocked = (bg, host) => bg.rules().some((rule) => rule.action.type === "redirect" && matches(rule, host));
const tabPass = (target, tabId) => ({
  id: "t1", preset: "tab", scope: "site", target, createdAt: Date.now() - 1000,
  expiresAt: Date.now() + 3600 * 1000, maxDurationMs: 7200 * 1000, tabId
});

test("a passed custom subdomain is carved out of its brand's rule; the brand stays blocked", async () => {
  const bg = loadBackground({ customSites: [{ domain: "m.kfc.com", enabled: true }] });
  await bg.context.queueRefreshBlockingState();
  await bg.message({ type: "grantPass", site: "custom-m-kfc-com", presetId: "site10" });

  assert.equal(blocked(bg, "m.kfc.com"), false);
  assert.equal(blocked(bg, "x.m.kfc.com."), false);
  assert.equal(blocked(bg, "kfc.com"), true);
  assert.equal(blocked(bg, "www.kfc.com"), true);
});

test("before any pass, the more specific site outranks its parent so the overlap is deterministic", async () => {
  const bg = loadBackground({ customSites: [{ domain: "m.kfc.com", enabled: true }] });
  await bg.context.queueRefreshBlockingState();
  const priorityOf = (key) => bg.rules().find((rule) => rule.action.redirect.url.includes(`site=${key}&`)).priority;

  assert.ok(priorityOf("custom-m-kfc-com") > priorityOf("fast-food-kfc-com"));
});

test("a rule that cannot be listed does not abort the install: ids are cleared by number", async () => {
  const bg = loadBackground({});
  await bg.context.queueRefreshBlockingState();
  const before = bg.rules().length;
  bg.evalIn("chrome.declarativeNetRequest.getDynamicRules=(cb)=>{chrome.runtime.lastError={message:'x'};try{cb();}finally{chrome.runtime.lastError=null}}");
  await bg.changeStorage({ customSites: [{ domain: "extra.example", enabled: true }] });

  const call = bg.updateCalls().at(-1);
  assert.ok(call.removeRuleIds.length >= before, "every previously installed id is removed");
  assert.ok(bg.rules().length >= before);
});

test("a tab-bound pass is a tab-scoped session allow rule; the brand's dynamic rule stays", async () => {
  const bg = loadBackground({ passes: [tabPass("kfc.com", 1)] });
  const session = [];
  bg.evalIn("chrome.declarativeNetRequest.updateSessionRules=(c,cb)=>{globalThis.__s=c;cb()}");
  await bg.context.queueRefreshBlockingState();
  const config = await bg.evalIn("globalThis.__s");
  session.push(...config.addRules);

  assert.equal(blocked(bg, "kfc.com"), true, "other tabs still hit the block page");
  assert.equal(session.length, 1);
  assert.equal(session[0].action.type, "allow");
  assert.equal(JSON.stringify(session[0].condition.tabIds), "[1]");
  assert.ok(session[0].priority > bg.rules()[0].priority);
});

test("without session rules a tab-bound pass falls back to the browser-wide rule removal", async () => {
  const bg = loadBackground({ passes: [tabPass("kfc.com", 1)] });
  await bg.context.queueRefreshBlockingState();

  assert.equal(blocked(bg, "kfc.com"), false);
});

test("a failing tab query ends tab-bound passes instead of widening them", async () => {
  const bg = loadBackground({ passes: [tabPass("kfc.com", 1)] });
  bg.evalIn("chrome.tabs.query=async()=>{throw new Error('no')}");
  await bg.context.queueRefreshBlockingState();

  assert.equal(blocked(bg, "kfc.com"), true);
  assert.deepEqual(bg.store.passes, []);
});

test("a fresh install over the rule cap installs the capped subset and says so", async () => {
  const bg = loadBackground({}, { ruleCap: 100 });
  await bg.context.queueRefreshBlockingState();

  assert.equal(bg.rules().length, 100);
  assert.equal(new Set(bg.rules().map((rule) => rule.id)).size, 100);
  assert.match(bg.diag().lastDecision, /browser limit 100/);
});

test("a quota error is not retried as a trailing-dot problem and is reported as is", async () => {
  let calls = 0;
  const bg = loadBackground({}, { rejectUpdate: () => { calls += 1; return "Rule count exceeded"; } });
  await bg.context.queueRefreshBlockingState().catch(() => {});

  assert.equal(calls, 1);
  assert.match(bg.diag().lastError.detail, /Rule count exceeded/);
  assert.doesNotMatch(bg.diag().lastDecision, /trailing-dot/);
});

test("a rejected dotted requestDomains entry is retried without the dotted copies", async () => {
  const bg = loadBackground({}, {
    rejectUpdate: (config) =>
      config.addRules.some((r) => r.condition.requestDomains.some((d) => d.endsWith(".")))
        ? "Rule with id 1 specifies an invalid requestDomains"
        : undefined
  });
  await bg.context.queueRefreshBlockingState();

  assert.ok(bg.rules().length > 0);
  assert.match(bg.diag().lastDecision, /trailing-dot coverage unavailable/);
});
