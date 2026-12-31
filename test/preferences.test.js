"use strict";
/**
 * Settings preference surfaces: kitchen, custom alternatives, friction,
 * schedule, recap, preview, and problem reporting.
 *
 * Two halves:
 *   - the PURE contracts these surfaces depend on (validation, redaction,
 *     schedule mirroring), asserted directly against fitshield-core;
 *   - a MARKUP audit of settings.html, asserting the accessibility properties
 *     that are structural rather than visual — every control has a name, every
 *     group is labelled, status regions are live, and no section relies on
 *     colour alone.
 */

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");

const core = require("../extension/fitshield-core.js");

const EXT = path.join(__dirname, "..", "extension");
const settingsHtml = fs.readFileSync(path.join(EXT, "settings.html"), "utf8");
const preferencesJs = fs.readFileSync(path.join(EXT, "preferences.js"), "utf8");
const welcomeJs = fs.readFileSync(path.join(EXT, "welcome.js"), "utf8");

// ---------------------------------------------------------------------------
// Custom alternatives
// ---------------------------------------------------------------------------

test("a valid custom alternative is accepted and normalized", () => {
  const result = core.sanitizeCustomAlternative({
    name: "Emergency eggs",
    description: "Two eggs, done.",
    ingredients: ["2 eggs", "1 slice bread"],
    steps: ["Fry the eggs.", "Toast the bread."],
    totalMinutes: 6,
    diet: "vegetarian",
    equipment: ["stove"],
    cravings: ["breakfast"]
  });

  assert.equal(result.ok, true);
  assert.equal(result.value.title, "Emergency eggs");
  assert.equal(result.value.kind, "custom");
  assert.equal(result.value.totalMinutes, 6);
  assert.deepEqual(result.value.steps, ["Fry the eggs.", "Toast the bread."]);
  assert.deepEqual(result.value.equipment, ["stove"]);
  assert.equal(result.value.diet, "vegetarian");
});

test("an alternative with no name or no steps is refused with a named reason", () => {
  const noName = core.sanitizeCustomAlternative({ steps: ["Do it."] });
  assert.equal(noName.ok, false);
  assert.ok(noName.errors.includes("nameRequired"));

  const noSteps = core.sanitizeCustomAlternative({ name: "Thing" });
  assert.equal(noSteps.ok, false);
  assert.ok(noSteps.errors.includes("stepsRequired"));

  // Nothing partial is returned for the caller to accidentally store.
  assert.equal(noName.value, null);
  assert.equal(noSteps.value, null);
});

test("only fields FitShield understands survive — a payload cannot smuggle keys in", () => {
  const result = core.sanitizeCustomAlternative({
    name: "Thing",
    steps: ["Do it."],
    evilKey: "payload",
    onclick: "alert(1)",
    __proto__: { polluted: true }
  });

  assert.equal({}.polluted, undefined);
  assert.equal(result.value.evilKey, undefined);
  assert.equal(result.value.onclick, undefined);
});

test("markup in a user's own alternative is stored as inert text", () => {
  const result = core.sanitizeCustomAlternative({
    name: '<img src=x onerror="alert(1)">',
    steps: ['<script>alert(1)</script>']
  });

  assert.equal(result.ok, true);
  // It is kept as TEXT. Safety comes from the renderer only ever using
  // textContent — asserted separately below — not from stripping characters,
  // which would silently mangle legitimate names.
  assert.equal(typeof result.value.title, "string");
  assert.ok(result.value.title.length > 0);
});

test("control characters and runaway lengths are trimmed", () => {
  const result = core.sanitizeCustomAlternative({
    name: `Egg\u0000 toast   ${"x".repeat(500)}`,
    steps: ["a".repeat(1000)],
    ingredients: Array.from({ length: 100 }, (_, i) => `item ${i}`),
    totalMinutes: 999999
  });

  assert.ok(result.value.title.length <= core.CUSTOM_LIMITS.name);
  assert.ok(!/[\u0000-\u001f]/.test(result.value.title));
  assert.ok(result.value.steps[0].length <= core.CUSTOM_LIMITS.step);
  assert.ok(result.value.ingredients.length <= core.CUSTOM_LIMITS.ingredients);
  assert.ok(result.value.totalMinutes <= 24 * 60);
});

test("the number of custom alternatives is bounded", () => {
  const many = Array.from({ length: 500 }, (_, i) => ({ name: `Thing ${i}`, steps: ["Do it."] }));
  const normalized = core.normalizeCustomAlternatives(many);

  assert.ok(normalized.length <= core.CUSTOM_LIMITS.total, `stored ${normalized.length}`);
});

test("editing keeps the same id so a favourite does not detach", () => {
  const created = core.sanitizeCustomAlternative({ name: "Thing", steps: ["Do it."] }).value;
  const edited = core.sanitizeCustomAlternative({ id: created.id, name: "Thing v2", steps: ["Do it better."] }).value;

  assert.equal(edited.id, created.id);
  assert.equal(edited.title, "Thing v2");
});

// ---------------------------------------------------------------------------
// Problem reports
// ---------------------------------------------------------------------------

test("a report subject is reduced to a bare hostname", () => {
  assert.equal(core.redactReportSubject("https://www.doordash.com/store/123"), "doordash.com");
  assert.equal(core.redactReportSubject("doordash.com"), "doordash.com");
  assert.equal(core.redactReportSubject("HTTPS://WWW.DoorDash.COM/"), "doordash.com");
});

test("a report never carries a query string, path, fragment, or credentials", () => {
  const hostile =
    "https://user:secret@www.doordash.com/store/12345?order=abc123&email=me%40example.com#section";

  const redacted = core.redactReportSubject(hostile);

  assert.equal(redacted, "doordash.com");
  ["secret", "12345", "abc123", "example.com", "section", "order", "email"].forEach((leak) => {
    assert.ok(!redacted.includes(leak), `report leaked "${leak}"`);
  });
});

test("a non-URL subject is kept as a short plain label", () => {
  assert.equal(core.redactReportSubject("naan pizza recipe"), "naan pizza recipe");
  assert.equal(core.redactReportSubject(""), "");
  assert.ok(core.redactReportSubject("x".repeat(500)).length <= 120);
});

// settings.html states, on screen and unconditionally: "Query strings are
// stripped and only the domain is included." The two tests above only ever fed
// the redactor a well-formed public URL, so the fall-through — everything that
// is NOT a parseable public domain — was never exercised, and an intranet host,
// a localhost dev page, or a site name typed with a tracking parameter went into
// the report body verbatim, session token and all.
//
// These assert the promise where it is actually made: in the report the user is
// shown and would send, built by preferences.js, rather than against the
// redactor in isolation.
test("the report honours its own promise for subjects that are not domains", async () => {
  const page = await renderPreferences({ uiLanguage: "en" });

  const cases = [
    ["192.168.1.5/order?token=SECRET123", ["token", "SECRET123", "order"]],
    ["localhost:3000/checkout?email=me@example.com", ["email", "example.com", "checkout"]],
    ["ubereats?promo=abc123", ["promo", "abc123"]],
    ["doordash?utm_source=newsletter&uid=8812", ["utm_source", "newsletter", "8812"]],
    // A link pasted into a sentence does not parse as a URL at all, so it
    // reaches the free-text fallback with its query string still attached.
    ["ordered from intranet/checkout?token=SECRET123 and it broke", ["token", "SECRET123"]]
  ];

  for (const [typed, leaks] of cases) {
    const report = page.reportFor(typed);

    leaks.forEach((leak) => {
      assert.ok(!report.includes(leak), `the report leaked "${leak}" from "${typed}"`);
    });

    assert.ok(!report.includes("?"), `a query string survived for "${typed}"`);
  }
});

test("stripping the query string does not damage the subjects that already worked", async () => {
  const page = await renderPreferences({ uiLanguage: "en" });

  assert.match(page.reportFor("https://www.doordash.com/store/123?order=9"), /Subject: doordash\.com$/m);
  assert.match(page.reportFor("doordash.com"), /Subject: doordash\.com$/m);
  // A plain description is a legitimate subject and must survive intact —
  // including the slash in "w/", which is why only ? and # are stripped.
  assert.match(page.reportFor("naan pizza recipe"), /Subject: naan pizza recipe$/m);
  assert.match(page.reportFor("pizza w/ extra cheese"), /Subject: pizza w\/ extra cheese$/m);
  assert.match(page.reportFor(""), /Subject: \(not given\)$/m);
});

test("every action the report flow offers actually works", () => {
  // Previously this asserted a mailto: fallback was offered. That button pointed
  // at reports@fitshield.net, and the domain publishes no MX record — the draft
  // had nowhere to go, while the page announced "Opening a draft in your email
  // app" unconditionally, with no way to know whether anything happened. A
  // visible control that cannot work is a dead end, so the rule is inverted:
  // copy is the only action, and no mail draft may come back without a mailbox.
  //
  // Comments are stripped first, so the comment explaining the removal cannot
  // mask a genuine reintroduction — and cannot fail the check either.
  const code = (source) => source.replace(/\/\*[\s\S]*?\*\//g, "").replace(/\/\/[^\n]*/g, "");

  [["preferences.js", preferencesJs], ["welcome.js", welcomeJs]].forEach(([name, source]) => {
    assert.ok(!/mailto:/.test(code(source)), `${name} must not offer a mail action without a working mailbox`);
    assert.ok(
      !/location\s*(\.href)?\s*=/.test(code(source)) || name === "welcome.js",
      `${name} must not navigate the page away as a report action`
    );
  });

  assert.ok(!/reportMail/.test(settingsHtml), "and no mail button may remain in the markup");
  assert.ok(
    !/reportMail/.test(fs.readFileSync(path.join(EXT, "_locales", "en", "messages.json"), "utf8")),
    "nor an orphan string promising a draft that never opens"
  );

  // No background transmission of any kind from the settings surfaces.
  assert.ok(!/\bfetch\s*\(/.test(preferencesJs), "preferences.js must not make network requests");
  assert.ok(!/XMLHttpRequest|navigator\.sendBeacon|new WebSocket/.test(preferencesJs));
});

test("the report's only action is copy, and it really copies the report", async () => {
  const page = await renderPreferences({ uiLanguage: "en" });
  const report = page.reportFor("doordash.com");

  await page.clickCopy();

  assert.equal(page.copied.length, 1, "the copy button must reach the clipboard");
  assert.equal(page.copied[0], report, "and copy exactly what the preview shows");
  assert.deepEqual(page.opened, [], "no report action may open a window or a mail draft");
  assert.equal(page.el("reportNotice").textContent, "reportCopied");
});

test("a refused clipboard is reported, not swallowed", async () => {
  const page = await renderPreferences({ uiLanguage: "en" }, { clipboardFails: true });

  page.reportFor("doordash.com");
  await page.clickCopy();

  assert.equal(
    page.el("reportNotice").textContent,
    "reportCopyFailed",
    "the one remaining action must still say when it did not work"
  );
});

// ---------------------------------------------------------------------------
// Schedule mirroring
// ---------------------------------------------------------------------------

test("the flat schedule mirror is derived from the canonical schedule", () => {
  // Was a grep for `scheduleStart:` in preferences.js. That passed while the
  // mirror was computed from a `settings.scheduleStart || "18:00"` fallback that
  // ALWAYS fired, because readSettings did not carry the key — so adding a
  // second window rewrote a migrated 19:30-02:00 profile to 18:00-23:00. The
  // projection itself is what matters, so that is what is tested.
  const evenings = core.normalizeSchedule(core.schedulePresetValues("evenings"));
  const mirror = core.scheduleToLegacy(evenings);

  assert.equal(mirror.scheduleEnabled, true);
  assert.equal(mirror.scheduleStart, evenings.windows[0].start);
  assert.equal(mirror.scheduleEnd, evenings.windows[0].end);
  assert.equal(mirror.simple, true, "one all-days window is representable");

  const always = core.scheduleToLegacy({ mode: "always", windows: [], until: null });
  assert.equal(always.scheduleEnabled, false);
  assert.equal(always.simple, true);

  // Anything the two time inputs cannot hold must say so, so the surfaces can
  // stop offering controls that would silently destroy the rest of it.
  ["workdayLunch", "eveningsAndWeekends"].forEach((id) => {
    const rich = core.normalizeSchedule(core.schedulePresetValues(id));
    assert.equal(core.scheduleToLegacy(rich).simple, false, `${id} is not representable by the flat trio`);
    assert.equal(core.scheduleIsFlatExpressible(rich), false);
  });

  assert.ok(/scheduleStart:/.test(welcomeJs), "onboarding still writes the mirror");
});

test("a projected mirror round-trips back to the same schedule", () => {
  // The mirror is only ever read back when it can express the schedule exactly.
  // `always` deliberately keeps its hours so switching the schedule back on
  // restores them, so `mode` is the thing that must survive, plus the windows
  // whenever the schedule is actually windowed.
  ["evenings", "lateNight", "always"].forEach((id) => {
    const original = core.normalizeSchedule(core.schedulePresetValues(id));
    const rebuilt = core.normalizeSchedule(core.scheduleFromLegacy(core.scheduleToLegacy(original)));

    assert.equal(rebuilt.mode, original.mode, `${id} keeps its mode`);

    if (original.mode === "windows") {
      assert.deepEqual(rebuilt.windows, original.windows, `${id} keeps its hours`);
    }
  });
});

test("a schedule preset survives a round trip through normalization", () => {
  core.SCHEDULE_PRESET_IDS.forEach((id) => {
    const preset = core.schedulePresetValues(id);
    const normalized = core.normalizeSchedule(preset);

    assert.equal(normalized.mode, preset.mode, `${id} mode`);
    assert.equal(normalized.windows.length, preset.windows.length, `${id} window count`);
  });
});

// ---------------------------------------------------------------------------
// Markup + accessibility audit
// ---------------------------------------------------------------------------

const SECTIONS = [
  "friction",
  "schedule",
  "kitchen",
  "custom-alternatives",
  "weekly-recap",
  "preview-test",
  "report"
];

test("every new settings section exists and has a heading", () => {
  SECTIONS.forEach((id) => {
    assert.ok(settingsHtml.includes(`id="${id}"`), `settings.html is missing the "${id}" section`);
  });

  // Each section opens with an h2, so the page has a usable heading outline.
  const headings = settingsHtml.match(/<h2\b/g) || [];
  assert.ok(headings.length >= SECTIONS.length, "each section needs its own h2");
});

test("every form control has a programmatic name", () => {
  const controls = settingsHtml.match(/<(?:input|select|textarea)\b[^>]*id="([A-Za-z0-9_-]+)"[^>]*>/g) || [];
  const missing = [];

  controls.forEach((tag) => {
    const id = /id="([A-Za-z0-9_-]+)"/.exec(tag)[1];
    const labelled =
      settingsHtml.includes(`for="${id}"`) ||
      /aria-label(?:ledby)?=/.test(tag) ||
      /data-i18n-aria-label=/.test(tag) ||
      // A wrapping <label> names its control implicitly, which is how every
      // toggle switch on this page is built.
      new RegExp(`<label[^>]*>\\s*<input id="${id}"`).test(settingsHtml);

    if (!labelled) {
      missing.push(id);
    }
  });

  assert.deepEqual(missing, [], `controls with no accessible name: ${missing.join(", ")}`);
});

test("every chip group is labelled for a screen reader", () => {
  const groups = settingsHtml.match(/<div class="pref-choices"[^>]*>/g) || [];

  assert.ok(groups.length >= 5, `expected several chip groups, found ${groups.length}`);
  groups.forEach((tag) => {
    assert.ok(
      /aria-labelledby=|data-i18n-aria-label=/.test(tag),
      `a chip group has no accessible name: ${tag}`
    );
    assert.ok(/role="group"/.test(tag), `a chip group is missing role="group": ${tag}`);
  });
});

test("status messages are announced", () => {
  ["scheduleStatus", "customAltNotice", "reportNotice"].forEach((id) => {
    const tag = new RegExp(`id="${id}"[^>]*`).exec(settingsHtml);
    assert.ok(tag, `${id} is missing`);
    assert.ok(/role="status"/.test(tag[0]), `${id} must be a live region so changes are announced`);
  });
});

test("chip state is not conveyed by colour alone", () => {
  // aria-pressed carries it programmatically, and a check mark carries it
  // visually, so the control still reads correctly in monochrome.
  assert.ok(/aria-pressed/.test(preferencesJs), "chips set aria-pressed");
  assert.ok(
    /\[aria-pressed="true"\]::before\s*\{\s*content:\s*"✓/.test(settingsHtml),
    "selected chips need a non-colour indicator"
  );
});

test("touch targets are large enough", () => {
  // 40px is the smallest interactive height used in these sections; the block
  // page uses 44px. Anything below 38px would be uncomfortable on a phone.
  const heights = [...settingsHtml.matchAll(/min-height:\s*(\d+)px/g)].map((match) => Number(match[1]));

  assert.ok(heights.length > 0, "the new sections declare explicit control heights");
  heights.forEach((height) => assert.ok(height >= 38, `a control is only ${height}px tall`));
});

test("the new sections respect reduced motion", () => {
  assert.ok(
    /@media \(prefers-reduced-motion: reduce\)/.test(settingsHtml),
    "settings.html must honour prefers-reduced-motion"
  );
});

test("no settings surface writes user text as markup", () => {
  [preferencesJs, welcomeJs].forEach((source) => {
    assert.ok(!/\.innerHTML\s*=/.test(source), "innerHTML assignment is forbidden");
    assert.ok(!/insertAdjacentHTML|document\.write|outerHTML\s*=/.test(source));
  });
});

test("preview mode is opt-in, labelled, and cannot record", () => {
  assert.ok(/searchParams\.set\("preview", "1"\)/.test(preferencesJs), "preview is requested explicitly");
  assert.ok(/searchParams\.set\("preview", "1"\)/.test(welcomeJs), "onboarding's preview is the same flow");
  assert.ok(settingsHtml.includes("previewRecordsNothing"), "the page states what is not recorded");
});

test("the recap surface offers counts only", () => {
  // No score, streak, grade, ranking, or projection may appear in the recap.
  const recapSection = /<section id="weekly-recap"[\s\S]*?<\/section>/.exec(settingsHtml)[0];

  ["streak", "score", "grade", "rank", "goal", "projection", "failure"].forEach((banned) => {
    assert.ok(!new RegExp(banned, "i").test(recapSection), `the recap must not mention "${banned}"`);
  });
});

test("no settings copy shames the user", () => {
  const SHAMING = /\b(fat|fatass|obese|lazy|shame|guilt|weak|cheat|relapse|failed|failure|willpower|slob)\b/i;
  const enMessages = JSON.parse(fs.readFileSync(path.join(EXT, "_locales", "en", "messages.json"), "utf8"));
  const offenders = [];

  Object.entries(enMessages).forEach(([key, entry]) => {
    if (SHAMING.test(entry.message)) {
      offenders.push(`${key}: ${entry.message}`);
    }
  });

  assert.deepEqual(offenders, [], `user-facing strings use shaming language:\n  ${offenders.join("\n  ")}`);
});

// ---------------------------------------------------------------------------
// Allergen avoidance
//
// Settings offers nine allergen chips and calls them a hard filter, but
// readSettings had no `avoidAllergens` case at all: the value was written to
// storage, dropped on the way out, and getBlockContext handed the block page
// `undefined`. Someone who ticked "peanut" was still shown peanut recipes.
// ---------------------------------------------------------------------------

test("avoided allergens survive a storage round trip", () => {
  const settings = core.readSettings({ avoidAllergens: ["peanut", "dairy"] });

  assert.deepEqual(settings.avoidAllergens, ["peanut", "dairy"]);
});

test("only the nine tracked allergens are accepted", () => {
  const settings = core.readSettings({
    avoidAllergens: ["peanut", "kryptonite", "", null, "SESAME", "tree-nut"]
  });

  assert.deepEqual(settings.avoidAllergens, ["peanut", "sesame", "tree-nut"]);
});

test("a fresh profile avoids nothing", () => {
  assert.deepEqual(core.readSettings({}).avoidAllergens, []);
});

// ===========================================================================
// Friction profiles
//
// welcome.html and settings.html both print `frictionIntro`: "Pick a starting
// point. You can change any value afterwards — doing so simply moves you to
// Custom." Nothing ever wrote `frictionProfile: "custom"`: the only writers set
// light/standard/strict, and detectFrictionProfile (the only function that can
// return "custom") was used solely as a fallback for an invalid stored value.
// So a user who dragged the popup's timer to 300 seconds opened Settings and
// found "Standard" highlighted directly above "300-second pause".
// ===========================================================================

test("editing a friction value moves the label to Custom, as the page promises", async () => {
  const page = await renderPreferences({
    uiLanguage: "en",
    ...core.frictionProfileValues("standard"),
    // Exactly the situation the popup's slider creates: the values moved, the
    // stored label did not.
    timerSeconds: 300
  });

  assert.equal(page.store.frictionProfile, "standard", "precondition: storage still claims Standard");

  assert.deepEqual(
    page.pressedChips("frictionPresets"),
    [],
    "no preset may be highlighted over values that are not that preset"
  );
  assert.equal(
    page.el("frictionCurrent").textContent,
    "frictionCustomSummary",
    "and the summary beneath must say the settings are custom"
  );
});

test("a fresh profile is Standard, not Custom", async () => {
  // The derivation compares every field a preset writes, so a default install
  // must still match Standard exactly — otherwise every new user is told their
  // untouched settings are custom.
  const page = await renderPreferences({ uiLanguage: "en" });

  assert.deepEqual(page.pressedChips("frictionPresets"), ["frictionStandard"]);
  assert.equal(page.el("frictionCurrent").textContent, "frictionSummary");
});

test("each preset still selects itself", async () => {
  for (const id of core.FRICTION_PROFILE_IDS) {
    const page = await renderPreferences({ uiLanguage: "en", ...core.frictionProfileValues(id) });
    const label = { light: "frictionLight", standard: "frictionStandard", strict: "frictionStrict" }[id];

    assert.deepEqual(page.pressedChips("frictionPresets"), [label], `${id} must select its own chip`);
  }
});

test("turning off a friction toggle also moves the profile to Custom", async () => {
  // detectFrictionProfile compares only timerSeconds and passDurationMinutes,
  // so flipping "Ask what brought me here" off never changed the label — a
  // second way for the chip to disagree with the settings underneath it.
  const page = await renderPreferences({ uiLanguage: "en", ...core.frictionProfileValues("standard") });

  assert.deepEqual(page.pressedChips("frictionPresets"), ["frictionStandard"], "precondition: Standard");

  await page.toggle("askIntentToggle", false);

  assert.equal(page.store.askIntent, false);
  assert.equal(page.store.frictionProfile, "custom", "the stored label must follow the stored values");
  assert.deepEqual(page.pressedChips("frictionPresets"), []);
});

test("choosing a preset writes every value it describes and re-selects it", async () => {
  const page = await renderPreferences({ uiLanguage: "en", timerSeconds: 300, frictionProfile: "standard" });

  await page.clickChip("frictionPresets", "frictionStrict");

  const strict = core.frictionProfileValues("strict");
  Object.keys(strict).forEach((key) => {
    assert.equal(page.store[key], strict[key], `${key} must be written by the preset`);
  });
  assert.deepEqual(page.pressedChips("frictionPresets"), ["frictionStrict"]);
});

// ===========================================================================
// Custom alternatives: deleting one must delete exactly one
// ===========================================================================

function customEntry(id, title) {
  return {
    id,
    kind: "custom",
    title,
    description: "",
    ingredients: ["1 egg"],
    steps: ["Cook it."],
    totalMinutes: 5,
    activeMinutes: 5,
    equipment: ["stove"],
    diet: "omnivore",
    categories: [],
    cravings: [],
    favorite: false,
    createdAt: 1
  };
}

test("deleting one of the user's own alternatives deletes exactly that one", async () => {
  // Deletion filtered on `item.id !== entry.id`, and ids are not guaranteed
  // unique — a hand-edited or third-party backup can carry several with the
  // same one. Deleting the first recipe silently deleted all three.
  const page = await renderPreferences({
    uiLanguage: "en",
    customAlternatives: [
      customEntry("dup", "Emergency eggs"),
      customEntry("dup", "Rice bowl"),
      customEntry("dup", "Cold noodles")
    ]
  });

  assert.equal(page.customAltTitles().length, 3, "precondition: three entries are listed");

  await page.removeCustomAlt(0);

  assert.deepEqual(
    page.store.customAlternatives.map((entry) => entry.title),
    ["Rice bowl", "Cold noodles"],
    "only the row that was clicked may be removed"
  );
});

test("editing one of the user's own alternatives does not collapse the others", async () => {
  const page = await renderPreferences({
    uiLanguage: "en",
    customAlternatives: [
      customEntry("dup", "Emergency eggs"),
      customEntry("dup", "Rice bowl"),
      customEntry("dup", "Cold noodles")
    ]
  });

  await page.editCustomAlt(1, { name: "Rice bowl v2", steps: "Boil the rice.\nAdd the sauce." });

  assert.deepEqual(
    page.store.customAlternatives.map((entry) => entry.title),
    ["Emergency eggs", "Rice bowl v2", "Cold noodles"],
    "the edited entry is replaced in place and no other entry is touched"
  );
});

test("a normal add still appends a new entry", async () => {
  const page = await renderPreferences({
    uiLanguage: "en",
    customAlternatives: [customEntry("custom-a", "Emergency eggs")]
  });

  await page.submitCustomAlt({ name: "Toast", steps: "Toast the bread." });

  assert.deepEqual(page.store.customAlternatives.map((entry) => entry.title), ["Emergency eggs", "Toast"]);
  assert.equal(new Set(page.store.customAlternatives.map((entry) => entry.id)).size, 2, "with its own id");
});

// ===========================================================================
// Onboarding
// ===========================================================================

test("the wizard does not highlight a preset the profile no longer matches", async () => {
  // Re-running onboarding on a profile whose timer was moved in the popup used
  // to show "Standard" selected — the same lie the Settings chips told.
  const wizard = await renderWelcome({ ...core.frictionProfileValues("standard"), timerSeconds: 300 });

  assert.equal(wizard.store.frictionProfile, "standard", "precondition: storage still claims Standard");
  assert.deepEqual(wizard.pressed("frictionChoices"), [], "no preset describes these values");

  const fresh = await renderWelcome({});
  assert.deepEqual(fresh.pressed("frictionChoices"), ["frictionStandard"], "a fresh profile is Standard");
});

test("the wizard does not claim 'Always' for a schedule no preset describes", async () => {
  // Weekdays 17:00 to 21:00: set in Settings, or restored from a backup. The
  // wizard used to press "Always" over it while blocking ran only in that window.
  const schedule = core.normalizeSchedule({
    mode: "windows",
    windows: [{ days: [1, 2, 3, 4, 5], start: "17:00", end: "21:00" }]
  });
  assert.equal(schedule.mode, "windows", "precondition: a real windowed schedule");
  const wizard = await renderWelcome({ schedule });

  assert.deepEqual(wizard.pressed("whenChoices"), [], "no preset describes this schedule");

  const evenings = await renderWelcome({ schedule: core.schedulePresetValues("evenings") });
  assert.deepEqual(evenings.pressed("whenChoices"), ["schedulePresetEvenings"], "a preset still shows as chosen");

  const fresh = await renderWelcome({});
  assert.deepEqual(fresh.pressed("whenChoices"), ["schedulePresetAlways"], "and a fresh profile is Always");

  // A real fresh install is seeded with an always-on schedule that keeps the
  // legacy 18:00-23:00 window; that is still "Always", not a custom schedule.
  const seeded = core.readSettings({}).schedule;
  assert.equal(seeded.mode, "always");
  assert.ok(seeded.windows.length > 0, "precondition: the seeded schedule keeps a window");
  const installed = await renderWelcome({ schedule: seeded });
  assert.deepEqual(installed.pressed("whenChoices"), ["schedulePresetAlways"], "a seeded install is still Always");
});

test("the wizard's import states the real reason it failed", async () => {
  const wizard = await renderWelcome({});

  const newer = await wizard.importFile(
    JSON.stringify({ _type: "fitshield-settings-backup", schema: 99, settings: { enabled: true } })
  );

  assert.match(newer, /newer version of FitShield/i, `got "${newer}"`);
  assert.ok(!/isn't a valid FitShield backup/i.test(newer), "a newer backup is not an invalid one");

  const broken = await wizard.importFile("{not json");
  assert.match(broken, /JSON/i, `got "${broken}"`);
  assert.notEqual(newer, broken, "two different failures need two different messages");
});

async function renderWelcome(seed) {
  const vm = require("node:vm");

  const store = { ...seed };
  const byId = new Map();
  const elementFor = (id) => {
    if (!byId.has(id)) {
      const element = makeElement("div");
      element.id = id;
      byId.set(id, element);
    }
    return byId.get(id);
  };

  const sandbox = {
    console,
    chrome: {
      runtime: { getURL: (p) => `chrome-extension://test/${p}` },
      storage: {
        local: {
          get: async (keys) => {
            const out = {};
            (Array.isArray(keys) ? keys : [keys]).forEach((key) => {
              if (Object.prototype.hasOwnProperty.call(store, key)) {
                out[key] = store[key];
              }
            });
            return out;
          },
          set: async (value) => { Object.assign(store, value); },
          remove: async () => {}
        }
      }
    },
    FitShieldCore: core,
    FitShieldBackup: require("../extension/backup.js"),
    document: {
      getElementById: elementFor,
      createElement: makeElement,
      get activeElement() { return focusState.active; },
      querySelectorAll: () => [],
      documentElement: { style: { setProperty() {} } },
      addEventListener() {}
    },
    window: { matchMedia: () => ({ matches: false }), open() {}, location: { href: "" } },
    URL, JSON, Object, Array, Number, String, Date, Math, Error, Promise, Set, Map, RegExp,
    setTimeout, clearTimeout
  };
  sandbox.self = sandbox;
  sandbox.globalThis = sandbox;

  vm.runInContext(
    fs.readFileSync(path.join(EXT, "welcome.js"), "utf8"),
    vm.createContext(sandbox),
    { filename: "welcome.js" }
  );

  await new Promise((resolve) => setTimeout(resolve, 20));

  return {
    store,
    el: elementFor,
    pressed: (containerId) =>
      elementFor(containerId)
        .children.filter((button) => button.getAttribute("aria-pressed") === "true")
        .map((button) => button.children[0].textContent),
    importFile: async (text) => {
      const input = elementFor("importInput");
      input.files = [{ text: async () => text }];
      await fire(input, "change");
      await new Promise((resolve) => setTimeout(resolve, 10));
      return elementFor("importNotice").textContent;
    }
  };
}

// ===========================================================================
// Compact DOM harness for preferences.js.
//
// preferences.js is an IIFE with no exports, so its behaviour is only reachable
// through the page. Every section bails out when its container is missing, and
// this stub creates an element for any id asked for, so the whole file renders.
// ===========================================================================

// Keyboard focus for the stubs below: focus() moves it, and the pages read
// document.activeElement to put it back after they rebuild a group.
const focusState = { active: null };

function makeElement(tag) {
  const element = {
    tagName: String(tag || "div").toUpperCase(),
    children: [],
    attributes: {},
    dataset: {},
    listeners: {},
    className: "",
    textContent: "",
    value: "",
    title: "",
    type: "",
    hidden: false,
    disabled: false,
    checked: false,
    selected: false,
    get childElementCount() { return element.children.length; },
    setAttribute(name, value) { element.attributes[name] = String(value); },
    getAttribute(name) { return name in element.attributes ? element.attributes[name] : null; },
    removeAttribute(name) { delete element.attributes[name]; },
    addEventListener(type, fn) { (element.listeners[type] = element.listeners[type] || []).push(fn); },
    removeEventListener() {},
    appendChild(node) { element.children.push(node); return node; },
    append(...nodes) { nodes.forEach((node) => element.children.push(node)); },
    replaceChildren(...nodes) { element.children = [...nodes]; },
    contains(node) { return node === element || element.children.some((child) => child && typeof child.contains === "function" && child.contains(node)); },
    focus() { focusState.active = element; },
    reset() {},
    querySelector() { return null; },
    querySelectorAll() { return []; },
    classList: { add() {}, remove() {}, toggle() {}, contains() { return false; } },
    style: { setProperty() {} }
  };

  return element;
}

async function fire(element, type, event) {
  for (const fn of element.listeners[type] || []) {
    await fn(event || { target: element, preventDefault() {} });
  }
}

async function renderPreferences(seed, options = {}) {
  const vm = require("node:vm");

  const store = { ...seed };
  const copied = [];
  const opened = [];
  const byId = new Map();
  const elementFor = (id) => {
    if (!byId.has(id)) {
      const element = makeElement("div");
      element.id = id;
      byId.set(id, element);
    }
    return byId.get(id);
  };

  const chrome = {
    runtime: {
      getURL: (p) => `chrome-extension://test/${p}`,
      getManifest: () => ({ version: "0.55" })
    },
    storage: {
      local: {
        get: async (keys) => {
          if (keys == null) {
            return { ...store };
          }
          const out = {};
          (Array.isArray(keys) ? keys : [keys]).forEach((key) => {
            if (Object.prototype.hasOwnProperty.call(store, key)) {
              out[key] = store[key];
            }
          });
          return out;
        },
        set: async (value) => { Object.assign(store, value); },
        remove: async () => {}
      }
    }
  };

  const sandbox = {
    console,
    chrome,
    FitShieldCore: core,
    document: {
      getElementById: elementFor,
      createElement: makeElement,
      get activeElement() { return focusState.active; },
      addEventListener() {},
      body: makeElement("body")
    },
    window: { open: (...args) => { opened.push(args); } },
    navigator: {
      clipboard: {
        writeText: async (text) => {
          if (options.clipboardFails) {
            throw new Error("clipboard refused");
          }
          copied.push(text);
        }
      }
    },
    JSON, Object, Array, Number, String, Date, Math, Error, Promise, Set, Map, RegExp,
    setTimeout, clearTimeout
  };
  sandbox.self = sandbox;
  sandbox.globalThis = sandbox;

  vm.runInContext(
    fs.readFileSync(path.join(EXT, "preferences.js"), "utf8"),
    vm.createContext(sandbox),
    { filename: "preferences.js" }
  );

  // preferences.js boots off a resolved promise; let its microtasks drain.
  await new Promise((resolve) => setTimeout(resolve, 20));

  const api = {
    store,
    copied,
    opened,
    el: elementFor,
    clickCopy: async () => {
      await fire(elementFor("reportCopy"), "click");
      await new Promise((resolve) => setTimeout(resolve, 10));
    },
    chips: (containerId) => elementFor(containerId).children,
    pressedChips: (containerId) =>
      elementFor(containerId)
        .children.filter((chip) => chip.getAttribute("aria-pressed") === "true")
        .map((chip) => chip.textContent),
    clickChip: async (containerId, label) => {
      const chip = elementFor(containerId).children.find((entry) => entry.textContent === label);
      assert.ok(chip, `no chip labelled "${label}" in ${containerId}`);
      await fire(chip, "click");
      await new Promise((resolve) => setTimeout(resolve, 10));
    },
    toggle: async (id, checked) => {
      const input = elementFor(id);
      input.checked = checked;
      await fire(input, "change", { target: input });
      await new Promise((resolve) => setTimeout(resolve, 10));
    },
    reportFor: (subject) => {
      elementFor("reportSubject").value = subject;
      elementFor("reportType").value = "missing-site";
      elementFor("reportDetails").value = "";
      // The preview is rebuilt by the same handler the page wires up, and it is
      // shown verbatim — so what it holds IS what would be sent.
      (elementFor("reportSubject").listeners.input || []).forEach((fn) => fn({}));
      return elementFor("reportPreview").textContent;
    },
    customAltTitles: () =>
      elementFor("customAltList").children.map((row) => row.children[0].children[0].textContent),
    removeCustomAlt: async (index) => {
      const row = elementFor("customAltList").children[index];
      const remove = row.children[1].children[1];
      await fire(remove, "click");
      await new Promise((resolve) => setTimeout(resolve, 10));
    },
    submitCustomAlt: async (fields) => {
      elementFor("customAltName").value = fields.name || "";
      elementFor("customAltDescription").value = fields.description || "";
      elementFor("customAltIngredients").value = fields.ingredients || "1 egg";
      elementFor("customAltSteps").value = fields.steps || "Cook it.";
      elementFor("customAltMinutes").value = String(fields.totalMinutes || 5);
      elementFor("customAltDiet").value = "omnivore";
      await fire(elementFor("customAltForm"), "submit", { preventDefault() {} });
      await new Promise((resolve) => setTimeout(resolve, 10));
    },
    editCustomAlt: async (index, fields) => {
      const row = elementFor("customAltList").children[index];
      await fire(row.children[1].children[0], "click");
      await api.submitCustomAlt(fields);
    }
  };

  return api;
}

test("an avoided allergen actually removes matching alternatives", async () => {
  const recipes = require("../extension/recipes.js");
  await recipes.loadCatalog();

  const site = { key: "delivery-doordash-com", domain: "doordash.com", type: "delivery", category: "delivery" };
  const settings = core.readSettings({ avoidAllergens: ["peanut"] });

  const all = recipes.rankAlternatives(site, core.readSettings({}));
  const safe = recipes.rankAlternatives(site, settings);

  const withPeanut = all.matches.filter((m) => (m.entry.allergens || []).includes("peanut"));
  assert.ok(withPeanut.length > 0, "precondition: the catalog contains peanut entries");

  assert.equal(
    safe.matches.filter((m) => (m.entry.allergens || []).includes("peanut")).length,
    0,
    "no peanut entry may survive the filter"
  );
  assert.ok(safe.matches.length > 0, "and something is still offered");
});


test("pressing a Settings chip from the keyboard keeps focus on that chip", async () => {
  // Every toggle rebuilds its group. The pressed button used to be destroyed
  // with focus on it, so focus fell to the top of the page and a screen reader
  // never heard the chip's new state.
  const page = await renderPreferences({ ...core.migrateState({}).state, avoidAllergens: [] });
  const before = page.chips("allergenChips");
  assert.ok(before.length > 1, "allergen chips rendered");
  const chip = before[0];
  const label = chip.textContent;

  chip.focus();
  await page.clickChip("allergenChips", label);

  const after = page.chips("allergenChips");
  const focused = focusState.active;
  assert.notEqual(focused, chip, "precondition: the group was rebuilt");
  assert.ok(after.includes(focused), "focus must stay in the chip group");
  assert.equal(focused.textContent, label, "on the chip that was pressed");
  assert.equal(focused.getAttribute("aria-pressed"), "true");
});

test("a mouse press elsewhere is not overridden: no chip steals focus it did not have", async () => {
  const page = await renderPreferences({ ...core.migrateState({}).state, avoidAllergens: [] });
  const outside = makeElement("input");
  outside.focus();
  await page.clickChip("allergenChips", page.chips("allergenChips")[0].textContent);
  assert.equal(focusState.active, outside);
});

test("picking an onboarding answer from the keyboard keeps focus on that answer", async () => {
  const wizard = await renderWelcome({});
  const container = wizard.el("interruptChoices");
  const buttons = container.children;
  assert.ok(buttons.length > 1, "onboarding answers rendered");
  const target = buttons[1];
  const label = target.children[0].textContent;

  target.focus();
  await fire(target, "click");
  await new Promise((resolve) => setTimeout(resolve, 20));

  const focused = focusState.active;
  assert.notEqual(focused, target, "precondition: the answers were rebuilt");
  assert.ok(container.children.includes(focused), "focus must stay on the question");
  assert.equal(focused.children[0].textContent, label);
  assert.equal(focused.getAttribute("aria-pressed"), "true");
});
