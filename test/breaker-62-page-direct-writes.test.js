"use strict";

// Breaker round 62. Popup, Settings and Welcome wrote settings straight to
// storage, past the worker's write chains: a worker read-modify-write already
// under way (the default-settings repair, a custom-site change) then wrote its
// older reading over the user's choice. setSettings puts those writes on the
// same chains, for an allowlist of keys only.

const test = require("node:test");
const assert = require("node:assert/strict");

const { loadBackground } = require("./helpers/background-harness.js");
const Core = require("../extension/fitshield-core.js");

const sleep = (ms) => new Promise((done) => setTimeout(done, ms));
const plain = (value) => JSON.parse(JSON.stringify(value));
const from = (page) => ({ id: "test", url: `chrome-extension://test/${page}`, frameId: 0 });
const send = (bg, payload, page = "settings.html") => bg.message({ type: "setSettings", ...payload }, from(page));

/** The first read matching `match` snapshots at once and answers on release(). */
function gateRead(bg, match) {
  const local = bg.context.chrome.storage.local;
  const real = local.get;
  const gate = { reading: false };
  local.get = async (keys) => {
    const snapshot = await real(keys);
    if (!gate.reading && Array.isArray(keys) && match(keys)) {
      gate.reading = true;
      await new Promise((resolve) => { gate.release = resolve; });
    }
    return snapshot;
  };
  gate.wait = async () => {
    for (let i = 0; i < 100 && !gate.reading; i += 1) await sleep(10);
    assert.ok(gate.reading, "premise: the worker's read-modify-write is under way");
  };
  return gate;
}

const repairRead = (keys) => keys.includes("legacy") && keys.includes("timerSeconds");

test("a choice made while the settings repair runs is kept", { timeout: 20000 }, async () => {
  const bg = loadBackground({ schemaVersion: Core.SCHEMA_VERSION });
  const gate = gateRead(bg, repairRead);
  const repair = bg.listeners.startup();
  await gate.wait();

  const reply = send(bg, { settings: { enabled: false, timerSeconds: 90 } }, "popup.html");
  await sleep(30);
  gate.release();
  await repair;

  assert.deepEqual(plain(await reply), { ok: true, saved: ["enabled", "timerSeconds"], removed: [] });
  assert.equal(bg.store.enabled, false, "the repair's default replaced the user's choice");
  assert.equal(bg.store.timerSeconds, 90);
});

test("a reset is not undone by a custom-site change already under way", { timeout: 20000 }, async () => {
  const bg = loadBackground({ schemaVersion: Core.SCHEMA_VERSION, customSites: [{ domain: "one.example" }] });
  const gate = gateRead(bg, (keys) => String(keys) === "customSites,legacy");
  const added = bg.message({ type: "addCustomSite", domain: "two.example" }, from("popup.html"));
  await gate.wait();

  const reply = send(bg, { remove: ["customSites", "passes"] });
  await sleep(30);
  gate.release();
  await added;

  assert.equal((await reply).ok, true);
  assert.equal(bg.store.customSites, undefined, "the earlier add put the removed list back");
});

test("only allowlisted keys with valid values are written, all or nothing", async () => {
  const bg = loadBackground({ schemaVersion: Core.SCHEMA_VERSION });
  const before = JSON.stringify(bg.store);
  const bad = [
    { settings: { passes: [] } },
    { settings: { stats: {} } },
    { settings: { customSites: [] } },
    { settings: { passDailyLimit: 0 } },
    { settings: { schemaVersion: 0 } },
    { settings: JSON.parse('{"__proto__":1}') },
    { settings: { enabled: false, constructor: 1 } },
    { settings: { enabled: "false" } },
    { settings: { enabled: false, timerSeconds: "90" } },
    { settings: { bypassUntil: 9e15 } },
    { settings: { disabledDeliverySiteKeys: [1] } },
    { settings: { scheduleStart: "25:00" } },
    { settings: {} },
    { settings: [] },
    { remove: ["passDailyUsage"] },
    { remove: ["passLimitEnforced"] },
    { remove: ["schemaVersion"] },
    { remove: "passes" },
    {}
  ];

  for (const payload of bad) {
    const reply = await send(bg, payload);
    assert.equal(reply.ok, false, `accepted ${JSON.stringify(payload)}`);
  }

  assert.equal(JSON.stringify(bg.store), before);
});

test("values are stored in their normalized form", async () => {
  const bg = loadBackground({ schemaVersion: Core.SCHEMA_VERSION });
  const reply = await send(bg, {
    settings: { timerSeconds: 100000, theme: { bg: "url(https://x.example/a)", accent: "#15a05a" } }
  }, "welcome.html");

  assert.equal(reply.ok, true);
  assert.equal(bg.store.timerSeconds, Core.MAX_TIMER_SECONDS);
  assert.deepEqual(plain(bg.store.theme), { accent: "#15a05a" });
});

test("the block page, frames and web pages cannot write settings", async () => {
  const bg = loadBackground({ schemaVersion: Core.SCHEMA_VERSION });
  const payload = { type: "setSettings", settings: { enabled: false } };
  const replies = [
    await bg.message(payload),
    await bg.message(payload, from("warning.html?preview=1")),
    await bg.message(payload, from("diagnostics.html")),
    await bg.message(payload, { ...from("popup.html"), frameId: 3 }),
    await bg.message(payload, { id: "evil", url: "https://evil.example/" })
  ];

  replies.forEach((reply) => assert.equal(reply.ok, false));
  assert.equal(bg.store.enabled, undefined);
});

test("a write that never settles answers notConfirmed within the wait", { timeout: 20000 }, async () => {
  const bg = loadBackground({ schemaVersion: Core.SCHEMA_VERSION });
  await bg.evalIn("ensureMigrated()");
  bg.context.chrome.storage.local.set = () => new Promise(() => {});
  const started = Date.now();
  const reply = await send(bg, { settings: { enabled: false } });

  assert.equal(reply.ok, false);
  assert.equal(reply.reason, "notConfirmed");
  assert.ok(Date.now() - started < 10000);
});

// The reorder itself, and why pages must not call storage.set for these keys:
// nothing on the worker side can order a write it never sees.
test("premise: a direct page write made during the repair is overwritten", { timeout: 20000 }, async () => {
  const bg = loadBackground({ schemaVersion: Core.SCHEMA_VERSION });
  const gate = gateRead(bg, repairRead);
  const repair = bg.listeners.startup();
  await gate.wait();

  await bg.context.chrome.storage.local.set({ enabled: false });
  gate.release();
  await repair;

  assert.equal(bg.store.enabled, true);
});

// Every key the Settings reset buttons remove today must be accepted, or the
// pages could not move their removals onto this message.
test("every Settings reset list is removable through setSettings", async () => {
  const source = require("node:fs").readFileSync(require("node:path").join(__dirname, "../extension/settings.js"), "utf8");
  const bg = loadBackground({ schemaVersion: Core.SCHEMA_VERSION });

  for (const name of ["BLOCKING_KEYS", "APPEARANCE_KEYS", "PREFERENCE_KEYS"]) {
    const body = new RegExp(`const ${name} = \\[([\\s\\S]*?)\\];`).exec(source)[1];
    const keys = [...body.replace(/\/\/.*$/gm, "").matchAll(/"(\w+)"|\b(CARD_ORDER_KEY)\b/g)].map((m) => m[1] || "cardOrder");
    assert.ok(keys.length >= 3, `could not read ${name}`);
    const reply = await send(bg, { remove: keys });
    assert.equal(reply.ok, true, `${name}: refused ${reply.key}`);
  }
});
