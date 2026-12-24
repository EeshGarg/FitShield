"use strict";
/**
 * Diagnostics' "Test a domain" must answer from the user's real settings.
 *
 * It used to ask FitShieldBlocklist.isBlockedHost, which knows only the curated
 * lists. So a custom site the user added was reported as "would open
 * normally" while a redirect rule for it was installed, and with a bucket
 * switched off, or FitShield itself off, the page still promised the site
 * "would be interrupted". The answer now comes from the same inputs
 * refreshBlockingState turns into rules, and each "would open" says why.
 *
 * Every case is cross-checked against the rules the worker actually installed.
 */

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");

const { loadBackground } = require("./helpers/background-harness.js");
const { hasDomain } = require("./helpers/dnr.js");

const DIAGNOSTICS_JS = fs.readFileSync(path.join(__dirname, "..", "extension", "diagnostics.js"), "utf8");
const EN = JSON.parse(fs.readFileSync(path.join(__dirname, "..", "extension", "_locales", "en", "messages.json"), "utf8"));

async function diagnose(store, domain) {
  const bg = loadBackground(store);
  await bg.context.queueRefreshBlockingState();
  const result = await bg.evalIn(`getDiagnostics(${JSON.stringify(domain)})`);
  return { test: JSON.parse(JSON.stringify(result.test)), installed: hasDomain(bg.rules(), domain), bg };
}

test("a curated brand with default settings is interrupted, and a rule for it is installed", async () => {
  const { test: result, installed } = await diagnose({}, "doordash.com");
  assert.equal(result.blocked, true);
  assert.equal(result.reason, "interrupted");
  assert.equal(installed, true);
});

test("a custom site the user added is reported as interrupted", async () => {
  const { test: result, installed } = await diagnose(
    { customSites: [{ domain: "pizza-place.example", enabled: true }] },
    "pizza-place.example"
  );
  assert.equal(installed, true, "precondition: the worker installed a rule for it");
  assert.equal(result.blocked, true, "the old answer here was 'would open normally'");
  assert.equal(result.reason, "interrupted");
});

test("a site whose blocklist is switched off is reported as switched off, not interrupted", async () => {
  const { test: result, installed } = await diagnose({ deliverySitesEnabled: false }, "grubhub.com");
  assert.equal(installed, false, "precondition: no rule for it");
  assert.equal(result.blocked, false);
  assert.equal(result.reason, "switchedOff");
});

test("with FitShield off, nothing is reported as interrupted", async () => {
  const { test: result, installed } = await diagnose({ enabled: false }, "doordash.com");
  assert.equal(installed, false);
  assert.equal(result.blocked, false);
  assert.equal(result.reason, "off");
});

test("outside the schedule, a listed site is reported as opening for now", async () => {
  const now = new Date();
  const pad = (n) => String(n).padStart(2, "0");
  const later = (hours) => {
    const d = new Date(now.getTime() + hours * 3600 * 1000);
    return `${pad(d.getHours())}:${pad(d.getMinutes())}`;
  };
  const schedule = { mode: "windows", windows: [{ days: [0, 1, 2, 3, 4, 5, 6], start: later(2), end: later(3) }], until: null };

  const { test: result, installed } = await diagnose({ schedule }, "doordash.com");
  assert.equal(installed, false);
  assert.equal(result.reason, "outsideSchedule");
  assert.equal(result.listed, true);
});

test("a site with a running temporary pass is reported as covered by the pass", async () => {
  const bg = loadBackground({});
  await bg.context.queueRefreshBlockingState();
  await bg.message({ type: "grantPass", site: "delivery-doordash-com", presetId: "site10" });
  await bg.context.queueRefreshBlockingState();

  const result = JSON.parse(JSON.stringify((await bg.evalIn('getDiagnostics("doordash.com")')).test));
  assert.equal(hasDomain(bg.rules(), "doordash.com"), false, "precondition: the pass lifted its rule");
  assert.equal(result.reason, "pass");
  assert.equal(result.blocked, false);
});

test("a host on no list is not listed", async () => {
  const { test: result } = await diagnose({}, "example.org");
  assert.equal(result.blocked, false);
  assert.equal(result.listed, false);
  assert.equal(result.reason, "notListed");
});

test("the diagnostics page has an English sentence for every reason the worker sends", () => {
  const keys = {
    switchedOff: "diagTestSwitchedOff",
    off: "diagTestFitShieldOff",
    pass: "diagTestPass",
    outsideSchedule: "diagTestOutsideSchedule",
    notListed: "diagTestOpen",
    interrupted: "diagTestBlocked"
  };

  Object.entries(keys).forEach(([reason, key]) => {
    assert.ok(EN[key], `${reason}: ${key} is missing from English`);
    assert.ok(DIAGNOSTICS_JS.includes(`"${key}"`), `${reason}: diagnostics.js never shows ${key}`);
  });
});
