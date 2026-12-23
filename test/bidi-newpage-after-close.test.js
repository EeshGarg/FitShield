"use strict";

// Regression: after a test closed the only tab of Firefox's window, every later
// browsingContext.create targeted the discarded window and failed with
// "no such frame DiscardedBrowsingContextError". newPage must survive any number
// of open/close cycles in one session.

const test = require("node:test");
const assert = require("node:assert/strict");
const bidi = require("../tools/lib/bidi.js");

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
  } finally {
    await ff.close();
  }
});
