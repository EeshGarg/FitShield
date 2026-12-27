"use strict";
/**
 * Independent verification of the block-page provenance work, in a real browser
 * (token on disk, bearer credential, concurrent and bulk passes). One of four files split from test/security-verification.test.js;
 * shared setup is in test/helpers/security-verification-harness.js, and the
 * header there explains the method. Skips (does not fail) when no Chromium is
 * present. Set FS_CHROME to point at a binary.
 */

const { test, assert, path, build, waitFor, launch, sleep, until, SECOND, BLOCKED_URL, BLOCKED_KEY, BLOCKED_DOMAIN, SECOND_URL, stageOnce, hostileOrigin, extensionId, controlPage, readState, ruleRedirectUrl, waitForRules, brandFromRules, navigateFromHostile, NEGATIVE_MS, OVERCOUNT_MS, settleTo, quiet, noBrowser } = require("./helpers/security-verification-harness.js");

test("the block-page token never reaches disk, a backup, or the diagnostics page", { concurrency: 1 }, async (t) => {
  if (noBrowser) {
    t.skip(noBrowser);
    return;
  }

  // The token is a bearer credential: anything holding it can record an
  // interruption (measured below). chrome.storage.session is memory only, so it
  // should never appear anywhere a person could copy it out of — a backup file
  // they email themselves, a diagnostics report they paste into a bug thread,
  // or the profile on disk.
  const shipped = stageOnce("shipped", null);
  const browser = await launch({ extensionDir: shipped });

  try {
    const id = await extensionId(browser, shipped);
    const control = await controlPage(browser, id);
    await waitForRules(control);
    const token = new URL(await ruleRedirectUrl(control)).searchParams.get("k");
    assert.match(token || "", /^[0-9a-f]{32}$/);

    const tab = await browser.newPage();
    await tab.goto(BLOCKED_URL, 2500);
    await until(async () => (await tab.evaluate("location.href")).includes("warning.html"), {
      what: "the block page",
      timeoutMs: 15000
    });
    // Negative: the token must not be written to disk after the page is up.
    await sleep(NEGATIVE_MS);

    const local = await control.evaluate(`(async () => JSON.stringify(await chrome.storage.local.get(null)))()`);
    assert.ok(!String(local).includes(token), "the token was written to chrome.storage.local, which is on disk");

    // backup.js only loads on Settings, which is where Export lives, so the
    // export has to be read from there rather than from the control page.
    const settings = await browser.newPage();
    await settings.goto(`chrome-extension://${id}/settings.html`, 2500);
    const backup = await settings.evaluate(`(async () => JSON.stringify(await FitShieldBackup.collectBackup()))()`);
    assert.ok(String(backup).includes("fitshield-settings-backup"), "the backup export produced nothing to inspect");
    assert.ok(!String(backup).includes(token), "the exported backup carries the token");

    const diagnostics = await browser.newPage();
    await diagnostics.goto(`chrome-extension://${id}/diagnostics.html`, 2500);
    const shown = await diagnostics.evaluate(`document.body.innerText`);
    assert.ok(!String(shown).includes(token), "the diagnostics page prints the token");

    const reported = await control.evaluate(
      `(async () => JSON.stringify(await chrome.runtime.sendMessage({ type: "getDiagnostics" })))()`
    );
    assert.ok(
      !String(reported).includes(token),
      "the diagnostics payload carries the token, so a support report would leak it"
    );
  } finally {
    await browser.close();
  }
});

test("the token is a bearer credential, and it does not rotate in normal use", { concurrency: 1 }, async (t) => {
  if (noBrowser) {
    t.skip(noBrowser);
    return;
  }

  // Two facts that only matter together, pinned so neither drifts unnoticed:
  //
  //   1. possession is sufficient — a hostile page holding the token forges an
  //      interruption exactly as it did before the fix;
  //   2. it does not rotate in normal use, and the browser-restart test above
  //      shows it is re-adopted from the persisted rules after a restart. So
  //      "session" describes where it is STORED, not how long it lives.
  //
  // Nothing in this file finds a way to leak it, and that is the whole defence.
  // Worth stating out loud rather than leaving implied.
  const hostile = await hostileOrigin();
  t.after(() => hostile.close());

  const shipped = stageOnce("shipped", null);
  const browser = await launch({ extensionDir: shipped });

  try {
    const id = await extensionId(browser, shipped);
    const control = await controlPage(browser, id);
    await waitForRules(control);
    const token = new URL(await ruleRedirectUrl(control)).searchParams.get("k");

    // 1. Possession is sufficient.
    const before = await readState(control);
    const attacker = await browser.newPage();
    const landed = await navigateFromHostile(
      attacker,
      hostile,
      `chrome-extension://${id}/warning.html?site=${BLOCKED_KEY}&k=${token}`
    );
    assert.ok(landed.includes("warning.html"), "the replay navigation did not reach the block page");
    await settleTo(control, (s) => s.interruptions >= before.interruptions + 1);

    assert.equal(
      (await readState(control)).interruptions,
      before.interruptions + 1,
      "a page holding the token did not record — the token is not what the gate turns on, so this file measures the wrong thing"
    );

    // 2. It does not rotate when the product is used normally.
    const tab = await browser.newPage();
    await tab.goto(SECOND_URL, 2500);
    await until(async () => (await tab.evaluate("location.href")).includes("warning.html"), {
      what: "a block page",
      timeoutMs: 15000
    });
    await tab.evaluate(`(async () => chrome.runtime.sendMessage({
      type: "grantPass", site: new URLSearchParams(location.search).get("site"), presetId: "site10"
    }))()`);
    await waitFor(async () => (await readState(control)).passes.length > 0, { timeout: 20000, interval: 100 });
    // Negative: the token must not rotate after the grant's rule refresh.
    await sleep(OVERCOUNT_MS);
    assert.equal(
      new URL(await ruleRedirectUrl(control)).searchParams.get("k"),
      token,
      "granting a pass rotated the token"
    );

    await control.evaluate(`(async () => { await chrome.storage.local.set({ enabled: false }); return 1; })()`);
    await waitFor(async () => (await ruleRedirectUrl(control)) === "", { timeout: 20000, interval: 100 });
    await control.evaluate(`(async () => { await chrome.storage.local.set({ enabled: true }); return 1; })()`);
    await waitForRules(control);
    assert.equal(
      new URL(await ruleRedirectUrl(control)).searchParams.get("k"),
      token,
      "switching blocking off and on again rotated the token"
    );
  } finally {
    await browser.close();
  }
});

test("two block pages granting at the same moment both keep their pass", { concurrency: 1 }, async (t) => {
  if (noBrowser) {
    t.skip(noBrowser);
    return;
  }

  // grantPass now re-reads the pass list inside a queuePassUpdate chain, and the
  // commit that did it says the erasure is fixed. It is not: refreshBlockingState
  // reads `settings` (which carries `passes`) at the top, spends the time it
  // takes to write every redirect rule, and then blind-writes
  //
  //     await chrome.storage.local.set({ passes: activePasses });
  //
  // from that stale snapshot. grantPass ENDS by queueing that refresh, so the
  // racing writer is not hypothetical — it is on the path every grant takes.
  //
  // This is the same read-modify-write, moved one function along and onto a
  // different chain, so the pass-chain serialisation cannot see it.
  const shipped = stageOnce("shipped", null);
  const browser = await launch({ extensionDir: shipped });

  try {
    const id = await extensionId(browser, shipped);
    const control = await controlPage(browser, id);
    await waitForRules(control);

    // Two real block pages in two tabs, each with a valid token. This is two
    // hands on two tabs, not a synthetic message storm.
    const tabA = await browser.newPage();
    const tabB = await browser.newPage();
    await tabA.goto(BLOCKED_URL, 2500);
    await tabB.goto(SECOND_URL, 2500);
    await until(
      async () =>
        (await tabA.evaluate("location.href")).includes("warning.html") &&
        (await tabB.evaluate("location.href")).includes("warning.html"),
      { what: "two block pages", timeoutMs: 20000 }
    );

    const press = (tab) =>
      tab.evaluate(`(async () => JSON.stringify(await chrome.runtime.sendMessage({
        type: "grantPass", site: new URLSearchParams(location.search).get("site"), presetId: "site10"
      })))()`);

    const answers = (await Promise.all([press(tabA), press(tabB)])).map((raw) => JSON.parse(raw));
    answers.forEach((answer, index) =>
      assert.equal(answer.ok && answer.granted, true, `tab ${index} was refused: ${JSON.stringify(answer)}`)
    );

    await settleTo(control, (s) => s.passes.length >= 2);
    const state = await readState(control);
    const targets = state.passes.map((pass) => pass.target).sort();

    assert.deepEqual(
      targets,
      [BLOCKED_DOMAIN, SECOND.domain].sort(),
      "both tabs were told yes and only one pass was stored. refreshBlockingState writes " +
        "`chrome.storage.local.set({ passes: activePasses })` from a snapshot taken before the " +
        "other grant landed, which erases it. Route that write through queuePassUpdate and re-read " +
        "the list inside the chain, the way grantPass already does — measured to fix it."
    );

    // The counter must not claim a pass the user does not have.
    assert.equal(
      state.passesUsed,
      state.passes.length,
      `"Temporary passes used" says ${state.passesUsed} and the user has ${state.passes.length}`
    );

    // And the customer-visible half: the tab whose pass was erased is blocked
    // again the instant it follows the destination it was handed.
    const destination = answers[1].destination;
    await tabB.goto(destination, 3000);
    assert.ok(
      !(await tabB.evaluate("location.href")).includes("warning.html"),
      "the second tab was told its pass was granted and was blocked again the moment it continued"
    );
  } finally {
    await browser.close();
  }
});

test("the token is random per install, not derived from anything a site knows", { concurrency: 1 }, async (t) => {
  if (noBrowser) {
    t.skip(noBrowser);
    return;
  }

  // A 32-hex string proves length, not unpredictability. If the token were
  // derived from the extension id, the version, the clock or the rule set, a
  // website could compute it — it knows the id, and the rest is public. Two
  // independent installs of the same build, minutes apart, must not agree.
  const tokens = [];

  for (const key of ["shipped", "second-install"]) {
    const dir = stageOnce(key, null);
    const browser = await launch({ extensionDir: dir });

    try {
      const id = await extensionId(browser, dir);
      const control = await controlPage(browser, id);
      await waitForRules(control);
      tokens.push(new URL(await ruleRedirectUrl(control)).searchParams.get("k"));
    } finally {
      await browser.close();
    }
  }

  tokens.forEach((token) => assert.match(String(token), /^[0-9a-f]{32}$/));
  assert.notEqual(tokens[0], tokens[1], "two separate installs minted the same token — it is derived, not random");
});

test("many passes granted and revoked at once neither hang nor survive an End all", { concurrency: 1 }, async (t) => {
  if (noBrowser) {
    t.skip(noBrowser);
    return;
  }

  // Two properties of the pass chain that are separate from whether a grant is
  // erased (measured above): it must not deadlock, and "End all passes" must
  // mean it once it has answered. queuePassUpdate keeps the chain alive across a
  // rejected link; if it ever stops doing so, one failed grant silently freezes
  // every later pass operation and nothing reports it.
  const shipped = stageOnce("shipped", null);
  const browser = await launch({ extensionDir: shipped });

  try {
    const id = await extensionId(browser, shipped);
    const control = await controlPage(browser, id);
    await waitForRules(control);

    const tab = await browser.newPage();
    await tab.goto(BLOCKED_URL, 2500);
    await until(async () => (await tab.evaluate("location.href")).includes("warning.html"), {
      what: "the block page",
      timeoutMs: 15000
    });

    // Four is enough to interleave and few enough that the rule rebuild each
    // grant queues does not push the whole storm past its own deadline.
    const brands = (await brandFromRules(control, [])).slice(0, 4).map((brand) => brand.key);
    assert.equal(brands.length, 4, "not enough brands in the rule set to hammer the chain");

    // Grants, revokes and a deliberately invalid grant, all in flight together.
    // Every one must settle; a hang here is the failure.
    const hammered = JSON.parse(
      await tab.evaluate(`(async () => {
        const brands = ${JSON.stringify(brands)};
        const calls = [];

        brands.forEach((site, index) => {
          calls.push(chrome.runtime.sendMessage({ type: "grantPass", site, presetId: "site10" }).catch(e => ({ ok: false, error: String(e) })));
          if (index === 2) {
            calls.push(chrome.runtime.sendMessage({ type: "revokeAllPasses" }).catch(e => ({ ok: false, error: String(e) })));
            calls.push(chrome.runtime.sendMessage({ type: "grantPass", site: "no-such-brand-at-all", presetId: "site10" }).catch(e => ({ ok: false, error: String(e) })));
          }
        });

        // Generous, because every grant queues a rebuild of a few thousand
        // redirect rules and they run one after another. This deadline is here
        // to catch a chain that has stopped, not one that is merely busy.
        const settled = await Promise.race([
          Promise.all(calls),
          new Promise(r => setTimeout(() => r("TIMED OUT"), 60000))
        ]);

        return JSON.stringify({ settled: settled === "TIMED OUT" ? "TIMED OUT" : settled.map(r => !!(r && r.ok)) });
      })()`)
    );

    assert.notEqual(hammered.settled, "TIMED OUT", "the pass chain deadlocked under interleaved grants and revokes");
    assert.equal(
      hammered.settled.length,
      brands.length + 2,
      "a message in the storm never came back, so the chain dropped a link"
    );

    // The chain survived a rejected grant: the operations queued after the
    // unknown brand still answered.
    assert.ok(
      hammered.settled.slice(-2).some(Boolean),
      "operations queued after a rejected grant never completed — one failure froze the chain"
    );

    // And an awaited "End all passes" is absolute.
    await quiet(control);
    const revoked = JSON.parse(
      await tab.evaluate(`(async () => {
        const answer = await chrome.runtime.sendMessage({ type: "revokeAllPasses" });
        for (let i = 0; i < 60; i++) { const cur = await chrome.storage.local.get(["passes"]); if (!(cur.passes || []).length) break; await new Promise(r => setTimeout(r, 100)); }
        await new Promise(r => setTimeout(r, 500));
        const stored = await chrome.storage.local.get(["passes"]);
        return JSON.stringify({ answer, passes: (stored.passes || []).map(p => p.target) });
      })()`)
    );

    assert.equal(revoked.answer.ok, true, "End all passes reported a failure");
    assert.deepEqual(revoked.passes, [], "passes survived an End all that had already answered");
  } finally {
    await browser.close();
  }
});

test("End all passes means it, even with a settings change in flight", { concurrency: 1 }, async (t) => {
  if (noBrowser) {
    t.skip(noBrowser);
    return;
  }

  // revokeAllPasses says of itself:
  //
  //   "On the same chain as grantPass, so a revoke cannot be quietly undone by a
  //    grant that was already in flight when the user pressed it. 'End all
  //    passes' has to mean it."
  //
  // The pass chain is not the only writer of that key. Every settings change
  // fires chrome.storage.onChanged over REFRESH_KEYS, which queues a refresh
  // nobody awaits, and refreshBlockingState ends by blind-writing the pass list
  // from the snapshot it read on entry. So a refresh that started before the
  // revoke restores what the revoke deleted — and because revokeAllPasses awaits
  // a refresh of its own afterwards, that later refresh reads the resurrected
  // list and writes it back again.
  //
  // Reachable with two ordinary clicks: change any setting, then press End all
  // passes. This is the same defect as the concurrent-grant loss above, seen
  // from the side that matters more — a safety control reporting success and
  // doing nothing.
  const shipped = stageOnce("shipped", null);
  const browser = await launch({ extensionDir: shipped });

  try {
    const id = await extensionId(browser, shipped);
    const control = await controlPage(browser, id);
    await waitForRules(control);

    const tab = await browser.newPage();
    await tab.goto(BLOCKED_URL, 2500);
    await until(async () => (await tab.evaluate("location.href")).includes("warning.html"), {
      what: "the block page",
      timeoutMs: 15000
    });
    await tab.evaluate(`(async () => chrome.runtime.sendMessage({
      type: "grantPass", site: new URLSearchParams(location.search).get("site"), presetId: "site10"
    }))()`);
    await waitFor(async () => (await readState(control)).passes.length > 0, { timeout: 20000, interval: 100 });
    assert.deepEqual(
      (await readState(control)).passes.map((pass) => pass.target),
      [BLOCKED_DOMAIN],
      "the fixture pass was not granted, so the revoke below would prove nothing"
    );

    // A setting the user might plausibly change on the way to the button. The
    // refresh it queues is not awaited by anyone.
    const outcome = JSON.parse(
      await control.evaluate(`(async () => {
        await chrome.storage.local.set({ timerSeconds: 45 });
        const answer = await chrome.runtime.sendMessage({ type: "revokeAllPasses" });
        const rightAfter = ((await chrome.storage.local.get(["passes"])).passes || []).map(p => p.target);
        return JSON.stringify({ answer, rightAfter });
      })()`)
    );

    assert.equal(outcome.answer.ok, true, "End all passes reported a failure");

    // Give every queued refresh time to land, so this is the settled answer and
    // not a snapshot taken mid-flight.
    await waitFor(async () => (await readState(control)).passes.length === 0, { timeout: 20000, interval: 100 });
    // Then a short window for a refresh that would bring the pass back.
    await sleep(OVERCOUNT_MS * 2);
    const settled = (await readState(control)).passes.map((pass) => pass.target);

    assert.deepEqual(
      settled,
      [],
      `End all passes answered ok and the pass is still there (right after: ${JSON.stringify(outcome.rightAfter)}). ` +
        "refreshBlockingState blind-writes `passes` from a snapshot read on entry; a refresh queued by " +
        "the settings change restores what the revoke deleted. Same fix as the concurrent-grant loss: " +
        "route that write through queuePassUpdate and re-read the list inside the chain"
    );
  } finally {
    await browser.close();
  }
});
