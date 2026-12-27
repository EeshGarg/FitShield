const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const http = require("node:http");
const { spawn } = require("node:child_process");

const build = require("../../build.js");
const core = require("../../extension/fitshield-core.js");
const { waitFor } = require("./wait-for.js");
const { launch, browserSkipReason, unpackedExtensionId, sleep, until } = require("../../tools/lib/cdp.js");

const ROOT = path.join(__dirname, "..", "..");
const BACKGROUND = fs.readFileSync(path.join(ROOT, "extension", "background.js"), "utf8");

// ---------------------------------------------------------------------------
// The brands this file drives
// ---------------------------------------------------------------------------
//
// Read from the shipped list rather than written down, because the catalog moves
// underneath this file: thirty brands were removed and 191 records moved between
// the two lists in the commits immediately before this was written.
//
// An earlier draft hard-coded `https://deliveroo.com/` as a fourth brand. That
// domain is in NEITHER shipped list — only the country sites are (deliveroo.ae,
// deliveroo.co.uk, ...) — so the navigation was not redirected by any rule. It
// left the machine, reached the public internet, and the "block" that was
// counted came back from Deliveroo's own redirect to a country domain that IS
// listed. The assertion passed for a reason that had nothing to do with
// FitShield, and it would have failed on any machine without a network. A test
// for a product whose whole claim is that nothing leaves the machine may not
// itself depend on the internet.
const DELIVERY_ENTRIES = JSON.parse(
  fs.readFileSync(path.join(ROOT, "extension", "blocklists", "delivery.json"), "utf8")
).entries;

// Mirrors domainToKey(domain, type) in background.js, trimming included — the
// worker resolves a site by this exact string, so a near-miss reads as "Unknown
// site." rather than as a wrong key.
const slug = (value) =>
  String(value || "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "");
const siteKeyFor = (domain, type) => `${slug(type)}-${slug(domain)}`;

function deliveryBrand(domain) {
  const entry = DELIVERY_ENTRIES.find((candidate) => candidate.domain === domain);

  if (!entry || entry.enabled === false) {
    throw new Error(
      `${domain} is no longer an enabled entry in extension/blocklists/delivery.json. ` +
        "Pick another brand from that file rather than navigating to a domain the extension does not block."
    );
  }

  return { domain, key: siteKeyFor(domain, entry.type || "delivery"), url: `https://${domain}/` };
}

const BRAND = deliveryBrand("doordash.com");
const SECOND = deliveryBrand("ubereats.com");
const THIRD = deliveryBrand("grubhub.com");

const BLOCKED_URL = BRAND.url;
const BLOCKED_KEY = BRAND.key;
const BLOCKED_DOMAIN = BRAND.domain;
const SECOND_URL = SECOND.url;
const THIRD_URL = THIRD.url;

// ---------------------------------------------------------------------------
// Staging
// ---------------------------------------------------------------------------

// Built from source rather than read from dist/chrome: dist may be stale, may be
// mid-rebuild by another process, and is not what a reviewer changed.
function stagePackage(mutateManifest) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "fs-secver-"));
  build.copyInto(dir);
  const base = JSON.parse(fs.readFileSync(path.join(ROOT, "extension", "manifest.json"), "utf8"));
  const manifest = build.chromeManifest(base);

  if (mutateManifest) {
    mutateManifest(manifest);
  }

  fs.writeFileSync(path.join(dir, "manifest.json"), JSON.stringify(manifest, null, 2) + "\n");
  return dir;
}

const staged = [];

function stageOnce(key, mutate) {
  const found = staged.find((entry) => entry.key === key);

  if (found) {
    return found.dir;
  }

  const dir = stagePackage(mutate);
  staged.push({ key, dir });
  return dir;
}

test.after(() => {
  staged.forEach(({ dir }) => {
    try {
      fs.rmSync(dir, { recursive: true, force: true });
    } catch (_) {
      /* a temp dir; Windows sometimes holds it briefly */
    }
  });
});

// ---------------------------------------------------------------------------
// A genuinely hostile web origin
// ---------------------------------------------------------------------------

// chrome-extension:// pages cannot be attacked from another chrome-extension://
// page, and a data: or file: URL is not a web origin either. A real HTTP server
// on the loopback interface is the only way to hold a page that is, from the
// browser's point of view, an ordinary website. It also records every request it
// receives, which is how "no remote resource loaded" is proven rather than
// assumed.
function hostileOrigin() {
  const requests = [];
  const server = http.createServer((req, res) => {
    requests.push({ url: req.url, referer: req.headers.referer || null });

    if (req.url.startsWith("/evil")) {
      res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
      res.end("<!doctype html><title>hostile</title><body>hostile</body>");
      return;
    }

    res.writeHead(200, { "content-type": "application/octet-stream" });
    res.end("payload");
  });

  return new Promise((resolve) => {
    server.listen(0, "127.0.0.1", () =>
      resolve({
        requests,
        origin: `http://127.0.0.1:${server.address().port}`,
        close: () => new Promise((done) => server.close(done))
      })
    );
  });
}

// ---------------------------------------------------------------------------
// Browser helpers
// ---------------------------------------------------------------------------

// resolveExtensionId in tools/lib/cdp.js probes each candidate id once with a
// fixed settle and returns null when the page was merely slow, which turns into
// a confusing failure several steps later. Ask the page for its own runtime id
// instead, and retry.
async function extensionId(browser, dir) {
  const candidates = unpackedExtensionId(dir);
  const page = await browser.newPage();

  try {
    for (let attempt = 0; attempt < 4; attempt++) {
      for (const id of candidates) {
        await page.goto(`chrome-extension://${id}/popup.html`, 600 + attempt * 400);
        const seen = await page
          .evaluate(`(typeof chrome !== "undefined" && chrome.runtime && chrome.runtime.id) || ""`)
          .catch(() => "");

        if (seen === id) {
          return id;
        }
      }
    }
  } finally {
    await page.close();
  }

  throw new Error(`could not resolve the extension id for ${dir}`);
}

// A page on the extension's own origin, used to read storage and to speak to the
// worker. Not the block page: this one is never the subject of a test.
async function controlPage(browser, id) {
  const page = await browser.newPage();
  await until(
    async () => {
      await page.goto(`chrome-extension://${id}/popup.html`, 600);
      return page.evaluate(`!!(typeof chrome !== "undefined" && chrome.storage && chrome.storage.local)`).catch(() => false);
    },
    { what: "an extension page", timeoutMs: 25000 }
  );
  return page;
}

const STATE_KEYS = ["stats", "blockedByDomain", "blockedByCategory", "passes"];

async function readState(control) {
  const raw = await control.evaluate(
    `(async () => JSON.stringify(await chrome.storage.local.get(${JSON.stringify(STATE_KEYS)})))()`
  );
  const parsed = JSON.parse(raw);
  return {
    interruptions: parsed.stats.totals.interruptions,
    passesUsed: parsed.stats.totals.passesUsed,
    byDomain: parsed.blockedByDomain || {},
    byCategory: parsed.blockedByCategory || {},
    passes: parsed.passes || []
  };
}

const ruleRedirectUrl = (control) =>
  control.evaluate(
    `(async () => { const r = await chrome.declarativeNetRequest.getDynamicRules(); return r.length ? r[0].action.redirect.url : ""; })()`
  );

// Blocking is built asynchronously on first wake. Nothing may be asserted about
// a block before the rules exist, or the test measures the wake-up race instead
// of the thing under test.
const waitForRules = (control) =>
  until(async () => (await ruleRedirectUrl(control)).includes("warning.html"), {
    what: "the blocking rules to be written",
    timeoutMs: 25000
  });

/**
 * A brand taken from the rules the worker ACTUALLY wrote, skipping any the
 * caller is already using.
 *
 * Nothing in the token path depends on how many rules there are or on which
 * brands are in them, and this is how that is kept true: the extra targets these
 * tests need are whatever the enforced rule set happens to contain today, so a
 * catalog change cannot quietly move what is being measured. It also guarantees
 * the navigation is intercepted before it reaches the network, which a
 * hand-written domain does not.
 */
async function brandFromRules(control, exclude = []) {
  const skip = new Set(exclude);
  const found = JSON.parse(
    await control.evaluate(`(async () => {
      const rules = await chrome.declarativeNetRequest.getDynamicRules();
      const skip = new Set(${JSON.stringify([...skip])});
      const out = [];

      for (const rule of rules) {
        const host = (((rule.condition || {}).requestDomains) || []).find((d) => !d.endsWith(".")) || "";
        let key = "";
        try { key = new URL(rule.action.redirect.url).searchParams.get("site") || ""; } catch (_) { key = ""; }

        // An apex host only: a rule whose filter carries a path or a wildcard is
        // not something a plain https://host/ navigation would hit.
        if (host && key && /^[a-z0-9.-]+$/.test(host) && !skip.has(host) && !out.some((s) => s.key === key)) {
          out.push({ domain: host, key });
        }

        if (out.length >= 8) break;
      }

      return JSON.stringify(out);
    })()`)
  );

  assert.ok(found.length > 0, "the enforced rule set offered no usable brand");
  return found.map((brand) => ({ ...brand, url: `https://${brand.domain}/` }));
}

// Drive a top-level navigation FROM the hostile page, which is what a website
// can actually do, and report where the tab ended up.
async function navigateFromHostile(page, hostile, target) {
  await page.goto(`${hostile.origin}/evil.html`, 400);
  await page.evaluate(`location.href = ${JSON.stringify(target)}`);
  // Positive: the tab leaves evil.html when the navigation lands. A navigation the
  // extension refuses never leaves it, so that case runs to the cap (a negative wait).
  await waitFor(async () => !String(await page.evaluate("location.href")).includes("/evil.html"), { timeout: 1600, interval: 50 });
  return page.evaluate("location.href");
}

// Storage writes are queued behind rule rebuilds that touch thousands of rules,
// so "nothing happened" has to be given long enough to have happened.
const SETTLE_MS = 2500;

// Fixed sleeps were replaced by polls on the state each one waited for. Two
// windows remain, both for proving something does NOT happen:
//  - NEGATIVE_MS: how long "nothing was written" must hold before it counts. It is
//    the shortest window that still outlasts the queued storage write the
//    forbidden action would have caused.
//  - OVERCOUNT_MS: after a count reaches its expected value, how long to watch for
//    an extra write (the exact-once assertions stay exact).
const NEGATIVE_MS = 1500;
const OVERCOUNT_MS = 500;

// Poll the worker's counters until `ok(state)` holds, then watch briefly for an
// overcount. On timeout it falls through, and the caller's own assertions fail with
// their own message about the behaviour that went wrong.
async function settleTo(control, ok) {
  await waitFor(async () => ok(await readState(control)), { timeout: 20000, interval: 100 });
  await sleep(OVERCOUNT_MS);
}

// A reload or history navigation has finished once the document reports complete.
async function pageIdle(tab) {
  await waitFor(async () => {
    try { return (await tab.evaluate("document.readyState")) === "complete"; } catch (e) { return false; }
  }, { timeout: 15000, interval: 50 });
}

// The pass list has stopped changing: three identical reads in a row.
async function quiet(control) {
  let last = null;
  let same = 0;
  await waitFor(async () => {
    const now = JSON.stringify((await readState(control)).passes);
    same = now === last ? same + 1 : 0;
    last = now;
    return same >= 3;
  }, { timeout: 20000, interval: 150 });
}

const noBrowser = browserSkipReason();

module.exports = {
  test, assert, fs, os, path, http, spawn, build, core, waitFor, launch, browserSkipReason, unpackedExtensionId, sleep, until, ROOT, BACKGROUND, DELIVERY_ENTRIES, BRAND, SECOND, THIRD, BLOCKED_URL, BLOCKED_KEY, BLOCKED_DOMAIN, SECOND_URL, THIRD_URL, stagePackage, stageOnce, hostileOrigin, extensionId, controlPage, STATE_KEYS, readState, ruleRedirectUrl, waitForRules, brandFromRules, navigateFromHostile, SETTLE_MS, NEGATIVE_MS, OVERCOUNT_MS, settleTo, pageIdle, quiet, noBrowser, slug, siteKeyFor, deliveryBrand
};
