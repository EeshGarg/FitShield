"use strict";
/**
 * Minimal WebDriver BiDi client for Firefox. Node built-ins only.
 *
 * Firefox used to answer the Chrome DevTools Protocol on
 * `--remote-debugging-port`; as of Firefox 153 those endpoints are gone (the
 * /json/* routes 404) and the Remote Agent speaks WebDriver BiDi instead. This
 * is that protocol, at the size this project needs it: install the built
 * extension, open its pages, run script in them, and collect console errors.
 *
 * `webExtension.install` gives back the gecko id, but a page's URL needs the
 * per-profile UUID Firefox assigns, which is not in the reply. It lands in the
 * profile's own prefs, so that is where it is read from.
 *
 *   const ff = await launchFirefox({ extensionDir });
 *   const page = await ff.newPage();
 *   await page.goto(ff.url("popup.html"));
 *   await ff.close();
 */

const { spawn } = require("child_process");
const fs = require("fs");
const os = require("os");
const path = require("path");

/** Why a real browser is not to be launched here right now ("" when it may be). */
function realBrowserRefusal() {
  const decision = require("./browser-gate.js").realBrowserDecision();
  return decision.allowed ? "" : decision.reason;
}

/** Path to Firefox, or null when none is installed or the memory gate refuses (see realBrowserRefusal). */
function findFirefox() {
  if (realBrowserRefusal()) return null;
  return findInstalledFirefox();
}

function findInstalledFirefox() {
  const fromEnv = process.env.FS_FIREFOX;

  if (fromEnv && fs.existsSync(fromEnv)) {
    return fromEnv;
  }

  return (
    [
      "C:/Program Files/Mozilla Firefox/firefox.exe",
      "C:/Program Files (x86)/Mozilla Firefox/firefox.exe",
      "/usr/bin/firefox",
      "/snap/bin/firefox",
      "/Applications/Firefox.app/Contents/MacOS/firefox"
    ].find((p) => fs.existsSync(p)) || null
  );
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

// ---------------------------------------------------------------------------
// Process accounting (mirrors tools/lib/cdp.js). Every spawned Firefox is
// registered so a caller that forgets close(), throws, or is killed by a test
// timeout still cannot leave a browser behind: the exit hook reaps survivors.
// An orphaned headless Firefox holds 350-450 MB and, because its stdio pipes
// stay open, also keeps the owning node process from ever exiting.
// ---------------------------------------------------------------------------

const liveProcs = new Set();
let launches = 0;
let exitHookInstalled = false;

/** Kill a Firefox and its content processes. Never throws. */
function killTree(proc) {
  if (!proc) return;

  try {
    if (process.platform === "win32" && proc.pid) {
      // Plain kill() takes down only the parent; /T takes the process tree.
      require("child_process").spawnSync("taskkill", ["/pid", String(proc.pid), "/T", "/F"], {
        stdio: "ignore",
        timeout: 10000,
        windowsHide: true
      });
    }
  } catch (_) {
    /* fall through to kill() */
  }

  try {
    proc.kill();
  } catch (_) {
    /* already gone */
  }
}

function installExitHook() {
  if (exitHookInstalled) return;

  exitHookInstalled = true;
  process.on("exit", () => {
    for (const proc of liveProcs) {
      killTree(proc);
    }

    liveProcs.clear();
  });
}

/** Number of Firefox processes this node process has spawned. */
function launchCount() {
  return launches;
}

/** Number of those still registered as alive. */
function liveCount() {
  return liveProcs.size;
}

// One WebSocket attempt, bounded: an upgrade that a loaded machine never
// completes neither opens nor errors, and awaiting it unbounded hangs forever.
function openSocket(url, timeoutMs) {
  return new Promise((resolve, reject) => {
    let candidate;

    try {
      candidate = new WebSocket(url);
    } catch (error) {
      reject(error);
      return;
    }

    const timer = setTimeout(() => {
      try {
        candidate.close();
      } catch (_) {
        /* ignore */
      }

      reject(new Error("socket open timed out"));
    }, timeoutMs);

    candidate.addEventListener(
      "open",
      () => {
        clearTimeout(timer);
        resolve(candidate);
      },
      { once: true }
    );
    candidate.addEventListener(
      "error",
      () => {
        clearTimeout(timer);
        reject(new Error("not up"));
      },
      { once: true }
    );
  });
}

// Firefox writes the id -> UUID map into the profile as a JSON string inside a
// pref line. Polled because the pref is flushed a moment after install.
async function extensionUuid(profile, geckoId, timeoutMs = 60000) {
  const prefsFile = path.join(profile, "prefs.js");
  const deadline = Date.now() + timeoutMs;

  for (;;) {
    if (fs.existsSync(prefsFile)) {
      const prefs = fs.readFileSync(prefsFile, "utf8");
      const match = /extensions\.webextensions\.uuids",\s*"(.*?)"\);/.exec(prefs);

      if (match) {
        try {
          const map = JSON.parse(match[1].replace(/\\"/g, '"'));

          if (map[geckoId]) {
            return map[geckoId];
          }
        } catch (_) {
          /* half-written pref; try again */
        }
      }
    }

    if (Date.now() > deadline) {
      return null;
    }

    await sleep(300);
  }
}

async function launchFirefox({
  extensionDir,
  headless = true,
  binary = findFirefox(),
  port = 0,
  // Extra command-line arguments, e.g. ["-width", "320"]. BiDi's
  // browsingContext.setViewport refuses a privileged (moz-extension://) context
  // — "The command does not support browsing contexts in privileged scope" — so
  // sizing the WINDOW at launch is the only way to put an extension page in a
  // narrow viewport in Firefox, which the minimum-layout regression test needs.
  extraArgs = [],
  // Every wait is bounded. Generous: these only catch hangs, never slow starts.
  startupTimeoutMs = 90000,
  commandTimeoutMs = 90000,
  // session.new / session.subscribe answer instantly on a healthy agent; one that
  // does not answer in this long is wedged and the launch is better retried.
  handshakeTimeoutMs = 30000,
  // Test seam: a stand-in for child_process.spawn.
  spawnImpl = spawn
} = {}) {
  if (!binary) {
    const error = new Error("no Firefox binary found");
    error.code = "NO_BROWSER";
    throw error;
  }

  // Port 0: Firefox binds a free port itself and announces the one it got on
  // stderr ("WebDriver BiDi listening on ws://127.0.0.1:PORT"). Picking a port
  // here and releasing it before Firefox bound it was a check-then-use race:
  // under parallel suites a second launch could be answered by ANOTHER
  // harness's Firefox and the two sessions then discarded each other's
  // contexts. Reading the port from our own child's stderr removes the race.
  // An explicit `port` (tests with a stand-in server) is used as given.
  let chosen = port || 0;
  const profile = fs.mkdtempSync(path.join(os.tmpdir(), "fs-bidi-"));
  let proc = null;
  let ws = null;

  try {
    return await start();
  } catch (error) {
    // A launch that fails part-way (session.new timeout, install failure) used
    // to leave the spawned Firefox running: launchWithRetry then started more.
    if (ws) {
      try {
        ws.close();
      } catch (_) {
        /* ignore */
      }
    }

    if (proc) {
      killTree(proc);
      liveProcs.delete(proc);
    }

    removeProfile(profile);
    throw error;
  }

  async function start() {
  // --remote-allow-system-access is REQUIRED from Firefox 139 onward: without
  // it script.evaluate in the system sandbox fails with "System access is
  // required", and that is the call this module uses to read the per-profile
  // extension UUID out of prefs. Firefox 156 refuses it outright, so this
  // audit could not run at all until the flag was passed.
  const args = [
    `--remote-debugging-port=${chosen}`,
    "--remote-allow-system-access",
    "--profile", profile,
    "--no-remote",
    ...extraArgs,
    "about:blank"
  ];

  if (headless) {
    args.unshift("--headless");
  }

  // Newer Firefox builds gate the same system access on an environment variable
  // as well as the flag ("Start Firefox with MOZ_REMOTE_ALLOW_SYSTEM_ACCESS=1"),
  // so set both; each is ignored by builds that do not know it.
  // stdout is ignored, not piped: nothing read it, so a chatty Firefox filled
  // the pipe and blocked on write. stderr is drained (and capped) below.
  proc = spawnImpl(binary, args, {
    stdio: ["ignore", "ignore", "pipe"],
    windowsHide: true,
    env: { ...process.env, MOZ_REMOTE_ALLOW_SYSTEM_ACCESS: "1" }
  });
  launches++;
  liveProcs.add(proc);
  installExitHook();

  let stderr = "";
  let exited = null;
  proc.once("exit", (code) => {
    exited = code === null || code === undefined ? "signal" : code;
    liveProcs.delete(proc);
  });
  proc.once("error", (error) => {
    exited = `spawn error: ${error.message}`;
  });

  if (proc.stderr) {
    proc.stderr.on("data", (chunk) => {
      stderr = (stderr + chunk.toString()).slice(-4000);
      if (!chosen) {
        const m = /WebDriver BiDi listening on ws:\/\/[^\s:]+:(\d+)/.exec(stderr);
        if (m) chosen = Number(m[1]);
      }
    });
  }

  const startedAt = Date.now();
  const startupDeadline = startedAt + startupTimeoutMs;

  // The Remote Agent needs a moment; retry the socket rather than guessing one
  // sleep long enough for every machine. Each attempt and the whole phase are bounded.
  for (;;) {
    if (!chosen) {
      if (exited === null && Date.now() <= startupDeadline) {
        await sleep(100);
        continue;
      }
      if (exited === null) {
        throw new Error(`Firefox never announced its BiDi port within ${startupTimeoutMs}ms (step: port announce).\n${stderr}`);
      }
    }

    if (exited !== null) {
      throw new Error(`Firefox exited (${exited}) before the Remote Agent answered on ${chosen}.\n${stderr}`);
    }

    try {
      ws = await openSocket(`ws://127.0.0.1:${chosen}/session`, Math.max(500, Math.min(5000, startupDeadline - Date.now())));
      break;
    } catch (_) {
      if (Date.now() > startupDeadline) {
        throw new Error(
          `Firefox Remote Agent never answered on ${chosen} within ${startupTimeoutMs}ms (step: websocket connect).\n${stderr}`
        );
      }

      await sleep(500);
    }
  }

  let nextId = 0;
  const pending = new Map();
  const consoleErrors = [];

  // A dropped connection used to leave every in-flight command waiting out its
  // full timeout; fail them now, naming the step.
  ws.addEventListener("close", () => {
    for (const [id, entry] of pending) {
      pending.delete(id);
      entry.reject(new Error(`BiDi connection closed while waiting for ${entry.method}`));
    }
  });

  ws.addEventListener("message", (event) => {
    let message;

    try {
      message = JSON.parse(typeof event.data === "string" ? event.data : String(event.data));
    } catch (_) {
      return; // a malformed frame must not throw out of the event loop
    }

    if (message.id && pending.has(message.id)) {
      const entry = pending.get(message.id);
      pending.delete(message.id);
      clearTimeout(entry.timer);

      if (message.error) {
        entry.reject(new Error(`${entry.method}: ${message.error} ${message.message || ""}`));
      } else {
        entry.resolve(message.result);
      }

      return;
    }

    if (message.method === "log.entryAdded" && message.params && message.params.level === "error") {
      const frames = (message.params.stackTrace && message.params.stackTrace.callFrames) || [];
      const entry = {
        text: message.params.text || "",
        source: (message.params.source && message.params.source.realm) || "",
        // Which browsing context produced it. Without this a caller cannot tell
        // an error thrown by one of OUR pages from one thrown by a third-party
        // website it happened to open in a tab.
        context: (message.params.source && message.params.source.context) || "",
        // Script URL of the top stack frame, when Firefox reports one.
        url: (frames[0] && frames[0].url) || "",
        // Origin of the realm that logged it (filled in below, best effort: the
        // realm can already be gone by the time it is asked about).
        origin: ""
      };
      consoleErrors.push(entry);
      originLookups.push(lookupOrigin(entry));
    }
  });

  // realm id -> origin, snapshotted when an error arrives so a page that is
  // navigated away afterwards still attributes correctly.
  const realmOrigins = new Map();
  const originLookups = [];

  async function lookupOrigin(entry) {
    if (!entry.source) return;
    try {
      if (!realmOrigins.has(entry.source)) {
        const { realms } = await send("script.getRealms", {});
        (realms || []).forEach((realm) => realmOrigins.set(realm.realm, realm.origin || ""));
      }
      entry.origin = realmOrigins.get(entry.source) || "";
    } catch (_) {
      // Unknown origin stays "": attribution then falls back to the conservative path.
    }
  }

  function send(method, params = {}, timeoutMs = commandTimeoutMs) {
    const id = ++nextId;

    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        if (pending.has(id)) {
          pending.delete(id);
          reject(new Error(`BiDi timeout: ${method}`));
        }
      }, timeoutMs);

      pending.set(id, { method, resolve, reject, timer });

      try {
        ws.send(JSON.stringify({ id, method, params }));
      } catch (error) {
        pending.delete(id);
        clearTimeout(timer);
        reject(new Error(`BiDi send failed: ${method}: ${error.message}`));
      }
    });
  }

  await send("session.new", { capabilities: {} }, handshakeTimeoutMs);
  await send("session.subscribe", { events: ["log.entryAdded"] }, handshakeTimeoutMs);

  let uuid = null;
  let geckoId = null;

  if (extensionDir) {
    const installed = await send("webExtension.install", {
      extensionData: { type: "path", path: path.resolve(extensionDir) }
    });
    geckoId = installed.extension;
    uuid = await extensionUuid(profile, geckoId);

    // Firefox persists the UUID map to prefs.js lazily; on a loaded machine that
    // can take longer than a fixed wait. A null here used to flow on silently,
    // every page URL became moz-extension://null/..., and the test failed on a
    // layout assertion nobody could act on. Fail at the step that went wrong, with
    // a message the callers recognise as a launch (infrastructure) failure.
    if (!uuid) {
      throw new Error(`Firefox never assigned extension ${geckoId} a UUID in prefs.js within 60s (step: extension uuid)`);
    }
  }

  async function topLevel() {
    try {
      const { contexts } = await send("browsingContext.getTree", {});
      // A context without an id is a half-built window; it cannot anchor anything.
      return (contexts || []).map((c) => c.context).filter((id) => typeof id === "string" && id);
    } catch (_) {
      return [];
    }
  }

  // Anchor on a real, id-bearing top-level context. Right after start-up the
  // initial window can still be half-built (no id), and an unanchored session
  // is exactly the one a later close/discard can leave without any window.
  let anchor = null;
  for (const until = Date.now() + 15000; !anchor && Date.now() < until; ) {
    anchor = (await topLevel())[0] || null;
    if (!anchor) await sleep(250);
  }
  if (!anchor) {
    try {
      const made = await send("browsingContext.create", { type: "tab" });
      anchor = typeof made.context === "string" && made.context ? made.context : null;
    } catch (_) {
      /* handled just below */
    }
  }
  if (!anchor) {
    // A Firefox that came up wedged (windows without ids, every create discarded)
    // never recovers; fail the launch so the caller starts a fresh browser.
    throw new Error(`Firefox started without a usable top-level browsing context (step: anchor)${await diagnostics()}`);
  }
  let windowsOpened = 0;

  async function diagnostics() {
    let tree = "unavailable";
    try {
      const { contexts } = await send("browsingContext.getTree", {}, 5000);
      tree = JSON.stringify((contexts || []).map((c) => [String(c.context).slice(0, 8), c.url]));
    } catch (e) {
      tree = `getTree failed: ${e.message}`;
    }
    return `\n  [bidi diagnostics] anchor=${anchor} firefoxPid=${proc && proc.pid} port=${chosen} topLevel=${tree}`;
  }

  async function reanchor(forceWindow) {
    const alive = forceWindow ? [] : await topLevel();
    if (alive.length) return alive[0];
    // Bounded: a wedged Firefox answers every create with a null context, and an
    // unbounded loop used to leak a window per retry.
    if (windowsOpened >= 2) return null;
    windowsOpened += 1;
    try {
      const { context } = await send("browsingContext.create", { type: "window" });
      return typeof context === "string" && context ? context : null;
    } catch (_) {
      return null;
    }
  }

  return {
    send,
    geckoId,
    uuid,
    consoleErrors,
    /** Resolves once every console error seen so far has had its origin looked up. */
    settleConsole: () => Promise.all(originLookups.splice(0)),
    url: (page) => `moz-extension://${uuid}/${page}`,
    async newPage() {
      // Tabs are created next to an ANCHOR: the session's initial top-level
      // context, which page.close() never closes. Without a reference Firefox
      // opens the tab in the "current" window; once that window is gone every
      // create fails with "no such frame DiscardedBrowsingContextError". If the
      // anchor is discarded anyway, re-anchor on any surviving top-level
      // context, or open a fresh window. A generic error response (first window
      // still being set up under load) is retried for a bounded time.
      const createDeadline = Date.now() + 20000;
      let context;
      let discarded = 0;

      for (;;) {
        try {
          const params = { type: "tab" };
          if (anchor) params.referenceContext = anchor;
          ({ context } = await send("browsingContext.create", params));
          if (typeof context !== "string" || !context) {
            throw new Error("browsingContext.create: no such frame (Firefox answered without a context id)");
          }
          break;
        } catch (error) {
          const answered = /^browsingContext\.create: /.test(error.message);
          if (!answered || Date.now() > createDeadline) {
            if (answered) error.message += await diagnostics();
            throw error;
          }
          if (/no such frame|Discarded|does no longer exist/i.test(error.message)) {
            // First re-anchor on a surviving context; if that is discarded too
            // (startup window swap), open a fresh window instead.
            discarded += 1;
            anchor = await reanchor(discarded > 1);
          }
          await sleep(discarded ? 250 : 500);
        }
      }

      return {
        context,
        async goto(url, settleMs = 1500) {
          await send("browsingContext.navigate", { context, url, wait: "complete" });
          await sleep(settleMs);
        },
        async evaluate(expression) {
          const result = await send("script.evaluate", {
            expression,
            target: { context },
            awaitPromise: true,
            resultOwnership: "none"
          });

          if (result.type === "exception") {
            throw new Error(result.exceptionDetails ? result.exceptionDetails.text : "evaluate threw");
          }

          return result.result ? result.result.value : undefined;
        },
        close: () => send("browsingContext.close", { context })
      };
    },
    async close() {
      try {
        ws.close();
      } catch (_) {
        /* already gone */
      }

      killTree(proc);
      liveProcs.delete(proc);
      await sleep(300);
      removeProfile(profile);
    }
  };
  }
}

function removeProfile(profile) {
  try {
    fs.rmSync(profile, { recursive: true, force: true, maxRetries: 3, retryDelay: 200 });
  } catch (_) {
    /* temp dir; Windows sometimes holds it briefly */
  }
}

module.exports = { launchFirefox, findFirefox, findInstalledFirefox, realBrowserRefusal, sleep, launchCount, liveCount, killTree };
