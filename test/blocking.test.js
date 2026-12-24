"use strict";
/**
 * Background-worker tests: the real blocking pipeline, driven headlessly.
 *
 * background.js is loaded into a sandbox with a stubbed chrome + fetch, so the
 * whole chain — JSON blocklists -> rule catalog -> declarativeNetRequest rules,
 * plus schedules, scoped passes, and statistics — runs exactly as it does in the
 * browser, against the real engine bundle and the real datasets.
 *
 * NOTE ON SCOPE: this file replaces an earlier version that tested
 * `recordBlockedVisit`, `recordRecipeChoice`, and a single `siteBypasses` map.
 * Those functions no longer exist. They were not deleted to make a build pass —
 * they encoded claims the product should not make (a page view counted as a
 * prevented order; "calories avoided" incremented the moment a recipe card was
 * displayed, before anything was cooked). Their replacements are covered below
 * and in test/stats-semantics.test.js, which asserts the new semantics directly.
 * Everything the old file proved about RULE BUILDING is kept verbatim.
 */

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");

const ROOT = path.join(__dirname, "..");
const core = require("../extension/fitshield-core.js");

// The sandboxed worker requests PACKAGED (zip-root-relative) paths — e.g.
// "blocklist.js", "blocklists/delivery.json" — exactly as the shipped extension
// does. In the repo those sources live in extension/ and data/; build.js
// flattens them back together and BUNDLES "FS Engine/" into blocklist.js, so
// this suite exercises the exact artifact the extension ships.
const { loadBackground } = require("./helpers/background-harness.js");

const plain = (value) => JSON.parse(JSON.stringify(value === undefined ? null : value));

const { blockedInTab, hasDomain, requestDomains, bareDomains, signature } = require("./helpers/dnr.js");

// ---------------------------------------------------------------------------
// Rule building
// ---------------------------------------------------------------------------

test("default settings block delivery + fast food with anchored main_frame rules", async () => {
  const bg = loadBackground();
  await bg.context.queueRefreshBlockingState();
  const rules = bg.rules();

  assert.ok(rules.length > 0);
  assert.ok(hasDomain(rules, "doordash.com"), "delivery domain should block");
  assert.ok(hasDomain(rules, "kfc.com"), "fast-food domain should block");
  assert.ok(rules.every((r) => !("urlFilter" in r.condition) && bareDomains(r).length > 0), "every rule matches by requestDomains (label-boundary host match)");
  assert.ok(rules.every((r) => bareDomains(r).every((d) => requestDomains(r).includes(`${d}.`))), "every domain also lists its trailing-dot twin");
  assert.ok(rules.every((r) => r.condition.resourceTypes.includes("main_frame")));
  assert.ok(rules.every((r) => r.action.redirect.url.includes("warning.html")));

  const ids = rules.map((r) => r.id);
  assert.equal(new Set(ids).size, ids.length, "rule ids are unique");
});

test("every generated rule has only valid ASCII requestDomains (IDN domains are punycoded)", async () => {
  const bg = loadBackground();
  await bg.context.queueRefreshBlockingState();
  const rules = bg.rules();

  // A single non-ASCII urlFilter makes Chrome reject the whole updateDynamicRules
  // batch, silently disabling all blocking. Every filter must be ASCII.
  rules.forEach((r) => {
    requestDomains(r).forEach((d) => assert.match(d, /^[a-z0-9][a-z0-9.-]*$/, `bad requestDomain: ${d}`));
  });

  assert.ok(rules.some((r) => requestDomains(r).some((d) => d.includes("xn--"))), "expected a punycoded IDN rule");
});

test("disabling the delivery bucket drops delivery rules but keeps fast food", async () => {
  const bg = loadBackground({ deliverySitesEnabled: false });
  await bg.context.queueRefreshBlockingState();

  // grubhub is delivery-only; mcdonalds is fast-food-only.
  assert.equal(hasDomain(bg.rules(), "grubhub.com"), false);
  assert.ok(hasDomain(bg.rules(), "mcdonalds.com"));
});

test("a disabled (whitelisted) site is not blocked", async () => {
  const bg = loadBackground({ disabledDeliverySiteKeys: ["delivery-grubhub-com"] });
  await bg.context.queueRefreshBlockingState();

  assert.equal(hasDomain(bg.rules(), "grubhub.com"), false);
  assert.ok(hasDomain(bg.rules(), "doordash.com"), "other brands are unaffected");
});

test("legacy TLD-stripped whitelist keys still apply after the upgrade", async () => {
  const bg = loadBackground({ disabledDeliverySiteKeys: ["grubhub"] });
  await bg.context.queueRefreshBlockingState();

  assert.equal(hasDomain(bg.rules(), "grubhub.com"), false, "a pre-0.55 whitelist entry must keep working");
});

test("country blocking works even with bucket toggles off", async () => {
  const bg = loadBackground({
    deliverySitesEnabled: false,
    fastFoodSitesEnabled: false,
    enabledCountries: ["JP"]
  });
  await bg.context.queueRefreshBlockingState();

  assert.ok(bg.rules().length > 0, "country selection alone must produce rules");
});

test("category blocking works even with bucket toggles off", async () => {
  const bg = loadBackground({
    deliverySitesEnabled: false,
    fastFoodSitesEnabled: false,
    enabledCategories: ["pizza"]
  });
  await bg.context.queueRefreshBlockingState();

  assert.ok(bg.rules().length > 0);
  assert.ok(hasDomain(bg.rules(), "dominos.com"), "a pizza brand should be caught by the category");
});

test("custom sites are blocked", async () => {
  const bg = loadBackground({ customSites: [{ domain: "example-food.test", enabled: true }] });
  await bg.context.queueRefreshBlockingState();

  assert.ok(hasDomain(bg.rules(), "example-food.test"));
});

test("disabling the extension clears all rules", async () => {
  const bg = loadBackground({ enabled: false });
  await bg.context.queueRefreshBlockingState();

  assert.equal(bg.rules().length, 0);
});

test("JSON blocklists are fetched once and cached per worker", async () => {
  const bg = loadBackground();
  await bg.context.queueRefreshBlockingState();
  const first = bg.fetchCount();
  await bg.context.queueRefreshBlockingState();

  assert.equal(bg.fetchCount(), first, "a second refresh must not re-fetch the datasets");
});

// ---------------------------------------------------------------------------
// Schedules
// ---------------------------------------------------------------------------

test("a schedule outside the active window clears rules", async () => {
  // Pick a same-day window that provably cannot contain "now", whatever time the
  // suite runs at: an afternoon window in the morning, or an early-morning
  // window in the afternoon. Both have start < end, so neither wraps midnight.
  const morning = new Date().getHours() < 12;
  const start = morning ? "13:00" : "01:00";
  const end = morning ? "14:00" : "02:00";

  const bg = loadBackground({
    schedule: { mode: "windows", windows: [{ days: core.ALL_DAYS, start, end }], until: null }
  });
  await bg.context.queueRefreshBlockingState();

  assert.equal(bg.rules().length, 0, "outside the window nothing is blocked");
});

test("an always-on schedule blocks and arms no schedule alarm", async () => {
  const bg = loadBackground({ schedule: { mode: "always", windows: [], until: null } });
  await bg.context.queueRefreshBlockingState();

  assert.ok(bg.rules().length > 0);
  assert.equal(bg.alarms().scheduleBoundaryReached, undefined, "always-on has no boundary to wake for");
});

test("a windowed schedule arms exactly one boundary alarm", async () => {
  const bg = loadBackground({
    schedule: { mode: "windows", windows: [{ days: core.ALL_DAYS, start: "00:00", end: "23:59" }], until: null }
  });
  await bg.context.queueRefreshBlockingState();

  const alarm = bg.alarms().scheduleBoundaryReached;
  assert.ok(alarm, "a windowed schedule must arm a boundary alarm");
  assert.ok(alarm.when > Date.now(), "the boundary is in the future");
});

test("a pre-0.55 flat schedule is honoured with no schedule object present", async () => {
  const bg = loadBackground({ scheduleEnabled: true, scheduleStart: "00:00", scheduleEnd: "23:59" });
  await bg.context.queueRefreshBlockingState();

  assert.ok(bg.rules().length > 0, "the legacy window covers now, so blocking is on");
});

// ---------------------------------------------------------------------------
// Scoped temporary passes
// ---------------------------------------------------------------------------

test("a site pass removes that domain from the rules, across both buckets", async () => {
  const bg = loadBackground();
  await bg.context.queueRefreshBlockingState();
  assert.ok(hasDomain(bg.rules(), "doordash.com"));

  const granted = await bg.message({ type: "grantPass", site: "delivery-doordash-com", presetId: "site10" });
  assert.equal(granted.ok, true);
  assert.equal(granted.granted, true);
  assert.match(granted.destination, /doordash\.com/);

  await bg.context.queueRefreshBlockingState();
  assert.ok(!hasDomain(bg.rules(), "doordash.com"), "the passed domain is not re-blocked by the other bucket");
  assert.ok(hasDomain(bg.rules(), "kfc.com"), "everything else stays blocked");
});

test("a pass for an unknown site key is refused rather than applied to some other brand", async () => {
  const bg = loadBackground();
  await bg.context.queueRefreshBlockingState();

  const response = await bg.message({ type: "grantPass", site: "delivery-not-a-real-site", presetId: "site10" });

  assert.equal(response.ok, false, "an unresolved key must not grant a pass");
  await bg.context.queueRefreshBlockingState();
  assert.ok(hasDomain(bg.rules(), "doordash.com"), "no unrelated brand was unblocked");
});

test("an expired pass does not survive the next refresh", async () => {
  const bg = loadBackground({
    passes: [
      {
        id: "old",
        scope: "site",
        target: "doordash.com",
        createdAt: Date.now() - 60 * 60 * 1000,
        expiresAt: Date.now() - 1000,
        maxDurationMs: 10 * 60 * 1000,
        used: false
      }
    ]
  });

  await bg.context.queueRefreshBlockingState();

  assert.ok(hasDomain(bg.rules(), "doordash.com"), "an expired pass must not still be unblocking");
  assert.deepEqual(plain(bg.store.passes), [], "and it is cleaned out of storage");
});

test("a browser restart expires stale passes", async () => {
  const bg = loadBackground({
    passes: [
      {
        id: "stale",
        scope: "all",
        target: "",
        createdAt: Date.now() - 2 * 60 * 60 * 1000,
        expiresAt: Date.now() - 60 * 1000,
        maxDurationMs: 30 * 60 * 1000,
        used: false
      }
    ]
  });

  bg.listeners.startup();
  await bg.context.queueRefreshBlockingState();

  assert.ok(bg.rules().length > 0, "blocking is active again after the restart");
  assert.deepEqual(plain(bg.store.passes), []);
});

test("a pause-everything pass clears all rules while it lasts", async () => {
  const bg = loadBackground();
  await bg.context.queueRefreshBlockingState();

  await bg.message({ type: "grantPass", site: "delivery-doordash-com", presetId: "all30" });
  await bg.context.queueRefreshBlockingState();

  assert.equal(bg.rules().length, 0, "everything is paused");

  await bg.message({ type: "revokeAllPasses" });
  await bg.context.queueRefreshBlockingState();
  assert.ok(bg.rules().length > 0, "revoking restores blocking immediately");
});

test("a tab-scoped pass dies when its tab closes", async () => {
  const bg = loadBackground();
  await bg.context.queueRefreshBlockingState();

  await bg.message({ type: "grantPass", site: "delivery-doordash-com", presetId: "tab", tabId: 1 });
  await bg.context.queueRefreshBlockingState();
  assert.equal(blockedInTab(bg.rules(), bg.sessionRules(), "www.doordash.com", 1), false, "the pass opens its own tab");

  bg.setOpenTabs([{ id: 2 }]);
  await bg.listeners.tabRemoved(1);
  await bg.context.queueRefreshBlockingState();

  assert.ok(hasDomain(bg.rules(), "doordash.com"), "closing the tab ends the pass");
  assert.equal(blockedInTab(bg.rules(), bg.sessionRules(), "www.doordash.com", 1), true);
  assert.equal(bg.sessionRules().length, 0, "and its allow rule is gone");
});

test("an 'Until I close this tab' pass unblocks that tab only, not every tab", async () => {
  // The pass used to drop the site's one global redirect rule, so the site
  // opened without a block in every other tab and window for up to 12 hours.
  const bg = loadBackground();
  bg.setOpenTabs([{ id: 1 }, { id: 2 }]);
  await bg.context.queueRefreshBlockingState();

  const res = await bg.message({ type: "grantPass", site: "delivery-doordash-com", presetId: "tab", tabId: 1 });
  assert.equal(res.granted, true);
  await bg.context.queueRefreshBlockingState();

  assert.equal(blockedInTab(bg.rules(), bg.sessionRules(), "www.doordash.com", 1), false, "the tab the pass was granted in gets through");
  assert.equal(blockedInTab(bg.rules(), bg.sessionRules(), "order.doordash.com", 1), false, "subdomains too, as for any pass");
  assert.equal(blockedInTab(bg.rules(), bg.sessionRules(), "www.doordash.com", 2), true, "every other tab is still blocked");
  assert.equal(blockedInTab(bg.rules(), bg.sessionRules(), "www.ubereats.com", 1), true, "and other sites stay blocked in the pass's tab");
});

test("a timed pass still unblocks the site everywhere", async () => {
  const bg = loadBackground();
  await bg.context.queueRefreshBlockingState();
  await bg.message({ type: "grantPass", site: "delivery-doordash-com", presetId: "site10", tabId: 1 });
  await bg.context.queueRefreshBlockingState();
  assert.ok(!hasDomain(bg.rules(), "doordash.com"), "a timed site pass is not tab-bound");
  assert.equal(bg.sessionRules().length, 0);
});

test("without session rules, a tab pass falls back to unblocking the site rather than not working", async () => {
  for (const opts of [{ noSessionRules: true }, { rejectSessionUpdate: () => "session rules unavailable" }]) {
    const bg = loadBackground({}, opts);
    await bg.context.queueRefreshBlockingState();
    await bg.message({ type: "grantPass", site: "delivery-doordash-com", presetId: "tab", tabId: 1 });
    await bg.context.queueRefreshBlockingState();
    assert.equal(blockedInTab(bg.rules(), bg.sessionRules(), "www.doordash.com", 1), false, JSON.stringify(Object.keys(opts)));
  }
});

// ---------------------------------------------------------------------------
// A pass is a pass. It is not a switch that turns the product back on.
// ---------------------------------------------------------------------------

test("granting a pass does not silently re-arm a FitShield the user turned off", async () => {
  const bg = loadBackground({ enabled: false });
  await bg.context.queueRefreshBlockingState();
  assert.equal(bg.rules().length, 0, "precondition: the master switch is off");

  // A block-page tab left open from before the user switched off is still
  // clickable; grantPass used to write `enabled: true` alongside the pass, so
  // "For 5 minutes" quietly re-armed the whole extension for after it expired.
  const granted = await bg.message({ type: "grantPass", site: "delivery-doordash-com", presetId: "site10" });

  assert.equal(granted.ok, true);
  assert.equal(bg.store.enabled, false, "the button said five minutes, not turn FitShield back on");

  await bg.context.queueRefreshBlockingState();
  assert.equal(bg.rules().length, 0, "and blocking stays off, as the user chose");
});

// ---------------------------------------------------------------------------
// "Block until tomorrow" is the one commitment button in the product
//
// It set a timestamp and nothing enforced it: the very next block page offered
// "Pause everything until tomorrow" as a normal option, one click turned
// blocking completely off, and Settings went on rendering "Blocking everything
// until tomorrow."
// ---------------------------------------------------------------------------

test("a pause-everything pass is refused while block-until-tomorrow is on", async () => {
  const until = Date.now() + 6 * 60 * 60 * 1000;
  const bg = loadBackground({ schedule: { mode: "always", windows: [], until } });
  await bg.context.queueRefreshBlockingState();

  for (const presetId of ["all30", "allTomorrow"]) {
    const response = await bg.message({ type: "grantPass", site: "delivery-doordash-com", presetId });

    assert.equal(response.ok, false, `${presetId} must not be able to cancel the commitment`);
    assert.equal(response.reason, "scheduleOverride", "and the page is told exactly why");
  }

  await bg.context.queueRefreshBlockingState();
  assert.ok(hasDomain(bg.rules(), "doordash.com"), "blocking is untouched");
  assert.ok(hasDomain(bg.rules(), "kfc.com"));
  assert.deepEqual(plain(bg.store.passes || []), [], "no pass was written");
});

test("the override never becomes a trap: site passes and the master switch still work", async () => {
  const until = Date.now() + 6 * 60 * 60 * 1000;
  const bg = loadBackground({ schedule: { mode: "always", windows: [], until } });
  await bg.context.queueRefreshBlockingState();

  const granted = await bg.message({ type: "grantPass", site: "delivery-doordash-com", presetId: "site10" });
  assert.equal(granted.ok, true, "the block page still lets the user through to the site in front of them");

  await bg.context.queueRefreshBlockingState();
  assert.ok(!hasDomain(bg.rules(), "doordash.com"));
  assert.ok(hasDomain(bg.rules(), "kfc.com"), "everything else is still blocked");
});

test("once the override has expired, pausing everything works again", async () => {
  const bg = loadBackground({ schedule: { mode: "always", windows: [], until: Date.now() - 1000 } });
  await bg.context.queueRefreshBlockingState();

  const response = await bg.message({ type: "grantPass", site: "delivery-doordash-com", presetId: "all30" });

  assert.equal(response.ok, true, "an expired commitment is not a permanent one");
});

test("granting a pass arms an expiry alarm", async () => {
  const bg = loadBackground();
  await bg.context.queueRefreshBlockingState();
  await bg.message({ type: "grantPass", site: "delivery-doordash-com", presetId: "site30" });
  await bg.context.queueRefreshBlockingState();

  const alarm = bg.alarms().temporaryPassExpired;
  assert.ok(alarm, "an expiry alarm must be armed");
  assert.ok(alarm.when > Date.now());
});

// ---------------------------------------------------------------------------
// Block-page context
// ---------------------------------------------------------------------------

test("getBlockContext returns everything the block page needs in one call", async () => {
  const bg = loadBackground();
  await bg.context.queueRefreshBlockingState();

  const context = await bg.message({ type: "getBlockContext", site: "delivery-doordash-com" });

  assert.equal(context.ok, true);
  assert.equal(context.found, true);
  assert.equal(context.site.domain, "doordash.com");
  assert.equal(context.site.label, "DoorDash");
  assert.ok(context.timerSeconds >= core.MIN_TIMER_SECONDS);
  assert.ok(context.preferences, "the page needs the user's matching preferences");
  assert.ok(Array.isArray(context.preferences.pantry));
  assert.equal(context.repeat.repeat, false, "a first visit earns no extra friction");
});

test("an unresolved site key degrades gracefully instead of throwing", async () => {
  const bg = loadBackground();
  await bg.context.queueRefreshBlockingState();

  const context = await bg.message({ type: "getBlockContext", site: "nonsense-key" });

  assert.equal(context.ok, true);
  assert.equal(context.found, false);
  assert.equal(context.site, null);
  assert.ok(context.timerSeconds > 0, "the pause still works without a resolved brand");
});

test("the block context still resolves the trigger brand from a site key", async () => {
  const bg = loadBackground();
  await bg.context.queueRefreshBlockingState();

  // Was asserted through `getBlockedSiteInfo`, a second reader of the same brand
  // that nothing shipped ever sent. getBlockContext is the reader the block page
  // uses, and it answers the same question.
  const context = await bg.message({ type: "getBlockContext", site: "fast-food-kfc-com" });

  assert.equal(context.found, true);
  assert.equal(context.site.domain, "kfc.com");
  assert.ok(Array.isArray(context.site.specialties));
});

// ---------------------------------------------------------------------------
// Repeat-access friction
// ---------------------------------------------------------------------------

test("continuing once makes the next interruption slightly longer, and says why", async () => {
  const bg = loadBackground();
  await bg.context.queueRefreshBlockingState();

  const before = await bg.message({ type: "getBlockContext", site: "delivery-doordash-com" });
  await bg.message({ type: "grantPass", site: "delivery-doordash-com", presetId: "siteDefault" });
  const after = await bg.message({ type: "getBlockContext", site: "delivery-doordash-com" });

  assert.ok(after.timerSeconds > before.timerSeconds, "the pause grew");
  assert.equal(after.repeat.repeat, true);
  assert.ok(after.repeat.extraSeconds > 0);
  assert.ok(after.repeat.windowMinutes > 0, "the page can explain when it lapses");
});

test("repeat friction can be switched off", async () => {
  const bg = loadBackground({ repeatFrictionEnabled: false });
  await bg.context.queueRefreshBlockingState();

  const before = await bg.message({ type: "getBlockContext", site: "delivery-doordash-com" });
  await bg.message({ type: "grantPass", site: "delivery-doordash-com", presetId: "siteDefault" });
  const after = await bg.message({ type: "getBlockContext", site: "delivery-doordash-com" });

  assert.equal(after.timerSeconds, before.timerSeconds);
  assert.equal(after.repeat.repeat, false);
});

test("repeat friction is per-domain", async () => {
  const bg = loadBackground();
  await bg.context.queueRefreshBlockingState();

  await bg.message({ type: "grantPass", site: "delivery-doordash-com", presetId: "siteDefault" });
  const other = await bg.message({ type: "getBlockContext", site: "fast-food-kfc-com" });

  assert.equal(other.repeat.repeat, false, "a different brand is unaffected");
});

// ---------------------------------------------------------------------------
// Statistics
// ---------------------------------------------------------------------------

test("an interruption is recorded as an interruption and nothing else", async () => {
  const bg = loadBackground();
  await bg.context.queueRefreshBlockingState();

  await bg.message({ type: "recordInterruption" });

  assert.equal(bg.store.stats.totals.interruptions, 1);
  assert.equal(bg.store.stats.totals.continued, 0);
  assert.equal(bg.store.stats.totals.alternativesSelected, 0);
});

test("leaving and continuing are recorded as separate events", async () => {
  const bg = loadBackground();
  await bg.context.queueRefreshBlockingState();

  await bg.message({ type: "recordLeft" });
  assert.equal(bg.store.stats.totals.left, 1);
  assert.equal(bg.store.stats.totals.continued, 0);

  await bg.message({ type: "grantPass", site: "delivery-doordash-com", presetId: "siteDefault" });
  assert.equal(bg.store.stats.totals.continued, 1, "continuing is its own event");
  assert.equal(bg.store.stats.totals.passesUsed, 1);
});

// ---------------------------------------------------------------------------
// A burst of interruptions must not collapse into one
//
// recordEvent was an unserialized read-modify-write of a single `stats` object,
// and the block page fires its messages without awaiting them — so opening
// several delivery links at once (middle-click, session restore, a link farm)
// ran N overlapping get/set cycles in one worker and stored ONE interruption.
// The counter the whole panel is built on undercounted exactly in the burst a
// user is most likely to notice.
// ---------------------------------------------------------------------------

test("simultaneous interruptions are all counted, not collapsed into one", async () => {
  const bg = loadBackground();
  await bg.context.queueRefreshBlockingState();

  // Fired together, exactly as N freshly-redirected block pages do.
  await Promise.all(Array.from({ length: 8 }, () => bg.message({ type: "recordInterruption" })));

  assert.equal(bg.store.stats.totals.interruptions, 8, "every interruption is its own count");
  assert.equal(bg.store.stats.history[0].interruptions, 8, "and the per-day history agrees");
});

test("interleaved events of different kinds do not overwrite each other", async () => {
  const bg = loadBackground();
  await bg.context.queueRefreshBlockingState();

  await Promise.all([
    bg.message({ type: "recordInterruption" }),
    bg.message({ type: "recordLeft" }),
    bg.message({ type: "recordInterruption" }),
    bg.message({ type: "recordAlternativeShown", id: "naan-pizza" }),
    bg.message({ type: "recordLeft" }),
    bg.message({ type: "recordInterruption" })
  ]);

  assert.equal(bg.store.stats.totals.interruptions, 3);
  assert.equal(bg.store.stats.totals.left, 2);
  assert.equal(bg.store.stats.totals.alternativesViewed, 1);
});

test("a burst of blocks records every brand, not just the last one", async () => {
  const bg = loadBackground();
  await bg.context.queueRefreshBlockingState();

  await Promise.all([
    bg.message({ type: "recordBlockedBrand", meta: { domain: "doordash.com", category: "pizza", countries: ["US"] } }),
    bg.message({ type: "recordBlockedBrand", meta: { domain: "kfc.com", category: "chicken", countries: ["US"] } }),
    bg.message({ type: "recordBlockedBrand", meta: { domain: "doordash.com", category: "pizza", countries: ["US"] } })
  ]);

  assert.deepEqual(plain(bg.store.blockedByDomain), { "doordash.com": 2, "kfc.com": 1 });
  assert.deepEqual(plain(bg.store.blockedByCountry), { US: 3 });
});

test("choosing an alternative records intent, never a completed meal", async () => {
  const bg = loadBackground();
  await bg.context.queueRefreshBlockingState();

  await bg.message({ type: "recordAlternativeSelected", id: "naan-pizza" });

  assert.equal(bg.store.stats.totals.alternativesSelected, 1);
  assert.equal(bg.store.stats.totals.alternativesMade, 0, "nothing claims a meal happened");
  assert.equal(bg.store.pendingAlternatives.length, 1, "it is remembered so it can be confirmed later");

  await bg.message({ type: "markAlternativeMade", id: "naan-pizza" });
  assert.equal(bg.store.stats.totals.alternativesMade, 1);
  assert.equal(bg.store.pendingAlternatives.length, 0);
});

test("no statistic stores a URL, a path, or any browsing detail", async () => {
  const bg = loadBackground();
  await bg.context.queueRefreshBlockingState();

  await bg.message({ type: "recordInterruption" });
  await bg.message({
    type: "recordBlockedBrand",
    meta: { domain: "doordash.com", category: "pizza", countries: ["US", "CA"] }
  });

  const serialized = JSON.stringify({
    stats: bg.store.stats,
    blockedByDomain: bg.store.blockedByDomain,
    blockedByCategory: bg.store.blockedByCategory,
    blockedByCountry: bg.store.blockedByCountry,
    recentAlternatives: bg.store.recentAlternatives
  });

  assert.ok(!/https?:\/\//.test(serialized), "no URL is ever stored");
  assert.ok(!serialized.includes("/menu"), "no page path is stored");

  assert.deepEqual(plain(bg.store.blockedByDomain), { "doordash.com": 1 });
  assert.deepEqual(plain(bg.store.blockedByCategory), { pizza: 1 });
  assert.deepEqual(plain(bg.store.blockedByCountry), { US: 1 }, "only the primary market is counted");
});

// This test used to assert that the category "delivery" was NOT counted, which
// was right for as long as the worker handed the block page a rule bucket where
// the brand's curated category belonged: everything arriving here was a bucket,
// so the bucket names had to be refused.
//
// The worker now reports the curated category (see findSite), and the guard the
// old assertion pinned was wrong in both directions once you look at the
// datasets it was guarding: "delivery" (328 shipped entries) and "fast_food"
// (16) are real curated categories, offered by Settings' category picker and
// shipped with display names — while "fastfood", the one spelling the rule
// catalog actually produces, was not in the list at all. So it refused the
// biggest curated delivery category and admitted the bucket: the exact
// inversion of its purpose.
//
// The contract asserted here is the corrected one, and it is no weaker: a rule
// bucket may never be counted as a category, and a curated category always is.
test("a rule bucket is never counted as a category, and a curated one always is", async () => {
  const bg = loadBackground();
  await bg.context.queueRefreshBlockingState();

  // "fastfood" is what getRuleCatalog labels a fast-food brand with; no dataset
  // spells it that way. "custom" is the user's own list, not a cuisine.
  await bg.message({ type: "recordBlockedBrand", meta: { domain: "a.com", category: "fastfood", countries: [] } });
  await bg.message({ type: "recordBlockedBrand", meta: { domain: "b.com", category: "custom", countries: [] } });

  assert.deepEqual(plain(bg.store.blockedByCategory || {}), {}, "a rule bucket reached the category breakdown");
  assert.deepEqual(
    plain(bg.store.blockedByDomain),
    { "a.com": 1, "b.com": 1 },
    "refusing the label must not lose the interruption — the brand is still counted"
  );

  // Uber Eats' curated category IS "delivery"; Settings' picker offers it and
  // the shipped locale names it "Delivery".
  await bg.message({ type: "recordBlockedBrand", meta: { domain: "ubereats.com", category: "delivery", countries: [] } });
  await bg.message({ type: "recordBlockedBrand", meta: { domain: "seamless.com", category: "fast_food", countries: [] } });

  assert.deepEqual(
    plain(bg.store.blockedByCategory),
    { delivery: 1, fast_food: 1 },
    "a curated category must be counted even when a rule bucket is spelled like it"
  );
});

test("recordBlockedBrand records nothing when the brand could not be resolved", async () => {
  const bg = loadBackground();
  await bg.context.queueRefreshBlockingState();

  const result = await bg.message({ type: "recordBlockedBrand", meta: { domain: "", category: "", countries: [] } });

  assert.equal(result.recorded, false);
});

test("showing an alternative records it for rotation, dismissing it for deprioritisation", async () => {
  const bg = loadBackground();
  await bg.context.queueRefreshBlockingState();

  await bg.message({ type: "recordAlternativeShown", id: "naan-pizza" });
  assert.deepEqual(plain(bg.store.recentAlternatives), ["naan-pizza"]);
  assert.equal(bg.store.stats.totals.alternativesViewed, 1);

  await bg.message({ type: "recordAlternativeDismissed", id: "naan-pizza" });
  assert.deepEqual(plain(bg.store.dismissedAlternatives), ["naan-pizza"]);
});

// ---------------------------------------------------------------------------
// Preview mode
// ---------------------------------------------------------------------------

// Preview is a property of the ADDRESS the block page is running at — Settings
// and the welcome tour open `warning.html?...&preview=1` — not a flag the page
// asserts about itself in each message. The worker reads it from sender.url, so
// these drive it the way the browser would.
const PREVIEW_SENDER = {
  id: "test",
  url: "chrome-extension://test/warning.html?site=delivery-doordash-com&preview=1"
};

test("preview mode records nothing at all", async () => {
  const bg = loadBackground();
  await bg.context.queueRefreshBlockingState();
  const before = JSON.stringify(bg.store.stats || null);

  await bg.message({ type: "recordInterruption" }, PREVIEW_SENDER);
  await bg.message({ type: "recordAlternativeShown", id: "naan-pizza" }, PREVIEW_SENDER);
  await bg.message({ type: "recordAlternativeSelected", id: "naan-pizza" }, PREVIEW_SENDER);
  await bg.message({ type: "recordLeft" }, PREVIEW_SENDER);
  await bg.message({ type: "recordBlockedBrand", meta: { domain: "doordash.com" } }, PREVIEW_SENDER);

  assert.equal(JSON.stringify(bg.store.stats || null), before, "no statistics were written");
  assert.equal(bg.store.recentAlternatives, undefined);
  assert.equal(bg.store.blockedByDomain, undefined);
});

test("preview mode never grants a real pass", async () => {
  const bg = loadBackground();
  await bg.context.queueRefreshBlockingState();

  const response = await bg.message(
    { type: "grantPass", site: "delivery-doordash-com", presetId: "site30" },
    PREVIEW_SENDER
  );

  assert.equal(response.granted, false);
  await bg.context.queueRefreshBlockingState();
  assert.ok(hasDomain(bg.rules(), "doordash.com"), "the site is still blocked");
});

// ---------------------------------------------------------------------------
// Migration through the real worker
// ---------------------------------------------------------------------------

test("a pre-0.55 profile is migrated on first use and keeps working", async () => {
  const bg = loadBackground({
    timerSeconds: 45,
    blockedVisits: 12,
    recipesChosen: 3,
    caloriesAvoided: 4000,
    customSites: ["legacy.example"],
    scheduleEnabled: true,
    scheduleStart: "00:00",
    scheduleEnd: "23:59",
    siteBypasses: {}
  });

  await bg.context.queueRefreshBlockingState();

  assert.equal(bg.store.schemaVersion, core.SCHEMA_VERSION);
  assert.equal(bg.store.stats.totals.interruptions, 12, "history is carried over, not reset");
  assert.equal(bg.store.stats.totals.alternativesSelected, 3);
  assert.equal(bg.store.caloriesAvoided, 4000, "the old value is still there");
  assert.equal(bg.store.timerSeconds, 45, "the user's timer is untouched");
  assert.ok(hasDomain(bg.rules(), "legacy.example"), "a legacy string custom site still blocks");
});

test("a migrated pass for a hyphenated brand points at the brand that exists", async () => {
  // Through the REAL worker and the REAL catalog: "delivery-just-eat-com" is
  // just-eat.com, not the "just.eat.com" the key's hyphens naively suggest.
  const expiresAt = Date.now() + 10 * 60 * 1000;
  const bg = loadBackground({ siteBypasses: { "delivery-just-eat-com": expiresAt } });

  await bg.context.queueRefreshBlockingState();

  const [pass] = bg.store.passes;
  assert.ok(pass, "the pass survived the update");
  assert.equal(pass.target, "just-eat.com");
  assert.ok(!hasDomain(bg.rules(), "just-eat.com"), "and it actually unblocks the brand it names");
  assert.ok(hasDomain(bg.rules(), "doordash.com"), "while nothing else is opened");
});

// ---------------------------------------------------------------------------
// repeatHistory must age out ON DISK, not only on read
// ---------------------------------------------------------------------------

test("expired repeat history is cleared from storage by an ordinary refresh", async () => {
  const now = Date.now();
  const stale = now - core.repeatHistoryRetentionMs(60) - 60 * 1000;

  const bg = loadBackground({
    repeatWindowMinutes: 60,
    repeatHistory: { "ubereats.com": [stale], "dominos.com": [stale, now - 60 * 1000] }
  });

  await bg.context.queueRefreshBlockingState();

  assert.deepEqual(
    plain(bg.store.repeatHistory),
    { "dominos.com": [now - 60 * 1000] },
    "a profile left alone cannot keep a per-brand timestamp log forever"
  );
});

test("continuing writes a repeat history that carries nothing expired", async () => {
  const stale = Date.now() - core.repeatHistoryRetentionMs(60) - 60 * 1000;
  const bg = loadBackground({ repeatHistory: { "ubereats.com": [stale] } });
  await bg.context.queueRefreshBlockingState();

  await bg.message({ type: "grantPass", site: "delivery-doordash-com", presetId: "site10" });

  assert.deepEqual(Object.keys(plain(bg.store.repeatHistory)), ["doordash.com"]);
});

// ---------------------------------------------------------------------------
// The "did you make it?" question has to be about a meal the user remembers
//
// A pending entry carried a timestamp nothing ever read, so nothing expired one:
// older entries resurfaced one popup-open at a time, indefinitely, and that
// answer is the sole input to `alternativesMade` — which the estimate panel
// multiplies by a meal price.
// ---------------------------------------------------------------------------

test("a choice nobody answered for two days stops being asked about", async () => {
  const now = Date.now();
  const bg = loadBackground({
    pendingAlternatives: [
      { id: "ancient", at: now - 30 * 24 * 60 * 60 * 1000 },
      { id: "stale", at: now - 49 * 60 * 60 * 1000 },
      { id: "recent", at: now - 60 * 60 * 1000 },
      { id: "undated" }
    ]
  });
  await bg.context.queueRefreshBlockingState();

  await bg.message({ type: "getBlockState" });

  assert.deepEqual(
    plain(bg.store.pendingAlternatives).map((item) => item.id),
    ["recent"],
    "only a choice recent enough to remember is still askable"
  );
});

test("selecting a new alternative does not carry forgotten ones forward", async () => {
  const bg = loadBackground({
    pendingAlternatives: [{ id: "stale", at: Date.now() - 72 * 60 * 60 * 1000 }]
  });
  await bg.context.queueRefreshBlockingState();

  await bg.message({ type: "recordAlternativeSelected", id: "naan-pizza" });

  assert.deepEqual(plain(bg.store.pendingAlternatives).map((item) => item.id), ["naan-pizza"]);
});

test("getBlockState exposes the state the popup renders", async () => {
  const bg = loadBackground();
  await bg.context.queueRefreshBlockingState();

  const state = await bg.message({ type: "getBlockState" });

  assert.equal(state.ok, true);
  assert.equal(state.enabled, true);
  assert.equal(state.scheduleActive, true);
  assert.ok(Array.isArray(state.deliverySites) && state.deliverySites.length > 0);
  assert.ok(state.recap, "the popup can show a weekly recap");
  assert.ok(Array.isArray(state.passes));
});

test("diagnostics report both runtime globals and the schema version", async () => {
  const bg = loadBackground();
  await bg.context.queueRefreshBlockingState();

  const diagnostics = await bg.message({ type: "getDiagnostics", domain: "kfc.com" });

  assert.equal(diagnostics.engineLoaded, true);
  assert.equal(diagnostics.coreLoaded, true);
  assert.equal(diagnostics.schemaVersion, core.SCHEMA_VERSION);
  assert.equal(diagnostics.test.blocked, true);
  assert.ok(diagnostics.blocklistCount > 1000);
});

test("an unknown message type is ignored rather than answered", async () => {
  const bg = loadBackground();
  await bg.context.queueRefreshBlockingState();

  assert.equal(await bg.message({ type: "notARealMessage" }), null);
});

// ---------------------------------------------------------------------------
// Cost of a refresh
//
// These pin behaviour that 0.57 relies on: the worker must not rebuild the
// ~2,500-rule declarativeNetRequest set for a setting that cannot change it, and
// must not rewrite a rule set that is already installed. Both were real: dragging
// the pause-length slider queued a full teardown-and-rewrite per input event.
// ---------------------------------------------------------------------------

test("changing the pause length does not touch the rule set", async () => {
  const bg = loadBackground();
  await bg.context.queueRefreshBlockingState();

  const before = signature(bg.rules());
  const writes = bg.ruleWrites();

  await bg.changeStorage({ timerSeconds: 300 });
  await bg.changeStorage({ passDurationMinutes: 45 });

  assert.equal(bg.ruleWrites(), writes, "a pause-length change wrote rules");
  assert.deepEqual(signature(bg.rules()), before);

  // …and the new value is still what the block page is told.
  const context = await bg.message({ type: "getBlockContext", siteKey: "delivery-doordash-com" });
  assert.equal(context.timerSeconds, 300);
});

test("a setting that DOES change the rules still rebuilds them", async () => {
  const bg = loadBackground();
  await bg.context.queueRefreshBlockingState();

  const before = bg.rules().length;
  await bg.changeStorage({ deliverySitesEnabled: false });

  assert.ok(bg.rules().length < before, "turning delivery off left the rule count unchanged");
});

test("an unchanged rule set is not rewritten", async () => {
  const bg = loadBackground();

  await bg.context.queueRefreshBlockingState();
  const first = bg.ruleWrites();
  const installed = bg.rules().length;
  assert.ok(first >= 1, "the first refresh must install rules");

  // Nothing about the catalog changed, so there is nothing to install.
  await bg.context.queueRefreshBlockingState();
  await bg.context.queueRefreshBlockingState();

  assert.equal(bg.ruleWrites(), first, "an identical refresh rewrote the whole rule set");
  assert.equal(bg.rules().length, installed, "the installed rules changed");

  // A real catalog change must still get through.
  await bg.changeStorage({ fastFoodSitesEnabled: false });
  assert.ok(bg.ruleWrites() > first, "a catalog change did not write rules");
});

test("the block-page redirect URL is exactly the site key and the token", async () => {
  const bg = loadBackground();
  await bg.context.queueRefreshBlockingState();

  const token = await bg.evalIn("ensureBlockPageToken()");
  const rule = bg.rules().find((r) => bareDomains(r).includes("doordash.com"));

  assert.ok(rule, "doordash.com is not blocked by default");

  // Byte-for-byte what URL + searchParams produced before the loop was hoisted.
  const expected = new URL("chrome-extension://test/warning.html");
  expected.searchParams.set("site", "delivery-doordash-com");
  expected.searchParams.set("k", token);

  assert.equal(rule.action.redirect.url, expected.toString());
});

test("a site record handed out is not shared mutable state", async () => {
  const bg = loadBackground();
  await bg.context.queueRefreshBlockingState();

  // getSettings hands out freshly built records. This is what stops one reader's
  // stray write reaching the rule builder, and it is why the enabled-stamped
  // catalogs are NOT memoized — see mergeSitesWithEnabledState. Caching them
  // saves 0.12 ms and costs this guarantee.
  await bg.evalIn("(async () => { const s = await getSettings(); s.deliverySites[0].enabled = 'poisoned'; })()");

  const after = await bg.evalIn("getSettings()");
  assert.equal(after.deliverySites[0].enabled, true, "a mutated record leaked into the next read");
});

// ---------------------------------------------------------------------------
// Cost of a worker wake-up
//
// An MV3 worker is torn down after about 30 seconds idle, so everything on the
// entry path of a cheap handler is paid over and over. ensureMigrated sat there
// and unconditionally loaded both blocklists (814 KB of JSON) and read the whole
// profile, in order to discover that an up-to-date profile needs no migration.
// The block page hits that path three times while a countdown is already running.
// ---------------------------------------------------------------------------

test("an up-to-date profile records an interruption without loading the catalog", async () => {
  const bg = loadBackground({ [core.SCHEMA_KEY]: core.SCHEMA_VERSION });

  const result = await bg.message({ type: "recordInterruption" });

  assert.equal(result.ok, true);
  assert.equal(result.recorded, true);
  assert.equal(result.totals.interruptions, 1);
  assert.equal(bg.fetchCount(), 0, "recording one interruption fetched the blocklists");
  assert.equal(bg.store.stats.totals.interruptions, 1);

  const diagnostics = await bg.message({ type: "getDiagnostics", domain: "kfc.com" });
  assert.equal(diagnostics.schemaVersion, core.SCHEMA_VERSION);
});

test("a legacy profile still migrates on that same path, catalog and all", async () => {
  // No schema marker: this is what every pre-0.55 profile looks like. The catalog
  // IS needed here, to recover the domain behind a 0.54 flattened pass key.
  const bg = loadBackground({
    blockedVisits: 7,
    recipesChosen: 2,
    siteBypasses: { "delivery-doordash-com": Date.now() + 60_000 }
  });

  await bg.message({ type: "recordInterruption" });

  assert.ok(bg.fetchCount() > 0, "a legacy profile migrated without reading the catalog");
  assert.equal(bg.store[core.SCHEMA_KEY], core.SCHEMA_VERSION);
  // The migration carried the old counters forward rather than resetting them,
  // and then counted the new interruption on top.
  assert.equal(bg.store.stats.totals.interruptions, 8);
  assert.equal(bg.store.stats.totals.alternativesSelected, 2);
});

// ---------------------------------------------------------------------------
// Custom sites: one normalizer, everywhere
//
// background.js and settings.js each used to carry their own `new URL()`-based
// normalizer, so what the worker blocked and what the UI confirmed could differ.
// The permissive version accepted anything the URL parser could parse, which made
// the product claim blocks it was not performing.
// ---------------------------------------------------------------------------

test("a pasted URL, a www. prefix and a trailing dot all block the same host", async () => {
  const bg = loadBackground({
    customSites: [
      { domain: "https://www.example-food.test/menu?x=1", enabled: true },
      { domain: "other-food.test.", enabled: true }
    ]
  });
  await bg.context.queueRefreshBlockingState();

  assert.ok(hasDomain(bg.rules(), "example-food.test"), "a pasted URL must block its host");

  // The trailing dot used to survive into the urlFilter, producing ||other-food.test.
  // — a rule that can never match, for a block page that could not resolve it either.
  assert.ok(hasDomain(bg.rules(), "other-food.test"), "a trailing dot must normalize away");
  assert.equal(hasDomain(bg.rules(), "other-food.test."), false, "no rule may carry a trailing dot");
});

test("a custom entry that is not a domain produces no rule at all", async () => {
  // "doordash" (a typo for doordash.com) and ".com" both parsed as hostnames, so
  // the old code created ||doordash and ||.com and Settings said "Added to
  // blocklist" — a block the product was not performing.
  const bg = loadBackground({
    customSites: [
      { domain: "doordash", enabled: true },
      { domain: ".com", enabled: true }
    ]
  });
  await bg.context.queueRefreshBlockingState();

  assert.equal(hasDomain(bg.rules(), "doordash"), false);
  assert.equal(hasDomain(bg.rules(), ".com"), false);

  // …and the worker does not report them as custom sites either, so the Settings
  // list and the rules agree.
  const state = await bg.message({ type: "getBlockState" });
  assert.deepEqual(plain(state.customSites), []);
});

test("the historical string[] form of customSites still blocks", async () => {
  const bg = loadBackground({ customSites: ["legacy-food.test", "https://www.second.test/"] });
  await bg.context.queueRefreshBlockingState();

  assert.ok(hasDomain(bg.rules(), "legacy-food.test"));
  assert.ok(hasDomain(bg.rules(), "second.test"));
});
