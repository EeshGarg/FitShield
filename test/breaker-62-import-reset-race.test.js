"use strict";

// Breaker round 62. Settings ran backup import and "Reset everything" in the
// page, outside the worker's write chains. A worker read-modify-write already
// under way then wrote its older reading back: a reset block count returned,
// and a restored one was replaced. importBackup and resetAll run in the worker
// holding every chain.

const test = require("node:test");
const assert = require("node:assert/strict");

const { loadBackground } = require("./helpers/background-harness.js");
const Core = require("../extension/fitshield-core.js");
const Backup = require("../extension/backup.js");
const build = require("../build.js");

const sleep = (ms) => new Promise((done) => setTimeout(done, ms));
const plain = (value) => JSON.parse(JSON.stringify(value));
const from = (page) => ({ id: "test", url: `chrome-extension://test/${page}`, frameId: 0 });
const send = (bg, payload, page = "settings.html") => bg.message(payload, from(page));

const statsWith = (n) => {
  let stats;
  for (let i = 0; i < n; i += 1) stats = Core.applyStatEvent(stats, "interruptions", Date.now());
  return stats;
};
const seeded = (extra) => loadBackground({ schemaVersion: Core.SCHEMA_VERSION, ...(extra || {}) });
const backupText = (settings) =>
  JSON.stringify({ _type: Backup.BACKUP_TYPE, schema: Backup.SCHEMA_VERSION, settings });
const total = (bg) => bg.store.stats && bg.store.stats.totals.interruptions;

/** The first read of exactly `keys` snapshots at once and answers on release(). */
function gateRead(bg, keys) {
  const local = bg.context.chrome.storage.local;
  const real = local.get;
  const gate = { reading: false };
  local.get = async (asked) => {
    const snapshot = await real(asked);
    if (!gate.reading && String(asked) === keys) {
      gate.reading = true;
      await new Promise((resolve) => { gate.release = resolve; });
    }
    return snapshot;
  };
  gate.wait = async () => {
    for (let i = 0; i < 200 && !gate.reading; i += 1) await sleep(10);
    assert.ok(gate.reading, "premise: the worker's read-modify-write is under way");
  };
  return gate;
}

/** A block being counted, held between its read and its write. */
async function counting(bg) {
  await bg.evalIn("ensureMigrated()");
  const gate = gateRead(bg, "stats");
  const counted = bg.message({ type: "recordInterruption" });
  await gate.wait();
  return { gate, counted };
}

test("premise: a reset run in the page is undone by a count under way", { timeout: 20000 }, async () => {
  const bg = seeded({ stats: statsWith(5) });
  const { gate, counted } = await counting(bg);
  global.chrome = bg.context.chrome;
  try {
    await Backup.resetAll();
  } finally {
    delete global.chrome;
  }
  gate.release();
  await counted;

  assert.equal(total(bg), 6);
});

test("resetAll in the worker is not undone by a count under way", { timeout: 20000 }, async () => {
  const bg = seeded({ stats: statsWith(5), passLedger: [1] });
  const { gate, counted } = await counting(bg);
  const reply = send(bg, { type: "resetAll" });
  await sleep(30);
  gate.release();
  await counted;

  assert.deepEqual(plain(await reply), { ok: true, reset: true });
  assert.equal(bg.store.stats, undefined, "the reset count came back");
  assert.deepEqual(plain(bg.store.passLedger), [1], "today's pass ledger is kept");
});

test("an import in the worker is not overwritten by a count under way", { timeout: 20000 }, async () => {
  const bg = seeded({ stats: statsWith(5) });
  const { gate, counted } = await counting(bg);
  const reply = send(bg, { type: "importBackup", text: backupText({ stats: statsWith(40), timerSeconds: 45 }) });
  await sleep(30);
  gate.release();
  await counted;

  assert.deepEqual(plain(await reply), { ok: true, count: 2, notCarried: [], trimmed: [] });
  assert.equal(total(bg), 40, "the restored count was replaced");
  assert.equal(bg.store.timerSeconds, 45);
});

test("an import is not undone by a custom-site change under way", { timeout: 20000 }, async () => {
  const bg = seeded({ customSites: [{ domain: "one.example" }] });
  await bg.evalIn("ensureMigrated()");
  const gate = gateRead(bg, "customSites,legacy");
  const added = send(bg, { type: "addCustomSite", domain: "two.example" }, "popup.html");
  await gate.wait();
  const reply = send(bg, { type: "importBackup", text: backupText({ customSites: [{ domain: "restored.example" }] }) }, "welcome.html");
  await sleep(30);
  gate.release();
  await added;

  assert.equal((await reply).ok, true);
  assert.deepEqual(plain(bg.store.customSites.map((site) => site.domain)), ["restored.example"]);
});

test("a refused file answers with its error key and writes nothing", async () => {
  const bg = seeded({ timerSeconds: 30, passes: [{ id: "p" }] });
  const before = JSON.stringify(bg.store);
  const cases = [
    ["", "backupErrorEmptyFile"],
    ["{", "backupErrorInvalidJson"],
    [" ".repeat(Backup.MAX_BYTES + 1), "backupErrorTooLarge"],
    [JSON.stringify({ _type: Backup.BACKUP_TYPE, schema: 99, settings: {} }), "backupErrorNewerFormat"]
  ];

  for (const [text, key] of cases) {
    const reply = await send(bg, { type: "importBackup", text });
    assert.equal(reply.ok, false);
    assert.equal(reply.i18nKey, key);
    assert.ok(Array.isArray(reply.i18nSubs) && reply.error);
  }

  for (const text of [undefined, 5, { length: 0 }]) {
    assert.equal((await send(bg, { type: "importBackup", text })).ok, false);
  }

  assert.equal(JSON.stringify(bg.store), before);
});

test("a file with nothing to restore writes nothing", async () => {
  const bg = seeded({ passes: [{ id: "p" }] });
  await bg.evalIn("ensureMigrated()");
  const before = JSON.stringify(bg.store);
  const reply = await send(bg, { type: "importBackup", text: backupText({ timerSeconds: "x" }) });

  assert.equal(reply.ok, true);
  assert.equal(reply.count, 0);
  assert.equal(JSON.stringify(bg.store), before);
});

test("only Settings and Welcome, unframed, may import or reset", async () => {
  const bg = seeded({ timerSeconds: 30 });
  for (const payload of [{ type: "resetAll" }, { type: "importBackup", text: backupText({ timerSeconds: 45 }) }]) {
    const replies = [
      await bg.message(payload),
      await send(bg, payload, "warning.html?preview=1"),
      await send(bg, payload, "popup.html"),
      await bg.message(payload, { ...from("settings.html"), frameId: 2 }),
      await bg.message(payload, { id: "evil", url: "https://evil.example/" })
    ];
    replies.forEach((reply) => assert.equal(reply.ok, false));
  }
  assert.equal(bg.store.timerSeconds, 30);
});

test("a write that never settles answers notConfirmed", { timeout: 20000 }, async () => {
  const bg = seeded();
  await bg.evalIn("ensureMigrated()");
  bg.context.chrome.storage.local.set = () => new Promise(() => {});
  const reply = await send(bg, { type: "importBackup", text: backupText({ timerSeconds: 45 }) });

  assert.equal(reply.ok, false);
  assert.equal(reply.reason, "notConfirmed");
});

test("the Firefox event page loads what the handlers need", async () => {
  const bg = loadBackground(
    { schemaVersion: Core.SCHEMA_VERSION, timerSeconds: 30 },
    { engineScripts: build.BACKGROUND_SCRIPTS.slice(0, -1) }
  );
  assert.equal((await send(bg, { type: "resetAll" })).ok, true);
  assert.equal(bg.store.timerSeconds, undefined);
});

// The page half: what Settings and Welcome call.
async function withPage(sendMessage, run) {
  const bg = seeded({ timerSeconds: 30 });
  global.chrome = { ...bg.context.chrome, runtime: { sendMessage: (m) => sendMessage(bg, m) } };
  try {
    await run(bg);
  } finally {
    delete global.chrome;
  }
}

test("requestImport and requestReset go through the worker and keep the page's result shape", async () => {
  const sent = [];
  await withPage((bg, m) => { sent.push(m.type); return send(bg, m); }, async (bg) => {
    assert.deepEqual(plain(await Backup.requestImport(backupText({ timerSeconds: 45 }))), { count: 1, notCarried: [] });
    await assert.rejects(Backup.requestImport("{"), { i18nKey: "backupErrorInvalidJson" });
    await Backup.requestReset();
    assert.equal(bg.store.timerSeconds, undefined);
  });
  assert.deepEqual(sent, ["importBackup", "importBackup", "resetAll"]);
});

test("requestImport reports notConfirmed instead of writing around the worker", async () => {
  await withPage(async () => ({ ok: false, reason: "notConfirmed", error: "slow" }), async (bg) => {
    await assert.rejects(Backup.requestImport(backupText({ timerSeconds: 45 })), { reason: "notConfirmed" });
    await assert.rejects(Backup.requestReset(), { reason: "notConfirmed" });
    assert.equal(bg.store.timerSeconds, 30);
  });
});

test("with no worker to take the request, the page does it itself", async () => {
  await withPage(async () => { throw new Error("Receiving end does not exist."); }, async (bg) => {
    global.chrome.storage = bg.context.chrome.storage;
    assert.equal((await Backup.requestImport(backupText({ timerSeconds: 45 }))).count, 1);
    assert.equal(bg.store.timerSeconds, 45);
    await Backup.requestReset();
    assert.equal(bg.store.timerSeconds, undefined);
  });
});
