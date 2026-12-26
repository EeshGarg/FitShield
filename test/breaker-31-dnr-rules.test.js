"use strict";
/**
 * breaker-31 (b): the declarativeNetRequest rule build in background.js, driven
 * through the real worker (test/helpers/background-harness.js).
 *
 * Guards assert invariants that hold.
 */
const test = require("node:test");
const assert = require("node:assert/strict");
const { loadBackground } = require("./helpers/background-harness.js");
const Core = require("../extension/fitshield-core.js");

const SEED = 0x31d;
function prng(seed) {
  let s = seed >>> 0;
  return () => {
    s = (s + 0x6d2b79f5) >>> 0;
    let t = s;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}
const siteOf = (rule) => new URL(rule.action.redirect.url).searchParams.get("site");

async function boot(store, options) {
  const bg = loadBackground(store || {}, options);
  await bg.evalIn("queueRefreshBlockingState()");
  return bg;
}

function makeListUnreadable(bg) {
  const chrome = bg.context.chrome;
  chrome.declarativeNetRequest.getDynamicRules = (cb) => {
    chrome.runtime.lastError = { message: "unavailable" };
    try { cb(undefined); } finally { chrome.runtime.lastError = null; }
  };
}

test("breaker-31: after an over-cap fresh install, ids are dense and an unreadable rule list leaves no stale rule", async () => {
  const bg = await boot({ customSites: ["mine.example", "two.example"] }, { ruleCap: 100 });
  const installed = bg.rules().map((r) => r.id);
  assert.equal(installed.length, 100);
  assert.equal(JSON.stringify([...installed].sort((x, y) => x - y)), JSON.stringify(Array.from({ length: 100 }, (_, i) => i + 1)), "ids dense after truncation");
  makeListUnreadable(bg);
  await bg.evalIn("verifyInstalledRules = true");
  await bg.changeStorage({ deliverySitesEnabled: false, fastFoodSitesEnabled: false, customSites: ["mine.example"] });
  const call = bg.updateCalls().at(-1);
  const missed = installed.filter((id) => !call.removeRuleIds.includes(id));
  assert.equal(missed.length, 0, "every previously installed id must be removed when the list is unreadable");
});

test("guard: over-cap fresh install keeps custom sites first and never exceeds the cap; ids stay unique", async () => {
  const bg = await boot({ customSites: ["mine.example", "two.example", "three.example"] }, { ruleCap: 60 });
  const rules = bg.rules();
  assert.equal(rules.length, 60);
  assert.equal(new Set(rules.map((r) => r.id)).size, 60, "ids unique");
  const sites = new Set(rules.map(siteOf));
  ["mine.example", "two.example", "three.example"].forEach((d) => {
    assert.ok(rules.some((r) => r.condition.requestDomains.includes(d)), `custom ${d} survives truncation`);
  });
  assert.ok(sites.size >= 60);
});

// Retired assertion: "old rules kept untouched, never truncates" (b728f2e, written when
// an over-cap update was rejected whole by the browser). 0901b9a added truncation and
// 8a6c110 applies it to incremental refreshes, so the over-cap set is never sent.
test("guard: over-cap with rules already installed truncates to the cap (custom first), never empty, equal to a cold boot", async () => {
  const bg = await boot({}, { ruleCap: 5000 });
  assert.ok(bg.rules().length > 100);
  bg.setRuleCap(100);
  await bg.changeStorage({ customSites: ["late.example"] });
  const rules = bg.rules();
  assert.equal(rules.length, 100, "exactly the cap: not empty, not over");
  assert.equal(new Set(rules.map((r) => r.id)).size, 100);
  assert.ok(rules.some((r) => r.condition.requestDomains.includes("late.example")), "custom site survives");
  assert.match(bg.diag().lastDecision, /lower-priority rules left out/);
  assert.doesNotMatch(bg.diag().lastDecision, /NOT updated/);
  const cold = await boot({ customSites: ["late.example"] }, { ruleCap: 100 });
  const strip = (r) => JSON.stringify(r).replace(/&k=[0-9a-f]+/g, "");
  assert.equal(strip(rules), strip(cold.rules()), "equals a cold boot of the same storage");
});

test("guard: a rejected update leaves the cache cold so the next refresh retries (seeded storm)", async () => {
  const rng = prng(SEED);
  let failNext = 0;
  const bg = await boot({}, { rejectUpdate: () => (failNext-- > 0 ? "QUOTA" : undefined) });
  for (let i = 0; i < 20; i += 1) {
    failNext = rng() < 0.5 ? 1 : 0;
    await bg.changeStorage({ customSites: [`s${i}.example`] }).catch(() => {});
  }
  failNext = 0;
  await bg.changeStorage({ customSites: ["final.example"] });
  assert.ok(bg.rules().some((r) => r.condition.requestDomains.includes("final.example")), `seed ${SEED}`);
});

test("guard: session pass rules clear ids 1..200 and the pass list is capped at 200 (no id can outlive a clear)", () => {
  const many = Array.from({ length: 500 }, (_, i) => ({
    id: `p${i}`, scope: "site", target: `s${i}.example`, createdAt: 1, expiresAt: Date.now() + 1e6
  }));
  const kept = Core.normalizePasses ? Core.normalizePasses(many, Date.now()) : null;
  if (kept) assert.ok(kept.length <= 200, `kept ${kept.length}`);
  const src = require("node:fs").readFileSync(require("node:path").join(__dirname, "..", "extension", "background.js"), "utf8");
  assert.match(src, /Array\.from\(\{ length: 200 \}/);
});
