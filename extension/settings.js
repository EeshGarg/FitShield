/**
 * FitShield settings — blocklist customization, country/category blocking,
 * language, appearance, statistics, backup, and reset.
 *
 * The preference surfaces added for the decision flow (friction, schedules,
 * kitchen, custom alternatives, recap, preview, reporting) live in
 * preferences.js, which loads after this file.
 */

// Localization helper (i18n.js loads first). Falls back to the key when a
// message is missing so the gap is visible rather than blank.
const t = (key, subs) =>
  (typeof FitShieldI18n !== "undefined" ? FitShieldI18n.t(key, subs) : key);

// `t` returns the raw key when a message is missing, which is the right
// behaviour for a label (the gap is obvious) and the wrong behaviour for a
// sentence shown to a user (they read "confirmImportBackup"). For strings added
// after the locale files were last synced, fall back to the English text instead
// so the sentence is always readable; the key wins the moment it exists.
function tOr(key, fallback, subs) {
  const value = t(key, subs);
  return value === key ? fallback : value;
}

function siteUnit(count) {
  return t(count === 1 ? "unitSite" : "unitSites");
}

const DEFAULT_THEME = {
  bg: "#0f141b",
  panel: "#1a212b",
  border: "#2c3644",
  text: "#edf2f7",
  muted: "#a9b4c2",
  accent: "#7ef0a8",
  radius: 24,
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

// Color palettes for the theme mode selector. Radius and popup width
// are layout settings, so they are preserved when switching modes.

const bgColorInput = document.getElementById("bgColor");
const panelColorInput = document.getElementById("panelColor");
const borderColorInput = document.getElementById("borderColor");
const textColorInput = document.getElementById("textColor");
const mutedColorInput = document.getElementById("mutedColor");
const accentColorInput = document.getElementById("accentColor");
const radiusRange = document.getElementById("radiusRange");
const radiusValue = document.getElementById("radiusValue");
const popupWidthRange = document.getElementById("popupWidthRange");
const popupWidthValue = document.getElementById("popupWidthValue");
const resetThemeButton = document.getElementById("resetTheme");
const themeModeButtons = Array.from(document.querySelectorAll("[data-theme-mode]"));
const timerSlider = document.getElementById("timerSlider");
const timerDisplay = document.getElementById("timerDisplay");
const timerSecondsInput = document.getElementById("timerSeconds");
const passDurationSlider = document.getElementById("passDurationSlider");
const passDurationDisplay = document.getElementById("passDurationDisplay");
const passDurationMinutesInput = document.getElementById("passDurationMinutes");
const passDailyLimitInput = document.getElementById("passDailyLimit");
const passCooldownMinutesInput = document.getElementById("passCooldownMinutes");
const passLimitPendingNote = document.getElementById("passLimitPendingNote");
const allBlocklistsEnabledInput = document.getElementById("allBlocklistsEnabled");
const deliverySitesEnabledInput = document.getElementById("deliverySitesEnabled");
const fastFoodSitesEnabledInput = document.getElementById("fastFoodSitesEnabled");
const customSitesEnabledInput = document.getElementById("customSitesEnabled");
const toggleDeliveryListButton = document.getElementById("toggleDeliveryList");
const toggleFastFoodListButton = document.getElementById("toggleFastFoodList");
const toggleCustomListButton = document.getElementById("toggleCustomList");
const deliveryList = document.getElementById("deliveryList");
const fastFoodList = document.getElementById("fastFoodList");
const deliveryCount = document.getElementById("deliveryCount");
const fastFoodCount = document.getElementById("fastFoodCount");
const blocklistSearchInput = document.getElementById("blocklistSearchInput");
const blocklistSearchButton = document.getElementById("blocklistSearchButton");
const clearBlocklistSearchButton = document.getElementById("clearBlocklistSearch");
const customSiteInput = document.getElementById("customSiteInput");
const addCustomSiteButton = document.getElementById("addCustomSite");
const customSiteList = document.getElementById("customSiteList");
const customSiteEmpty = document.getElementById("customSiteEmpty");
const blocklistNotice = document.getElementById("blocklistNotice");

let latestBlockState = null;
// domain -> curated display label, derived once per block state for
// brandLabelForDomain(). See the note there for what this replaced.
let brandLabelByDomain = new Map();
let currentSearch = "";

const expandedSiteLists = {
  delivery: false,
  fastfood: false,
  custom: false
};


function buildTheme(theme) {
  const mergedTheme = {
    ...DEFAULT_THEME,
    ...theme
  };

  return {
    ...mergedTheme,
    panelSoft: hexToRgba(mergedTheme.text, 0.03),
    panelStrong: hexToRgba(mergedTheme.text, 0.045),
    shadow: hexToRgba(mergedTheme.accent, 0.14),
    accentDim: hexToRgba(mergedTheme.accent, 0.22)
  };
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

function applyTheme(theme) {
  // Render the validated, readable theme. The colour inputs and storage keep the
  // user's own values: this result is never written back.
  const mergedTheme = buildTheme(core.normalizeTheme(theme));
  const root = document.documentElement;

  root.style.setProperty("--bg", mergedTheme.bg);
  root.style.setProperty("--panel", mergedTheme.panel);
  root.style.setProperty("--panel-soft", mergedTheme.panelSoft);
  root.style.setProperty("--border", mergedTheme.border);
  root.style.setProperty("--text", mergedTheme.text);
  root.style.setProperty("--muted", mergedTheme.muted);
  root.style.setProperty("--accent", mergedTheme.accent);
  applyAccentContrast(root, mergedTheme);
  root.style.setProperty("--panel-radius", `${mergedTheme.radius}px`);
}

function readThemeFromInputs() {
  return buildTheme({
    bg: bgColorInput.value,
    panel: panelColorInput.value,
    border: borderColorInput.value,
    text: textColorInput.value,
    muted: mutedColorInput.value,
    accent: accentColorInput.value,
    radius: Number.parseInt(radiusRange.value, 10),
    popupWidth: Number.parseInt(popupWidthRange.value, 10)
  });
}

function populateInputs(theme) {
  bgColorInput.value = theme.bg;
  panelColorInput.value = theme.panel;
  borderColorInput.value = theme.border;
  textColorInput.value = theme.text;
  mutedColorInput.value = theme.muted;
  accentColorInput.value = theme.accent;
  radiusRange.value = theme.radius;
  setRangeDisplay(radiusRange, radiusValue, theme.radius);
  popupWidthRange.value = theme.popupWidth;
  setRangeDisplay(popupWidthRange, popupWidthValue, theme.popupWidth);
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

// Theme writes run one at a time, so a quick second edit reads the first one.
let themeQueue = Promise.resolve();

// A theme write that fails must not leave the page wearing colours the next
// open will not have: put the stored theme back and say so.
function persistTheme(build) {
  themeQueue = themeQueue.then(async () => {
    try {
      await chrome.storage.local.set(await build());
    } catch (error) {
      console.error("Failed to save the theme:", error);
      try {
        await loadTheme();
      } catch (reloadError) {
        // Storage is unreadable too; the notice below is still true.
      }
      setRepeatableNotice(tOr("saveFailedNotice", SAVE_FAILED_NOTICE));
    }
  });
  return themeQueue;
}

// Only the edited field goes over the stored theme: the other inputs may be
// older than what another tab saved.
async function saveTheme(field) {
  const edited = readThemeFromInputs();
  applyTheme(edited);
  await persistTheme(async () => {
    const { theme } = await readStoredTheme();
    return { theme: buildTheme({ ...theme, [field]: edited[field] }) };
  });
}

function applyThemeMode(mode) {
  const normalizedMode = normalizeThemeMode(mode);
  const isLight = resolveThemeMode(normalizedMode) === "light";
  document.documentElement.classList.toggle("theme-light", isLight);
  document.documentElement.style.colorScheme = isLight ? "light" : "dark";

  themeModeButtons.forEach((button) => {
    const isActive = button.dataset.themeMode === normalizedMode;
    button.classList.toggle("active", isActive);
    button.setAttribute("aria-pressed", String(isActive));
  });
}

async function setThemeMode(mode) {
  const normalizedMode = normalizeThemeMode(mode);
  const theme = buildThemeForMode(normalizedMode, {
    radius: Number.parseInt(radiusRange.value, 10),
    popupWidth: Number.parseInt(popupWidthRange.value, 10)
  });

  populateInputs(theme);
  applyTheme(theme);
  applyThemeMode(normalizedMode);
  await persistTheme(() => ({ theme, themeMode: normalizedMode }));
}

async function readStoredTheme() {
  const { theme, themeMode } = await chrome.storage.local.get(["theme", "themeMode"]);
  const mode = normalizeThemeMode(themeMode);
  return {
    mode,
    theme: shouldUseResolvedPreset(theme, mode) ? buildThemeForMode(mode, theme) : buildTheme(theme)
  };
}

async function loadTheme() {
  const { mode, theme } = await readStoredTheme();
  populateInputs(theme);
  applyTheme(theme);
  applyThemeMode(mode);
}

// A theme saved in another tab shows here too, so this tab's next edit starts
// from it. A change that lands while a control is held loads when it lets go.
const themeControls = [bgColorInput, panelColorInput, borderColorInput, textColorInput, mutedColorInput,
  accentColorInput, radiusRange, popupWidthRange];
let themeReloadDue = false;

function reloadTheme() {
  themeReloadDue = false;
  themeQueue.then(loadTheme).catch(() => {});
}

chrome.storage.onChanged?.addListener((changes, area) => {
  if (area !== "local" || !(changes.theme || changes.themeMode)) {
    return;
  }
  if (themeControls.includes(document.activeElement)) {
    themeReloadDue = true;
  } else {
    reloadTheme();
  }
});

themeControls.forEach((control) => control.addEventListener("blur", () => {
  if (themeReloadDue) {
    reloadTheme();
  }
}));



function formatTimerDisplay(seconds) {
  return `${seconds}s`;
}

function formatPassDisplay(minutes) {
  return `${minutes}m`;
}

function secondUnit(value) {
  return t(value === 1 ? "unitSecond" : "unitSeconds");
}

function minuteUnit(value) {
  return t(value === 1 ? "unitMinute" : "unitMinutes");
}

/**
 * A range input is announced by its accessible name and its NUMBER, and the
 * unit lives in a separate element beside it. So "Timer duration" was announced
 * as "60" and "Site open time" as "5" — one is seconds, the other is minutes,
 * and neither said which. `aria-valuetext` replaces the bare number with the
 * number and its unit.
 *
 * Written through the same helpers that write the visible chip, so the spoken
 * value cannot drift from the rendered one — including on a language change,
 * which re-runs renderBlocklist -> updateBlockingControls.
 */
function setTimerDisplay(seconds) {
  timerDisplay.textContent = formatTimerDisplay(seconds);
  timerSlider.setAttribute("aria-valuetext", `${seconds} ${secondUnit(seconds)}`);
}

function setPassDisplay(minutes) {
  passDurationDisplay.textContent = formatPassDisplay(minutes);
  passDurationSlider.setAttribute("aria-valuetext", `${minutes} ${minuteUnit(minutes)}`);
}

/**
 * The appearance sliders render their unit as a plain "px" after the number,
 * in the <small> that wraps the value. Reading the spoken value back off that
 * same line means there is one unit on the page rather than two copies of it
 * that can disagree.
 */
function setRangeDisplay(range, valueNode, value) {
  valueNode.textContent = String(value);
  const rendered = String(valueNode.parentElement ? valueNode.parentElement.textContent : value);
  range.setAttribute("aria-valuetext", rendered.replace(/\s+/g, " ").trim());
}

// This page has one schedule editor: the presets and per-window rows in "When
// FitShield is on", built by preferences.js. Do not add a second start/end pair
// here (finding F007: two editable controls for one setting). The popup's
// at-a-glance pair is a different surface, in popup.js.

// One normalizer for the whole product: FitShieldCore.normalizeCustomSites, which
// the worker and every import path also use. The local copy this replaces was
// built on `new URL()` and accepted anything parseable, so typing "doordash" or
// ".com" was confirmed with "Added to blocklist" while the rule it produced could
// never match, and "example.com." kept its trailing dot for the same result.
// Returns the normalized host, or null when the value is not a domain.
function normalizeCustomDomain(value) {
  const [record] = core.normalizeCustomSites([{ domain: value, enabled: true }]);
  return record ? record.domain : null;
}

function getDisabledKeys(sites) {
  return sites.filter((site) => site.enabled === false).map((site) => site.key);
}

function setNotice(message) {
  blocklistNotice.textContent = message;
}

// A live region only speaks when its text changes, so the same failure twice in
// a row (two colour drags, then a mode button) would be silent the second time.
// Alternating a trailing no-break space makes every failure a fresh announcement.
let repeatNoticeFlip = false;

function setRepeatableNotice(message) {
  repeatNoticeFlip = !repeatNoticeFlip;
  blocklistNotice.textContent = repeatNoticeFlip ? message : message + "\u00a0";
}

function getSearchableText(site) {
  return [
    site.label,
    site.domain,
    site.match,
    site.home,
    site.key
  ].filter(Boolean).join(" ").toLowerCase();
}

function getFilteredSites(sites) {
  if (!currentSearch) {
    return sites;
  }

  return sites.filter((site) => getSearchableText(site).includes(currentSearch));
}

function createEmptyRow(message) {
  const empty = document.createElement("div");
  empty.className = "empty";
  empty.textContent = message;
  return empty;
}

function createSiteRow(site, category) {
  const row = document.createElement("div");
  row.className = "site-item";

  const meta = document.createElement("div");
  meta.className = "site-meta";

  const title = document.createElement("div");
  title.className = "site-title";
  title.textContent = site.label || site.domain;

  const subtitle = document.createElement("div");
  subtitle.className = "site-url";
  subtitle.textContent = site.match || site.domain;

  meta.append(title, subtitle);

  const controls = document.createElement("div");
  controls.className = "site-controls";

  const toggleLabel = document.createElement("label");
  toggleLabel.className = "toggle";

  const input = document.createElement("input");
  input.type = "checkbox";
  input.checked = site.enabled !== false;
  input.dataset.category = category;
  input.dataset.key = site.key || site.domain;
  // The site name is in a sibling div that nothing associated with this control,
  // so every row in a list hundreds long announced as a bare "checkbox, checked".
  // The name is the site's own label, so there is no string to localize.
  input.setAttribute("aria-label", site.label || site.domain);

  const slider = document.createElement("span");
  slider.className = "slider";

  toggleLabel.append(input, slider);
  controls.appendChild(toggleLabel);

  if (category === "custom") {
    const removeButton = document.createElement("button");
    removeButton.type = "button";
    removeButton.className = "secondary";
    removeButton.textContent = t("removeButton");
    removeButton.setAttribute("aria-label", `${t("removeButton")}: ${site.label || site.domain}`);
    removeButton.dataset.removeDomain = site.domain;
    controls.appendChild(removeButton);
  }

  // A saved public suffix stays switchable and removable but no rule is built
  // for it, so the row and both of its controls have to say so.
  if (site.tooBroad) {
    row.className = "site-item not-blocking";
    const note = document.createElement("div");
    note.className = "site-note";
    note.id = `tooBroad-${site.domain}`;
    note.textContent = tOr("customSiteTooBroad", "Too broad, not blocked. This is a whole domain ending; remove it and add a specific site.");
    meta.appendChild(note);
    [input, ...controls.querySelectorAll("button")].forEach((control) => control.setAttribute("aria-describedby", note.id));
  }

  row.append(meta, controls);
  return row;
}

// Build rows only for a list the user can actually see: the curated lists are
// thousands of sites (eight elements each), they start collapsed, and every save
// redraws them. Nothing outside the container reads the rows, and every path that
// expands a list re-renders afterwards.

// A redraw replaces the row holding keyboard focus: remember it by list, kind
// and site key, so its new copy (or a neighbouring row's) takes focus back.
const SITE_CONTROLS = { toggle: ["input", "key"], remove: ["button", "removeDomain"] };

function siteControls(list, kind) {
  const [tag, field] = SITE_CONTROLS[kind];
  return Array.from(list.querySelectorAll(tag), (node) => [node.dataset[field], node]);
}

function focusedSiteControl(node) {
  const lists = [[deliveryList, toggleDeliveryListButton], [fastFoodList, toggleFastFoodListButton], [customSiteList, customSiteInput]];

  for (const [list, fallback] of lists) {
    for (const kind in SITE_CONTROLS) {
      const rows = siteControls(list, kind);
      const at = rows.findIndex((row) => row[1] === node);

      if (at !== -1) {
        // Itself first, then the rows after it, then the rows before it.
        const keys = [...rows.slice(at), ...rows.slice(0, at).reverse()].map((row) => row[0]);
        return { list, fallback, kind, keys };
      }
    }
  }

  return null;
}

function restoreSiteFocus(held) {
  if (held) {
    const rows = new Map(held.list.hidden ? [] : siteControls(held.list, held.kind));
    const key = held.keys.find((candidate) => rows.has(candidate));
    (rows.get(key) || held.fallback).focus();
  }
}

function renderSiteList(container, sites, category, emptyMessage, expanded) {
  container.replaceChildren();

  if (!expanded) {
    return;
  }

  if (sites.length === 0) {
    container.appendChild(createEmptyRow(emptyMessage));
    return;
  }

  sites.forEach((site) => {
    container.appendChild(createSiteRow(site, category));
  });
}

function renderCustomSites(customSites) {
  customSiteList.replaceChildren();

  if (customSites.length === 0) {
    customSiteEmpty.textContent = currentSearch
      ? t("customNoMatch")
      : t("customEmptyDefault");
    customSiteEmpty.hidden = !expandedSiteLists.custom;
    return;
  }

  customSiteEmpty.hidden = true;

  customSites.forEach((site) => {
    customSiteList.appendChild(createSiteRow(site, "custom"));
  });
}

function setListExpanded(category, expanded) {
  expandedSiteLists[category] = expanded;
}

function updateListToggle(button, category, shownText = t("showSitesButton"), hiddenText = t("hideSitesButton")) {
  const expanded = expandedSiteLists[category];
  button.textContent = expanded ? hiddenText : shownText;
  button.setAttribute("aria-expanded", String(expanded));
}

// Blocking Options is now only the two friction values. The schedule keys the
// worker also projects into this state (scheduleEnabled / scheduleStart /
// scheduleEnd / scheduleSimple) are deliberately not read here: this page has no
// control that renders them, and the section that owns the schedule reads the
// canonical `schedule` object directly in preferences.js.
function updateBlockingControls(state) {
  const {
    timerSeconds = DEFAULT_TIMER_SECONDS,
    passDurationMinutes = DEFAULT_PASS_DURATION_MINUTES
  } = state;

  // A refresh caused by another tab's write must not move a slider the user is dragging.
  const held = document.activeElement;

  if (held !== timerSlider && held !== timerSecondsInput) {
    timerSlider.value = normalizeTimerSeconds(timerSeconds);
    timerSecondsInput.value = normalizeTimerSeconds(timerSeconds);
    setTimerDisplay(normalizeTimerSeconds(timerSeconds));
  }
  if (held !== passDurationSlider && held !== passDurationMinutesInput) {
    passDurationSlider.value = normalizePassDurationMinutes(passDurationMinutes);
    passDurationMinutesInput.value = normalizePassDurationMinutes(passDurationMinutes);
    setPassDisplay(normalizePassDurationMinutes(passDurationMinutes));
  }
  // Opt-in pass limits. Both read as 0 (off) when the state predates them.
  // Never overwrite a field the user is typing in: a refresh triggered by
  // another save would otherwise replace half-typed digits.
  if (document.activeElement !== passDailyLimitInput) {
    passDailyLimitInput.value = core.normalizePassDailyLimit(state.passDailyLimit);
  }
  if (document.activeElement !== passCooldownMinutesInput) {
    passCooldownMinutesInput.value = core.normalizePassCooldownMinutes(state.passCooldownMinutes);
  }
  renderPassLimitPending(state.passLimitPending);
}

// A looser limit is stored by the worker and applied at the next local midnight;
// until then the inputs show the limit that is really in force and this note
// says when the new one starts.
function formatPassLimitTime(ms) {
  const options = { hour: "numeric", minute: "2-digit" };
  const language = typeof getActiveLanguage === "function" ? getActiveLanguage() : "";

  try {
    return new Date(Number(ms) || 0).toLocaleTimeString(language || [], options);
  } catch (error) {
    return new Date(Number(ms) || 0).toLocaleTimeString([], options);
  }
}

function renderPassLimitPending(pending) {
  if (!passLimitPendingNote) {
    return;
  }

  const live = pending && typeof pending === "object" && Number(pending.effectiveAt) > 0;
  passLimitPendingNote.hidden = !live;
  passLimitPendingNote.textContent = live
    ? tOr("passLimitPending", "Your looser limit takes effect at $1.", [formatPassLimitTime(pending.effectiveAt)])
    : "";
}

// Keep the "All Blocklists" master toggle in sync with the three group toggles:
// checked when all three are on, cleared when all off, and indeterminate (the
// dash state) when they are mixed.
function updateMasterBlocklistToggle() {
  if (!allBlocklistsEnabledInput) {
    return;
  }

  const states = [
    deliverySitesEnabledInput.checked,
    fastFoodSitesEnabledInput.checked,
    customSitesEnabledInput.checked
  ];
  const allOn = states.every(Boolean);
  const allOff = states.every((on) => !on);

  allBlocklistsEnabledInput.checked = allOn;
  allBlocklistsEnabledInput.indeterminate = !allOn && !allOff;
}

// The " N match the search." tail on a blocklist count line, or nothing when no
// search is running. English needs the verb to agree — "1 match the search" was
// ungrammatical — so exactly one match takes its own string rather than the
// plural with a 1 substituted into it.
function searchMatchSuffix(count) {
  if (!currentSearch) {
    return "";
  }

  return t(count === 1 ? "searchMatchSuffixOne" : "searchMatchSuffix", [String(count)]);
}

// Index the curated brands by the domain brandLabelForDomain() is asked about.
//
// Delivery is inserted first and an existing key is never overwritten, which
// reproduces exactly what the previous linear `find` over
// [...deliverySites, ...fastFoodSites] resolved to: the FIRST record for a
// domain wins, so a domain in both buckets keeps its delivery label. A
// label-less first record is still recorded (as ""), because `find` would have
// stopped on it too and fallen back to the domain rather than looking further.
function indexBrandLabels(state) {
  const map = new Map();

  [state.deliverySites || [], state.fastFoodSites || []].forEach((sites) => {
    sites.forEach((site) => {
      const domain = site.domain || site.match;

      if (domain && !map.has(domain)) {
        map.set(domain, site.label || "");
      }
    });
  });

  return map;
}

function renderBlocklist(state) {
  latestBlockState = state;
  brandLabelByDomain = indexBrandLabels(state);
  updateBlockingControls(state);

  const {
    deliverySitesEnabled = true,
    fastFoodSitesEnabled = true,
    customSitesEnabled = true,
    deliverySites = [],
    fastFoodSites = [],
    customSites = []
  } = state;

  const filteredDeliverySites = getFilteredSites(deliverySites);
  const filteredFastFoodSites = getFilteredSites(fastFoodSites);
  const filteredCustomSites = getFilteredSites(customSites);

  deliverySitesEnabledInput.checked = deliverySitesEnabled;
  fastFoodSitesEnabledInput.checked = fastFoodSitesEnabled;
  customSitesEnabledInput.checked = customSitesEnabled;
  updateMasterBlocklistToggle();
  const deliveryEnabledCount = deliverySites.filter((site) => site.enabled).length;
  const fastFoodEnabledCount = fastFoodSites.filter((site) => site.enabled).length;
  deliveryCount.textContent = t("deliverySitesEnabledCount", [String(deliveryEnabledCount), String(deliverySites.length)])
    + searchMatchSuffix(filteredDeliverySites.length);
  fastFoodCount.textContent = t("fastFoodSitesEnabledCount", [String(fastFoodEnabledCount), String(fastFoodSites.length)])
    + searchMatchSuffix(filteredFastFoodSites.length);

  const heldFocus = focusedSiteControl(document.activeElement);

  renderSiteList(deliveryList, filteredDeliverySites, "delivery", t("emptyDeliverySearch"), expandedSiteLists.delivery);
  renderSiteList(fastFoodList, filteredFastFoodSites, "fastfood", t("emptyFastFoodSearch"), expandedSiteLists.fastfood);
  renderCustomSites(filteredCustomSites);

  deliveryList.hidden = !expandedSiteLists.delivery;
  fastFoodList.hidden = !expandedSiteLists.fastfood;
  customSiteList.hidden = !expandedSiteLists.custom || filteredCustomSites.length === 0;
  updateListToggle(toggleDeliveryListButton, "delivery");
  updateListToggle(toggleFastFoodListButton, "fastfood");
  updateListToggle(toggleCustomListButton, "custom", t("showUrlsButton"), t("hideUrlsButton"));
  restoreSiteFocus(heldFocus);

  if (currentSearch) {
    const matchCount = filteredDeliverySites.length + filteredFastFoodSites.length + filteredCustomSites.length;
    setNotice(t("noticeMatched", [String(matchCount), siteUnit(matchCount), blocklistSearchInput.value.trim()]));
  } else if (!blocklistNotice.textContent) {
    setNotice("");
  }

  // Now that brand records are loaded, the "most blocked sites" list can resolve
  // domains to their display labels. Guard for the stats block not being present.
  if (typeof renderMostBlocked === "function") {
    renderMostBlocked();
  }
}

// Rebuild the block state directly from chrome.storage.local + the loaded engine
// when the background worker can't answer getBlockState (it is asleep/evicted,
// or the folder was loaded unbuilt so blocklist.js/the worker is missing).
// Without this, that section would render its unchecked HTML defaults and look
// like every saved toggle "reset". Uses the shared FitShieldBlocklistRecords
// key/record logic so the site keys match what the worker writes.
async function buildLocalBlockState() {
  const stored = await chrome.storage.local.get([
    "enabled",
    "timerSeconds",
    "passDurationMinutes",
    "passDailyLimit",
    "passCooldownMinutes",
    "passLimitPending",
    "scheduleEnabled",
    "scheduleStart",
    "scheduleEnd",
    "deliverySitesEnabled",
    "fastFoodSitesEnabled",
    "customSitesEnabled",
    "disabledDeliverySiteKeys",
    "disabledFastFoodSiteKeys",
    "customSites"
  ]);

  let deliverySites = [];
  let fastFoodSites = [];

  if (typeof FitShieldBlocklist !== "undefined" && typeof FitShieldBlocklistRecords !== "undefined") {
    try {
      const entries = await FitShieldBlocklist.loadBlocklists();
      const records = FitShieldBlocklistRecords.buildSiteRecords(entries, FitShieldBlocklist);
      deliverySites = FitShieldBlocklistRecords.mergeEnabledState(
        records.filter((record) => record.type === "delivery"),
        stored.disabledDeliverySiteKeys
      );
      fastFoodSites = FitShieldBlocklistRecords.mergeEnabledState(
        records.filter((record) => record.type === "fast_food"),
        stored.disabledFastFoodSiteKeys
      );
    } catch (error) {
      console.error("Failed to build local site lists:", error);
    }
  }

  // Through core, like every other reader. This accepted only the object form, so
  // a profile still holding the historical `string[]` showed no custom sites at
  // all on this fallback path — and it normalized nothing, so the offline list
  // could disagree with the worker's about the very same stored value.
  const customSites = core.normalizeCustomSites(stored.customSites, true);

  return {
    ok: true,
    enabled: stored.enabled ?? true,
    timerSeconds: normalizeTimerSeconds(stored.timerSeconds),
    passDurationMinutes: normalizePassDurationMinutes(stored.passDurationMinutes),
    passDailyLimit: core.normalizePassDailyLimit(stored.passDailyLimit),
    passCooldownMinutes: core.normalizePassCooldownMinutes(stored.passCooldownMinutes),
    passLimitPending: stored.passLimitPending || null,
    scheduleEnabled: stored.scheduleEnabled ?? false,
    scheduleStart: stored.scheduleStart ?? DEFAULT_SCHEDULE_START,
    scheduleEnd: stored.scheduleEnd ?? DEFAULT_SCHEDULE_END,
    deliverySitesEnabled: stored.deliverySitesEnabled ?? true,
    fastFoodSitesEnabled: stored.fastFoodSitesEnabled ?? true,
    customSitesEnabled: stored.customSitesEnabled ?? true,
    deliverySites,
    fastFoodSites,
    customSites,
    local: true
  };
}

async function loadBlocklist() {
  let response = null;

  try {
    response = await chrome.runtime.sendMessage({ type: "getBlockState" });
  } catch (error) {
    // No receiver (worker not registered/awake) — fall through to the local
    // rebuild so saved settings still display instead of snapping to defaults.
  }

  if (response?.ok) {
    renderBlocklist(response);
    return;
  }

  try {
    renderBlocklist(await buildLocalBlockState());
  } catch (error) {
    console.error("Failed to load block state:", error);
  }
}

// English until localization adds a "saveFailedNotice" message (no locale key yet).
const SAVE_FAILED_NOTICE = "Could not save that change. Showing what is stored.";

// The worker's notConfirmed reply: the write started and may still finish, so
// the page must not say nothing changed.
const SAVE_NOT_CONFIRMED_NOTICE = "That change wasn't confirmed. Check your list before trying again.";

// Re-render from storage first: rendering can replace the notice (a search).
async function reportNotConfirmed() {
  await loadBlocklist();
  setRepeatableNotice(tOr("saveNotConfirmed", SAVE_NOT_CONFIRMED_NOTICE));
}

// A rejected write (quota, a closing profile) must not leave the control showing
// a state storage does not hold: re-render from what is really stored and say so.
async function saveSettings(partialState) {
  try {
    await chrome.storage.local.set(partialState);
  } catch (error) {
    console.error("Failed to save settings:", error);
    await loadBlocklist();
    setNotice(tOr("saveFailedNotice", SAVE_FAILED_NOTICE));
    return false;
  }

  await loadBlocklist();
  return true;
}

// Single-key live writes from the sliders: on failure show the stored values.
function saveLiveValue(partialState) {
  Promise.resolve()
    .then(() => chrome.storage.local.set(partialState))
    .catch(async (error) => {
      console.error("Failed to save settings:", error);
      await loadBlocklist();
      setNotice(tOr("saveFailedNotice", SAVE_FAILED_NOTICE));
    });
}

function applyBlocklistSearch(value) {
  currentSearch = String(value || "").trim().toLowerCase();

  if (currentSearch) {
    expandedSiteLists.delivery = true;
    expandedSiteLists.fastfood = true;
    expandedSiteLists.custom = true;
  }

  if (latestBlockState) {
    renderBlocklist(latestBlockState);
  }
}

Object.entries({ bg: bgColorInput, panel: panelColorInput, border: borderColorInput, text: textColorInput, muted: mutedColorInput, accent: accentColorInput }).forEach(([field, input]) => {
  input.addEventListener("input", () => saveTheme(field));
});

radiusRange.addEventListener("input", () => {
  setRangeDisplay(radiusRange, radiusValue, radiusRange.value);
  saveTheme("radius");
});

popupWidthRange.addEventListener("input", () => {
  setRangeDisplay(popupWidthRange, popupWidthValue, popupWidthRange.value);
  saveTheme("popupWidth");
});

themeModeButtons.forEach((button) => {
  button.addEventListener("click", () => {
    setThemeMode(button.dataset.themeMode);
  });
});

resetThemeButton.addEventListener("click", async () => {
  const theme = buildTheme(DEFAULT_THEME);
  populateInputs(theme);
  applyTheme(theme);
  applyThemeMode(DEFAULT_THEME_MODE);
  await persistTheme({ theme, themeMode: DEFAULT_THEME_MODE });
});

// ---------------------------------------------------------------------------
// Friction values, and the label that has to keep up with them.
//
// Onboarding and this page both print `frictionIntro`: "You can change any value
// afterwards — doing so simply moves you to Custom." Nothing ever wrote
// `frictionProfile: "custom"`, so the promise was never kept: a user who dragged
// the timer to 300 seconds still saw "Standard" selected, above the sentence
// "60-second pause, then the site stays open for 5 minutes".
//
// The comparison is derived from `frictionProfileValues` itself rather than a
// hand-written field list, so it cannot drift from what a preset actually
// writes. It lives in core: this page, popup.js and preferences.js each carried
// an identical private copy, because core.detectFrictionProfile compared only
// timerSeconds and passDurationMinutes and so never moved the label when "Ask
// what brought me here" was turned off. Core compares all six fields now, and
// resolves each one the way readSettings does.
const FRICTION_VALUE_KEYS = Object.keys(core.frictionProfileValues("standard")).filter(
  (key) => key !== "frictionProfile"
);

const frictionProfileFor = (values) => core.detectFrictionProfile(values);

// Persist a friction value AND whichever profile now describes the result, so
// every other surface reads a label that matches the numbers underneath it.
async function saveFrictionValues(partial) {
  const stored = await chrome.storage.local.get(FRICTION_VALUE_KEYS);
  const next = { ...core.readSettings(stored), ...partial };

  await saveSettings({ ...partial, frictionProfile: frictionProfileFor(next) });
}

timerSlider.addEventListener("input", () => {
  const timerSeconds = normalizeTimerSeconds(timerSlider.value);
  timerSecondsInput.value = timerSeconds;
  setTimerDisplay(timerSeconds);
  saveLiveValue({ timerSeconds });
});

// Dragging fires `input` per pixel and `change` once, on release — so the live
// value stays cheap and the profile is recomputed once the user has settled.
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

// Pass limits: clamp with the engine's own normalizers (empty or junk reads as
// 0 = off, anything above the maximum is held at it), show the clamped value
// back so what is stored is what is displayed, then save.
// Both limits go to the worker in one message. A stricter value applies at once;
// a looser one (higher, off, shorter wait) is held until local midnight, so the
// reply carries the limits in force and, when something is waiting, `pending`.
// What the reply says is what the inputs show, so the page never displays a
// limit that is not being enforced.
// Only the field the user changed is sent: the worker treats a resent, unchanged
// field as "cancel its pending change", so sending both would silently undo a
// looser daily limit that is waiting for midnight whenever the cooldown is edited.
async function savePassLimits(changed) {
  const passDailyLimit = core.normalizePassDailyLimit(passDailyLimitInput.value);
  const passCooldownMinutes = core.normalizePassCooldownMinutes(passCooldownMinutesInput.value);
  passDailyLimitInput.value = passDailyLimit;
  passCooldownMinutesInput.value = passCooldownMinutes;

  let reply = null;

  try {
    // A literal call shape, so the shipped-sender audit can see this handler is used.
    reply = await chrome.runtime.sendMessage({
      type: "setPassLimits",
      ...(changed !== "passCooldownMinutes" ? { passDailyLimit } : {}),
      ...(changed !== "passDailyLimit" ? { passCooldownMinutes } : {})
    });
  } catch (error) {
    reply = null;
  }

  if (reply && reply.ok && reply.effective) {
    passDailyLimitInput.value = core.normalizePassDailyLimit(reply.effective.passDailyLimit);
    passCooldownMinutesInput.value = core.normalizePassCooldownMinutes(reply.effective.passCooldownMinutes);
    renderPassLimitPending(reply.pending);
    return;
  }

  if (reply && reply.reason === "notConfirmed") {
    await reportNotConfirmed();
    return;
  }

  // The worker did not take it: show what is really stored, not what was typed.
  await loadBlocklist();
}

passDailyLimitInput.addEventListener("change", () => savePassLimits("passDailyLimit"));
passCooldownMinutesInput.addEventListener("change", () => savePassLimits("passCooldownMinutes"));

if (allBlocklistsEnabledInput) {
  allBlocklistsEnabledInput.addEventListener("change", async () => {
    // Master toggle: move all three group toggles to match, immediately (so the
    // UI responds before the async save), then persist them together.
    const enabled = allBlocklistsEnabledInput.checked;
    allBlocklistsEnabledInput.indeterminate = false;
    deliverySitesEnabledInput.checked = enabled;
    fastFoodSitesEnabledInput.checked = enabled;
    customSitesEnabledInput.checked = enabled;

    await saveSettings({
      deliverySitesEnabled: enabled,
      fastFoodSitesEnabled: enabled,
      customSitesEnabled: enabled
    });
  });
}

deliverySitesEnabledInput.addEventListener("change", async () => {
  await saveSettings({ deliverySitesEnabled: deliverySitesEnabledInput.checked });
});

fastFoodSitesEnabledInput.addEventListener("change", async () => {
  await saveSettings({ fastFoodSitesEnabled: fastFoodSitesEnabledInput.checked });
});

customSitesEnabledInput.addEventListener("change", async () => {
  await saveSettings({ customSitesEnabled: customSitesEnabledInput.checked });
});

toggleDeliveryListButton.addEventListener("click", () => {
  if (!latestBlockState) {
    return;
  }

  setListExpanded("delivery", !expandedSiteLists.delivery);
  renderBlocklist(latestBlockState);
});

toggleFastFoodListButton.addEventListener("click", () => {
  if (!latestBlockState) {
    return;
  }

  setListExpanded("fastfood", !expandedSiteLists.fastfood);
  renderBlocklist(latestBlockState);
});

toggleCustomListButton.addEventListener("click", () => {
  if (!latestBlockState) {
    return;
  }

  setListExpanded("custom", !expandedSiteLists.custom);
  renderBlocklist(latestBlockState);
});

blocklistSearchButton.addEventListener("click", () => {
  applyBlocklistSearch(blocklistSearchInput.value);
});

blocklistSearchInput.addEventListener("keydown", (event) => {
  if (event.key === "Enter") {
    event.preventDefault();
    applyBlocklistSearch(blocklistSearchInput.value);
  }
});

clearBlocklistSearchButton.addEventListener("click", () => {
  blocklistSearchInput.value = "";
  currentSearch = "";
  setNotice("");

  if (latestBlockState) {
    renderBlocklist(latestBlockState);
  }
});

// Brand toggles rebuild the disabled list from STORAGE at click time and change
// only this brand, so a brand disabled in another tab is not re-enabled.
async function saveBrandToggle(storageKey, siteKey, enabled) {
  let current;
  try {
    const stored = await chrome.storage.local.get([storageKey]);
    current = Array.isArray(stored[storageKey]) ? stored[storageKey].filter((k) => typeof k === "string") : [];
  } catch (error) {
    console.error("Failed to read settings:", error);
    await loadBlocklist();
    setNotice(tOr("saveFailedNotice", SAVE_FAILED_NOTICE));
    return;
  }

  const disabled = new Set(current);
  if (enabled) {
    disabled.delete(siteKey);
  } else {
    disabled.add(siteKey);
  }

  await saveSettings({ [storageKey]: Array.from(disabled) });
}

deliveryList.addEventListener("change", async (event) => {
  const input = event.target.closest("input[data-category='delivery']");

  if (!input || !latestBlockState) {
    return;
  }

  await saveBrandToggle("disabledDeliverySiteKeys", input.dataset.key, input.checked);
});

fastFoodList.addEventListener("change", async (event) => {
  const input = event.target.closest("input[data-category='fastfood']");

  if (!input || !latestBlockState) {
    return;
  }

  await saveBrandToggle("disabledFastFoodSiteKeys", input.dataset.key, input.checked);
});

let addingCustomSite = false;

addCustomSiteButton.addEventListener("click", async () => {
  const domain = normalizeCustomDomain(customSiteInput.value);

  if (!domain) {
    customSiteInput.setAttribute("aria-invalid", "true");
    customSiteInput.setAttribute("aria-describedby", "blocklistNotice");
    setNotice(core.parseCustomDomain(customSiteInput.value).reason === "public-suffix"
      ? tOr("customSitePublicSuffix", "That is a whole domain ending like \".com\", which would block far too much. Enter a specific site such as example.com.")
      : t("invalidUrlNotice"));
    customSiteInput.focus();
    return;
  }
  customSiteInput.removeAttribute("aria-invalid");

  if (addingCustomSite) {
    return;
  }

  addingCustomSite = true;
  addCustomSiteButton.disabled = true;
  const submitted = customSiteInput.value.trim();

  try {
    let reply = null;

    try {
      reply = await chrome.runtime.sendMessage({ type: "addCustomSite", domain });
    } catch (error) {
      reply = null;
    }

    if (reply && reply.ok && Array.isArray(reply.customSites)) {
      if (latestBlockState) {
        renderBlocklist({ ...latestBlockState, customSites: reply.customSites });
      }
      // Anything typed while the add was in flight is the user's next entry.
      if (customSiteInput.value.trim() === submitted) {
        customSiteInput.value = "";
      }
      setNotice(t(reply.existed ? "alreadyOnBlocklist" : "addedToBlocklist", [domain]));
    } else if (reply && reply.reason === "notConfirmed") {
      await reportNotConfirmed();
    } else if (reply && reply.error === "limit") {
      const cap = String(core.MAX_CUSTOM_SITES);
      setNotice(tOr("customSitesLimitReached", `You've reached the limit of ${cap} custom sites. Remove one to add another.`, [cap]));
    } else if (reply && reply.error === "public-suffix") {
      setNotice(tOr("customSitePublicSuffix", "That is a whole domain ending like \".com\", which would block far too much. Enter a specific site such as example.com."));
    } else if (reply && reply.error === "invalid-domain") {
      setNotice(t("invalidUrlNotice"));
    } else {
      setNotice(tOr("customSiteSaveFailed", "Couldn't save that site. Your blocklist was not changed."));
      await loadBlocklist();
    }
  } finally {
    addingCustomSite = false;
    addCustomSiteButton.disabled = false;
  }
});

customSiteInput.addEventListener("keydown", (event) => {
  if (event.key === "Enter") {
    event.preventDefault();
    addCustomSiteButton.click();
  }
});

// Toggle and remove go to the worker as one serialised step each, so two Settings
// tabs cannot overwrite each other's change with a stale whole-list write.
async function sendCustomSiteChange(pending) {
  let reply = null;

  try {
    reply = await pending;
  } catch (error) {
    reply = null;
  }

  if (reply && reply.ok && Array.isArray(reply.customSites)) {
    if (latestBlockState) {
      renderBlocklist({ ...latestBlockState, customSites: reply.customSites });
    }
    return true;
  }

  if (reply && reply.reason === "notConfirmed") {
    await reportNotConfirmed();
    return false;
  }

  setNotice(tOr("customSiteSaveFailed", "Couldn't save that site. Your blocklist was not changed."));
  await loadBlocklist();
  return false;
}

customSiteList.addEventListener("change", async (event) => {
  const input = event.target.closest("input[data-category='custom']");

  if (!input || !latestBlockState) {
    return;
  }

  await sendCustomSiteChange(chrome.runtime.sendMessage({ type: "setCustomSiteEnabled", domain: input.dataset.key, enabled: input.checked }));
});

customSiteList.addEventListener("click", async (event) => {
  const button = event.target.closest("button[data-remove-domain]");

  if (!button || !latestBlockState) {
    return;
  }

  const domain = button.dataset.removeDomain;

  if (!(await confirmAction(t("confirmRemoveCustomSite", [domain])))) {
    return;
  }

  if (await sendCustomSiteChange(chrome.runtime.sendMessage({ type: "removeCustomSite", domain }))) {
    setNotice(t("removedFromBlocklist", [domain]));
  }
});

const initialSearch = new URLSearchParams(window.location.search).get("q");

if (initialSearch) {
  blocklistSearchInput.value = initialSearch;
  applyBlocklistSearch(initialSearch);
}

// Resolve once the stored UI language has been applied, so the first render
// uses the right locale instead of flashing the browser default.
const i18nReady = (typeof FitShieldI18n !== "undefined" && FitShieldI18n.ready)
  ? FitShieldI18n.ready
  : Promise.resolve();

loadTheme();
i18nReady.then(loadBlocklist);

// A site added from the popup (or another Settings tab) appears here without a reload.
if (chrome.storage && chrome.storage.onChanged) {
  chrome.storage.onChanged.addListener((changes, area) => {
    if (area === "local" && (changes.customSites || changes.disabledDeliverySiteKeys || changes.disabledFastFoodSiteKeys ||
      changes.deliverySitesEnabled || changes.fastFoodSitesEnabled || changes.customSitesEnabled ||
      changes.passDailyLimit || changes.passCooldownMinutes || changes.passLimitPending || changes.enabled ||
      changes.timerSeconds || changes.passDurationMinutes)) {
      loadBlocklist();
    }
  });
}

// ===========================================================================
// Country & category blocking (metadata-driven).
// Available countries/categories are discovered from the blocklist metadata via
// blocklist.js; enabled/quick-access selections live in chrome.storage.local
// and the background service worker turns them into block rules.
// ===========================================================================

const MB_MAX_RESULTS = 8;

const countrySearchInput = document.getElementById("countrySearchInput");
const countrySearchResults = document.getElementById("countrySearchResults");
const countryQuickAccess = document.getElementById("countryQuickAccess");
const countryQuickEmpty = document.getElementById("countryQuickEmpty");
const categorySearchInput = document.getElementById("categorySearchInput");
const categorySearchResults = document.getElementById("categorySearchResults");
const categoryQuickAccess = document.getElementById("categoryQuickAccess");
const categoryQuickEmpty = document.getElementById("categoryQuickEmpty");

const MB_KEYS = ["enabledCountries", "enabledCategories", "quickAccessCountries", "quickAccessCategories"];

const metadataBlocking = {
  countries: [], // [{ code, name, count }]
  categories: [], // [{ category, count, specialties }]
  enabledCountries: [],
  enabledCategories: [],
  quickAccessCountries: [],
  quickAccessCategories: []
};

function asStringArray(value) {
  return Array.isArray(value) ? value.filter((item) => typeof item === "string") : [];
}

function addUnique(list, value) {
  return list.includes(value) ? list : [...list, value];
}

function removeValue(list, value) {
  return list.filter((item) => item !== value);
}

function pluralizeSites(count) {
  return `${count} ${siteUnit(count)}`;
}

function buildResultRow(name, sub, enabled, onToggle, labels) {
  const onLabel = labels && labels.onLabel ? labels.onLabel : t("mbBlocking");
  const offLabel = labels && labels.offLabel ? labels.offLabel : t("mbBlock");

  const row = document.createElement("div");
  row.className = "mb-result";

  const label = document.createElement("div");
  label.className = "mb-result-label";

  const nameEl = document.createElement("div");
  nameEl.className = "mb-result-name";
  nameEl.textContent = name;

  const subEl = document.createElement("div");
  subEl.className = "mb-result-sub";
  subEl.textContent = sub;

  label.append(nameEl, subEl);

  const button = document.createElement("button");
  button.type = "button";
  button.className = `mb-pill ${enabled ? "on" : "off"}`;
  button.textContent = enabled ? onLabel : offLabel;
  // Searching "United" produced a list of countries whose buttons all announced
  // as "Block, button" — blocking every brand in a country with no way to hear
  // WHICH country. The visible word stays first in the name so it still matches
  // what is on screen, and aria-pressed carries the state independently of it
  // (the pill's on/off is otherwise a colour class only).
  button.setAttribute("aria-label", `${enabled ? onLabel : offLabel}: ${name}`);
  button.setAttribute("aria-pressed", String(!!enabled));
  button.addEventListener("click", onToggle);

  row.append(label, button);
  return row;
}

function buildQuickChip(label, enabled, onToggle, onRemove) {
  const chip = document.createElement("div");
  chip.className = "mb-chip";

  const labelEl = document.createElement("span");
  labelEl.className = "mb-chip-label";
  labelEl.textContent = label;

  const toggle = document.createElement("button");
  toggle.type = "button";
  toggle.className = `mb-chip-toggle ${enabled ? "on" : "off"}`;
  // The same two words the search results use, now from the same two keys.
  // mbOn/mbOff carried identical English to mbBlocking/mbBlock but were never
  // translated — they exist in en/messages.json alone, so every non-English user
  // read an English "Blocking" on the chip beside a translated one in the list
  // above it. One pair of keys is also the only way that cannot drift again.
  const stateLabel = enabled ? t("mbBlocking") : t("mbBlock");

  toggle.textContent = stateLabel;
  toggle.title = enabled ? t("mbChipToggleOnTitle") : t("mbChipToggleOffTitle");
  // Same fix as buildResultRow: "On"/"Off" alone never said what was on or off,
  // and title is a description, not a name. The remove button beside it has
  // always done this correctly.
  toggle.setAttribute("aria-label", `${stateLabel}: ${label}`);
  toggle.setAttribute("aria-pressed", String(!!enabled));
  toggle.addEventListener("click", onToggle);

  const remove = document.createElement("button");
  remove.type = "button";
  remove.className = "mb-chip-remove";
  remove.textContent = "×";
  remove.title = t("mbChipRemoveTitle");
  remove.setAttribute("aria-label", t("mbChipRemoveAria", [label]));
  remove.addEventListener("click", onRemove);

  chip.append(labelEl, toggle, remove);
  return chip;
}

async function persistMetadataBlocking(partial) {
  try {
    await chrome.storage.local.set(partial);
    return true;
  } catch (error) {
    console.error("Failed to save settings:", error);
    try {
      await readMbSelections();
    } catch (reloadError) {
      // Storage unreadable; keep what is shown and say the save failed.
    }
    setNotice(tOr("saveFailedNotice", SAVE_FAILED_NOTICE));
    return false;
  }
}

// --- Country actions ---

// Every toggle re-reads storage and changes only its own id, so a tab that went
// stale (another tab blocked, or Reset ran) cannot write an old list back.
async function readMbSelections() {
  const stored = await chrome.storage.local.get(MB_KEYS);
  MB_KEYS.forEach((key) => { metadataBlocking[key] = asStringArray(stored[key]); });
}

async function changeMbSelection(kind, id, enabled, pin) {
  const on = "enabled" + kind;
  const quick = "quickAccess" + kind;
  try {
    await readMbSelections();
  } catch (error) {
    // Storage unreadable: fall through to the in-memory lists; persist reports a failed write.
  }
  const partial = {};
  if (pin !== false) {
    metadataBlocking[on] = enabled ? addUnique(metadataBlocking[on], id) : removeValue(metadataBlocking[on], id);
    partial[on] = metadataBlocking[on];
  }
  if (enabled || pin === false) {
    metadataBlocking[quick] = pin === false ? removeValue(metadataBlocking[quick], id) : addUnique(metadataBlocking[quick], id);
    partial[quick] = metadataBlocking[quick];
  }
  await persistMetadataBlocking(partial);
}

// Toggle = enable/disable the block. Enabling also pins it to quick access.
async function setCountryEnabled(code, enabled) {
  await changeMbSelection("Countries", code, enabled);
  renderCountryResults();
  renderCountryQuickAccess();
}

// X = remove the shortcut only; the block itself stays and remains searchable.
async function unpinCountry(code) {
  await changeMbSelection("Countries", code, false, false);
  renderCountryQuickAccess();
}

function renderCountryResults() {
  const query = countrySearchInput.value.trim().toLowerCase();
  countrySearchResults.replaceChildren();

  if (!query) {
    countrySearchResults.hidden = true;
    return;
  }

  const matches = metadataBlocking.countries
    .filter((country) =>
      country.name.toLowerCase().includes(query) || country.code.toLowerCase().includes(query)
    )
    .slice(0, MB_MAX_RESULTS);

  if (matches.length === 0) {
    const empty = document.createElement("div");
    empty.className = "mb-empty";
    empty.textContent = t("noCountriesMatch");
    countrySearchResults.appendChild(empty);
  } else {
    matches.forEach((country) => {
      const enabled = metadataBlocking.enabledCountries.includes(country.code);
      countrySearchResults.appendChild(
        buildResultRow(
          country.name,
          `${country.code} · ${pluralizeSites(country.count)}`,
          enabled,
          () => setCountryEnabled(country.code, !enabled)
        )
      );
    });
  }

  countrySearchResults.hidden = false;
}

function renderCountryQuickAccess() {
  countryQuickAccess.replaceChildren();
  const codes = metadataBlocking.quickAccessCountries;
  countryQuickEmpty.hidden = codes.length > 0;

  codes.forEach((code) => {
    const meta = metadataBlocking.countries.find((country) => country.code === code);
    const label = meta ? `${meta.name} (${code})` : code;
    const enabled = metadataBlocking.enabledCountries.includes(code);

    countryQuickAccess.appendChild(
      buildQuickChip(
        label,
        enabled,
        () => setCountryEnabled(code, !enabled),
        () => unpinCountry(code)
      )
    );
  });
}

// --- Category actions ---

async function setCategoryEnabled(category, enabled) {
  await changeMbSelection("Categories", category, enabled);
  renderCategoryResults();
  renderCategoryQuickAccess();
}

async function unpinCategory(category) {
  await changeMbSelection("Categories", category, false, false);
  renderCategoryQuickAccess();
}

function renderCategoryResults() {
  const query = categorySearchInput.value.trim().toLowerCase();
  categorySearchResults.replaceChildren();

  if (!query) {
    categorySearchResults.hidden = true;
    return;
  }

  const matches = metadataBlocking.categories
    .filter((entry) => {
      if (entry.category.toLowerCase().includes(query)) {
        return true;
      }
      // Specialties are searchable even though the toggle blocks by category.
      return entry.specialties.some((specialty) => specialty.toLowerCase().includes(query));
    })
    .slice(0, MB_MAX_RESULTS);

  if (matches.length === 0) {
    const empty = document.createElement("div");
    empty.className = "mb-empty";
    empty.textContent = t("noCategoriesMatch");
    categorySearchResults.appendChild(empty);
  } else {
    matches.forEach((entry) => {
      const enabled = metadataBlocking.enabledCategories.includes(entry.category);
      const specialtyHint = entry.specialties.slice(0, 3).join(", ");
      const sub = specialtyHint
        ? `${pluralizeSites(entry.count)} · ${specialtyHint}`
        : pluralizeSites(entry.count);

      categorySearchResults.appendChild(
        buildResultRow(
          categoryDisplayName(entry.category),
          sub,
          enabled,
          () => setCategoryEnabled(entry.category, !enabled)
        )
      );
    });
  }

  categorySearchResults.hidden = false;
}

function renderCategoryQuickAccess() {
  categoryQuickAccess.replaceChildren();
  const categories = metadataBlocking.quickAccessCategories;
  categoryQuickEmpty.hidden = categories.length > 0;

  categories.forEach((category) => {
    const enabled = metadataBlocking.enabledCategories.includes(category);

    categoryQuickAccess.appendChild(
      buildQuickChip(
        categoryDisplayName(category),
        enabled,
        () => setCategoryEnabled(category, !enabled),
        () => unpinCategory(category)
      )
    );
  });
}

async function initMetadataBlocking() {
  try {
    const entries = await FitShieldBlocklist.loadBlocklists();
    metadataBlocking.countries = FitShieldBlocklist.getAvailableCountries(entries);
    metadataBlocking.categories = FitShieldBlocklist.getAvailableCategories(entries);
  } catch (error) {
    console.error("Failed to load blocklist metadata:", error);
  }

  await readMbSelections();
  renderMbAll();
}

function renderMbAll() {
  renderCountryResults();
  renderCategoryResults();
  renderCountryQuickAccess();
  renderCategoryQuickAccess();
}

// Another tab (or a reset) changed the selections: show them, so the next toggle starts from them.
chrome.storage.onChanged?.addListener((changes, area) => {
  if (area === "local" && MB_KEYS.some((key) => changes[key])) {
    readMbSelections().then(renderMbAll, () => {});
  }
});

countrySearchInput.addEventListener("input", renderCountryResults);
categorySearchInput.addEventListener("input", renderCategoryResults);

i18nReady.then(initMetadataBlocking);

// ===========================================================================
// Display language selector.
// The chosen language is stored in chrome.storage.local under "uiLanguage" and
// applied by i18n.js. Selecting "System default" clears the override and falls
// back to Chrome's normal chrome.i18n behavior.
// ===========================================================================

const languageSearchInput = document.getElementById("languageSearchInput");
const languageSearchResults = document.getElementById("languageSearchResults");
const languageCurrent = document.getElementById("languageCurrent");

// The display-language list lives in the shared languages.js module so the
// Settings selector and the welcome page stay in sync.
const LANGUAGE_OPTIONS = (typeof FITSHIELD_LANGUAGE_OPTIONS !== "undefined")
  ? FITSHIELD_LANGUAGE_OPTIONS
  : [];

function getActiveLanguage() {
  return (typeof FitShieldI18n !== "undefined" && FitShieldI18n.getLanguage)
    ? FitShieldI18n.getLanguage()
    : "";
}

async function selectLanguage(value) {
  if (typeof FitShieldI18n !== "undefined" && FitShieldI18n.setLanguage) {
    try {
      await FitShieldI18n.setLanguage(value, { persist: true });
    } catch (error) {
      // Not saved: i18n.js restored the previous language and re-rendered.
      setNotice(tOr("saveFailedNotice", SAVE_FAILED_NOTICE));
    }
  }
  // i18n.js fires its change listeners after applying, which re-renders the
  // localized views (including this list), so no extra render is needed here.
}

function languageNative(option) {
  return option.native || t(option.nativeKey);
}

function compareLanguageOptions(a, b) {
  if (a.value === b.value) {
    return 0;
  }

  if (a.value === "en") {
    return -1;
  }

  if (b.value === "en") {
    return 1;
  }

  return t(a.labelKey).localeCompare(t(b.labelKey), undefined, { sensitivity: "base" })
    || languageNative(a).localeCompare(languageNative(b), undefined, { sensitivity: "base" })
    || a.value.localeCompare(b.value);
}

function renderLanguageResults() {
  const query = languageSearchInput ? languageSearchInput.value.trim().toLowerCase() : "";
  languageSearchResults.replaceChildren();

  const active = getActiveLanguage();
  const matches = LANGUAGE_OPTIONS
    .filter((option) => {
      if (!query) {
        return true;
      }

      const haystack = `${t(option.labelKey)} ${languageNative(option)} ${option.value}`.toLowerCase();
      return haystack.includes(query);
    })
    .sort(compareLanguageOptions);

  if (matches.length === 0) {
    const empty = document.createElement("div");
    empty.className = "mb-empty";
    empty.textContent = t("noLanguagesMatch");
    languageSearchResults.appendChild(empty);
    return;
  }

  matches.forEach((option) => {
    const selected = option.value === active;
    languageSearchResults.appendChild(
      buildResultRow(
        t(option.labelKey),
        languageNative(option),
        selected,
        () => selectLanguage(option.value),
        { onLabel: t("languageActiveButton"), offLabel: t("languageUseButton") }
      )
    );
  });
}

function renderLanguageCurrent() {
  languageCurrent.replaceChildren();

  const active = getActiveLanguage();
  const option = LANGUAGE_OPTIONS.find((entry) => entry.value === active) || LANGUAGE_OPTIONS[0];

  const chip = document.createElement("div");
  chip.className = "mb-chip";

  const labelEl = document.createElement("span");
  labelEl.className = "mb-chip-label";
  labelEl.textContent = `${t(option.labelKey)} · ${languageNative(option)}`;

  chip.appendChild(labelEl);
  languageCurrent.appendChild(chip);
}

function renderLanguageViews() {
  renderLanguageResults();
  renderLanguageCurrent();
}

if (languageSearchInput) {
  languageSearchInput.addEventListener("input", renderLanguageResults);
}

// Re-render every localized dynamic view when the language changes. Static
// data-i18n elements are handled by i18n.js itself.
if (typeof FitShieldI18n !== "undefined" && FitShieldI18n.onChange) {
  FitShieldI18n.onChange(() => {
    if (latestBlockState) {
      renderBlocklist(latestBlockState);
    }
    renderCountryResults();
    renderCategoryResults();
    renderCountryQuickAccess();
    renderCategoryQuickAccess();
    renderLanguageViews();
    refreshStats({ persist: true });
  });
}

i18nReady.then(renderLanguageViews);

// ===========================================================================
// Backup & restore (one JSON file, fully local).
// ===========================================================================

const exportSettingsButton = document.getElementById("exportSettings");
const importSettingsButton = document.getElementById("importSettings");
const importSettingsInput = document.getElementById("importSettingsInput");
const backupNotice = document.getElementById("backupNotice");

function setBackupNotice(message) {
  if (backupNotice) {
    backupNotice.textContent = message;
  }
}

/**
 * The reason an import failed, in the user's language where possible.
 *
 * backup.js goes to real trouble to produce actionable reasons — "that backup
 * was written by a newer version of FitShield, update it first", "that file is
 * 3,204 KB", "reload the page". All of them used to be caught and thrown away
 * for one message: "That file isn't a valid FitShield backup." A backup written
 * by a newer FitShield IS a valid FitShield backup, and telling a user it is not
 * invites them to delete the only copy of their settings.
 */
function backupErrorMessage(error) {
  if (error && error.i18nKey) {
    const localized = t(error.i18nKey, error.i18nSubs);

    if (localized !== error.i18nKey) {
      return localized;
    }
  }

  // backup.js writes its `message` for a person, in English. Preferred over the
  // generic notice; the generic notice is the last resort, for an error that
  // came from somewhere else entirely and has no sentence in it.
  const message = error && typeof error.message === "string" ? error.message.trim() : "";
  return message || t("importErrorNotice");
}

let backupPassphraseExport;

if (exportSettingsButton && typeof FitShieldBackup !== "undefined") {
  exportSettingsButton.addEventListener("click", async () => {
    try {
      const passphrase = backupPassphraseExport?.passphrase();

      if (passphrase === false) return;

      if (passphrase) {
        const text = await FitShieldBackup.exportEncrypted(null, passphrase);
        FitShieldBackupPassphrase.downloadText(text);
        backupPassphraseExport.clear();
      } else {
        await FitShieldBackup.downloadBackup();
      }
      setBackupNotice(t("exportSuccessNotice"));
    } catch (error) {
      console.error("Failed to export settings:", error);
      backupPassphraseExport?.clear();
      setBackupNotice(
        error && error.i18nKey
          ? backupErrorMessage(error)
          : tOr(
              "exportErrorNotice",
              "FitShield could not save the backup file. Check that downloads are allowed for this browser, then try again."
            )
      );
    }
  });
}

/**
 * The success line for an import, plus one sentence when the file held settings that were not
 * carried. `theme` is Android's text form; any other key held a value of the wrong kind.
 * `legacy.customSites` was saved, not left out: parkedSitesNote says that one.
 */
function importResultNotice(restored, notCarried) {
  if (!restored) {
    return tOr("importNothingRestored", "Nothing in this file could be restored, so your current settings were not changed.");
  }

  const base = t("importSuccessNotice", [String(restored)]);
  const others = Array.isArray(notCarried) ? notCarried.filter((key) => key !== "legacy.customSites") : [];

  if (!others.length) {
    return base;
  }

  return others.every((key) => key === "theme" || key === "themeColors")
    ? `${base} ${tOr("importNotCarriedTheme", "Your theme colors couldn\u2019t be carried over.")}`
    : `${base} ${tOr("importNotCarriedDamaged", "Some settings in this file were damaged, so your current ones were kept for those.")}`;
}

/** The file held more usable sites than FitShield blocks: the imported list plus the parked entries. */
function customSitesOverLimit(settings) {
  const usable = new Set((settings.customSites || []).map((site) => site.domain));
  settings.legacy.customSites.forEach((entry) => {
    const { domain } = FitShieldCore.parseCustomDomain(typeof entry === "string" ? entry : entry && entry.domain);
    if (domain) usable.add(domain);
  });
  return usable.size > FitShieldCore.MAX_CUSTOM_SITES;
}

/** The extra sentences, with their leading space, when the import kept sites it does not block. */
function parkedSitesNote(settings) {
  if (!FitShieldBackup.notCarried(settings).includes("legacy.customSites")) {
    return "";
  }

  const parked = String(settings.legacy.customSites.length);
  const sites = tOr(
    "importNotCarriedSites",
    `Custom sites from this file that were saved but aren't blocked: ${parked}.`,
    [parked]
  );
  return customSitesOverLimit(settings)
    ? ` ${sites} ${tOr("importNotCarriedSitesLimit", "FitShield blocks at most 500 custom sites.")}`
    : ` ${sites}`;
}

let importPassphraseForm;

const importCancelledText = () => tOr("importCancelledNotice", "Import cancelled. Nothing was changed.");

async function finishImport(text, passphrase, cancelled) {
  // Decrypt and validate first; nothing is written until the user confirms.
  // decryptEnvelope, not importAny: importAny writes at once, and this page confirms first.
  const plain = passphrase ? await FitShieldBackup.decryptEnvelope(text, passphrase) : text;
  if (cancelled?.()) return;
  const settings = FitShieldBackup.normalizeImported(FitShieldBackup.parseBackup(plain));
  const count = FitShieldBackup.restoredCount(settings);

  // Nothing usable in the file: no confirmation and no write, which would still clear passes.
  if (!count) {
    setBackupNotice(importResultNotice(0));
    return;
  }

  // Import overwrites settings and clears install-local state, so it confirms first.
  const confirmed = await confirmAction(
    tOr(
      "confirmImportBackup",
      `Restore ${count} settings from this file? They replace what is on this profile, and any active temporary pass and unanswered "did you make it?" prompt are cleared. This cannot be undone.`,
      [String(count)]
    )
  );
  if (!confirmed) {
    setBackupNotice(importCancelledText());
    return;
  }

  const restored = await FitShieldBackup.applyImport(settings);
  setBackupNotice(importResultNotice(restored, FitShieldBackup.notCarried(settings)) + parkedSitesNote(settings));
  setTimeout(() => window.location.reload(), 900);
}

function wireBackupPassphrase() {
  const ui = typeof FitShieldBackupPassphrase !== "undefined" ? FitShieldBackupPassphrase : null;

  if (!ui) return;

  ui.labelFields(t);
  backupPassphraseExport = ui.initExport(t);
  importPassphraseForm = ui.initImport({
    t,
    submit: finishImport,
    errorMessage: backupErrorMessage,
    report: setBackupNotice,
    afterCancel: () => { setBackupNotice(importCancelledText()); importSettingsButton.focus(); }
  });
}

wireBackupPassphrase();

if (importSettingsButton && importSettingsInput) {
  importSettingsButton.addEventListener("click", () => importSettingsInput.click());

  importSettingsInput.addEventListener("change", async () => {
    const file = importSettingsInput.files && importSettingsInput.files[0];

    if (!file) {
      return;
    }

    // Refused before it is read. KB rounds up, so it never equals the limit.
    const maxBytes = typeof FitShieldBackup !== "undefined" ? FitShieldBackup.MAX_BYTES : 0;

    if (maxBytes && typeof file.size === "number" && file.size > maxBytes) {
      const limitKb = maxBytes / 1024;
      const actualKb = Math.ceil(file.size / 1024);
      setBackupNotice(tOr(
        "backupErrorTooLarge",
        `That file is too large to be a FitShield backup (${actualKb} KB; the limit is ${limitKb} KB).`,
        [String(actualKb), String(limitKb)]
      ));
      importSettingsInput.value = "";
      return;
    }

    importPassphraseForm?.close();

    try {
      const text = await file.text();

      if (importPassphraseForm && FitShieldBackup.isEncrypted(text)) {
        importPassphraseForm.open(text);
        return;
      }

      await finishImport(text);
    } catch (error) {
      console.error("Failed to import settings:", error);
      setBackupNotice(backupErrorMessage(error));
    } finally {
      importSettingsInput.value = "";
    }
  });
}

// ===========================================================================
// Your Stats — the honest counters, plus one optional estimate.
//
// Every figure here is a count of something FitShield actually observed, read
// from the single `stats` object the worker maintains (see fitshield-core.js
// for what each event means). Nothing is derived from a page block: a block
// tells FitShield that a page was interrupted and nothing whatsoever about
// whether an order would have happened.
//
// This panel used to read `blockedVisits` and `caloriesAvoided` and present
// "Blocked visits", "Estimated savings" (visits x meal cost) and "Calories
// avoided". Both of those keys stopped being written when the statistics
// vocabulary was rebuilt, so the whole panel had quietly frozen — a new install
// showed zeros forever while the popup's recap counted correctly.
// ===========================================================================

const DEFAULT_AVG_MEAL_COST = 15;

// The counters, in the order they tell the story: what happened, what you did
// about it, and what came of the alternative. The labels are shared with the
// popup's weekly recap so the two surfaces cannot drift into two vocabularies.
// `passesUsed` is deliberately absent. fitshield-core.js documents it and
// `continued` as ONE event under two names: grantPass is the only writer of
// either, so the two numbers are mathematically incapable of differing.
// Rendering both side by side padded the panel with a second figure that was
// not a second observation, and invited the reader to draw a conclusion from an
// agreement guaranteed by construction. The popup and the weekly recap already
// showed only one; this panel was the last surface that did not.
const STAT_CARDS = [
  ["interruptions", "recapInterrupted"],
  ["left", "recapLeft"],
  ["continued", "recapContinued"],
  ["alternativesViewed", "recapViewed"],
  ["alternativesSelected", "recapSelected"],
  ["alternativesMade", "recapMade"]
];

const currencyApi = typeof FitShieldCurrency !== "undefined" ? FitShieldCurrency : null;

const protectionStatusGrid = document.getElementById("protectionStatusGrid");
const avgMealCostInput = document.getElementById("avgMealCost");
const currencySelect = document.getElementById("currencyMode");
const avgMealCostLabelEl = document.getElementById("avgMealCostLabel");
const showEstimatesToggle = document.getElementById("showEstimates");
const estimateSettings = document.getElementById("estimateSettings");
const estimateValueEl = document.getElementById("estimateValue");
const estimateBasisEl = document.getElementById("estimateBasis");

const protectionData = {
  // The live totals, keyed by the event names in fitshield-core.js.
  totals: {},
  avgMealCost: DEFAULT_AVG_MEAL_COST,
  showEstimates: false,
  currencyChoice: "", // "" => follow the display language
  customized: false,  // true once the user edits the cost by hand
  // False until initProtectionStatus has read storage. Until then `customized`
  // is only the initial guess, and acting on it would overwrite a real one.
  loaded: false,
  // Aggregate, local-only breakdowns of what got blocked (counts keyed by the
  // curated brand's apex domain, food category, and operating countries). No
  // URLs, pages, or browsing history — only the brands already on the blocklist.
  blockedByDomain: {},
  blockedByCategory: {},
  blockedByCountry: {}
};

const mostBlockedContainer = document.getElementById("mostBlockedContainer");
const MOST_BLOCKED_LIMIT = 5;

// The locale the stats format against: the pinned UI language, or the browser
// locale when "System default" is selected.
function statsLocale() {
  const ui = (typeof FitShieldI18n !== "undefined" && FitShieldI18n.getLanguage)
    ? FitShieldI18n.getLanguage()
    : "";
  // The i18n id is the extension's underscore form (pt_BR); Intl wants pt-BR.
  return String(ui || (typeof navigator !== "undefined" && navigator.language) || "en").replace(/_/g, "-");
}

function resolvedCurrency() {
  return currencyApi
    ? currencyApi.resolveCurrency(protectionData.currencyChoice, statsLocale())
    : "USD";
}

// Largest cost a backup accepts (backup.js).
const MAX_AVG_MEAL_COST = 1e7;

function normalizeMealCost(value) {
  const parsed = Number.parseFloat(value);
  if (!Number.isFinite(parsed) || parsed < 0) {
    return DEFAULT_AVG_MEAL_COST;
  }
  return Math.min(parsed, MAX_AVG_MEAL_COST);
}

// Format the savings figure in the resolved currency ("$1,234" / "¥1,234"),
// falling back to a bare number if Intl/the currency module is unavailable.
function formatSavings(amount) {
  if (currencyApi) {
    return currencyApi.formatMoney(amount, resolvedCurrency(), statsLocale());
  }
  return Number.isInteger(amount) ? String(amount) : amount.toFixed(2);
}

function formatCount(amount) {
  return (Number(amount) || 0).toLocaleString();
}

// No variant argument. There was a third parameter that chose a `.stat-value.on`
// or `.stat-value.off` modifier, and no caller ever passed it — so both rules
// were unreachable and every card rendered in the one neutral style. A styling
// hook nothing can reach is not a feature waiting to be used; it reads as one
// that already works.
function buildStatCard(value, label) {
  const card = document.createElement("div");
  card.className = "stat-card";

  const valueEl = document.createElement("div");
  valueEl.className = "stat-value";
  valueEl.textContent = value;

  const labelEl = document.createElement("div");
  labelEl.className = "stat-label";
  labelEl.textContent = label;

  card.append(valueEl, labelEl);
  return card;
}

// The counters that actually accumulate as FitShield is used. Local aggregates
// only — no per-site history, no timestamps, no URLs.
function renderProtectionStatus() {
  if (!protectionStatusGrid) {
    return;
  }

  const cards = STAT_CARDS.map(([event, labelKey]) =>
    buildStatCard(formatCount(protectionData.totals[event]), t(labelKey))
  );

  protectionStatusGrid.replaceChildren(...cards);
  renderEstimate();
  renderMostBlocked();
}

/**
 * The one optional estimate.
 *
 * It is deliberately based on `alternativesMade` — the only event in the whole
 * vocabulary the user personally confirmed — rather than on interruptions. A
 * page being interrupted says nothing about whether an order would have been
 * placed, so multiplying interruptions by a meal price would invent a saving
 * out of a page load. The basis line spells the arithmetic out on screen so the
 * number can never read as a measurement.
 */
function renderEstimate() {
  if (!estimateSettings) {
    return;
  }

  estimateSettings.hidden = !protectionData.showEstimates;

  if (!protectionData.showEstimates || !estimateValueEl) {
    return;
  }

  const made = Number(protectionData.totals.alternativesMade) || 0;
  // formatMoney renders non-finite amounts as 0, so cap an overflow.
  const total = made * protectionData.avgMealCost;
  estimateValueEl.textContent = formatSavings(Number.isFinite(total) ? total : Number.MAX_SAFE_INTEGER);

  if (estimateBasisEl) {
    // The singular writes the count into the sentence itself, so it takes ONE
    // placeholder (the price) where the plural takes two. Passing the plural's
    // two arguments to it would leave the price in $1's slot and drop it.
    const price = formatSavings(protectionData.avgMealCost);

    estimateBasisEl.textContent =
      made === 1 ? t("estimateBasisOne", [price]) : t("estimateBasis", [String(made), price]);
  }
}

// Resolve a curated brand's apex domain to its display label (e.g.
// "doordash.com" -> "DoorDash") from the loaded blocklist. Falls back to the
// domain itself for custom sites or anything not currently loaded.
//
// This used to spread both curated arrays into one fresh 2,505-element array and
// linear-scan it, per row. renderMostBlocked() shows MOST_BLOCKED_LIMIT (5) rows
// and runs from renderBlocklist(), renderProtectionStatus() AND the
// storage.onChanged handler, so every stats write the worker made while Settings
// was open copied ~12,525 array elements to answer five lookups. The index is
// built once per block state (indexBrandLabels, above) and resolves the same
// label with one Map.get.
function brandLabelForDomain(domain) {
  return brandLabelByDomain.get(domain) || domain;
}

// Display names for category ids and ISO country codes.
//
// Both resolvers used to live here, and the block page — which prints the SAME
// two identifiers in its "why you were interrupted" panel — had neither, so it
// title-cased the raw id and joined bare ISO codes. They now live in i18n.js,
// the one module both pages load, so the two surfaces cannot describe one block
// differently. Do not reintroduce a local copy: a second implementation of this
// rule is the defect, not the fix.
function categoryDisplayName(category) {
  return typeof FitShieldI18n !== "undefined" && FitShieldI18n.categoryName
    ? FitShieldI18n.categoryName(category)
    : String(category || "");
}

function countryDisplayName(code) {
  return typeof FitShieldI18n !== "undefined" && FitShieldI18n.countryName
    ? FitShieldI18n.countryName(code)
    : String(code || "").trim().toUpperCase();
}

// Coerce a stored value into a clean { key: positive-number } map. Defensive
// against junk (non-objects, arrays, NaN counts) from older or hand-edited data.
// The stored `stats` object, defensively reduced to the totals this page shows.
// Normalization lives in the core so the popup's recap and this panel can never
// disagree about what a counter is worth.
function readStatTotals(value) {
  const stats = value && typeof value === "object" ? value : {};
  return core.normalizeStatTotals(stats.totals);
}

function readCountMap(value) {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    return {};
  }

  const out = {};
  Object.entries(value).forEach(([key, count]) => {
    const n = Number(count);
    if (key && Number.isFinite(n) && n > 0) {
      out[key] = n;
    }
  });
  return out;
}

// Turn a { key: count } map into the top-N [key, count] pairs, highest first,
// breaking ties alphabetically so the list is stable.
function topEntries(map) {
  return Object.entries(map && typeof map === "object" ? map : {})
    .filter(([, count]) => Number(count) > 0)
    .sort((a, b) => (b[1] - a[1]) || a[0].localeCompare(b[0]))
    .slice(0, MOST_BLOCKED_LIMIT);
}

// Fill one ranked list (sites / categories / countries). `nameFor` maps a raw
// key to its display label. Shows a muted "no data yet" note when empty.
function renderRankedList(listEl, map, nameFor) {
  if (!listEl) {
    return false;
  }

  const entries = topEntries(map);
  listEl.replaceChildren();

  if (entries.length === 0) {
    const empty = document.createElement("li");
    empty.className = "most-blocked-empty";
    empty.textContent = t("statsMostBlockedEmpty");
    listEl.appendChild(empty);
    return false;
  }

  entries.forEach(([key, count]) => {
    const item = document.createElement("li");

    const name = document.createElement("span");
    name.className = "mb-name";
    name.textContent = nameFor(key);
    name.title = name.textContent;

    const countEl = document.createElement("span");
    countEl.className = "mb-count";
    countEl.textContent = `${formatCount(count)}×`;

    item.append(name, countEl);
    listEl.appendChild(item);
  });

  return true;
}

// Render the three "most blocked" lists. The whole block is hidden until at
// least one block has been recorded, so a fresh install stays uncluttered.
function renderMostBlocked() {
  if (!mostBlockedContainer) {
    return;
  }

  // The Intl formatter behind countryDisplayName is memoized per locale inside
  // i18n.js, so a language switch re-localizes these lists without this render
  // having to remember to drop a cache it no longer owns.
  const hasSites = renderRankedList(
    document.getElementById("mostBlockedSites"),
    protectionData.blockedByDomain,
    (domain) => brandLabelForDomain(domain)
  );
  const hasCategories = renderRankedList(
    document.getElementById("mostBlockedCategories"),
    protectionData.blockedByCategory,
    (category) => categoryDisplayName(category)
  );
  const hasCountries = renderRankedList(
    document.getElementById("mostBlockedCountries"),
    protectionData.blockedByCountry,
    (code) => countryDisplayName(code)
  );

  mostBlockedContainer.hidden = !(hasSites || hasCategories || hasCountries);
}

// Build the currency picker: a "follow language" option plus every supported
// currency, each shown with its localized name and symbol. Intl localizes the
// names and symbols; the first entry needs a real string because naming the
// resolved currency is not the same as saying the choice follows the language.
// When the display language already resolves to, say, USD, the auto entry and
// the pinned USD entry render identical text, and the globe emoji that used to
// be the sole difference is exactly what a screen reader drops.
function buildCurrencyOptions() {
  if (!currencySelect || !currencyApi) {
    return;
  }

  const locale = statsLocale();
  const autoCode = currencyApi.localeDefaults(locale).currency;
  const frag = document.createDocumentFragment();

  const auto = document.createElement("option");
  auto.value = "";
  auto.textContent = t("currencyAuto", [
    currencyApi.displayName(autoCode, locale),
    currencyApi.symbolFor(autoCode, locale)
  ]);
  frag.appendChild(auto);

  currencyApi.currencyCodes().forEach((code) => {
    const opt = document.createElement("option");
    opt.value = code;
    opt.textContent = `${currencyApi.displayName(code, locale)} (${currencyApi.symbolFor(code, locale)})`;
    frag.appendChild(opt);
  });

  currencySelect.replaceChildren(frag);
  currencySelect.value = protectionData.currencyChoice;
}

// Show the active currency symbol next to the "Average meal cost" label.
function updateCostLabel() {
  if (!avgMealCostLabelEl || !currencyApi) {
    return;
  }
  const symbol = currencyApi.symbolFor(resolvedCurrency(), statsLocale());
  avgMealCostLabelEl.textContent = `${t("avgMealCostLabel")} (${symbol})`;
}

// Re-seed the meal cost from the locale/currency until the user customizes it,
// then refresh the label and the stat cards. `persist` writes the seeded value
// so a later read agrees with what is on screen.
async function applyCurrencyDefaults(options) {
  const persist = !!(options && options.persist);

  // The language handler calls refreshStats, and on a cold load it can win the
  // race against initProtectionStatus. Seeding then would read `customized` as
  // false before storage had been consulted, replace a cost the user had set
  // with the locale default, and — because persist is on — write it back,
  // silently losing the setting. Nothing is seeded until storage has been read.
  if (!protectionData.loaded) {
    updateCostLabel();
    renderProtectionStatus();
    return;
  }

  // Another tab or an import may have saved a cost since this page loaded, so
  // storage decides whether there is a user's own value to keep.
  const stored = await chrome.storage.local.get(["mealStatsCustomized", "avgMealCost", "currency"]);
  protectionData.customized = !!stored.mealStatsCustomized;
  protectionData.currencyChoice = typeof stored.currency === "string" ? stored.currency : "";
  if (currencySelect) {
    currencySelect.value = protectionData.currencyChoice;
  }

  const seed = !protectionData.customized && !!currencyApi;
  if (seed || protectionData.customized) {
    protectionData.avgMealCost = seed
      ? normalizeMealCost(currencyApi.defaultCost(resolvedCurrency()))
      : normalizeMealCost(stored.avgMealCost);

    if (avgMealCostInput) {
      avgMealCostInput.value = protectionData.avgMealCost;
    }
  }

  if (seed && persist) {
    try {
      await chrome.storage.local.set({ avgMealCost: protectionData.avgMealCost });
    } catch (error) {
      console.error("Failed to save settings:", error);
      try {
        await initProtectionStatus({ seed: false });
      } catch (reloadError) {
        // Storage unreadable; the notice below is still true.
      }
      setNotice(tOr("saveFailedNotice", SAVE_FAILED_NOTICE));
    }
  }

  updateCostLabel();
  renderProtectionStatus();
}

// Rebuild the picker (names/symbols are locale-dependent) and re-apply defaults.
async function refreshStats(options) {
  buildCurrencyOptions();
  await applyCurrencyDefaults(options);
}

async function initProtectionStatus(options) {
  const stored = await chrome.storage.local.get([
    "stats",
    "showEstimates",
    "currency",
    "blockedByDomain",
    "blockedByCategory",
    "blockedByCountry"
  ]);

  protectionData.totals = readStatTotals(stored.stats);
  protectionData.showEstimates = stored.showEstimates === true;
  protectionData.currencyChoice = typeof stored.currency === "string" ? stored.currency : "";

  if (showEstimatesToggle) {
    showEstimatesToggle.checked = protectionData.showEstimates;
  }
  protectionData.blockedByDomain = readCountMap(stored.blockedByDomain);
  protectionData.blockedByCategory = readCountMap(stored.blockedByCategory);
  protectionData.blockedByCountry = readCountMap(stored.blockedByCountry);

  protectionData.loaded = true;
  // The user's own cost is shown, or the locale default seeded, in here.
  await refreshStats({ persist: !(options && options.seed === false) });
}

// A rejected write must not leave the cost, currency or estimates control
// showing a value storage does not hold: re-read what is stored and announce it.
async function persistProtection(partial) {
  try {
    await chrome.storage.local.set(partial);
    return true;
  } catch (error) {
    console.error("Failed to save settings:", error);
    try {
      await initProtectionStatus();
    } catch (reloadError) {
      // Storage unreadable; the notice below is still true.
    }
    setNotice(tOr("saveFailedNotice", SAVE_FAILED_NOTICE));
    return false;
  }
}

if (currencySelect) {
  currencySelect.addEventListener("change", async () => {
    const chosen = currencySelect.value || "";
    if (!(await persistProtection({ currency: chosen }))) {
      return;
    }
    protectionData.currencyChoice = chosen;
    await applyCurrencyDefaults({ persist: true });
  });
}

if (avgMealCostInput) {
  avgMealCostInput.addEventListener("change", async () => {
    const cost = normalizeMealCost(avgMealCostInput.value);
    const clamped = Number.parseFloat(avgMealCostInput.value) > cost;
    if (!(await persistProtection({ avgMealCost: cost, mealStatsCustomized: true }))) {
      return;
    }
    protectionData.avgMealCost = cost;
    avgMealCostInput.value = cost;
    protectionData.customized = true;
    renderProtectionStatus();
    if (clamped) {
      const max = formatSavings(cost);
      setNotice(tOr("avgMealCostClampedNotice", `The highest cost FitShield keeps is ${max}, so that is what was saved.`, [max]));
    }
  });
}

if (showEstimatesToggle) {
  showEstimatesToggle.addEventListener("change", async () => {
    const wanted = showEstimatesToggle.checked;
    if (!(await persistProtection({ showEstimates: wanted }))) {
      return;
    }
    protectionData.showEstimates = wanted;
    renderEstimate();
  });
}

// Keep the stats live if a block or recipe choice happens (or settings are
// restored) while this page is open.
if (chrome.storage && chrome.storage.onChanged) {
  chrome.storage.onChanged.addListener((changes, area) => {
    if (area !== "local") {
      return;
    }

    if (changes.stats) {
      protectionData.totals = readStatTotals(changes.stats.newValue);
      renderProtectionStatus();
    }

    if (changes.showEstimates) {
      protectionData.showEstimates = changes.showEstimates.newValue === true;

      if (showEstimatesToggle) {
        showEstimatesToggle.checked = protectionData.showEstimates;
      }

      renderEstimate();
    }

    if (changes.blockedByDomain || changes.blockedByCategory || changes.blockedByCountry) {
      if (changes.blockedByDomain) {
        protectionData.blockedByDomain = readCountMap(changes.blockedByDomain.newValue);
      }
      if (changes.blockedByCategory) {
        protectionData.blockedByCategory = readCountMap(changes.blockedByCategory.newValue);
      }
      if (changes.blockedByCountry) {
        protectionData.blockedByCountry = readCountMap(changes.blockedByCountry.newValue);
      }
      renderMostBlocked();
    }

    // Never seeds from here: two tabs in different languages would answer each
    // other's writes for ever.
    if (changes.avgMealCost || changes.mealStatsCustomized || changes.currency) {
      applyCurrencyDefaults().catch(() => {});
    }
  });
}

i18nReady.then(initProtectionStatus);

// A page restored from the back/forward cache shows what it was frozen with.
// Re-run the same storage-backed loaders the first load uses.
if (typeof window.addEventListener === "function") {
  window.addEventListener("pageshow", (event) => {
    if (!event || !event.persisted) {
      return;
    }

    [loadTheme, loadBlocklist, initMetadataBlocking, initProtectionStatus].forEach((load) => {
      Promise.resolve().then(load).catch((error) => console.error("Failed to refresh after restore:", error));
    });
  });
}

// ===========================================================================
// Confirmation dialog + Reset & Data.
// A single reusable modal guards every destructive action so an accidental
// click never wipes settings. Resets remove the relevant keys and let the
// background defaults repopulate, then reload so every control reflects them.
// ===========================================================================

const confirmOverlay = document.getElementById("confirmOverlay");
const confirmMessageEl = document.getElementById("confirmMessage");
const confirmOkButton = document.getElementById("confirmOk");
const confirmCancelButton = document.getElementById("confirmCancel");
const resetBlockingButton = document.getElementById("resetBlocking");
const resetAppearanceButton = document.getElementById("resetAppearance");
const resetPreferencesButton = document.getElementById("resetPreferences");
const factoryResetButton = document.getElementById("factoryReset");
const resetNotice = document.getElementById("resetNotice");

// Show the modal and resolve true (confirm) or false (cancel / Escape / backdrop).
let cancelOpenConfirm = null;

function confirmAction(message) {
  if (!confirmOverlay || !confirmMessageEl) {
    return Promise.resolve(false);
  }

  // A dialog already open is cancelled first, so one Confirm click can only run
  // the action whose message is on screen, never a stale earlier one too.
  if (cancelOpenConfirm) {
    cancelOpenConfirm();
  }

  return new Promise((resolve) => {
    confirmMessageEl.textContent = message;
    confirmOverlay.hidden = false;

    // Whatever the user was on when they opened this. Focus goes back there on
    // close; it used to land on <body>, so a keyboard user was returned to the
    // top of a 130-control page having lost their place entirely.
    const opener = document.activeElement;
    const openerRow = focusedSiteControl(opener);

    // Open on the SAFE choice. This focused the destructive button, so the
    // Enter or Space that opened the dialog could confirm it on key repeat —
    // the accidental wipe the dialog exists to prevent.
    confirmCancelButton.focus();

    const cleanup = (result) => {
      cancelOpenConfirm = null;
      confirmOverlay.hidden = true;
      confirmOkButton.removeEventListener("click", onOk);
      confirmCancelButton.removeEventListener("click", onCancel);
      confirmOverlay.removeEventListener("click", onBackdrop);
      document.removeEventListener("keydown", onKey);
      document.removeEventListener("focusin", onFocusIn);

      if (openerRow && opener.isConnected === false) {
        restoreSiteFocus(openerRow);
      } else if (opener && typeof opener.focus === "function") {
        opener.focus();
      }

      resolve(result);
    };

    const onOk = () => cleanup(true);
    const onCancel = () => cleanup(false);
    const onBackdrop = (event) => {
      if (event.target === confirmOverlay) {
        cleanup(false);
      }
    };

    // The dialog declares aria-modal="true", which tells assistive technology
    // the rest of the page is inert. Tab did not honour that: one press moved
    // into the page behind a dimmed overlay, where every control was still
    // operable and none of it was visible as focused. Two controls, so the trap
    // is just a wrap in both directions.
    const onKey = (event) => {
      if (event.key === "Escape") {
        cleanup(false);
        return;
      }

      if (event.key !== "Tab") {
        return;
      }

      const stops = [confirmCancelButton, confirmOkButton];
      const at = stops.indexOf(document.activeElement);
      const next = event.shiftKey
        ? stops[(at <= 0 ? stops.length : at) - 1]
        : stops[(at + 1) % stops.length];

      event.preventDefault();
      next.focus();
    };

    // A click on the dimmed page, or focus moved by anything other than Tab,
    // can still land outside. Pull it back rather than leaving the user
    // somewhere the dialog claims does not exist.
    const onFocusIn = (event) => {
      if (!confirmOverlay.hidden && !confirmOverlay.contains(event.target)) {
        confirmCancelButton.focus();
      }
    };

    cancelOpenConfirm = onCancel;
    confirmOkButton.addEventListener("click", onOk);
    confirmCancelButton.addEventListener("click", onCancel);
    confirmOverlay.addEventListener("click", onBackdrop);
    document.addEventListener("keydown", onKey);
    document.addEventListener("focusin", onFocusIn);
  });
}

const BLOCKING_KEYS = [
  "enabled",
  "timerSeconds",
  "passDurationMinutes",
  "passDailyLimit",
  "passCooldownMinutes",
  "scheduleEnabled",
  "scheduleStart",
  "scheduleEnd",
  "deliverySitesEnabled",
  "fastFoodSitesEnabled",
  "customSitesEnabled",
  "disabledDeliverySiteKeys",
  "disabledFastFoodSiteKeys",
  "customSites",
  // The LIVE pass list. This named only the retired `siteBypasses` key, so
  // "Reset blocking settings" left an active temporary pass running: the user
  // reset everything and the site they had unblocked stayed unblocked.
  "passes",
  "siteBypasses",
  // The schedule the worker actually enforces. Clearing only the flat mirror
  // left the structured schedule in place, so blocking hours survived a reset
  // that claimed to have cleared them.
  "schedule",
  // Friction is a blocking setting; leaving it behind made Settings show
  // "Strict" over freshly-defaulted Standard values.
  "frictionProfile",
  "askIntent",
  "repeatFrictionEnabled",
  "repeatExtraSeconds",
  // `settingsDelaySeconds` and `repeatWindowMinutes` were both here. Each has
  // been retired from the runtime — written, documented and tested, and read by
  // nothing — so a reset must not name a key the extension no longer owns.
  // Repeat retention is a documented constant now; a stored value is ignored.
  "repeatHistory",
  "enabledCountries",
  "enabledCategories",
  "quickAccessCountries",
  "quickAccessCategories"
];

const APPEARANCE_KEYS = ["theme", "themeMode", "cardOrder"];
// "Reset statistics & estimates" — everything the numbers are made of, and the
// assumptions behind the optional estimate. NOT the blocklist, the schedule,
// the kitchen, or the alternatives the user wrote themselves: those are content
// and settings, and deleting them here would be data loss the button does not
// warn about.
//
// This list previously named only the pre-0.55 counters, so pressing it left
// the live `stats` object — every number actually on screen — untouched.
const PREFERENCE_KEYS = [
  // the live vocabulary and the aggregate brand breakdowns
  "stats",
  "blockedByDomain",
  "blockedByCategory",
  "blockedByCountry",
  // estimate assumptions
  "avgMealCost",
  "avgMealCalories",
  "currency",
  "mealStatsCustomized",
  "showEstimates",
  // pre-0.55 counters the migration preserved, so a reset does not leave old
  // numbers behind for an upgraded profile
  "blockedVisits",
  "caloriesAvoided",
  "recipesChosen",
  "legacy",
  // personal alternatives state: favourites, rotation, and the pending
  // "did you make it?" question
  "alternativeFavorites",
  "recentAlternatives",
  "dismissedAlternatives",
  "pendingAlternatives",
  "recapDismissedFor"
];

function reloadSoon() {
  if (resetNotice) {
    resetNotice.textContent = t("resetDoneNotice");
  }
  setTimeout(() => window.location.reload(), 700);
}

function resetFailed(error) {
  console.error("Failed to reset settings:", error);
  if (resetNotice) {
    resetNotice.textContent = tOr("saveFailedNotice", SAVE_FAILED_NOTICE);
  }
}

async function resetKeys(keys) {
  try {
    await chrome.storage.local.remove(keys);
  } catch (error) {
    resetFailed(error);
    return;
  }
  reloadSoon();
}

if (resetBlockingButton) {
  resetBlockingButton.addEventListener("click", async () => {
    if (await confirmAction(t("confirmResetBlocking"))) {
      await resetKeys(BLOCKING_KEYS);
    }
  });
}

if (resetAppearanceButton) {
  resetAppearanceButton.addEventListener("click", async () => {
    if (await confirmAction(t("confirmResetAppearance"))) {
      await resetKeys(APPEARANCE_KEYS);
    }
  });
}

if (resetPreferencesButton) {
  resetPreferencesButton.addEventListener("click", async () => {
    if (await confirmAction(t("confirmResetStats"))) {
      await resetKeys(PREFERENCE_KEYS);
    }
  });
}

if (factoryResetButton) {
  factoryResetButton.addEventListener("click", async () => {
    if (await confirmAction(t("confirmFactoryReset"))) {
      // Not storage.local.clear(): resetAll keeps today's pass ledger so a reset
      // is not a one-click way past the daily limit. The limit settings reset.
      try {
        await FitShieldBackup.resetAll();
      } catch (error) {
        resetFailed(error);
        return;
      }
      reloadSoon();
    }
  });
}

// ===========================================================================
// Dashboard cards: drag-and-drop reorder (with keyboard fallback) and a subtle,
// damped hover tilt. The chosen order is saved locally in chrome.storage and
// restored on load. Both are progressive enhancements: with reduced motion the
// tilt is skipped, and the cards stay fully usable either way. No libraries.
// ===========================================================================

(function setupDashboardCards() {
  const layout = document.querySelector(".layout");

  if (!layout || typeof chrome === "undefined" || !chrome.storage) {
    return;
  }

  const CARD_ORDER_KEY = "cardOrder";
  const reduceMotion = typeof window.matchMedia === "function"
    && window.matchMedia("(prefers-reduced-motion: reduce)").matches;

  const getSections = () => Array.from(layout.querySelectorAll(":scope > .section"));

  let draggingEl = null;
  let pointerActive = false;
  // At most one card is tilted and at most one is armed for drag at any moment
  // (a tilt is only written for the card the pointer is inside, and `draggable`
  // is only armed by that card's own handle). Naming them means a press or a
  // release touches one element instead of re-querying all fifteen sections and
  // writing to every one of them — which the document-level pointerdown and
  // pointerup handlers below used to do on every click anywhere on the page.
  let tiltedSection = null;
  let armedSection = null;

  function clearTilt() {
    if (tiltedSection) {
      tiltedSection.style.transform = "";
      tiltedSection = null;
    }
  }

  function disarmDrag() {
    if (armedSection) {
      armedSection.removeAttribute("draggable");
      armedSection = null;
    }
  }

  // A card's box moves only when the page scrolls, the window resizes, the cards
  // are reordered, or something is pressed or released (expanding a blocklist,
  // say, pushes every card below it down). Bumping a counter on all of those
  // keeps the per-section rect caches in setupTilt honest for the price of one
  // integer, instead of a forced layout flush on every animation frame.
  let geometryEpoch = 0;

  function invalidateGeometry() {
    geometryEpoch += 1;
  }

  function persistOrder() {
    const order = getSections().map((section) => section.id).filter(Boolean);
    Promise.resolve()
      .then(() => chrome.storage.local.set({ [CARD_ORDER_KEY]: order }))
      .catch(async (error) => {
        console.error("Failed to save the card order:", error);
        try {
          const stored = await chrome.storage.local.get([CARD_ORDER_KEY]);
          applyStoredOrder(stored[CARD_ORDER_KEY]);
        } catch (reloadError) {
          // Storage unreadable; the order stays as shown.
        }
        setNotice(tOr("saveFailedNotice", SAVE_FAILED_NOTICE));
      });
  }

  // Re-order the cards to match a saved id list. Cards not named in the saved
  // order (e.g. a section added in a later release) keep their natural order and
  // follow the saved ones.
  function applyStoredOrder(order) {
    if (!Array.isArray(order) || order.length === 0) {
      return;
    }

    const current = getSections();
    const saved = new Set(order);
    const inSaved = order
      .map((id) => current.find((section) => section.id === id))
      .filter(Boolean);
    const rest = current.filter((section) => !saved.has(section.id));

    [...inSaved, ...rest].forEach((section) => layout.appendChild(section));
    invalidateGeometry();
  }

  function moveSection(section, direction) {
    const list = getSections();
    const index = list.indexOf(section);
    const target = index + direction;

    if (target < 0 || target >= list.length) {
      return;
    }

    if (direction < 0) {
      layout.insertBefore(section, list[target]);
    } else {
      layout.insertBefore(section, list[target].nextSibling);
    }

    invalidateGeometry();
    persistOrder();
  }

  function addHandle(section) {
    const handle = document.createElement("button");
    handle.type = "button";
    handle.className = "drag-handle";

    const title = (section.querySelector("h2")?.textContent || "").trim();
    const label = t("reorderCardLabel", [title]);
    handle.setAttribute("aria-label", label);
    handle.title = label;

    // A drag only begins from the handle: arm draggable on press, disarm after.
    // Disarming whatever was armed before keeps "at most one armed card" true
    // even if a second pointer presses a second handle, which is what lets
    // disarmDrag() replace a sweep over every section.
    handle.addEventListener("pointerdown", () => {
      if (armedSection && armedSection !== section) {
        armedSection.removeAttribute("draggable");
      }

      armedSection = section;
      section.setAttribute("draggable", "true");
    });

    handle.addEventListener("keydown", (event) => {
      // Left/Right follow reading direction: in RTL, ArrowRight moves earlier.
      const rtl = document.dir === "rtl" || document.documentElement?.dir === "rtl";
      const earlier = event.key === "ArrowUp" || event.key === (rtl ? "ArrowRight" : "ArrowLeft");
      const later = event.key === "ArrowDown" || event.key === (rtl ? "ArrowLeft" : "ArrowRight");
      if (earlier) {
        event.preventDefault();
        moveSection(section, -1);
        handle.focus();
      } else if (later) {
        event.preventDefault();
        moveSection(section, 1);
        handle.focus();
      }
    });

    // First in DOM order so keyboard users reach the reorder control before the
    // card's content; it is positioned visually at the top-center via CSS.
    section.insertBefore(handle, section.firstChild);
  }

  function onDragStart(section, event) {
    draggingEl = section;
    section.classList.add("dragging");
    section.style.transform = "";

    if (tiltedSection === section) {
      tiltedSection = null;
    }

    event.dataTransfer.effectAllowed = "move";

    try {
      event.dataTransfer.setData("text/plain", section.id);
    } catch (error) {
      // Some browsers restrict setData; the reorder still works without it.
    }
  }

  function onDragEnd(section) {
    section.classList.remove("dragging");
    section.removeAttribute("draggable");

    if (armedSection === section) {
      armedSection = null;
    }

    draggingEl = null;
    invalidateGeometry();
    persistOrder();
  }

  function onDragOver(section, event) {
    if (!draggingEl || draggingEl === section) {
      return;
    }

    event.preventDefault();
    event.dataTransfer.dropEffect = "move";

    const box = section.getBoundingClientRect();
    const insertBefore = (event.clientY - box.top) < box.height / 2;

    if (insertBefore) {
      layout.insertBefore(draggingEl, section);
    } else {
      layout.insertBefore(draggingEl, section.nextSibling);
    }

    invalidateGeometry();
  }

  function setupTilt(section) {
    if (reduceMotion) {
      return;
    }

    let rafId = 0;
    let lastEvent = null;
    let hovering = false;
    // The card's measured rect. It used to be re-read with
    // getBoundingClientRect() inside the frame callback, immediately before the
    // style.transform write below — a forced layout flush on every single frame
    // of every hover, and the textbook read-after-write thrash. The geometry
    // cannot move while the pointer merely slides across the card, so it is
    // measured at most once per hover and dropped whenever the shared
    // geometryEpoch says something could have moved it.
    let box = null;
    let boxEpoch = -1;

    section.addEventListener("pointerenter", () => {
      hovering = true;
      box = null;
    });

    section.addEventListener("pointermove", (event) => {
      if (draggingEl || pointerActive || event.pointerType === "touch") {
        return;
      }

      hovering = true;
      lastEvent = event;

      if (rafId) {
        return;
      }

      rafId = requestAnimationFrame(() => {
        rafId = 0;

        // `hovering` also covers the frame that was already queued when the
        // pointer left: without it that frame re-tilted a card the pointer was
        // no longer over, and the stale tilt then survived until the next press.
        if (draggingEl || pointerActive || !lastEvent || !hovering) {
          return;
        }

        if (!box || boxEpoch !== geometryEpoch) {
          box = section.getBoundingClientRect();
          boxEpoch = geometryEpoch;
        }

        const px = (lastEvent.clientX - box.left) / box.width - 0.5;
        const py = (lastEvent.clientY - box.top) / box.height - 0.5;
        const max = 2.2;

        section.style.transform =
          `perspective(900px) rotateX(${(-py * max).toFixed(2)}deg) rotateY(${(px * max).toFixed(2)}deg)`;
        tiltedSection = section;
      });
    });

    section.addEventListener("pointerleave", () => {
      hovering = false;
      lastEvent = null;
      box = null;
      section.style.transform = "";

      if (tiltedSection === section) {
        tiltedSection = null;
      }
    });
  }

  async function init() {
    let stored = {};

    try {
      stored = await chrome.storage.local.get([CARD_ORDER_KEY]);
    } catch (error) {
      console.error("Failed to read card order:", error);
    }

    applyStoredOrder(stored[CARD_ORDER_KEY]);

    getSections().forEach((section) => {
      addHandle(section);
      section.addEventListener("dragstart", (event) => onDragStart(section, event));
      section.addEventListener("dragend", () => onDragEnd(section));
      section.addEventListener("dragover", (event) => onDragOver(section, event));
      setupTilt(section);
    });

    layout.addEventListener("drop", (event) => event.preventDefault());

    // Scrolling and resizing move every card's box without any pointer event
    // saying so, so they retire the cached rects. One listener each, not one per
    // card.
    window.addEventListener("scroll", invalidateGeometry, { passive: true });
    window.addEventListener("resize", invalidateGeometry);

    // Flatten any tilt while the pointer is pressed so editing sliders/inputs
    // stays stable, and never leave a card "armed" for drag after a release.
    // A press or release is also the moment a card's height can change (a
    // blocklist expands, a panel opens), hence the geometry invalidation.
    document.addEventListener("pointerdown", () => {
      pointerActive = true;
      invalidateGeometry();

      if (!reduceMotion) {
        clearTilt();
      }
    });

    document.addEventListener("pointerup", () => {
      pointerActive = false;
      invalidateGeometry();
      disarmDrag();
    });
  }

  i18nReady.then(init);
})();
