"use strict";

// Regression: after a test closed the only tab of Firefox's window, every later
// browsingContext.create targeted the discarded window and failed with
// "no such frame DiscardedBrowsingContextError". newPage must survive any number
// of open/close cycles in one session.

const test = require("node:test");
const assert = require("node:assert/strict");
const bidi = require(process.env.FS_BIDI_LIB || "../tools/lib/bidi.js");

const binary = bidi.findFirefox();

test("newPage works after the previous page was closed", { skip: binary ? false : "Firefox not found", timeout: 240000 }, async () => {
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
