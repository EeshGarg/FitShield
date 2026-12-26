"use strict";
/**
 * Independent verification of the block-page provenance work, in a real browser
 * (source-level invariants, preview page, restart, open block pages, rule tokens). One of four files split from test/security-verification.test.js;
 * shared setup is in test/helpers/security-verification-harness.js, and the
 * header there explains the method. Skips (does not fail) when no Chromium is
 * present. Set FS_CHROME to point at a binary.
 */

const { test, assert, fs, os, path, core, waitFor, launch, sleep, until, ROOT, BACKGROUND, BLOCKED_URL, BLOCKED_KEY, BLOCKED_DOMAIN, SECOND_URL, stageOnce, hostileOrigin, extensionId, controlPage, readState, ruleRedirectUrl, waitForRules, brandFromRules, NEGATIVE_MS, settleTo, noBrowser } = require("./helpers/security-verification-harness.js");

test("no external message surface exists at all", () => {
  const manifest = JSON.parse(fs.readFileSync(path.join(ROOT, "extension", "manifest.json"), "utf8"));

  assert.equal(
    manifest.externally_connectable,
    undefined,
    "externally_connectable would let web pages or other extensions message the worker directly"
  );
  assert.ok(
    !/onMessageExternal|onConnectExternal/.test(BACKGROUND),
    "an external message listener bypasses senderSurface entirely"
  );
  assert.ok(
    !/storage\.session\.setAccessLevel/.test(BACKGROUND),
    "raising the session-storage access level would expose the block-page token to untrusted contexts"
  );
});

test("the redirect rules match main_frame and nothing else", () => {
  // Every other resource type is a request a WEBSITE makes and can read the
  // result of. A rule that redirected one would hand the token, which lives in
  // the redirect URL, to the page that asked.
  const rules = [...BACKGROUND.matchAll(/resourceTypes:\s*\[([^\]]*)\]/g)].map((m) => m[1].replace(/\s|"/g, ""));

  assert.ok(rules.length > 0, "no declarativeNetRequest resourceTypes found in background.js");
  rules.forEach((types) => assert.equal(types, "main_frame", `a rule matches ${types}`));
});

test("every message handler has a sender that ships, and the deleted ones have none", () => {
  const senders = new Map();
  const walk = (dir) => {
    fs.readdirSync(dir, { withFileTypes: true }).forEach((entry) => {
      const full = path.join(dir, entry.name);

      if (entry.isDirectory()) {
        walk(full);
      } else if (/\.(js|html)$/.test(entry.name)) {
        const source = fs.readFileSync(full, "utf8");
        const record = (type) => senders.set(type, (senders.get(type) || new Set()).add(entry.name));

        // The three call shapes the product uses: a literal sendMessage, the
        // block page's send() wrapper, and diagnostics' ask() wrapper.
        for (const m of source.matchAll(/sendMessage\(\s*\{[\s\S]{0,240}?type\s*:\s*"([a-zA-Z]+)"/g)) record(m[1]);
        for (const m of source.matchAll(/\bsend\(\s*"([a-zA-Z]+)"/g)) record(m[1]);
        for (const m of source.matchAll(/\bask\(\s*\{\s*type\s*:\s*"([a-zA-Z]+)"/g)) record(m[1]);
      }
    });
  };

  walk(path.join(ROOT, "extension"));
  walk(path.join(ROOT, "android"));

  const table = BACKGROUND.slice(
    BACKGROUND.indexOf("const HANDLERS"),
    BACKGROUND.indexOf("// EVERY message must come from")
  );
  const handled = [...table.matchAll(/^ {2}([a-zA-Z]+):/gm)].map((m) => m[1]);

  assert.ok(handled.length >= 10, `expected the full handler table, found ${handled.length}`);

  const orphans = handled.filter((type) => !senders.has(type));
  assert.deepEqual(orphans, [], `handlers nothing sends:\n  ${orphans.join("\n  ")}`);

  // The two that were removed. A reachable handler with no sender is attack
  // surface with no user, and refreshBlocking rebuilt every rule on demand.
  ["refreshBlocking", "getBlockedSiteInfo"].forEach((gone) => {
    assert.ok(!handled.includes(gone), `"${gone}" is back in the handler table`);
    assert.ok(!senders.has(gone), `something now sends "${gone}"`);
  });
});

test("every state-changing handler is treated as forgeable", () => {
  const table = BACKGROUND.slice(
    BACKGROUND.indexOf("const HANDLERS"),
    BACKGROUND.indexOf("// EVERY message must come from")
  );
  const handled = [...table.matchAll(/^ {2}([a-zA-Z]+):/gm)].map((m) => m[1]);
  const forgeable = new Set(
    [...BACKGROUND.slice(BACKGROUND.indexOf("const WEB_FORGEABLE")).matchAll(/"([a-zA-Z]+)"/g)]
      .slice(0, 32)
      .map((m) => m[1])
  );

  // Anything that is not a plain read has to be inside the provenance gate. The
  // three reads are named explicitly so adding a fourth is a deliberate act.
  const reads = new Set(["getBlockState", "getBlockContext", "getDiagnostics"]);
  const ungated = handled.filter((type) => !reads.has(type) && !forgeable.has(type));

  assert.deepEqual(ungated, [], `state-changing handlers outside WEB_FORGEABLE:\n  ${ungated.join("\n  ")}`);
});

test("retiring repeatWindowMinutes did not change how long repeat history is kept", () => {
  // The key was removed from storage and from the backup payload. What must not
  // have changed is the RETENTION a user experiences, so that is what is
  // measured: a stored value must have no effect, and the effective window must
  // still be the documented hour.
  const now = Date.parse("2026-03-01T12:00:00Z");
  const settings = core.readSettings({ repeatWindowMinutes: 720 }, { now });

  assert.equal(settings.repeatWindowMinutes, core.DEFAULT_REPEAT_WINDOW_MINUTES);
  assert.equal(core.DEFAULT_REPEAT_WINDOW_MINUTES, 60);

  // A row just inside the retention window survives; one just outside does not,
  // and a stored 720 cannot stretch that boundary.
  const retention = core.repeatHistoryRetentionMs(core.DEFAULT_REPEAT_WINDOW_MINUTES);
  // A repeat-history row is an ARRAY of continue timestamps per domain, not a
  // {count, last} record — an earlier draft of this test used the latter shape,
  // which normalizeRepeatHistory correctly discards as malformed, so it failed
  // while reporting that retention had changed. It had not.
  const kept = core.readSettings(
    {
      repeatWindowMinutes: 720,
      repeatHistory: {
        [BLOCKED_DOMAIN]: [now - retention + 60000],
        "old.example": [now - retention - 60000]
      }
    },
    // An options object, not a bare timestamp: readSettings reads `opts.now`
    // and silently falls back to Date.now(), so passing the number directly
    // aged every fixture row out against the real clock.
    { now }
  ).repeatHistory;

  assert.ok(kept[BLOCKED_DOMAIN], "a row inside the retention window was dropped");
  assert.ok(!kept["old.example"], "a stored repeatWindowMinutes stretched retention");
});

test("a preview block page changes no durable state", { concurrency: 1 }, async (t) => {
  if (noBrowser) {
    t.skip(noBrowser);
    return;
  }

  // senderMayRun lets a preview past the token check, and says why:
  //
  //   "The preview is exempt because it records nothing by construction"
  //
  // Construction is the claim under test. Every state-changing message is sent
  // from a REAL preview page — the one surface a website can put the tab on
  // without holding the token — and storage is compared before and after each.
  const shipped = stageOnce("shipped", null);
  const browser = await launch({ extensionDir: shipped });

  try {
    const id = await extensionId(browser, shipped);
    const control = await controlPage(browser, id);
    await waitForRules(control);

    // Give the preview something to destroy, so "nothing changed" is a result
    // and not just an empty profile.
    const tab = await browser.newPage();
    await tab.goto(BLOCKED_URL, 2500);
    await until(async () => (await tab.evaluate("location.href")).includes("warning.html"), {
      what: "a real block page",
      timeoutMs: 15000
    });
    await tab.evaluate(`(async () => chrome.runtime.sendMessage({
      type: "grantPass", site: new URLSearchParams(location.search).get("site"), presetId: "site10"
    }))()`);
    await waitFor(async () => (await readState(control)).passes.length > 0, { timeout: 20000, interval: 100 });
    assert.ok((await readState(control)).passes.length > 0, "the fixture pass was not granted");

    const preview = await browser.newPage();
    await preview.goto(`chrome-extension://${id}/warning.html?site=${BLOCKED_KEY}&preview=1`, 2500);

    // The set is read from the worker's own WEB_FORGEABLE list rather than
    // written down here, so a handler added to it cannot skip this check.
    const forgeable = [
      ...BACKGROUND.slice(BACKGROUND.indexOf("const WEB_FORGEABLE")).matchAll(/"([a-zA-Z]+)"/g)
    ]
      .slice(0, 32)
      .map((match) => match[1]);
    assert.ok(forgeable.length >= 9, `expected the WEB_FORGEABLE list, found ${forgeable.length}`);

    const audited = JSON.parse(
      await preview.evaluate(`(async () => {
        const keys = ["stats", "passes", "pendingAlternatives", "blockedByDomain", "blockedByCategory", "repeatHistory"];
        const snapshot = async () => JSON.stringify(await chrome.storage.local.get(keys));
        const changed = [];

        for (const type of ${JSON.stringify(forgeable)}) {
          const before = await snapshot();
          await chrome.runtime.sendMessage({
            type,
            id: "preview-probe",
            site: ${JSON.stringify(BLOCKED_KEY)},
            presetId: "site10",
            meta: { domain: ${JSON.stringify(BLOCKED_DOMAIN)}, category: "delivery" }
          }).catch(() => {});
          // Negative: a forgeable message from a preview page must change nothing. The reply
          // arrives after the handler, so this only covers a trailing write.
          await new Promise(r => setTimeout(r, 500));

          if ((await snapshot()) !== before) {
            changed.push(type);
          }
        }

        return JSON.stringify(changed);
      })()`)
    );

    assert.deepEqual(
      audited,
      [],
      "a preview block page wrote durable state through these handlers. Both ignore the preview " +
        "flag the worker hands them: `revokeAllPasses: () => revokeAllPasses()` and " +
        "`markAlternativeMade: (message) => markAlternativeMade(message.id)` never receive it, " +
        "so `preview` is honoured by seven of the nine and asserted of all nine. Pass the message " +
        "through and return early on `preview === true`, as recordEvent and grantPass already do"
    );
  } finally {
    await browser.close();
  }
});

test("a browser restart does not lose a real interruption", { concurrency: 1 }, async (t) => {
  if (noBrowser) {
    t.skip(noBrowser);
    return;
  }

  const shipped = stageOnce("shipped", null);
  const profile = fs.mkdtempSync(path.join(os.tmpdir(), "fs-secver-profile-"));
  t.after(() => {
    try {
      fs.rmSync(profile, { recursive: true, force: true });
    } catch (_) {
      /* a temp dir */
    }
  });

  // ---- session one ------------------------------------------------------
  let browser = await launch({ extensionDir: shipped, profileDir: profile });
  let token = "";

  try {
    const id = await extensionId(browser, shipped);
    const control = await controlPage(browser, id);
    await waitForRules(control);

    // A marker with the same lifetime the token is claimed to have. If session
    // storage really is cleared by a restart this cannot come back, and any
    // token found in session storage afterwards must have been re-derived.
    await control.evaluate(`(async () => { await chrome.storage.session.set({ __restartMarker: "one" }); return 1; })()`);

    const tab = await browser.newPage();
    await tab.goto(BLOCKED_URL, 2500);
    await until(async () => (await tab.evaluate("location.href")).includes("warning.html"), {
      what: "the block page",
      timeoutMs: 15000
    });
    token = new URL(await tab.evaluate("location.href")).searchParams.get("k");
    assert.match(token || "", /^[0-9a-f]{32}$/);

    await settleTo(control, (s) => s.interruptions >= 1);
    assert.equal((await readState(control)).interruptions, 1);
  } finally {
    await browser.close();
  }

  // ---- session two, same profile, with the first session's tabs restored ---
  browser = await launch({
    extensionDir: shipped,
    profileDir: profile,
    extraArgs: ["--restore-last-session"]
  });

  try {
    await waitFor(async () => (await browser.cdp.send("Target.getTargets")).targetInfos.some((x) => x.type === "page" && x.url.includes("warning.html")), { timeout: 20000, interval: 100 });

    // The restored block page must not count itself a second time. Chrome brings
    // back the navigation entry AND the tab's session storage, which is what the
    // once-only marker relies on.
    const restored = (await browser.cdp.send("Target.getTargets")).targetInfos.find(
      (target) => target.type === "page" && target.url.includes("warning.html")
    );
    assert.ok(restored, "the block page tab was not restored, so this check proved nothing");

    const { sessionId } = await browser.cdp.send("Target.attachToTarget", {
      targetId: restored.targetId,
      flatten: true
    });
    await browser.cdp.send("Runtime.enable", {}, sessionId);

    // A restored tab is listed before it is loaded: Chrome brings the navigation
    // entry back straight away and only runs the page when it is needed. Asking
    // that target for its state immediately got `undefined` back — no renderer
    // had evaluated anything yet — and the JSON.parse of it failed with
    // '"undefined" is not valid JSON', which describes nothing at all. Activate
    // the tab, then wait for a real answer.
    await browser.cdp.send("Target.activateTarget", { targetId: restored.targetId }).catch(() => {});

    // Chrome 137 removed --load-extension, so an unpacked extension can only be
    // installed after start-up, over CDP. --restore-last-session restores tabs
    // DURING start-up, so a restored tab on the extension's own origin is loaded
    // before that origin exists and lands on chrome-error://chromewebdata. The
    // product is not involved: the browser cannot put this tab back. Say which
    // browser behaviour stopped the check rather than asserting over a page that
    // never loaded — and do NOT skip on any other error page, which would hide
    // a genuine failure to restore.
    const liveDoc = String(
      (
        await browser.cdp.send(
          "Runtime.evaluate",
          { expression: "location.href", returnByValue: true },
          sessionId
        )
      ).result.value || ""
    );

    if (liveDoc.startsWith("chrome-error://")) {
      t.skip(
        "Chrome cannot restore a tab on an extension origin when the extension is " +
          "installed over CDP (Chrome 137+ removed --load-extension): the tab is " +
          "restored before the extension exists. Re-run against a Chromium that " +
          "still honours --load-extension to exercise the restart path."
      );
      return;
    }

    const restoredInfo = JSON.parse(
      await until(
        async () => {
          const result = await browser.cdp.send(
            "Runtime.evaluate",
            {
              expression: `JSON.stringify({
                navType: performance.getEntriesByType("navigation")[0].type,
                counted: Object.keys(sessionStorage),
                href: location.href
              })`,
              returnByValue: true
            },
            sessionId
          );

          // An exception here is a real failure and must not be waited out.
          if (result.exceptionDetails) {
            const described = result.exceptionDetails.exception?.description || "evaluate threw";
            if (!/getEntriesByType|undefined is not an object|Cannot read/.test(described)) {
              throw new Error(`reading the restored tab: ${described}`);
            }
            return null;   // the navigation entry exists, the page has not run yet
          }

          return typeof result.result.value === "string" ? result.result.value : null;
        },
        { what: "the restored block page to run", timeoutMs: 20000 }
      )
    );
    assert.ok(
      restoredInfo.counted.some((key) => key.startsWith("fitshield:counted:")),
      "the restored tab lost its once-only marker"
    );

    const id = await extensionId(browser, shipped);
    const control = await controlPage(browser, id);

    // Session storage really was emptied: the marker is gone.
    const session = JSON.parse(await control.evaluate(`(async () => JSON.stringify(await chrome.storage.session.get(null)))()`));
    assert.equal(session.__restartMarker, undefined, "chrome.storage.session survived a browser restart");

    // ...and yet the token is the same one, because it was adopted from the
    // dynamic rules, which do persist. This is the whole point of the adoption
    // path: without it the block page reached seconds after a restart would
    // carry a token the worker had just invalidated.
    await waitForRules(control);
    assert.equal(
      new URL(await ruleRedirectUrl(control)).searchParams.get("k"),
      token,
      "the token was re-minted instead of adopted from the persisted rules"
    );
    assert.equal(session.blockPageToken, token, "session storage holds a different token from the rules");

    // Negative: the restored page must not count itself again.
    await sleep(NEGATIVE_MS);
    assert.equal((await readState(control)).interruptions, 1, "the restored block page counted itself again");

    // A genuine block AFTER the restart still counts, which is the failure the
    // adoption path exists to prevent.
    const tab = await browser.newPage();
    await tab.goto(SECOND_URL, 2500);
    await until(async () => (await tab.evaluate("location.href")).includes("warning.html"), {
      what: "a block page after the restart",
      timeoutMs: 15000
    });
    assert.equal(new URL(await tab.evaluate("location.href")).searchParams.get("k"), token);

    await settleTo(control, (s) => s.interruptions >= 2);
    const state = await readState(control);
    assert.equal(state.interruptions, 2, "a genuine interruption after a browser restart went uncounted");
    assert.equal(state.byDomain["ubereats.com"], 1, "the brand breakdown missed a post-restart block");
  } finally {
    await browser.close();
  }
});

test("a block page the user still has open never becomes a dead end", { concurrency: 1 }, async (t) => {
  if (noBrowser) {
    t.skip(noBrowser);
    return;
  }

  // The token is adopted from the persisted rules on a cold start, so it
  // normally survives a restart. It does NOT survive a cold start that finds no
  // rules to adopt from, and blocking being switched off is exactly what empties
  // them. A user who pauses FitShield, closes the browser, reopens it and turns
  // FitShield back on has a worker holding a new token and, in a restored tab, a
  // block page holding the old one.
  //
  // That page still renders a countdown and a Continue button. Both are dead:
  // every message it sends is refused, and warning.js answers a refused
  // grantPass by re-enabling the button and showing the generic error hint. The
  // user is looking at a working-looking screen whose only working control is
  // Back. "No dead customer-facing control" is a release condition.
  const shipped = stageOnce("shipped", null);
  const browser = await launch({ extensionDir: shipped });

  try {
    const id = await extensionId(browser, shipped);
    const control = await controlPage(browser, id);
    await waitForRules(control);
    const original = new URL(await ruleRedirectUrl(control)).searchParams.get("k");

    const tab = await browser.newPage();
    await tab.goto(BLOCKED_URL, 2500);
    await until(async () => (await tab.evaluate("location.href")).includes("warning.html"), {
      what: "the block page",
      timeoutMs: 15000
    });
    assert.equal(new URL(await tab.evaluate("location.href")).searchParams.get("k"), original);

    // Reproduce the cold start that finds nothing to adopt: rules emptied by the
    // master switch, session storage gone, worker torn down. This is the state a
    // browser restart leaves behind when FitShield was paused at closing time.
    await control.evaluate(`(async () => { await chrome.storage.local.set({ enabled: false }); return 1; })()`);
    await until(async () => (await ruleRedirectUrl(control)) === "", {
      what: "the rules to be cleared",
      timeoutMs: 20000
    });
    await control.evaluate(`(async () => { await chrome.storage.session.clear(); return 1; })()`);
    for (const worker of (await browser.cdp.send("Target.getTargets")).targetInfos.filter(
      (target) => target.type === "service_worker" && target.url.includes("background.js")
    )) {
      await browser.cdp.send("Target.closeTarget", { targetId: worker.targetId }).catch(() => {});
    }
    await waitFor(async () => !(await browser.cdp.send("Target.getTargets")).targetInfos.some((x) => x.type === "service_worker" && x.url.includes("background.js")), { timeout: 5000, interval: 100 });
    await control.evaluate(`(async () => { await chrome.storage.local.set({ enabled: true }); return 1; })()`);
    await waitForRules(control);

    const rotated = new URL(await ruleRedirectUrl(control)).searchParams.get("k");
    assert.notEqual(rotated, original, "the token did not rotate, so this scenario was not reached");

    // The tab was never touched. This is what the user comes back to.
    assert.equal(
      new URL(await tab.evaluate("location.href")).searchParams.get("k"),
      original,
      "the open block page moved on its own"
    );

    const answer = JSON.parse(
      await tab.evaluate(`(async () => JSON.stringify(await chrome.runtime.sendMessage({
        type: "grantPass", site: new URLSearchParams(location.search).get("site"), presetId: "site10"
      })))()`)
    );

    // This asserted `answer.ok === true` — accept the retired token — and named
    // the alternative itself: "give a stale-but-genuine block page a way
    // forward instead of refusing it". The first option was tried and backed
    // out. Accepting a retired token means REMEMBERING retired tokens, and the
    // only durable place is disk, where "the block-page token never reaches
    // disk, a backup, or the diagnostics page" — asserted two tests above —
    // says it must not go. Two guarantees in this file were in tension and the
    // disk one protects a promise the product makes to its user.
    //
    // So the refusal stands, and what changed is that it is now legible. The
    // worker answers `staleSurface` instead of the flat "not a FitShield
    // surface", which a forgery can never earn: it needs to be one of our own
    // pages, unframed, holding a token, and a hostile page has no token to be
    // stale. warning.js turns that into asking for the site again, which the
    // browser redirects into a fresh block page the user can continue from.
    assert.equal(answer.ok, false, "a retired token must still be refused — it is not remembered anywhere");
    assert.equal(
      answer.reason,
      "staleSurface",
      "the refusal must be distinguishable from a forgery, or the page cannot recover from it: " +
        `got ${JSON.stringify(answer)}`
    );

    const page = fs.readFileSync(path.join(ROOT, "extension", "warning.js"), "utf8");
    assert.match(
      page,
      /reason === "staleSurface"/,
      "warning.js must recognise the stale refusal rather than treating it as a generic failure"
    );
    assert.match(
      page,
      /window\.location\.href = again/,
      "warning.js must ask for the site again, so the browser issues a fresh block page"
    );
  } finally {
    await browser.close();
  }
});

test("a website that opens the block page gets no channel into it", { concurrency: 1 }, async (t) => {
  if (noBrowser) {
    t.skip(noBrowser);
    return;
  }

  // warning.html is web-accessible, so any site can open it and hold a window
  // handle. Everything that crosses that boundary WITHOUT reading the URL is
  // checked here: the opener names the window, so window.name is attacker-
  // controlled input arriving inside our origin; postMessage delivers an
  // attacker-controlled object; and window.opener points back, so anything the
  // block page ever posts would land on the hostile page.
  //
  // None of these is closed by the token — the token gates what the worker
  // ACCEPTS, and these are all ways of talking to the PAGE.
  const hostile = await hostileOrigin();
  t.after(() => hostile.close());

  const shipped = stageOnce("shipped", null);
  const browser = await launch({ extensionDir: shipped });

  try {
    const id = await extensionId(browser, shipped);
    const control = await controlPage(browser, id);
    await waitForRules(control);
    const before = await readState(control);

    const attacker = await browser.newPage();
    await attacker.goto(`${hostile.origin}/evil.html`, 800);

    // userGesture, because the launcher passes no --disable-popup-blocking and a
    // scripted window.open with nothing behind it returns null. A null handle
    // would make every assertion below pass without a window ever existing.
    const result = JSON.parse(
      (
        await attacker.send("Runtime.evaluate", {
          expression: `(async () => {
        const received = [];
        window.addEventListener("message", (event) => received.push(String(event.origin) + " " + JSON.stringify(event.data).slice(0, 200)));

        // The window NAME is chosen by the opener and readable inside the page,
        // so it is attacker-controlled input arriving on our own origin.
        const victim = window.open(
          "chrome-extension://${id}/warning.html?site=${BLOCKED_KEY}",
          JSON.stringify({ k: "forged-token", preview: false, site: ${JSON.stringify(BLOCKED_KEY)} })
        );

        if (!victim) { return JSON.stringify({ opened: false, received }); }
        for (let i = 0; i < 100; i++) { let gone = false; try { void victim.location.href; } catch (e) { gone = true; } if (gone) break; await new Promise(r => setTimeout(r, 50)); }
        await new Promise(r => setTimeout(r, 300));

        // Anything a listener on our origin might act on.
        const posted = [
          { type: "recordInterruption" },
          { type: "grantPass", site: ${JSON.stringify(BLOCKED_KEY)}, presetId: "site10" },
          { type: "revokeAllPasses" },
          { k: "forged-token" }
        ];

        for (const payload of posted) {
          try { victim.postMessage(payload, "*"); } catch (e) { /* nothing to do */ }
        }

        // Negative: the block page must not answer or act on forged messages.
        await new Promise(r => setTimeout(r, 1500));
        try { victim.close(); } catch (e) { /* already gone */ }

        return JSON.stringify({ opened: true, received });
      })()`,
          returnByValue: true,
          awaitPromise: true,
          userGesture: true
        })
      ).result.value
    );

    assert.equal(result.opened, true, "the block page never opened, so nothing was actually attacked");

    // The block page never speaks to whoever opened it. If it ever did, the
    // token is in its own URL and this is where it would go.
    assert.deepEqual(
      result.received,
      [],
      `the block page posted a message back to the site that opened it: ${JSON.stringify(result.received)}`
    );

    // Negative: a forged postMessage must write nothing.
    await sleep(NEGATIVE_MS);
    const after = await readState(control);
    assert.equal(after.interruptions, before.interruptions, "a postMessage into the block page recorded an interruption");
    assert.deepEqual(after.passes, before.passes, "a postMessage into the block page changed the pass list");
    assert.deepEqual(after.byDomain, before.byDomain, "a postMessage into the block page wrote the brand breakdown");
  } finally {
    await browser.close();
  }
});

test("every enforced rule carries the token, however many there are", { concurrency: 1 }, async (t) => {
  if (noBrowser) {
    t.skip(noBrowser);
    return;
  }

  // The catalog moves constantly — thirty brands were removed and 191 records
  // moved between the two lists in the five commits before this was written —
  // and the token lives in the redirect URL of every single rule. Three ways
  // that could quietly break:
  //
  //   a rule minted without the token, so blocks on that brand are refused;
  //   a rule pointing somewhere other than the block page;
  //   the list outgrowing the dynamic-rule ceiling, at which point
  //   updateDynamicRules fails and NOTHING is blocked at all.
  //
  // None of these shows up as an error anywhere a user would see. All three are
  // properties of the whole rule set, so all three are checked over the whole
  // rule set rather than over rule[0], which is what every other check in this
  // file reads.
  const shipped = stageOnce("shipped", null);
  const browser = await launch({ extensionDir: shipped });

  try {
    const id = await extensionId(browser, shipped);
    const control = await controlPage(browser, id);
    await waitForRules(control);

    const survey = JSON.parse(
      await control.evaluate(`(async () => {
        const rules = await chrome.declarativeNetRequest.getDynamicRules();
        const tokens = new Set();
        const bad = { noToken: [], notBlockPage: [], noSite: [], wrongResource: [] };

        for (const rule of rules) {
          let url = null;
          try { url = new URL(rule.action.redirect.url); } catch (_) { url = null; }

          if (!url || !url.pathname.endsWith("/warning.html")) {
            if (bad.notBlockPage.length < 5) bad.notBlockPage.push(String((rule.condition.requestDomains || [])[0]));
            continue;
          }

          const token = url.searchParams.get("k") || "";
          const site = url.searchParams.get("site") || "";

          if (!token && bad.noToken.length < 5) bad.noToken.push(String((rule.condition.requestDomains || [])[0]));
          if (!site && bad.noSite.length < 5) bad.noSite.push(String((rule.condition.requestDomains || [])[0]));
          if (token) tokens.add(token);

          const types = rule.condition.resourceTypes || [];
          if (types.length !== 1 || types[0] !== "main_frame") {
            if (bad.wrongResource.length < 5) bad.wrongResource.push(String((rule.condition.requestDomains || [])[0]) + " " + types.join(","));
          }
        }

        return JSON.stringify({
          count: rules.length,
          distinctTokens: [...tokens].length,
          ceiling: chrome.declarativeNetRequest.MAX_NUMBER_OF_DYNAMIC_RULES || null,
          lastError: (chrome.runtime.lastError && chrome.runtime.lastError.message) || null,
          bad
        });
      })()`)
    );

    assert.ok(survey.count > 100, `only ${survey.count} rules were written — the catalog or the loader is broken`);
    assert.deepEqual(survey.bad.notBlockPage, [], "a rule redirects somewhere other than the block page");
    assert.deepEqual(survey.bad.noToken, [], "a rule was minted without the token — blocks on that brand would be refused");
    assert.deepEqual(survey.bad.noSite, [], "a rule carries no site key, so the block page cannot name the brand");
    assert.deepEqual(survey.bad.wrongResource, [], "a rule matches a resource type a website can read the result of");
    assert.equal(survey.distinctTokens, 1, "the rule set carries more than one token, so some blocks would be refused");

    // Headroom, not just a pass. If the catalog ever crosses the ceiling,
    // updateDynamicRules rejects the whole batch and blocking silently stops.
    if (survey.ceiling) {
      assert.ok(
        survey.count < survey.ceiling,
        `the rule set (${survey.count}) has reached the dynamic-rule ceiling (${survey.ceiling}) — blocking would stop entirely`
      );
    }

    // And the count is genuinely not assumed anywhere: a block still lands on a
    // brand picked from the far end of the list, not the famous ones at the top.
    const brands = await brandFromRules(control, []);
    const last = brands[brands.length - 1];
    const before = await readState(control);
    const tab = await browser.newPage();
    await tab.goto(last.url, 2500);
    await until(async () => (await tab.evaluate("location.href")).includes("warning.html"), {
      what: `a block page for ${last.domain}`,
      timeoutMs: 15000
    });
    await settleTo(control, (s) => s.interruptions >= before.interruptions + 1);

    assert.equal(
      (await readState(control)).interruptions,
      before.interruptions + 1,
      `a genuine block on ${last.domain} was not counted`
    );
  } finally {
    await browser.close();
  }
});
