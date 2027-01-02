/**
 * FitShield popup — the at-a-glance surface: master switch, bucket toggles, the
 * pause and pass sliders, the simple schedule window, the weekly recap, and the
 * optional "did you make it?" follow-up.
 *
 * Everything it shows comes from ONE getBlockState message, so the popup can
 * never disagree with the worker about what is currently blocked.
 */

// Localization helper (i18n.js loads first). Falls back to the key when a
// message is missing so the gap is visible rather than blank.
const t = (key, subs) =>
  (typeof FitShieldI18n !== "undefined" ? FitShieldI18n.t(key, subs) : key);

// Time of day in the pinned UI language (like settings.js), else the browser's.
function clockText(when) {
  const options = { hour: "numeric", minute: "2-digit" };
  try {
    const language = String(FitShieldI18n.getLanguage() || "").replace(/_/g, "-");
    return when.toLocaleTimeString(language || [], options);
  } catch (error) {
    return when.toLocaleTimeString([], options);
  }
}

function minuteUnit(value) {
  return t(value === 1 ? "unitMinute" : "unitMinutes");
}

const toggle = document.getElementById("toggle");
const status = document.getElementById("status");
const card = document.querySelector(".card");
const deliverySitesEnabledInput = document.getElementById("deliverySitesEnabled");
const fastFoodSitesEnabledInput = document.getElementById("fastFoodSitesEnabled");
const customSitesEnabledInput = document.getElementById("customSitesEnabled");
const toggleDeliveryListButton = document.getElementById("toggleDeliveryList");
const toggleFastFoodListButton = document.getElementById("toggleFastFoodList");
const toggleCustomListButton = document.getElementById("toggleCustomList");
const timerSlider = document.getElementById("timerSlider");
const timerDisplay = document.getElementById("timerDisplay");
const timerSecondsInput = document.getElementById("timerSeconds");
const scheduleEnabledInput = document.getElementById("scheduleEnabled");
const scheduleStartInput = document.getElementById("scheduleStart");
const scheduleEndInput = document.getElementById("scheduleEnd");
const scheduleSummary = document.getElementById("scheduleSummary");
const passDurationSlider = document.getElementById("passDurationSlider");
const passDurationDisplay = document.getElementById("passDurationDisplay");
const passDurationMinutesInput = document.getElementById("passDurationMinutes");
const deliveryCount = document.getElementById("deliveryCount");
const fastFoodCount = document.getElementById("fastFoodCount");
const popupSearchInput = document.getElementById("popupSearchInput");
const popupSearchButton = document.getElementById("popupSearchButton");
const openSettingsButton = document.getElementById("openSettings");
const openMetadataBlockingButton = document.getElementById("openMetadataBlocking");

let latestState = null;

const DEFAULT_THEME = {
  bg: "#0f141b",
  panel: "#1a212b",
  panelSoft: "rgba(255, 255, 255, 0.03)",
  panelStrong: "rgba(255, 255, 255, 0.045)",
  border: "#2c3644",
  text: "#edf2f7",
  muted: "#a9b4c2",
  accent: "#7ef0a8",
  shadow: "rgba(126, 240, 168, 0.14)",
  radius: 8,
  popupWidth: 516
};

const systemThemeQuery = typeof window.matchMedia === "function"
  ? window.matchMedia("(prefers-color-scheme: light)")
  : null;

// Shared, page-independent values and helpers live in fitshield-core.js
// (FitShieldCore). They are aliased here so this file reads the same as before,
// while the popup, the settings page, and the service worker can no longer drift
// apart on what a limit is or what "system" theme resolves to.
const core = FitShieldCore;

const DEFAULT_TIMER_SECONDS = core.DEFAULT_TIMER_SECONDS;
const MIN_TIMER_SECONDS = core.MIN_TIMER_SECONDS;
const DEFAULT_PASS_DURATION_MINUTES = core.DEFAULT_PASS_DURATION_MINUTES;
const MIN_PASS_DURATION_MINUTES = core.MIN_PASS_DURATION_MINUTES;
const DEFAULT_SCHEDULE_START = core.DEFAULT_SCHEDULE_START;
const DEFAULT_SCHEDULE_END = core.DEFAULT_SCHEDULE_END;
const DEFAULT_THEME_MODE = core.DEFAULT_THEME_MODE;
const THEME_MODE_OPTIONS = core.THEME_MODE_OPTIONS;
const THEME_MODE_COLOR_KEYS = core.THEME_MODE_COLOR_KEYS;
const THEME_MODE_PRESETS = core.THEME_MODE_PRESETS;

// These now clamp the MAXIMUM as well as the minimum. The page-local copies only
// clamped the minimum, so a pasted value like 999999 was stored as typed and then
// silently clamped on every read — the field and the behaviour disagreed.
const normalizeTimerSeconds = (value) => core.normalizeTimerSeconds(value);
const normalizePassDurationMinutes = (value) => core.normalizePassDurationMinutes(value);

const hexToRgba = (hex, alpha) => core.hexToRgba(hex, alpha);
const normalizeThemeMode = (mode) => core.normalizeThemeMode(mode);
const themeMatchesPreset = (theme, preset) => core.themeMatchesPreset(theme, preset);
const shouldUseResolvedPreset = (theme, mode) => core.shouldUseResolvedPreset(theme, mode);
const resolveThemeMode = (mode) => core.resolveThemeMode(mode, !!(systemThemeQuery && systemThemeQuery.matches));

function buildTheme(theme = {}) {
  const sourceTheme = theme || {};
  const mergedTheme = {
    ...DEFAULT_THEME,
    ...sourceTheme
  };
  const hasThemeText = typeof sourceTheme.text === "string";
  const hasThemeAccent = typeof sourceTheme.accent === "string";

  return {
    ...mergedTheme,
    panelSoft: sourceTheme.panelSoft
      || (hasThemeText ? hexToRgba(mergedTheme.text, 0.03) : DEFAULT_THEME.panelSoft),
    panelStrong: sourceTheme.panelStrong
      || (hasThemeText ? hexToRgba(mergedTheme.text, 0.045) : DEFAULT_THEME.panelStrong),
    shadow: sourceTheme.shadow
      || (hasThemeAccent ? hexToRgba(mergedTheme.accent, 0.14) : DEFAULT_THEME.shadow)
  };
}

function buildThemeForMode(mode, baseTheme = {}) {
  const base = buildTheme(baseTheme);
  const preset = THEME_MODE_PRESETS[resolveThemeMode(mode)] || THEME_MODE_PRESETS[DEFAULT_THEME_MODE];

  return buildTheme({
    ...preset,
    radius: base.radius,
    popupWidth: base.popupWidth
  });
}

// The accent is user-pickable, so the text and ink derived from it are computed
// to clear WCAG 4.5:1 rather than assumed from a fixed mix (pure yellow on the
// Light preset is ~4:1 under a fixed 65% mix). Sets --accent-text on every
// surface text can land on (page, panel, tinted panel) and --accent-ink for the
// label drawn on an accent fill. Presets that already pass are left unchanged.
function applyAccentContrast(root, theme) {
  const hexRe = /^#(?:[0-9a-f]{3}|[0-9a-f]{6})$/i;
  const rgb = (h) => {
    let x = String(h).slice(1);
    if (x.length === 3) { x = x.split("").map((c) => c + c).join(""); }
    return [0, 2, 4].map((i) => parseInt(x.slice(i, i + 2), 16));
  };
  const lum = (c) => {
    const [r, g, b] = c.map((v) => { const s = v / 255; return s <= 0.03928 ? s / 12.92 : Math.pow((s + 0.055) / 1.055, 2.4); });
    return 0.2126 * r + 0.7152 * g + 0.0722 * b;
  };
  const ratio = (a, b) => { const x = lum(a), y = lum(b); return (Math.max(x, y) + 0.05) / (Math.min(x, y) + 0.05); };
  const mix = (a, b, w) => a.map((v, i) => v * w + b[i] * (1 - w));
  const hex = (c) => "#" + c.map((v) => Math.max(0, Math.min(255, Math.round(v))).toString(16).padStart(2, "0")).join("");
  if (![theme.accent, theme.text, theme.bg].every((v) => hexRe.test(String(v)))) { return; }
  const accent = rgb(theme.accent), text = rgb(theme.text), bg = rgb(theme.bg);
  const panel = hexRe.test(String(theme.panel)) ? rgb(theme.panel) : bg;
  const surfaces = [bg, panel, mix(text, panel, 0.06), mix(text, bg, 0.06)];
  const worst = (c) => Math.min(...surfaces.map((s) => ratio(c, s)));
  let chosen = null;
  for (let w = 0.65; w > 0 && !chosen; w -= 0.05) {
    const m = mix(accent, text, w);
    if (worst(m) >= 4.5) { chosen = m; }
  }
  if (!chosen && worst(text) >= 4.5) { chosen = text; }
  if (!chosen) {
    const ext = worst([0, 0, 0]) >= worst([255, 255, 255]) ? [0, 0, 0] : [255, 255, 255];
    for (let w = 0.9; w > 0 && !chosen; w -= 0.1) {
      const m = mix(ext, text, w);
      if (worst(m) >= 4.5) { chosen = m; }
    }
    chosen = chosen || ext;
  }
  const dark = [16, 32, 22], light = [255, 255, 255];
  let ink = ratio(dark, accent) >= ratio(light, accent) ? dark : light;
  if (ratio(ink, accent) < 4.5) { ink = lum(accent) > 0.179 ? [0, 0, 0] : [255, 255, 255]; }
  root.style.setProperty("--accent-text", hex(chosen));
  root.style.setProperty("--accent-ink", hex(ink));
}

function applyTheme(theme = {}) {
  // Render only the validated, readable theme; storage keeps what the user chose.
  const mergedTheme = buildTheme(core.normalizeTheme(theme));
  const root = document.documentElement;

  root.style.setProperty("--bg", mergedTheme.bg);
  root.style.setProperty("--panel", mergedTheme.panel);
  root.style.setProperty("--panel-soft", mergedTheme.panelSoft);
  root.style.setProperty("--panel-strong", mergedTheme.panelStrong);
  root.style.setProperty("--border", mergedTheme.border);
  root.style.setProperty("--text", mergedTheme.text);
  root.style.setProperty("--muted", mergedTheme.muted);
  root.style.setProperty("--accent", mergedTheme.accent);
  applyAccentContrast(root, mergedTheme);
  root.style.setProperty("--shadow", mergedTheme.shadow);
  root.style.setProperty("--panel-radius", `${mergedTheme.radius}px`);
  root.style.setProperty("--popup-width", `${mergedTheme.popupWidth}px`);
}

function applyThemeMode(mode) {
  const isLight = resolveThemeMode(mode) === "light";
  document.documentElement.classList.toggle("theme-light", isLight);
  document.documentElement.style.colorScheme = isLight ? "light" : "dark";
}

async function loadTheme() {
  const { theme, themeMode } = await chrome.storage.local.get(["theme", "themeMode"]);
  const normalizedMode = normalizeThemeMode(themeMode);
  const mergedTheme = shouldUseResolvedPreset(theme, normalizedMode)
    ? buildThemeForMode(normalizedMode, theme)
    : buildTheme(theme);

  applyTheme(mergedTheme);
  applyThemeMode(normalizedMode);
}

// Units are cumulative, largest first. Without the hours unit the longest pass
// the product offers — "Pause everything until tomorrow", up to 24 hours — was
// printed as "Blocking resumes in 1439m 59s", a number nobody can read as a
// time. The rollover is the same arithmetic in both directions, so a 90-second
// pause still reads "1m 30s" and a 30-second one still reads "30s".
function formatTimeRemaining(ms) {
  // NaN renders as 0s; Infinity and anything past a year are capped, so a
  // corrupted expiry never prints "Infinityh" or scientific notation.
  const capped = Number.isNaN(ms) ? 0 : Math.min(ms, 365 * 24 * 3600 * 1000);
  const totalSeconds = Math.max(0, Math.ceil(capped / 1000));
  const hours = Math.floor(totalSeconds / 3600);
  const minutes = Math.floor((totalSeconds % 3600) / 60);
  const seconds = totalSeconds % 60;

  if (hours > 0) {
    return `${hours}h ${minutes}m ${seconds}s`;
  }

  if (minutes > 0) {
    return `${minutes}m ${seconds}s`;
  }

  return `${seconds}s`;
}

function formatScheduleText(start, end) {
  const [startHour, startMinute] = start.split(":").map(Number);
  const [endHour, endMinute] = end.split(":").map(Number);

  // A fixed date with no DST change: on a spring-forward day "today" has no
  // 02:30, and the saved time would be shown as 03:30.
  const startDate = new Date(2000, 0, 1, startHour, startMinute);
  const endDate = new Date(2000, 0, 1, endHour, endMinute);

  return t("scheduleRange", [
    clockText(startDate),
    clockText(endDate)
  ]);
}

function formatTimerDisplay(seconds) {
  return `${seconds}s`;
}

function formatPassDisplay(minutes) {
  return `${minutes}m`;
}

function secondUnit(value) {
  return t(value === 1 ? "unitSecond" : "unitSeconds");
}

/**
 * A range input is announced by its accessible name and its NUMBER. The chip
 * beside it reads "60s", but that chip is a separate element: a screen reader
 * reaching the slider itself hears "Timer duration, slider, 60" — sixty of
 * what, on a card that also carries a "Site open time" slider announced as the
 * bare number "5"? One is seconds and the other is minutes, and neither said
 * so. `aria-valuetext` replaces the number with the number AND its unit, and it
 * is written through the same helper that writes the chip so the two can never
 * drift apart — including on a language change, which re-runs updateUI.
 */
function setTimerDisplay(seconds) {
  timerDisplay.textContent = formatTimerDisplay(seconds);
  timerSlider.setAttribute("aria-valuetext", `${seconds} ${secondUnit(seconds)}`);
}

function setPassDisplay(minutes) {
  passDurationDisplay.textContent = formatPassDisplay(minutes);
  passDurationSlider.setAttribute("aria-valuetext", `${minutes} ${minuteUnit(minutes)}`);
}

// Set from the worker's projection of the canonical schedule.
let scheduleIsSimple = true;

/**
 * The popup's start/end pair writes only the three flat keys, and the worker
 * rebuilds the schedule from them — which can only ever mean one window across
 * all seven days. Over a "Workday lunch" or multi-window schedule a single nudge
 * silently destroyed the rest, so the pair is offered only when it can represent
 * what is stored. The full editor lives in Settings.
 */
function updateScheduleControls(scheduleEnabled) {
  const usable = scheduleEnabled && scheduleIsSimple;

  scheduleStartInput.disabled = !usable;
  scheduleEndInput.disabled = !usable;
  scheduleEnabledInput.disabled = !scheduleIsSimple;
}

/**
 * The one-line summary under the simple start/end pair.
 *
 * The "every day" suffix used to be appended when `scheduleStart ===
 * scheduleEnd`, which is the opposite of what that means: equal times describe
 * one window covering the whole 24 hours, not a set of days. Whether the window
 * repeats every day is a property of the PROJECTION — the flat trio can only
 * ever express a single window across all seven days (see
 * `FitShieldCore.scheduleToLegacy`) — so whenever the pair can honestly
 * represent the stored schedule at all, it is by definition every day. Settings
 * was corrected the same way; this is the popup agreeing with it.
 *
 * When the pair CANNOT represent it, the two times on screen are placeholders,
 * and printing them as "Current schedule" told a user with a "Workday lunch"
 * schedule that their schedule was 6:00 PM to 11:00 PM. The count of stored
 * windows is the same sentence the schedule editor shows for that schedule, and
 * unlike the times it is true.
 */
function describeSimpleSchedule(schedule, scheduleEnabled, scheduleStart, scheduleEnd) {
  if (!scheduleEnabled) {
    return t("scheduleDefaultSummary");
  }

  if (!scheduleIsSimple) {
    const windows = schedule && Array.isArray(schedule.windows) ? schedule.windows.length : 0;
    // A response that carried the flag but not the schedule behind it cannot be
    // counted, and an invented "0 windows" would be one more untrue sentence.
    // The disabled pair says enough on its own.
    return windows > 0 ? t("scheduleWindowsSummary", [String(windows)]) : "";
  }

  return t("currentScheduleSummary", [formatScheduleText(scheduleStart, scheduleEnd) + t("everyDaySuffix")]);
}

/**
 * The passes that are still running RIGHT NOW.
 *
 * `getBlockState` already filters expired passes, but the popup re-reads that
 * one response every second for as long as it stays open, so a pass that ran
 * out while the popup was on screen would otherwise keep naming itself.
 */
function activePassesOf(state, now) {
  const passes = Array.isArray(state && state.passes) ? state.passes : [];

  return passes.filter((pass) => pass && Number(pass.expiresAt) > now);
}

/**
 * Enabled-site counts derived from a block state.
 *
 * Counting them means walking 2,505 curated site objects (514 delivery, 1,991
 * fast food) plus the custom list. getStatusMessage() did that on every tick of
 * the one-second ticker — to use the total for a single `=== 0` test — and
 * updateUI() computed the same two numbers twice in the same call. They are a
 * pure function of the state object, so they are memoized against its identity:
 * a different state object (the only thing updateUI is ever handed) recomputes
 * them automatically, which means there is no cache to remember to invalidate.
 *
 * The three counts are kept ungated here because the two callers gate them
 * differently: the status sentence counts only the buckets that are switched on,
 * while the two count labels report a bucket's own enabled total regardless.
 */
let derivedCounts = null;

function countEnabled(sites) {
  let count = 0;

  for (let index = 0; index < sites.length; index += 1) {
    // A tooBroad entry (a saved public suffix) is switched on but blocks nothing.
    if (sites[index] && sites[index].enabled && !sites[index].tooBroad) {
      count += 1;
    }
  }

  return count;
}

function enabledCountsOf(state) {
  if (derivedCounts && derivedCounts.state === state) {
    return derivedCounts;
  }

  derivedCounts = {
    state,
    delivery: countEnabled(state.deliverySites || []),
    fastFood: countEnabled(state.fastFoodSites || []),
    custom: countEnabled(state.customSites || [])
  };

  return derivedCounts;
}

/**
 * How many sites the status line will NAME before it falls back to counting.
 *
 * Naming them is the guarantee: a count tells you that something is open, not
 * WHICH thing, and "which" is the entire correction F039 made. So the names are
 * given for as long as they can be read, and only then does the count take
 * over.
 *
 * Three is where that turns, measured rather than guessed. Domains in the
 * shipped blocklists run to 13 characters at the median and 18 at the 90th
 * percentile; three of those joined by ", " plus the sentence around them come
 * to roughly 120 characters, which is the two lines `.status` is already sized
 * for (min-height 38px at 0.92rem/1.35 in popup.html). A fourth name spills
 * onto a third line and resizes the popup underneath the user's cursor every
 * time a pass is taken or expires.
 */
const MAX_NAMED_PASS_SITES = 3;

/**
 * The list separator is a plain ", " rather than Intl.ListFormat or a
 * translated conjunction, deliberately. These are ASCII machine names, not
 * prose: a localized "and"/"und"/"و" inserted between two domains adds a word
 * without adding meaning, and it would make the sentence engine-dependent —
 * this string is recomputed every second and asserted in tests, so it should
 * not vary with which Intl data the host happens to ship. The part of the
 * sentence that genuinely depends on the language is the message itself, and
 * that is translated.
 */
function joinSites(targets) {
  return targets.join(", ");
}

/**
 * Say what is ACTUALLY paused.
 *
 * A pass carries its own scope. Two of the six presets ("Turn off all blocking
 * for 30 minutes", "…until tomorrow") are scope "all"; the other four unblock
 * exactly one site, and the pass chooser says so. The status line ignored the
 * scope and printed "Blocking resumes in X" for every one of them, which told a
 * user who had opened one delivery site for five minutes that FitShield was
 * off. It was not: every other site was still being blocked, and would have
 * been interrupted normally.
 *
 * So the global sentence is kept for the passes it is true of, and a scoped
 * pass names its site and says, in words, that nothing else was unblocked.
 *
 * The scoped branches used to be assembled from fragments — `doordash.com ·
 * This site only · 4m 12s`. That is a caption, not a sentence: the reader has
 * to infer what the separators mean, a screen reader announces it as three
 * unrelated runs, and the one thing the fix exists to say — that everything
 * else is still blocked — was never actually said. Each branch is now one
 * translatable sentence, which is also the only form the other 84 locales can
 * render correctly: word order is theirs to choose, not ours to impose with
 * interpuncts.
 */
function passStatusMessage(passes, now) {
  const endOf = (list) => formatTimeRemaining(Math.max(...list.map((pass) => Number(pass.expiresAt) || 0)) - now);
  const remaining = endOf(passes);

  // "All blocking" really is paused — the original sentence is accurate here.
  // Its time is when THAT pause ends: a longer site pass beside it (12 hours
  // for "until I close this tab") made the popup say blocking resumes in 12
  // hours when every other site came back in 30 minutes.
  const pauses = passes.filter((pass) => pass.scope === "all");
  if (pauses.length > 0) {
    return t("statusBypassActive", [endOf(pauses)]);
  }

  const targets = [...new Set(passes.map((pass) => String(pass.target || "").trim()).filter(Boolean))];

  // A scoped pass with no target cannot name a site; the generic sentence is
  // still better than an empty one.
  if (targets.length === 0) {
    return t("statusBypassActive", [remaining]);
  }

  // One site: name it, and say that nothing else was opened with it.
  if (targets.length === 1) {
    return t("statusPassSite", [targets[0], remaining]);
  }

  // A few: name every one of them, and the time the last one ends.
  if (targets.length <= MAX_NAMED_PASS_SITES) {
    return t("statusPassSitesNamed", [joinSites(targets), remaining]);
  }

  // Too many to read as a list. The count is the honest summary, and the
  // promise it is paired with — that everything else is still blocked — is the
  // part that has to survive at any length.
  return t("statusPassSites", [String(targets.length), remaining]);
}

function getStatusMessage(state) {
  const {
    enabled = false,
    bypassUntil = 0,
    timerSeconds = DEFAULT_TIMER_SECONDS,
    passDurationMinutes = DEFAULT_PASS_DURATION_MINUTES,
    scheduleEnabled = false,
    scheduleStart = DEFAULT_SCHEDULE_START,
    scheduleEnd = DEFAULT_SCHEDULE_END,
    scheduleActive = false,
    deliverySitesEnabled = true,
    fastFoodSitesEnabled = true,
    customSitesEnabled = true
    // The three site arrays are deliberately not pulled out here any more: the
    // only thing this function ever wanted from them was how many of their
    // entries are enabled, which enabledCountsOf() now derives once per state.
  } = state;

  const now = Date.now();
  const passes = activePassesOf(state, now);
  const bypassActive = enabled && bypassUntil > now;
  const counts = enabledCountsOf(state);
  const activeSiteCount =
    (deliverySitesEnabled ? counts.delivery : 0) +
    (fastFoodSitesEnabled ? counts.fastFood : 0) +
    (customSitesEnabled ? counts.custom : 0);

  if (!enabled) {
    return t("statusInactive");
  }

  // No web page is granted: nothing is blocked, pass or no pass, and no string
  // says "a pass is running" without promising that blocking resumes.
  if (state.hostAccessNone === true) {
    return "";
  }

  // Without access to all websites, "Shield up" and "Everything else is still
  // blocked" are untrue. Only a running pass is still worth a sentence; "" hides
  // the line and leaves the site-access warning to speak. "Blocking resumes" is
  // for a pass that paused all of it, so scoped passes name their sites.
  if (state.hostAccess === false) {
    if (passes.length === 0 ? bypassUntil > now : passes.some((pass) => pass.scope === "all")) {
      const until = Math.max(Number(bypassUntil) || 0, ...passes.map((pass) => Number(pass.expiresAt) || 0));
      return t("statusBypassActive", [formatTimeRemaining(until - now)]);
    }

    const targets = new Set(passes.map((pass) => String(pass.target || "").trim()).filter(Boolean));
    return [...targets].map((site) => t("diagReasonPassNoTime", [site])).join(" ");
  }

  if (activeSiteCount === 0) {
    return t("statusAllDisabled");
  }

  if (bypassActive) {
    // Older responses (and any state without the pass records) still have only
    // `bypassUntil` to go on, so fall back to the sentence that predates scopes.
    return passes.length > 0
      ? passStatusMessage(passes, now)
      : t("statusBypassActive", [formatTimeRemaining(bypassUntil - now)]);
  }

  if (scheduleEnabled && !scheduleActive) {
    // The flat start/end pair cannot express every schedule (weekday-only,
    // several windows); then the worker's pair is a placeholder and printing it
    // states hours the schedule does not have. Say it without hours.
    if (state.scheduleSimple === false) {
      return tOr(
        "statusOutsideScheduleWindows",
        "FitShield is on, but this is outside your scheduled hours. It will block again in your next scheduled window."
      );
    }

    return t("statusOutsideSchedule", [formatScheduleText(scheduleStart, scheduleEnd)]);
  }

  const passMinutes = normalizePassDurationMinutes(passDurationMinutes);

  return t("statusShieldUp", [
    String(normalizeTimerSeconds(timerSeconds)),
    String(passMinutes),
    minuteUnit(passMinutes)
  ]);
}

// ---------------------------------------------------------------------------
// Ending a pass early
// ---------------------------------------------------------------------------

/**
 * The worker has implemented AND registered `revokeAllPasses` for as long as
 * passes have existed, and nothing ever sent it. So once a pass was running the
 * only ways to get blocking back were to wait it out or to flip the master
 * switch — and the master switch turns FitShield OFF, which is the opposite of
 * what someone ending a pass early is asking for. Changing your mind is exactly
 * the moment this product is supposed to be on your side.
 *
 * The label is the one Settings already uses to end the OTHER temporary
 * override ("Block everything until tomorrow" -> "Cancel that"), so the same
 * action reads the same way in both places and in all 85 locales.
 */
let endPassButton = null;

function ensureEndPassButton() {
  if (endPassButton || !status || !status.parentNode) {
    return endPassButton;
  }

  const button = document.createElement("button");

  button.id = "endPass";
  button.type = "button";
  button.className = "button secondary";
  button.hidden = true;
  // "Cancel that" is only meaningful next to the sentence saying what "that"
  // is, so the status line is its description rather than a second string.
  button.setAttribute("aria-describedby", "status");
  button.addEventListener("click", async () => {
    button.disabled = true;

    let ended = false;
    let unconfirmed = false;

    try {
      const response = await chrome.runtime.sendMessage({ type: "revokeAllPasses" });
      unconfirmed = Boolean(response && response.reason === "notConfirmed");
      ended = Boolean(response && response.ok);
    } catch (error) {
      console.error("Failed to end the temporary pass:", error);
    }

    button.disabled = false;
    await loadState();

    if (!ended) {
      showQuickAddResult(
        unconfirmed
          ? tOr("saveNotConfirmed", SAVE_NOT_CONFIRMED_NOTICE)
          : tOr("saveFailedNotice", SAVE_FAILED_NOTICE),
        "error"
      );
    }
  });

  status.parentNode.insertBefore(button, status.nextSibling);
  endPassButton = button;

  return endPassButton;
}

function renderPassControls(state) {
  const button = ensureEndPassButton();

  if (!button) {
    return;
  }

  button.textContent = t("clearScheduleOverride");
  // Without any site access there is no sentence saying what "that" is.
  button.hidden = !(state && state.enabled && state.hostAccessNone !== true &&
    activePassesOf(state, Date.now()).length > 0);
}

// ---------------------------------------------------------------------------
// Site access
// ---------------------------------------------------------------------------

const hostAccessWarning = document.getElementById("hostAccessWarning");
const hostAccessMessage = document.getElementById("hostAccessMessage");
const hostAccessNote = document.getElementById("hostAccessNote");
const hostAccessButton = document.getElementById("hostAccessTurnOn");

/**
 * Only an explicit `false` from the worker warns; `null` means unknown.
 * It means "not all websites": access may be gone, or limited to some sites, so
 * nothing here may claim that nothing is blocked either. What the status line
 * says meanwhile is decided in getStatusMessage().
 */
function renderHostAccess(state) {
  if (!hostAccessWarning) {
    return;
  }

  if (state.hostAccess !== false) {
    hostAccessWarning.hidden = true;
    hostAccessMessage.textContent = "";
    hostAccessNote.textContent = "";
    return;
  }

  // Unhidden before it is written, so the live region announces the change.
  hostAccessWarning.hidden = false;
  const message = tOr("hostAccessOff", "FitShield doesn't have access to all websites, so it can't block reliably.");
  if (hostAccessMessage.textContent !== message) {
    hostAccessMessage.textContent = message;
  }
  hostAccessButton.textContent = tOr("hostAccessTurnOn", "Turn on site access");
  if (hostAccessNote.textContent) {
    hostAccessNote.textContent = tOr("hostAccessRefused", "FitShield still doesn't have access to all websites. Nothing was changed.");
  }
}

async function turnOnSiteAccess() {
  // Cleared first so a second refusal is announced again.
  hostAccessNote.textContent = "";
  let granted = false;

  try {
    // Called before any await: the browser only allows this from the click itself.
    granted = await chrome.permissions.request({ origins: ["<all_urls>"] });
  } catch (error) {
    console.error("Failed to request site access:", error);
  }

  if (!granted) {
    hostAccessNote.textContent = tOr("hostAccessRefused", "FitShield still doesn't have access to all websites. Nothing was changed.");
    return;
  }

  await loadState();

  // The button that had focus is gone with the warning.
  if (hostAccessWarning.hidden) {
    toggle.focus();
  }
}

if (hostAccessButton) {
  hostAccessButton.addEventListener("click", turnOnSiteAccess);
}

// Set by updateUI so a new state always re-renders, and by the ticker so an
// unchanged sentence is not rewritten. Not a cache of the state — a cache of
// the STRING, which is the only thing the DOM cares about.
let lastStatusText = null;

/**
 * Can the status sentence change between one tick and the next?
 *
 * Only two things in it move with the wall clock: the remaining time on
 * `bypassUntil`, and the pass records `activePassesOf` filters by `expiresAt`.
 * Everything else in getStatusMessage() (the master switch, the bucket switches,
 * `scheduleActive`, the friction values) comes out of the state object, and the
 * state object only changes through updateUI().
 */
function statusCanTick(state, now) {
  return (Number(state.bypassUntil) || 0) > now || activePassesOf(state, now).length > 0;
}

// Whether the last render was one of those moving sentences. The tick after a
// countdown ends has nothing left to count, but it is still the tick that has to
// replace "Blocking resumes in…" with the resting sentence — so one more render
// is allowed through before the ticker goes quiet.
let statusWasCountingDown = false;

/**
 * `force` is passed by updateUI, which has just replaced the state (and nulled
 * the memo below) and therefore must render whatever the guard thinks.
 */
function refreshStatusOnly(force) {
  if (!latestState) {
    return;
  }

  // Cheapest possible tick: with no pass running and no bypass pending, the
  // sentence provably cannot differ from the one already on screen, so there is
  // nothing to recompute. This used to filter all 2,505 curated site objects and
  // rebuild the whole sentence once a second for the entire time the popup was
  // open, only for the memo below to throw the identical string away.
  // The pass-limit sentence names a time; once that time passes it must go.
  if (passLimitLineExpiresAt && passLimitLineExpiresAt <= Date.now()) {
    renderPassLimitLine(latestState);
  }

  const counting = statusCanTick(latestState, Date.now());

  if (!force && !counting && !statusWasCountingDown) {
    return;
  }

  statusWasCountingDown = counting;

  const text = getStatusMessage(latestState);

  // This runs once a second for as long as the popup is open. While a pass is
  // counting down the sentence really does change every tick, but the rest of
  // the time it is byte-identical — and assigning textContent unconditionally
  // destroys and rebuilds the text node, invalidating layout every second for
  // no visible change. Write only when there is something different to write.
  if (text === lastStatusText) {
    return;
  }

  lastStatusText = text;
  status.textContent = text;
  status.hidden = text === "";
  // The warning describes the master switch too while it is showing.
  toggle.setAttribute(
    "aria-describedby",
    latestState.hostAccess === false && latestState.enabled
      ? (text ? "hostAccessMessage status" : "hostAccessMessage")
      : "status"
  );
  renderPassControls(latestState);
}

// ---------------------------------------------------------------------------
// Weekly recap + the voluntary "did you make it?" follow-up
// ---------------------------------------------------------------------------

const madePrompt = document.getElementById("madePrompt");
const madePromptText = document.getElementById("madePromptText");
const markMadeButton = document.getElementById("markMade");
const dismissMadeButton = document.getElementById("dismissMade");

// Both answers hide the prompt with focus on the button just pressed, so
// focus fell to the popup's body and the next Tab started from the top with
// nothing said. Move it to the recap, where "made" is counted, or to the
// popup's title when the recap is off. Both targets are outside the prompt,
// so it does not matter that this listener runs before the answer's own.
function focusAfterMadePrompt() {
  const recap = document.getElementById("popupRecap");
  const target = recap && !recap.hidden ? recap : document.getElementById("popupTitle");

  if (!target || typeof target.focus !== "function") {
    return;
  }

  if (target.getAttribute("tabindex") === null) {
    target.setAttribute("tabindex", "-1");
  }
  target.focus();
}
const popupRecap = document.getElementById("popupRecap");
const popupRecapGrid = document.getElementById("popupRecapGrid");
const popupRecapCopy = document.getElementById("popupRecapCopy");
const popupRecapNotice = document.getElementById("popupRecapNotice");

// Counts only — no score, no streak, no ranking, no projection.
const RECAP_FIGURES = [
  ["interruptions", "recapInterrupted"],
  ["left", "recapLeft"],
  ["continued", "recapContinued"],
  ["alternativesSelected", "recapSelected"],
  ["alternativesMade", "recapMade"]
];

function renderRecap(state) {
  if (!popupRecap || !popupRecapGrid) {
    return;
  }

  const recap = state && state.recap;

  if (!recap || !recap.hasActivity || state.recapEnabled === false) {
    popupRecap.hidden = true;
    return;
  }

  popupRecapGrid.replaceChildren();

  const totals = recap.totals && typeof recap.totals === "object" ? recap.totals : {};
  RECAP_FIGURES.forEach(([event, labelKey]) => {
    const label = document.createElement("dt");
    label.textContent = t(labelKey);

    const value = document.createElement("dd");
    const n = totals[event];
    value.textContent = typeof n === "number" && Number.isFinite(n) && n >= 0
      ? String(Math.floor(n))
      : t("androidRecapNotRecorded") !== "androidRecapNotRecorded" && t("androidRecapNotRecorded")
        ? t("androidRecapNotRecorded")
        : "Not recorded on this device";

    popupRecapGrid.append(label, value);
  });

  currentRecap = recap;
  if (popupRecapNotice) {
    popupRecapNotice.textContent = "";
  }
  popupRecap.hidden = false;
}

// "Copy recap": the same plain text the Android app copies. A figure the engine
// did not give us is reported as not recorded, never as a zero. The extension
// records every figure, so in practice each line carries a number.
let currentRecap = null;

function recapLabel(key, fallback) {
  const text = t(key);
  return text && text !== key ? text : fallback;
}

function buildRecapText(recap, translate) {
  const say = translate || recapLabel;
  const lines = [say("popupRecapTitle", "Last 7 days") + (recap && recap.from && recap.to ? ` (${recap.from} \u2013 ${recap.to})` : "")];
  const fallbacks = {
    recapInterrupted: "Ordering pages interrupted",
    recapLeft: "Times you left",
    recapContinued: "Times you continued",
    recapSelected: "Alternatives you chose",
    recapMade: "Alternatives you marked as made"
  };
  const totals = recap && recap.totals && typeof recap.totals === "object" ? recap.totals : {};
  RECAP_FIGURES.forEach(([event, labelKey]) => {
    const n = totals[event];
    const value = typeof n === "number" && Number.isFinite(n) && n >= 0
      ? String(Math.floor(n))
      : say("androidRecapNotRecorded", "Not recorded on this device");
    lines.push(say(labelKey, fallbacks[labelKey]) + ": " + value);
  });
  return lines.join("\n");
}

const CLIPBOARD_DEADLINE_MS = 2000;

function clipboardDeadline(promise) {
  if (typeof setTimeout !== "function") {
    return promise;
  }
  // A clipboard promise that never settles must not hang the button.
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error("clipboard timeout")), CLIPBOARD_DEADLINE_MS);
    promise.then(
      (value) => { clearTimeout(timer); resolve(value); },
      (error) => { clearTimeout(timer); reject(error); }
    );
  });
}

async function writeClipboardText(text, nav, doc) {
  try {
    if (nav && nav.clipboard && nav.clipboard.writeText) {
      await clipboardDeadline(Promise.resolve(nav.clipboard.writeText(text)));
      return true;
    }
  } catch (error) {
    // fall through to the legacy path
  }
  let area = null;
  try {
    area = doc.createElement("textarea");
    area.value = text;
    area.setAttribute("readonly", "");
    area.style.position = "fixed";
    area.style.opacity = "0";
    doc.body.appendChild(area);
    area.select();
    return !!(doc.execCommand && doc.execCommand("copy"));
  } catch (error) {
    return false;
  } finally {
    try {
      if (area) {
        area.remove();
      }
    } catch (error) {
      // already gone
    }
  }
}

let copyRecapSequence = 0;

async function copyRecap() {
  if (!currentRecap || !popupRecapNotice) {
    return;
  }
  const mine = ++copyRecapSequence;
  const ok = await writeClipboardText(buildRecapText(currentRecap), typeof navigator !== "undefined" ? navigator : null, document);
  if (mine !== copyRecapSequence) {
    return; // a newer click owns the notice
  }
  // Clear first, then set on the next tick, so the polite live region
  // announces an identical message again.
  popupRecapNotice.textContent = "";
  await new Promise((resolve) => setTimeout(resolve, 0));
  if (mine !== copyRecapSequence) {
    return;
  }
  popupRecapNotice.textContent = ok
    ? recapLabel("reportCopied", "Copied. Nothing has been sent \u2014 paste it wherever you want to.")
    : recapLabel("popupRecapCopyFailed", "Could not copy the recap. Select the figures above and copy them.");
  popupRecapNotice.classList.toggle("is-error", !ok);
}

if (popupRecapCopy) {
  popupRecapCopy.addEventListener("click", copyRecap);
}

/**
 * Resolve a pending alternative's id to the title the user actually saw.
 *
 * A pending entry is `{ id, at }` — the id of a catalog entry or of something
 * the user wrote themselves. The popup does not load the recipe module, so it
 * reads the packaged catalog directly (a same-origin, extension-local file:
 * this is not a network request) and the user's own alternatives from storage.
 * Both lookups are best effort — an unknown id simply goes unnamed, exactly as
 * before, rather than blocking the prompt.
 */
let alternativeTitles = null;

async function loadAlternativeTitles() {
  if (alternativeTitles) {
    return alternativeTitles;
  }

  const titles = new Map();

  try {
    const { customAlternatives } = await chrome.storage.local.get(["customAlternatives"]);
    (Array.isArray(customAlternatives) ? customAlternatives : []).forEach((entry) => {
      if (entry && entry.id && entry.title) {
        titles.set(String(entry.id), String(entry.title));
      }
    });
  } catch (error) {
    console.error("Could not read your own alternatives:", error);
  }

  try {
    const response = await fetch(chrome.runtime.getURL("data/recipes.json"));
    const catalog = await response.json();

    [...(catalog.recipes || []), ...(catalog.quickAlternatives || [])].forEach((entry) => {
      if (entry && entry.id && entry.title) {
        titles.set(String(entry.id), String(entry.title));
      }
    });
  } catch (error) {
    console.error("Could not read the alternatives catalog:", error);
  }

  alternativeTitles = titles;
  return alternativeTitles;
}

/**
 * "3 hours ago", in the user's language, with no message key of its own.
 *
 * Intl.RelativeTimeFormat is a platform API, so this stays correct in all 85
 * locales — including the ones where the plural rules are not "add an s" —
 * without inventing a string anyone has to translate. i18n.js has already
 * stamped the active language onto <html lang>, so reading it here is what
 * makes the phrasing follow the language the user picked.
 */
function formatRoughAge(at, now) {
  const elapsed = now - Number(at);

  if (!Number.isFinite(elapsed) || elapsed < 0) {
    return "";
  }

  const language = (document.documentElement && document.documentElement.lang) || "en";
  const hours = Math.round(elapsed / (60 * 60 * 1000));
  const minutes = Math.round(elapsed / (60 * 1000));

  try {
    const relative = new Intl.RelativeTimeFormat(language, { numeric: "auto" });
    return hours >= 1 ? relative.format(-hours, "hour") : relative.format(-Math.max(minutes, 0), "minute");
  } catch (error) {
    return "";
  }
}

[markMadeButton, dismissMadeButton].forEach((button) => {
  if (button) {
    button.addEventListener("click", () => focusAfterMadePrompt());
  }
});

// Shown only when there is something pending, and only ever asked once per
// choice: answering either way clears it. FitShield never chases the user for
// an answer and never sends a notification about it.
//
// It used to ask "Did you make it?" and name nothing at all. The entry it means
// can be up to 48 hours old (the core expires them at that point) and the user
// may have chosen several things since, so "it" was unanswerable: saying yes
// recorded a meal against an entry they could not identify. It now says which
// one, and roughly when they chose it.
async function renderMadePrompt() {
  if (!madePrompt) {
    return;
  }

  const { pendingAlternatives } = await chrome.storage.local.get(["pendingAlternatives"]);
  const pending = Array.isArray(pendingAlternatives) ? pendingAlternatives : [];
  const latest = pending[pending.length - 1];

  if (!latest || !latest.id) {
    madePrompt.hidden = true;
    return;
  }

  const titles = await loadAlternativeTitles();
  const title = titles.get(String(latest.id)) || "";
  const age = formatRoughAge(latest.at, Date.now());

  madePromptText.replaceChildren();

  if (title) {
    const name = document.createElement("strong");
    name.textContent = title;
    madePromptText.append(name);

    if (age) {
      const when = document.createElement("span");
      when.className = "muted";
      when.textContent = ` · ${age}`;
      madePromptText.append(when);
    }

    madePromptText.append(document.createTextNode(` — ${t("popupMarkMade")}`));
  } else {
    // An id with no title left (a custom alternative the user has since
    // deleted). Ask the plain question rather than an empty one.
    madePromptText.textContent = t("popupMarkMade");
  }

  madePrompt.dataset.alternativeId = latest.id;
  madePrompt.hidden = false;
}

// The worker owns pendingAlternatives; a page-side read-filter-write would race
// its serialised chain, so both answers are messages. The worker replies
// {ok:false} when the write fails: the question is then still unanswered, so it
// goes back on screen with the reason, and the same button can be tried again.
async function answerMadePrompt(button, send) {
  const id = madePrompt.dataset.alternativeId;
  madePrompt.hidden = true;
  let saved = false;
  let failure = null;
  let reason = null;

  try {
    const response = await send(id);
    reason = response && response.reason;
    saved = Boolean(response && response.ok);
    failure = response && response.error;
  } catch (error) {
    failure = error;
  }

  if (saved) {
    await loadState();
    return;
  }

  madePrompt.hidden = false;
  button.focus();
  await reportSaveFailure(failure, reason);
}

if (markMadeButton) {
  markMadeButton.addEventListener("click", () => answerMadePrompt(markMadeButton,
    (id) => chrome.runtime.sendMessage({ type: "markAlternativeMade", id })));
}

if (dismissMadeButton) {
  // Dismissing records nothing at all. Not making it is not a failure and is
  // not something FitShield keeps a number for.
  dismissMadeButton.addEventListener("click", () => answerMadePrompt(dismissMadeButton,
    (id) => chrome.runtime.sendMessage({ type: "dismissAlternative", id })));
}

// "X of Y passes left today", shown only when the user set a daily limit; when
// the limit or cooldown is refusing a pass right now it says when the next one
// is available. The popup grants nothing itself, so this is information only.
let passLimitLineExpiresAt = 0;

// Used only when the time to name is outside the Date range.
const noTimeLimitSentence = () => tOrFallback("passLimitReachedNoTime", "You've used today's passes.", []);
const noTimeCooldownSentence = () => tOrFallback("passCooldownActiveNoTime", "The next pass is not available yet.", []);

function renderPassLimitLine(state) {
  const line = document.getElementById("passLimitLine");
  if (!line) {
    return;
  }
  const limit = Number(state.passDailyLimit) || 0;
  const hasLimit = limit > 0 && state.passesLeftToday !== null && state.passesLeftToday !== undefined;
  // A reason whose time is already behind us is no longer a refusal.
  const reasonLive = (Number(state.nextPassAt) || 0) > Date.now();
  const reason = reasonLive ? state.passLimitReason : "";
  const parts = [];
  passLimitLineExpiresAt = reason === "daily-limit" || reason === "cooldown" ? Number(state.nextPassAt) : 0;

  if (hasLimit) {
    parts.push(tOrFallback("passesLeftToday", "$1 of $2 passes left today", [String(state.passesLeftToday), String(limit)]));
  }
  if (reason === "daily-limit" || reason === "cooldown") {
    const when = new Date(Number(state.nextPassAt) || 0);
    // A clock beyond the Date range gives "Invalid Date": say the sentence without a time.
    const at = Number.isNaN(when.getTime()) ? "" : clockText(when);
    parts.push(reason === "daily-limit"
      ? (at ? tOrFallback("passLimitReached", "You've used today's passes. More are available at $1.", [at])
        : noTimeLimitSentence())
      : (at ? tOrFallback("passCooldownActive", "Next pass available at $1.", [at])
        : noTimeCooldownSentence()));
  }

  line.textContent = parts.join(" ");
  line.hidden = parts.length === 0;
}

function tOrFallback(key, fallback, subs) {
  const value = t(key, subs);
  if (value && value !== key) {
    return value;
  }
  return fallback.replace(/\$([1-9])/g, (m, n) => (subs[Number(n) - 1] == null ? "" : String(subs[Number(n) - 1])));
}

// A worker answer is data from another context: lists that are not arrays and
// schedule times that are not "HH:MM" strings fall back to defaults instead of
// throwing inside the render.
function sanitizeState(state) {
  const list = (value) => (Array.isArray(value) ? value : []);
  const time = (value, fallback) => (typeof value === "string" && /^\d{1,2}:\d{2}$/.test(value) ? value : fallback);

  return {
    ...state,
    deliverySites: list(state.deliverySites),
    fastFoodSites: list(state.fastFoodSites),
    customSites: list(state.customSites),
    passes: list(state.passes),
    scheduleStart: time(state.scheduleStart, DEFAULT_SCHEDULE_START),
    scheduleEnd: time(state.scheduleEnd, DEFAULT_SCHEDULE_END)
  };
}

function updateUI(rawState) {
  const state = sanitizeState(rawState);
  latestState = state;
  renderPassLimitLine(state);

  const {
    enabled = false,
    bypassUntil = 0,
    timerSeconds = DEFAULT_TIMER_SECONDS,
    passDurationMinutes = DEFAULT_PASS_DURATION_MINUTES,
    schedule = null,
    scheduleEnabled = false,
    scheduleStart = DEFAULT_SCHEDULE_START,
    scheduleEnd = DEFAULT_SCHEDULE_END,
    scheduleSimple = true,
    scheduleActive = false,
    deliverySitesEnabled = true,
    fastFoodSitesEnabled = true,
    customSitesEnabled = true,
    deliverySites = [],
    fastFoodSites = [],
    customSites = []
  } = state;

  // The worker projects this out of the canonical schedule, and it is the flag
  // the two time inputs and the summary below are gated on. It was destructured
  // here and then dropped, so the module-level copy stayed at its `true`
  // default: over a multi-window schedule the pair rendered enabled, accepted
  // an edit, and the worker correctly refused the lossy rebuild — a control
  // that takes input and discards it.
  scheduleIsSimple = scheduleSimple !== false;

  const bypassActive = enabled && bypassUntil > Date.now();
  // One walk of the site arrays for this state, shared with the two count labels
  // below (which used to re-filter the same 2,505 objects a second time) and with
  // getStatusMessage() further down the same call.
  const counts = enabledCountsOf(state);
  const activeSiteCount =
    (deliverySitesEnabled ? counts.delivery : 0) +
    (fastFoodSitesEnabled ? counts.fastFood : 0) +
    (customSitesEnabled ? counts.custom : 0);

  toggle.checked = enabled;
  deliverySitesEnabledInput.checked = deliverySitesEnabled;
  fastFoodSitesEnabledInput.checked = fastFoodSitesEnabled;
  customSitesEnabledInput.checked = customSitesEnabled;
  timerSlider.value = normalizeTimerSeconds(timerSeconds);
  timerSecondsInput.value = normalizeTimerSeconds(timerSeconds);
  setTimerDisplay(normalizeTimerSeconds(timerSeconds));
  passDurationSlider.value = normalizePassDurationMinutes(passDurationMinutes);
  passDurationMinutesInput.value = normalizePassDurationMinutes(passDurationMinutes);
  setPassDisplay(normalizePassDurationMinutes(passDurationMinutes));
  scheduleEnabledInput.checked = scheduleEnabled;
  scheduleStartInput.value = scheduleStart;
  scheduleEndInput.value = scheduleEnd;
  updateScheduleControls(scheduleEnabled);
  deliveryCount.textContent = t("deliverySitesEnabledCount", [
    String(counts.delivery),
    String(deliverySites.length)
  ]);
  fastFoodCount.textContent = t("fastFoodSitesEnabledCount", [
    String(counts.fastFood),
    String(fastFoodSites.length)
  ]);

  scheduleSummary.textContent = describeSimpleSchedule(schedule, scheduleEnabled, scheduleStart, scheduleEnd);

  renderHostAccess(state);

  card.classList.toggle("glow", state.hostAccess !== false && enabled && activeSiteCount > 0 && (scheduleActive || !scheduleEnabled) && !bypassActive);

  renderRecap(state);
  renderPassControls(state);

  // A fresh state always re-renders the sentence, even if it happens to read
  // the same as the last tick — otherwise the memo above would swallow a
  // language change, which rewrites every string without changing the state.
  lastStatusText = null;
  refreshStatusOnly(true);
}

// Never rejects: a restarting worker must not turn into an unhandled rejection,
// and must not be mistaken for a failed write by the callers that follow one.
// Returns true when the worker answered with a state.
const STATE_DEADLINE_MS = 3000;
let stateRequestSeq = 0;

async function loadState() {
  const seq = (stateRequestSeq += 1);
  let response = null;
  let timer = null;

  try {
    // A worker that hangs (rather than rejecting) must still end in a sentence.
    response = await Promise.race([
      chrome.runtime.sendMessage({ type: "getBlockState" }),
      new Promise((resolve) => { timer = setTimeout(() => resolve(null), STATE_DEADLINE_MS); })
    ]);
  } catch (error) {
    response = null;
  }

  clearTimeout(timer);

  // A newer request has been issued since: its answer wins, this one is dropped.
  if (seq !== stateRequestSeq) {
    return Boolean(response && response.ok);
  }

  if (response && response.ok) {
    try {
      updateUI(response);
      return true;
    } catch (error) {
      console.error("Could not render the state:", error);
      await renderUnreachable();
      return false;
    }
  }

  if (!latestState) {
    await renderUnreachable();
  }

  return false;
}

// The worker did not answer and nothing has ever rendered: say so, and show the
// stored master switch instead of the HTML default (which reads OFF).
async function renderUnreachable() {
  try {
    const stored = await chrome.storage.local.get(["enabled"]);

    if (stored && typeof stored.enabled === "boolean") {
      toggle.checked = stored.enabled;
    }
  } catch (error) {
    // Storage unreadable too: the sentence below is still true.
  }

  status.textContent = tOr(
    "diagWorkerDown",
    "FitShield's background service is not responding, so nothing is being blocked."
  );
}

// English until localization adds a "saveFailedNotice" message (no locale key yet).
const SAVE_FAILED_NOTICE = "Could not save that change. Showing what is stored.";

// The worker's notConfirmed reply: the write started and may still finish, so
// the page must not say nothing changed.
const SAVE_NOT_CONFIRMED_NOTICE = "That change wasn't confirmed. Check your list before trying again.";

// A rejected write must not leave a control showing a state storage does not
// hold: re-render from what is stored and say so in the existing live region.
async function reportSaveFailure(error, reason) {
  console.error("Failed to save settings:", error);
  try {
    await loadState();
  } catch (reloadError) {
    // The worker is unreachable; the next tick repaints from the last state.
  }
  showQuickAddResult(
    reason === "notConfirmed"
      ? tOr("saveNotConfirmed", SAVE_NOT_CONFIRMED_NOTICE)
      : tOr("saveFailedNotice", SAVE_FAILED_NOTICE),
    "error"
  );
}

// Through the worker, so the write is ordered with its own. Written directly
// only when no worker takes the request, as preferences.js does. A refusal
// throws, carrying the reply's reason. Read-modify-write callers await
// pendingWrite so they never read behind a write still on its way. The popup
// removes nothing: a removal could release a pass limit (see settings.js).
let pendingWrite = Promise.resolve();
function writeSettings(settings) {
  const done = (async () => {
    let reply = null;
    let timer;
    try {
      // Past the worker's own 8s wait; it may still write, so not confirmed.
      reply = await Promise.race([
        chrome.runtime.sendMessage({ type: "setSettings", settings }),
        new Promise((resolve) => { timer = setTimeout(() => resolve({ ok: false, error: "No answer.", reason: "notConfirmed" }), 10000); })
      ]);
    } catch (error) {
      // No worker to ask.
    }
    clearTimeout(timer);
    if (reply && reply.ok === false) {
      throw Object.assign(new Error(String(reply.error)), { reason: reply.reason });
    }
    if (reply && Array.isArray(reply.saved)) return;
    await chrome.storage.local.set(settings);
  })();
  pendingWrite = Promise.allSettled([pendingWrite, done]);
  return done;
}

// `rethrow` lets a caller with its own error reporting (quick add) keep it.
async function saveSettings(partialState, { rethrow = false } = {}) {
  try {
    await writeSettings(partialState);
  } catch (error) {
    if (rethrow) {
      throw error;
    }
    await reportSaveFailure(error, error.reason);
    return false;
  }

  await loadState();
  return true;
}

function saveLiveValue(partialState) {
  writeSettings(partialState).catch((error) => reportSaveFailure(error, error.reason));
}

function openSettings(path = "settings.html") {
  window.open(chrome.runtime.getURL(path), "_blank", "noopener");
}

function openBlocklistSettings(searchTerm = "") {
  const url = new URL(chrome.runtime.getURL("settings.html"));
  const query = String(searchTerm || "").trim();

  if (query) {
    url.searchParams.set("q", query);
  }

  url.hash = "customize-blocklist";
  window.open(url.toString(), "_blank", "noopener");
}

toggle.addEventListener("change", async () => {
  await saveSettings({
    enabled: toggle.checked,
    bypassUntil: 0
  });
});

deliverySitesEnabledInput.addEventListener("change", async () => {
  await saveSettings({ deliverySitesEnabled: deliverySitesEnabledInput.checked });
});

fastFoodSitesEnabledInput.addEventListener("change", async () => {
  await saveSettings({ fastFoodSitesEnabled: fastFoodSitesEnabledInput.checked });
});

customSitesEnabledInput.addEventListener("change", async () => {
  await saveSettings({ customSitesEnabled: customSitesEnabledInput.checked });
});

// Quick add. Identical to Settings' add: FitShieldCore.normalizeCustomSites for
// validation, chrome.storage.local `customSites` as the store, re-enable on
// duplicate. Reads storage (not latestState) so a stale popup cannot overwrite
// sites added elsewhere.
const quickAddInput = document.getElementById("quickAddInput");
const quickAddButton = document.getElementById("quickAddButton");
const quickAddResult = document.getElementById("quickAddResult");

function showQuickAddResult(message, kind) {
  quickAddResult.className = "quick-add-result " + kind;
  quickAddResult.textContent = message;
}

// English fallback for sentences added after the locale files were last synced.
function tOr(key, fallback, subs) {
  const value = t(key, subs);
  return value === key ? fallback : value;
}

// The engine silently drops custom sites beyond its cap on every read; the cap
// is exported by the engine as FitShieldCore.MAX_CUSTOM_SITES.
let quickAddBusy = false;

// Clears the field only while it still holds what was submitted: anything typed
// while the add was in flight is the user's next entry.
function clearQuickAddIfUnchanged(submitted) {
  if (quickAddInput.value.trim() === submitted) {
    quickAddInput.value = "";
  }
}

async function quickAddSite() {
  if (quickAddBusy) {
    return;
  }

  const [record] = FitShieldCore.normalizeCustomSites([{ domain: quickAddInput.value, enabled: true }]);

  if (!record) {
    quickAddInput.setAttribute("aria-invalid", "true");
    showQuickAddResult(
      FitShieldCore.parseCustomDomain(quickAddInput.value).reason === "public-suffix"
        ? tOr("customSitePublicSuffix", "That is a whole domain ending like \".com\", which would block far too much. Enter a specific site such as example.com.")
        : t("invalidUrlNotice"),
      "error"
    );
    quickAddInput.focus();
    return;
  }

  quickAddInput.removeAttribute("aria-invalid");
  quickAddBusy = true;
  quickAddButton.disabled = true;
  const submitted = quickAddInput.value.trim();

  try {
    const stored = await chrome.storage.local.get(["customSitesEnabled"]);
    const wasEnabled = stored.customSitesEnabled !== false;
    // The worker applies the add as one serialised read-modify-write, so a Settings
    // tab or a second popup cannot overwrite it with a stale whole-list write.
    const reply = await chrome.runtime.sendMessage({ type: "addCustomSite", domain: record.domain });

    if (reply && !reply.ok && reply.reason === "notConfirmed") {
      // Reload first: the message must be the last thing the live region says.
      await loadState();
      showQuickAddResult(tOr("saveNotConfirmed", SAVE_NOT_CONFIRMED_NOTICE), "error");
      return;
    }

    if (!reply || !reply.ok) {
      const error = reply && reply.error;
      const cap = String(FitShieldCore.MAX_CUSTOM_SITES);
      if ((error === "public-suffix" || error === "invalid-domain") && quickAddInput.value.trim() === submitted) {
        quickAddInput.setAttribute("aria-invalid", "true");
      }
      showQuickAddResult(
        error === "limit" ? tOr("customSitesLimitReached", `You've reached the limit of ${cap} custom sites. Remove one to add another.`, [cap])
          : error === "public-suffix" ? tOr("customSitePublicSuffix", "That is a whole domain ending like \".com\", which would block far too much. Enter a specific site such as example.com.")
          : error === "invalid-domain" ? t("invalidUrlNotice")
          : tOr("customSiteSaveFailed", "Couldn't save that site. Your blocklist was not changed."),
        "error"
      );
      if (!error) {
        await loadState();
      }
      return;
    }

    // A site the user just added must actually block: make sure the custom
    // bucket is on, as the Custom sites switch beside it would show.
    // Its own catch: the site is stored by now, so a failure here must not say
    // the blocklist is unchanged.
    try {
      if (wasEnabled) {
        await loadState();
      } else {
        await saveSettings({ customSitesEnabled: true }, { rethrow: true });
      }
    } catch (error) {
      console.error("Failed to turn Custom sites on:", error);
      // The switch-on may still land: do not say it failed.
      if (error.reason === "notConfirmed") {
        clearQuickAddIfUnchanged(submitted);
        await loadState();
        showQuickAddResult(tOr("saveNotConfirmed", SAVE_NOT_CONFIRMED_NOTICE), "error");
        return;
      }
      clearQuickAddIfUnchanged(submitted);
      showQuickAddResult(
        tOr(
          "quickAddEnableFailed",
          `${record.domain} was added, but Custom sites could not be turned on, so it is not blocked yet.`,
          [record.domain]
        ),
        "error"
      );
      await loadState();
      return;
    }
    customSitesEnabledInput.checked = true;
    clearQuickAddIfUnchanged(submitted);

    let message;
    // "so it is blocked" cannot be promised without access to all websites.
    if (!wasEnabled && !(latestState && (latestState.hostAccess === false || latestState.hostAccessNone === true))) {
      message = tOr(
        "quickAddEnabledCategory",
        `${record.domain} was added, and Custom sites was turned on so it is blocked.`,
        [record.domain]
      );
    } else {
      message = t(reply.existed ? "alreadyOnBlocklist" : "addedToBlocklist", [record.domain]);
    }
    showQuickAddResult(message, "ok");
  } catch (error) {
    showQuickAddResult(
      tOr("customSiteSaveFailed", "Couldn't save that site. Your blocklist was not changed."),
      "error"
    );
    await loadState();
  } finally {
    quickAddBusy = false;
    quickAddButton.disabled = false;
  }
}

quickAddButton.addEventListener("click", quickAddSite);
quickAddInput.addEventListener("keydown", (event) => {
  if (event.key === "Enter") {
    event.preventDefault();
    quickAddSite();
  }
});
quickAddInput.addEventListener("input", () => quickAddInput.removeAttribute("aria-invalid"));

toggleDeliveryListButton.addEventListener("click", () => openBlocklistSettings());
toggleFastFoodListButton.addEventListener("click", () => openBlocklistSettings());
toggleCustomListButton.addEventListener("click", () => openBlocklistSettings());

// ---------------------------------------------------------------------------
// Friction values, and the label that has to keep up with them.
//
// Two of the values a friction profile is made of — the countdown and the site
// open time — are editable from THIS page as well as from Settings. Settings
// derives `frictionProfile` from the resulting numbers and stores it alongside
// them; the popup wrote the numbers alone. So dragging the popup's timer to 300
// seconds left `frictionProfile: "standard"` in storage describing values that
// are nothing of the sort, and an exported backup carried that contradiction to
// the next device.
//
// Every surface now derives the label when it renders, so nothing shows the
// wrong one — but storage and the backup were still wrong, and the backup is
// the copy that outlives this machine. The derivation is core's: this page,
// settings.js and preferences.js each carried an identical private copy, written
// because core compared only two of the six fields. Core compares all six now.
const FRICTION_VALUE_KEYS = Object.keys(core.frictionProfileValues("standard")).filter(
  (key) => key !== "frictionProfile"
);

const frictionProfileFor = (values) => core.detectFrictionProfile(values);

async function saveFrictionValues(partial) {
  let stored;

  try {
    await pendingWrite;
    stored = await chrome.storage.local.get(FRICTION_VALUE_KEYS);
  } catch (error) {
    // Say so and re-render from what is stored, which reverts the control.
    await reportSaveFailure(error);
    return;
  }

  const next = { ...core.readSettings(stored), ...partial };

  await saveSettings({ ...partial, frictionProfile: frictionProfileFor(next) });
}

// Dragging fires `input` per pixel and `change` once, on release — so the live
// value stays a cheap single-key write and the profile is recomputed once the
// user has settled, exactly as the settings page does it.
timerSlider.addEventListener("input", () => {
  const timerSeconds = normalizeTimerSeconds(timerSlider.value);
  timerSecondsInput.value = timerSeconds;
  setTimerDisplay(timerSeconds);
  saveLiveValue({ timerSeconds });
});

timerSlider.addEventListener("change", async () => {
  await saveFrictionValues({ timerSeconds: normalizeTimerSeconds(timerSlider.value) });
});

timerSecondsInput.addEventListener("change", async () => {
  const timerSeconds = normalizeTimerSeconds(timerSecondsInput.value);
  timerSecondsInput.value = timerSeconds;
  timerSlider.value = timerSeconds;
  setTimerDisplay(timerSeconds);
  await saveFrictionValues({ timerSeconds });
});

passDurationSlider.addEventListener("input", () => {
  const passDurationMinutes = normalizePassDurationMinutes(passDurationSlider.value);
  passDurationMinutesInput.value = passDurationMinutes;
  setPassDisplay(passDurationMinutes);
  saveLiveValue({ passDurationMinutes });
});

passDurationSlider.addEventListener("change", async () => {
  await saveFrictionValues({
    passDurationMinutes: normalizePassDurationMinutes(passDurationSlider.value)
  });
});

passDurationMinutesInput.addEventListener("change", async () => {
  const passDurationMinutes = normalizePassDurationMinutes(passDurationMinutesInput.value);
  passDurationMinutesInput.value = passDurationMinutes;
  passDurationSlider.value = passDurationMinutes;
  setPassDisplay(passDurationMinutes);
  await saveFrictionValues({ passDurationMinutes });
});

scheduleEnabledInput.addEventListener("change", async () => {
  updateScheduleControls(scheduleEnabledInput.checked);
  await saveSettings({
    scheduleEnabled: scheduleEnabledInput.checked
  });
});

scheduleStartInput.addEventListener("change", async () => {
  await saveSettings({
    scheduleStart: scheduleStartInput.value || DEFAULT_SCHEDULE_START
  });
});

scheduleEndInput.addEventListener("change", async () => {
  await saveSettings({
    scheduleEnd: scheduleEndInput.value || DEFAULT_SCHEDULE_END
  });
});

popupSearchButton.addEventListener("click", () => {
  openBlocklistSettings(popupSearchInput.value);
});

popupSearchInput.addEventListener("keydown", (event) => {
  if (event.key === "Enter") {
    event.preventDefault();
    openBlocklistSettings(popupSearchInput.value);
  }
});

openSettingsButton.addEventListener("click", () => {
  openSettings();
});

openMetadataBlockingButton.addEventListener("click", () => {
  // Deep-link to the country & category blocking section in settings.
  openSettings("settings.html#metadata-blocking");
});

// Resolve once the stored UI language has been applied so the first render
// uses the right locale instead of flashing the browser default.
const i18nReady = (typeof FitShieldI18n !== "undefined" && FitShieldI18n.ready)
  ? FitShieldI18n.ready
  : Promise.resolve();

i18nReady.then(loadState).then(renderMadePrompt).catch((error) => {
  console.error("Popup start-up failed:", error);
  return renderUnreachable();
}).catch(() => {});
loadTheme();
// Called with no argument on purpose: the ticker never forces a render past the
// guard inside refreshStatusOnly, so an idle popup costs one comparison a second.
setInterval(() => refreshStatusOnly(), 1000);

// Re-render dynamic strings when the language changes. Static data-i18n
// elements are handled by i18n.js itself.
if (typeof FitShieldI18n !== "undefined" && FitShieldI18n.onChange) {
  FitShieldI18n.onChange(() => {
    if (latestState) {
      updateUI(latestState);
    }

    // The follow-up prompt now carries a localized relative time ("3 hours
    // ago"), so it has to be rebuilt in the new language too — it was the one
    // dynamic string on this page that a language change left behind.
    renderMadePrompt();
  });
}
