/**
 * FitShield platform shim — ANDROID (native APK / WebView).
 *
 * Implements the SAME `fitshield.*` contract as extension/browser-shim.js, but
 * delegates to a native bridge object (`Android`, an @JavascriptInterface)
 * backed by SharedPreferences + the app-blocking AccessibilityService. This keeps the web UI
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
 * The native `Android` bridge (see WebAppBridge.kt) exposes synchronous methods;
 * this shim wraps them to match the Promise-based fitshield.storage contract.
 */
(function (global) {
  "use strict";

  const A = global.Android;
  if (!A) {
    return; // not the Android WebView; browser-shim.js handles browsers.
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
    return parseValue(A.storageGet(key));
  }

  /**
   * Read a whole key list in ONE bridge hop.
   *
   * `storageGet` costs one synchronous @JavascriptInterface call plus one
   * JSON.parse PER KEY. `renderAppBlocking` asks for 9 keys, so 9 hops; the
   * list editors ask for 1 each; and `stats.get()` asks for 5 — on the
   * dashboard's 2s status poll, which made it 2.5 bridge hops a second for the
   * whole time the app was open. WebAppBridge answers from the in-memory
   * SharedPreferences map, so serving all of them together costs it one
   * JSONObject and collapses each of those reads to a single hop.
   *
   * The contract is byte-identical to reading the keys one at a time: the native
   * side returns the same RAW stored strings, keyed by name, and simply omits
   * any key it does not hold — so a missing key is absent from the object and
   * reads as `undefined` here, exactly as it does per-key. Each value is parsed
   * independently, so one corrupt preference still costs only itself.
   *
   * A native side without the method (an older APK shell than this bundle, or a
   * harness that stubs the bridge) falls back to the per-key path, so this is an
   * optimisation and never a requirement.
   */
  function readMany(keys) {
    const perKey = () => {
      const out = {};
      keys.forEach((k) => { out[k] = readKey(k); });
      return out;
    };

    if (!A.storageGetMany) {
      return perKey();
    }

    let raw;
    try {
      raw = JSON.parse(A.storageGetMany(JSON.stringify(keys)) || "{}");
    } catch (e) {
      raw = null;
    }
    if (!raw || typeof raw !== "object") {
      return perKey();
    }

    const out = {};
    keys.forEach((k) => { out[k] = parseValue(raw[k]); });
    return out;
  }

  // Decided as described at blocking.isEnabled below; a throwing bridge
  // propagates to the caller, which turns it into a rejection.
  function readEnabled() {
    const raw = A.storageGet("appBlockingEnabled");
    if (raw === null || raw === undefined) return Promise.resolve(true);
    // AppBlockPolicy.bool(def=true): trim, strip quotes, trim; fail closed, so only
    // a clear "false" (any case) is OFF. 1 / yes / null / garbage stay ON.
    const v = String(raw).trim().replace(/^"+|"+$/g, "").trim();
    return Promise.resolve(v.toLowerCase() !== "false");
  }

  // AppBlockPolicy.bool(def) over the RAW stored string: trim, strip quotes, trim.
  // def=true is OFF only for a clear "false"; def=false is ON only for a clear "true".
  function readFlag(key, def) {
    const raw = A.storageGet(key);
    if (raw === null || raw === undefined) return def;
    const v = String(raw).trim().replace(/^"+|"+$/g, "").trim().toLowerCase();
    return def ? v !== "false" : v === "true";
  }

  function allKeys() {
    try {
      const keys = JSON.parse(A.storageKeys() || "[]");
      return Array.isArray(keys) ? keys.filter((k) => typeof k === "string") : [];
    } catch (e) {
      return [];
    }
  }

  // Mirror chrome.storage.local.get(keys): string | string[] | object | null.
  // A throwing bridge REJECTS (never throws synchronously): callers that
  // .catch() the promise see the failure instead of an absent-looking value.
  function storageGet(keys) {
    try {
      return Promise.resolve(storageGetNow(keys));
    } catch (e) {
      return Promise.reject(e);
    }
  }

  function storageGetNow(keys) {
    const out = {};
    let list;
    let defaults = null;

    if (keys === null || keys === undefined) {
      list = allKeys();
    } else if (typeof keys === "string") {
      list = [keys];
    } else if (Array.isArray(keys)) {
      list = keys;
    } else if (typeof keys === "object") {
      defaults = keys;
      list = Object.keys(keys);
    } else {
      list = [];
    }

    const values = readMany(list);

    list.forEach((k) => {
      const value = values[k];
      if (value !== undefined) {
        out[k] = value;
      } else if (defaults && k in defaults) {
        out[k] = defaults[k];
      }
    });

    return out;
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

  // Run a native action, never throwing: a bridge call that throws is a failed
  // action ("bridge_error"), not a crashed UI.
  function callNative(fn) {
    try {
      return parseResult(fn());
    } catch (e) {
      return { ok: false, reason: "bridge_error" };
    }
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
    return A.storageSetChecked ? A.storageSetChecked(k, json) : A.storageSet(k, json);
  }

  function storageSet(obj) {
    return settle(Object.keys(obj || {}).map((k) => callNative(() => writeKey(k, JSON.stringify(obj[k])))));
  }

  function storageRemove(keys) {
    return settle((Array.isArray(keys) ? keys : [keys]).map((k) => callNative(() => A.storageRemove(k))));
  }

  // ---- values that cannot change while this process lives -------------------
  //
  // A.getVersion() is the APK's own versionName, which the native side reads via
  // PackageManager.getPackageInfo — a real binder round-trip to system_server.
  // It cannot change without this process being replaced, because installing a
  // new version kills it. Memoised so the dashboard's 2s poll never pays for it.
  // Only a usable answer is cached, so a bridge that is not ready yet is asked
  // again rather than pinned to "" for the rest of the session.
  let cachedVersion = null;

  function appVersion() {
    if (!cachedVersion) {
      cachedVersion = A.getVersion();
    }
    return cachedVersion;
  }

  global.fitshield = {
    platform: "android",

    storage: {
      get: storageGet,
      set: storageSet,
      remove: storageRemove,
      clear: () => settle([callNative(() => A.storageClear())]),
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
      getUILanguage: () => A.getUiLanguage()
    },

    tabs: {
      create: (url) => A.openUrl(url)
    },

    // Native app blocking (AccessibilityService). Settings are stored via
    // fitshield.storage; the service reads them. These expose the accessibility
    // enable-state + the count of blockable app packages.
    appBlocking: {
      available: true,
      accessibilityEnabled: () => Promise.resolve(!!(A.accessibilityEnabled && A.accessibilityEnabled())),
      // Device facts for the restricted-settings help. Each resolves null when
      // the bridge predates the method (older APKs) or the call throws, so the
      // page falls back to showing the help rather than guessing.
      sdkInt: () => { try { const v = typeof A.sdkInt === "function" ? Number(A.sdkInt()) : NaN; return Promise.resolve(Number.isFinite(v) ? v : null); } catch (e) { return Promise.resolve(null); } },
      installedFromPlayStore: () => { try { return Promise.resolve(typeof A.installedFromPlayStore === "function" ? A.installedFromPlayStore() === true : null); } catch (e) { return Promise.resolve(null); } },
      // openSettings does nothing until consentGiven() is true. Google's
      // prominent-disclosure rules require the explanation to be shown in the
      // app and accepted by an affirmative action BEFORE the request, so the
      // native side refuses an ungated call rather than trusting this page.
      openSettings: () => { if (A.openAccessibilitySettings) A.openAccessibilitySettings(); return Promise.resolve(); },
      consentGiven: () => Promise.resolve(!!(A.accessibilityConsentGiven && A.accessibilityConsentGiven())),
      recordConsent: () => { if (A.recordAccessibilityConsent) A.recordAccessibilityConsent(); return Promise.resolve(); },
      clearConsent: () => { if (A.clearAccessibilityConsent) A.clearAccessibilityConsent(); return Promise.resolve(); },
      // Whether FitShield may post notifications at all (the keep-alive
      // notification is the one that needs it).
      notificationsEnabled: () => Promise.resolve(A.notificationsEnabled ? !!A.notificationsEnabled() : true),
      openNotificationSettings: () => { if (A.openNotificationSettings) A.openNotificationSettings(); return Promise.resolve(); },
      packageCount: () => { try { return Promise.resolve(A.appPackageCount ? A.appPackageCount() : 0); } catch (e) { return Promise.resolve(0); } },
      list: () => { try { const apps = JSON.parse(A.blockableApps ? A.blockableApps() : "[]"); return Promise.resolve(Array.isArray(apps) ? apps : []); } catch (e) { return Promise.resolve([]); } },
      // "Display over other apps" — makes the block screen launch reliably.
      overlayEnabled: () => Promise.resolve(!!(A.overlayEnabled && A.overlayEnabled())),
      openOverlaySettings: () => { if (A.openOverlaySettings) A.openOverlaySettings(); return Promise.resolve(); },
      // Optional "background protection": an opt-in keep-alive foreground service
      // + battery-optimization exemption, for devices that freeze idle apps.
      keepAliveEnabled: () => Promise.resolve(!!(A.keepAliveEnabled && A.keepAliveEnabled())),
      setKeepAlive: (on) => (A.setKeepAlive ? settle([callNative(() => A.setKeepAlive(!!on))]) : Promise.resolve()),
      batteryUnrestricted: () => Promise.resolve(!!(A.batteryUnrestricted && A.batteryUnrestricted())),
      openBatterySettings: () => { if (A.openBatterySettings) A.openBatterySettings(); return Promise.resolve(); }
    },

    // Master switch for app blocking. Android blocks food-delivery APPS only (via
    // the AccessibilityService); websites are blocked by the browser extension.
    // The switch is the SharedPreferences key `appBlockingEnabled`, which
    // AppBlockPolicy.shouldBlock honours. Absent means ON, exactly like
    // AppBlockPolicy.isEnabled in Kotlin; only a stored `false` turns it off.
    blocking: {
      // Read RAW and decided exactly as AppBlockPolicy.bool() decides it: absent
      // means ON; otherwise ON unless the value, with whitespace and
      // surrounding quotes trimmed, is "false" (any case): it fails closed. Going through parseValue would read a
      // malformed value (e.g. from an imported backup) as absent, i.e. ON, while
      // Kotlin reads it as OFF — the dashboard would claim blocking that is not
      // happening.
      isEnabled: () => {
        try { return readEnabled(); } catch (e) { return Promise.reject(e); }
      },
      // Resolves { key: boolean } decided exactly as Kotlin decides each key.
      flags: (spec) => {
        try {
          const out = {};
          Object.keys(spec).forEach((k) => { out[k] = readFlag(k, !!spec[k]); });
          return Promise.resolve(out);
        } catch (e) { return Promise.reject(e); }
      },
      enable: () => storageSet({ appBlockingEnabled: true }),
      disable: () => storageSet({ appBlockingEnabled: false }),
      // Memoised: see appVersion() above. Polled every 2s by the dashboard.
      rulesVersion: () => Promise.resolve(appVersion())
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
      // An empty/absent passphrase means a plaintext backup (the historic call).
      export: (passphrase) => Promise.resolve(callNative(() => A.exportSettings(typeof passphrase === "string" ? passphrase : "")) || { ok: true }),
      import: () => {
        const r = A.importSettings ? callNative(() => A.importSettings()) : null;
        return Promise.resolve(Object.assign({ supported: true }, r || {}));
      },
      // Encrypted import: native asks for a passphrase with a native-result
      // {action:"import", status:"needs_passphrase"}; the page then calls these.
      importWithPassphrase: (passphrase) => {
        const r = A.importWithPassphrase ? callNative(() => A.importWithPassphrase(String(passphrase == null ? "" : passphrase))) : { ok: false, reason: "cryptoUnavailable" };
        return Promise.resolve(r || { ok: true });
      },
      cancelImport: () => {
        if (A.cancelImport) callNative(() => A.cancelImport());
        return Promise.resolve({ ok: true });
      }
    },

    theme: {
      getMode: () => storageGet(["themeMode"]).then((s) => s.themeMode || "system"),
      setMode: (mode) => storageSet({ themeMode: mode })
    },

    version: {
      get: () => Promise.resolve(appVersion())
    }
  };

  // Every promise-returning appBlocking method returns a promise even when the
  // bridge throws synchronously. State readers resolve a safe default (the
  // permission is reported as not held; notifications as not blocked, matching
  // an absent method); openers reject so the caller can say the action failed.
  (function guardAppBlocking(ab) {
    const fallbacks = {
      accessibilityEnabled: false, consentGiven: false, overlayEnabled: false,
      keepAliveEnabled: false, batteryUnrestricted: false, notificationsEnabled: true
    };
    Object.keys(ab).forEach((name) => {
      const fn = ab[name];
      if (typeof fn !== "function") return;
      ab[name] = function () {
        try {
          return fn.apply(ab, arguments);
        } catch (e) {
          return name in fallbacks ? Promise.resolve(fallbacks[name]) : Promise.reject(e);
        }
      };
    });
  })(global.fitshield.appBlocking);
})(typeof self !== "undefined" ? self : globalThis);
