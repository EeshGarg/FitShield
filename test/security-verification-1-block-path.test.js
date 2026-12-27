"use strict";
/**
 * Independent verification of the block-page provenance work, in a real browser
 * (forged navigation, genuine block, token readability, cold worker). One of four files split from test/security-verification.test.js;
 * shared setup is in test/helpers/security-verification-harness.js, and the
 * header there explains the method. Skips (does not fail) when no Chromium is
 * present. Set FS_CHROME to point at a binary.
 */

const { test, assert, fs, path, build, waitFor, launch, sleep, until, SECOND, THIRD, BLOCKED_URL, BLOCKED_KEY, BLOCKED_DOMAIN, SECOND_URL, THIRD_URL, stageOnce, hostileOrigin, extensionId, controlPage, readState, ruleRedirectUrl, waitForRules, brandFromRules, navigateFromHostile, NEGATIVE_MS, settleTo, pageIdle, noBrowser } = require("./helpers/security-verification-harness.js");

test("a website cannot forge an interruption by navigating the tab to the block page", { concurrency: 1 }, async (t) => {
  if (noBrowser) {
    t.skip(noBrowser);
    return;
  }

  const hostile = await hostileOrigin();
  t.after(() => hostile.close());

  // ---- calibration ------------------------------------------------------
  // Prove the harness can SEE the original attack. This copy has the token
  // dropped from the redirect URL and the provenance check reduced to "yes",
  // which is the code as it stood before the fix. If the counters do not move
  // here, every assertion below is worthless.
  const vulnerable = stageOnce("vulnerable", null);
  const bgPath = path.join(vulnerable, "background.js");
  const patched = fs
    .readFileSync(bgPath, "utf8")
    .replace(
      'return surface.token !== "" && surface.token === (await ensureBlockPageToken());',
      "return true;"
    );
  assert.notEqual(patched, fs.readFileSync(bgPath, "utf8"), "could not un-gate the package for calibration");
  fs.writeFileSync(bgPath, patched);

  let browser = await launch({ extensionDir: vulnerable });

  try {
    const id = await extensionId(browser, vulnerable);
    const control = await controlPage(browser, id);
    const before = await readState(control);
    const attacker = await browser.newPage();

    for (let i = 0; i < 4; i++) {
      await navigateFromHostile(attacker, hostile, `chrome-extension://${id}/warning.html?site=${BLOCKED_KEY}`);
      // Positive control: the page records its block AFTER it loads, and the next
      // forged navigation replaces this page in the same tab. Moving on before the
      // count lands abandons it, so wait for each count (this build is un-gated, so
      // it must arrive) before forging the next.
      await waitFor(async () => (await readState(control)).interruptions >= before.interruptions + i + 1, { timeout: 20000, interval: 100 });
    }

    await settleTo(control, (s) => s.interruptions >= before.interruptions + 4);
    const after = await readState(control);

    assert.equal(
      after.interruptions,
      before.interruptions + 4,
      "the un-gated build did not record the forged navigations, so this test cannot detect the bug it exists for"
    );
    assert.equal(after.byDomain[BLOCKED_DOMAIN], 4, "the un-gated build did not write the forged brand");
  } finally {
    await browser.close();
  }

  // ---- the shipped package ---------------------------------------------
  const shipped = stageOnce("shipped", null);
  browser = await launch({ extensionDir: shipped });

  try {
    const id = await extensionId(browser, shipped);
    const control = await controlPage(browser, id);
    await waitForRules(control);
    const before = await readState(control);
    const attacker = await browser.newPage();

    const forgeries = [
      `chrome-extension://${id}/warning.html?site=${BLOCKED_KEY}`,
      `chrome-extension://${id}/warning.html?site=${BLOCKED_KEY}&k=`,
      `chrome-extension://${id}/warning.html?site=${BLOCKED_KEY}&k=${"a".repeat(32)}`,
      `chrome-extension://${id}/warning.html?site=${BLOCKED_KEY}&k=0`,
      // The preview exemption: preview is the one way past the token check, so
      // it must record nothing at all.
      `chrome-extension://${id}/warning.html?site=${BLOCKED_KEY}&preview=1`,
      `chrome-extension://${id}/warning.html?site=${BLOCKED_KEY}&preview=1&k=${"b".repeat(32)}`
    ];

    for (const forged of forgeries) {
      const landed = await navigateFromHostile(attacker, hostile, forged);
      assert.ok(landed.startsWith(`chrome-extension://${id}/warning.html`), `the navigation did not reach the block page: ${landed}`);
    }

    // A hidden iframe is the silent half of the same hole.
    await attacker.goto(`${hostile.origin}/evil.html`, 400);
    await attacker.evaluate(`(async () => {
      const f = document.createElement("iframe");
      f.style.width = "1px"; f.style.height = "1px";
      f.src = "chrome-extension://${id}/warning.html?site=${BLOCKED_KEY}";
      document.body.appendChild(f);
      await new Promise(r => { f.onload = r; setTimeout(r, 2500); });
      return 1;
    })()`);

    // Negative: nothing may be written. NEGATIVE_MS is the shortest window that still
    // outlasts the queued storage write a forged navigation would trigger.
    await sleep(NEGATIVE_MS);
    const after = await readState(control);

    assert.equal(after.interruptions, before.interruptions, "a forged navigation moved the interruption counter");
    assert.deepEqual(after.byDomain, before.byDomain, "a forged navigation wrote the brand breakdown");
    assert.deepEqual(after.passes, before.passes, "a forged navigation changed the pass list");
    assert.equal(after.passesUsed, before.passesUsed, "a forged navigation moved the pass counter");
  } finally {
    await browser.close();
  }
});

test("a genuine block still redirects, renders, and counts exactly once", { concurrency: 1 }, async (t) => {
  if (noBrowser) {
    t.skip(noBrowser);
    return;
  }

  const shipped = stageOnce("shipped", null);
  const browser = await launch({ extensionDir: shipped });

  try {
    const id = await extensionId(browser, shipped);
    const control = await controlPage(browser, id);
    await waitForRules(control);

    // 1. The redirect happens, and it carries a token the rules minted.
    const tab = await browser.newPage();
    await tab.goto(BLOCKED_URL, 2500);
    await until(async () => (await tab.evaluate("location.href")).includes("warning.html"), {
      what: "the block page",
      timeoutMs: 15000
    });
    const blockUrl = await tab.evaluate("location.href");
    const token = new URL(blockUrl).searchParams.get("k");

    assert.match(token || "", /^[0-9a-f]{32}$/, `the block page carries no 128-bit token: ${blockUrl}`);
    assert.equal(new URL(blockUrl).searchParams.get("site"), BLOCKED_KEY);

    // 2. It renders. A block page that counts but shows nothing is worse than
    //    one that does neither.
    const rendered = JSON.parse(
      await tab.evaluate(`JSON.stringify({
        title: document.title,
        text: document.body.innerText.replace(/\\s+/g, " ").trim().length,
        timer: (document.getElementById("timer") || {}).textContent || "",
        hasContinue: !!document.getElementById("continue"),
        hasBack: !!document.getElementById("back"),
        sheets: document.styleSheets.length
      })`)
    );
    assert.ok(rendered.text > 100, `the block page rendered almost nothing (${rendered.text} chars)`);
    assert.ok(rendered.hasContinue && rendered.hasBack, "the block page is missing its exits");
    assert.match(rendered.timer, /\d/, "the countdown did not render");
    assert.ok(rendered.sheets > 0, "no stylesheet applied — the CSP may be blocking styles");

    await settleTo(control, (s) => s.interruptions >= 1);
    let state = await readState(control);
    assert.equal(state.interruptions, 1, "a genuine block did not count exactly once");
    assert.equal(state.byDomain[BLOCKED_DOMAIN], 1, "the brand breakdown missed a genuine block");
    assert.equal(state.byCategory.delivery, 1, "the category breakdown missed a genuine block");

    // 3. Reloading the block page is the same interruption, not a new one.
    for (let i = 0; i < 3; i++) {
      await tab.send("Page.reload", {});
      await sleep(300);
      await pageIdle(tab);
    }
    // Negative: reloads must not add a count.
    await sleep(NEGATIVE_MS);
    state = await readState(control);
    assert.equal(state.interruptions, 1, "reloading the block page inflated the count");
    assert.equal(state.byDomain[BLOCKED_DOMAIN], 1, "reloading the block page inflated the brand breakdown");

    // 4. Going back and forward is the same interruption too.
    const history = await tab.send("Page.getNavigationHistory");
    const blockEntry = history.entries.find((entry) => entry.url.includes("warning.html"));
    await tab.send("Page.navigateToHistoryEntry", { entryId: history.entries[0].id }).catch(() => {});
    await sleep(300);
    await pageIdle(tab);
    if (blockEntry) {
      await tab.send("Page.navigateToHistoryEntry", { entryId: blockEntry.id });
      await sleep(300);
      await pageIdle(tab);
    }
    // Negative: going back and forward must not add a count.
    await sleep(NEGATIVE_MS);
    assert.equal((await readState(control)).interruptions, 1, "back/forward to the block page inflated the count");

    // 5. A second tab on the same brand IS a second interruption.
    const second = await browser.newPage();
    await second.goto(BLOCKED_URL, 2500);
    await until(async () => (await second.evaluate("location.href")).includes("warning.html"), {
      what: "a second block page",
      timeoutMs: 15000
    });
    await settleTo(control, (s) => s.interruptions >= 2);
    assert.equal((await readState(control)).interruptions, 2, "a second tab was not counted");

    // 6. Two tabs blocked at the same instant: both count, both get the token.
    const a = await browser.newPage();
    const b = await browser.newPage();
    await Promise.all([
      a.send("Page.navigate", { url: SECOND_URL }),
      b.send("Page.navigate", { url: THIRD_URL })
    ]);
    await until(
      async () =>
        (await a.evaluate("location.href")).includes("warning.html") &&
        (await b.evaluate("location.href")).includes("warning.html"),
      { what: "two simultaneous block pages", timeoutMs: 20000 }
    );
    assert.equal(new URL(await a.evaluate("location.href")).searchParams.get("k"), token);
    assert.equal(new URL(await b.evaluate("location.href")).searchParams.get("k"), token);
    // The count is written after the page loads; every step below closes a tab, and
    // a tab closed before its page recorded loses that count. So each step waits for
    // its own count (positive), never a fixed sleep.
    const counted = (n) => waitFor(async () => (await readState(control)).interruptions >= n, { timeout: 20000, interval: 100 });
    await counted(4);

    // 7. A tab that is never brought to the front still counts.
    const { targetId } = await browser.cdp.send("Target.createTarget", { url: BLOCKED_URL, background: true });
    await waitFor(async () => (await browser.cdp.send("Target.getTargets")).targetInfos.some((x) => x.targetId === targetId && x.url.includes("warning.html")), { timeout: 15000, interval: 100 });
    await counted(5);
    await browser.cdp.send("Target.closeTarget", { targetId }).catch(() => {});

    // 8. A second window is not a second browser. The brand comes from the rule
    //    set rather than from memory, so this navigation is guaranteed to be
    //    intercepted rather than sent to the internet.
    const [fourth] = await brandFromRules(control, [BLOCKED_DOMAIN, SECOND.domain, THIRD.domain]);
    const { targetId: windowTarget } = await browser.cdp.send("Target.createTarget", {
      url: fourth.url,
      newWindow: true
    });
    await waitFor(async () => (await browser.cdp.send("Target.getTargets")).targetInfos.some((x) => x.targetId === windowTarget && x.url.includes("warning.html")), { timeout: 15000, interval: 100 });
    await counted(6);
    await browser.cdp.send("Target.closeTarget", { targetId: windowTarget }).catch(() => {});

    // The service worker writes the counters AFTER the navigation completes, so
    // a fixed settle races it: under load this failed with the total already at
    // 6 while the per-brand breakdown was still one behind — the write had
    // happened, the test just looked too early.
    //
    // The assertions are unchanged and still exact. Only the waiting is: poll
    // for the state the test demands, and if it never arrives, fall through and
    // let the same assertions fail with the same message. Loosening the numbers
    // would have hidden a real regression; waiting for them does not.
    await until(
      async () => {
        state = await readState(control);
        return state.interruptions === 6 && state.byDomain[BLOCKED_DOMAIN] === 3;
      },
      { what: "six interruptions and their brand breakdown to settle", timeoutMs: 20000 }
    ).catch(() => { /* fall through to the assertions below for a real message */ });

    assert.equal(state.interruptions, 6, `expected 6 real interruptions, got ${state.interruptions}`);
    assert.equal(state.byDomain[BLOCKED_DOMAIN], 3, "the brand breakdown lost a genuine block");
    assert.equal(state.byDomain[fourth.domain], 1, `the block in a second window was not recorded for ${fourth.domain}`);

    // 9. And the user can still leave. grantPass is the forward exit and it must
    //    answer a real block page with a destination.
    const granted = JSON.parse(
      await a.evaluate(`(async () => JSON.stringify(await chrome.runtime.sendMessage({
        type: "grantPass",
        site: new URLSearchParams(location.search).get("site"),
        presetId: "site10"
      })))()`)
    );
    assert.equal(granted.ok, true, `a real block page could not grant a pass: ${JSON.stringify(granted)}`);
    assert.equal(granted.granted, true);
    assert.match(String(granted.destination), /^https?:\/\//, "the pass granted no destination to continue to");
  } finally {
    await browser.close();
  }
});

test("the block-page token is not readable from a website", { concurrency: 1 }, async (t) => {
  if (noBrowser) {
    t.skip(noBrowser);
    return;
  }

  const hostile = await hostileOrigin();
  t.after(() => hostile.close());

  const shipped = stageOnce("shipped", null);
  const browser = await launch({ extensionDir: shipped });

  try {
    const id = await extensionId(browser, shipped);
    const control = await controlPage(browser, id);
    await waitForRules(control);

    const attacker = await browser.newPage();
    await attacker.goto(`${hostile.origin}/evil.html`, 600);

    // 1. A window handle onto the block page. Every cross-origin accessor that
    //    could carry the URL must throw.
    //
    //    userGesture, and the `opened` check below, are both load-bearing. The
    //    launcher passes no --disable-popup-blocking, so a scripted window.open
    //    with no gesture behind it returns null — and then every probe below
    //    throws a TypeError on null and the whole check passes without a window
    //    ever having existed. Prove the popup opened before believing what it
    //    refuses to answer.
    const handle = JSON.parse(
      (
        await attacker.send("Runtime.evaluate", {
          expression: `(async () => {
        const w = window.open(${JSON.stringify(BLOCKED_URL)}, "victim");
        const out = { opened: !!w };
        if (!w) { return JSON.stringify(out); }
        // Positive: the opened window is cross-origin (reads throw) once it has navigated to the block page.
        for (let i = 0; i < 100; i++) { let gone = false; try { void w.location.href; } catch (e) { gone = true; } if (gone) break; await new Promise(r => setTimeout(r, 50)); }
        await new Promise(r => setTimeout(r, 300));
        const probe = (name, fn) => { try { out[name] = String(fn()); } catch (e) { out[name] = "THREW:" + e.name; } };
        probe("href", () => w.location.href);
        probe("search", () => w.location.search);
        probe("name", () => w.name);
        probe("historyLength", () => w.history.length);
        probe("performance", () => w.performance.getEntriesByType("navigation")[0].name);
        probe("document", () => w.document.URL);
        out.closedAlready = w.closed;
        try { w.close(); } catch (e) { /* already closed */ }
        return JSON.stringify(out);
      })()`,
          returnByValue: true,
          awaitPromise: true,
          userGesture: true
        })
      ).result.value
    );

    assert.equal(handle.opened, true, "the popup never opened, so the accessors below prove nothing");
    assert.equal(handle.closedAlready, false, "the popup was closed before it could be probed");

    const { opened, closedAlready, ...accessors } = handle;
    assert.ok(Object.keys(accessors).length >= 6, "the cross-origin accessors were not all probed");

    Object.entries(accessors).forEach(([channel, value]) => {
      // A SecurityError is the browser refusing. A TypeError would mean the
      // handle was empty, which is a broken measurement, not a defence.
      assert.ok(
        value === "THREW:SecurityError" || value === "THREW:DOMException",
        `window.${channel} answered "${value}" instead of refusing a cross-origin read`
      );
    });

    // 2. The block page is a web-accessible resource, so a website may be able
    //    to read the FILE. The token must not be anywhere in it.
    const body = await attacker.evaluate(`(async () => {
      try { const r = await fetch("chrome-extension://${id}/warning.html"); return await r.text(); }
      catch (e) { return ""; }
    })()`);
    assert.ok(!/[?&]k=[0-9a-f]{8}/.test(String(body)), "the block page source carries a token");

    // 3. No request a WEBSITE makes may be redirected to the block page: the
    //    redirect URL is where the token lives, and a page can read the final
    //    URL of its own subresource fetches.
    const subresources = JSON.parse(
      await attacker.evaluate(`(async () => {
        const out = {};
        for (const mode of ["cors", "no-cors"]) {
          try { const r = await fetch(${JSON.stringify(BLOCKED_URL)}, { mode }); out["fetch:" + mode] = r.url || r.type; }
          catch (e) { out["fetch:" + mode] = "failed"; }
        }
        await new Promise(done => {
          const i = new Image();
          i.onload = () => { out.img = i.currentSrc; done(); };
          i.onerror = () => { out.img = "failed"; done(); };
          i.src = ${JSON.stringify(BLOCKED_URL)} + "favicon.ico";
          setTimeout(() => { if (!out.img) { out.img = "timeout"; done(); } }, 4000);
        });
        return JSON.stringify(out);
      })()`)
    );

    Object.entries(subresources).forEach(([channel, value]) => {
      assert.ok(
        !String(value).includes("chrome-extension://"),
        `a ${channel} request to a blocked domain was redirected to the extension: ${value}`
      );
    });

    // 4. The destination the block page sends the user to must not receive the
    //    token, by Referer header or by document.referrer.
    const tab = await browser.newPage();
    await tab.goto(BLOCKED_URL, 2500);
    await until(async () => (await tab.evaluate("location.href")).includes("warning.html"), {
      what: "the block page",
      timeoutMs: 15000
    });
    const token = new URL(await tab.evaluate("location.href")).searchParams.get("k");
    hostile.requests.length = 0;
    await tab.evaluate(`window.location.href = ${JSON.stringify(`${hostile.origin}/evil-landing.html`)}`);
    await waitFor(async () => { try { return String(await tab.evaluate("location.href")).startsWith(hostile.origin); } catch (e) { return false; } }, { timeout: 10000, interval: 50 });

    const referrer = await tab.evaluate("document.referrer");
    assert.ok(!String(referrer).includes(token), `document.referrer leaked the token: ${referrer}`);
    hostile.requests.forEach((request) => {
      assert.ok(!String(request.referer || "").includes(token), `the Referer header leaked the token: ${request.referer}`);
    });
  } finally {
    await browser.close();
  }
});

test("a cold worker with no session storage adopts the token from the persisted rules", { concurrency: 1 }, async (t) => {
  if (noBrowser) {
    t.skip(noBrowser);
    return;
  }

  // The same state a browser restart produces — empty session storage, a torn
  // down worker, dynamic rules intact — reached without a restart, so the
  // adoption branch is exercised directly rather than inferred.
  const shipped = stageOnce("shipped", null);
  const browser = await launch({ extensionDir: shipped });

  try {
    const id = await extensionId(browser, shipped);
    const control = await controlPage(browser, id);
    await waitForRules(control);
    const token = new URL(await ruleRedirectUrl(control)).searchParams.get("k");

    await control.evaluate(`(async () => { await chrome.storage.session.clear(); return 1; })()`);
    const workers = (await browser.cdp.send("Target.getTargets")).targetInfos.filter(
      (target) => target.type === "service_worker" && target.url.includes("background.js")
    );
    assert.ok(workers.length > 0, "the service worker was not running, so tearing it down proved nothing");
    for (const worker of workers) {
      await browser.cdp.send("Target.closeTarget", { targetId: worker.targetId }).catch(() => {});
    }
    await waitFor(async () => !(await browser.cdp.send("Target.getTargets")).targetInfos.some((x) => x.type === "service_worker" && x.url.includes("background.js")), { timeout: 5000, interval: 100 });

    assert.deepEqual(
      JSON.parse(await control.evaluate(`(async () => JSON.stringify(await chrome.storage.session.get(null)))()`)),
      {},
      "session storage did not clear"
    );

    const before = await readState(control);
    const tab = await browser.newPage();
    await tab.goto(THIRD_URL, 2500);
    await until(async () => (await tab.evaluate("location.href")).includes("warning.html"), {
      what: "a block page from a cold worker",
      timeoutMs: 20000
    });
    assert.equal(
      new URL(await tab.evaluate("location.href")).searchParams.get("k"),
      token,
      "the cold worker did not adopt the token in the rules"
    );

    await settleTo(control, (s) => s.interruptions >= before.interruptions + 1);
    assert.equal(
      (await readState(control)).interruptions,
      before.interruptions + 1,
      "a block reached by a cold worker went uncounted"
    );
  } finally {
    await browser.close();
  }
});
