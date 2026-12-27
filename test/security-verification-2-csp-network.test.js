"use strict";
/**
 * Independent verification of the block-page provenance work, in a real browser
 * (CSP, no request leaves the machine, framing the block page). One of four files split from test/security-verification.test.js;
 * shared setup is in test/helpers/security-verification-harness.js, and the
 * header there explains the method. Skips (does not fail) when no Chromium is
 * present. Set FS_CHROME to point at a binary.
 */

const { test, assert, build, waitFor, launch, sleep, until, BLOCKED_URL, BLOCKED_KEY, stageOnce, hostileOrigin, extensionId, controlPage, waitForRules, NEGATIVE_MS, noBrowser } = require("./helpers/security-verification-harness.js");

async function frameTheBlockPage(extraCsp, options = {}) {
  const hostile = await hostileOrigin();
  const strip = options.withoutFrameAncestors === true;
  const dir = stageOnce(
    extraCsp ? `csp:${extraCsp}` : strip ? "csp:no-frame-ancestors" : "shipped",
    extraCsp
      ? (manifest) => {
          manifest.content_security_policy.extension_pages += `; ${extraCsp}`;
        }
      : strip
        ? (manifest) => {
            manifest.content_security_policy.extension_pages = manifest.content_security_policy.extension_pages
              .split(";")
              .map((part) => part.trim())
              .filter((part) => !part.startsWith("frame-ancestors"))
              .join("; ");
          }
        : null
  );
  const browser = await launch({ extensionDir: dir });

  try {
    const id = await extensionId(browser, dir);
    const attacker = await browser.newPage();
    await attacker.goto(`${hostile.origin}/evil.html`, 800);
    await attacker.evaluate(`(async () => {
      const f = document.createElement("iframe");
      f.style.width = "1px"; f.style.height = "1px";
      f.src = "chrome-extension://${id}/warning.html?site=${BLOCKED_KEY}";
      document.body.appendChild(f);
      await new Promise(r => { f.onload = r; setTimeout(r, 3500); });
      return 1;
    })()`);

    // The block page is an out-of-process iframe, so it is a TARGET rather than
    // a child in the parent's frame tree. Attach to it and read it from inside.
    const target = (await browser.cdp.send("Target.getTargets")).targetInfos.find((entry) =>
      entry.url.includes("warning.html")
    );

    if (!target) {
      return { framed: false, detail: "no target for the block page at all" };
    }

    const { sessionId } = await browser.cdp.send("Target.attachToTarget", {
      targetId: target.targetId,
      flatten: true
    });
    await browser.cdp.send("Runtime.enable", {}, sessionId).catch(() => {});
    const inside = JSON.parse(
      (
        await browser.cdp.send(
          "Runtime.evaluate",
          {
            expression: `JSON.stringify({
              href: location.href,
              textLength: (document.body ? document.body.innerText : "").length,
              hasRuntime: typeof chrome !== "undefined" && !!(chrome.runtime && chrome.runtime.id),
              hasTimer: !!document.getElementById("timer")
            })`,
            returnByValue: true
          },
          sessionId
        )
      ).result.value
    );

    return { framed: inside.hasRuntime && inside.href.startsWith("chrome-extension://"), detail: inside };
  } finally {
    await browser.close();
    await hostile.close();
  }
}

async function recordNetwork(browser) {
  const sessions = new Map();
  const requests = [];
  const responses = [];

  browser.cdp.ws.addEventListener("message", (event) => {
    const message = JSON.parse(typeof event.data === "string" ? event.data : String(event.data));

    if (message.method === "Target.attachedToTarget") {
      const { sessionId, targetInfo } = message.params;
      sessions.set(sessionId, targetInfo);
      browser.cdp.send("Network.enable", {}, sessionId).catch(() => {});
      browser.cdp.send("Runtime.runIfWaitingForDebugger", {}, sessionId).catch(() => {});
      return;
    }

    if (message.method === "Network.requestWillBeSent") {
      requests.push({ url: message.params.request.url, session: sessions.get(message.sessionId) || null });
    }

    if (message.method === "Network.responseReceived") {
      responses.push({
        url: message.params.response.url,
        remoteIP: message.params.response.remoteIPAddress || "",
        session: sessions.get(message.sessionId) || null
      });
    }
  });

  await browser.cdp.send("Target.setAutoAttach", {
    autoAttach: true,
    waitForDebuggerOnStart: false,
    flatten: true
  });

  return {
    sessions,
    requests,
    responses,
    reset() {
      requests.length = 0;
      responses.length = 0;
    }
  };
}

const LOCAL_SCHEME = /^(chrome-extension|about|data|blob|devtools|chrome):/;
const LOCAL_ADDRESS = (ip) => ip === "" || ip === "127.0.0.1" || ip === "::1" || ip === "0.0.0.0";

test("the extension pages work under the declared CSP, and load nothing remote", { concurrency: 1 }, async (t) => {
  if (noBrowser) {
    t.skip(noBrowser);
    return;
  }

  const hostile = await hostileOrigin();
  t.after(() => hostile.close());

  const shipped = stageOnce("shipped", null);
  const browser = await launch({ extensionDir: shipped });

  // Every CDP event on the shared socket, so console and security errors are
  // read from the browser rather than guessed at.
  const events = [];
  browser.cdp.ws.addEventListener("message", (event) => {
    const message = JSON.parse(typeof event.data === "string" ? event.data : String(event.data));
    if (message.method) events.push(message);
  });

  try {
    const id = await extensionId(browser, shipped);

    // The six surfaces a user can reach, matching tools/browser-a11y-audit.js.
    const pages = [
      { file: "popup.html", needs: ["toggle", "status"] },
      { file: "settings.html", needs: ["protection-status"] },
      { file: "welcome.html", needs: ["dots"] },
      { file: `warning.html?site=${BLOCKED_KEY}`, needs: ["timer", "continue"] },
      { file: "whats-new.html", needs: ["releases"] },
      { file: "diagnostics.html", needs: ["banner"] }
    ];

    for (const { file, needs } of pages) {
      const page = await browser.newPage();
      await page.send("Log.enable", {});
      events.length = 0;
      await page.goto(`chrome-extension://${id}/${file}`, 2500);

      const health = JSON.parse(
        await page.evaluate(`JSON.stringify({
          title: document.title,
          text: document.body.innerText.replace(/\\s+/g, " ").trim().length,
          controls: document.querySelectorAll("button, input, select, textarea, [role=button]").length,
          sheets: document.styleSheets.length,
          missing: ${JSON.stringify(needs)}.filter(idAttr => !document.getElementById(idAttr))
        })`)
      );

      assert.ok(health.title.length > 0, `${file} rendered without a title`);
      assert.ok(health.text > 100, `${file} rendered almost no text (${health.text} chars) — the CSP may have broken it`);
      assert.ok(health.controls > 0, `${file} rendered no controls`);
      assert.ok(health.sheets > 0, `${file} applied no stylesheet — style-src may be too tight`);
      assert.deepEqual(health.missing, [], `${file} is missing elements it is built around`);

      // The measurement that found the original hole: a remote image loaded.
      const injected = JSON.parse(
        await page.evaluate(`(async () => {
          const out = {};
          const race = (p, ms) => Promise.race([p, new Promise(r => setTimeout(() => r("timeout"), ms))]);
          out.img = await race(new Promise(r => {
            const i = new Image();
            i.onload = () => r("LOADED"); i.onerror = () => r("blocked");
            i.src = "${hostile.origin}/pixel.png";
          }), 2000);
          try { const res = await fetch("${hostile.origin}/data.json"); out.fetch = "LOADED " + res.status; }
          catch (e) { out.fetch = "blocked"; }
          out.script = await race(new Promise(r => {
            const s = document.createElement("script");
            s.onload = () => r("LOADED"); s.onerror = () => r("blocked");
            s.src = "${hostile.origin}/remote.js";
            document.head.appendChild(s);
          }), 2000);
          try { eval("1+1"); out.eval = "ALLOWED"; } catch (e) { out.eval = "blocked"; }
          try { new Function("return 1")(); out.newFunction = "ALLOWED"; } catch (e) { out.newFunction = "blocked"; }
          return JSON.stringify(out);
        })()`)
      );

      Object.entries(injected).forEach(([channel, verdict]) => {
        assert.ok(
          !String(verdict).startsWith("LOADED") && verdict !== "ALLOWED",
          `${file}: a remote ${channel} was ${verdict} — the CSP does not close this`
        );
      });

      // Nothing the page does on its own may produce a console error either. A
      // CSP that silently breaks a feature shows up here first.
      const errors = events
        .filter((event) => event.method === "Log.entryAdded")
        .map((event) => event.params.entry)
        .filter((entry) => entry.level === "error")
        .map((entry) => `${entry.source}: ${entry.text}`.replace(/\s+/g, " "))
        .filter((text) => !text.includes(hostile.origin));

      assert.deepEqual(errors, [], `${file} logged errors of its own:\n  ${errors.join("\n  ")}`);
      await page.close();
    }

    assert.deepEqual(
      hostile.requests,
      [],
      `the extension pages made ${hostile.requests.length} request(s) to a remote host: ${JSON.stringify(hostile.requests)}`
    );
  } finally {
    await browser.close();
  }
});

test("the whole product runs without one request leaving the machine", { concurrency: 1 }, async (t) => {
  if (noBrowser) {
    t.skip(noBrowser);
    return;
  }

  const shipped = stageOnce("shipped", null);
  const browser = await launch({ extensionDir: shipped });

  try {
    const id = await extensionId(browser, shipped);
    const control = await controlPage(browser, id);
    await waitForRules(control);

    const net = await recordNetwork(browser);

    // The worker is torn down between messages, so wake it and let it attach
    // before anything is measured — otherwise its requests are simply missed
    // and the test reports a silence it never listened for.
    await control.evaluate(`(async () => chrome.runtime.sendMessage({ type: "getDiagnostics" }))()`).catch(() => {});
    await until(
      async () =>
        [...net.sessions.values()].some(
          (target) => target.type === "service_worker" && target.url.includes(`${id}/background.js`)
        ),
      { what: "the service worker to attach", timeoutMs: 20000 }
    );
    net.reset();

    // ---- exercise the product, not a corner of it -------------------------
    const tab = await browser.newPage();
    await tab.goto(BLOCKED_URL, 2500);
    await until(async () => (await tab.evaluate("location.href")).includes("warning.html"), {
      what: "the block page",
      timeoutMs: 15000
    });
    await waitFor(async () => tab.evaluate(`!!document.getElementById("continue")`), { timeout: 15000, interval: 50 });

    const granted = JSON.parse(
      await tab.evaluate(`(async () => JSON.stringify(await chrome.runtime.sendMessage({
        type: "grantPass", site: new URLSearchParams(location.search).get("site"), presetId: "site10"
      })))()`)
    );
    assert.equal(granted.ok, true, "the exercise did not get as far as taking a pass");

    for (const file of ["popup.html", "settings.html", "welcome.html", "whats-new.html", "diagnostics.html"]) {
      const page = await browser.newPage();
      await page.goto(`chrome-extension://${id}/${file}`, 2200);
      await page.close();
    }

    const settings = await browser.newPage();
    await settings.goto(`chrome-extension://${id}/settings.html`, 2500);
    const exported = await settings.evaluate(
      `(async () => { try { await FitShieldBackup.downloadBackup(); return "ok"; } catch (e) { return "threw: " + e.message; } })()`
    );
    assert.equal(exported, "ok", "the backup export did not run, so it was not measured");
    // Negative: nothing may leave the extension. NEGATIVE_MS covers the export's own async work.
    await sleep(NEGATIVE_MS);

    // ---- what actually went out -------------------------------------------
    //
    // Attribution matters: this profile also runs Chrome's own component
    // extensions, and their traffic is not FitShield's. Only sessions whose
    // target belongs to THIS extension are FitShield.
    const ours = (entry) => entry.session && String(entry.session.url || "").startsWith(`chrome-extension://${id}/`);
    const fitshieldRequests = net.requests.filter(ours).filter((entry) => !LOCAL_SCHEME.test(entry.url));

    assert.deepEqual(
      fitshieldRequests.map((entry) => `${entry.session.type} -> ${entry.url}`),
      [],
      "a FitShield page or its service worker requested something off its own origin"
    );

    // The service worker on its own, named explicitly: it is the one context
    // that could phone home with no page open to notice.
    const workerRequests = net.requests
      .filter((entry) => entry.session && entry.session.type === "service_worker" && entry.session.url.includes(id))
      .filter((entry) => !LOCAL_SCHEME.test(entry.url));
    assert.deepEqual(workerRequests.map((entry) => entry.url), [], "the service worker made a network request");

    // And nothing anywhere in the browser was answered by a remote host. A
    // blocked navigation is redirected by declarativeNetRequest before the
    // request is issued, so even the user's own attempt to reach the brand
    // never reaches it — the strongest form of the claim, and the one that
    // catches a redirect that silently stopped working.
    const remote = net.responses.filter((entry) => !LOCAL_ADDRESS(entry.remoteIP));
    assert.deepEqual(
      remote.map((entry) => `${entry.url} <- ${entry.remoteIP}`),
      [],
      "a response came back from a remote address during the exercise"
    );
  } finally {
    await browser.close();
  }
});

test("a hostile page can embed the running block page, and frame-ancestors stops it", { concurrency: 1 }, async (t) => {
  if (noBrowser) {
    t.skip(noBrowser);
    return;
  }

  // Two measurements, because only the pair means anything.
  //
  // `frame-ancestors` was left out of the manifest on the belief that Chrome
  // accepts the directive but does not apply it to a web-accessible resource.
  // Measured here against the built package: that is not what Chrome does.
  //
  //   shipped        the framed block page RUNS inside the hostile document —
  //                  extension origin, chrome.runtime.id present, its markup
  //                  and countdown built.
  //   + the guard    the frame becomes chrome-error://chromewebdata/ and no
  //                  extension context exists in it at all.
  //
  // Nothing is currently recorded through a framed page — senderSurface refuses
  // any sender with a frameId other than 0 — so this is not an open hole. It is
  // the evidence for the manifest decision, and it says the stated reason for
  // that decision does not hold.
  // The "before" run stages a copy with the directive REMOVED. It used to use
  // the shipped manifest, which was correct while the manifest omitted
  // frame-ancestors — and this measurement is why it no longer does. Left as it
  // was, the pair would have quietly stopped proving anything: the unguarded
  // half would report "did not load in a hostile frame" and the test would fail
  // for the reason the fix exists.
  const shipped = await frameTheBlockPage(null, { withoutFrameAncestors: true });
  assert.equal(
    shipped.framed,
    true,
    `the block page did not load in a hostile frame, so the guarded run proves nothing: ${JSON.stringify(shipped.detail)}`
  );
  assert.ok(shipped.detail.hasTimer, "the framed block page did not build its countdown");

  const guarded = await frameTheBlockPage("frame-ancestors 'none'");
  assert.equal(
    guarded.framed,
    false,
    `Chrome did not refuse the framing — frame-ancestors 'none' had no effect on a web-accessible resource: ${JSON.stringify(guarded.detail)}`
  );
  assert.equal(
    guarded.detail.hasRuntime,
    false,
    "the refused frame still had an extension context, so it was not really refused"
  );
});
