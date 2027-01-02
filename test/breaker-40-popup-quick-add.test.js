"use strict";
/**
 * Breaker round 40: popup quick add is two writes (the worker stores the site,
 * then the popup turns customSitesEnabled on). When the second is rejected the
 * popup says "Your blocklist was not changed" although the site was stored.
 */
const test = require("node:test");
const assert = require("node:assert/strict");
const { renderPopup, settle } = require("./helpers/popup-dom.js");

test("breaker-40: quick add does not claim the blocklist is unchanged after the site was stored", async () => {
  const store = { customSitesEnabled: false, customSites: [] };
  const page = renderPopup(store, {});
  await settle(200);

  const local = page.sandbox.chrome.storage.local;
  const set = local.set;
  local.set = async (obj) => {
    if ("customSitesEnabled" in obj) throw new Error("write rejected");
    return set(obj);
  };

  page.byId.get("quickAddInput").value = "example.com";
  page.byId.get("quickAddButton").click();
  await settle(300);

  assert.deepEqual(store.customSites.map((s) => s.domain), ["example.com"], "premise: the worker stored the site");
  assert.equal(store.customSitesEnabled, false, "premise: the enable write was rejected, so it does not block");
  const message = page.byId.get("quickAddResult").textContent;
  assert.doesNotMatch(message, /not changed/i, `popup said: ${message}`);
});
