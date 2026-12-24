"use strict";
/**
 * The Firefox gate must fail for FitShield's defects and nothing else.
 *
 * `tools/firefox-audit.js` aborted `node build.js` roughly one run in three on a
 * tree where Firefox blocking worked perfectly. Three separate causes, all of
 * them the audit's, all of them invisible to the test suite because the audit
 * needs a real browser and nothing could drive its internals:
 *
 *   1. RENDER RACE. It navigated with `goto(url, 4000)` and read the DOM. The
 *      redirect is a declarativeNetRequest redirect, so the block page's URL is
 *      correct from the first load event — but warning.js still has an async
 *      pass to make before `#brand` is un-hidden and filled. A read landing in
 *      between reported "the block page rendered almost nothing in Firefox
 *      (0 bytes of markup)" plus four more failures, all the same missing pass.
 *
 *   2. NO RETRY. The extension installs its dynamic rules from the event page
 *      after Firefox reports the install complete. Measured here: the very first
 *      navigation misses the rules about half the time, and they are in place
 *      within ~11s. Waiting longer on the tab that already loaded cannot help —
 *      the request has gone. The probe has to be re-issued.
 *
 *   3. THIRD-PARTY CONSOLE ERRORS. Every unblocked attempt leaves a tab showing
 *      the real doordash.com, and the audit failed the build for that page's
 *      console output: an aborted load logs a bare "0", a completed one logs a
 *      Cloudflare Turnstile failure and two rejected web fonts. FitShield was
 *      being failed for a third party's errors.
 *
 * ...plus a fourth: a Firefox that would not start threw `BiDi timeout:
 * session.new` straight out of the audit, so the build died with a Node stack
 * trace and no verdict at all.
 *
 * These tests drive the real functions against stub tabs, with the timings
 * passed in, so the retry path runs in milliseconds and no browser is launched.
 *
 * Runs under `node --test`.
 */

const test = require("node:test");
const assert = require("node:assert/strict");

const audit = require("../tools/firefox-audit.js");

const { reachBlockPage, launchWithRetry, BLOCK_PAGE_RENDERED } = audit;

const FAST = { deadlineMs: 900, attemptMs: 120, backoffMs: 20 };
const BLOCK_URL = "moz-extension://abc-123/warning.html?site=delivery-doordash-com";
const REAL_URL = "https://www.doordash.com/";

// ---------------------------------------------------------------------------
// A document just big enough to run the shipped readiness expression
// ---------------------------------------------------------------------------

function documentWhere({ brandText = "", brandHidden = false, bodyHtml = 0, hasTimer = true, hasContinue = true } = {}) {
  const byId = {
    timer: hasTimer ? { id: "timer" } : null,
    continue: hasContinue ? { id: "continue" } : null,
    brand: { id: "brand", hidden: brandHidden, textContent: brandText }
  };

  return {
    getElementById: (id) => byId[id] || null,
    body: { innerHTML: { length: bodyHtml } }
  };
}

const rendered = (doc) =>
  // eslint-disable-next-line no-new-func
  !!new Function("document", `return ${BLOCK_PAGE_RENDERED};`)(doc);

// ---------------------------------------------------------------------------
// A Firefox whose tabs behave to a script
// ---------------------------------------------------------------------------

/**
 * `script` is one entry per attempt: the url that attempt lands on, and the
 * document it renders. `newPage` hands out a fresh tab each time, exactly as the
 * real audit now does — which is what makes the console-error attribution below
 * a statement about tabs rather than a guess.
 */
function stubFirefox(script) {
  let issued = 0;
  const opened = [];

  return {
    opened,
    async newPage() {
      const step = script[Math.min(issued, script.length - 1)];
      issued += 1;

      const tab = {
        context: `ctx-${issued}`,
        url: step.url,
        closed: false,
        async goto() {},
        async evaluate(expression) {
          if (expression === "location.href") {
            return tab.url;
          }

          if (expression === BLOCK_PAGE_RENDERED) {
            return rendered(step.doc || documentWhere());
          }

          throw new Error(`unexpected evaluate: ${expression.slice(0, 40)}`);
        },
        async close() {
          tab.closed = true;
        }
      };

      opened.push(tab);
      return tab;
    }
  };
}

const GOOD_BLOCK_PAGE = { url: BLOCK_URL, doc: documentWhere({ brandText: "Triggered by DoorDash.", bodyHtml: 4000 }) };
const NOT_BLOCKED = { url: REAL_URL, doc: documentWhere() };

// ---------------------------------------------------------------------------
// 1. The render wait
// ---------------------------------------------------------------------------

test("a block page mid-render is not mistaken for a finished one", () => {
  assert.equal(
    rendered(documentWhere({ brandText: "", brandHidden: true, bodyHtml: 0 })),
    false,
    "the state warning.js leaves behind before its async pass — reading here produced five failures on a good page"
  );

  assert.equal(
    rendered(documentWhere({ brandText: "Triggered by DoorDash.", bodyHtml: 4000 })),
    true,
    "a fully rendered block page must be recognised, or the audit times out on a page that is fine"
  );
});

test("the render wait names every element the audit goes on to assert", () => {
  const full = { brandText: "Triggered by DoorDash.", bodyHtml: 4000 };

  assert.equal(rendered(documentWhere({ ...full, hasTimer: false })), false, "no countdown must not read as ready");
  assert.equal(rendered(documentWhere({ ...full, hasContinue: false })), false, "no continue must not read as ready");
  assert.equal(rendered(documentWhere({ ...full, brandHidden: true })), false, "a hidden brand line must not read as ready");
  assert.equal(rendered(documentWhere({ ...full, bodyHtml: 12 })), false, "an empty body must not read as ready");
});

// ---------------------------------------------------------------------------
// 2. The retry
// ---------------------------------------------------------------------------

test("a first navigation that beat the rules is retried, not reported as broken", async () => {
  const firefox = stubFirefox([NOT_BLOCKED, GOOD_BLOCK_PAGE]);
  const arrival = await reachBlockPage(firefox, FAST);

  assert.equal(arrival.redirected, true, "the second attempt reached the block page and must be believed");
  assert.equal(arrival.rendered, true);
  assert.equal(arrival.attempt, 2, "the probe must be re-issued, not merely re-read");
});

test("each attempt gets its own tab, and a tab left on the real site is closed", async () => {
  const firefox = stubFirefox([NOT_BLOCKED, GOOD_BLOCK_PAGE]);
  const arrival = await reachBlockPage(firefox, FAST);

  assert.equal(firefox.opened.length, 2, "reusing one tab makes it impossible to say whose console errors are whose");
  assert.equal(firefox.opened[0].closed, true, "the tab showing doordash.com must not be left open");
  assert.equal(arrival.tab, firefox.opened[1], "the caller must be handed the tab that reached the block page");
});

test("a site that is never blocked still fails, after a bounded wait", async () => {
  const firefox = stubFirefox([NOT_BLOCKED]);
  const arrival = await reachBlockPage(firefox, FAST);

  assert.equal(arrival.redirected, false, "retrying must not turn a genuinely unblocked site into a pass");
  assert.ok(arrival.attempt >= 2, "the audit must have tried more than once before saying so");
  assert.equal(arrival.url, REAL_URL);
});

test("a block page that never finishes rendering is a defect, not something to retry", async () => {
  // Retrying here would eventually mask a real rendering failure behind a
  // timeout, and report it as "did not block" — sending the next person to the
  // rule engine for a UI problem.
  const stuck = { url: BLOCK_URL, doc: documentWhere({ brandText: "", brandHidden: true, bodyHtml: 0 }) };
  const firefox = stubFirefox([stuck, GOOD_BLOCK_PAGE]);
  const arrival = await reachBlockPage(firefox, FAST);

  assert.equal(arrival.redirected, true, "it did reach the block page");
  assert.equal(arrival.rendered, false, "and it must be reported as not rendering");
  assert.equal(arrival.attempt, 1, "a render failure must not be retried away");
});

// ---------------------------------------------------------------------------
// 3. Whose console errors are these
// ---------------------------------------------------------------------------

test("only tabs left on a third-party site are marked foreign", async () => {
  const firefox = stubFirefox([NOT_BLOCKED, GOOD_BLOCK_PAGE]);
  const arrival = await reachBlockPage(firefox, FAST);

  assert.deepEqual(
    arrival.foreignContexts,
    ["ctx-1"],
    "the unblocked attempt's tab is the one whose console output belongs to doordash.com"
  );

  const foreign = new Set(arrival.foreignContexts);

  // The exact entries that failed builds here.
  const session = [
    { text: "0", context: "ctx-1" },
    { text: "TurnstileError: [Cloudflare Turnstile] Error: 600010.", context: "ctx-1" },
    { text: "downloadable font: rejected by sanitizer", context: "ctx-1" },
    { text: "TypeError: state.info is undefined", context: "ctx-2" },
    { text: "background page threw on load", context: "" }
  ];

  const kept = session.filter((entry) => !foreign.has(entry.context)).map((entry) => entry.text);

  assert.deepEqual(
    kept,
    ["TypeError: state.info is undefined", "background page threw on load"],
    "an error from our block page, and one from the event page, must both still fail the audit"
  );
});

test("console errors are attributed by source, so page noise cannot trip the gate", () => {
  const { isOurError } = require("../tools/firefox-audit.js");
  const uuid = "1234-abcd";
  const foreign = new Set(["ctx-1"]);
  const ours = (entry) => isOurError({ text: "", context: "", url: "", origin: "", ...entry }, uuid, foreign);

  // The flake: a Report-Only CSP message from a SUB-FRAME of the third-party page.
  // The frame has its own browsing context (not in foreign), so context alone
  // called it ours; its realm origin says otherwise.
  assert.equal(ours({ context: "ctx-frame", origin: "https://www.doordash.com", text: "Content-Security-Policy: (Report-Only policy) ... inline script" }), false);
  assert.equal(ours({ context: "ctx-frame", url: "https://www.doordash.com/app.js" }), false);
  // A page that merely embeds our name in its text or URL is not ours.
  assert.equal(ours({ url: "https://evil.example/moz-extension://1234-abcd/x.js" }), false);
  assert.equal(ours({ origin: "moz-extension://other-uuid" }), false);
  assert.equal(ours({ url: "moz-extension://1234-abcd-evil/x.js" }), false);

  // Genuine extension errors still count, whatever context they came from.
  assert.equal(ours({ url: "moz-extension://1234-abcd/warning.js", context: "ctx-1" }), true);
  assert.equal(ours({ origin: "moz-extension://1234-abcd", context: "ctx-2" }), true);
  // No source information at all: conservative, counted unless the tab is provably foreign.
  assert.equal(ours({ text: "background page threw on load" }), true);
  assert.equal(ours({ context: "ctx-2", text: "TypeError: state.info is undefined" }), true);
  assert.equal(ours({ context: "ctx-1", text: "0" }), false);
});

test("a clean run marks nothing foreign", async () => {
  const firefox = stubFirefox([GOOD_BLOCK_PAGE]);
  const arrival = await reachBlockPage(firefox, FAST);

  assert.deepEqual(arrival.foreignContexts, [], "nothing was ever on a third-party page, so nothing may be excused");
  assert.equal(arrival.attempt, 1);
});

// ---------------------------------------------------------------------------
// 4. A browser that will not start
// ---------------------------------------------------------------------------

test("a transient Firefox start-up failure is retried", async () => {
  let calls = 0;
  const realLaunch = require("../tools/lib/bidi.js").launchFirefox;

  require("../tools/lib/bidi.js").launchFirefox = async () => {
    calls += 1;

    if (calls < 2) {
      throw new Error("BiDi timeout: session.new");
    }

    return { geckoId: "fitshield@usha.dev" };
  };

  try {
    // The module captured `launchFirefox` at require time, so re-require it with
    // the stub in place.
    delete require.cache[require.resolve("../tools/firefox-audit.js")];
    const fresh = require("../tools/firefox-audit.js");
    const firefox = await fresh.launchWithRetry("dist/firefox", 3);

    assert.equal(firefox.geckoId, "fitshield@usha.dev");
    assert.equal(calls, 2, "the first attempt failed and must have been retried");
  } finally {
    require("../tools/lib/bidi.js").launchFirefox = realLaunch;
    delete require.cache[require.resolve("../tools/firefox-audit.js")];
  }
});

test("a Firefox that never starts is reported, not thrown as a stack trace", async () => {
  const realLaunch = require("../tools/lib/bidi.js").launchFirefox;

  require("../tools/lib/bidi.js").launchFirefox = async () => {
    throw new Error("BiDi timeout: session.new");
  };

  try {
    delete require.cache[require.resolve("../tools/firefox-audit.js")];
    const fresh = require("../tools/firefox-audit.js");
    let thrown = null;

    try {
      await fresh.launchWithRetry("dist/firefox", 2);
    } catch (error) {
      thrown = error;
    }

    assert.ok(thrown, "a browser that never starts must not be silently treated as success");
    assert.equal(
      thrown.code,
      "FIREFOX_UNAVAILABLE",
      "the audit needs a code it can turn into a reported failure — an untagged error reaches the user as a Node stack"
    );
    assert.match(thrown.message, /session\.new/, "the real reason must survive into the message");
  } finally {
    require("../tools/lib/bidi.js").launchFirefox = realLaunch;
    delete require.cache[require.resolve("../tools/firefox-audit.js")];
  }
});

// ---------------------------------------------------------------------------
// 5. A browser that hangs must fail with a reason and must not be left behind
// ---------------------------------------------------------------------------
//
// Root cause of the never-finishing `npm test` runs on a loaded machine: the
// launcher awaited a WebSocket upgrade with no bound, left Firefox's stdout
// pipe undrained, and never killed the browser when start-up failed part-way —
// so the orphan (and its open pipes) kept the node process alive indefinitely.
// These drive the real launcher against fakes; no browser is started.

const net = require("node:net");
const { EventEmitter } = require("node:events");
const bidi = require("../tools/lib/bidi.js");

function fakeSpawn(record) {
  return (binary, args, options) => {
    const proc = new EventEmitter();
    proc.pid = 0; // 0: killTree has no OS process to touch
    proc.stderr = new EventEmitter();
    proc.kill = () => {
      record.killed += 1;
    };
    record.options = options;
    record.args = args;
    return proc;
  };
}

test("a Remote Agent that accepts TCP but never completes the handshake fails fast, names the step, and reaps the browser", { timeout: 60000 }, async () => {
  const server = net.createServer((socket) => socket.on("error", () => {})); // accepts, never answers
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const port = server.address().port;
  const record = { killed: 0 };
  const before = bidi.liveCount();
  const started = Date.now();

  try {
    await assert.rejects(
      bidi.launchFirefox({
        binary: "fake-firefox",
        port,
        startupTimeoutMs: 1500,
        spawnImpl: fakeSpawn(record)
      }),
      /never answered on \d+ within 1500ms \(step: websocket connect\)/
    );
  } finally {
    server.close();
  }

  assert.ok(Date.now() - started < 30000, "an unresponsive agent must be abandoned within the bound, not awaited forever");
  assert.equal(record.killed, 1, "the spawned browser must be killed when launch fails");
  assert.equal(bidi.liveCount(), before, "a failed launch must not leave a registered live browser");
});

test("a Firefox that exits before listening fails immediately with its stderr", { timeout: 30000 }, async () => {
  const record = { killed: 0 };
  const spawnImpl = (...args) => {
    const proc = fakeSpawn(record)(...args);
    setTimeout(() => {
      proc.stderr.emit("data", Buffer.from("profile locked"));
      proc.emit("exit", 1);
    }, 50);
    return proc;
  };
  const started = Date.now();

  await assert.rejects(
    bidi.launchFirefox({ binary: "fake-firefox", startupTimeoutMs: 20000, spawnImpl }),
    /exited \(1\) before the Remote Agent answered[\s\S]*profile locked/
  );

  assert.ok(Date.now() - started < 10000, "a dead browser must not be polled until the start-up deadline");
});

test("a BiDi command whose reply never arrives times out naming the command, and the browser is reaped", { timeout: 60000 }, async () => {
  // A real WebSocket server that completes the handshake and then stays silent.
  const crypto = require("node:crypto");
  const sockets = [];
  const server = net.createServer((socket) => {
    sockets.push(socket);
    socket.on("error", () => {});
    socket.once("data", (data) => {
      const key = /Sec-WebSocket-Key: (.+)\r\n/i.exec(data.toString())[1].trim();
      const accept = crypto.createHash("sha1").update(key + "258EAFA5-E914-47DA-95CA-C5AB0DC85B11").digest("base64");
      socket.write(`HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\n\r\n`);
    });
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const record = { killed: 0 };
  const before = bidi.liveCount();

  try {
    await assert.rejects(
      bidi.launchFirefox({
        binary: "fake-firefox",
        port: server.address().port,
        commandTimeoutMs: 400,
        handshakeTimeoutMs: 400,
        spawnImpl: fakeSpawn(record)
      }),
      /BiDi timeout: session\.new/
    );
  } finally {
    sockets.forEach((socket) => socket.destroy());
    server.close();
  }

  assert.equal(record.killed, 1, "session.new timing out used to leave Firefox running");
  assert.equal(bidi.liveCount(), before);
});

test("the launcher never pipes stdout (an undrained pipe blocks Firefox) and never uses a pid-derived port", { timeout: 30000 }, async () => {
  const record = { killed: 0 };
  const spawnImpl = (...args) => {
    const proc = fakeSpawn(record)(...args);
    setTimeout(() => proc.emit("exit", 0), 20);
    return proc;
  };

  await assert.rejects(bidi.launchFirefox({ binary: "fake-firefox", spawnImpl }));

  assert.notEqual(record.options.stdio[1], "pipe", "stdout nobody reads fills and stalls the child on Windows");
  const flag = record.args.find((arg) => arg.startsWith("--remote-debugging-port="));
  const port = Number(flag.split("=")[1]);
  assert.equal(port, 0, "Firefox picks its own port (read back from its stderr); a port chosen then released is a check-then-use race");
  assert.ok(bidi.launchCount() >= 1);
});
