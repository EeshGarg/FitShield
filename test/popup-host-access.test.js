"use strict";
/**
 * Site access can be revoked, or narrowed to some sites, after install. Redirect
 * rules then do nothing there, so the popup and Diagnostics must say so instead
 * of claiming "Shield up" or "everything is working".
 *
 * Only an explicit `hostAccess: false` from the worker warns; `true` and `null`
 * (could not be asked) change nothing. The real popup.html + popup.js and
 * diagnostics.js are driven here; the worker side is covered by
 * breaker-49-host-access-revoked and host-access-partial.
 */

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");

const { renderPopup, settle, waitFor, makeElement } = require("./helpers/popup-dom.js");

const EXT = path.join(__dirname, "..", "extension");
const read = (file) => fs.readFileSync(path.join(EXT, file), "utf8");
const en = JSON.parse(read(path.join("_locales", "en", "messages.json")));
const text = (key) => en[key].message;
const SHIELD_UP = text("statusShieldUp")
  .replace("$1", "60").replace("$2", "5").replace("$3", text("unitMinutes"));

// ---------------------------------------------------------------------------
// Popup
// ---------------------------------------------------------------------------

function blockState(hostAccess) {
  return {
    hostAccess,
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
    recap: null
  };
}

async function openPopup(state) {
  const page = renderPopup({ uiLanguage: "en" }, state);
  const el = (id) => page.byId.get(id);
  assert.ok(await waitFor(() => el("status").writes > 0), "the popup never rendered a state");
  await settle();
  return { ...page, el };
}

const warningIds = ["hostAccessWarning", "hostAccessMessage", "hostAccessTurnOn", "hostAccessNote"];

test("without site access the popup warns, offers the button and drops \"Shield up\"", async () => {
  const { el } = await openPopup(blockState(false));

  warningIds.forEach((id) => assert.ok(el(id), `popup.html has no #${id}`));
  assert.equal(el("hostAccessWarning").hidden, false);
  assert.equal(el("hostAccessMessage").textContent, text("hostAccessOff"));
  assert.equal(el("hostAccessTurnOn").textContent, text("hostAccessTurnOn"));
  assert.equal(el("hostAccessNote").textContent, "", "nothing has been refused yet");
  assert.equal(el("status").hidden, true);
  assert.notEqual(el("status").textContent, SHIELD_UP);
  assert.equal(el("toggle").getAttribute("aria-describedby"), "hostAccessMessage");
});

for (const hostAccess of [true, null]) {
  test(`hostAccess ${hostAccess} shows nothing new`, async () => {
    const { el } = await openPopup(blockState(hostAccess));

    assert.equal(el("hostAccessWarning").hidden, true);
    assert.equal(el("hostAccessMessage").textContent, "");
    assert.equal(el("hostAccessNote").textContent, "");
    assert.equal(el("status").hidden, false);
    assert.equal(el("status").textContent, SHIELD_UP);
    assert.equal(el("toggle").getAttribute("aria-describedby"), "status");
  });
}

for (const [what, answer] of [
  ["refused", () => Promise.resolve(false)],
  ["rejected", () => Promise.reject(new Error("no user gesture"))],
  ["thrown synchronously", () => { throw new Error("unsupported"); }]
]) {
  test(`a ${what} permission request keeps the warning and says so`, async () => {
    const { el, sandbox, sent } = await openPopup(blockState(false));
    const requests = [];
    sandbox.chrome.permissions = { request: (wanted) => { requests.push(wanted); return answer(); } };
    const before = sent.length;

    el("hostAccessTurnOn").click();
    // Browsers only honour the request from the click itself.
    assert.equal(requests.length, 1, "the request must not wait behind an await");
    assert.equal(JSON.stringify(requests[0]), JSON.stringify({ origins: ["<all_urls>"] }));

    assert.ok(await waitFor(() => el("hostAccessNote").textContent !== ""));
    assert.equal(el("hostAccessNote").textContent, text("hostAccessRefused"));
    assert.equal(el("hostAccessWarning").hidden, false);
    assert.equal(el("status").hidden, true);
    assert.equal(sent.length, before, "nothing was granted, so nothing is re-read or written");
  });
}

test("a granted request re-reads the state, removes the warning and moves focus", async () => {
  const state = blockState(false);
  const { el, sandbox, sent } = await openPopup(state);
  let focused = 0;
  el("toggle").focus = () => { focused += 1; };
  sandbox.chrome.permissions = {
    request: async () => { state.hostAccess = true; return true; }
  };
  const reads = () => sent.filter((message) => message.type === "getBlockState").length;
  const before = reads();

  el("hostAccessTurnOn").click();

  assert.ok(await waitFor(() => focused === 1), "focus stayed on a button that is gone");
  assert.equal(reads(), before + 1);
  assert.equal(el("hostAccessWarning").hidden, true);
  assert.equal(el("hostAccessNote").textContent, "");
  assert.equal(el("status").hidden, false);
  assert.equal(el("status").textContent, SHIELD_UP);
});

// ---------------------------------------------------------------------------
// Diagnostics
// ---------------------------------------------------------------------------

const HEALTHY = {
  ok: true,
  manifestVersion: "1.0.2",
  manifestName: "FitShield",
  engineLoaded: true,
  blocklistCount: 1400,
  deliveryCount: 300,
  fastFoodCount: 1100,
  dynamicRuleCount: 12,
  dynamicRuleError: null,
  lastDecision: "active",
  lastError: null,
  blockPageUrl: "chrome-extension://test/warning.html"
};

async function openDiagnostics(answer) {
  const byId = new Map(
    [...read("diagnostics.html").matchAll(/\sid="([^"]+)"/g)].map(([, id]) => [id, Object.assign(makeElement("div"), { id })])
  );
  const chrome = {
    runtime: {
      lastError: null,
      getURL: (p) => "chrome-extension://test/" + p,
      getManifest: () => ({ version: "1.0.2", name: "FitShield" }),
      sendMessage: (message, callback) => { setTimeout(() => callback(answer(message)), 0); }
    },
    storage: {
      local: { get: async () => ({ uiLanguage: "en" }), set: async () => {} },
      onChanged: { addListener() {} }
    },
    i18n: { getMessage: () => "", getUILanguage: () => "en" }
  };
  const sandbox = {
    chrome,
    document: {
      documentElement: makeElement("html"),
      body: makeElement("body"),
      head: makeElement("head"),
      readyState: "complete",
      getElementById: (id) => byId.get(id) || null,
      querySelector: () => null,
      querySelectorAll: () => [],
      createElement: (tag) => makeElement(tag),
      createTextNode: (value) => ({ textContent: String(value) }),
      addEventListener() {}
    },
    window: { addEventListener() {} },
    fetch: async (url) => ({
      ok: true,
      json: async () => JSON.parse(read(String(url).replace("chrome-extension://test/", "")))
    }),
    console: { log() {}, warn() {}, error() {}, info() {} },
    URL, URLSearchParams,
    // The page's own deadline must not keep the process alive.
    setTimeout: (fn, ms) => {
      const timer = setTimeout(fn, ms);
      if (ms >= 1000) { timer.unref(); }
      return timer;
    },
    clearTimeout, setInterval: () => 0, clearInterval() {}
  };
  sandbox.self = sandbox;
  sandbox.globalThis = sandbox;

  const context = vm.createContext(sandbox);
  for (const file of ["browser-shim.js", "i18n.js", "diagnostics.js"]) {
    vm.runInContext(read(file), context, { filename: file });
  }
  assert.ok(await waitFor(() => byId.get("v-sw").writes > 0), "the page never rendered");
  return { sandbox, el: (id) => byId.get(id) };
}

test("Diagnostics shows the site-access row and no all-clear without access", async () => {
  const { el } = await openDiagnostics(() => ({ ...HEALTHY, hostAccess: false }));

  assert.match(read("diagnostics.html"), /id="row-hostaccess"[^>]*\shidden[^>]*>.*data-i18n="diagHostAccessOff"/);
  assert.equal(el("row-hostaccess").hidden, false);
  assert.equal(el("banner").hidden, false);
  assert.doesNotMatch(el("banner").className, /\bgood\b/);
  assert.ok(el("banner").textContent.includes(text("hostAccessOff")), el("banner").textContent);
});

for (const hostAccess of [true, null]) {
  test(`Diagnostics with hostAccess ${hostAccess} keeps the row hidden and the all-clear`, async () => {
    const { el } = await openDiagnostics(() => ({ ...HEALTHY, hostAccess }));

    assert.equal(el("row-hostaccess").hidden, true);
    assert.match(el("banner").className, /\bgood\b/);
  });
}

test("the domain check explains a listed site that has no site access", async () => {
  const { el, sandbox } = await openDiagnostics((message) => ({
    ...HEALTHY,
    hostAccess: false,
    ...(message.domain
      ? { test: { input: message.domain, host: "doordash.com", blocked: false, reason: "no-host-access" } }
      : {})
  }));

  el("domain").value = "doordash.com";
  await sandbox.testDomain();

  const shown = el("test-result").textContent;
  assert.ok(shown.includes(text("diagReasonNoSiteAccess").replace("$1", "doordash.com")), shown);
  assert.match(el("test-result").className, /\bwarn\b/);
});
