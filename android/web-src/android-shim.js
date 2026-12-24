/**
 * FitShield platform shim — ANDROID (native APK / WebView).
 *
 * Implements the SAME `fitshield.*` contract as extension/browser-shim.js, but
 * delegates to a native bridge backed by SharedPreferences + the app-blocking AccessibilityService. This keeps the web UI
 * identical across platforms; only this shim and the native bridge are
 * Android-specific.
 *
 * LOCATION: this file lives in android/web-src/ (not extension/) because it is
 * Android-authored and consumed ONLY by the Android WebView bundle — it never
 * ships in the browser packages. tools/build-android.js copies it into
 * android/app/src/main/assets/web/, and tools/android-audit.js fails the build
 * if that bundled copy ever drifts from this canonical source — the same
 * no-fork/drift guarantee as the files reused from extension/.
 *
 * TRANSPORT. Two interchangeable ones sit behind a single `call(method, ...args)`
 * that always returns a Promise:
 *
 *  - MESSAGE (preferred): `window.fitshieldNative`, created by
 *    WebViewCompat.addWebMessageListener and pinned to the bundled origin (see
 *    NativeBridge.kt). Requests are `{id, method, args}`, replies
 *    `{id, ok, result | reason}`. Values that must be readable synchronously
 *    (UI language, version) come from `window.__fitshieldBoot`, which native
 *    injects before any page script runs.
 *  - LEGACY (fallback): the `Android` @JavascriptInterface object, used only when
 *    the device WebView lacks the message-listener features. Its methods are
 *    synchronous; `call` invokes them immediately and wraps the answer.
 */
(function (global) {
  "use strict";

  const legacy = global.Android || null;
  const messaging = !legacy && global.fitshieldNative && typeof global.fitshieldNative.postMessage === "function"
    ? global.fitshieldNative : null;
  if (!legacy && !messaging) {
    return; // not the Android WebView; browser-shim.js handles browsers.
  }
  const boot = (global.__fitshieldBoot && typeof global.__fitshieldBoot === "object") ? global.__fitshieldBoot : {};

  // ---- transport -------------------------------------------------------------
  const REPLY_TIMEOUT_MS = 20000;
  const pending = new Map();
  let nextId = 1;

  function bridgeError(reason) {
    const err = new Error("FitShield native bridge: " + reason);
    err.reason = reason;
    return err;
  }

  if (messaging) {
    messaging.onmessage = (event) => {
      let reply;
      try { reply = JSON.parse(event && event.data); } catch (e) { return; }
      const entry = reply && pending.get(reply.id);
      if (!entry) return;
      pending.delete(reply.id);
      clearTimeout(entry.timer);
      if (reply.ok) entry.resolve(reply.result); else entry.reject(bridgeError(reply.reason || "unknown"));
    };
  }

  // Does this transport know the method? A legacy bridge older than this bundle may
  // not; the message table is fixed by native, and an unknown name rejects.
  function has(method) {
    return legacy ? typeof legacy[method] === "function" : true;
  }

  function call(method, ...args) {
    if (legacy) {
      try {
        if (typeof legacy[method] !== "function") return Promise.reject(bridgeError("unknown_method"));
        return Promise.resolve(legacy[method](...args));
      } catch (e) {
        return Promise.reject(e);
      }
    }
    return new Promise((resolve, reject) => {
      const id = nextId++;
      const timer = setTimeout(() => { pending.delete(id); reject(bridgeError("timeout")); }, REPLY_TIMEOUT_MS);
      pending.set(id, { resolve, reject, timer });
      try {
        messaging.postMessage(JSON.stringify({ id, method, args }));
      } catch (e) {
        pending.delete(id);
        clearTimeout(timer);
        reject(e);
      }
    });
  }

  // An optional read: any failure (missing method, throw, timeout) is the fallback.
  function callOr(fallback, method, ...args) {
    return has(method) ? call(method, ...args).then((v) => v, () => fallback) : Promise.resolve(fallback);
  }

  // A stored value is a JSON string, or absent. An unparseable one reads as
  // absent rather than throwing — a corrupt preference must not take the UI down.
  function parseValue(raw) {
    if (raw === null || raw === undefined || raw === "") {
      return undefined;
    }
    try {
      return JSON.parse(raw);
    } catch (e) {
      return undefined;
    }
  }

  function readKey(key) {
    return call("storageGet", key).then(parseValue);
  }

  /**
   * Read a whole key list in ONE bridge hop.
   *
   * `renderAppBlocking` asks for 9 keys and `stats.get()` for 5 (on the dashboard's
   * 2s status poll), so a per-key read costs a hop each. The native side answers
   * from the in-memory SharedPreferences map, returning the same RAW stored
   * strings keyed by name and omitting any key it does not hold, so a missing key
   * reads as `undefined`, exactly as it does per-key. Each value is parsed
   * independently, so one corrupt preference still costs only itself.
   *
   * A bridge without the method (an older APK shell than this bundle, or a harness
   * that stubs it) falls back to the per-key path: an optimisation, never a
   * requirement.
   */
  function readMany(keys) {
    const perKey = () => Promise.all(keys.map(readKey)).then((vals) => {
      const out = {};
      keys.forEach((k, i) => { out[k] = vals[i]; });
      return out;
    });

    if (!has("storageGetMany")) {
      return perKey();
    }

    return call("storageGetMany", JSON.stringify(keys)).then((answer) => {
      let raw;
      try { raw = typeof answer === "string" ? JSON.parse(answer || "{}") : answer; } catch (e) { raw = null; }
      if (!raw || typeof raw !== "object") return perKey();
      const out = {};
      keys.forEach((k) => { out[k] = parseValue(raw[k]); });
      return out;
    }, () => perKey());
  }

  function allKeys() {
    return callOr("[]", "storageKeys").then((raw) => {
      try { return JSON.parse(raw || "[]"); } catch (e) { return []; }
    });
  }

  // Mirror chrome.storage.local.get(keys): string | string[] | object | null.
  function storageGet(keys) {
    let defaults = null;
    let names;   // an array, or a promise of one (the get-all path asks native)

    if (keys === null || keys === undefined) {
      names = allKeys();
    } else if (typeof keys === "string") {
      names = [keys];
    } else if (Array.isArray(keys)) {
      names = keys;
    } else if (typeof keys === "object") {
      defaults = keys;
      names = Object.keys(keys);
    } else {
      names = [];
    }

    return Promise.resolve(names).then((list) => readMany(list).then((values) => {
      const out = {};
      list.forEach((k) => {
        const value = values[k];
        if (value !== undefined) {
          out[k] = value;
        } else if (defaults && k in defaults) {
          out[k] = defaults[k];
        }
      });
      return out;
    }));
  }

  // Native action methods return {"action","ok","reason"?} as JSON (see the RESULT
  // CONTRACT in WebAppBridge.kt). An older bridge returns nothing, and that must
  // keep meaning "no failure was reported" — so only an explicit ok:false is a
  // failure; undefined, "", or text that is not an object are treated as success.
  function parseResult(raw) {
    if (raw === null || raw === undefined || raw === "") return null;
    if (typeof raw === "object") return raw;
    try {
      const r = JSON.parse(raw);
      return r && typeof r === "object" ? r : null;
    } catch (e) {
      return null;
    }
  }

  // Run a native action, never rejecting: a call that fails (throws, times out, is
  // refused) is a failed action ("bridge_error"), not a crashed UI. Resolves with the
  // parsed result object, or null when the bridge reported nothing.
  function action(method, ...args) {
    if (!has(method)) return Promise.resolve(null);
    return call(method, ...args).then(parseResult, () => ({ ok: false, reason: "bridge_error" }));
  }

  function failure(result) {
    const err = new Error("FitShield native action failed: " + (result.reason || "unknown"));
    err.reason = result.reason || "unknown";
    err.action = result.action || "";
    err.nativeResult = result;
    return err;
  }

  // Resolve when every call reported success (or reported nothing); otherwise
  // reject with the FIRST failure, after still attempting the rest so one bad key
  // cannot silently drop its neighbours.
  function settle(results) {
    const bad = results.find((r) => r && r.ok === false);
    return bad ? Promise.reject(failure(bad)) : Promise.resolve();
  }

  // storageSetChecked waits for the write to reach disk, so a full disk is
  // reported instead of lost; an older bridge without it uses storageSet.
  function writeKey(k, json) {
    return action(has("storageSetChecked") ? "storageSetChecked" : "storageSet", k, json);
  }

  function storageSet(obj) {
    return Promise.all(Object.keys(obj || {}).map((k) => writeKey(k, JSON.stringify(obj[k])))).then(settle);
  }

  function storageRemove(keys) {
    return Promise.all((Array.isArray(keys) ? keys : [keys]).map((k) => action("storageRemove", k))).then(settle);
  }

  // Run a fire-and-forget action: resolves once it was STARTED; a failure reaches
  // the page through the `fitshield:native-result` event, as before.
  function fire(method, ...args) {
    return action(method, ...args).then(() => undefined);
  }

  // ---- values that cannot change while this process lives -------------------
  //
  // The APK's versionName is a PackageManager binder round-trip natively and cannot
  // change without this process being replaced. Seeded from the boot values, else
  // fetched once; only a usable answer is cached, so a bridge that is not ready yet
  // is asked again rather than pinned to "" for the rest of the session.
  let cachedVersion = (typeof boot.version === "string" && boot.version) || null;

  function appVersion() {
    if (!cachedVersion && legacy && typeof legacy.getVersion === "function") {
      try { cachedVersion = legacy.getVersion() || null; } catch (e) { /* asked again later */ }
    }
    return cachedVersion || "";
  }

  function appVersionAsync() {
    if (cachedVersion) return Promise.resolve(cachedVersion);
    return call("getVersion").then((v) => { if (v) cachedVersion = v; return v; });
  }

  function uiLanguage() {
    if (typeof boot.uiLanguage === "string") return boot.uiLanguage;
    try { return legacy && typeof legacy.getUiLanguage === "function" ? legacy.getUiLanguage() : ""; } catch (e) { return ""; }
  }

  global.fitshield = {
    platform: "android",

    storage: {
      get: storageGet,
      set: storageSet,
      remove: storageRemove,
      clear: () => action("storageClear").then((r) => settle([r])),
      // Single WebView context: no cross-context change events needed. The UI
      // re-reads after actions / on resume.
      onChanged: () => {}
    },

    runtime: {
      // No background service worker on Android. Kept as a resolved no-op for
      // API parity.
      sendMessage: () => Promise.resolve(null),
      onMessage: () => {},
      // The WebView base is the bundled web/ dir, so relative paths resolve to
      // the bundled assets (e.g. _locales/en/messages.json).
      getURL: (path) => path,
      getManifest: () => ({ version: appVersion() })
    },

    i18n: {
      // Intentionally NO getMessage: with no native i18n, i18n.js switches to
      // override mode and loads the bundled _locales/<lang>/messages.json
      // (falling back to en). Exposing a getMessage here would make i18n.js
      // think the host localizes natively and render raw keys instead.
      getUILanguage: uiLanguage
    },

    tabs: {
      create: (url) => action("openUrl", url)
    },

    // Native app blocking (AccessibilityService). Settings are stored via
    // fitshield.storage; the service reads them. These expose the accessibility
    // enable-state + the count of blockable app packages.
    appBlocking: {
      available: true,
      accessibilityEnabled: () => callOr(false, "accessibilityEnabled").then(Boolean),
      // Device facts for the restricted-settings help. Each resolves null when
      // the bridge predates the method (older APKs) or the call fails, so the
      // page falls back to showing the help rather than guessing.
      sdkInt: () => {
        const known = Number(boot.sdkInt);
        if (boot.sdkInt != null && Number.isFinite(known)) return Promise.resolve(known);
        return callOr(null, "sdkInt").then((raw) => { const v = Number(raw); return raw != null && Number.isFinite(v) ? v : null; });
      },
      installedFromPlayStore: () => {
        if (typeof boot.installedFromPlayStore === "boolean") return Promise.resolve(boot.installedFromPlayStore);
        return callOr(null, "installedFromPlayStore").then((v) => (v === null ? null : v === true));
      },
      // openSettings does nothing until consentGiven() is true. Google's
      // prominent-disclosure rules require the explanation to be shown in the
      // app and accepted by an affirmative action BEFORE the request, so the
      // native side refuses an ungated call rather than trusting this page.
      openSettings: () => fire("openAccessibilitySettings"),
      consentGiven: () => callOr(false, "accessibilityConsentGiven").then(Boolean),
      recordConsent: () => fire("recordAccessibilityConsent"),
      clearConsent: () => fire("clearAccessibilityConsent"),
      // Whether FitShield may post notifications at all (the keep-alive
      // notification is the one that needs it).
      notificationsEnabled: () => callOr(true, "notificationsEnabled").then(Boolean),
      openNotificationSettings: () => fire("openNotificationSettings"),
      packageCount: () => callOr(0, "appPackageCount"),
      list: () => callOr("[]", "blockableApps").then((raw) => { try { return JSON.parse(raw); } catch (e) { return []; } }),
      // "Display over other apps" — makes the block screen launch reliably.
      overlayEnabled: () => callOr(false, "overlayEnabled").then(Boolean),
      openOverlaySettings: () => fire("openOverlaySettings"),
      // Optional "background protection": an opt-in keep-alive foreground service
      // + battery-optimization exemption, for devices that freeze idle apps.
      keepAliveEnabled: () => callOr(false, "keepAliveEnabled").then(Boolean),
      setKeepAlive: (on) => fire("setKeepAlive", !!on),
      batteryUnrestricted: () => callOr(false, "batteryUnrestricted").then(Boolean),
      openBatterySettings: () => fire("openBatterySettings")
    },

    // Master switch for app blocking. Android blocks food-delivery APPS only (via
    // the AccessibilityService); websites are blocked by the browser extension.
    // The switch is the SharedPreferences key `appBlockingEnabled`, which
    // AppBlockPolicy.shouldBlock honours. Absent means ON, exactly like
    // AppBlockPolicy.isEnabled in Kotlin; only a stored `false` turns it off.
    blocking: {
      // Read RAW and decided exactly as AppBlockPolicy.bool() decides it: absent
      // means ON; otherwise ON only when the value, with surrounding quotes
      // trimmed, is "true" (any case). Going through parseValue would read a
      // malformed value (e.g. from an imported backup) as absent, i.e. ON, while
      // Kotlin reads it as OFF — the dashboard would claim blocking that is not
      // happening.
      isEnabled: () => call("storageGet", "appBlockingEnabled").then((raw) => {
        if (raw === null || raw === undefined) return true;
        return String(raw).replace(/^"+|"+$/g, "").toLowerCase() === "true";
      }),
      enable: () => storageSet({ appBlockingEnabled: true }),
      disable: () => storageSet({ appBlockingEnabled: false }),
      // Memoised: see appVersionAsync() above. Polled every 2s by the dashboard.
      rulesVersion: appVersionAsync
    },

    // Only what a surface actually renders. `caloriesAvoided`, `avgMealCost`,
    // `avgMealCalories`, `mealStatsCustomized` and `currency` are no longer read
    // by any screen: the estimate row that used them presented an assumption as
    // an outcome and was removed. The stored values are NOT deleted — they stay
    // in SharedPreferences and the "Reset statistics & estimates" control still
    // sweeps them (see the STATS/SETTINGS lists in app.js) — they are simply no
    // longer handed to a page that has nothing truthful to do with them.
    stats: {
      get: () => storageGet([
        "blockedVisits", "blockedByDomain", "blockedByCategory", "blockedByCountry", "blockedByApp"
      ])
    },

    // Selections are stored locally (the app-blocking categories live in the UI).
    filters: {
      getSelected: () => storageGet(["enabledCountries", "enabledCategories"]),
      setSelected: (sel) => storageSet(sel || {})
    },

    recipes: {
      // The WHOLE document, not `d.recipes`. Keeping only that array dropped
      // all 42 quickAlternatives — half the catalog — and the taxonomy, which
      // is the category-to-craving mapping the shared selector runs on. Without
      // it Android could not use the selector at all and fell back to picking
      // by the length of the brand id.
      load: () => fetch(fitshield.runtime.getURL("data/recipes.json")).then((r) => r.json()),

      // Back-compatible: anything that wanted the flat array still gets one.
      loadEntries: () =>
        fetch(fitshield.runtime.getURL("data/recipes.json"))
          .then((r) => r.json())
          .then((d) => [...(d.recipes || []), ...(d.quickAlternatives || [])])
    },

    importExport: {
      // Export collects all settings/stats and hands them to the Android share
      // sheet (permission-free). Import opens the system document picker; the
      // native side merges the backup and reloads the UI when the user confirms.
      // Resolve with the start result ({ok:false, reason} when it could not start).
      // The final outcome arrives later as the `fitshield:native-result` event.
      export: () => action("exportSettings").then((r) => r || { ok: true }),
      import: () => action("importSettings").then((r) => Object.assign({ supported: true }, r || {}))
    },

    // Page-to-native notifications that are not data (kept out of the other
    // namespaces so app.js never needs the raw bridge object).
    native: {
      // Tell native the `fitshield:native-result` listener exists, so it
      // suppresses its own failure toasts. Never rejects.
      resultListenerReady: () => fire("resultListenerReady")
    },

    theme: {
      getMode: () => storageGet(["themeMode"]).then((s) => s.themeMode || "system"),
      setMode: (mode) => storageSet({ themeMode: mode })
    },

    version: {
      get: appVersionAsync
    }
  };

  // The block screen's actions. In the legacy transport native provides
  // `AndroidBlock` itself; over messages this is the same four-method surface.
  if (messaging && !global.AndroidBlock) {
    const quiet = (p) => p.then(() => undefined, () => undefined);
    global.AndroidBlock = {
      getInfo: () => call("block.getInfo"),
      unlock: (minutes) => quiet(call("block.unlock", Number(minutes) || 0)),
      leave: () => quiet(call("block.leave")),
      openFitShield: () => quiet(call("block.openFitShield"))
    };
  }
})(typeof self !== "undefined" ? self : globalThis);
