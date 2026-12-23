"use strict";
/**
 * "Until I close this tab" passes end when the browser restarts.
 *
 * A tab id names a tab only within one browser session. After a restart the
 * browser numbers tabs from the start again, and closing the browser does not
 * reliably deliver tabs.onRemoved to the worker. A stored pass for tab 2 then
 * matched whatever new tab was tab 2, and the site stayed unblocked for up to
 * 12 hours in every tab.
 */

const test = require("node:test");
const assert = require("node:assert/strict");

const { loadBackground } = require("./helpers/background-harness.js");
const { hasDomain } = require("./helpers/dnr.js");

const plain = (value) => JSON.parse(JSON.stringify(value === undefined ? null : value));
const MIN = 60 * 1000;

function storedPass(overrides) {
  const now = Date.now();
  return {
    id: "p1", scope: "site", target: "doordash.com", preset: "tab", tabId: 2,
    createdAt: now - MIN, expiresAt: now + 719 * MIN, maxDurationMs: 12 * 60 * MIN,
    ...overrides
  };
}

async function waitFor(predicate, timeoutMs = 2000) {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    if (await predicate()) return true;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  return false;
}

test("a tab pass does not reopen its site in a new tab that reuses the id after a restart", async () => {
  const bg = loadBackground({ passes: [storedPass()] }, { openTabs: [{ id: 1 }, { id: 2 }] });
  await bg.context.queueRefreshBlockingState();
  assert.ok(!hasDomain(bg.rules(), "doordash.com"), "precondition: the pass looks live, because tab 2 exists");

  bg.listeners.startup();

  assert.ok(
    await waitFor(() => !(bg.store.passes || []).some((pass) => pass.tabId !== null)),
    "the tab pass is gone from storage"
  );
  assert.ok(await waitFor(() => hasDomain(bg.rules(), "doordash.com")), "and doordash.com is blocked again");
});

test("a restart keeps timed passes that belong to no tab", async () => {
  const timed = storedPass({ id: "p2", preset: "site30", tabId: null, expiresAt: Date.now() + 20 * MIN });
  const bg = loadBackground({ passes: [storedPass(), timed] });
  await bg.context.queueRefreshBlockingState();

  bg.listeners.startup();

  assert.ok(await waitFor(() => (bg.store.passes || []).length === 1), "only the tab pass is dropped");
  assert.equal(plain(bg.store.passes)[0].id, "p2");
  await bg.context.queueRefreshBlockingState();
  assert.ok(!hasDomain(bg.rules(), "doordash.com"), "the 30-minute pass still holds");
});
