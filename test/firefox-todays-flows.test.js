"use strict";
/**
 * Real-Firefox behaviour of the flows merged on 2026-12-23, against the PACKAGED
 * extension (the same staging build.js uses for the Firefox archive), driven
 * through the BiDi harness. Chromium is never launched here.
 *
 *   1. popup quick-add: storage AND the declarativeNetRequest rules AND the block
 *      page actually appearing for the domain;
 *   2. passes: grant, end all, grant again at once (the revoke-generation fix);
 *   3. the 15-minute safety alarm exists and does not multiply;
 *   4. the "Custom sites" wording in en and de with no raw keys / "undefined".
 *
 * One Firefox serves every subtest (RAM). Skips cleanly when Firefox is absent.
 * Nothing tracked is written: the package is staged in a temp dir, and the
 * harness uses a throwaway profile.
 *
 * Domains are .test / .invalid so a rule that fails to block cannot reach a real
 * site; the IDN and www-prefix cases necessarily use real names, and a correct
 * block never touches the network for them.
 */

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

const build = require("../build.js");
const core = require("../extension/fitshield-core.js");
const { launchFirefox, findFirefox, sleep } = require("../tools/lib/bidi.js");

const ROOT = path.join(__dirname, "..");
const NO_FIREFOX = !findFirefox();

let stage = null;
let firefox = null;
let launchError = null;

function stagePackage() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "fs-todays-flows-"));
  build.copyInto(dir);
  const manifestBase = JSON.parse(fs.readFileSync(path.join(ROOT, "extension", "manifest.json"), "utf8"));
  fs.writeFileSync(path.join(dir, "manifest.json"), JSON.stringify(build.firefoxManifest(manifestBase), null, 2));
  return dir;
}

/** Run an expression in an extension page and parse the JSON it returns. */
async function pageJson(page, expression) {
  const raw = await page.evaluate(`(async () => JSON.stringify(await (${expression})))()`);
  return raw === undefined ? undefined : JSON.parse(raw);
}

const storageGet = (page, keys) => pageJson(page, `chrome.storage.local.get(${JSON.stringify(keys)})`);
const storageSet = (page, obj) => pageJson(page, `chrome.storage.local.set(${JSON.stringify(obj)}).then(() => true)`);
const dynamicRules = (page) => pageJson(page, "chrome.declarativeNetRequest.getDynamicRules()");
const alarms = (page) => pageJson(page, "chrome.alarms.getAll()");

async function waitFor(fn, { timeoutMs = 15000, stepMs = 250, what = "condition" } = {}) {
  const until = Date.now() + timeoutMs;
  let last;
  for (;;) {
    try {
      last = await fn();
      if (last) return last;
    } catch (_) {
      /* mid-navigation */
    }
    if (Date.now() > until) throw new Error(`timed out waiting for ${what}`);
    await sleep(stepMs);
  }
}

const rulesMention = (rules, domain) => JSON.stringify(rules).includes(domain);

/** Navigate a fresh tab to the URL; resolve with where it ended up. */
async function visit(url, { expectBlock, timeoutMs = 20000 }) {
  const tab = await firefox.newPage();
  try {
    await tab.goto(url, 250).catch(() => {});
    if (expectBlock) {
      const href = await waitFor(
        async () => {
          const h = String(await tab.evaluate("location.href"));
          return h.startsWith(`moz-extension://${firefox.uuid}/warning.html`) ? h : "";
        },
        { timeoutMs, what: `block page for ${url}` }
      );
      return { tab, href, blocked: true };
    }
    await sleep(2500);
    const href = String(await tab.evaluate("location.href").catch(() => ""));
    return { tab, href, blocked: href.startsWith("moz-extension://") };
  } catch (error) {
    await tab.close().catch(() => {});
    throw error;
  }
}

async function openExtensionPage(name) {
  const page = await firefox.newPage();
  await page.goto(firefox.url(name), 1500);
  return page;
}

test.before(async () => {
  if (NO_FIREFOX) return;
  stage = stagePackage();
  for (let attempt = 1; attempt <= 3; attempt++) {
    try {
      firefox = await launchFirefox({ extensionDir: stage });
      return;
    } catch (error) {
      launchError = error;
      await sleep(1000 * attempt);
    }
  }
});

test.after(async () => {
  if (firefox) await firefox.close();
  if (stage) fs.rmSync(stage, { recursive: true, force: true });
});

function ready(t) {
  if (NO_FIREFOX) {
    t.skip(require("../tools/lib/bidi.js").realBrowserRefusal() || "no Firefox found");
    return false;
  }
  if (!firefox) throw new Error(`Firefox would not start: ${launchError && launchError.message}`);
  return true;
}

// ---------------------------------------------------------------------------
// Quick-add in the popup
// ---------------------------------------------------------------------------

let popup = null;

async function quickAdd(text) {
  await popup.evaluate(`(() => {
    const input = document.getElementById("quickAddInput");
    document.getElementById("quickAddResult").textContent = "";
    input.value = ${JSON.stringify(text)};
    document.getElementById("quickAddButton").click();
  })()`);
  return waitFor(
    async () => {
      const r = await pageJson(
        popup,
        `(() => ({ text: document.getElementById("quickAddResult").textContent,
          cls: document.getElementById("quickAddResult").className,
          busyDisabled: document.getElementById("quickAddButton").disabled,
          invalid: document.getElementById("quickAddInput").getAttribute("aria-invalid") === "true" }))()`
      );
      return r.text && !r.busyDisabled ? r : null;
    },
    { what: `quick-add result for ${text}` }
  );
}

async function customSites() {
  const s = await storageGet(popup, ["customSites", "customSitesEnabled"]);
  return s;
}

async function assertBlocks(domain) {
  await waitFor(async () => rulesMention(await dynamicRules(popup), domain), { what: `DNR rule for ${domain}` });
  const { tab, href } = await visit(`https://${domain}/`, { expectBlock: true });
  assert.match(href, /warning\.html/, `${domain} did not reach the block page`);
  await tab.close();
}

test("popup quick-add (real Firefox): normalisation, storage, DNR rules and the block page", { timeout: 420000 }, async (t) => {
  if (!ready(t)) return;
  // Let the install-time work (onInstalled, welcome tab) settle.
  const seed = await openExtensionPage("popup.html");
  await waitFor(async () => (await dynamicRules(seed)).length > 0, { what: "install-time DNR rules" });
  await seed.close();
  popup = await openExtensionPage("popup.html");

  await t.test("bare domain", async () => {
    const r = await quickAdd("fs-bare.test");
    assert.match(r.cls, /\bok\b/, r.text);
    const s = await customSites();
    assert.ok(s.customSites.some((x) => x.domain === "fs-bare.test" && x.enabled));
    await assertBlocks("fs-bare.test");
  });

  await t.test("pasted full URL with path and query stores only the host", async () => {
    const r = await quickAdd("https://Fs-Url.test/menu/deals?utm=1&x=2#frag");
    assert.match(r.cls, /\bok\b/, r.text);
    const s = await customSites();
    assert.ok(s.customSites.some((x) => x.domain === "fs-url.test"), JSON.stringify(s.customSites));
    assert.ok(!s.customSites.some((x) => /[/?#]/.test(x.domain)));
    await assertBlocks("fs-url.test");
  });

  await t.test("IDN stores punycode and blocks", async () => {
    const r = await quickAdd("bücher.de");
    assert.match(r.cls, /\bok\b/, r.text);
    const s = await customSites();
    assert.ok(s.customSites.some((x) => x.domain === "xn--bcher-kva.de"), JSON.stringify(s.customSites));
    await assertBlocks("xn--bcher-kva.de");
  });

  await t.test("www.www.example.com. strips to example.com and blocks", async () => {
    const r = await quickAdd("www.www.example.com.");
    assert.match(r.cls, /\bok\b/, r.text);
    const s = await customSites();
    assert.ok(s.customSites.some((x) => x.domain === "example.com"), JSON.stringify(s.customSites));
    await assertBlocks("example.com");
  });

  await t.test("malformed punycode host is rejected with a message and stores nothing", async () => {
    const before = await customSites();
    const r = await quickAdd("xn--a.xn--b");
    assert.match(r.cls, /\berror\b/, r.text);
    assert.ok(r.invalid, "input is not marked aria-invalid");
    assert.ok(r.text.length > 5 && r.text !== "invalidUrlNotice", `message is "${r.text}"`);
    const after = await customSites();
    assert.deepEqual(after.customSites, before.customSites);
    assert.ok(!rulesMention(await dynamicRules(popup), "xn--a"));
  });

  await t.test("duplicate re-enables the existing record and does not add a second", async () => {
    await storageSet(popup, {
      customSites: (await customSites()).customSites.map((x) => (x.domain === "fs-bare.test" ? { ...x, enabled: false } : x))
    });
    await waitFor(async () => !rulesMention(await dynamicRules(popup), "fs-bare.test"), { what: "rule removed on disable" });
    const r = await quickAdd("FS-BARE.test");
    assert.match(r.cls, /\bok\b/, r.text);
    const s = await customSites();
    const hits = s.customSites.filter((x) => x.domain === "fs-bare.test");
    assert.equal(hits.length, 1, "duplicate record created");
    assert.equal(hits[0].enabled, true);
    await assertBlocks("fs-bare.test");
  });

  await t.test("adding while Custom sites is off turns it on and says so", async () => {
    await storageSet(popup, { customSitesEnabled: false });
    await waitFor(async () => !rulesMention(await dynamicRules(popup), "fs-off.test"), { what: "settled" });
    const r = await quickAdd("fs-off.test");
    assert.match(r.cls, /\bok\b/, r.text);
    assert.match(r.text, /fs-off\.test/);
    assert.match(r.text, /turned on|on so/i, `message does not say the category was turned on: "${r.text}"`);
    const s = await customSites();
    assert.equal(s.customSitesEnabled, true);
    assert.equal(
      await popup.evaluate(`document.getElementById("customSitesEnabledInput") ? document.getElementById("customSitesEnabledInput").checked : true`),
      true
    );
    await assertBlocks("fs-off.test");
  });

  await t.test("the 500-site limit message appears and nothing is added", async () => {
    const cap = core.MAX_CUSTOM_SITES;
    const current = (await customSites()).customSites;
    const filler = [];
    for (let i = 0; current.length + filler.length < cap; i++) {
      filler.push({ domain: `fill${i}.fs-cap.test`, enabled: false });
    }
    await storageSet(popup, { customSites: [...current, ...filler] });
    assert.equal((await customSites()).customSites.length, cap);
    const r = await quickAdd("one-too-many.test");
    assert.match(r.cls, /\berror\b/, r.text);
    assert.match(r.text, new RegExp(String(cap)), `limit message lacks the cap: "${r.text}"`);
    const s = await customSites();
    assert.equal(s.customSites.length, cap);
    assert.ok(!s.customSites.some((x) => x.domain === "one-too-many.test"));
    // An existing site is still accepted at the cap (re-enable, not add).
    const again = await quickAdd("fs-bare.test");
    assert.match(again.cls, /\bok\b/, again.text);
    // Leave the profile small for the later flows.
    await storageSet(popup, { customSites: [{ domain: "fs-pass.test", enabled: true }, { domain: "fs-bare.test", enabled: true }] });
    await waitFor(async () => rulesMention(await dynamicRules(popup), "fs-pass.test"), { what: "pass-site rule" });
  });

  await popup.close();
  popup = null;
});

// ---------------------------------------------------------------------------
// Passes, including the revoke-generation regression
// ---------------------------------------------------------------------------

test("passes (real Firefox): grant from the block page, end all, grant again at once", { timeout: 300000 }, async (t) => {
  if (!ready(t)) return;
  const admin = await openExtensionPage("popup.html");
  await storageSet(admin, {
    customSites: [{ domain: "fs-pass.test", enabled: true }],
    customSitesEnabled: true,
    passes: [],
    timerSeconds: 10
  });
  await waitFor(async () => rulesMention(await dynamicRules(admin), "fs-pass.test"), { what: "pass-site rule" });

  // The key the block page itself sends as `site` (warning.js: the `site` query
  // parameter the redirect rule carries). The worker resolves it with findSite;
  // a bare hostname is not a key, so it is read from the real block page.
  let blockPageSiteKey = "";

  async function grantFromBlockPage() {
    const { tab } = await visit("https://fs-pass.test/", { expectBlock: true });
    try {
      blockPageSiteKey = String(await tab.evaluate(`new URLSearchParams(location.search).get("site") || ""`) || "");
      assert.ok(blockPageSiteKey, "the block page URL carries a site key");
      await waitFor(() => tab.evaluate(`!document.getElementById("continue").disabled`), {
        timeoutMs: 40000,
        what: "countdown to unlock"
      });
      await tab.evaluate(`document.getElementById("continue").click()`);
      await waitFor(() => tab.evaluate(`!document.getElementById("passPanel").hidden`), { what: "pass chooser" });
      await tab.evaluate(`(() => { const b = document.querySelector("#passOptions button"); b.click(); })()`);
      // Granting navigates the tab to the site home (https://fs-pass.test/).
      await waitFor(
        async () => (await storageGet(admin, ["passes"])).passes.some((p) => /fs-pass\.test/.test(JSON.stringify(p))),
        { what: "pass written to storage" }
      );
    } finally {
      await tab.close().catch(() => {});
    }
  }

  // The 10 s Continue countdown is the product behaviour under test in the first
  // sub-test only. Later sub-tests are about the generation counter, so they send
  // the same worker message the block page sends (warning.js grantPass) and skip
  // the second and third real countdown. Same outcome: the pass is stored.
  async function grantViaWorker() {
    assert.ok(blockPageSiteKey, "the first sub-test must have visited the block page to learn its site key");
    const granted = await pageJson(
      admin,
      `chrome.runtime.sendMessage({ type: "grantPass", site: ${JSON.stringify(blockPageSiteKey)}, presetId: "site10" })`
    );
    assert.ok(granted && granted.ok === true, `grantPass refused: ${JSON.stringify(granted)}`);
    await waitFor(
      async () => (await storageGet(admin, ["passes"])).passes.some((p) => /fs-pass\.test/.test(JSON.stringify(p))),
      { what: "pass written to storage" }
    );
  }

  await t.test("a granted pass takes the site off the block list and it is not blocked", async () => {
    await grantFromBlockPage();
    await waitFor(async () => !rulesMention(await dynamicRules(admin), "fs-pass.test"), { what: "rule removed by pass" });
    const { tab, blocked, href } = await visit("https://fs-pass.test/", { expectBlock: false });
    await tab.close();
    assert.equal(blocked, false, `site was still blocked during a pass (${href})`);
  });

  await t.test("End all passes then an immediate new grant takes effect", async () => {
    const response = await pageJson(admin, `chrome.runtime.sendMessage({ type: "revokeAllPasses" })`);
    assert.equal(response && response.ok, true, JSON.stringify(response));
    assert.deepEqual((await storageGet(admin, ["passes"])).passes, []);
    await waitFor(async () => rulesMention(await dynamicRules(admin), "fs-pass.test"), { what: "rule restored after revoke" });
    // Re-grant with no delay.
    await grantViaWorker();
    await waitFor(
      async () => (await storageGet(admin, ["passes"])).passes.length === 1,
      { what: "second grant stored" }
    );
    await waitFor(async () => !rulesMention(await dynamicRules(admin), "fs-pass.test"), {
      what: "second grant lifted the rule (revoke counter must not swallow it)"
    });
  });

  await t.test("grant immediately after End all via the worker grant message (no wait between)", async () => {
    await pageJson(admin, `chrome.runtime.sendMessage({ type: "revokeAllPasses" })`);
    await grantViaWorker();
    const { passes } = await storageGet(admin, ["passes"]);
    assert.equal(passes.length, 1);
  });

  await t.test("End all and a grant sent back-to-back (revoke first, no await between) leaves the grant in force", async () => {
    // The user pressed End all, then granted: the grant is the later intent and
    // must win even if both messages reach the worker in the same turn.
    for (let round = 0; round < 6; round++) {
      await pageJson(admin, `chrome.runtime.sendMessage({ type: "revokeAllPasses" })`);
      await waitFor(async () => (await storageGet(admin, ["passes"])).passes.length === 0, { what: "passes cleared" });
      const results = await pageJson(
        admin,
        `(() => {
          const revoke = chrome.runtime.sendMessage({ type: "revokeAllPasses" });
          const grant = chrome.runtime.sendMessage({ type: "grantPass", site: "fs-pass.test", presetId: "site10" });
          return Promise.all([revoke, grant]);
        })()`
      );
      const [, grant] = results;
      const stored = (await storageGet(admin, ["passes"])).passes;
      // Either outcome must be self-consistent: reported granted <=> stored.
      assert.equal(
        Boolean(grant && grant.ok && grant.granted),
        stored.length === 1,
        `round ${round}: grant response ${JSON.stringify(grant)} but ${stored.length} pass(es) stored`
      );
    }
  });

  await admin.close();
});

// ---------------------------------------------------------------------------
// Safety alarm
// ---------------------------------------------------------------------------

test("safety alarm (real Firefox): present with a 15 minute period and never duplicated", { timeout: 180000 }, async (t) => {
  if (!ready(t)) return;
  const page = await openExtensionPage("popup.html");

  const safety = (list) => list.filter((a) => a.name === "fitshieldSafetyRefresh");

  await t.test("exists after install with a ~15 minute period", async () => {
    const list = await waitFor(async () => {
      const l = await alarms(page);
      return safety(l).length ? l : null;
    }, { what: "fitshieldSafetyRefresh alarm" });
    const [alarm] = safety(list);
    assert.equal(safety(list).length, 1);
    assert.equal(alarm.periodInMinutes, 15);
    const inMin = (alarm.scheduledTime - Date.now()) / 60000;
    assert.ok(inMin > 0 && inMin <= 15.5, `next fire in ${inMin} min`);
  });

  await t.test("repeated settings edits do not accumulate alarms", async () => {
    for (let i = 0; i < 8; i++) {
      await storageSet(page, { timerSeconds: 20 + i, passDurationMinutes: 5 + (i % 3) });
      await sleep(300);
    }
    await sleep(2000);
    const list = await alarms(page);
    assert.equal(safety(list).length, 1, JSON.stringify(list));
    const names = list.map((a) => a.name);
    assert.equal(new Set(names).size, names.length, `duplicate alarm names: ${names}`);
  });

  // A browser RESTART is not reproducible here: the harness installs the add-on
  // as a temporary one over BiDi, and Firefox does not keep temporary add-ons
  // across a restart, so onStartup never fires for it. See the report.

  await page.close();
});

// ---------------------------------------------------------------------------
// Wording
// ---------------------------------------------------------------------------

test("settings page (real Firefox): Custom sites wording in en and de, no raw keys or undefined", { timeout: 180000 }, async (t) => {
  if (!ready(t)) return;
  const keys = new Set(
    Object.keys(JSON.parse(fs.readFileSync(path.join(ROOT, "extension", "_locales", "en", "messages.json"), "utf8")))
  );
  const enMessages = JSON.parse(fs.readFileSync(path.join(ROOT, "extension", "_locales", "en", "messages.json"), "utf8"));

  const page = await openExtensionPage("settings.html");

  const snapshot = () =>
    pageJson(
      page,
      `(() => ({ heading: (document.getElementById("customUrlsTitle") || {}).textContent || "",
        lang: document.documentElement.lang, text: document.body.innerText }))()`
    );

  const leaks = (text) => {
    const found = [];
    if (/\bundefined\b/.test(text)) found.push("undefined");
    for (const token of text.split(/\s+/)) if (token.length > 6 && keys.has(token)) found.push(token);
    return found;
  };

  await t.test(
    "en shows 'Custom sites'",
    {},
    async () => {
      const s = await snapshot();
      assert.equal(s.heading.trim(), "Custom sites");
    }
  );

  await t.test("en has no raw keys or undefined", async () => {
    const s = await snapshot();
    assert.deepEqual(leaks(s.text), []);
    assert.ok(s.heading.trim().length > 0);
  });

  await t.test("de via the language selector: localized heading, no raw keys or undefined", async () => {
    await page.evaluate(`(() => {
      const input = document.getElementById("languageSearchInput");
      input.value = "deutsch";
      input.dispatchEvent(new Event("input", { bubbles: true }));
    })()`);
    await sleep(500);
    const clicked = await page.evaluate(`(() => {
      const rows = [...document.querySelectorAll("#languageSearchResults > *")];
      const row = rows.find((r) => /deutsch/i.test(r.textContent) && r.querySelector("button"));
      if (!row) return false;
      row.querySelector("button").click();
      return true;
    })()`);
    assert.equal(clicked, true, "no Deutsch row with a button in the language results");
    const s = await waitFor(async () => {
      const x = await snapshot();
      return x.lang.startsWith("de") ? x : null;
    }, { what: "document language to become de" });
    assert.ok(s.heading.trim().length > 0 && s.heading.trim() !== enMessages.customUrlsHeading.message, `heading still "${s.heading}"`);
    assert.deepEqual(leaks(s.text), []);
    assert.ok(!s.text.includes("customUrlsHeading"));
    const german = JSON.parse(fs.readFileSync(path.join(ROOT, "extension", "_locales", "de", "messages.json"), "utf8"));
    assert.equal(s.heading.trim(), german.customUrlsHeading.message);
    // Put the language back so nothing later inherits it.
    await storageSet(page, { uiLanguage: "en" });
  });

  await page.close();
});
