"use strict";
/**
 * The worker answers {ok:false, reason:"notConfirmed"} when a write started but
 * was not confirmed in time; it may still finish. A page that says "your
 * blocklist was not changed" then is making a claim it cannot know. Each sender
 * must say the change is unconfirmed and re-read what is stored.
 *
 * The stubbed chrome.i18n returns "" for every key, so the key asked for is
 * recorded by wrapping getMessage: the assertion is on the key and on the text
 * it produced, not on English that the locale files own.
 */

const test = require("node:test");
const assert = require("node:assert/strict");

const { renderPopup, settle, waitFor } = require("./helpers/popup-dom.js");
const { renderSettings, waitFor: waitForSettings } = require("./helpers/settings-dom.js");

const NOTICE = "NOT-CONFIRMED-NOTICE";
const UNCONFIRMED = { ok: false, error: "Saving to storage timed out.", reason: "notConfirmed" };

function blockState(extra) {
  return {
    ok: true, enabled: true, timerSeconds: 60, passDurationMinutes: 5, scheduleEnabled: false,
    scheduleActive: true, scheduleSimple: true, deliverySitesEnabled: true, fastFoodSitesEnabled: true,
    customSitesEnabled: true, deliverySites: [], fastFoodSites: [], customSites: [], passes: [],
    bypassUntil: 0, recap: null, ...extra
  };
}

/** Make `saveNotConfirmed` resolve, and record every message sent to the worker. */
function stub(chrome, respond) {
  const sent = [];
  const getMessage = chrome.i18n.getMessage;
  const send = chrome.runtime.sendMessage;
  chrome.i18n.getMessage = (key, subs) => (key === "saveNotConfirmed" ? NOTICE : getMessage(key, subs));
  chrome.runtime.sendMessage = async (message) => {
    sent.push(message.type);
    const reply = respond(message);
    return reply === undefined ? send(message) : reply;
  };
  return sent;
}

const reloadedAfter = (sent, type) => sent.lastIndexOf("getBlockState") > sent.indexOf(type) && sent.includes(type);

// --- popup -----------------------------------------------------------------

async function popup(state, failing) {
  const rendered = renderPopup({ uiLanguage: "en" }, state);
  const sent = stub(rendered.sandbox.chrome, (m) => (m.type === failing ? UNCONFIRMED : undefined));
  await settle();
  const get = (id) => rendered.sandbox.document.getElementById(id);
  return { ...rendered, sent, get };
}

test("popup quick add: notConfirmed shows the notice and re-reads the list", async () => {
  const { sent, get } = await popup(blockState(), "addCustomSite");
  sent.length = 0;
  get("quickAddInput").value = "example.com";
  get("quickAddButton").click();
  await waitFor(() => get("quickAddResult").textContent !== "");
  await settle();
  assert.equal(get("quickAddResult").textContent, NOTICE);
  assert.ok(reloadedAfter(sent, "addCustomSite"), `no reload: ${sent}`);
});

test("popup end passes: notConfirmed shows the notice and re-reads the state", async () => {
  const now = Date.now();
  const pass = { id: "p", preset: "all30", scope: "all", target: "", createdAt: now, expiresAt: now + 600000 };
  const { sent, get } = await popup(blockState({ passes: [pass] }), "revokeAllPasses");
  const button = findById(get("status").parentNode, "endPass");
  assert.ok(button, "the end-pass button exists");
  sent.length = 0;
  button.click();
  await waitFor(() => get("quickAddResult").textContent !== "");
  assert.equal(get("quickAddResult").textContent, NOTICE);
  assert.ok(reloadedAfter(sent, "revokeAllPasses"), `no reload: ${sent}`);
});

for (const [buttonId, type] of [["markMade", "markAlternativeMade"], ["dismissMade", "dismissAlternative"]]) {
  test(`popup ${type}: notConfirmed shows the notice and re-reads the state`, async () => {
    const { sent, get } = await popup(blockState(), type);
    get("madePrompt").dataset.alternativeId = "alt-1";
    sent.length = 0;
    get(buttonId).click();
    await waitFor(() => get("quickAddResult").textContent !== "");
    assert.equal(get("quickAddResult").textContent, NOTICE);
    assert.ok(reloadedAfter(sent, type), `no reload: ${sent}`);
  });
}

function findById(node, id) {
  if (!node) return null;
  if (node.id === id) return node;
  for (const child of node.children || []) {
    const hit = findById(child, id);
    if (hit) return hit;
  }
  return null;
}

// --- settings --------------------------------------------------------------

async function settings(failing) {
  const store = { uiLanguage: "en", customSites: [{ domain: "example.com", enabled: true }] };
  const state = blockState({ customSites: [{ key: "example.com", label: "example.com", domain: "example.com", enabled: true }] });
  const rendered = renderSettings(store, state);
  const sent = stub(rendered.globals.chrome, (m) => (m.type === failing ? UNCONFIRMED : undefined));
  const get = (id) => rendered.globals.document.getElementById(id);
  await waitForSettings(() => get("customSiteList").children.length > 0);
  sent.length = 0;
  return { ...rendered, sent, get };
}

async function expectNotice(page, type) {
  const shown = () => page.get("blocklistNotice").textContent.trim();
  await waitForSettings(() => shown() === NOTICE, 3000);
  assert.equal(shown(), NOTICE);
  assert.ok(reloadedAfter(page.sent, type), `no reload: ${page.sent}`);
}

const fire = (el, type, event) => (el._listeners[type] || []).forEach((fn) => fn(event));

test("settings add: notConfirmed shows the notice and re-reads the list", async () => {
  const page = await settings("addCustomSite");
  page.get("customSiteInput").value = "other.example.org";
  fire(page.get("addCustomSite"), "click", {});
  await expectNotice(page, "addCustomSite");
});

test("settings switch: notConfirmed shows the notice and re-reads the list", async () => {
  const page = await settings("setCustomSiteEnabled");
  const input = { dataset: { key: "example.com", category: "custom" }, checked: false };
  fire(page.get("customSiteList"), "change", { target: { closest: () => input } });
  await expectNotice(page, "setCustomSiteEnabled");
});

test("settings remove: notConfirmed shows the notice and re-reads the list", async () => {
  const page = await settings("removeCustomSite");
  // The dialog itself is covered elsewhere; here the user says yes.
  page.globals.confirmAction = async () => true;
  const button = { dataset: { removeDomain: "example.com" } };
  fire(page.get("customSiteList"), "click", { target: { closest: () => button } });
  await expectNotice(page, "removeCustomSite");
});

test("settings pass limit: notConfirmed shows the notice and re-reads the values", async () => {
  const page = await settings("setPassLimits");
  page.get("passDailyLimit").value = "3";
  fire(page.get("passDailyLimit"), "change", {});
  await expectNotice(page, "setPassLimits");
});
