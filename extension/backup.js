/**
 * FitShield settings backup / restore.
 *
 * One JSON file holds everything durable from chrome.storage.local. Export
 * writes a download; import reads a file back. Entirely local — no network, no
 * account, no upload.
 *
 * Restore treats the file as hostile input, because it is: a backup can come
 * from anywhere, and it is written straight into the store the service worker
 * trusts. So it is size-limited, schema-checked, stripped of keys FitShield does
 * not own, scrubbed of prototype-polluting names, and applied only if the WHOLE
 * file validates — never half-written over a working profile.
 *
 * The parsing/validation helpers are pure so they can be unit-tested in Node;
 * the download/storage helpers are browser-only.
 */
(function (global) {
  "use strict";

  // Resolved LAZILY, on first use, not at load time.
  //
  // This file is loaded before fitshield-core.js on both pages that use it, so a
  // load-time binding resolved to null in the browser while still working in
  // Node (where `require` is available) — which meant restore silently skipped
  // normalization in production and only in production. Looking the global up
  // when it is actually needed makes the module independent of script order.
  let cachedCore = null;

  function getCore() {
    if (cachedCore) {
      return cachedCore;
    }

    if (typeof FitShieldCore !== "undefined") {
      cachedCore = FitShieldCore;
    } else if (typeof require === "function") {
      cachedCore = require("./fitshield-core.js");
    }

    return cachedCore;
  }

  const getRecords = () =>
    typeof FitShieldBlocklistRecords !== "undefined" ? FitShieldBlocklistRecords : require("./blocklist-records.js");

  const FILE_NAME = "fitshield-settings.json";
  const BACKUP_TYPE = "fitshield-settings-backup";

  // Backup payload schema version. 1 is every file written before the decision
  // flow existed; 2 adds the kitchen, custom alternatives, structured schedule,
  // friction profile, and the honest statistics shape.
  const SCHEMA_VERSION = 2;

  // A settings backup is a few kilobytes. Anything approaching a megabyte is
  // either corrupt or hostile, and parsing it would be the first thing to hurt.
  const MAX_BYTES = 2 * 1024 * 1024;

  /** Pure: true when a file of `size` bytes is within the import limit (check BEFORE reading it). */
  function checkFileSize(size) {
    return Number.isFinite(size) && size >= 0 && size <= MAX_BYTES;
  }

  // Everything FitShield owns and is worth carrying between installs. An
  // allowlist rather than a blocklist: a key nobody here recognises is dropped
  // instead of being written into the store the worker reads.
  const DURABLE_KEYS = [
    // schema
    "schemaVersion",
    // blocking
    "enabled",
    "timerSeconds",
    "passDurationMinutes",
    "passDailyLimit",
    "passCooldownMinutes",
    "frictionProfile",
    "askIntent",
    "repeatFrictionEnabled",
    "repeatExtraSeconds",
    // `repeatWindowMinutes` was here. Nothing in the product ever wrote it — no
    // control, no friction preset, not the install seed — so a backup could only
    // ever carry the one default, and restoring it would propagate a key the
    // runtime no longer reads onto every new device. It is a named constant now
    // (fitshield-core.js), which is what it always effectively was.
    // `settingsDelaySeconds` was here. It was written by the Strict profile,
    // documented as a cooling-off delay, unit-tested — and read by nothing. It
    // has been removed from the runtime, so carrying it in a backup would
    // propagate a retired key to every new device.
    "schedule",
    "scheduleEnabled",
    "scheduleStart",
    "scheduleEnd",
    "deliverySitesEnabled",
    "fastFoodSitesEnabled",
    "customSitesEnabled",
    "disabledDeliverySiteKeys",
    "disabledFastFoodSiteKeys",
    "customSites",
    "enabledCountries",
    "enabledCategories",
    "quickAccessCountries",
    "quickAccessCategories",
    // kitchen + alternatives
    "dietPreference",
    "pantry",
    "equipment",
    "avoidAllergens",
    "alternativeFavorites",
    "customAlternatives",
    // statistics
    "stats",
    "blockedByDomain",
    "blockedByCategory",
    "blockedByCountry",
    "showEstimates",
    "recapEnabled",
    // legacy counters, kept so an old backup restored into a new install still
    // carries the numbers the user watched grow
    "blockedVisits",
    "recipesChosen",
    "caloriesAvoided",
    "legacy",
    // presentation + preferences
    "theme",
    "themeMode",
    "cardOrder",
    "uiLanguage",
    "currency",
    "avgMealCost",
    "avgMealCalories",
    "mealStatsCustomized"
  ];

  // Deliberately NOT backed up:
  //   passes            — an active permission to reach a blocked site. Restoring
  //                       one on another machine, or days later, would silently
  //                       unblock something the user did not ask for right now.
  //   repeatHistory     — a short-lived, device-local behavioural window.
  //   recentAlternatives / dismissedAlternatives — rotation state, not settings.
  //   pendingAlternatives, lastSeenVersion, recapDismissedFor — install-local.
  //
  // `passLedger` (when passes were granted today, for the opt-in daily limit) is
  // in neither list. It is not DURABLE, so a file can never carry or inject it,
  // and it is not EXCLUDED, so applyImport does not remove it: an import must not
  // wipe today's count, or Replace would be a one-click bypass of the limit.
  const EXCLUDED_KEYS = [
    "passes",
    "siteBypasses",
    "repeatHistory",
    "recentAlternatives",
    "dismissedAlternatives",
    "pendingAlternatives",
    "lastSeenVersion",
    "recapDismissedFor"
  ];

  const PASS_LEDGER_KEY = "passLedger";
  const PASS_LIMIT_ENFORCED_KEY = "passLimitEnforced";
  const PASS_LIMIT_PENDING_KEY = "passLimitPending";

  const FORBIDDEN_KEYS = new Set(["__proto__", "constructor", "prototype"]);

  // How many settings the imported FILE carried, carried alongside the
  // normalized result. A symbol so that Object.keys, JSON.stringify and
  // chrome.storage.local.set all step straight over it.
  const SOURCE_COUNT = Symbol("fitshield.backup.sourceCount");
  // Settings the file carried that this build cannot represent exactly (never written, never counted).
  const NOT_CARRIED = Symbol("fitshield.backup.notCarried");
  // Settings that WERE written, but without some of the file's entries.
  const TRIMMED = Symbol("fitshield.backup.trimmed");

  // Android's `themeColors` ({bg, panel, text, accent, radius}) is not a durable key here, but it
  // is read on import and mapped onto the extension's `theme` object (normalizeImported).
  const CROSS_PLATFORM_KEYS = ["themeColors"];
  // Android's untouched light/dark presets: a themeColors equal to one is just "the default look",
  // which `themeMode` already carries, so it is not written as a custom theme.
  const ANDROID_THEME_PRESETS = [
    { bg: "#0d1117", panel: "#161c25" },
    { bg: "#f5f7fa", panel: "#ffffff" },
    { bg: "#f2f2ee", panel: "#fffdf7" }
  ];

  function isPlainObject(value) {
    return !!value && typeof value === "object" && !Array.isArray(value);
  }

  /**
   * Every rejection below is a reason a person can act on — "update FitShield",
   * "that file is 3 MB", "reload the page". They used to be thrown and then
   * discarded by the caller, which replaced all of them with one generic
   * "That file isn't a valid FitShield backup" — a message that is actively
   * wrong for a backup written by a NEWER FitShield, and that invites a user to
   * delete the only copy of their settings.
   *
   * The Error carries both forms: `message` is the English sentence (and what
   * the Node tests match on, since no i18n runtime exists there), and `i18nKey`
   * plus `i18nSubs` let a page render the same reason in the user's language.
   * This module deliberately does not depend on the i18n runtime itself — it is
   * pure, and is unit-tested outside a browser.
   */
  function backupError(i18nKey, message, substitutions) {
    const error = new Error(message);
    error.i18nKey = i18nKey;
    error.i18nSubs = (substitutions || []).map(String);
    return error;
  }

  function getVersion() {
    try {
      return typeof chrome !== "undefined" && chrome.runtime && chrome.runtime.getManifest
        ? chrome.runtime.getManifest().version
        : "";
    } catch (error) {
      return "";
    }
  }

  // Recursively strip prototype-polluting keys from anything parsed out of a
  // file. JSON.parse itself will happily produce a literal "__proto__" key.
  // Arrays are never cut here: MAX_BYTES already bounds what was parsed, and a cut
  // would drop the user's entries before anything could keep or report them. Each
  // setting is bounded by the code that normalizes it.
  function scrub(value, depth) {
    const level = depth || 0;

    if (level > 12) {
      return null;
    }

    if (Array.isArray(value)) {
      return value.map((item) => scrub(item, level + 1));
    }

    if (isPlainObject(value)) {
      const out = {};
      Object.keys(value).forEach((key) => {
        if (!FORBIDDEN_KEYS.has(key)) {
          out[key] = scrub(value[key], level + 1);
        }
      });
      return out;
    }

    return value;
  }

  // Imported JSON may carry objects with own non-function toString/valueOf keys;
  // the native Number()/String() throw a bare TypeError on those. Uncoercible
  // values read as NaN / "" so they fall through to the normal validation.
  function safeNumber(value) {
    try {
      return Number(value);
    } catch (error) {
      return NaN;
    }
  }

  function safeString(value) {
    try {
      return String(value);
    } catch (error) {
      return "";
    }
  }

  /**
   * Pull the durable settings into a wrapped, self-describing backup object.
   * The wrapper carries a format version, a creation timestamp, the application
   * version, and a count that acts as a cheap integrity check on restore.
   */
  async function collectBackup() {
    return wrapBackup(await chrome.storage.local.get(null));
  }

  function wrapBackup(all) {
    const settings = {};

    DURABLE_KEYS.forEach((key) => {
      if (Object.prototype.hasOwnProperty.call(all, key)) {
        settings[key] = all[key];
      }
    });

    return {
      _type: BACKUP_TYPE,
      schema: SCHEMA_VERSION,
      version: getVersion(),
      exportedAt: new Date().toISOString(),
      keyCount: Object.keys(settings).length,
      settings
    };
  }

  /**
   * Pure: validate a parsed object and return the settings map it carries.
   * Accepts the wrapped { settings: {...} } form AND a bare settings object,
   * because backups written before the wrapper existed are still in the wild.
   */
  function extractSettings(parsed) {
    const notABackup = () =>
      backupError("backupErrorNotBackup", "That file is not a FitShield backup.");

    if (!isPlainObject(parsed)) {
      throw notABackup();
    }

    const wrapped = isPlainObject(parsed.settings);
    const settings = wrapped ? parsed.settings : parsed;

    if (!isPlainObject(settings)) {
      throw notABackup();
    }

    if (wrapped && parsed._type && parsed._type !== BACKUP_TYPE) {
      throw notABackup();
    }

    // A schema newer than this build understands would be written blind.
    if (wrapped && safeNumber(parsed.schema) > SCHEMA_VERSION) {
      throw backupError(
        "backupErrorNewerFormat",
        `That backup was written by a newer version of FitShield (format ${parsed.schema}). Update FitShield, then import it.`,
        [parsed.schema]
      );
    }

    // A profile (wrapped or bare) stamped with a newer schemaVersion would be
    // re-stamped as current by normalizeImported, silently mislabelling data this
    // build does not understand. Reject it like a newer wrapper `schema`.
    const coreForSchema = getCore();
    const schemaKey = (coreForSchema && coreForSchema.SCHEMA_KEY) || "schemaVersion";
    const profileSchema = safeNumber(settings[schemaKey]);
    if (profileSchema > SCHEMA_VERSION) {
      throw backupError(
        "backupErrorNewerFormat",
        `That backup was written by a newer version of FitShield (format ${settings[schemaKey]}). Update FitShield, then import it.`,
        [settings[schemaKey]]
      );
    }

    const known = Object.keys(settings).filter(
      (key) => (DURABLE_KEYS.includes(key) || CROSS_PLATFORM_KEYS.includes(key)) && !EXCLUDED_KEYS.includes(key)
    );

    if (known.length === 0) {
      throw backupError("backupErrorNoSettings", "That backup contains no FitShield settings.");
    }

    // Android 1.0 wrote every stored value as its JSON text: "false",
    // "[\"pizza.example.com\"]", "\"light\"". Its files are wrapped, carry
    // schema 1, and have neither keyCount nor valueFormat; every extension
    // export and every later Android export has keyCount. Read naively, each of
    // those strings has the wrong type, normalizeImported replaces it with the
    // default, and the restore wipes custom sites, stats, theme and the
    // schedule while reporting success. Decode them the way the Android
    // importer does: a string that is JSON text is the value it encodes. The
    // marker is required, so a bare or hand-wrapped map is never decoded.
    const legacyAndroid =
      wrapped &&
      parsed._type === BACKUP_TYPE &&
      parsed.valueFormat !== "typed" &&
      !Object.prototype.hasOwnProperty.call(parsed, "keyCount") &&
      (parsed.schema === undefined || safeNumber(parsed.schema) === 1);

    const cleaned = {};
    known.forEach((key) => {
      cleaned[key] = scrub(legacyAndroid ? decodeLegacyValue(settings[key]) : settings[key]);
    });

    return cleaned;
  }

  function decodeLegacyValue(value) {
    if (typeof value !== "string") {
      return value;
    }

    try {
      return JSON.parse(value);
    } catch (_error) {
      // Not JSON text: a plain string the old exporter wrote as is.
      return value;
    }
  }

  /**
   * Pure: parse JSON text into a validated settings map. Rejects oversized and
   * malformed input with a message a person can act on.
   */
  function parseBackup(text) {
    const source = stripBom(safeString(text == null ? "" : text));

    if (source.length === 0) {
      throw backupError("backupErrorEmptyFile", "That file is empty.");
    }

    if (source.length > MAX_BYTES) {
      const actualKb = Math.ceil(source.length / 1024);
      const limitKb = MAX_BYTES / 1024;

      throw backupError(
        "backupErrorTooLarge",
        `That file is too large to be a FitShield backup (${actualKb} KB; the limit is ${limitKb} KB).`,
        [actualKb, limitKb]
      );
    }

    let parsed;

    try {
      parsed = JSON.parse(source);
    } catch (error) {
      throw backupError("backupErrorInvalidJson", "That file isn't valid JSON.");
    }

    return extractSettings(parsed);
  }

  /**
   * Pure: guarantee every custom alternative in a list carries a DISTINCT id.
   *
   * Ids are what every surface keys on: preferences.js removes by id and the
   * block page favourites by id. `normalizeCustomAlternatives` deliberately
   * preserves whatever id an entry arrived with, and does not compare them — so
   * a hand-edited or third-party backup carrying three entries all with
   * `id: "dup"` imported as three entries all still called "dup", and deleting
   * one of the user's own recipes then silently deleted every entry sharing
   * that id, with no undo and no warning.
   *
   * A collision is re-issued a fresh id rather than dropped: the entry is the
   * user's own content and losing it would be the worse failure.
   */
  function withUniqueIds(entries) {
    const list = Array.isArray(entries) ? entries : [];
    const original = new Set(list.map((entry) => entry && entry.id));
    const taken = new Set();
    const stamp = Date.now().toString(36);

    return list.map((entry, index) => {
      if (!taken.has(entry.id)) {
        taken.add(entry.id);
        return entry;
      }

      // Same shape as the id sanitizeCustomAlternative mints, and checked
      // against BOTH the ids already kept and every id the file carried, so a
      // replacement can never collide with an entry further down the list.
      let attempt = 0;
      let candidate = `custom-${stamp}-${index}`;

      while (taken.has(candidate) || original.has(candidate)) {
        attempt += 1;
        candidate = `custom-${stamp}-${index}-${attempt}`;
      }

      taken.add(candidate);
      return { ...entry, id: candidate };
    });
  }

  /**
   * Pure: is a file's value of the right kind for this setting? core.readSettings
   * turns anything else into the default, and writing that default would erase
   * what the profile holds. A key that fails here is treated as not in the file.
   * A list or map that holds something, none of which survives, fails too.
   * Keys with no rule here are accepted.
   */
  function isCarriable(core, key, value) {
    const bool = (v) => typeof v === "boolean";
    // An out-of-range number is still a number (the core clamps or defaults it).
    // A pass limit must also be finite: 1e999 reads as 0, which is a loosening.
    const numeric = (v) => typeof v === "number" || (typeof v === "string" && /^\s*-?\d+(\.\d+)?\s*$/.test(v));
    const limit = (v) => numeric(v) && Number.isFinite(Number(v));
    const list = (v, survivors) => Array.isArray(v) && (v.length === 0 || survivors(v).length > 0);
    const strings = (v) => list(v, (items) => items.filter((item) => typeof item === "string" && item.trim()));
    const known = (allowed) => (v) =>
      list(v, (items) => items.filter((item) => typeof item === "string" && allowed.includes(item.trim().toLowerCase())));
    const map = (v, normalize) => isPlainObject(v) && (Object.keys(v).length === 0 || Object.keys(normalize(v)).length > 0);
    const time = (v) => core.normalizeTime(v, null) !== null;

    const rules = {
      enabled: bool,
      askIntent: bool,
      repeatFrictionEnabled: bool,
      deliverySitesEnabled: bool,
      fastFoodSitesEnabled: bool,
      customSitesEnabled: bool,
      scheduleEnabled: bool,
      showEstimates: bool,
      recapEnabled: bool,
      timerSeconds: numeric,
      passDurationMinutes: numeric,
      passDailyLimit: limit,
      passCooldownMinutes: limit,
      repeatExtraSeconds: numeric,
      blockedVisits: numeric,
      recipesChosen: numeric,
      caloriesAvoided: numeric,
      legacy: isPlainObject,
      scheduleStart: time,
      scheduleEnd: time,
      frictionProfile: (v) => v === "custom" || core.FRICTION_PROFILE_IDS.includes(v),
      themeMode: (v) => core.THEME_MODE_OPTIONS.includes(v),
      dietPreference: (v) => typeof v === "string" && core.DIETS.includes(v.trim().toLowerCase()),
      schedule: (v) => {
        if (!isPlainObject(v) || !["always", "windows", undefined].includes(v.mode)) return false;
        if (v.mode === undefined && v.windows === undefined) return false;
        if (v.windows !== undefined && !Array.isArray(v.windows)) return false;
        const kept = core.normalizeSchedule(v).windows.length;
        return kept > 0 || (v.mode !== "windows" && !(v.windows && v.windows.length));
      },
      customSites: (v) => list(v, (items) => core.normalizeCustomSites(items, true)),
      customAlternatives: (v) => list(v, core.normalizeCustomAlternatives),
      disabledDeliverySiteKeys: strings,
      disabledFastFoodSiteKeys: strings,
      enabledCountries: strings,
      enabledCategories: strings,
      quickAccessCountries: strings,
      quickAccessCategories: strings,
      alternativeFavorites: strings,
      pantry: known(core.PANTRY_ITEMS),
      equipment: known(core.EQUIPMENT_ITEMS),
      avoidAllergens: (v) => list(v, (items) => core.readSettings({ avoidAllergens: items }).avoidAllergens),
      blockedByDomain: (v) => map(v, core.normalizeCountMap),
      blockedByCategory: (v) => map(v, core.normalizeCountMap),
      blockedByCountry: (v) => map(v, core.normalizeCountMap),
      stats: (v) =>
        isPlainObject(v) &&
        (v.totals === undefined || (isPlainObject(v.totals) && Object.values(v.totals).every(numeric))) &&
        (v.history === undefined ||
          list(v.history, (items) => core.normalizeStatHistory(items)) ||
          // Rows whose dates are unusable are dropped; the totals beside them are real.
          (v.totals !== undefined && Array.isArray(v.history) &&
            v.history.every((row) => isPlainObject(row) && typeof row.day === "string"))),
      theme: (v) => map(v, core.normalizeTheme),
      // Presentation keys core.readSettings does not know are copied raw, so each
      // is held to the type and range the page that writes it uses.
      uiLanguage: (v) => typeof v === "string" && (v === "" || v === "system" || /^[A-Za-z]{2,3}([_-][A-Za-z0-9]{2,8}){0,3}$/.test(v)),
      currency: (v) => typeof v === "string" && (v === "" || /^[A-Za-z]{3}$/.test(v)),
      avgMealCost: (v) => typeof v === "number" && Number.isFinite(v) && v >= 0 && v <= 1e7,
      avgMealCalories: (v) => typeof v === "number" && Number.isFinite(v) && v >= 0 && v <= 1e5,
      mealStatsCustomized: bool,
      cardOrder: (v) =>
        Array.isArray(v) && v.length <= 64 &&
        v.every((id) => typeof id === "string" && /^[A-Za-z0-9_-]{1,64}$/.test(id))
    };

    return !Object.prototype.hasOwnProperty.call(rules, key) || rules[key](value);
  }

  /**
   * Pure: the keys of `out` that hold less than the file did: an unusable or
   * out-of-range entry dropped, or a list cut at its cap. Repeats, case and
   * surrounding space are not losses, and neither is a null or blank entry.
   * Entries parked under `legacy` are reported there, not here.
   */
  function trimmedKeys(core, file, source, out) {
    const data = (v) => v !== null && v !== undefined && !(typeof v === "string" && !v.trim());
    const same = (text) => text;
    const lower = (text) => text.toLowerCase();
    // A value that is not a list at all is lost whole.
    const lost = (raw, kept, fold) => {
      if (!Array.isArray(raw)) return data(raw);
      const set = new Set(kept);
      return raw.some(
        (item) => data(item) && !((typeof item === "string" || typeof item === "number") && set.has(fold(String(item).trim())))
      );
    };
    const inRange = (v) => Number(v) >= 0 && Number(v) <= core.MAX_STAT_TOTAL;
    const lostKeys = (raw, kept) =>
      Object.keys(raw).some((key) => data(raw[key]) && !Object.prototype.hasOwnProperty.call(kept, key));

    const limits = core.CUSTOM_LIMITS;
    const long = (value, max) => core.cleanText(value, Infinity).length > max;
    const cutLines = (raw, count, length) => {
      if (!Array.isArray(raw)) return data(raw);
      const items = raw.filter(data);
      return (
        items.length > count ||
        items.some((item) => {
          const text = core.cleanText(isPlainObject(item) ? item.text || item.name : item, Infinity);
          return !text || text.length > length;
        })
      );
    };
    const cutAlternative = (entry) => {
      if (!data(entry)) return false;
      const [kept] = core.normalizeCustomAlternatives([entry]);
      return (
        !kept ||
        long(entry.name || entry.title, limits.name) ||
        long(entry.description, limits.description) ||
        cutLines(entry.ingredients, limits.ingredients, limits.ingredient) ||
        cutLines(entry.steps, limits.steps, limits.step) ||
        lost(entry.categories, kept.categories, lower) ||
        lost(entry.cravings, kept.cravings, lower) ||
        lost(entry.equipment, kept.equipment, lower)
      );
    };

    const checks = {
      alternativeFavorites: (raw, kept) => lost(raw, kept, same),
      // A list longer than the cap has every entry it does not show parked, so
      // only the shown ones are asked about.
      customAlternatives: (raw) =>
        Array.isArray(raw) &&
        (raw.length > limits.total
          ? raw.filter((entry) => core.sanitizeCustomAlternative(entry).ok).slice(0, limits.total)
          : raw
        ).some(cutAlternative),
      stats: (raw, kept) => {
        const days = new Set(kept.history.map((row) => row.day));
        const badCount = (counts) =>
          isPlainObject(counts) && Object.keys(kept.totals).some((event) => data(counts[event]) && !inRange(counts[event]));
        return (
          badCount(raw.totals) ||
          (Array.isArray(raw.history) &&
            raw.history.some(
              (row) =>
                data(row) &&
                (!isPlainObject(row) || typeof row.day !== "string" || !days.has(row.day.slice(0, 10)) || badCount(row))
            ))
        );
      },
      schedule: (raw, kept) => {
        const windows = (Array.isArray(raw.windows) ? raw.windows : []).filter(data);
        const badDay = (day) => !(Number.parseInt(safeString(day), 10) >= 0 && Number.parseInt(safeString(day), 10) <= 6);
        return (
          windows.length > kept.windows.length ||
          windows.some((w) => data(w.days) && (!Array.isArray(w.days) || w.days.some((day) => data(day) && badDay(day))))
        );
      },
      theme: lostKeys
    };
    ["disabledDeliverySiteKeys", "disabledFastFoodSiteKeys", "enabledCountries", "enabledCategories",
      "quickAccessCountries", "quickAccessCategories"].forEach((key) => {
      checks[key] = (raw, kept) => lost(raw, kept, same);
    });
    ["pantry", "equipment", "avoidAllergens"].forEach((key) => {
      checks[key] = (raw, kept) => lost(raw, kept, lower);
    });
    ["blockedByDomain", "blockedByCategory", "blockedByCountry"].forEach((key) => {
      checks[key] = (raw, kept) =>
        lostKeys(raw, kept) || Object.values(raw).some((v) => data(v) && Number(v) > core.MAX_STAT_TOTAL);
    });

    const has = (map, key) => Object.prototype.hasOwnProperty.call(map, key);
    const trimmed = Object.keys(checks).filter((key) => has(source, key) && has(out, key) && checks[key](source[key], out[key]));

    // Android's colours are written as `theme`.
    if (!has(source, "theme") && has(out, "theme") && isPlainObject(file.themeColors) && lostKeys(file.themeColors, out.theme)) {
      trimmed.push("theme");
    }

    return trimmed;
  }

  /**
   * Pure: run the imported map through the same normalization the runtime uses,
   * so a restore can never install a value the worker would then have to defend
   * against. A value of the wrong kind is left out and reported (notCarried), so
   * the profile keeps what it has; rejecting the whole file is handled in
   * parseBackup.
   */
  function normalizeImported(settings) {
    const core = getCore();

    // Refuse rather than degrade. Silently importing un-normalized settings is
    // exactly the failure this function exists to prevent, so if the shared
    // validator is genuinely unavailable the import stops here.
    if (!core) {
      throw backupError(
        "backupErrorValidatorMissing",
        "FitShield could not validate that backup (fitshield-core.js is not loaded). Reload and try again."
      );
    }

    // A value of the wrong kind is dropped BEFORE migration and normalization,
    // both of which would replace it with a default.
    const source = {};
    const notCarried = [];

    Object.keys(settings).forEach((key) => {
      if (key === core.SCHEMA_KEY || key === "themeColors" || isCarriable(core, key, settings[key])) {
        source[key] = settings[key];
      } else {
        notCarried.push(key);
      }
    });

    const DERIVED_FROM = {
      stats: ["blockedVisits", "recipesChosen", "caloriesAvoided"],
      schedule: ["scheduleEnabled", "scheduleStart", "scheduleEnd"],
      passes: ["siteBypasses"],
      alternativeFavorites: ["recipeFavorites"]
    };

    // A legacy key standing beside a newer form that was left out goes with it:
    // on its own it would rebuild that setting over what the profile holds.
    Object.keys(DERIVED_FROM).forEach((derived) => {
      if (notCarried.includes(derived)) {
        DERIVED_FROM[derived].forEach((key) => {
          if (Object.prototype.hasOwnProperty.call(source, key)) {
            delete source[key];
            notCarried.push(key);
          }
        });
      }
    });

    let uncounted = notCarried.length;

    // Bring an older file up to the current schema BEFORE normalizing it.
    //
    // This used to stamp SCHEMA_VERSION unconditionally at the end, which made
    // every restored file look already-migrated: migrateState then short-
    // circuited on `from >= SCHEMA_VERSION` and a 0.54 backup's blockedVisits /
    // recipesChosen were never translated into `stats`. The counters were
    // physically present in storage and every one of the seven cards read zero.
    const migrated = core.migrateState(source);
    const upgraded = migrated.error ? source : migrated.state;

    const normalized = core.readSettings(upgraded);
    const out = {};

    // Only write back keys the file actually carried, so importing a partial
    // backup does not reset everything else to a default. Note the migration is
    // NOT allowed to widen that set on its own — it fills in every default, and
    // adopting those would let a two-key backup overwrite the current profile's
    // schedule, passes and statistics.
    //
    // Android writes `theme` as a short text and its colours as `themeColors`;
    // this build stores an object, so the text is one of the values left out above.
    const keys = new Set(Object.keys(source));

    let mappedTheme = null;

    if (keys.has("themeColors")) {
      keys.delete("themeColors");
      const colors = isPlainObject(settings.themeColors) ? settings.themeColors : {};
      const hex = (v) => (typeof v === "string" && /^#[0-9a-f]{3,8}$/i.test(v.trim()) ? v.trim().toLowerCase() : null);
      const isPreset = ANDROID_THEME_PRESETS.some(
        (preset) => hex(colors.bg) === preset.bg && (colors.panel === undefined || hex(colors.panel) === preset.panel)
      );
      const candidate = core.normalizeTheme({
        bg: colors.bg,
        panel: colors.panel,
        text: colors.text,
        accent: colors.accent,
        radius: colors.radius
      });

      if (isPlainObject(source.theme)) {
        notCarried.push("themeColors");
        uncounted += 1;
      } else if (isPreset) {
        uncounted += 1;
      } else if (candidate.bg) {
        mappedTheme = candidate;
        // `theme` is written after all, so a text or damaged one is not "left out".
        const at = notCarried.indexOf("theme");
        if (at >= 0) notCarried.splice(at, 1);
      } else {
        notCarried.push("themeColors");
        uncounted += 1;
      }
    }

    // …with one exception per legacy translation: a key the migration DERIVED
    // from something the file carried belongs to that file's data, and dropping
    // it would throw the upgrade away again. Each DERIVED_FROM entry is "the key produced"
    // -> "the legacy keys that produce it".
    Object.keys(DERIVED_FROM).forEach((derived) => {
      const carriedASource = DERIVED_FROM[derived].some((key) =>
        Object.prototype.hasOwnProperty.call(source, key)
      );

      if (carriedASource && !Object.prototype.hasOwnProperty.call(source, derived)) {
        keys.add(derived);
      }
    });

    keys.forEach((key) => {
      if (Object.prototype.hasOwnProperty.call(normalized, key)) {
        out[key] = normalized[key];
      } else if (Object.prototype.hasOwnProperty.call(upgraded, key)) {
        out[key] = upgraded[key];
      }
    });

    // 0.54 always showed the calorie estimate, and migrateV1toV2 keeps the
    // panel on for a profile with a non-zero one. That is a derived key too,
    // but only when the migration set it: a file carrying caloriesAvoided: 0
    // says nothing about the panel and must not switch it off. Without this a
    // restored 0.54 backup hid the panel the same profile shows when upgraded
    // in place.
    if (
      !Object.prototype.hasOwnProperty.call(settings, "showEstimates") &&
      Object.prototype.hasOwnProperty.call(settings, "caloriesAvoided") &&
      normalized.showEstimates === true
    ) {
      out.showEstimates = true;
    }

    // Custom alternatives are re-validated individually: a hostile entry is
    // dropped rather than allowed to reach the renderer, and duplicate ids are
    // re-issued so deleting one entry cannot delete several.
    if (Object.prototype.hasOwnProperty.call(source, "customAlternatives")) {
      out.customAlternatives = withUniqueIds(core.normalizeCustomAlternatives(source.customAlternatives));
    }

    if (mappedTheme) {
      out.theme = mappedTheme;
    }

    // A file from an older build can hold custom sites this one refuses: they
    // are restored under legacy.customSites rather than left behind.
    // A list with no entry accepted is not carried, but its entries are still kept.
    const sites = settings.customSites;
    if (Array.isArray(sites) && core.normalizeCustomSites(sites, true).length < sites.length) {
      const { legacy } = getRecords().keepRefusedSites(core, {}, { customSites: sites, legacy: source.legacy });
      if (legacy) {
        out.legacy = legacy;
        // Kept, but not blocked (past the cap, or unusable): say so.
        // Its own name: `customSites` means the whole key was left out.
        notCarried.push("legacy.customSites");
      }
    }

    // Custom alternatives are kept the same way, unchanged: in a list longer
    // than the cap, every entry that is not among those shown.
    const alternatives = settings.customAlternatives;
    const extra = [];
    if (Array.isArray(alternatives) && alternatives.length > core.CUSTOM_LIMITS.total) {
      let shown = 0;
      alternatives.forEach((entry) => {
        if (shown < core.CUSTOM_LIMITS.total && core.sanitizeCustomAlternative(entry).ok) shown += 1;
        else if (entry !== null && !(typeof entry === "string" && !entry.trim())) extra.push(entry);
      });
    }
    if (extra.length) {
      out.legacy = getRecords().mergeLegacy(out.legacy || source.legacy, { customAlternatives: extra });
      notCarried.push("legacy.customAlternatives");
    }

    out[core.SCHEMA_KEY] = core.SCHEMA_VERSION;

    // How many of the USER'S settings this file carried. Recorded here because
    // it is the only place that can still see the file: by the time the caller
    // has the result, the migration has added `stats` (derived from a legacy
    // file's counters) and the schema marker, and neither is a setting the user
    // chose. A symbol key so it is invisible to Object.keys, to JSON, and to
    // chrome.storage.local.set — it can never be mistaken for data.
    Object.defineProperty(out, SOURCE_COUNT, {
      // The marker is FitShield's bookkeeping even when the file carried one,
      // so it is not one of "your settings" in either direction.
      value: Math.max(0, Object.keys(settings).filter((key) => key !== core.SCHEMA_KEY).length - uncounted),
      enumerable: false
    });
    Object.defineProperty(out, NOT_CARRIED, { value: notCarried, enumerable: false });
    Object.defineProperty(out, TRIMMED, { value: trimmedKeys(core, settings, source, out), enumerable: false });

    return out;
  }

  /**
   * Pure: how many of the user's settings a validated import actually carries.
   *
   * This is the one number a person gets to sanity-check a restore against, and
   * it has been wrong twice in the same direction. `normalizeImported` stamps
   * the internal schema marker onto every result, so counting its keys reported
   * an internal marker as one of "your settings". Excluding that key alone was
   * still wrong for the case the report actually named — a pre-0.55 backup —
   * because the migration ALSO adds `stats`, translated from the very
   * `blockedVisits` / `recipesChosen` keys already being counted. A six-setting
   * file reported seven either way.
   *
   * So the count now comes from the file, recorded while the file was still in
   * view. The key-counting path remains for a caller that hands over a map from
   * somewhere else.
   */
  function restoredCount(settings) {
    if (isPlainObject(settings) && Number.isFinite(settings[SOURCE_COUNT])) {
      return settings[SOURCE_COUNT];
    }

    const core = getCore();
    const schemaKey = core ? core.SCHEMA_KEY : "schemaVersion";

    return Object.keys(isPlainObject(settings) ? settings : {}).filter((key) => key !== schemaKey).length;
  }

  // The downloaded file's exact text. applyImport measures the same text, so the two cannot drift.
  const serializeBackup = (all) => JSON.stringify(wrapBackup(all), null, 2);

  const utf8Bytes = (text) => new TextEncoder().encode(text).length;

  // Browser: trigger a download of the current settings.
  async function downloadBackup() {
    const text = serializeBackup(await chrome.storage.local.get(null));
    const blob = new Blob([text], { type: "application/json" });
    const url = URL.createObjectURL(blob);
    const anchor = document.createElement("a");

    anchor.href = url;
    anchor.download = FILE_NAME;
    document.body.appendChild(anchor);
    anchor.click();
    anchor.remove();
    URL.revokeObjectURL(url);
  }

  /**
   * Browser: write an ALREADY-VALIDATED settings map into storage.
   *
   * Split out from `importFromText` so a caller can validate a file, show the
   * user exactly what is about to happen, wait for a yes, and only then write.
   * Import is the one destructive action in Settings, and it used to go straight
   * from file-pick to write with no confirmation at all.
   *
   * Returns the count of the user's settings restored.
   */
  async function applyImport(settings) {
    // An imported limit or cooldown goes through the same rule as any other
    // change: stricter values apply now, looser ones are held until the next
    // local midnight (passLimitPending). A file can never carry the pending or
    // enforced record itself (neither is a DURABLE key).
    const toWrite = { ...settings };
    let pendingToWrite = null;
    const core = getCore();
    const hasLimitKey = "passDailyLimit" in toWrite || "passCooldownMinutes" in toWrite;

    if (hasLimitKey && core && typeof core.resolvePassLimits === "function") {
      const current = await chrome.storage.local.get([
        "passDailyLimit",
        "passCooldownMinutes",
        PASS_LIMIT_ENFORCED_KEY,
        PASS_LIMIT_PENDING_KEY
      ]);
      const now = Date.now();
      const settled = core.resolvePassLimits({
        stored: current,
        enforced: current[PASS_LIMIT_ENFORCED_KEY],
        pending: current[PASS_LIMIT_PENDING_KEY],
        now
      });
      const given = (value) => typeof value === "number" && Number.isFinite(value);
      const result = core.resolvePassLimits({
        stored: {
          passDailyLimit: given(toWrite.passDailyLimit) ? toWrite.passDailyLimit : settled.effective.passDailyLimit,
          passCooldownMinutes: given(toWrite.passCooldownMinutes)
            ? toWrite.passCooldownMinutes
            : settled.effective.passCooldownMinutes
        },
        enforced: settled.effective,
        pending: settled.pending,
        now,
        explicit: { limit: given(toWrite.passDailyLimit), cooldown: given(toWrite.passCooldownMinutes) }
      });

      toWrite.passDailyLimit = result.effective.passDailyLimit;
      toWrite.passCooldownMinutes = result.effective.passCooldownMinutes;
      toWrite[PASS_LIMIT_ENFORCED_KEY] = { ...result.effective };
      pendingToWrite = result.pending;
      if (pendingToWrite) {
        toWrite[PASS_LIMIT_PENDING_KEY] = pendingToWrite;
      }
    }

    // A newer build's profile keeps the fields this build does not know: merge
    // the restored records onto the stored ones (see mergeOntoNewer).
    const records = typeof FitShieldBlocklistRecords !== "undefined" ? FitShieldBlocklistRecords : null;
    if (records && core && core.storedVersion(await chrome.storage.local.get(["schemaVersion"])) > core.SCHEMA_VERSION) {
      const keys = records.NEWER_MERGE_KEYS.filter((key) => key in toWrite);
      const stored = await chrome.storage.local.get(keys);
      keys.forEach((key) => { toWrite[key] = records.mergeOntoNewer(key, stored[key], toWrite[key]); });
    }
    // A file's `legacy` is added to what the profile preserved, never written over it.
    const all = await chrome.storage.local.get(null);
    if ("legacy" in toWrite) {
      toWrite.legacy = getRecords().mergeLegacy(all.legacy, toWrite.legacy);
      if (!Object.keys(toWrite.legacy).length) delete toWrite.legacy;
    }
    // No restore may leave a profile whose own backup is too large to import, whatever
    // makes it large. Refused here, before anything is written or removed. One that does
    // not make the backup bigger is never refused, so an oversized profile can shrink.
    const next = serializeBackup({ ...all, ...toWrite });
    // UTF-8 is at most three bytes per UTF-16 unit, so a short text needs no encoding.
    const size = next.length * 3 > MAX_BYTES ? utf8Bytes(next) : 0;
    if (size > MAX_BYTES && size > utf8Bytes(serializeBackup(all))) {
      const sizes = [Math.ceil(size / 1024), MAX_BYTES / 1024];
      throw backupError(
        "backupErrorTooLargeAfterMerge",
        `Nothing was changed. After restoring this backup, your own backup would be too large to restore (${sizes[0]} KB; the limit is ${sizes[1]} KB).`,
        sizes
      );
    }

    // A stale pending change is dropped BEFORE the new limits are written: a crash
    // between the two leaves the old limit, never a new limit beside a stale
    // loosening that would win at midnight. It is derived limit state, not user
    // data, so losing it on a rejected write only means the loosening is re-asked.
    if (!toWrite[PASS_LIMIT_PENDING_KEY] && toWrite[PASS_LIMIT_ENFORCED_KEY]) {
      await chrome.storage.local.remove([PASS_LIMIT_PENDING_KEY]);
    }

    // WRITE FIRST for everything else. Nothing is removed until the new settings are safely stored,
    // so a rejected write (quota, storage fault) leaves the user's passes and
    // every existing setting exactly as they were.
    await chrome.storage.local.set(toWrite);

    // Only now clear the install-local keys a restore should not inherit (most
    // importantly any active pass, which would otherwise unblock a site the user
    // is not looking at) in one removal call.
    const doomed = EXCLUDED_KEYS.filter((key) => !(key in toWrite));
    if (doomed.length > 0) {
      try {
        await chrome.storage.local.remove(doomed);
      } catch (error) {
        const detail = error && error.message ? error.message : String(error);
        const failure = new Error(
          "Your settings were restored, but the old passes and temporary state could not be cleared (" + detail + "). Import again to finish."
        );
        failure.settingsWritten = true;
        failure.restored = restoredCount(settings);
        throw failure;
      }
    }

    return restoredCount(settings);
  }

  /**
   * Erase every FitShield key EXCEPT the pass ledger and the pass-limit hold records
   * ("Reset everything"). `storage.local.clear()` would take today's grant record with
   * it, and a reset would then be a one-click way past the daily pass limit; erasing the
   * enforced and pending records would be the same bypass for the limit itself. The
   * limit and cooldown VALUES are removed (the reset to the defaults, 0/0), and the worker
   * treats that as the loosening it is: it keeps the enforced limits in force and holds
   * the change until the next local midnight, exactly as for "Reset blocking options".
   * Only uninstalling clears the ledger. A failed removal leaves what it could not erase.
   */
  async function resetAll() {
    // Remove every key except the kept ones, rather than clear() then restore: there is
    // no instant at which the ledger is absent from storage, so a failed write or a
    // worker killed midway cannot refund the day's passes.
    const all = (await chrome.storage.local.get(null)) || {};
    const kept = [PASS_LEDGER_KEY, PASS_LIMIT_ENFORCED_KEY, PASS_LIMIT_PENDING_KEY];
    const doomed = Object.keys(all).filter((key) => kept.indexOf(key) === -1);

    if (doomed.length > 0) {
      await removeHoldingLimits(doomed);
    }
  }

  /**
   * Remove keys without releasing a pass limit. Shared by resetAll and the worker's
   * setSettings removals. A limit not yet recorded as enforced is recorded before its
   * value goes, or the removal would read as "no limit was ever set".
   */
  async function removeHoldingLimits(doomed) {
    if (doomed.indexOf("passDailyLimit") !== -1 || doomed.indexOf("passCooldownMinutes") !== -1) {
      const held = await chrome.storage.local.get(["passDailyLimit", "passCooldownMinutes", PASS_LIMIT_ENFORCED_KEY]);
      const limit = Number(held.passDailyLimit);
      const cooldown = Number(held.passCooldownMinutes);
      // "Recorded" means well-formed: the worker reads a malformed record as absent, so a
      // corrupt one must be rewritten here too or the removal would release the limits at once.
      const core = getCore();
      const recorded = core && typeof core.isPassLimitPairShape === "function"
        ? core.isPassLimitPairShape(held[PASS_LIMIT_ENFORCED_KEY])
        : held[PASS_LIMIT_ENFORCED_KEY] !== undefined;
      if (!recorded && ((limit > 0) || (cooldown > 0))) {
        await chrome.storage.local.set({
          [PASS_LIMIT_ENFORCED_KEY]: {
            passDailyLimit: Number.isFinite(limit) && limit > 0 ? Math.min(Math.floor(limit), 20) : 0,
            passCooldownMinutes: Number.isFinite(cooldown) && cooldown > 0 ? Math.min(Math.floor(cooldown), 240) : 0
          }
        });
      }
    }

    await chrome.storage.local.remove(doomed);
  }

  /**
   * Browser: validate a file's text and write it into storage.
   *
   * Everything is validated BEFORE anything is written, so a file that fails
   * halfway cannot leave the profile in a mixture of old and new values.
   * Returns the count of settings restored.
   */
  async function importFromText(text) {
    return applyImport(normalizeImported(parseBackup(text)));
  }

  /**
   * Pure: the file's key names a validated import left out (a value of the wrong kind, such
   * as Android's text `theme`, or `themeColors` that could not be used), so a surface can say
   * so instead of implying everything was restored.
   */
  function notCarried(settings) {
    return isPlainObject(settings) && Array.isArray(settings[NOT_CARRIED]) ? settings[NOT_CARRIED].slice() : [];
  }

  /**
   * Pure: the keys a validated import DOES write, but without some of the file's entries.
   * Separate from notCarried, whose keys were not written at all.
   */
  function trimmed(settings) {
    return isPlainObject(settings) && Array.isArray(settings[TRIMMED]) ? settings[TRIMMED].slice() : [];
  }

  /** importFromText that also says what was lost: { count, notCarried }, plus `trimmed` when non-empty. */
  async function importFromTextDetailed(text) {
    const settings = normalizeImported(parseBackup(text));
    const result = { count: await applyImport(settings), notCarried: notCarried(settings) };
    const lost = trimmed(settings);
    return lost.length ? { ...result, trimmed: lost } : result;
  }

  // ---- What a page calls: the worker does the write --------------------------
  // In the worker, import and reset hold its write chains, so a write of its own
  // already under way cannot put old data back. The page does it itself only
  // when no worker takes the request.
  async function askWorker(send) {
    let reply = null;
    try {
      reply = await send();
    } catch (error) {
      // No worker to ask.
    }
    if (reply && reply.ok === false) {
      const { error: message, ok, ...details } = reply;
      throw Object.assign(new Error(String(message)), details);
    }
    return reply;
  }

  /** importFromTextDetailed, run by the worker. Same result and errors, plus error.reason "notConfirmed". */
  async function requestImport(text) {
    const reply = await askWorker(() => chrome.runtime.sendMessage({ type: "importBackup", text }));
    if (!reply || typeof reply.count !== "number") {
      return importFromTextDetailed(text);
    }
    const result = { count: reply.count, notCarried: reply.notCarried };
    return reply.trimmed && reply.trimmed.length ? { ...result, trimmed: reply.trimmed } : result;
  }

  /** resetAll, run by the worker. */
  async function requestReset() {
    const reply = await askWorker(() => chrome.runtime.sendMessage({ type: "resetAll" }));
    if (!reply || reply.reset !== true) {
      await resetAll();
    }
  }

  // ---- Optional passphrase-encrypted backups -------------------------------
  // Envelope: { format, v:1, kdf:{name:"PBKDF2-SHA256",iterations,salt}, cipher:{name:"AES-GCM-256",iv}, data }
  // (salt, iv, data are base64; data is ciphertext||tag). The plaintext is the ordinary backup
  // JSON, so every existing import check runs after decryption. Android writes the same envelope.
  // The passphrase and plaintext live only in local variables: never stored, never logged.
  const ENC_FORMAT = "fitshield-backup-encrypted";
  const ENC_VERSION = 1;
  const ENC_KDF = "PBKDF2-SHA256";
  const ENC_CIPHER = "AES-GCM-256";
  const ENC_AAD = ENC_FORMAT + ":" + ENC_VERSION;
  const KDF_ITERATIONS = 600000;
  const KDF_MIN_ITERATIONS = 100000;
  const KDF_MAX_ITERATIONS = 5000000;
  const SALT_BYTES = 16;
  const IV_BYTES = 12;
  const TAG_BYTES = 16;

  // Literal key names so static scanners (and grep) see every key.
  const ENC_KEYS = {
    passphraseEmpty: "backupError_passphraseEmpty",
    wrongPassphraseOrCorrupt: "backupError_wrongPassphraseOrCorrupt",
    invalidEnvelope: "backupError_invalidEnvelope",
    unsupportedVersion: "backupError_unsupportedVersion",
    passphraseInvalid: "backupError_passphraseInvalid",
    cryptoUnavailable: "backupError_cryptoUnavailable"
  };

  function encError(code, message) {
    const error = backupError(ENC_KEYS[code], message);
    error.code = code;
    return error;
  }

  function webCrypto() {
    const c = typeof globalThis !== "undefined" ? globalThis.crypto : null;
    if (!c || !c.subtle || !c.getRandomValues) {
      throw encError("cryptoUnavailable", "Encryption is not available in this browser.");
    }
    return c;
  }

  function toBase64(bytes) {
    let bin = "";
    for (let i = 0; i < bytes.length; i += 0x8000) {
      bin += String.fromCharCode.apply(null, bytes.subarray(i, i + 0x8000));
    }
    return btoa(bin);
  }

  function fromBase64(text) {
    if (typeof text !== "string" || text.length % 4 !== 0 || !/^[A-Za-z0-9+/]*={0,2}$/.test(text)) {
      throw encError("invalidEnvelope", "That encrypted backup is damaged.");
    }
    const bin = atob(text);
    const out = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i += 1) {
      out[i] = bin.charCodeAt(i);
    }
    return out;
  }

  // "Blank" is one explicit code-point list shared with BackupCrypto.kt (BLANK_RANGES): Unicode
  // White_Space + U+FEFF + U+001C-001F. A passphrase of only these is refused on both platforms.
  const BLANK_RE = /^[\u0009-\u000d\u001c-\u0020\u0085\u00a0\u1680\u2000-\u200a\u2028\u2029\u202f\u205f\u3000\ufeff]*$/;
  // A lone surrogate has no UTF-8 form: TextEncoder maps every one to U+FFFD while Java does not.
  const LONE_SURROGATE_RE = /[\ud800-\udbff](?![\udc00-\udfff])|(?<![\ud800-\udbff])[\udc00-\udfff]/;

  function stripBom(text) {
    return typeof text === "string" && text.charCodeAt(0) === 0xfeff ? text.slice(1) : text;
  }

  function cleanPassphrase(passphrase) {
    if (typeof passphrase !== "string" || BLANK_RE.test(passphrase)) {
      throw encError("passphraseEmpty", "Enter a passphrase.");
    }
    if (LONE_SURROGATE_RE.test(passphrase)) {
      throw encError("passphraseInvalid", "That passphrase contains a character that cannot be encoded. Use a different passphrase.");
    }
    return passphrase.normalize("NFC");
  }

  async function deriveKey(c, passphrase, salt, iterations) {
    const material = await c.subtle.importKey("raw", new TextEncoder().encode(passphrase), "PBKDF2", false, ["deriveKey"]);
    return c.subtle.deriveKey(
      { name: "PBKDF2", hash: "SHA-256", salt, iterations },
      material,
      { name: "AES-GCM", length: 256 },
      false,
      ["encrypt", "decrypt"]
    );
  }

  /** Pure: true when text parses as an encrypted-backup envelope (cheap sniff, no crypto). */
  function isEncrypted(text) {
    try {
      const raw = stripBom(safeString(text));
      if (raw.length > MAX_BYTES * 2 || raw.trimStart().charAt(0) !== "{") return false;
      const parsed = JSON.parse(raw);
      return isPlainObject(parsed) && parsed.format === ENC_FORMAT;
    } catch (error) {
      return false;
    }
  }

  /**
   * Encrypt a backup object (or ready JSON text; omit/null to collect the current one) into
   * envelope JSON text. `options.iterations` is for tests only.
   */
  async function exportEncrypted(state, passphrase, options) {
    const pass = cleanPassphrase(passphrase);
    const c = webCrypto();
    const floor = options && Number.isInteger(options.minIterations) ? options.minIterations : KDF_MIN_ITERATIONS;
    const iterations = options && options.iterations !== undefined ? options.iterations : KDF_ITERATIONS;
    const bytesOk = (v, n) => v === undefined || (v instanceof Uint8Array && v.length === n);
    if (!Number.isInteger(iterations) || iterations < floor || iterations > KDF_MAX_ITERATIONS ||
        !bytesOk(options && options.salt, SALT_BYTES) || !bytesOk(options && options.iv, IV_BYTES)) {
      throw encError("invalidEnvelope", "That encrypted backup is damaged.");
    }
    const plaintext = typeof state === "string" ? state : JSON.stringify(state == null ? await collectBackup() : state);
    const salt = options && options.salt instanceof Uint8Array ? options.salt : c.getRandomValues(new Uint8Array(SALT_BYTES));
    const iv = options && options.iv instanceof Uint8Array ? options.iv : c.getRandomValues(new Uint8Array(IV_BYTES));
    const key = await deriveKey(c, pass, salt, iterations);
    const sealed = new Uint8Array(
      await c.subtle.encrypt({ name: "AES-GCM", iv, additionalData: new TextEncoder().encode(ENC_AAD) }, key, new TextEncoder().encode(plaintext))
    );

    return JSON.stringify({
      format: ENC_FORMAT,
      v: ENC_VERSION,
      kdf: { name: ENC_KDF, iterations, salt: toBase64(salt) },
      cipher: { name: ENC_CIPHER, iv: toBase64(iv) },
      data: toBase64(sealed)
    });
  }

  /** Decrypt envelope text to the inner backup JSON text. Never touches storage. */
  async function decryptEnvelope(text, passphrase, options) {
    const damaged = () => encError("invalidEnvelope", "That encrypted backup is damaged.");
    const source = stripBom(safeString(text == null ? "" : text));
    if (source.length === 0 || source.length > MAX_BYTES * 2) {
      throw damaged();
    }
    let env;
    try {
      env = JSON.parse(source);
    } catch (error) {
      throw damaged();
    }
    if (!isPlainObject(env) || env.format !== ENC_FORMAT) {
      throw damaged();
    }
    if (env.v !== ENC_VERSION) {
      throw encError("unsupportedVersion", "That encrypted backup was made by a different version of FitShield. Update FitShield, then import it.");
    }
    const kdf = env.kdf;
    const cipher = env.cipher;
    const minIterations = options && Number.isInteger(options.minIterations) ? options.minIterations : KDF_MIN_ITERATIONS;
    if (!isPlainObject(kdf) || !isPlainObject(cipher) || kdf.name !== ENC_KDF || cipher.name !== ENC_CIPHER) {
      throw encError("unsupportedVersion", "That encrypted backup uses a method this FitShield does not know.");
    }
    if (!Number.isInteger(kdf.iterations) || kdf.iterations < minIterations || kdf.iterations > KDF_MAX_ITERATIONS) {
      throw damaged();
    }
    const salt = fromBase64(kdf.salt);
    const iv = fromBase64(cipher.iv);
    const data = fromBase64(env.data);
    if (salt.length !== SALT_BYTES || iv.length !== IV_BYTES || data.length < TAG_BYTES) {
      throw damaged();
    }
    const pass = cleanPassphrase(passphrase);
    const c = webCrypto();
    const key = await deriveKey(c, pass, salt, kdf.iterations);
    try {
      const plain = await c.subtle.decrypt({ name: "AES-GCM", iv, additionalData: new TextEncoder().encode(ENC_AAD) }, key, data);
      return new TextDecoder("utf-8", { fatal: true }).decode(plain);
    } catch (error) {
      throw encError("wrongPassphraseOrCorrupt", "Wrong passphrase, or the file is damaged.");
    }
  }

  /**
   * Import plain or encrypted backup text. Returns { count, notCarried } (and `trimmed` when non-empty), or
   * { needsPassphrase: true } when the file is encrypted and no passphrase was given.
   * Decryption and all validation finish before anything is written.
   */
  async function importAny(text, passphrase, options) {
    if (!isEncrypted(text)) {
      return importFromTextDetailed(text);
    }
    if (typeof passphrase !== "string" || passphrase.length === 0) {
      return { needsPassphrase: true };
    }
    return importFromTextDetailed(await decryptEnvelope(text, passphrase, options));
  }

  // ---------------------------------------------------------------------------
  // Portable export: spreadsheet-readable CSV of the user's own data
  // ---------------------------------------------------------------------------
  //
  // Two files, because the two tables have different shapes (one row per day vs
  // one row per site); a single CSV would need a type column and mostly-empty
  // cells. A UTF-8 BOM is prepended because Excel otherwise opens UTF-8 as the
  // legacy ANSI code page and garbles non-ASCII text. Every other reader strips
  // or tolerates it. Cell text is capped, lone surrogates become U+FFFD, and a
  // cell that starts with = + - @ TAB or CR gets a leading apostrophe so a
  // spreadsheet never evaluates it as a formula. Row order is deterministic
  // (days ascending, sites in stored order). Never throws: malformed or missing
  // state yields the header row only.

  const CSV_BOM = "\uFEFF";
  const CSV_MAX_CELL = 4096;
  const CSV_STAT_COLUMNS = [
    "interruptions",
    "left",
    "continued",
    "passesUsed",
    "alternativesViewed",
    "alternativesSelected",
    "alternativesMade"
  ];

  function csvCell(value) {
    let text = typeof value === "string" ? value : value == null ? "" : String(value);
    if (text.length > CSV_MAX_CELL) {
      text = text.slice(0, CSV_MAX_CELL);
    }
    text = text.replace(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/g, "\uFFFD");
    if (/^[=+\-@\t\r]/.test(text)) {
      text = "'" + text;
    }
    return /[",\r\n]/.test(text) ? '"' + text.replace(/"/g, '""') + '"' : text;
  }

  function csvTable(header, rows) {
    return CSV_BOM + [header].concat(rows).map((row) => row.map(csvCell).join(",")).join("\r\n") + "\r\n";
  }

  function exportCsv(state, now) {
    let source = {};
    try {
      source = state && typeof state === "object" ? state : {};
      if (source.settings && typeof source.settings === "object" && !Array.isArray(source.settings)) {
        source = source.settings;
      }
    } catch (error) {
      source = {};
    }

    const historyRows = [];
    try {
      const stats = source.stats && typeof source.stats === "object" ? source.stats : {};
      // Mirrors the engine's normalizeStatHistory and Android's sanitize so the
      // CSV shows exactly what the recap counts: duplicate days SUM per key
      // (capped at 1e9), days later than local tomorrow are dropped, and the
      // newest 70 days are kept. Only valid recorded values are summed; a key no
      // duplicate recorded stays an empty cell, never 0.
      const at = now instanceof Date ? now : new Date(Number.isFinite(now) ? now : Date.now());
      // Noon, as in the engine, so a DST gap cannot roll the day over.
      const tomorrow = new Date(at.getFullYear(), at.getMonth(), at.getDate() + 1, 12);
      const pad = (n) => String(n).padStart(2, "0");
      const limit = tomorrow.getFullYear() + "-" + pad(tomorrow.getMonth() + 1) + "-" + pad(tomorrow.getDate());
      const byDay = new Map();
      (Array.isArray(stats.history) ? stats.history : []).forEach((entry) => {
        if (!entry || typeof entry !== "object" || typeof entry.day !== "string") {
          return;
        }
        const day = entry.day.slice(0, 10);
        if (!getCore().isDayKey(day) || day > limit) {
          return;
        }
        const into = byDay.get(day) || {};
        CSV_STAT_COLUMNS.forEach((key) => {
          const value = Object.prototype.hasOwnProperty.call(entry, key) ? entry[key] : undefined;
          // Same coercion as the engine's normalizeStatTotals (Number(), so a numeric
          // string counts); NaN, negative and infinite values are dropped.
          const count = value === undefined ? NaN : Number(value);
          if (Number.isFinite(count) && count >= 0) {
            into[key] = Math.min(1e9, (into[key] || 0) + Math.floor(count));
          }
        });
        byDay.set(day, into);
      });
      Array.from(byDay.keys()).sort().slice(-70).forEach((day) => {
        const into = byDay.get(day);
        historyRows.push([day].concat(CSV_STAT_COLUMNS.map((key) => (key in into ? String(into[key]) : ""))));
      });
    } catch (error) {
      historyRows.length = 0;
    }

    const siteRows = [];
    try {
      (Array.isArray(source.customSites) ? source.customSites : []).forEach((entry) => {
        const isString = typeof entry === "string";
        const domain = isString ? entry : entry && typeof entry === "object" ? entry.domain : "";
        if (typeof domain !== "string" || !domain.trim()) {
          return;
        }
        siteRows.push([domain, !isString && entry.enabled === false ? "false" : "true"]);
      });
    } catch (error) {
      siteRows.length = 0;
    }

    return {
      files: {
        "stats-history.csv": csvTable(["day"].concat(CSV_STAT_COLUMNS), historyRows),
        "custom-sites.csv": csvTable(["domain", "enabled"], siteRows)
      }
    };
  }

  const api = {
    requestImport,
    requestReset,
    exportCsv,
    CSV_STAT_COLUMNS,
    FILE_NAME,
    exportEncrypted,
    decryptEnvelope,
    importAny,
    isEncrypted,
    ENC_FORMAT,
    BACKUP_TYPE,
    SCHEMA_VERSION,
    MAX_BYTES,
    checkFileSize,
    DURABLE_KEYS,
    EXCLUDED_KEYS,
    collectBackup,
    extractSettings,
    parseBackup,
    normalizeImported,
    withUniqueIds,
    restoredCount,
    notCarried,
    trimmed,
    importFromTextDetailed,
    downloadBackup,
    applyImport,
    removeHoldingLimits,
    resetAll,
    importFromText
  };

  global.FitShieldBackup = api;

  if (typeof module !== "undefined" && module.exports) {
    module.exports = api;
  }
})(typeof self !== "undefined" ? self : globalThis);
