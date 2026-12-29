"use strict";

// Under partial site access the rules still act on the granted sites. With a
// pass for one site only, the popup must not say that blocking as a whole is
// paused ("Blocking resumes in ..."), which is the sentence for an "all" pass.

const test = require("node:test");
const assert = require("node:assert/strict");

const { renderPopup, settle, waitFor } = require("./helpers/popup-dom.js");
const en = require("../extension/_locales/en/messages.json");

test("a one-site pass without full access is not reported as all blocking paused", async () => {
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
    passes: [{ scope: "site", target: "doordash.com", expiresAt: Date.now() + 5 * 60 * 1000 }],
    bypassUntil: 0,
    recap: null
  });
  const status = page.byId.get("status");
  assert.ok(await waitFor(() => status.writes > 0), "the popup never rendered a state");
  await settle();

  const allPaused = en.statusBypassActive.message.split("$1")[0];
  assert.ok(status.hidden || !status.textContent.startsWith(allPaused), status.textContent);
});
