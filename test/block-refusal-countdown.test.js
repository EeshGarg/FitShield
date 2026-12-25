"use strict";
// Android block.js: refusal / countdown interplay. Found while de-flaking
// pass-limit-ui: showRefusal() sets refused=true, but armRefusalTimer() returns
// early when the target time is not in the future, so nothing ever clears it.
const test = require("node:test");
const assert = require("node:assert/strict");
const web = require("./helpers/android-webview.js");

const INFO = { displayName: "DoorDash", category: "delivery", unlockMinutes: 5, timerSeconds: 0, passesLeftToday: null, nextPassAt: 0 };
async function pause(unlock) {
  const page = await web.loadPage({
    page: "block.html", script: "block.js", store: {},
    bridge: { getInfo: () => JSON.stringify(INFO), unlock, leave() {}, openFitShield() {} }
  });
  return { btn: page.document.getElementById("openAnyway"), msg: page.document.getElementById("passLimitMsg") };
}

test("android block.js: a refusal whose time has already passed does not strand the button", async () => {
  for (const at of [Date.now() - 1000, 1]) {
    const p = await pause(() => JSON.stringify({ ok: false, reason: "cooldown", availableAt: at, nextPassAt: at }));
    await p.btn.dispatch("click");
    assert.equal(p.btn.disabled, false, `at=${at}: the cooldown is over, the button must not stay dead`);
    assert.equal(p.msg.textContent, "");
  }
});

test("android block.js: a refusal with no time says so, then re-asks the bridge and recovers", async () => {
  const realSet = global.setTimeout;
  const timers = [];
  global.setTimeout = (fn, ms, ...a) => { timers.push({ fn, ms }); return realSet(() => {}, 0); };
  try {
    for (const at of [0, undefined]) {
      timers.length = 0;
      let info = INFO;
      const page = await web.loadPage({
        page: "block.html", script: "block.js", store: {},
        bridge: {
          getInfo: () => JSON.stringify(info), leave() {}, openFitShield() {},
          unlock: () => JSON.stringify({ ok: false, reason: "daily-limit", resetsAt: at })
        }
      });
      const btn = page.document.getElementById("openAnyway");
      const msg = page.document.getElementById("passLimitMsg");
      timers.length = 0;
      await btn.dispatch("click");
      assert.equal(btn.disabled, true, "no known end: the refusal holds");
      assert.match(msg.textContent, /used today's passes\.?$/);
      assert.doesNotMatch(msg.textContent, /\$1|\d:\d\d/);
      const requery = timers.find((t) => t.ms <= 60000 && t.ms >= 1000);
      assert.ok(requery, "a bounded re-query is armed");
      info = { ...INFO, nextPassAt: 0, passesLeftToday: 3 };
      requery.fn();
      assert.equal(btn.disabled, false, "the re-query found no refusal and freed the button");
      assert.equal(msg.textContent, "");
    }
  } finally { global.setTimeout = realSet; }
});
