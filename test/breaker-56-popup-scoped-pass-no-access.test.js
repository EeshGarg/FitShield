"use strict";

// Under partial site access the rules still act on the granted sites. With a
// pass for one site only, the popup must not say that blocking as a whole is
// paused ("Blocking resumes in ..."), which is the sentence for an "all" pass.

const test = require("node:test");
const assert = require("node:assert/strict");

const { renderPopup, settle, waitFor } = require("./helpers/popup-dom.js");
const en = require("../extension/_locales/en/messages.json");

// Renders the popup over a worker state with no full site access and waits for
// the first status render.
async function open(extra) {
  const page = renderPopup({ uiLanguage: "en" }, {
    hostAccess: false,
    enabled: true,
    timerSeconds: 60,
    passDurationMinutes: 5,
    scheduleEnabled: false,
    scheduleActive: true,
    scheduleSimple: true,
    deliverySitesEnabled: true,
    fastFoodSitesEnabled: true,
    customSitesEnabled: true,
    deliverySites: [{ key: "delivery-doordash-com", label: "DoorDash", domain: "doordash.com", enabled: true }],
    fastFoodSites: [],
    customSites: [],
    passes: [],
    bypassUntil: 0,
    recap: null,
    ...extra
  });
  const status = page.byId.get("status");
  assert.ok(await waitFor(() => status.writes > 0), "the popup never rendered a state");
  await settle();
  return { status, endPass: page.find("endPass") };
}

const later = () => Date.now() + 5 * 60 * 1000;
const sitePass = () => ({ scope: "site", target: "doordash.com", expiresAt: later() });

test("a one-site pass without full access is not reported as all blocking paused", async () => {
  const { status, endPass } = await open({ hostAccessNone: false, passes: [sitePass()] });

  assert.equal(status.textContent, en.diagReasonPassNoTime.message.replace("$1", "doordash.com"));
  assert.equal(status.hidden, false);
  assert.ok(endPass && !endPass.hidden, "the pass can still be cancelled");
});

test("with no web page granted the popup promises no resumption and offers no unexplained cancel", async () => {
  const cases = {
    "all-sites pass": { passes: [{ scope: "all", expiresAt: later() }], bypassUntil: later() },
    "legacy bypassUntil": { passes: [], bypassUntil: later() },
    "one-site pass": { passes: [sitePass()] }
  };
  for (const [name, extra] of Object.entries(cases)) {
    const { status, endPass } = await open({ hostAccessNone: true, ...extra });

    assert.equal(status.textContent, "", name);
    assert.equal(status.hidden, true, name);
    assert.ok(!endPass || endPass.hidden, name);
  }
});
