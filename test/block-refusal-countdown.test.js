"use strict";
// Android block.js: refusal / countdown interplay. Found while de-flaking
// pass-limit-ui: showRefusal() sets refused=true, but armRefusalTimer() returns
// early when the target time is not in the future, so nothing ever clears it.
const test = require("node:test");
const assert = require("node:assert/strict");
const web = require("./helpers/android-webview.js");

const INFO = { displayName: "DoorDash", category: "delivery", unlockMinutes: 5, passesLeftToday: null, nextPassAt: 0 };
async function pause(unlock) {
  const page = await web.loadPage({
    page: "block.html", script: "block.js", store: {},
    bridge: { getInfo: () => JSON.stringify(INFO), unlock, leave() {}, openFitShield() {} }
  });
  return { btn: page.document.getElementById("openAnyway"), msg: page.document.getElementById("passLimitMsg") };
}

test("android block.js: a refusal whose time has already passed does not strand the button",
  { todo: "breaker-flake: ui-ux lane - showRefusal() with a past or missing availableAt sets refused=true and armRefusalTimer() returns early, so the button stays disabled until the screen is reopened" },
  async () => {
    for (const at of [Date.now() - 1000, 0, undefined]) {
      const p = await pause(() => JSON.stringify({ ok: false, reason: "cooldown", availableAt: at, nextPassAt: at }));
      await p.btn.dispatch("click");
      assert.equal(p.btn.disabled, false, `at=${at}: the cooldown is over, the button must not stay dead`);
      assert.equal(p.msg.textContent, "");
    }
  });
