// First-run onboarding wizard. Choices are saved to chrome.storage.local (through
// the worker, see writeSettings); nothing leaves the device.

const THEME_PRESETS = {
  dark: { bg: "#0f141b", panel: "#1a212b", border: "#2c3644", text: "#edf2f7", muted: "#a9b4c2", accent: "#7ef0a8" },
  light: { bg: "#f2f2ee", panel: "#fffdf7", border: "#161616", text: "#161616", muted: "#55524c", accent: "#22b14c" }
};

const t = (key, subs) =>
  (typeof FitShieldI18n !== "undefined" ? FitShieldI18n.t(key, subs) : key);

/**
 * The reason an import failed, in the user's language where possible.
 *
 * backup.js writes an actionable sentence for every rejection — "that backup was
 * written by a newer version of FitShield", "that file is empty", "that file
 * isn't valid JSON". The wizard used to discard all of them and print one
 * generic "That file isn't a valid FitShield backup.", which is wrong for a
 * backup that is perfectly valid and simply newer than this build.
 */
function backupErrorMessage(error) {
  if (error && error.i18nKey) {
    const localized = t(error.i18nKey, error.i18nSubs);

    if (localized !== error.i18nKey) {
      return localized;
    }
  }

  const message = error && typeof error.message === "string" ? error.message.trim() : "";
  return message || t("importErrorNotice");
}

function resolveMode(mode) {
  if (mode === "system") {
    return (window.matchMedia && window.matchMedia("(prefers-color-scheme: light)").matches) ? "light" : "dark";
  }
  return mode === "light" ? "light" : "dark";
}

function applyTheme(mode) {
  const preset = THEME_PRESETS[resolveMode(mode)];
  const root = document.documentElement;
  Object.entries(preset).forEach(([key, value]) => root.style.setProperty(`--${key}`, value));
  // Picks the light or dark accent cards, and the browser's own form chrome.
  root.style.colorScheme = resolveMode(mode);
}

// A rejected write must not leave the wizard showing a choice that storage does
// not hold: the caller reverts, and this says so in the status line.
const SAVE_FAILED_NOTICE = "Could not save that change. Showing what is stored.";
let saveNoticeFlip = false;

// notConfirmed: the write started and may still finish.
const SAVE_NOT_CONFIRMED_NOTICE = "That change wasn't confirmed. Check your list before trying again.";

function announceSaveFailure(reason) {
  const note = document.getElementById("saveNotice");

  if (!note) {
    return;
  }

  const key = reason === "notConfirmed" ? "saveNotConfirmed" : "saveFailedNotice";
  const fallback = reason === "notConfirmed" ? SAVE_NOT_CONFIRMED_NOTICE : SAVE_FAILED_NOTICE;
  const translated = t(key);
  const message = translated && translated !== key ? translated : fallback;
  // Alternate a trailing no-break space so a repeated failure is announced again.
  saveNoticeFlip = !saveNoticeFlip;
  note.textContent = saveNoticeFlip ? message : message + "\u00a0";
}

// Through the worker, so the write is ordered with its own. Written directly
// only when no worker takes the request, as preferences.js does.
async function writeSettings(settings) {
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
  if (!(reply && Array.isArray(reply.saved))) {
    await chrome.storage.local.set(settings);
  }
}

async function setTheme(mode) {
  const preset = THEME_PRESETS[resolveMode(mode)];
  try {
    // Picking colours keeps a stored corner radius and popup width.
    const stored = (await chrome.storage.local.get(["theme"])).theme || {};
    const theme = { ...preset, radius: stored.radius ?? 8, popupWidth: stored.popupWidth ?? 516 };
    await writeSettings({ theme, themeMode: mode });
  } catch (error) {
    console.error("Failed to save the theme:", error);
    announceSaveFailure(error.reason);
    return false;
  }

  applyTheme(mode);
  return true;
}

// --- Language step ---

const languageSelect = document.getElementById("languageSelect");

function populateLanguages() {
  const options = (typeof FITSHIELD_LANGUAGE_OPTIONS !== "undefined") ? FITSHIELD_LANGUAGE_OPTIONS : [];
  const current = (typeof FitShieldI18n !== "undefined" && FitShieldI18n.getLanguage) ? FitShieldI18n.getLanguage() : "";

  languageSelect.replaceChildren();

  options.forEach((option) => {
    const el = document.createElement("option");
    el.value = option.value;
    const label = t(option.labelKey);
    const native = option.native || t(option.nativeKey);
    el.textContent = option.value === "" ? label : `${native} — ${label}`;
    if (option.value === current) {
      el.selected = true;
    }
    languageSelect.appendChild(el);
  });
}

languageSelect.addEventListener("change", async () => {
  if (typeof FitShieldI18n !== "undefined" && FitShieldI18n.setLanguage) {
    try {
      await FitShieldI18n.setLanguage(languageSelect.value, { persist: true });
    } catch (error) {
      // Not saved: i18n.js has restored the previous language; match the select to it.
      announceSaveFailure();
      populateLanguages();
    }
  }
});

// --- Theme step ---

const themeButtons = Array.from(document.querySelectorAll("[data-theme-mode]"));

function setActiveThemeButton(mode) {
  themeButtons.forEach((button) => {
    const on = button.dataset.themeMode === mode;
    button.classList.toggle("active", on);
    button.setAttribute("aria-pressed", on ? "true" : "false");
  });
}

async function loadThemeMode() {
  const { themeMode } = await chrome.storage.local.get(["themeMode"]);
  const mode = ["system", "light", "dark"].includes(themeMode) ? themeMode : "dark";
  setActiveThemeButton(mode);
  applyTheme(mode);
}

themeButtons.forEach((button) => {
  button.addEventListener("click", async () => {
    setActiveThemeButton(button.dataset.themeMode);

    if (await setTheme(button.dataset.themeMode)) {
      setActiveThemeButton(button.dataset.themeMode);
      return;
    }

    // Not saved: show what is stored, not what an earlier click left on screen.
    try {
      await loadThemeMode();
    } catch (error) {
      console.error("Failed to read the theme:", error);
    }
  });
});

// --- The three questions (steps 3, 4, 5) ---
//
// Onboarding asks the minimum needed to be useful on the first blocked page.
// Countries, categories, individual sites, the kitchen, and custom alternatives
// are all reachable from settings afterwards and are deliberately not asked
// about here.

const core = typeof FitShieldCore !== "undefined" ? FitShieldCore : null;

// Each answer is a plain settings write, so nothing here is a mode the user has
// to escape later.
const QUESTIONS = [
  {
    container: "interruptChoices",
    key: "interrupt",
    options: [
      { value: "both", labelKey: "onboardingInterruptBoth", settings: { deliverySitesEnabled: true, fastFoodSitesEnabled: true } },
      { value: "delivery", labelKey: "onboardingInterruptDelivery", settings: { deliverySitesEnabled: true, fastFoodSitesEnabled: false } },
      { value: "fastFood", labelKey: "onboardingInterruptFastFood", settings: { deliverySitesEnabled: false, fastFoodSitesEnabled: true } },
      { value: "manual", labelKey: "onboardingInterruptManual", settings: { deliverySitesEnabled: false, fastFoodSitesEnabled: false } }
    ]
  },
  {
    container: "whenChoices",
    key: "when",
    options: [
      { value: "always", labelKey: "schedulePresetAlways", preset: "always" },
      { value: "evenings", labelKey: "schedulePresetEvenings", preset: "evenings" },
      { value: "lateNight", labelKey: "schedulePresetLateNight", preset: "lateNight" },
      { value: "workdayLunch", labelKey: "schedulePresetWorkdayLunch", preset: "workdayLunch" }
    ]
  },
  {
    container: "frictionChoices",
    key: "friction",
    options: [
      { value: "light", labelKey: "frictionLight", friction: "light" },
      { value: "standard", labelKey: "frictionStandard", friction: "standard" },
      { value: "strict", labelKey: "frictionStrict", friction: "strict" }
    ]
  }
];

const answers = { interrupt: "both", when: "always", friction: "standard" };

function describeOption(option) {
  if (option.friction && core) {
    const values = core.FRICTION_PROFILES[option.friction];
    return t("frictionSummary", [String(values.timerSeconds), String(values.passDurationMinutes)]);
  }

  return "";
}

async function applyOption(question, option) {
  try {
    await writeOption(option);
  } catch (error) {
    console.error("Failed to save the answer:", error);
    announceSaveFailure(error.reason);
    // Show what is stored: an earlier click may have been saved since this one.
    try {
      await loadAnswers();
    } catch (readError) {
      console.error("Failed to read the answers:", readError);
      renderQuestions();
    }
    return;
  }

  answers[question.key] = option.value;
  renderQuestions();
}

async function writeOption(option) {
  if (option.settings) {
    await writeSettings(option.settings);
  }

  if (option.preset && core) {
    const schedule = core.schedulePresetValues(option.preset);
    const single = schedule.windows.length === 1 ? schedule.windows[0] : null;

    await writeSettings({
      schedule,
      // Keep the three flat keys in step so the popup's simple controls agree.
      scheduleEnabled: schedule.mode === "windows",
      scheduleStart: single ? single.start : "18:00",
      scheduleEnd: single ? single.end : "23:00"
    });
  }

  if (option.friction && core) {
    await writeSettings(core.frictionProfileValues(option.friction));
  }
}

function renderQuestions() {
  QUESTIONS.forEach((question) => {
    const container = document.getElementById(question.container);

    if (!container) {
      return;
    }

    // Each pick rebuilds the answers, which took focus with them to the page
    // body. Put it back on the same answer for keyboard and screen-reader users.
    const active = document.activeElement;
    const refocus = active && active !== container && typeof container.contains === "function" &&
      container.contains(active) && active.dataset ? active.dataset.value : undefined;

    container.replaceChildren();

    question.options.forEach((option) => {
      const button = document.createElement("button");
      button.type = "button";
      button.dataset.value = String(option.value);
      button.setAttribute("aria-pressed", String(answers[question.key] === option.value));

      const label = document.createElement("span");
      label.textContent = t(option.labelKey);
      button.appendChild(label);

      const sub = describeOption(option);
      if (sub) {
        const subEl = document.createElement("span");
        subEl.className = "sub";
        subEl.textContent = sub;
        button.appendChild(subEl);
      }

      button.addEventListener("click", () => applyOption(question, option));
      container.appendChild(button);

      if (refocus !== undefined && refocus === String(option.value)) {
        button.focus();
      }
    });
  });
}

// Reflect whatever is already stored (a re-run, or a restored backup) so the
// wizard never claims a choice the profile does not actually have.
// Which preset, if any, still describes the stored friction values. The stored
// `frictionProfile` id is a cache and can be stale — the popup's timer slider
// writes timerSeconds without touching it — so the wizard derives the answer
// from the numbers instead of claiming a preset the profile no longer matches.
// The field list comes from the preset itself, so it cannot drift.
function frictionProfileFor(values) {
  if (!core) {
    return "standard";
  }

  const keys = Object.keys(core.frictionProfileValues("standard")).filter((key) => key !== "frictionProfile");

  return (
    core.FRICTION_PROFILE_IDS.find((id) => {
      const preset = core.frictionProfileValues(id);
      return keys.every((key) => preset[key] === values[key]);
    }) || "custom"
  );
}

async function loadAnswers() {
  const state = await chrome.storage.local.get([
    "deliverySitesEnabled",
    "fastFoodSitesEnabled",
    "schedule",
    "frictionProfile",
    "timerSeconds",
    "passDurationMinutes",
    "askIntent",
    "repeatFrictionEnabled",
    "repeatExtraSeconds"
  ]);

  const delivery = state.deliverySitesEnabled !== false;
  const fastFood = state.fastFoodSitesEnabled !== false;
  answers.interrupt = delivery && fastFood ? "both" : delivery ? "delivery" : fastFood ? "fastFood" : "manual";

  if (core) {
    const schedule = core.normalizeSchedule(state.schedule);
    const match = core.SCHEDULE_PRESET_IDS.find((id) => {
      const preset = core.normalizeSchedule(core.schedulePresetValues(id));
      return preset.mode === schedule.mode && JSON.stringify(preset.windows) === JSON.stringify(schedule.windows);
    });
    // A schedule no preset describes presses no chip, as for friction below.
    answers.when = match || (schedule.mode === "always" ? "always" : "custom");
  }

  // "custom" is a real answer here: no chip is highlighted, which is honest,
  // rather than highlighting "Standard" over values that are not standard.
  answers.friction = core ? frictionProfileFor(core.readSettings(state)) : "standard";

  renderQuestions();
}

// --- Preview (step 6) ---

const previewButton = document.getElementById("previewButton");

if (previewButton) {
  previewButton.addEventListener("click", () => {
    // The real block page against a real brand, with ?preview=1 so nothing is
    // recorded and no site is unblocked.
    const url = new URL(chrome.runtime.getURL("warning.html"));
    url.searchParams.set("site", "delivery-doordash-com");
    url.searchParams.set("preview", "1");
    window.open(url.toString(), "_blank", "noopener");
  });
}

// --- Import step ---

const importButton = document.getElementById("importButton");
const importInput = document.getElementById("importInput");
const importNotice = document.getElementById("importNotice");

importButton.addEventListener("click", () => importInput.click());

importInput.addEventListener("change", async () => {
  const file = importInput.files && importInput.files[0];

  if (!file) {
    return;
  }

  // Refuse an oversized file before reading it into memory.
  const maxBytes = typeof FitShieldBackup !== "undefined" ? FitShieldBackup.MAX_BYTES : 0;

  if (maxBytes && typeof file.size === "number" && file.size > maxBytes) {
    const limitKb = maxBytes / 1024;
    // Rounded up, so a file over the limit never reads as being at it.
    const actualKb = Math.ceil(file.size / 1024);
    const tooLarge = t("backupErrorTooLarge", [String(actualKb), String(limitKb)]);
    importNotice.textContent = tooLarge && tooLarge !== "backupErrorTooLarge"
      ? tooLarge
      : `That file is too large to be a FitShield backup (${actualKb} KB; the limit is ${limitKb} KB).`;
    importInput.value = "";
    return;
  }

  if (importPassphraseForm) importPassphraseForm.close();

  try {
    const text = await file.text();

    if (importPassphraseForm && FitShieldBackup.isEncrypted(text)) {
      // The text waits in the shared form (never the passphrase) while it is open.
      importNotice.textContent = "";
      importPassphraseForm.open(text);
      importInput.value = "";
      return;
    }

    await runImport(text);
  } catch (error) {
    console.error("Failed to import settings:", error);
    importNotice.textContent = backupErrorMessage(error);
    importInput.value = "";
    return;
  }

  importInput.value = "";
  await refreshAfterImport();
});

// The import is done. A failure refreshing the controls must not undo that.
async function refreshAfterImport() {
  try {
    await refreshWizardControls();
  } catch (error) {
    console.error("Imported, but the wizard could not refresh:", error);
  }
}

async function runImport(text, passphrase, cancelled) {
  // Decrypt first; a cancel during decryption must stop before anything is written.
  const plain = passphrase ? await FitShieldBackup.decryptEnvelope(text, passphrase) : text;
  if (cancelled && cancelled()) return;
  // English fallbacks, so a catalog that predates a key never shows the identifier.
  const say = (key, fallback) => (t(key) === key ? fallback : t(key));
  // Nothing usable in the file: write nothing (a write would still clear passes) and say so.
  const settings = FitShieldBackup.normalizeImported(FitShieldBackup.parseBackup(plain));
  if (!FitShieldBackup.restoredCount(settings)) {
    importNotice.textContent = say("importNothingRestored", "Nothing in this file could be restored, so your current settings were not changed.");
    return;
  }
  let result;
  try {
    result = await FitShieldBackup.requestImport(plain);
  } catch (error) {
    if (error.reason !== "notConfirmed") throw error;
    // The write may still land: say so; the caller reloads what is stored.
    importNotice.textContent = say("saveNotConfirmed", SAVE_NOT_CONFIRMED_NOTICE);
    return;
  }
  const { count, notCarried, trimmed = [] } = result;
  // `theme` is Android's text form; the `legacy.` keys mean entries were saved but are
  // not used; any other key held a value of the wrong kind.
  const notes = [t("importSuccessNotice", [String(count)])];
  const others = notCarried.filter((key) => key !== "legacy.customSites" && key !== "legacy.customAlternatives");
  if (others.length) {
    notes.push(others.every((key) => key === "theme" || key === "themeColors")
      ? say("importNotCarriedTheme", "Your theme colors couldn\u2019t be carried over.")
      : say("importNotCarriedDamaged", "Some settings in this file were damaged, so your current ones were kept for those."));
  }
  if (trimmed.length) {
    notes.push(say("importNotCarriedEntries", "Some entries in this file weren't carried over."));
  }
  if (notCarried.includes("legacy.customSites")) {
    // `settings` is the same validated file that was just imported.
    const parked = String(settings.legacy.customSites.length);
    const sites = t("importNotCarriedSites", [parked]);
    notes.push(sites === "importNotCarriedSites"
      ? `Custom sites from this file that were saved but aren't blocked: ${parked}.`
      : sites);
    // The limit is named only when the file held more usable sites than FitShield blocks.
    const usable = new Set((settings.customSites || []).map((site) => site.domain));
    settings.legacy.customSites.forEach((entry) => {
      const { domain } = FitShieldCore.parseCustomDomain(typeof entry === "string" ? entry : entry && entry.domain);
      if (domain) usable.add(domain);
    });
    if (usable.size > FitShieldCore.MAX_CUSTOM_SITES) {
      notes.push(say("importNotCarriedSitesLimit", "FitShield blocks at most 500 custom sites."));
    }
  }
  if (notCarried.includes("legacy.customAlternatives")) {
    const parked = String(settings.legacy.customAlternatives.length);
    const alternatives = t("importNotCarriedAlternatives", [parked]);
    notes.push(alternatives === "importNotCarriedAlternatives"
      ? `Custom alternatives from this file that were saved but aren't shown: ${parked}. FitShield shows at most 60.`
      : alternatives);
  }
  importNotice.textContent = notes.join(" ");
}

const importPassphraseForm = typeof FitShieldBackupPassphrase !== "undefined"
  ? FitShieldBackupPassphrase.initImport({
    t,
    submit: async (text, passphrase, cancelled) => {
      await runImport(text, passphrase, cancelled);
      if (cancelled && cancelled()) return;
      await refreshAfterImport();
    },
    errorMessage: backupErrorMessage,
    report: (message) => { importNotice.textContent = message; },
    afterCancel: () => { importNotice.textContent = ""; importButton.focus(); }
  })
  : null;
if (typeof FitShieldBackupPassphrase !== "undefined") FitShieldBackupPassphrase.labelFields(t);

// Reflect stored values in the wizard controls.
async function refreshWizardControls() {
  populateLanguages();
  await loadThemeMode();
  await loadAnswers();
}

// A wizard restored from the back/forward cache keeps the DOM it was frozen
// with. Re-read storage and drop a stale import notice.
if (typeof window.addEventListener === "function") window.addEventListener("pageshow", (event) => {
  if (!event || !event.persisted) {
    return;
  }

  importNotice.textContent = "";
  if (importPassphraseForm) importPassphraseForm.close();
  refreshWizardControls().catch((error) => console.error("Failed to refresh the wizard:", error));
});

// --- Wizard navigation ---

const steps = Array.from(document.querySelectorAll(".step"));
const totalSteps = steps.length;
const dots = document.getElementById("dots");
const backButton = document.getElementById("back");
const nextButton = document.getElementById("next");
const stepLabel = document.getElementById("stepLabel");
let currentStep = 1;

steps.forEach(() => {
  const dot = document.createElement("div");
  dot.className = "dot";
  dots.appendChild(dot);
});
const dotEls = Array.from(dots.children);

function render() {
  steps.forEach((step) => step.classList.toggle("active", Number(step.dataset.step) === currentStep));
  dotEls.forEach((dot, index) => dot.classList.toggle("active", index < currentStep));
  backButton.disabled = currentStep === 1;
  nextButton.textContent = currentStep === totalSteps ? t("welcomeFinish") : t("welcomeNext");
  stepLabel.textContent = t("welcomeStepLabel", [String(currentStep), String(totalSteps)]);
}

// Re-render the dynamic strings and re-translate the language list when the
// language changes mid-onboarding (the static data-i18n text is handled by
// i18n.js itself).
if (typeof FitShieldI18n !== "undefined" && FitShieldI18n.onChange) {
  FitShieldI18n.onChange(() => {
    populateLanguages();
    renderQuestions();
    render();
  });
}

backButton.addEventListener("click", () => {
  if (currentStep > 1) {
    currentStep -= 1;
    render();
  }
});

nextButton.addEventListener("click", () => {
  if (currentStep < totalSteps) {
    currentStep += 1;
    render();
  } else {
    window.location.href = chrome.runtime.getURL("settings.html");
  }
});

const i18nReady = (typeof FitShieldI18n !== "undefined" && FitShieldI18n.ready)
  ? FitShieldI18n.ready
  : Promise.resolve();

// Shown when stored settings cannot be read: the wizard still renders with its
// defaults, and says so rather than presenting defaults as the user's choices.
const LOAD_FAILED_NOTICE = "Could not read your saved settings. Showing defaults.";

function announceLoadFailure() {
  const note = document.getElementById("saveNotice");
  if (!note) {
    return;
  }
  const translated = t("welcomeLoadFailedNotice");
  note.textContent = translated && translated !== "welcomeLoadFailedNotice" ? translated : LOAD_FAILED_NOTICE;
}

async function init() {
  let failed = false;
  try {
    await i18nReady;
  } catch (error) {
    failed = true;
  }
  try {
    await loadThemeMode();
  } catch (error) {
    failed = true;
    console.error("Failed to load theme:", error);
    setActiveThemeButton("dark");
    try { applyTheme("dark"); } catch (e) { /* default palette */ }
  }
  try {
    populateLanguages();
  } catch (error) {
    failed = true;
  }
  try {
    await loadAnswers();
  } catch (error) {
    failed = true;
    console.error("Failed to load answers:", error);
    try { renderQuestions(); } catch (e) { /* static markup remains */ }
  }
  render();
  if (failed) {
    announceLoadFailure();
  }
}

init().catch((error) => console.error("welcome init failed:", error));
