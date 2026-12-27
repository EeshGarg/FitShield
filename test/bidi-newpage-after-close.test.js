"use strict";

// Regression: after a test closed the only tab of Firefox's window, every later
// browsingContext.create targeted the discarded window and failed with
// "no such frame DiscardedBrowsingContextError". newPage must survive any number
// of open/close cycles in one session.

const test = require("node:test");
const assert = require("node:assert/strict");
const bidi = require(process.env.FS_BIDI_LIB || "../tools/lib/bidi.js");

const binary = bidi.findFirefox();
const NO_BINARY = (bidi.realBrowserRefusal && bidi.realBrowserRefusal()) || "Firefox not found";

test("newPage works after the previous page was closed", { skip: binary ? false : NO_BINARY, timeout: 240000 }, async () => {
  const ff = await bidi.launchFirefox({ binary });
  try {
    for (let i = 0; i < 4; i += 1) {
      const page = await ff.newPage();
      await page.goto("about:blank", 0);
      assert.equal(await page.evaluate("1 + 1"), 2);
      await page.close();
    }

    // Discard everything, anchor included: the next newPage must recover.
    const { contexts } = await ff.send("browsingContext.getTree", {});
    for (const c of contexts) await ff.send("browsingContext.close", { context: c.context }).catch(() => {});
    const again = await ff.newPage();
    assert.equal(await again.evaluate("2 + 2"), 4);
    await again.close();
  } finally {
    await ff.close();
  }
});

test("six concurrent sessions never share a Firefox or each other's contexts", { skip: binary ? false : NO_BINARY, timeout: 280000 }, async () => {
  const sessions = await Promise.all(Array.from({ length: 6 }, async () => {
    // A launch can land on a wedged Firefox under load; the harness fails it, a caller retries.
    for (let attempt = 1; ; attempt += 1) {
      try {
        return await bidi.launchFirefox({ binary });
      } catch (error) {
        if (attempt >= 3) throw error;
      }
    }
  }));
  try {
    const pages = await Promise.all(sessions.map((ff) => ff.newPage()));
    const own = pages.map((p) => p.context);
    assert.equal(new Set(own).size, 6, "every session must get its own context ids");

    for (let round = 0; round < 3; round += 1) {
      // Every session opens, uses and closes pages at the same time.
      await Promise.all(sessions.map(async (ff, i) => {
        const p = await ff.newPage();
        await p.goto("about:blank", 0);
        assert.equal(await p.evaluate(String(i)), i);
        await p.close();
      }));
    }

    // Closing one session's page must not touch any other session's contexts.
    await pages[0].close();
    for (let i = 1; i < sessions.length; i += 1) {
      const { contexts } = await sessions[i].send("browsingContext.getTree", {});
      const ids = contexts.map((c) => c.context);
      assert.ok(ids.includes(own[i]), "session " + i + " lost its page");
      assert.ok(!ids.includes(own[0]), "session " + i + " can see another session's context: shared Firefox");
    }
  } finally {
    await Promise.all(sessions.map((ff) => ff.close().catch(() => {})));
  }
});
