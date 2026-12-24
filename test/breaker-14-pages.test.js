"use strict";
/**
 * Breaker round 14: welcome, what's-new and diagnostics, driven through their
 * REAL page scripts on a small fake DOM. A test marked todo encodes a confirmed
 * defect and asserts the CORRECT behaviour; passing tests record attacks held.
 * Deterministic: no PRNG, short settle delays only.
 */

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");

const EXT = path.join(__dirname, "..", "extension");
const read = (f) => fs.readFileSync(path.join(EXT, f), "utf8");
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const { makeElement } = require("./helpers/popup-dom.js");

async function collectRejections(fn) {
  const seen = [];
  const on = (r) => seen.push(String((r && r.message) || r));
  process.on("unhandledRejection", on);
  try { await fn(); await sleep(80); } finally { process.off("unhandledRejection", on); }
  return seen;
}

function el(tag) {
  const e = makeElement(tag);
  const cls = new Set();
  e.classList = {
    add: (...n) => n.forEach((x) => cls.add(x)),
    remove: (...n) => n.forEach((x) => cls.delete(x)),
    toggle: (n, f) => { const on = f === undefined ? !cls.has(n) : !!f; on ? cls.add(n) : cls.delete(n); return on; },
    contains: (n) => cls.has(n)
  };
  e.style = { setProperty() {}, removeProperty() {} };
  return e;
}

/**
 * Load an extension page: ids from the html become elements; `extra` lets a
 * page add elements for querySelectorAll. Returns the dom plus recorded calls.
 */
function loadPage(htmlFile, scripts, opts = {}) {
  const html = read(htmlFile);
  const byId = new Map();
  const documentElement = el("html");
  const body = el("body");
  for (const m of html.matchAll(/<(\w+)[^>]*?\sid="([^"]+)"/g)) {
    const e = el(m[1]); e.id = m[2]; byId.set(m[2], e); body.appendChild(e);
  }
  const lists = opts.lists || {};
  const document = {
    documentElement, body, readyState: "complete", hidden: false,
    getElementById: (id) => byId.get(id) || null,
    querySelector: (s) => (lists[s] || [])[0] || null,
    querySelectorAll: (s) => lists[s] || [],
    createElement: el,
    createTextNode: (t) => ({ nodeType: 3, textContent: String(t) }),
    addEventListener() {}, removeEventListener() {}
  };
  const store = opts.store || {};
  const sets = [];
  const chrome = {
    runtime: {
      getURL: (p) => "chrome-extension://test/" + p,
      getManifest: () => ({ version: opts.version || "2.0.0", name: "FitShield" }),
      sendMessage: opts.sendMessage || ((m, cb) => cb && cb({ ok: true })),
      lastError: null
    },
    storage: {
      local: {
        get: async (keys) => {
          if (opts.failGet) throw new Error("storage unavailable");
          const out = {};
          (Array.isArray(keys) ? keys : [keys]).forEach((k) => { if (k in store) out[k] = store[k]; });
          return out;
        },
        set: async (o) => { sets.push(o); if (opts.failSet) throw new Error("QUOTA"); Object.assign(store, o); }
      },
      onChanged: { addListener() {} }
    },
    i18n: { getMessage: () => "", getUILanguage: () => "en" }
  };
  const win = {
    location: { href: "", search: "" }, close() {}, open() {},
    matchMedia: () => ({ matches: false, addEventListener() {}, addListener() {} })
  };
  const sandbox = {
    chrome, document, window: win, location: win.location, matchMedia: win.matchMedia,
    fetch: opts.fetch || (async () => ({ ok: true, json: async () => ({ entries: [] }) })),
    console: { log() {}, warn() {}, error() {}, info() {} },
    URL, URLSearchParams, Intl, Math, Date, Number, String, Array, Object, JSON, Promise, Set, Map, Error, RegExp,
    isNaN, parseInt, parseFloat, setTimeout, clearTimeout, setInterval: () => 0, clearInterval() {}
  };
  sandbox.self = sandbox; sandbox.globalThis = sandbox;
  const ctx = vm.createContext(sandbox);
  for (const f of scripts) vm.runInContext(read(f), ctx, { filename: f });
  return { byId, document, documentElement, store, sets, win, ctx, chrome };
}

// ===========================================================================
// DIAGNOSTICS
// ===========================================================================

function diag(handler, opts = {}) {
  const page = loadPage("diagnostics.html", ["browser-shim.js", "i18n.js", "fitshield-core.js", "diagnostics.js"], {
    ...opts,
    sendMessage: (m, cb) => {
      Promise.resolve().then(() => handler(m)).then(
        (r) => cb && cb(r),
        (e) => { page.chrome.runtime.lastError = { message: e.message }; cb && cb(undefined); page.chrome.runtime.lastError = null; }
      );
    }
  });
  return page;
}
const goodSnapshot = (o = {}) => ({
  ok: true, manifestName: "FitShield", manifestVersion: "2.0.0", engineLoaded: true, blocklistCount: 40,
  deliveryCount: 30, fastFoodCount: 10, dynamicRuleCount: 12, dynamicRuleError: null,
  lastDecision: "active", lastError: null, blockPageUrl: "chrome-extension://test/warning.html", ...o
});

test("diagnostics: unreachable worker shows honest failure, not a green or blank page", async () => {
  const rej = await collectRejections(async () => {
    const p = diag(async () => { throw new Error("Could not establish connection."); });
    await sleep(120);
    assert.match(p.byId.get("banner").className, /error/);
    assert.equal(p.byId.get("banner").hidden, false);
    assert.match(p.byId.get("banner").textContent, /not responding/i);
    assert.match(p.byId.get("v-sw").textContent, /not responding/i);
    assert.equal(p.byId.get("v-rules").textContent, "—");
  });
  assert.deepEqual(rej, []);
});

test("diagnostics: a worker that never answers is reported after its deadline", async () => {
  const p = diag(() => new Promise(() => {}));
  await sleep(4200);
  assert.match(p.byId.get("banner").className, /error/);
  assert.match(p.byId.get("v-sw").textContent, /not responding/i);
});

test("diagnostics: garbage answers (null, string, ok:false) never render green", async () => {
  for (const garbage of [null, undefined, "pong", 42, { ok: false, error: "boom" }, {}]) {
    const p = diag(async () => garbage);
    await sleep(60);
    assert.doesNotMatch(p.byId.get("banner").className, /good/, JSON.stringify(garbage));
    assert.equal(p.byId.get("banner").hidden, false, JSON.stringify(garbage));
  }
});

test("diagnostics: engine missing and rule error are reported from the snapshot, not assumed", async () => {
  const p = diag(async () => goodSnapshot({ engineLoaded: false, bootError: "missing blocklist.js" }));
  await sleep(60);
  assert.match(p.byId.get("banner").className, /error/);
  assert.match(p.byId.get("v-engine").className, /bad/);
  const q = diag(async () => goodSnapshot({ dynamicRuleCount: null, dynamicRuleError: "quota" }));
  await sleep(60);
  assert.match(q.byId.get("v-rules").textContent, /quota/);
  assert.doesNotMatch(q.byId.get("banner").className, /good/);
});

test("diagnostics: storage rejecting the theme read does not break the page", async () => {
  const rej = await collectRejections(async () => {
    const p = diag(async () => goodSnapshot(), { failGet: true });
    await sleep(100);
    assert.match(p.byId.get("banner").className, /good/);
  });
  assert.deepEqual(rej, []);
});

// Defect D1 (diagnostics.js:251): a worker that DID answer, with a non-string
// lastDecision, throws in render(); refresh() catches it and renderError()
// tells the user the background service is "not responding" and "nothing is
// being blocked" - a false-red from a fault in the page itself.
// Lane: ui-ux-engineer. Fix: String(d.lastDecision || "") before startsWith.
test("diagnostics: a non-string lastDecision does not turn into 'service not responding'", { todo: "breaker-14: lastDecision type crash reports worker down" }, async () => {
  const p = diag(async () => goodSnapshot({ lastDecision: 7 }));
  await sleep(80);
  assert.doesNotMatch(p.byId.get("banner").textContent, /not responding/i);
  assert.doesNotMatch(p.byId.get("v-sw").textContent, /not responding/i);
});

// Defect D2 (diagnostics.js:123-155 render / :183): a partial answer
// {ok:true, engineLoaded:true} paints the green "installed and running" banner
// and the manifest row "FitShield vundefined" with rule count "—". The green
// verdict is not backed by anything measured (no rule count, no version).
// Lane: ui-ux-engineer. Fix: require a finite dynamicRuleCount and a manifestVersion
// string before claiming "good"; otherwise treat as a malformed answer.
test("diagnostics: a snapshot with no version and no rule count is not painted green", { todo: "breaker-14: false-green on partial snapshot" }, async () => {
  const p = diag(async () => ({ ok: true, engineLoaded: true }));
  await sleep(80);
  assert.doesNotMatch(p.byId.get("banner").className, /good/);
  assert.doesNotMatch(p.byId.get("v-manifest").textContent, /undefined/);
});

// Defect D3 (diagnostics.js:302-356): testDomain has no sequencing. Two checks
// in flight (Enter pressed twice) resolve in worker order; the slower first
// answer overwrites the newer one, so the result line describes a domain that is
// not the one in the input box.
// Lane: ui-ux-engineer. Fix: keep a request counter and ignore stale replies.
test("diagnostics: a slow earlier domain check cannot overwrite the latest one", { todo: "breaker-14: stale test-domain result wins" }, async () => {
  const gate = {};
  const p = diag(async (m) => {
    if (!m.domain) return goodSnapshot();
    if (m.domain === "slow.example") await new Promise((r) => { gate.release = r; });
    return { ...goodSnapshot(), test: { input: m.domain, host: m.domain, blocked: m.domain === "slow.example" } };
  });
  await sleep(60);
  p.byId.get("domain").value = "slow.example"; p.byId.get("test").click();
  await sleep(20);
  p.byId.get("domain").value = "fast.example"; p.byId.get("test").click();
  await sleep(40);
  gate.release();
  await sleep(60);
  assert.match(p.byId.get("test-result").textContent, /fast\.example/);
});

test("diagnostics: domain check failure paths give a message (error, no test, rejected, junk)", async () => {
  const cases = [
    [async (m) => (m.domain ? { ...goodSnapshot(), test: { input: "x", error: "engine not loaded" } } : goodSnapshot()), /engine not loaded|Could not check/],
    [async (m) => (m.domain ? goodSnapshot() : goodSnapshot()), /No result|result/i],
    [async (m) => { if (m.domain) throw new Error("gone"); return goodSnapshot(); }, /gone|not responding|did not respond/i]
  ];
  for (const [h, re] of cases) {
    const rej = await collectRejections(async () => {
      const p = diag(h);
      await sleep(60);
      p.byId.get("domain").value = "x.example"; p.byId.get("test").click();
      await sleep(80);
      assert.match(p.byId.get("test-result").textContent, re);
    });
    assert.deepEqual(rej, []);
  }
});

test("diagnostics: no control is dead and nothing is rendered through innerHTML", () => {
  const html = read("diagnostics.html"), js = read("diagnostics.js");
  for (const id of ["refresh", "test", "domain"]) assert.match(js, new RegExp(`el\\("${id}"\\)`));
  assert.doesNotMatch(js, /innerHTML|insertAdjacentHTML|outerHTML/);
  assert.match(html, /id="test-result"[^>]*role="status"/);
  assert.match(html, /id="banner"[^>]*role="status"/);
  assert.doesNotMatch(js, /clipboard|navigator\./, "no copy/export feature exists, so no personal data leaves via one");
});

// ===========================================================================
// WHAT'S NEW
// ===========================================================================

function whatsNew(changelog, opts = {}) {
  const page = loadPage("whats-new.html", ["browser-shim.js", "i18n.js", "fitshield-core.js", "whats-new.js"], {
    ...opts,
    fetch: async () => ({ ok: true, json: async () => changelog })
  });
  return page;
}
function textOf(node) { return node.textContent; }

test("whats-new: changelog text is rendered as text, never as markup", async () => {
  const evil = '<img src=x onerror=alert(1)>';
  const p = whatsNew({ entries: [{ version: evil, date: evil, title: evil, changes: [evil] }] });
  await sleep(100);
  assert.doesNotMatch(read("whats-new.js"), /innerHTML|insertAdjacentHTML/);
  assert.match(textOf(p.byId.get("releases")), /onerror=alert/);
  const walk = (n) => [n, ...(n.children || []).flatMap(walk)];
  assert.equal(walk(p.byId.get("releases")).filter((n) => n.tagName === "IMG").length, 0);
});

test("whats-new: empty, missing and unparsable changelogs show the empty state, not a blank page", async () => {
  for (const data of [{ entries: [] }, {}, null, "junk", { entries: "x" }]) {
    const p = whatsNew(data);
    await sleep(80);
    assert.equal(p.byId.get("releases").children.length, 1, JSON.stringify(data));
    assert.equal(p.byId.get("releases").children[0].className, "empty");
  }
  const rej = await collectRejections(async () => {
    const p = loadPage("whats-new.html", ["browser-shim.js", "i18n.js", "fitshield-core.js", "whats-new.js"], {
      fetch: async () => { throw new Error("offline"); }
    });
    await sleep(80);
    assert.equal(p.byId.get("releases").children[0].className, "empty");
  });
  assert.deepEqual(rej, []);
});

test("whats-new: storage rejecting get and set leaves a rendered page and no unhandled rejection", async () => {
  const rej = await collectRejections(async () => {
    const p = whatsNew({ entries: [{ version: "2.0.0", changes: ["a"] }] }, { failGet: true, failSet: true });
    await sleep(100);
    assert.equal(p.byId.get("releases").children.length, 1);
  });
  assert.deepEqual(rej, []);
});

test("whats-new: marks the current version seen once, whatever the stored value was", async () => {
  for (const stored of [undefined, "garbage", "9.9.9", 12, null]) {
    const store = stored === undefined ? {} : { lastSeenVersion: stored };
    const p = whatsNew({ entries: [] }, { store, version: "2.0.0" });
    await sleep(80);
    assert.equal(p.store.lastSeenVersion, "2.0.0", String(stored));
    assert.equal(p.sets.length, 1);
  }
});

// Defect W1 (whats-new.js:130-176): renderReleases has no per-entry guard. One
// malformed entry (null, or a number) throws inside forEach; init() treats that
// as "changelog failed" and replaces the WHOLE list with "no releases", hiding
// every valid release around it.
// Lane: ui-ux-engineer. Fix: skip entries that are not plain objects, and coerce
// non-string `changes` items with String().
test("whats-new: one malformed entry does not hide the valid releases", { todo: "breaker-14: null entry blanks the changelog" }, async () => {
  const p = whatsNew({ entries: [{ version: "2.0.0", changes: ["kept"] }, null, { version: "1.9.0", changes: ["also kept"] }] });
  await sleep(100);
  const text = textOf(p.byId.get("releases"));
  assert.match(text, /kept/);
  assert.match(text, /also kept/);
});

// Defect W2 (whats-new.js:168-172): a non-string item in `changes` is written
// through textContent as "[object Object]" rather than being skipped.
// Lane: ui-ux-engineer (data owner: release-engineer for changelog.json).
test("whats-new: a non-string change never renders as [object Object]", { todo: "breaker-14: object change item prints [object Object]" }, async () => {
  const p = whatsNew({ entries: [{ version: "2.0.0", changes: [{ a: 1 }, "ok"] }] });
  await sleep(100);
  assert.doesNotMatch(textOf(p.byId.get("releases")), /\[object Object\]/);
});

// Defect W3 (whats-new.js:203): the page stamps lastSeenVersion even when the
// changelog failed to load/render, so the user is told nothing now and is never
// shown the update again.
// Lane: ui-ux-engineer. Fix: only stamp after a non-empty render.
test("whats-new: a failed changelog load does not consume the once-per-update notice", { todo: "breaker-14: stamps seen after failed load" }, async () => {
  const p = loadPage("whats-new.html", ["browser-shim.js", "i18n.js", "fitshield-core.js", "whats-new.js"], {
    fetch: async () => { throw new Error("offline"); }, store: { lastSeenVersion: "1.0.0" }
  });
  await sleep(100);
  assert.equal(p.store.lastSeenVersion, "1.0.0");
});

test("whats-new: both buttons act (open settings navigates, close closes)", async () => {
  const p = whatsNew({ entries: [] });
  await sleep(60);
  p.byId.get("openSettings").click();
  assert.match(p.win.location.href, /settings\.html$/);
  let closed = false; p.win.close = () => { closed = true; };
  p.byId.get("close").click();
  assert.equal(closed, true);
});

// ===========================================================================
// WELCOME
// ===========================================================================

function welcome(opts = {}) {
  const themeButtons = ["system", "light", "dark"].map((m) => { const b = el("button"); b.dataset.themeMode = m; return b; });
  const steps = [1, 2, 3, 4, 5, 6].map((n) => { const s = el("section"); s.dataset.step = String(n); return s; });
  const lists = { "[data-theme-mode]": themeButtons, ".step": steps };
  const page = loadPage("welcome.html", ["languages.js", "fitshield-core.js", "backup.js", "browser-shim.js", "i18n.js", "welcome.js"], { ...opts, lists });
  page.themeButtons = themeButtons; page.steps = steps;
  lists["[data-theme-mode].active"] = [];
  const doc = page.document;
  doc.querySelector = (s) => (s === "[data-theme-mode].active" ? themeButtons.find((b) => b.classList.contains("active")) || null : null);
  return page;
}
const allButtons = (node) => [node, ...(node.children || []).flatMap(allButtons)].filter((n) => n.tagName === "BUTTON");

test("welcome: reopening after setup reads the stored profile and writes nothing", async () => {
  const store = { themeMode: "light", deliverySitesEnabled: false, fastFoodSitesEnabled: true, timerSeconds: 30 };
  const before = JSON.stringify(store);
  const p = welcome({ store });
  await sleep(150);
  assert.equal(p.sets.length, 0, "opening welcome must not write");
  assert.equal(JSON.stringify(p.store), before);
  const fast = allButtons(p.byId.get("interruptChoices")).find((b) => b.getAttribute("aria-pressed") === "true");
  assert.ok(fast && /./.test(fast.textContent));
});

test("welcome: a rejected theme or answer write reverts the UI and announces it", async () => {
  const p = welcome({ store: { themeMode: "dark" } });
  await sleep(150);
  p.chrome.storage.local.set = async () => { throw new Error("QUOTA"); };
  const rej = await collectRejections(async () => {
    p.themeButtons[1].click(); await sleep(40);
    assert.equal(p.themeButtons[1].classList.contains("active"), false);
    assert.equal(p.themeButtons[2].classList.contains("active"), true);
    const strict = allButtons(p.byId.get("frictionChoices"))[2];
    strict.click(); await sleep(40);
    const pressed = allButtons(p.byId.get("frictionChoices")).filter((b) => b.getAttribute("aria-pressed") === "true");
    assert.equal(pressed.length, 1);
    assert.notEqual(pressed[0], allButtons(p.byId.get("frictionChoices"))[2]);
    assert.ok(p.byId.get("saveNotice").textContent.length > 0);
  });
  assert.deepEqual(rej, []);
});

test("welcome: choices persist only after the write, and are the real preset values", async () => {
  const p = welcome({ store: {} });
  await sleep(150);
  allButtons(p.byId.get("interruptChoices"))[1].click(); // delivery only
  await sleep(40);
  assert.equal(p.store.deliverySitesEnabled, true);
  assert.equal(p.store.fastFoodSitesEnabled, false);
  p.themeButtons[1].click(); await sleep(40);
  assert.equal(p.store.themeMode, "light");
  assert.equal(p.store.theme.bg, "#f4f6fa");
});

test("welcome: malformed stored values do not crash the wizard", async () => {
  const rej = await collectRejections(async () => {
    const p = welcome({ store: { themeMode: { x: 1 }, schedule: "nope", timerSeconds: "NaN", deliverySitesEnabled: "yes", __proto__x: 1 } });
    await sleep(150);
    assert.ok(p.byId.get("stepLabel").textContent.length > 0);
  });
  assert.deepEqual(rej, []);
});

// Defect S1 (welcome.js:427-433): init() awaits loadThemeMode()/loadAnswers()
// with no catch. When storage.get rejects, init rejects BEFORE render(): the step
// label stays empty, the buttons keep their static markup, the answer groups are
// empty containers and an unhandled rejection is logged. The user gets a wizard
// with three blank questions and no message.
// Lane: ui-ux-engineer. Fix: try/catch each load, always call render(), and call
// announceSaveFailure/a load notice.
test("welcome: storage get rejecting still renders the wizard and an honest notice", { todo: "breaker-14: init aborts before render on storage failure" }, async () => {
  const rej = await collectRejections(async () => {
    const p = welcome({ failGet: true });
    await sleep(150);
    assert.ok(p.byId.get("stepLabel").textContent.length > 0, "step label rendered");
    assert.ok(allButtons(p.byId.get("interruptChoices")).length > 0, "questions rendered");
  });
  assert.deepEqual(rej, [], "no unhandled rejection");
});

// Defect S2 (welcome.html:226-228, welcome.js:115-117): the System/Light/Dark
// buttons carry the selection only as a CSS class ("active"); there is no
// aria-pressed (the three question groups do have it). A screen-reader user
// cannot tell which theme is chosen.
// Lane: ui-ux-engineer. Fix: setAttribute("aria-pressed", ...) in setActiveThemeButton.
test("welcome: the theme buttons expose their selected state to assistive tech", { todo: "breaker-14: theme buttons lack aria-pressed" }, async () => {
  const p = welcome({ store: { themeMode: "light" } });
  await sleep(150);
  const states = p.themeButtons.map((b) => b.getAttribute("aria-pressed"));
  assert.deepEqual(states, ["false", "true", "false"]);
});

// Defect S3 (welcome.html:271): #stepLabel ("Step 2 of 6") is a bare span with no
// live region; pressing Next swaps the visible step and nothing is announced,
// and focus stays on the button with no pointer to the new content.
// Lane: ui-ux-engineer. Fix: aria-live="polite" on #stepLabel (and/or move focus
// to the step heading).
test("welcome: moving between steps is announced", { todo: "breaker-14: step change not announced" }, () => {
  const html = read("welcome.html");
  const tag = /<[^>]*id="stepLabel"[^>]*>/.exec(html)[0];
  const parentLive = /aria-live|role="status"/.test(tag);
  assert.ok(parentLive, tag);
});

test("welcome: back/forward navigation keeps the step in range and Finish goes to settings", async () => {
  const p = welcome({ store: {} });
  await sleep(150);
  p.byId.get("back").click(); p.byId.get("back").click();
  assert.equal(p.byId.get("back").disabled, true);
  for (let i = 0; i < 12; i++) p.byId.get("next").click();
  assert.match(p.win.location.href, /settings\.html$/);
  assert.equal(p.steps.filter((s) => s.classList.contains("active")).length, 1);
});

test("welcome: every markup control has an accessible name or visible text", () => {
  const html = read("welcome.html");
  for (const m of html.matchAll(/<(button|select|input)\b([^>]*)>([^<]*)/g)) {
    const named = /aria-label=|data-i18n=|aria-labelledby=/.test(m[2]) || m[3].trim();
    assert.ok(named, m[0]);
  }
  assert.doesNotMatch(read("welcome.js"), /innerHTML|insertAdjacentHTML/);
});
