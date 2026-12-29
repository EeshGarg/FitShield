"use strict";

// A slow or failed read of storage.session.hiddenPasses must neither drop the
// entries it has not read yet nor leave a hidden pass open.

const test = require("node:test");
const assert = require("node:assert/strict");
const { loadBackground } = require("./helpers/background-harness.js");
const Core = require("../extension/fitshield-core.js");
const LIMIT = { timeout: 30000 };
const sleep = (ms) => new Promise((done) => setTimeout(done, ms));
const blocks = (bg) => bg.rules().some((r) => (r.condition.requestDomains || []).includes("doordash.com"));
const make = () => {
  const now = Date.now() - 1000;
  const pass = Core.createPass({ presetId: "site10", target: "doordash.com", minutes: 10, now });
  const bg = loadBackground({ schemaVersion: Core.SCHEMA_VERSION, passes: [pass] });
  bg.context.chrome.storage.session._data.hiddenPasses = [[pass.id, pass.expiresAt], ["other", pass.expiresAt]];
  return { bg, pass };
};

test("a slow read closes the pass when it arrives and unread entries survive a save", LIMIT, async () => {
  const { bg } = make();
  const session = bg.context.chrome.storage.session;
  const real = session.get;
  session.get = async (k) => { const v = await real(k); if (String(k) === "hiddenPasses") await sleep(1500); return v; };
  const refresh = bg.evalIn("queueRefreshBlockingState()");
  bg.evalIn("hide('mine', Date.now() + 60000)");
  await sleep(100);
  assert.equal(session._data.hiddenPasses.length, 2, "overwritten before the read");
  await refresh;
  await sleep(2000);
  assert.ok(blocks(bg), "the hidden pass stays open");
});

test("a failed read is retried and nothing is overwritten meanwhile", LIMIT, async () => {
  const { bg, pass } = make();
  const session = bg.context.chrome.storage.session;
  const real = session.get;
  let fail = true;
  session.get = async (k) => { if (fail && String(k) === "hiddenPasses") throw new Error("unavailable"); return real(k); };
  bg.evalIn("hide('mine', Date.now() + 60000)");
  await bg.evalIn("queueRefreshBlockingState()");
  assert.equal(session._data.hiddenPasses.length, 2);
  fail = false;
  bg.store.passes = [pass];
  bg.evalIn("hide('mine2', Date.now() + 60000)");
  await bg.evalIn("queueRefreshBlockingState()");
  await sleep(300);
  assert.ok(blocks(bg));
  const keys = session._data.hiddenPasses.map((e) => e[0]).join();
  assert.ok(keys.includes("other") && keys.includes("mine") && keys.includes("mine2"), keys);
});
