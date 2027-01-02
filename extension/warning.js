/**
 * FitShield block page.
 *
 * The whole product narrows to this screen, so it answers exactly four things
 * and nothing else:
 *
 *   1. why this page was interrupted,
 *   2. how much of the pause is left,
 *   3. one thing you could make instead — with a way to see another,
 *   4. the three ways out: leave, choose the alternative, or continue on purpose.
 *
 * Every string that comes from data (a brand name, a recipe title, an ingredient
 * the user typed themselves) is written with textContent or a text node. Nothing
 * on this page is ever assigned to innerHTML, so no catalog entry, blocklist
 * label, or user-authored alternative can introduce markup.
 */

const t = (key, subs) => (typeof FitShieldI18n !== "undefined" ? FitShieldI18n.t(key, subs) : key);

// A category id and a country code are internal identifiers. Settings prints
// display names for them; this page used to print the identifiers themselves, so
// the same block read "Fast_casual · US, HK" here and "Fast Casual · United
// States, Hong Kong" in the record of it. Both pages now resolve through the one
// implementation in i18n.js — see the "Display names" block there.
const categoryDisplayName = (category) =>
  typeof FitShieldI18n !== "undefined" && FitShieldI18n.categoryName
    ? FitShieldI18n.categoryName(category)
    : String(category || "");

const countryDisplayName = (code) =>
  typeof FitShieldI18n !== "undefined" && FitShieldI18n.countryName
    ? FitShieldI18n.countryName(code)
    : String(code || "");

const params = new URLSearchParams(window.location.search);
const siteKey = params.get("site") || "";
// Preview mode is opt-in through the settings page and is loudly labelled; it
// runs the identical flow but records nothing.
const isPreview = params.get("preview") === "1";

const DEFAULT_THEME = {
  bg: "#0d1117",
  panel: "rgba(21, 27, 35, 0.92)",
  border: "rgba(126, 240, 168, 0.18)",
  text: "#f3f8fb",
  muted: "#a8b4c3",
  accent: "#7ef0a8",
  accentDim: "#243228",
  radius: 8
};

const el = (id) => document.getElementById(id);

const ui = {
  brand: el("brand"),
  ring: el("ring"),
  timer: el("timer"),
  timerUnit: el("timerUnit"),
  timerAnnounce: el("timerAnnounce"),
  statusAnnounce: el("statusAnnounce"),
  hint: el("hint"),
  repeatNote: el("repeatNote"),
  back: el("back"),
  continue: el("continue"),
  reasonPanel: el("reasonPanel"),
  reasonBody: el("reasonBody"),
  previewBanner: el("previewBanner"),
  intentPanel: el("intentPanel"),
  intentOptions: el("intentOptions"),
  intentSkip: el("intentSkip"),
  altPanel: el("altPanel"),
  altTitle: el("altTitle"),
  altKind: el("altKind"),
  altMeta: el("altMeta"),
  altWhy: el("altWhy"),
  altDesc: el("altDesc"),
  altIngredients: el("altIngredients"),
  altSteps: el("altSteps"),
  altNote: el("altNote"),
  chooseAlt: el("chooseAlt"),
  anotherAlt: el("anotherAlt"),
  favAlt: el("favAlt"),
  filters: el("filters"),
  chosenNote: el("chosenNote"),
  altAnnounce: el("altAnnounce"),
  passPanel: el("passPanel"),
  passOptions: el("passOptions"),
  passNote: el("passNote"),
  passCancel: el("passCancel"),
  passLimitNote: el("passLimitNote")
};

// ---------------------------------------------------------------------------
// State
// ---------------------------------------------------------------------------

const state = {
  context: null,
  info: null,
  preferences: {},
  secondsLeft: 60,
  totalSeconds: 60,
  unlocked: false,
  rotation: 0,
  filter: "all",
  intent: null,
  current: null,
  // The id last recorded as *seen*. Rendering is not seeing: an alternative
  // prepared behind the intent prompt, or re-rendered after a language change,
  // must not count.
  recordedId: null,
  // Entries already chosen during THIS interruption, so the same dish cannot be
  // counted twice by rotating away and back.
  chosenIds: [],
  chosen: false,
  favorites: []
};

const prefersReducedMotion = !!(window.matchMedia && window.matchMedia("(prefers-reduced-motion: reduce)").matches);

// ---------------------------------------------------------------------------
// Messaging
// ---------------------------------------------------------------------------

// Fire-and-forget recording. The block page must render and count down even if
// the worker is slow to wake, so nothing here is awaited on the render path.
function send(type, payload) {
  return chrome.runtime.sendMessage({ type, preview: isPreview, ...payload }).catch((error) => {
    console.error(`FitShield: "${type}" failed`, error);
    return null;
  });
}

// ---------------------------------------------------------------------------
// Theme
// ---------------------------------------------------------------------------

const prefersLightOS = () => !!(window.matchMedia && window.matchMedia("(prefers-color-scheme: light)").matches);

// Is the palette we are about to paint a light one? Asked of the resulting
// colour rather than of the mode, so a hand-picked light palette answers "yes"
// as readily as the shipped preset does. Anything unparseable answers "dark",
// which is what this page has always defaulted to.
function isLightColor(value) {
  const text = String(value || "").trim();
  let rgb = null;

  const hex = /^#([0-9a-f]{3}|[0-9a-f]{6})$/i.exec(text);
  if (hex) {
    const digits = hex[1].length === 3 ? hex[1].split("").map((c) => c + c).join("") : hex[1];
    rgb = [0, 2, 4].map((i) => Number.parseInt(digits.slice(i, i + 2), 16));
  } else {
    const fn = /^rgba?\(([^)]+)\)$/i.exec(text);
    if (fn) {
      const parts = fn[1].split(",").map((n) => Number.parseFloat(n));
      if (parts.length >= 3 && parts.slice(0, 3).every(Number.isFinite)) {
        rgb = parts.slice(0, 3);
      }
    }
  }

  if (!rgb) {
    return false;
  }

  return (0.2126 * rgb[0] + 0.7152 * rgb[1] + 0.0722 * rgb[2]) / 255 > 0.5;
}

/**
 * Which palette this page should paint.
 *
 * The stored `theme` is not enough on its own. With Theme = System, the popup
 * and the settings page re-resolve the preset against the OS at every load
 * (`shouldUseResolvedPreset` → `THEME_MODE_PRESETS[resolveThemeMode(...)]`) and
 * neither of them writes the result back. So the first time the OS flips
 * light↔dark after that choice, the stored `theme` is a whole theme out of date
 * — and this page, which read only `theme`, rendered fully dark while the popup
 * beside it rendered fully light. Same profile, same session, opposite themes,
 * on the one screen the product is actually about.
 *
 * Reading `themeMode` as well and re-resolving here is the same decision the
 * other surfaces make, from the same shared helpers, so the pages cannot
 * disagree. A hand-picked palette is still honoured untouched:
 * `shouldUseResolvedPreset` is false the moment the stored colours stop matching
 * either preset.
 *
 * `accentDim` is re-derived rather than carried over, because it is a function
 * of the accent (settings.js: `hexToRgba(accent, 0.22)`); keeping the stored one
 * would ring a light-theme page with the DARK theme's mint hairlines.
 */
function resolvePalette(theme, themeMode) {
  const core = typeof FitShieldCore !== "undefined" ? FitShieldCore : null;

  if (!core || !core.shouldUseResolvedPreset || !core.shouldUseResolvedPreset(theme, themeMode)) {
    return { theme, light: isLightColor(theme && theme.bg ? theme.bg : DEFAULT_THEME.bg) };
  }

  const preset = core.THEME_MODE_PRESETS[core.resolveThemeMode(themeMode, prefersLightOS())];
  const resolved = { ...(theme || {}), ...preset };

  if (core.hexToRgba) {
    resolved.accentDim = core.hexToRgba(preset.accent, 0.22);
  }

  return { theme: resolved, light: isLightColor(preset.bg) };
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

function applyTheme(theme, options) {
  const engine = typeof FitShieldCore !== "undefined" ? FitShieldCore : null;
  const merged = { ...DEFAULT_THEME, ...(engine && engine.normalizeTheme ? engine.normalizeTheme(theme) : (theme || {})) };
  const root = document.documentElement;

  root.style.setProperty("--bg", merged.bg);
  root.style.setProperty("--panel", merged.panel);
  root.style.setProperty("--border", merged.border);
  root.style.setProperty("--text", merged.text);
  root.style.setProperty("--muted", merged.muted);
  root.style.setProperty("--accent", merged.accent);
  applyAccentContrast(root, merged);
  root.style.setProperty("--accent-dim", merged.accentDim);
  root.style.setProperty("--panel-radius", `${merged.radius}px`);

  // Scrollbars, form-control chrome and the pre-paint canvas come from the UA,
  // not from these variables, so a light palette under `color-scheme: dark`
  // still got a dark scrollbar and a dark flash before first paint.
  root.style.colorScheme = options && options.light ? "light" : "dark";
}

// ---------------------------------------------------------------------------
// Countdown
// ---------------------------------------------------------------------------

// A screen reader must not be told the number every second. Milestones only.
const ANNOUNCE_AT = new Set([60, 30, 10, 5, 0]);

function renderTimer() {
  ui.timer.textContent = String(state.secondsLeft);
  ui.timerUnit.textContent = t(state.secondsLeft === 1 ? "unitSecond" : "unitSeconds");

  if (ANNOUNCE_AT.has(state.secondsLeft)) {
    ui.timerAnnounce.textContent =
      state.secondsLeft === 0
        ? t("timerDoneAnnounce")
        : t("timerRemainingAnnounce", [String(state.secondsLeft)]);
  }

  if (prefersReducedMotion) {
    return;
  }

  const progress = (state.totalSeconds - state.secondsLeft) / state.totalSeconds;
  ui.ring.style.transform = `scale(${1 + progress * 0.06})`;
  ui.ring.style.boxShadow = `0 0 ${20 + progress * 22}px rgba(126, 240, 168, 0.2)`;
}

let timerInterval = null;

function startTimer() {
  if (state.secondsLeft <= 0) {
    unlock();
    return;
  }

  timerInterval = window.setInterval(() => {
    state.secondsLeft -= 1;

    if (state.secondsLeft <= 0) {
      state.secondsLeft = 0;
      window.clearInterval(timerInterval);
      unlock();
    }

    renderTimer();
  }, 1000);
}

// English fallback for a catalog that predates the pass-limit keys.
function tOr(key, fallback, subs) {
  const value = t(key, subs);
  if (value && value !== key) {
    return value;
  }
  const list = subs == null ? [] : subs;
  return fallback.replace(/\$([1-9])/g, (m, n) => (list[Number(n) - 1] == null ? "" : String(list[Number(n) - 1])));
}

// Time of day in the pinned UI language (like settings.js), else the browser's.
const clockText = (when) => {
  const options = { hour: "numeric", minute: "2-digit" };
  try {
    const language = String(FitShieldI18n.getLanguage() || "").replace(/_/g, "-");
    return when.toLocaleTimeString(language || [], options);
  } catch (error) {
    return when.toLocaleTimeString([], options);
  }
};

// "" for a time outside the Date range (a device clock set absurdly far ahead):
// "Invalid Date" must never reach the page.
const formatClock = (ms) => {
  const when = new Date(Number(ms) || 0);
  return Number.isNaN(when.getTime()) ? "" : clockText(when);
};

// "" when a pass is available (or no limit is set), else "daily-limit" / "cooldown".
function rawPassLimitReason() {
  const reason = state.context && state.context.passLimitReason;
  return reason === "daily-limit" || reason === "cooldown" ? reason : "";
}

// A refusal only stands until the time it names: once nextPassAt is behind us the
// reason is spent, whether or not the worker has been asked again yet.
function passLimitReason() {
  const reason = rawPassLimitReason();
  return reason && Number(state.context.nextPassAt) > Date.now() ? reason : "";
}

function passLimitMessage() {
  const reason = passLimitReason();
  if (!reason) {
    return "";
  }
  const at = formatClock(state.context.nextPassAt);
  if (!at) {
    // Still refused (so Continue stays locked), just without a time to name.
    return reason === "daily-limit"
      ? tOr("passLimitReachedNoTime", "You've used today's passes.", [])
      : tOr("passCooldownActiveNoTime", "The next pass is not available yet.", []);
  }
  return reason === "daily-limit"
    ? tOr("passLimitReached", "You've used today's passes. More are available at $1.", [at])
    : tOr("passCooldownActive", "Next pass available at $1.", [at]);
}

function renderPassLimit() {
  const ctx = state.context || {};
  const limited = ctx.passesLeftToday !== null && ctx.passesLeftToday !== undefined && Number(ctx.passDailyLimit) > 0;
  ui.passLimitNote.hidden = !limited;
  ui.passLimitNote.textContent = limited
    ? tOr("passesLeftToday", "$1 of $2 passes left today", [String(ctx.passesLeftToday), String(ctx.passDailyLimit)])
    : "";

  const blocked = !!passLimitReason();
  ui.continue.disabled = blocked || !state.unlocked;
  ui.continue.classList.toggle("ready", state.unlocked && !blocked);
}

// The worker's answer is a snapshot. When the limit is a cooldown or the day's
// allowance, nextPassAt says when it stops being true, so wait for exactly that
// moment, ask the worker again and render what it now allows. setTimeout caps
// near 24.8 days, so long waits are slept in bounded steps.
const MAX_PASS_WAIT_MS = 6 * 60 * 60 * 1000;
let passLimitTimer = 0;

function schedulePassLimitRefresh() {
  if (typeof setTimeout !== "function" || typeof clearTimeout !== "function") {
    return;
  }

  clearTimeout(passLimitTimer);
  passLimitTimer = 0;
  const ctx = state.context;
  const at = ctx && rawPassLimitReason() ? Number(ctx.nextPassAt) : 0;
  const left = at - Date.now();

  if (!(at > 0)) {
    return;
  }

  passLimitTimer = setTimeout(refreshPassLimit, Math.max(0, Math.min(left, MAX_PASS_WAIT_MS)));
}

async function refreshPassLimit() {
  passLimitTimer = 0;
  const ctx = state.context;

  if (!ctx || !rawPassLimitReason()) {
    return;
  }

  if (Number(ctx.nextPassAt) > Date.now()) {
    schedulePassLimitRefresh();
    return;
  }

  const fresh = await send("getBlockContext", { site: siteKey });

  if (fresh && fresh.ok) {
    state.context = { ...ctx, ...fresh };
  } else {
    // Worker unreachable: the time has passed, so stop claiming a future time and
    // let the next grant attempt get the authoritative answer.
    state.context = { ...ctx, passLimitReason: "", nextPassAt: 0 };
  }

  renderStaticText();
  renderPassLimit();

  if (passLimitReason()) {
    // Still refused (a pass was taken elsewhere meanwhile): keep everything
    // locked, show the new time and wait for that.
    if (!ui.passPanel.hidden) {
      setPassNote(passLimitMessage());
    }
    schedulePassLimitRefresh();
    return;
  }

  // #hint is a polite status region: it now reads the unlocked sentence.
  ui.passOptions.querySelectorAll("button").forEach((b) => { b.disabled = false; });
  setPassNote("");
}

function unlock() {
  state.unlocked = true;
  renderStaticText();
  renderPassLimit();
}

// ---------------------------------------------------------------------------
// Why this was interrupted
// ---------------------------------------------------------------------------

// "fastfood" and "fast_food" are one word spelled two ways. The worker's rule
// catalog labels a brand with its BUCKET ("delivery", "fastfood", "custom")
// rather than its curated category, and that bucket is not always spelled the
// way the type is — so the exact comparison this guard used to make let the
// fast-food bucket through, and the panel printed a Category row that only
// restated the Rule row above it, as an identifier: "Rule: Fast food /
// Category: Fastfood". A row that adds nothing does not belong on a screen whose
// whole job is to answer four questions.
function sameWord(a, b) {
  const strip = (value) => String(value || "").toLowerCase().replace(/[^a-z0-9]/g, "");
  return strip(a) === strip(b);
}

// Matched through sameWord rather than by exact string, for the same reason the
// category guard is: "fast_food" and "fastfood" are one word spelled two ways,
// and the two records this page can be handed spell it differently. The branded
// record carries the dataset's `fast_food`; the rule catalog's fallback record
// carries the DNR bucket `fastfood`, and an exact switch answered "" for it —
// so the fallback path rendered a Site row, a Category row, a country list, and
// no Rule at all. Every arm below is an existing string; nothing new is
// invented for an id this page does not recognise, which is what keeps a raw
// underscored identifier off the screen.
const BLOCK_TYPE_LABELS = [
  { type: "delivery", key: "blockTypeDelivery" },
  { type: "fast_food", key: "blockTypeFastFood" },
  { type: "custom", key: "blockTypeCustom" }
];

function blockTypeLabel(type) {
  const match = BLOCK_TYPE_LABELS.find((entry) => sameWord(entry.type, type));
  return match ? t(match.key) : "";
}

function formatCountryList(codes) {
  const list = (Array.isArray(codes) ? codes : [])
    .map((code) => countryDisplayName(code))
    .filter(Boolean);

  if (list.length === 0) {
    return "";
  }

  const MAX = 6;
  return list.length <= MAX
    ? list.join(", ")
    : `${list.slice(0, MAX).join(", ")} ${t("blockReasonMoreCountries", [String(list.length - MAX)])}`;
}

function appendReasonRow(label, value) {
  if (!value) {
    return;
  }

  // A list item, not a div: #reasonBody is a list. Two sibling spans reach a
  // screen reader as two unrelated announcements, because the only thing pairing
  // "Site" with "doordash.com" is the two-column layout, and layout is not in
  // the accessibility tree. One node around both is what makes the row a
  // statement rather than a fragment.
  const row = document.createElement("li");
  row.className = "reason-row";

  const labelEl = document.createElement("span");
  labelEl.className = "reason-label";
  labelEl.textContent = label;

  const valueEl = document.createElement("span");
  valueEl.className = "reason-value";
  // A brand label, a domain and a country list all arrive from data, and a
  // right-to-left one dropped into a left-to-right row lets the bidi algorithm
  // pull the row's neutral characters (the separating commas, the "+7 more")
  // to the wrong end. `dir="auto"` makes each value its own isolated run, so a
  // value can only ever reorder itself.
  valueEl.dir = "auto";
  valueEl.textContent = value;

  row.append(labelEl, valueEl);
  ui.reasonBody.appendChild(row);
}

function renderReason() {
  ui.reasonBody.replaceChildren();

  const info = state.info;

  if (!info) {
    ui.reasonPanel.hidden = true;
    return;
  }

  const category =
    info.category && !sameWord(info.category, info.type) && info.category !== "custom"
      ? categoryDisplayName(info.category)
      : "";

  appendReasonRow(t("blockReasonDomain"), info.domain || "");
  appendReasonRow(t("blockReasonType"), blockTypeLabel(info.type));
  appendReasonRow(t("blockReasonCategory"), category);
  appendReasonRow(t("blockReasonCountries"), formatCountryList(info.countries));

  ui.reasonPanel.hidden = ui.reasonBody.childElementCount === 0;
}

// ---------------------------------------------------------------------------
// Static / stateful copy
// ---------------------------------------------------------------------------

function minuteUnit(value) {
  return t(value === 1 ? "unitMinute" : "unitMinutes");
}

function renderStaticText() {
  if (state.info && state.info.label) {
    ui.brand.replaceChildren();
    const strong = document.createElement("strong");
    // Isolated for the same reason as a reason-value: the sentence ends in a
    // full stop supplied below, and an unisolated right-to-left brand name lets
    // that neutral stop be reordered into the middle of the line.
    strong.dir = "auto";
    strong.textContent = state.info.label;
    // The sentence ends after the brand. Without the stop the line read
    // "You opened DoorDash" between two properly punctuated sentences — and it
    // has to be a text node rather than part of the message, because the brand
    // name is emphasised and the label comes from the blocklist, not from copy.
    ui.brand.append(document.createTextNode(`${t("warningTriggeredByPrefix")} `), strong, document.createTextNode(t("warningSentenceEnd")));
    ui.brand.hidden = false;
  } else {
    ui.brand.hidden = true;
  }

  // A refused pass keeps the button locked and says why, in the sentence the
  // button is described by.
  const limitMessage = passLimitMessage();
  const open = state.unlocked && !limitMessage;
  ui.hint.textContent = limitMessage || (state.unlocked ? t("warningUnlockedHint") : t("warningLockedHint"));
  ui.continue.textContent = open ? t("warningContinueButton") : t("warningLockedButton");

  if (isPreview) {
    ui.previewBanner.textContent = t("previewBanner");
    ui.previewBanner.hidden = false;
  }

  renderReason();
}

function renderRepeatNote() {
  const repeat = state.context && state.context.repeat;

  if (!repeat || !repeat.repeat) {
    ui.repeatNote.hidden = true;
    return;
  }

  ui.repeatNote.textContent = t("repeatFrictionNote", [
    String(repeat.extraSeconds),
    String(repeat.windowMinutes)
  ]);
  ui.repeatNote.hidden = false;
}

// ---------------------------------------------------------------------------
// Intent
// ---------------------------------------------------------------------------

// The answer shapes THIS screen only. It is held in a local variable and is
// never written to storage, so nothing about why someone opened a page is kept.
const INTENTS = [
  { id: "hungry", labelKey: "intentHungry" },
  { id: "specific", labelKey: "intentSpecific" },
  { id: "browsing", labelKey: "intentBrowsing" },
  { id: "legitimate", labelKey: "intentLegitimate" },
  { id: "someone-else", labelKey: "intentSomeoneElse" }
];

// Built once, then relabelled in place.
//
// `#intentOptions` is empty in warning.html, so these five buttons are the only
// thing in it. This used to destroy all five, build five replacements and attach
// five fresh click listeners on every call — including on a language change,
// where the only thing that actually differs is the label. Adding listeners
// inside a function that is called more than once is the pattern worth removing
// even where, as here, five buttons make the CPU cost nothing.
const intentButtons = new Map();

function renderIntentOptions() {
  INTENTS.forEach((intent) => {
    let button = intentButtons.get(intent.id);

    if (!button) {
      button = document.createElement("button");
      button.type = "button";
      button.addEventListener("click", () => applyIntent(intent.id));
      intentButtons.set(intent.id, button);
      ui.intentOptions.appendChild(button);
    }

    button.textContent = t(intent.labelKey);
  });
}

function applyIntent(intentId) {
  state.intent = intentId;
  ui.intentPanel.hidden = true;

  if (intentId === "legitimate" || intentId === "someone-else") {
    // A real order is a legitimate reason to be here. Offer the scoped pass
    // straight away rather than making the user sit out a countdown for
    // something FitShield was never meant to prevent.
    showPassChooser();
    return;
  }

  if (intentId === "browsing") {
    // Nothing here should make food more appealing to someone who is not
    // actually hungry, so the alternative is collapsed and leaving is the focus.
    ui.altPanel.hidden = true;
    // Spoken from the pause card: #altAnnounce is hidden along with its card.
    ui.statusAnnounce.textContent = t("intentBrowsingAnnounce");
    ui.back.focus();
    return;
  }

  state.rotation = 0;
  state.filter = intentId === "hungry" ? "fastest" : "all";
  renderFilters();
  // Reveals and counts the view: this is the first moment the card is on screen.
  // Focus follows: the pressed answer just disappeared with the prompt.
  showAlternative({ focus: true });
}

// ---------------------------------------------------------------------------
// Alternatives
// ---------------------------------------------------------------------------

const FILTERS = [
  { id: "all", labelKey: "filterClosest" },
  { id: "fastest", labelKey: "filterFastest" },
  { id: "no-cook", labelKey: "filterNoCook" },
  { id: "microwave", labelKey: "filterMicrowave" }
];

// Built once, then updated in place.
//
// `#filters` is empty in warning.html, so these four buttons are all of it. This
// function is re-entered from inside its own click handler, from applyIntent and
// from the i18n change handler, and it used to throw all four buttons away and
// build four replacements with four fresh listeners each time — when the only
// thing that differs between calls is `aria-pressed` (plus the label, on a
// language change). Same elements, same order, same accessible names, same toggle
// semantics; the pressed state is now written onto the buttons that are already
// there. It also stops the button the user just activated being replaced
// underneath them, which is what moved keyboard focus back to the top of the
// document every time a filter was toggled with the keyboard.
const filterButtons = new Map();

function renderFilters() {
  FILTERS.forEach((filter) => {
    let button = filterButtons.get(filter.id);

    if (!button) {
      button = document.createElement("button");
      button.type = "button";
      button.addEventListener("click", () => {
        state.filter = state.filter === filter.id ? "all" : filter.id;
        state.rotation = 0;
        renderFilters();
        showAlternative({});
      });
      filterButtons.set(filter.id, button);
      ui.filters.appendChild(button);
    }

    button.textContent = t(filter.labelKey);
    button.setAttribute("aria-pressed", String(state.filter === filter.id));
  });
}

function formatTime(minutes) {
  const value = Number(minutes) || 0;

  if (value < 60) {
    return t("timeMinutes", [String(value)]);
  }

  const hours = Math.floor(value / 60);
  const rest = value % 60;
  return rest === 0 ? t("timeHours", [String(hours)]) : t("timeHoursMinutes", [String(hours), String(rest)]);
}

// "piece" is a bare counter, not a measure — it exists in the data so every
// ingredient has a unit, but printing it gives "2 piece naan breads". It is
// dropped on the way to the screen.
const FILLER_UNIT = "piece";

// Countable units read naturally with "of" and need pluralising: "2 cloves of
// garlic", "1 pinch of salt". Measures (tbsp, cup, g, ml) do not: "2 tbsp oil".
const COUNTABLE_UNITS = {
  slice: "slices",
  clove: "cloves",
  leaf: "leaves",
  pinch: "pinches",
  pouch: "pouches",
  packet: "packets",
  scoop: "scoops"
};

function formatIngredient(ingredient) {
  if (!ingredient || typeof ingredient !== "object") {
    return String(ingredient || "");
  }

  const item = String(ingredient.item || "");
  const quantity = Number(ingredient.quantity);
  const unit = String(ingredient.unit || "");
  let text = item;

  if (Number.isFinite(quantity) && unit) {
    if (unit === FILLER_UNIT) {
      text = `${quantity} ${item}`;
    } else if (COUNTABLE_UNITS[unit]) {
      const word = quantity === 1 ? unit : COUNTABLE_UNITS[unit];
      text = `${quantity} ${word} of ${item}`;
    } else {
      text = `${quantity} ${unit} ${item}`;
    }
  }

  if (ingredient.note) {
    text += ` (${ingredient.note})`;
  }

  return text;
}

function addChip(container, text, strong) {
  if (!text) {
    return;
  }

  const chip = document.createElement("span");
  chip.className = strong ? "chip strong" : "chip";
  chip.textContent = text;
  container.appendChild(chip);
}

function reasonText(reasons, relaxed) {
  const parts = [];

  (reasons || []).forEach((reason) => {
    if (reason.key === "craving" && reason.value) {
      parts.push(t("whyCraving", [reason.value.replace(/-/g, " ")]));
    } else if (reason.key === "pantry") {
      parts.push(reason.value === "1" ? t("whyPantryOne") : t("whyPantry", [reason.value]));
    } else if (reason.key === "favorite") {
      parts.push(t("whyFavorite"));
    } else if (reason.key === "custom") {
      parts.push(t("whyCustom"));
    }
  });

  // If a constraint had to be dropped, say so plainly rather than quietly
  // showing something that does not meet what was asked for.
  const RELAXED_LABELS = {
    equipment: "relaxedEquipment",
    time: "relaxedTime",
    fastest: "relaxedFastest",
    "no-cook": "relaxedNoCook",
    microwave: "relaxedMicrowave"
  };

  (relaxed || []).forEach((constraint) => {
    const key = RELAXED_LABELS[constraint];

    if (key) {
      parts.push(t(key));
    }
  });

  return parts.join(" · ");
}

function renderAlternative(entry, reasons, relaxed, position) {
  ui.altTitle.textContent = entry.title || "";
  ui.altKind.textContent = t(entry.kind === "quick" ? "kindQuick" : entry.kind === "custom" ? "kindCustom" : "kindRecipe");

  ui.altMeta.replaceChildren();
  addChip(ui.altMeta, formatTime(entry.totalMinutes), true);

  if (Number(entry.activeMinutes) && Number(entry.activeMinutes) < Number(entry.totalMinutes)) {
    addChip(ui.altMeta, t("activeEffort", [String(entry.activeMinutes)]));
  }

  if (entry.servings) {
    addChip(ui.altMeta, t("servings", [String(entry.servings)]));
  }

  if (entry.diet && entry.diet !== "omnivore") {
    addChip(ui.altMeta, t(`diet_${entry.diet}`));
  }

  (Array.isArray(entry.equipment) ? entry.equipment : []).forEach((item) => addChip(ui.altMeta, item));

  if (Array.isArray(entry.allergens) && entry.allergens.length > 0) {
    addChip(ui.altMeta, t("containsAllergens", [entry.allergens.join(", ")]));
  }

  const why = reasonText(reasons, relaxed);
  ui.altWhy.textContent = why;
  ui.altWhy.hidden = !why;

  ui.altDesc.textContent = entry.description || "";

  ui.altIngredients.replaceChildren();
  (Array.isArray(entry.ingredients) ? entry.ingredients : []).forEach((ingredient) => {
    const item = document.createElement("li");
    item.textContent = formatIngredient(ingredient);

    if (ingredient && ingredient.optional) {
      item.className = "optional";
      item.append(document.createTextNode(` — ${t("optionalIngredient")}`));
    }

    ui.altIngredients.appendChild(item);
  });

  ui.altSteps.replaceChildren();
  (Array.isArray(entry.steps) ? entry.steps : []).forEach((step) => {
    const item = document.createElement("li");
    item.textContent = step;
    ui.altSteps.appendChild(item);
  });

  const notes = [];
  if (entry.storage) {
    notes.push(entry.storage);
  }
  const swaps = (Array.isArray(entry.substitutions) ? entry.substitutions : [])
    .filter((swap) => swap && typeof swap.for === "string" && typeof swap.use === "string");
  if (swaps.length > 0) {
    notes.push(`${t("substitutionsLabel")}: ` + swaps.map((swap) => `${swap.for} → ${swap.use}`).join("; "));
  }
  ui.altNote.textContent = notes.join(" ");

  const isFavorite = state.favorites.includes(entry.id);
  ui.favAlt.setAttribute("aria-pressed", String(isFavorite));

  ui.chooseAlt.textContent = state.chosen ? t("alternativeChosenButton") : t("alternativeChooseButton");
  ui.chooseAlt.disabled = state.chosen;

  // Spoken, not abbreviated: "12 minutes", not "12 min". The unit comes from the
  // shared singular/plural pair so a one-minute entry — which a user can author
  // themselves — is not announced as "1 minutes".
  const spokenMinutes = Number(entry.totalMinutes) || 0;

  ui.altAnnounce.textContent = t("alternativeAnnounce", [
    entry.title || "",
    `${spokenMinutes} ${minuteUnit(spokenMinutes)}`,
    String(position.index + 1),
    String(position.count)
  ]);
}

/**
 * Count an alternative as viewed — but only once it is genuinely on screen.
 *
 * This is not bookkeeping pedantry. `recordAlternativeShown` does two things:
 * it increments `alternativesViewed`, and it pushes the id into the recently-
 * shown rotation. Recording something the user never saw therefore inflates a
 * statistic the product promises is an observed event, *and* penalises that
 * entry the next time they are interrupted — suppressing a suggestion that was
 * never made.
 */
function recordShown(entry) {
  if (!entry || state.recordedId === entry.id) {
    return;
  }

  state.recordedId = entry.id;
  send("recordAlternativeShown", { id: entry.id });
}

// Uncover an alternative that was prepared while something else was on top of
// it (the intent prompt). Only now has it actually been shown.
function revealAlternative() {
  if (!state.current) {
    return;
  }

  ui.altPanel.hidden = false;
  recordShown(state.current);
}

/**
 * Render the current alternative.
 *
 * `opts.silent` renders it without revealing or counting it — used to have the
 * card ready behind the intent prompt so revealing it costs no round trip.
 * `opts.focus` moves focus to the new title, for "show another".
 */
function showAlternative(options) {
  const opts = options || {};

  if (typeof FitShieldRecipes === "undefined") {
    return;
  }

  const selection = FitShieldRecipes.selectAlternative(state.info || { key: siteKey }, state.preferences, {
    filter: state.filter,
    rotation: state.rotation,
    intent: state.intent,
    seed: siteKey
  });

  if (!selection.entry) {
    ui.altPanel.hidden = true;
    if (!opts.silent) {
      ui.statusAnnounce.textContent = t("noAlternativeFound");
    }
    return;
  }

  state.current = selection.entry;
  // "Chosen" is per ENTRY, not per render. Resetting it unconditionally meant
  // choosing an alternative, rotating away, rotating back and choosing again
  // counted "alternatives you chose" twice for the same dish in a single
  // interruption.
  state.chosen = state.chosenIds.includes(selection.entry.id);
  ui.chosenNote.hidden = true;

  renderAlternative(selection.entry, selection.reasons, selection.relaxed, selection);

  if (opts.silent) {
    return;
  }

  ui.altPanel.hidden = false;
  recordShown(selection.entry);

  if (opts.focus) {
    ui.altTitle.setAttribute("tabindex", "-1");
    ui.altTitle.focus();
  }
}

// ---------------------------------------------------------------------------
// Pass chooser
// ---------------------------------------------------------------------------

const PASS_OPTIONS = [
  // Uses the user's own "Site open time" setting; its label is generated from
  // that number so it can never quote a duration the pass does not honour.
  { presetId: "siteDefault", minutesFromSettings: true, scopeKey: "passScopeSite" },
  { presetId: "site10", labelKey: "passTenMinutes", scopeKey: "passScopeSite" },
  { presetId: "site30", labelKey: "passThirtyMinutes", scopeKey: "passScopeSite" },
  { presetId: "tab", labelKey: "passUntilTabCloses", scopeKey: "passScopeSite" },
  { presetId: "all30", labelKey: "passAllThirtyMinutes", scopeKey: "passScopeAll" },
  { presetId: "allTomorrow", labelKey: "passAllUntilTomorrow", scopeKey: "passScopeAll" }
];

// The durations the fixed presets already offer, so the user's own setting is
// not listed twice when it happens to match one of them.
const FIXED_PASS_MINUTES = { site10: 10, site30: 30 };

function renderPassOptions() {
  ui.passOptions.replaceChildren();

  const configured = Number(state.context && state.context.passDurationMinutes) || 0;

  PASS_OPTIONS.filter((option) => {
    if (option.minutesFromSettings) {
      return configured > 0;
    }
    return FIXED_PASS_MINUTES[option.presetId] !== configured;
  }).forEach((option) => {
    const button = document.createElement("button");
    button.type = "button";

    const label = document.createElement("span");
    label.textContent = option.minutesFromSettings
      ? t(configured === 1 ? "passConfiguredMinute" : "passConfiguredMinutes", [String(configured)])
      : t(option.labelKey);

    const scope = document.createElement("span");
    scope.className = "scope";
    scope.textContent = t(option.scopeKey);

    button.append(label, scope);
    // The label element is handed over, not the button: writing textContent on
    // the button itself would collapse both spans into one string, so restoring
    // it after a preview or a failure would fuse the option and its scope into
    // "For 10 minutesThis site only".
    button.addEventListener("click", () => requestPass(option.presetId, button, label));
    ui.passOptions.appendChild(button);
  });
}

// Report an outcome next to the buttons it is about. Clearing first and setting
// on the next frame re-fires the alert even when the same sentence is written
// twice — pressing a second option after a failure has to say so again.
function setPassNote(message) {
  ui.passNote.textContent = "";
  ui.passNote.hidden = !message;

  if (message) {
    window.requestAnimationFrame(() => {
      ui.passNote.textContent = message;
    });
  }
}

// Fresh option buttons start enabled, so every render of them has to re-apply a
// pass limit that still stands: lock them and say why. A limit that has run out
// reads as none, and the note is cleared.
function renderPassChoices() {
  renderPassOptions();

  if (passLimitReason()) {
    Array.from(ui.passOptions.children).forEach((b) => { b.disabled = true; });
  }

  setPassNote(passLimitMessage());
}

function showPassChooser() {
  renderPassChoices();
  ui.passPanel.hidden = false;
  // A locked option cannot take focus; "Never mind" is then the way on.
  const first = passLimitReason() ? ui.passCancel : ui.passOptions.querySelector("button");
  if (first) {
    first.focus();
  }
}

// One decision mints one pass: while a grant is in flight every option and
// "Never mind" is locked, so a second option cannot request a second pass.
// The grant in flight, or null. Its `leaving` flag is set when the user walks away
// while the worker is still answering: history.back() and location.href are
// asynchronous, so the reply can arrive on a page that is still running, and it
// must not replace the exit they chose with the site they just left. The flag
// belongs to the grant, so a page restored from the back/forward cache starts
// clean while a reply from before the restore still goes nowhere.
let activeGrant = null;
// Set once the worker has granted a pass to this document. A back/forward restore
// after that is a new visit and owes its own pause.
let passGranted = false;

function abandonGrant() {
  if (activeGrant) {
    activeGrant.leaving = true;
  }
}

function setGrantControlsDisabled(disabled) {
  Array.from(ui.passOptions.children).forEach((b) => { b.disabled = disabled; });
  ui.passCancel.disabled = disabled;
}

async function requestPass(presetId, button, labelEl) {
  if (activeGrant) {
    return;
  }

  const grant = { leaving: false };
  activeGrant = grant;
  setGrantControlsDisabled(true);
  const original = labelEl.textContent;
  labelEl.textContent = t("passOpening");

  try {
    await grantPass(grant, presetId, button, labelEl, original);
  } finally {
    // A restore may already have reset the chooser, and a newer grant may own it.
    if (activeGrant === grant) {
      activeGrant = null;
      ui.passCancel.disabled = false;
    }
  }
}

async function grantPass(grant, presetId, button, labelEl, original) {

  if (isPreview) {
    // Preview mode grants nothing on purpose, so saying so belongs beside the
    // option that was just pressed. It used to go only to the screen-reader-only
    // #altAnnounce inside the ALTERNATIVE card, which is hidden entirely when a
    // preview is opened straight to the chooser — the press looked ignored.
    setPassNote(t("previewPassNote"));
    setGrantControlsDisabled(false);
    labelEl.textContent = original;
    return;
  }

  const response = await send("grantPass", { site: siteKey, presetId, intent: state.intent });

  // Recorded before anything else: the pass exists even if the user has left.
  if (response && response.ok) {
    passGranted = true;
  }

  // The user left while this was in flight: redirect nowhere. The controls are
  // still unlocked in case the navigation never happens and the page stays.
  if (grant.leaving) {
    if (activeGrant === grant) {
      setGrantControlsDisabled(false);
      labelEl.textContent = original;
    }
    return;
  }

  if (!response || !response.ok) {
    // A block page left open across a browser restart can be holding a token
    // the worker no longer recognises. The page is genuine and so is the
    // user's decision; it is only the address that went out of date. Asking
    // for the site again is the way forward — the browser redirects it into a
    // fresh block page, and Continue works from there. Without this the only
    // control that still did anything was Back.
    if (response && response.reason === "staleSurface") {
      const info = state.info || {};
      const again = info.home || (info.domain ? `https://${info.domain}/` : "");

      if (again) {
        window.location.href = again;
        return;
      }
    }

    // Refused by the opt-in pass limit (another tab used the last pass, or a
    // cooldown began). Adopt the worker's numbers, lock every option, say why
    // in the alert, and leave only "Never mind" working.
    if (response && (response.reason === "daily-limit" || response.reason === "cooldown")) {
      state.context = {
        ...(state.context || {}),
        passesLeftToday: response.passesLeftToday,
        nextPassAt: response.nextPassAt,
        passLimitReason: response.reason
      };
      labelEl.textContent = original;
      Array.from(ui.passOptions.children).forEach((b) => { b.disabled = true; });
      renderStaticText();
      renderPassLimit();
      setPassNote(passLimitMessage());
      schedulePassLimitRefresh();
      ui.passCancel.focus();
      return;
    }

    setGrantControlsDisabled(false);
    labelEl.textContent = original;
    setPassNote(t(response && response.reason === "staleSurface" ? "warningStaleHint" : "warningErrorHint"));
    return;
  }

  window.location.href = response.destination || "about:blank";
}

// ---------------------------------------------------------------------------
// Wiring
// ---------------------------------------------------------------------------

let leftRecorded = false;

ui.back.addEventListener("click", () => {
  abandonGrant();

  if (!leftRecorded) {
    leftRecorded = true;
    send("recordLeft", {});
  }

  // history.back() does nothing when the blocked page was the first navigation
  // in the tab, which would leave the user stuck on the block screen.
  const returned = window.history.length > 1;
  if (returned) {
    window.history.back();
    // If the navigation did not actually happen, fall through to a blank page.
    window.setTimeout(() => {
      if (!document.hidden) {
        window.location.href = "about:blank";
      }
    }, 400);
  } else {
    window.location.href = "about:blank";
  }
});

ui.continue.addEventListener("click", () => {
  if (!state.unlocked) {
    return;
  }

  showPassChooser();
});

ui.passCancel.addEventListener("click", () => {
  setPassNote("");
  ui.passPanel.hidden = true;

  // A real-order answer opened the chooser straight from the prompt, so the
  // prepared alternative was never uncovered. Declining must not leave only Back.
  if (state.intent === "legitimate" || state.intent === "someone-else") {
    revealAlternative();
  }

  // A locked Continue cannot take focus.
  (ui.continue.disabled ? ui.back : ui.continue).focus();
});

ui.anotherAlt.addEventListener("click", () => {
  if (state.current) {
    send("recordAlternativeDismissed", { id: state.current.id });
  }

  state.rotation += 1;
  showAlternative({ focus: true });
});

ui.chooseAlt.addEventListener("click", () => {
  if (!state.current || state.chosen) {
    return;
  }

  state.chosen = true;
  state.chosenIds.push(state.current.id);
  ui.chooseAlt.disabled = true;
  ui.chooseAlt.textContent = t("alternativeChosenButton");

  // "Chose" is an intention, not a completed meal. Confirming it was actually
  // made is a separate, optional action in the popup — the page says so rather
  // than implying anything happened.
  ui.chosenNote.textContent = t("alternativeChosenNote");
  ui.chosenNote.hidden = false;

  send("recordAlternativeSelected", { id: state.current.id });
});

// Favourites are shared by every open block page, so this page never writes back
// the copy it loaded with: each save re-reads the stored list and changes only
// the one id that was pressed. Saves run one at a time, so quick presses cannot
// overtake each other, and under a shared Web Lock where there is one, so two
// block pages cannot both read before either has written.
let favoriteQueue = Promise.resolve();
// id -> { wanted: the latest press, stored: what storage last confirmed }, held
// while a save for that id is still in flight.
const favoritePending = new Map();

function setFavorite(id, on) {
  const others = state.favorites.filter((item) => item !== id);
  state.favorites = on ? [...others, id] : others;
  state.preferences.alternativeFavorites = state.favorites;

  if (state.current) {
    ui.favAlt.setAttribute("aria-pressed", String(state.favorites.includes(state.current.id)));
  }
}

async function writeFavorite(id, wanted, entry) {
  const data = await chrome.storage.local.get("alternativeFavorites");
  const fresh = Array.isArray(data && data.alternativeFavorites) ? data.alternativeFavorites : [];
  const others = fresh.filter((item) => item !== id);
  // What a failed write must revert to: storage now, not this page's old copy.
  entry.stored = fresh.includes(id);
  // Newest 200, the cap the engine applies when it reads this list.
  const next = (wanted ? [...others, id] : others).slice(-200);
  await chrome.storage.local.set({ alternativeFavorites: next });
}

ui.favAlt.addEventListener("click", () => {
  if (!state.current) {
    return undefined;
  }

  const id = state.current.id;
  const wanted = !state.favorites.includes(id);

  if (isPreview) {
    setFavorite(id, wanted);
    return undefined;
  }

  const entry = favoritePending.get(id) || { stored: !wanted };
  entry.wanted = wanted;
  const press = (entry.press = {});
  favoritePending.set(id, entry);

  // A retry clears the previous failure message.
  if (ui.chosenNote.textContent === t("saveFailedNotice")) {
    ui.chosenNote.textContent = "";
    ui.chosenNote.hidden = true;
  }

  setFavorite(id, wanted);

  favoriteQueue = favoriteQueue.then(async () => {
    let failed = false;

    try {
      const save = () => writeFavorite(id, wanted, entry);
      await (globalThis.navigator && navigator.locks
        ? navigator.locks.request("fitshield-favorites", save)
        : save());
      entry.stored = wanted;
    } catch (error) {
      failed = true;
      console.error("FitShield: could not save favourite", error);
    }

    // A later press of the same star is still queued; it has the last word.
    if (entry.press !== press) {
      return;
    }

    favoritePending.delete(id);

    if (failed) {
      setFavorite(id, entry.stored);
      // Shown for the eye and spoken for a screen reader: the star alone
      // flicking back would explain neither.
      ui.chosenNote.textContent = t("saveFailedNotice");
      ui.chosenNote.hidden = false;
      ui.altAnnounce.textContent = t("saveFailedNotice");
    }
  });

  return favoriteQueue;
});

ui.intentSkip.addEventListener("click", () => {
  ui.intentPanel.hidden = true;
  revealAlternative();
  ui.back.focus();
});

// ---------------------------------------------------------------------------
// Counting an interruption exactly once per interruption
// ---------------------------------------------------------------------------

/**
 * Pressing reload on the block page is not a new interruption — but the worker
 * has no way to know that. The message arrives on the same tab, from the same
 * `sender.url`, and a reload creates a NEW documentId, so every one of the
 * worker's identifiers says "different document, count it". Hold F5 and
 * `interruptions` and the per-brand breakdown climb as fast as the page can
 * load, which is a statistic the product presents as an observed event.
 *
 * Only the page itself can tell the difference, and it needs two facts:
 *
 *   1. Is this document a re-run of one the user was already looking at?
 *      `PerformanceNavigationTiming.type` answers exactly that: "reload" and
 *      "back_forward" are re-runs, "navigate" is a genuinely new arrival.
 *   2. Has this tab already counted an interruption for this site?
 *      `sessionStorage` is scoped to the tab and survives a reload, so it can
 *      carry that across the re-run. Nothing here leaves the tab, and it dies
 *      with it.
 *
 * BOTH are required, and each one alone is wrong:
 *
 *   - The marker alone would suppress a GENUINE second interruption. Leaving
 *     the block page and coming back to the same site an hour later is a real
 *     new interruption, and the marker is still sitting in the tab.
 *   - The navigation type alone would suppress a genuine FIRST one. Turning
 *     blocking on while a delivery site is already open and hitting reload is
 *     a very ordinary way to meet the block page for the first time, and that
 *     navigation is a "reload".
 *
 * Together they say precisely what is meant: skip the recording only when this
 * document is a re-run AND this tab has already counted this site. Every
 * failure mode of the two APIs (private mode, disabled storage, an engine
 * without navigation timing) falls through to recording, because under-counting
 * a real interruption is a worse lie than the duplicate this removes.
 */
const INTERRUPTION_MARKER = `fitshield:counted:${siteKey}`;

function isRerunOfSameDocument() {
  try {
    const [entry] = performance.getEntriesByType("navigation");
    return !!entry && (entry.type === "reload" || entry.type === "back_forward");
  } catch (error) {
    return false;
  }
}

function tabAlreadyCountedThisSite() {
  try {
    return sessionStorage.getItem(INTERRUPTION_MARKER) !== null;
  } catch (error) {
    return false;
  }
}

function markTabCountedThisSite() {
  try {
    sessionStorage.setItem(INTERRUPTION_MARKER, String(Date.now()));
  } catch (error) {
    // Private mode, partitioned storage, or a quota error. Counting one extra
    // interruption is a far smaller harm than throwing on the block page.
  }
}

// ---------------------------------------------------------------------------
// Boot
// ---------------------------------------------------------------------------

async function fallbackTimerSeconds() {
  const engine = typeof FitShieldCore !== "undefined" ? FitShieldCore : null;
  const longest = engine && Number(engine.MAX_TIMER_SECONDS) > 0 ? Number(engine.MAX_TIMER_SECONDS) : 900;

  try {
    const { timerSeconds } = await chrome.storage.local.get(["timerSeconds"]);

    if (timerSeconds === undefined || timerSeconds === null) {
      // Never configured: the engine's default applies.
      return engine && Number(engine.DEFAULT_TIMER_SECONDS) > 0 ? Number(engine.DEFAULT_TIMER_SECONDS) : 60;
    }

    const value = engine && typeof engine.normalizeTimerSeconds === "function"
      ? engine.normalizeTimerSeconds(timerSeconds)
      : Number(timerSeconds);

    return Number.isFinite(value) && value > 0 ? value : longest;
  } catch (error) {
    return longest;
  }
}

// The browser's own Back button leaves without pressing ours.
if (typeof window.addEventListener === "function") window.addEventListener("pagehide", abandonGrant);

// A block page restored from the back/forward cache keeps its old DOM, which
// can be frozen mid-grant ("Opening…", every option disabled). Start the
// chooser over rather than leave controls that do nothing. One restored after a
// pass was granted is different: its countdown is spent, so it starts again.
if (typeof window.addEventListener === "function") window.addEventListener("pageshow", (event) => {
  if (!event || !event.persisted) {
    return;
  }

  activeGrant = null;
  ui.passCancel.disabled = false;

  if (passGranted) {
    // Nothing is pressable while the reload is on its way.
    state.unlocked = false;
    ui.continue.disabled = true;
    ui.passPanel.hidden = true;
    if (typeof window.location.reload === "function") {
      window.location.reload();
    }
    return;
  }

  if (!ui.passPanel.hidden) {
    renderPassChoices();
  }
});

const CONTEXT_DEADLINE_MS = 3000;

async function initialize() {
  try {
    const { theme, themeMode } = await chrome.storage.local.get(["theme", "themeMode"]);
    const palette = resolvePalette(theme, themeMode);
    applyTheme(palette.theme, { light: palette.light });
  } catch (error) {
    applyTheme(null, { light: false });
  }

  // A worker that hangs (rather than rejecting) takes the same road as one that
  // fails: the fallback pause, never a blank page.
  const context = await Promise.race([
    send("getBlockContext", { site: siteKey }),
    new Promise((resolve) => { window.setTimeout(() => resolve(null), CONTEXT_DEADLINE_MS); })
  ]);

  if (context && context.ok) {
    state.context = context;
    state.info = context.site;
    state.preferences = context.preferences || {};
    state.favorites = Array.isArray(state.preferences.alternativeFavorites)
      ? state.preferences.alternativeFavorites.slice()
      : [];
    // Fail closed, as Android's pauseSeconds(): a value that is not a finite
    // number >= 0 (or is absent or zero) means the default pause, never no pause.
    const given = context.timerSeconds;
    const parsed = given === null || given === undefined || given === "" ? NaN : Number(given);
    state.secondsLeft = Number.isFinite(parsed) && parsed > 0 ? parsed : 60;
    state.totalSeconds = state.secondsLeft;
  } else {
    // The worker did not answer. The countdown is the product, so fail toward
    // MORE friction, never less: use the stored value, or the longest the
    // settings allow when even storage cannot be read.
    state.secondsLeft = await fallbackTimerSeconds();
    state.totalSeconds = state.secondsLeft;
  }

  renderStaticText();
  renderRepeatNote();
  renderPassLimit();
  schedulePassLimitRefresh();
  renderTimer();
  startTimer();

  // Counted once per interruption, and never in preview mode. The brand
  // breakdown is the same event seen from the other side, so it is gated on the
  // same decision — a reload inflated both counters identically.
  if (!(isRerunOfSameDocument() && tabAlreadyCountedThisSite())) {
    markTabCountedThisSite();
    send("recordInterruption", {});

    if (state.info) {
      send("recordBlockedBrand", {
        meta: {
          domain: state.info.domain || "",
          category: state.info.category || "",
          countries: Array.isArray(state.info.countries) ? state.info.countries : []
        }
      });
    }
  }

  // Alternatives are non-blocking: the countdown and the exits work regardless
  // of whether the catalog loads.
  try {
    await FitShieldRecipes.loadCatalog();
    renderFilters();

    if (state.context && state.context.askIntent) {
      renderIntentOptions();
      ui.intentPanel.hidden = false;
      // Prepared, not shown: whichever way the prompt is answered, the card is
      // ready instantly, and nothing is counted for an answer that never
      // reveals it ("bored", "ordering for someone else").
      ui.altPanel.hidden = true;
      showAlternative({ silent: true });
    } else {
      showAlternative({});
    }
  } catch (error) {
    console.error("FitShield: could not load alternatives", error);
    ui.altPanel.hidden = true;
  }
}

if (typeof FitShieldI18n !== "undefined" && FitShieldI18n.onChange) {
  FitShieldI18n.onChange(() => {
    renderStaticText();
    renderRepeatNote();
    renderFilters();
    renderIntentOptions();

    // Re-render in the new language without changing what is on screen: a
    // hidden card stays hidden (the user answered "bored", or has not answered
    // the intent prompt yet), and a visible one is not counted a second time.
    if (state.current) {
      showAlternative({ silent: ui.altPanel.hidden });
    }
  });
}

const i18nReady =
  typeof FitShieldI18n !== "undefined" && FitShieldI18n.ready ? FitShieldI18n.ready : Promise.resolve();

i18nReady.then(initialize);
