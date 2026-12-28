/**
 * FitShield lightweight i18n helper.
 *
 * Uses the standard Chrome/Google `chrome.i18n` localization data backed by
 * `_locales/<lang>/messages.json`. As of the platform-abstraction work it talks
 * to the host through `fitshield.*` (see browser-shim.js / android-shim.js)
 * rather than `chrome.*` directly, so the SAME i18n module runs unchanged in the
 * browser extension and in the Android WebView. Its public `FitShieldI18n` API
 * is unchanged.
 *
 * Two localization modes:
 *   - Browser default: strings come from `fitshield.i18n.getMessage()`, which the
 *     browser resolves from the user's UI locale (falling back to default_locale).
 *   - Manual override: the user pinned a language (or the Android host has no
 *     getMessage); the matching `_locales/<locale>/messages.json` is fetched once,
 *     cached, and used (with English cached as a fallback for any gap).
 *
 * Markup localization:
 *     <h1 data-i18n="settingsTitle"></h1>
 *     <input data-i18n-placeholder="searchSitePlaceholder">
 *     <button data-i18n-title="deliveryToggleTitle"></button>
 *     <span data-i18n-aria-label="removeShortcut"></span>
 *     <img data-i18n-alt="bmcAlt">
 *
 * Script localization:
 *     FitShieldI18n.t("messageKey", ["sub1", "sub2"]);
 *
 * Messages use positional substitutions $1..$9 (and $$ for a literal $).
 */
(function (global) {
  "use strict";

  // Stored override locale code. "" / "system" => browser default.
  const STORAGE_KEY = "uiLanguage";

  // Manual-override locales (must match the _locales folders).
  const SUPPORTED_LOCALES = [
    "en",
    "ja",
    "zh_CN",
    "ko",
    "hi",
    "es_419",
    "es",
    "fr",
    "de",
    "yue",
    "th",
    "pa",
    "ta",
    "zh_TW",
    "af",
    "sq",
    "eu",
    "be",
    "bg",
    "ca",
    "hr",
    "cs",
    "da",
    "nl",
    "et",
    "fi",
    "el",
    "hu",
    "is",
    "ga",
    "it",
    "lv",
    "lt",
    "mk",
    "mt",
    "no",
    "pl",
    "pt_PT",
    "ro",
    "ru",
    "sr",
    "sk",
    "sl",
    "sv",
    "tr",
    "uk",
    "cy",
    "bn",
    "gu",
    "kn",
    "ml",
    "mr",
    "ne",
    "or",
    "si",
    "te",
    "ur",
    "as",
    "id",
    "ms",
    "vi",
    "km",
    "lo",
    "my",
    "tl",
    "jv",
    "su",
    "ar",
    "fa",
    "he",
    "hy",
    "ka",
    "kk",
    "ky",
    "mn",
    "ps",
    "tg",
    "tk",
    "ug",
    "uz",
    "pt_BR",
    "sw",
    "am"
  ];

  // Host platform abstraction (browser-shim.js or android-shim.js defines it).
  const FS = global.fitshield;
  const hasI18n = !!(FS && FS.i18n && typeof FS.i18n.getMessage === "function");
  const hasRuntime = !!(FS && FS.runtime && typeof FS.runtime.getURL === "function");
  const hasStorage = !!(FS && FS.storage);

  let overrideLocale = "";          // "" => browser default via fitshield.i18n
  const localeCache = {};           // locale code -> { key: message } (parsed once)
  const changeListeners = new Set();

  function normalizeLocale(locale) {
    return SUPPORTED_LOCALES.includes(locale) ? locale : "";
  }

  // Resolve a device/browser locale tag (de_DE, zh_Hans_CN, nb_NO, fil_PH, es_MX,
  // en-US...) to a bundled locale code, or "". Only used for the device default;
  // stored user overrides stay exact-code validated by normalizeLocale.
  const LANGUAGE_ALIASES = { nb: "no", nn: "no", fil: "tl", iw: "he", in: "id", ji: "yi" };

  function resolveDeviceLocale(tag) {
    if (typeof tag !== "string" || !tag) {
      return "";
    }

    const parts = tag.replace(/-/g, "_").split("_").filter(Boolean);

    if (!parts.length || !/^[A-Za-z]{2,3}$/.test(parts[0])) {
      return "";
    }

    const exact = parts.map((p, i) => (i === 0 ? p.toLowerCase() : p)).join("_");

    if (normalizeLocale(exact)) {
      return exact;
    }

    const lang = parts[0].toLowerCase();
    const rest = parts.slice(1).map((p) => p.toLowerCase());
    const has = (v) => rest.includes(v);
    let mapped = "";

    if (lang === "zh") {
      mapped = has("hant") || has("tw") || has("hk") || has("mo") ? "zh_TW" : "zh_CN";
    } else if (lang === "yue") {
      mapped = "yue";
    } else if (lang === "es") {
      mapped = has("es") ? "es" : (rest.length && !(rest.length === 1 && /^[a-z]{4}$/.test(rest[0])) ? "es_419" : "es");
    } else if (lang === "pt") {
      mapped = has("pt") ? "pt_PT" : "pt_BR";
    } else {
      mapped = LANGUAGE_ALIASES[lang] || lang;
    }

    return normalizeLocale(mapped);
  }

  // Locale used when no override applies: "" where the host has a native
  // getMessage (it follows the browser), else the device language, else English.
  function defaultLocale() {
    if (hasI18n) {
      return "";
    }

    let ui = "";

    try {
      ui = (FS && FS.i18n && FS.i18n.getUILanguage) ? FS.i18n.getUILanguage() : "";
    } catch (error) {
      ui = "";
    }

    return resolveDeviceLocale(ui) || "en";
  }

  // Resolve placeholders (name -> content) into the message, one pass, the way
  // chrome.i18n does; the content typically holds $1..$9, applied afterwards.
  function expandPlaceholders(message, placeholders) {
    if (!placeholders || typeof placeholders !== "object") {
      return message;
    }

    const table = Object.create(null);

    Object.keys(placeholders).forEach((name) => {
      const entry = placeholders[name];

      if (entry && typeof entry.content === "string") {
        table[name.toLowerCase()] = entry.content;
      }
    });

    return message.replace(/\$\$|\$([A-Za-z0-9_@]+)\$/g, (match, name) => {
      if (match === "$$") {
        return match;
      }

      const content = table[name.toLowerCase()];
      return content === undefined ? match : content;
    });
  }

  // Resolve positional substitutions the way chrome.i18n does: $1..$9 and $$.
  function applySubstitutions(message, substitutions) {
    if (substitutions == null) {
      // Like chrome.i18n.getMessage: "$$" is a literal "$", "$1" has nothing to fill.
      return message.replace(/\$\$/g, "$");
    }

    const list = Array.isArray(substitutions) ? substitutions : [substitutions];

    return message.replace(/\$([1-9])|\$\$/g, (match, index) => {
      if (match === "$$") {
        return "$";
      }

      const value = list[Number(index) - 1];
      return value == null ? "" : String(value);
    });
  }

  // Fetch + cache a locale's messages map. Cached so we never reparse JSON.
  async function fetchLocaleMessages(locale) {
    if (localeCache[locale]) {
      return localeCache[locale];
    }

    if (!hasRuntime) {
      return null;
    }

    try {
      const response = await fetch(FS.runtime.getURL(`_locales/${locale}/messages.json`));

      if (!response.ok) {
        throw new Error(`status ${response.status}`);
      }

      const raw = await response.json();
      const map = Object.create(null);

      Object.keys(raw).forEach((key) => {
        map[key] = raw[key] && typeof raw[key].message === "string"
          ? expandPlaceholders(raw[key].message, raw[key].placeholders)
          : "";
      });

      localeCache[locale] = map;
      return map;
    } catch (error) {
      console.error(`Failed to load locale "${locale}":`, error);
      return null;
    }
  }

  // Translate a key. Override messages win; otherwise fitshield.i18n (browser
  // default). Falls back to English override cache, then the raw key, so a gap
  // stays visible rather than rendering blank.
  function t(key, substitutions) {
    if (!key) {
      return "";
    }

    if (overrideLocale) {
      const messages = localeCache[overrideLocale];

      if (messages && messages[key]) {
        return applySubstitutions(messages[key], substitutions);
      }

      const english = localeCache.en;

      if (english && english[key]) {
        return applySubstitutions(english[key], substitutions);
      }
    }

    if (hasI18n) {
      const message = FS.i18n.getMessage(key, substitutions);

      if (message) {
        return message;
      }
    }

    return key;
  }

  // -------------------------------------------------------------------------
  // Display names for internal identifiers
  //
  // A blocklist category ("fast_casual") and an ISO country code ("HK") are
  // storage keys, not English. Two surfaces print the SAME ones — the block
  // page's "why you were interrupted" panel and Settings' most-blocked lists —
  // and they used to print them differently: Settings resolved a localized name
  // while the block page title-cased the raw id, so one interruption read
  // "Fast_casual · US, HK" and the record of that same interruption read
  // "Fast Casual · United States, Hong Kong".
  //
  // Copying Settings' resolver onto the block page would have left the defect
  // intact — two implementations of one rule drift the moment either is touched.
  // Resolution therefore lives HERE, beside the message table it reads from,
  // because i18n.js is the one module every page already loads.
  // -------------------------------------------------------------------------

  // The locale display names resolve against, in the BCP-47 form Intl wants:
  // the pinned UI language, else the host's own locale.
  function displayLocale() {
    const active =
      shownOverride() ||
      (typeof navigator !== "undefined" ? navigator.language : "") ||
      (hasI18n && FS.i18n.getUILanguage ? FS.i18n.getUILanguage() : "") ||
      "en";

    return String(active).replace(/_/g, "-");
  }

  // Title-case a raw category id: "fast_casual" -> "Fast Casual". This is the
  // universal fallback, and it is only ever *approximately* right — correct for
  // "fast_casual", wrong for "b2b_marketplace", and English in every locale
  // either way. Every category the shipped blocklists carry has a catLabel key
  // (a test in locales.test.js keeps it that way), so this fires only for a
  // category added to the data ahead of its string.
  function prettifyCategory(category) {
    return String(category || "")
      .split(/[_\s]+/)
      .filter(Boolean)
      .map((word) => word.charAt(0).toUpperCase() + word.slice(1))
      .join(" ");
  }

  // Localized display name for a blocklist category id.
  function categoryName(category) {
    const pascal = String(category || "")
      .split(/[_\s]+/)
      .filter(Boolean)
      .map((word) => word.charAt(0).toUpperCase() + word.slice(1))
      .join("");
    const key = pascal ? `catLabel${pascal}` : "";

    if (key) {
      // `t` returns the key itself when nothing resolves, which is precisely the
      // "renders the KEY NAME at the user" failure — so an unresolved lookup
      // falls through to the prettified id instead.
      const localized = t(key);

      if (localized && localized !== key) {
        return localized;
      }
    }

    return prettifyCategory(category);
  }

  // Curated English short forms, mirroring FS Engine's getCountryName — which
  // names the country picker in Settings, on the same page that renders the
  // most-blocked country list. Intl agrees with the engine on all 111 codes the
  // shipped datasets carry except this one ("Hong Kong SAR China" is too verbose
  // for a chip), and a test pins the two namers together over every one of those
  // codes so a future divergence cannot appear silently.
  const COUNTRY_SHORT_FORMS = { HK: "Hong Kong" };

  // Building an Intl.DisplayNames is not free and the ranked lists resolve a
  // code per row on every render, so it is memoized — keyed by locale, which
  // means switching language invalidates it without anyone having to remember to.
  let regionNamer = null;
  let regionNamerLocale = "";

  function regionNamerFor(locale) {
    if (regionNamerLocale === locale) {
      return regionNamer;
    }

    regionNamerLocale = locale;
    regionNamer = null;

    try {
      if (typeof Intl !== "undefined" && typeof Intl.DisplayNames === "function") {
        regionNamer = new Intl.DisplayNames([locale], { type: "region" });
      }
    } catch (error) {
      // A locale tag Intl will not accept. The curated map / raw code answers.
      regionNamer = null;
    }

    return regionNamer;
  }

  // Localized country name from an ISO 3166-1 alpha-2 code. Unknown codes echo
  // themselves (e.g. XK), which is still better than an empty cell.
  function countryName(code) {
    const normalized = String(code || "").trim().toUpperCase();

    if (!normalized) {
      return "";
    }

    const locale = displayLocale();

    // English prefers the curated short form; every other locale prefers Intl,
    // so the name is actually translated rather than pinned to English.
    if (/^en(-|$)/i.test(locale) && COUNTRY_SHORT_FORMS[normalized]) {
      return COUNTRY_SHORT_FORMS[normalized];
    }

    const namer = regionNamerFor(locale);

    if (namer) {
      try {
        const name = namer.of(normalized);

        if (name && name !== normalized) {
          return name;
        }
      } catch (error) {
        // Not a well-formed region code for Intl — fall through.
      }
    }

    return COUNTRY_SHORT_FORMS[normalized] || normalized;
  }

  // Map of data attribute (camelCase dataset key) -> the literal attribute name
  // -> how to apply the string. The attribute name is written out rather than
  // derived from the camelCase key with a regex on every localizeDocument()
  // call, which is thousands of times per session for five constants.
  const TARGETS = [
    ["i18n", "data-i18n", (el, value) => { el.textContent = value; }],
    ["i18nPlaceholder", "data-i18n-placeholder", (el, value) => { el.setAttribute("placeholder", value); }],
    ["i18nTitle", "data-i18n-title", (el, value) => { el.setAttribute("title", value); }],
    ["i18nAriaLabel", "data-i18n-aria-label", (el, value) => { el.setAttribute("aria-label", value); }],
    ["i18nAlt", "data-i18n-alt", (el, value) => { el.setAttribute("alt", value); }]
  ];

  // One selector for all five, so localizeDocument walks the document once
  // instead of once per attribute. Settings has 518 elements, so the old
  // five-pass version touched ~2,590 to localize a few hundred.
  const TARGET_SELECTOR = TARGETS.map((entry) => "[" + entry[1] + "]").join(",");

  // Walk the document (or a subtree) and localize every tagged element.
  // Languages written right to left. FitShield ships all six, and until the
  // document says so the browser lays every one of them out left to right:
  // paragraphs align to the wrong edge, list markers sit on the wrong side, and
  // the whole screen reads as an untranslated English page with Arabic words in
  // it. Setting `dir` is what makes the CSS logical properties do their job.
  const RTL_LANGUAGES = ["ar", "fa", "he", "ps", "ug", "ur", "yi", "iw", "dv", "ku", "sd"];

  const RTL_SCRIPTS = ["arab", "hebr", "thaa", "syrc", "nkoo", "adlm", "rohg"];

  function isRtl(locale) {
    const parts = String(locale || "").toLowerCase().split(/[-_]/);
    // An explicit script subtag decides; otherwise fall back to the language.
    const script = parts.slice(1).find((x) => /^[a-z]{4}$/.test(x));
    if (script) return RTL_SCRIPTS.includes(script);
    return RTL_LANGUAGES.includes(parts[0]);
  }

  /**
   * Stamp the document with the language actually in effect and its direction.
   *
   * Also fixes a smaller correctness bug: every page is authored `<html lang="en">`,
   * so without this a screen reader announces Japanese or Arabic content in an
   * English voice whatever language the user picked.
   */
  // The pinned catalog actually in use: one whose messages failed to load is
  // shown in English.
  function shownOverride() {
    return overrideLocale && !localeCache[overrideLocale] && localeCache.en ? "en" : overrideLocale;
  }

  function applyDocumentLanguage() {
    if (typeof document === "undefined" || !document.documentElement) {
      return;
    }

    // A catalog that failed to load must not stamp its language or direction.
    const active =
      shownOverride() ||
      ((FS && FS.i18n && FS.i18n.getUILanguage) ? FS.i18n.getUILanguage() : "") ||
      "en";

    document.documentElement.lang = String(active).replace(/_/g, "-");
    document.documentElement.dir = isRtl(active) ? "rtl" : "ltr";
  }

  function localizeDocument(root) {
    // No document (a worker or a test harness): nothing to localize.
    if (!root && typeof document === "undefined") return;
    const scope = root || document;

    if (!root) {
      applyDocumentLanguage();
    }

    // Collect every tagged element in a single pass, then dispatch per element
    // on the attributes it actually carries. Equivalent to the previous
    // attribute-at-a-time walk: querySelectorAll returns document order either
    // way, t() is pure, and the five appliers touch five independent things
    // (textContent plus four attributes), so per-element ordering cannot differ
    // from per-attribute ordering in the result.
    scope.querySelectorAll(TARGET_SELECTOR).forEach((element) => {
      const data = element.dataset;

      for (let i = 0; i < TARGETS.length; i += 1) {
        const key = TARGETS[i][0];

        if (data[key] === undefined) {
          continue;
        }

        const value = t(data[key]);

        // t() answers with the KEY when nothing resolves. Writing that would
        // replace the authored English fallback with a raw identifier, so an
        // unresolved key leaves the markup as it was.
        if (value && value !== data[key]) {
          TARGETS[i][2](element, value);
        }
      }
    });
  }

  function onChange(listener) {
    changeListeners.add(listener);
    return () => changeListeners.delete(listener);
  }

  function notify() {
    changeListeners.forEach((listener) => {
      try {
        listener(overrideLocale);
      } catch (error) {
        console.error("i18n change listener failed:", error);
      }
    });
  }

  // Apply a language: load its messages (plus English as fallback), re-localize
  // the static DOM, and notify pages so they can re-render dynamic strings.
  let languageToken = 0;

  async function setLanguage(locale, options) {
    const opts = options || {};
    const normalized = normalizeLocale(locale);
    const effective = normalized || defaultLocale();
    const token = ++languageToken;
    const previousLocale = overrideLocale;
    overrideLocale = effective;

    if (effective) {
      await fetchLocaleMessages(effective);

      if (effective !== "en") {
        await fetchLocaleMessages("en");
      }
    }

    // A newer call superseded this one: it must neither persist nor render.
    if (token !== languageToken) {
      return normalized;
    }

    if (opts.persist && hasStorage) {
      try {
        await FS.storage.set({ [STORAGE_KEY]: normalized });
      } catch (error) {
        console.error("Failed to persist language:", error);

        // The choice is not saved: do not keep showing it. Show the stored
        // language (unless a newer call already took over) and tell the caller.
        // Not the previous one, which may itself never have been saved.
        let restored = previousLocale;

        try {
          const result = await FS.storage.get([STORAGE_KEY]);
          restored = normalizeLocale(result[STORAGE_KEY] || "") || defaultLocale();

          if (restored) {
            await fetchLocaleMessages(restored);
          }
        } catch (readError) {
          console.error("Failed to read stored language:", readError);
        }

        if (token === languageToken) {
          overrideLocale = restored;
          localizeDocument();
          notify();
        }

        throw error;
      }

      if (token !== languageToken) {
        return normalized;
      }
    }

    localizeDocument();
    notify();
    return normalized;
  }

  function getLanguage() {
    return overrideLocale;
  }

  async function init() {
    let stored = "";

    if (hasStorage) {
      try {
        const result = await FS.storage.get([STORAGE_KEY]);
        stored = typeof result[STORAGE_KEY] === "string" ? result[STORAGE_KEY] : "";
      } catch (error) {
        console.error("Failed to read stored language:", error);
      }
    }

    // On a host without a native getMessage (e.g. Android), force the override
    // path so strings come from the bundled _locales files.
    await setLanguage(stored);
  }

  // Keep any open surface (popup, settings, block screen) in sync when the
  // language changes in another context.
  if (hasStorage && FS.storage.onChanged) {
    FS.storage.onChanged((changes) => {
      if (!changes[STORAGE_KEY]) {
        return;
      }

      const next = normalizeLocale(changes[STORAGE_KEY].newValue || "");

      if ((next || defaultLocale()) !== overrideLocale) {
        setLanguage(next);
      }
    });
  }

  // ready resolves once the stored language has been applied, so pages can
  // gate their first dynamic render on it and avoid a flash of the wrong locale.
  const ready = init();

  global.FitShieldI18n = {
    t,
    localizeDocument,
    setLanguage,
    getLanguage,
    onChange,
    ready,
    isRtl,
    displayLocale,
    categoryName,
    countryName,
    SUPPORTED_LOCALES,
    STORAGE_KEY
  };
})(typeof self !== "undefined" ? self : globalThis);
