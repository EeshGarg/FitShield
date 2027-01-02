/**
 * FitShield settings — the preference surfaces added for the decision flow:
 * friction profiles, schedules, kitchen preferences, the user's own
 * alternatives, the weekly recap, preview mode, and problem reporting.
 *
 * Kept out of settings.js on purpose: that file already owns the blocklist,
 * appearance, language, stats, and reset surfaces, and these are a separable
 * concern with their own storage keys.
 *
 * Two rules run through the whole file:
 *   - every value the user typed is rendered with textContent, never innerHTML,
 *     and is validated through FitShieldCore before it is stored;
 *   - nothing here transmits anything. The report builder produces text and
 *     hands it to the clipboard or a mail draft; the user does the sending.
 */
(function () {
  "use strict";

  const core = typeof FitShieldCore !== "undefined" ? FitShieldCore : null;

  if (!core) {
    console.error("FitShield: preferences need fitshield-core.js");
    return;
  }

  const t = (key, subs) => (typeof FitShieldI18n !== "undefined" ? FitShieldI18n.t(key, subs) : key);
  const el = (id) => document.getElementById(id);

  // Every section is optional: settings.html is also rendered by tests with a
  // partial DOM, and a missing container must never throw.
  const has = (id) => !!el(id);

  // English until used with a locale that carries the key.
  const tOr = (key, fallback, subs) => {
    const text = t(key, subs);
    return text === key ? fallback : text;
  };

  let settings = null;
  // The entry being edited, by id plus its content and last-rendered position
  // ({ id, key, index }). A bare position goes stale the moment a row before it
  // is removed, and Save would then overwrite a different recipe; an id alone is
  // not unique in a hand-edited backup. Resolved against fresh storage on Save.
  let editingId = null;

  function findRecipe(target) {
    let found = -1;

    settings.customAlternatives.forEach((candidate, position) => {
      if (candidate.id === target.id && JSON.stringify(candidate) === target.key &&
          (found === -1 || Math.abs(position - target.index) < Math.abs(found - target.index))) {
        found = position;
      }
    });

    return found;
  }

  async function load() {
    // Fetch exactly the keys readSettings reads, not the whole profile. `get(null)`
    // also returned `blockedByDomain` / `blockedByCategory` / `blockedByCountry` —
    // three unbounded, lifetime-cumulative count maps — plus every custom
    // alternative, on every one of the ten save() round trips. None of it is read
    // here. The list lives in core because that is what defines it.
    const raw = await chrome.storage.local.get(core.SETTINGS_KEYS);
    settings = core.readSettings(raw);
    return settings;
  }

  // English until used with a locale that carries the key; the key exists in en.
  const SAVE_FAILED_NOTICE = "Could not save that change. Showing what is stored.";

  // `sectionNotice` is the live region beside the control that failed; a page
  // without that region falls back to the blocklist notice.
  function announceSaveFailed(sectionNotice, reason) {
    const region = (sectionNotice && el(sectionNotice)) ||
      el("blocklistNotice") || el("customAltNotice") || el("scheduleStatus");

    if (region) {
      // notConfirmed: the write started and may still finish.
      region.textContent = reason === "notConfirmed"
        ? tOr("saveNotConfirmed", "That change wasn't confirmed. Check your list before trying again.")
        : tOr("saveFailedNotice", SAVE_FAILED_NOTICE);
    }
  }

  // Empties a section's own notice so an earlier failure does not stand for a
  // newer save. The schedule's region also holds its summary, which
  // renderSchedule rewrites, and the fallback regions are shared: both are left.
  function clearSaveNotice(sectionNotice) {
    const region = sectionNotice && sectionNotice !== "scheduleStatus" && el(sectionNotice);

    if (region) {
      region.textContent = "";
    }
  }

  // Through the worker, so the write is ordered with its own and the wait is
  // bounded. Written directly only when no worker takes the request.
  async function store(partial) {
    let reply = null;

    try {
      reply = await chrome.runtime.sendMessage({ type: "setSettings", settings: partial });
    } catch (error) {
      // No worker to ask.
    }

    if (reply && reply.ok === false) {
      throw Object.assign(new Error(String(reply.error)), { reason: reply.reason });
    }

    if (!(reply && Array.isArray(reply.saved))) {
      await chrome.storage.local.set(partial);
    }
  }

  // Resolves true when the write landed. A rejected write (quota, a closing
  // profile) reloads what storage really holds, announces the failure and
  // resolves false; every caller re-renders from `settings` afterwards, so the
  // control cannot keep showing a value storage does not hold.
  let saveFailure; // the last failed save's reason
  async function save(partial, sectionNotice) {
    clearSaveNotice(sectionNotice);

    try {
      await store(partial);
    } catch (error) {
      console.error("FitShield: could not save settings", error);

      try {
        await load();
      } catch (loadError) {
        console.error("FitShield: could not reload settings", loadError);
      }

      saveFailure = error.reason;
      announceSaveFailed(sectionNotice, saveFailure);
      return false;
    }

    clearSaveNotice(sectionNotice);
    await load();
    return true;
  }

  // ---------------------------------------------------------------------------
  // Shared chip control
  // ---------------------------------------------------------------------------

  // The chips of a group never change in number, so a redraw updates the buttons
  // already there: replacing them would take focus away from the one just used.
  function renderChips(container, options, isOn, onToggle) {
    if (!container) {
      return;
    }

    const drawn = Array.from(container.children);
    const reuse = drawn.length === options.length &&
      options.every((option, index) => drawn[index].dataset && drawn[index].dataset.value === String(option.value));

    if (!reuse) {
      container.replaceChildren();
    }

    options.forEach((option, index) => {
      let button = reuse ? drawn[index] : null;

      if (!button) {
        const created = document.createElement("button");
        created.type = "button";
        created.className = "pref-chip";
        created.dataset.value = String(option.value);
        // The second argument is what the user asked for, judged by what they saw.
        created.addEventListener("click", () => created.chipToggle(created.getAttribute("aria-pressed") !== "true"));
        container.appendChild(created);
        button = created;
      }

      button.textContent = option.label;
      button.setAttribute("aria-pressed", String(isOn(option.value)));

      if (option.title) {
        button.title = option.title;
      }

      button.chipToggle = (wanted) => onToggle(option.value, wanted);
    });
  }

  // For lists whose rows come and go, so they have to be redrawn. Each control
  // carries data-focus-row and data-focus-field; if one of them had focus, the
  // same field of the same row (or the nearest remaining one) gets it back.
  function redrawKeepingFocus(container, redraw, fallback) {
    const controls = () => Array.from(container.querySelectorAll("button, input"));
    const active = document.activeElement;
    const focused = active ? controls().find((control) => control === active) : null;

    redraw();

    if (!focused) {
      return;
    }

    const row = Number(focused.dataset.focusRow);
    const distance = (control) => Math.abs(Number(control.dataset.focusRow) - row);
    const usable = controls().filter((control) => !control.disabled);
    const same = usable.filter((control) => control.dataset.focusField === focused.dataset.focusField);
    const next = (same.length > 0 ? same : usable).sort((a, b) => distance(a) - distance(b))[0] || fallback();

    if (next) {
      next.focus();
    }
  }

  const toOptions = (values, labeller) =>
    values.map((value) => ({ value, label: labeller ? labeller(value) : value }));

  // ---------------------------------------------------------------------------
  // Friction
  // ---------------------------------------------------------------------------

  // Which preset, if any, still describes the values actually stored.
  //
  // The page prints `frictionIntro` — "You can change any value afterwards —
  // doing so simply moves you to Custom." Nothing ever wrote
  // `frictionProfile: "custom"`, so a user who dragged the popup's timer to 300
  // seconds opened Settings to find "Standard" highlighted directly above
  // "300-second pause". The stored id is therefore a cache, not the truth: what
  // the chips claim is derived from the numbers themselves.
  //
  // core.detectFrictionProfile compares every field a preset writes, derived from
  // `frictionProfileValues` so it cannot drift from what a preset actually sets.
  // This page, settings.js and popup.js each used to carry an identical private
  // copy of that comparison, because core's version looked at only two of the six
  // — so turning "Ask what brought me here" off never moved the label.
  const frictionProfileFor = (values) => core.detectFrictionProfile(values);

  // Persist a friction value AND the profile that now describes the result, so
  // the stored label agrees with the stored numbers on every other surface too.
  async function saveFrictionValue(partial) {
    const next = { ...settings, ...partial };
    await save({ ...partial, frictionProfile: frictionProfileFor(next) }, "frictionNotice");
  }

  function renderFriction() {
    if (!has("frictionPresets")) {
      return;
    }

    const profile = frictionProfileFor(settings);

    renderChips(
      el("frictionPresets"),
      [
        { value: "light", label: t("frictionLight") },
        { value: "standard", label: t("frictionStandard") },
        { value: "strict", label: t("frictionStrict") }
      ],
      (value) => profile === value,
      async (value) => {
        await save(core.frictionProfileValues(value), "frictionNotice");
        renderFriction();
      }
    );

    el("frictionCurrent").textContent =
      profile === "custom"
        ? t("frictionCustomSummary", [String(settings.timerSeconds), String(settings.passDurationMinutes)])
        : t("frictionSummary", [String(settings.timerSeconds), String(settings.passDurationMinutes)]);

    el("askIntentToggle").checked = settings.askIntent;
    el("repeatFrictionToggle").checked = settings.repeatFrictionEnabled;
  }

  function wireFriction() {
    if (!has("askIntentToggle")) {
      return;
    }

    el("askIntentToggle").addEventListener("change", async (event) => {
      await saveFrictionValue({ askIntent: event.target.checked });
      renderFriction();
    });

    el("repeatFrictionToggle").addEventListener("change", async (event) => {
      await saveFrictionValue({ repeatFrictionEnabled: event.target.checked });
      renderFriction();
    });
  }

  // ---------------------------------------------------------------------------
  // Schedule
  // ---------------------------------------------------------------------------

  const DAY_KEYS = ["daySun", "dayMon", "dayTue", "dayWed", "dayThu", "dayFri", "daySat"];

  // The three legacy flat keys are kept in step with the structured schedule so
  // an older build — and the popup's simple start/end controls — keep working.
  // Derived by the core so there is exactly one projection rule. The previous
  // local copy fell back to `settings.scheduleStart || "18:00"` for anything
  // that was not a single window — and readSettings did not carry that key, so
  // the fallback ALWAYS won: adding a second window silently rewrote a migrated
  // 19:30-02:00 profile to 18:00-23:00, and the worker then rebuilt the whole
  // schedule from those stale values.
  function legacyMirror(schedule) {
    const { scheduleEnabled, scheduleStart, scheduleEnd } = core.scheduleToLegacy(schedule);
    return { scheduleEnabled, scheduleStart, scheduleEnd };
  }

  async function saveSchedule(schedule) {
    const normalized = core.normalizeSchedule(schedule);
    const saved = await save({ schedule: normalized, ...legacyMirror(normalized) }, "scheduleStatus");
    renderSchedule();

    // The render has just written the summary into the same live region.
    if (!saved) {
      announceSaveFailed("scheduleStatus", saveFailure);
    }
  }

  // English until used with a locale that carries the key.
  const windowName = (key, fallback, number) => {
    const text = t(key, [number]);
    return text === key ? fallback.replace("$1", number) : text;
  };

  // Every schedule write is a read-modify-write against STORAGE, never against
  // this tab's render-time copy: another tab may have added a window, or a
  // factory reset may have removed the schedule, since this tab drew itself, and
  // writing the whole list back from memory would undo that silently (dropping a
  // window loosens blocking; resurrecting one re-arms a reset schedule). Edits
  // queue behind each other, so two quick edits in this tab also apply in order.
  // `build(stored)` returns the schedule to write, or null for "nothing to do".
  //
  // Two tabs committing at the very same instant can still interleave between
  // the read and the write, but the window is the few milliseconds of one get
  // plus one save, not the time since the tab was drawn.
  let scheduleQueue = Promise.resolve();

  function editSchedule(build, failure) {
    scheduleQueue = scheduleQueue
      .then(async () => {
        await load();

        const next = build(settings.schedule);

        if (!next) {
          renderSchedule();
          return;
        }

        await saveSchedule(next);
      })
      .catch((error) => console.error(failure || "FitShield: could not edit the schedule", error));

    return scheduleQueue;
  }

  // A window has no id, so it is identified by its content, choosing the stored
  // match nearest the rendered position. -1 when it no longer exists.
  function findWindow(schedule, target, renderedIndex) {
    const key = JSON.stringify(target);
    let found = -1;

    schedule.windows.forEach((candidate, position) => {
      if (JSON.stringify(candidate) === key &&
          (found === -1 || Math.abs(position - renderedIndex) < Math.abs(found - renderedIndex))) {
        found = position;
      }
    });

    return found;
  }

  // Edits and removals of a row act on `row.window`, which each applied edit
  // advances, so a second quick edit still finds the window the first one
  // changed. A window that no longer exists in storage (removed in another tab,
  // or the schedule was reset) is NOT recreated: nothing is written and the list
  // is re-rendered from storage so the stale row disappears.
  function removeWindow(row, renderedIndex) {
    return editSchedule((schedule) => {
      const found = findWindow(schedule, row.window, renderedIndex);

      if (found === -1) {
        return null;
      }

      const windows = schedule.windows.filter((_, position) => position !== found);
      return { mode: windows.length > 0 ? "windows" : "always", windows, until: schedule.until };
    }, "FitShield: could not remove the schedule window");
  }

  function updateWindow(row, index, patchOf, onTurn) {
    return editSchedule((schedule) => {
      if (onTurn) {
        onTurn();
      }

      const found = findWindow(schedule, row.window, index);
      const patch = found === -1 ? null : patchOf(schedule.windows[found]);

      if (!patch) {
        return null;
      }

      const windows = schedule.windows.slice();
      windows[found] = { ...schedule.windows[found], ...patch };
      row.window = windows[found];
      return { mode: "windows", windows, until: schedule.until };
    }, "FitShield: could not update the schedule window");
  }

  function describeSchedule(schedule) {
    if (schedule.until && schedule.until > Date.now()) {
      return t("scheduleOverrideActive");
    }

    if (schedule.mode === "always") {
      return t("scheduleAlwaysSummary");
    }

    const count = schedule.windows.length;

    // Two real strings, not one with an "s" bolted on: the singular writes the
    // count out ("1 time window set.") so a locale is free to inflect it.
    return t(count === 1 ? "scheduleWindowsSummaryOne" : "scheduleWindowsSummary", [String(count)]);
  }

  // The rows on screen, by position. While the number of windows is unchanged
  // they are updated in place: rebuilding the row in use would drop keyboard
  // focus, and a time field replaced by its own change event loses whatever the
  // user had still to type.
  let scheduleRows = [];

  function buildScheduleRow(index) {
    const record = { state: null, days: [], times: {}, unsaved: { start: 0, end: 0 }, removing: false };
    const mark = (control, field) => {
      control.dataset.focusRow = String(index);
      control.dataset.focusField = field;
      return control;
    };

    const row = document.createElement("div");
    row.className = "pref-window";
    record.row = row;

    const days = document.createElement("div");
    days.className = "days";
    days.setAttribute("role", "group");
    record.dayGroup = days;

    core.ALL_DAYS.forEach((day) => {
      const button = mark(document.createElement("button"), `day-${day}`);
      button.type = "button";
      button.className = "day";
      button.addEventListener("click", () => {
        // The change is computed from the window as stored when this click's
        // turn comes (see updateWindow), never from the render-time object.
        updateWindow(record.state, index, (current) => {
          const next = current.days.includes(day)
            ? current.days.filter((value) => value !== day)
            : [...current.days, day];

          // A window with no days would silently never fire, so the last day
          // cannot be removed.
          return next.length === 0 ? null : { days: next };
        });
      });
      record.days.push({ day, button });
      days.appendChild(button);
    });

    const makeTime = (key) => {
      const wrapper = document.createElement("div");
      const label = document.createElement("label");
      const id = `window-${index}-${key}`;
      label.setAttribute("for", id);

      const input = mark(document.createElement("input"), key);
      input.type = "time";
      input.id = id;
      input.addEventListener("change", () => {
        const typed = input.value;

        // An empty value means part of the time is missing: nothing to store.
        // While the field has focus the user may still be typing, so the stored
        // time only comes back once they leave it (see blur).
        if (!typed) {
          if (document.activeElement !== input) {
            input.value = record.state.window[key];
          }
          return;
        }

        // Until this edit's turn comes, a redraw must not put the old time back.
        let waiting = true;
        const turn = () => {
          if (waiting) {
            waiting = false;
            record.unsaved[key] -= 1;
          }
        };
        record.unsaved[key] += 1;
        updateWindow(record.state, index, (current) => ({ [key]: core.normalizeTime(typed, current[key]) }), turn)
          .then(turn);
      });
      input.addEventListener("blur", () => {
        if (!input.value) {
          input.value = record.state.window[key];
        }
      });

      record.times[key] = { label, input };
      wrapper.append(label, input);
      return wrapper;
    };

    const actions = document.createElement("div");
    actions.className = "pref-item-actions";

    const copy = mark(document.createElement("button"), "copy");
    copy.type = "button";
    copy.className = "secondary";
    copy.addEventListener("click", () => {
      const rowState = record.state;
      editSchedule((schedule) => {
        const found = findWindow(schedule, rowState.window, index);
        return found === -1 ? null : core.copyScheduleDay(schedule, schedule.windows[found].days[0], core.ALL_DAYS);
      }, "FitShield: could not copy the schedule day");
    });

    const remove = mark(document.createElement("button"), "remove");
    remove.type = "button";
    remove.className = "secondary";
    remove.addEventListener("click", () => {
      // One click is one removal: a double click must not remove a second,
      // identical-looking window.
      if (record.removing) {
        return;
      }
      record.removing = true;
      removeWindow(record.state, index).then(() => {
        record.removing = false;
      });
    });

    record.copy = copy;
    record.remove = remove;
    actions.append(copy, remove);
    row.append(days, makeTime("start"), makeTime("end"), actions);
    return record;
  }

  function paintScheduleRow(record, window, index) {
    const number = String(index + 1);

    record.state = { window };
    record.dayGroup.setAttribute("aria-label", windowName("scheduleWindowDays", "Window $1: days", number));
    record.days.forEach(({ day, button }) => {
      button.textContent = t(DAY_KEYS[day]);
      button.setAttribute("aria-pressed", String(window.days.includes(day)));
    });

    ["start", "end"].forEach((key) => {
      const { label, input } = record.times[key];
      label.textContent = t(key === "start" ? "startTimeLabel" : "endTimeLabel");
      input.setAttribute("aria-label", windowName(key === "start" ? "scheduleWindowStart" : "scheduleWindowEnd", key === "start" ? "Window $1: start time" : "Window $1: end time", number));

      if (record.unsaved[key] === 0 && input.value !== window[key]) {
        input.value = window[key];
      }
    });

    record.copy.textContent = t("scheduleCopyToAll");
    record.remove.textContent = t("removeButton");
    record.remove.setAttribute("aria-label", t("scheduleRemoveWindow", [number]));
  }

  function renderScheduleWindows() {
    const container = el("scheduleWindows");

    if (!container) {
      return;
    }

    const windows = settings.schedule.windows;
    const inPlace = scheduleRows.length === windows.length &&
      scheduleRows.every((record, index) => container.children[index] === record.row);

    if (inPlace) {
      scheduleRows.forEach((record, index) => paintScheduleRow(record, windows[index], index));
      return;
    }

    redrawKeepingFocus(container, () => {
      container.replaceChildren();
      scheduleRows = windows.map((window, index) => {
        const record = buildScheduleRow(index);
        paintScheduleRow(record, window, index);
        container.appendChild(record.row);
        return record;
      });
    }, () => el("addScheduleWindow"));
  }

  function renderSchedule() {
    if (!has("schedulePresets")) {
      return;
    }

    const current = settings.schedule;

    renderChips(
      el("schedulePresets"),
      [
        { value: "always", label: t("schedulePresetAlways") },
        { value: "evenings", label: t("schedulePresetEvenings") },
        { value: "lateNight", label: t("schedulePresetLateNight") },
        { value: "workdayLunch", label: t("schedulePresetWorkdayLunch") },
        { value: "eveningsAndWeekends", label: t("schedulePresetEveningsWeekends") }
      ],
      (value) => {
        const preset = core.schedulePresetValues(value);

        // "Always" is a mode, not a list of windows. An always-on schedule keeps
        // the windows it had (a fresh install is seeded with 18:00-23:00, and
        // the worker writes a legacy window back after Always is picked), so
        // comparing windows left the chip unpressed in exactly the state it
        // names, while the status line said "on all the time".
        if (preset.mode === "always") {
          return current.mode === "always";
        }

        return JSON.stringify(core.normalizeSchedule(preset).windows) === JSON.stringify(current.windows) &&
          preset.mode === current.mode;
      },
      (value) => editSchedule((schedule) => ({ ...core.schedulePresetValues(value), until: schedule.until }))
    );

    el("scheduleStatus").textContent = describeSchedule(current);

    const clear = el("clearScheduleOverride");
    const clearHadFocus = !!clear && document.activeElement === clear;
    clear.hidden = !(current.until && current.until > Date.now());

    // A button that is hidden or disabled cannot keep focus.
    if (clearHadFocus && clear.hidden) {
      el("blockUntilTomorrow").focus();
    }

    const add = el("addScheduleWindow");
    const addHadFocus = !!add && document.activeElement === add;

    renderAddWindowAvailability();
    renderScheduleWindows();

    if (addHadFocus && add.disabled && scheduleRows.length > 0) {
      scheduleRows[scheduleRows.length - 1].remove.focus();
    }
  }

  // `normalizeSchedule` truncates the window list to core.MAX_WINDOWS with no
  // signal, and this button had no limit check: past the cap the click was
  // accepted, the list did not grow, and nothing said why. Three windows a day
  // across seven days is 21, so a customer with genuinely different hours on
  // different days reaches 24 — and a visible control that accepts a click and
  // does nothing reads as a broken build.
  //
  // The count itself is already on screen: `describeSchedule` renders
  // "24 time windows set." into #scheduleStatus directly above, and the rows are
  // listed. So the honest thing left to do is stop pretending the control is
  // available, which is what disabling it says in every locale without inventing
  // a string for one.
  function renderAddWindowAvailability() {
    const button = el("addScheduleWindow");

    if (!button) {
      return;
    }

    const atCap = settings.schedule.windows.length >= core.MAX_WINDOWS;

    button.disabled = atCap;
    button.setAttribute("aria-disabled", String(atCap));
  }

  function wireSchedule() {
    if (!has("addScheduleWindow")) {
      return;
    }

    el("addScheduleWindow").addEventListener("click", () => {
      // Belt and braces: the button is disabled at the cap, but a stale render
      // must never be able to submit a list the core will silently truncate.
      if (settings.schedule.windows.length >= core.MAX_WINDOWS) {
        renderAddWindowAvailability();
        return;
      }

      editSchedule((schedule) => {
        // The cap is re-checked against what is stored now.
        if (schedule.windows.length >= core.MAX_WINDOWS) {
          return null;
        }

        return {
          mode: "windows",
          windows: [...schedule.windows, { days: core.ALL_DAYS.slice(), start: "18:00", end: "23:00" }],
          until: schedule.until
        };
      });
    });

    el("blockUntilTomorrow").addEventListener("click", () => {
      editSchedule((schedule) => ({ ...schedule, until: core.nextLocalMidnight(new Date()) }));
    });

    el("clearScheduleOverride").addEventListener("click", () => {
      editSchedule((schedule) => ({ ...schedule, until: null }));
    });
  }

  // ---------------------------------------------------------------------------
  // Kitchen
  // ---------------------------------------------------------------------------

  const ALLERGENS = ["gluten", "dairy", "egg", "peanut", "tree-nut", "soy", "fish", "shellfish", "sesame"];

  // Like editSchedule: each chip edit re-reads storage and changes only the
  // clicked item, so a stale tab cannot drop what another tab added.
  let kitchenQueue = Promise.resolve();

  function toggleKitchenItem(key, value, wanted) {
    kitchenQueue = kitchenQueue
      .then(async () => {
        await load();

        const current = settings[key] || [];
        let next = current.filter((item) => item !== value);

        if (wanted) {
          next = [...next, value];
        }

        // normalizeEquipment falls back to the default set when the list empties,
        // which would silently re-enable everything — so keep at least one.
        if (key === "equipment" && next.length === 0) {
          next = [value];
        }

        await save({ [key]: next }, "kitchenNotice");
        renderKitchen();
      })
      .catch((error) => console.error("FitShield: could not edit the kitchen", error));

    return kitchenQueue;
  }

  function renderKitchen() {
    if (!has("dietSelect")) {
      return;
    }

    const diet = el("dietSelect");
    diet.replaceChildren();
    core.DIETS.forEach((value) => {
      const option = document.createElement("option");
      option.value = value;
      option.textContent = t(`dietOption_${value}`);
      option.selected = settings.dietPreference === value;
      diet.appendChild(option);
    });

    // Set the value explicitly too: after a rejected write the select must show
    // what storage holds, not the choice the user just made.
    diet.value = settings.dietPreference;

    renderChips(
      el("allergenChips"),
      toOptions(ALLERGENS, (value) => t(`allergen_${value.replace("-", "")}`)),
      (value) => (settings.avoidAllergens || []).includes(value),
      (value, wanted) => toggleKitchenItem("avoidAllergens", value, wanted)
    );

    renderChips(
      el("equipmentChips"),
      toOptions(core.EQUIPMENT_ITEMS),
      (value) => settings.equipment.includes(value),
      (value, wanted) => toggleKitchenItem("equipment", value, wanted)
    );

    renderChips(
      el("pantryChips"),
      toOptions(core.PANTRY_ITEMS),
      (value) => settings.pantry.includes(value),
      (value, wanted) => toggleKitchenItem("pantry", value, wanted)
    );
  }

  function wireKitchen() {
    if (!has("dietSelect")) {
      return;
    }

    el("dietSelect").addEventListener("change", async (event) => {
      await save({ dietPreference: event.target.value }, "kitchenNotice");
      renderKitchen();
    });
  }

  // ---------------------------------------------------------------------------
  // Custom alternatives
  // ---------------------------------------------------------------------------

  // A short, honest subset of the craving vocabulary — enough to place an entry
  // without making the user learn the whole taxonomy.
  const CUSTOM_CRAVINGS = [
    "pizza", "burger", "fried-chicken", "taco", "burrito", "rice-bowl", "noodles",
    "pasta", "sandwich", "breakfast", "dessert", "late-night", "comfort", "high-protein"
  ];

  function renderCustomAlternatives() {
    if (!has("customAltList")) {
      return;
    }

    const list = el("customAltList");

    redrawKeepingFocus(list, () => drawRecipeRows(list), () => el("customAltName"));

    el("customAltEmpty").hidden = settings.customAlternatives.length > 0;
    renderRecipeFormControls();
  }

  function drawRecipeRows(list) {
    list.replaceChildren();

    settings.customAlternatives.forEach((entry, index) => {
      const item = document.createElement("div");
      item.className = "pref-item";

      const main = document.createElement("div");
      main.className = "pref-item-main";

      const title = document.createElement("div");
      title.className = "pref-item-title";
      title.textContent = entry.title;

      const sub = document.createElement("div");
      sub.className = "pref-item-sub";
      sub.textContent = t("customAltSummary", [
        String(entry.totalMinutes),
        String(entry.ingredients.length),
        String(entry.steps.length)
      ]);

      main.append(title, sub);

      const actions = document.createElement("div");
      actions.className = "pref-item-actions";

      const edit = document.createElement("button");
      edit.type = "button";
      edit.className = "secondary";
      edit.textContent = t("editButton");
      edit.setAttribute("aria-label", `${t("editButton")}: ${entry.title}`);
      edit.addEventListener("click", () => startEditing(entry, index));

      const remove = document.createElement("button");
      remove.type = "button";
      remove.className = "secondary";
      remove.textContent = t("removeButton");
      remove.setAttribute("aria-label", `${t("removeButton")}: ${entry.title}`);
      let removeRequested = false;
      remove.addEventListener("click", () => {
        if (removeRequested) {
          return;
        }
        removeRequested = true;
        removeRecipe(entry, index);
      });

      [[edit, "edit"], [remove, "remove"]].forEach(([button, field]) => {
        button.dataset.focusRow = String(index);
        button.dataset.focusField = field;
      });

      actions.append(edit, remove);
      item.append(main, actions);
      list.appendChild(item);
    });
  }

  function renderRecipeFormControls() {
    const dietSelect = el("customAltDiet");
    if (dietSelect.childElementCount === 0) {
      core.DIETS.forEach((value) => {
        const option = document.createElement("option");
        option.value = value;
        option.textContent = t(`dietOption_${value}`);
        dietSelect.appendChild(option);
      });
    }

    renderChips(
      el("customAltEquipment"),
      toOptions(core.EQUIPMENT_ITEMS),
      (value) => formDraft.equipment.includes(value),
      (value) => {
        formDraft.equipment = formDraft.equipment.includes(value)
          ? formDraft.equipment.filter((item) => item !== value)
          : [...formDraft.equipment, value];
        renderCustomAlternatives();
      }
    );

    renderChips(
      el("customAltCravings"),
      toOptions(CUSTOM_CRAVINGS, (value) => value.replace(/-/g, " ")),
      (value) => formDraft.cravings.includes(value),
      (value) => {
        formDraft.cravings = formDraft.cravings.includes(value)
          ? formDraft.cravings.filter((item) => item !== value)
          : [...formDraft.cravings, value];
        renderCustomAlternatives();
      }
    );

    el("customAltCancel").hidden = editingId === null;
    el("customAltSave").textContent = editingId === null ? t("customAltSave") : t("customAltUpdate");
  }

  // Remove one recipe against storage as it is now. The row is identified by id
  // AND content (ids are not guaranteed unique, and filtering on id alone would
  // take every sibling sharing it), nearest the rendered position. If another
  // tab already removed it, nothing is written.
  let recipeQueue = Promise.resolve();

  function removeRecipe(entry, renderedIndex) {
    recipeQueue = recipeQueue
      .then(async () => {
        await load();

        const found = findRecipe({ id: entry.id, key: JSON.stringify(entry), index: renderedIndex });

        if (found !== -1) {
          await save({
            customAlternatives: settings.customAlternatives.filter((_, position) => position !== found)
          }, "customAltNotice");

          if (editingId !== null && findRecipe(editingId) === -1) {
            editingId = null;
          }
        }

        renderCustomAlternatives();
      })
      .catch((error) => console.error("FitShield: could not remove the recipe", error));

    return recipeQueue;
  }

  const formDraft = { equipment: ["stove"], cravings: [] };

  function resetForm() {
    editingId = null;
    formDraft.equipment = ["stove"];
    formDraft.cravings = [];
    el("customAltForm").reset();
    el("customAltMinutes").value = "10";
    renderCustomAlternatives();
  }

  function startEditing(entry, index) {
    editingId = { id: entry.id, key: JSON.stringify(entry), index };
    formDraft.equipment = entry.equipment.slice();
    formDraft.cravings = entry.cravings.slice();

    el("customAltName").value = entry.title;
    el("customAltDescription").value = entry.description || "";
    el("customAltIngredients").value = entry.ingredients.join("\n");
    el("customAltSteps").value = entry.steps.join("\n");
    el("customAltMinutes").value = String(entry.totalMinutes);
    el("customAltDiet").value = entry.diet;

    renderCustomAlternatives();
    el("customAltName").focus();
  }

  const splitLines = (value) =>
    String(value || "")
      .split("\n")
      .map((line) => line.trim())
      .filter(Boolean);

  function wireCustomAlternatives() {
    if (!has("customAltForm")) {
      return;
    }

    el("customAltForm").addEventListener("submit", async (event) => {
      event.preventDefault();
      // An earlier "Saved" must not stand for this attempt.
      el("customAltNotice").textContent = "";

      // Fresh storage, and the edited recipe found by id: if it was removed in
      // the meantime the edit is saved as a new recipe, never over another one.
      try {
        await load();
      } catch (error) {
        console.error("FitShield: could not reload settings", error);
      }

      const editingPosition = editingId === null
        ? -1
        : findRecipe(editingId);
      const editing = editingPosition === -1 ? null : settings.customAlternatives[editingPosition];

      const result = core.sanitizeCustomAlternative({
        id: editing ? editing.id : undefined,
        name: el("customAltName").value,
        description: el("customAltDescription").value,
        ingredients: splitLines(el("customAltIngredients").value),
        steps: splitLines(el("customAltSteps").value),
        totalMinutes: el("customAltMinutes").value,
        diet: el("customAltDiet").value,
        equipment: formDraft.equipment,
        cravings: formDraft.cravings,
        categories: []
      });

      if (!result.ok) {
        // Errors are announced through a live region and name the field, so a
        // screen reader user learns what to fix without hunting.
        el("customAltNotice").textContent = result.errors
          .map((code) => t(code === "nameRequired" ? "customAltErrorName" : "customAltErrorSteps"))
          .join(" ");

        el(result.errors.includes("nameRequired") ? "customAltName" : "customAltSteps").focus();
        return;
      }

      // The core keeps only the first CUSTOM_LIMITS.total entries, so one more
      // would be dropped on read. The form keeps what was typed.
      const cap = core.CUSTOM_LIMITS.total;

      if (!editing && settings.customAlternatives.length >= cap) {
        el("customAltNotice").textContent = tOr(
          "customAltLimitReached",
          `You've reached the limit of ${cap} custom alternatives. Remove one to add another.`,
          [String(cap)]
        );
        renderCustomAlternatives();
        return;
      }

      // Replace the row being edited IN PLACE. Rebuilding the list as
      // "everything whose id differs, plus the edited copy" collapsed every
      // entry sharing that id into one, and moved an edited entry to the end of
      // the user's own list for no reason.
      const next = settings.customAlternatives.slice();

      if (editing) {
        next[editingPosition] = result.value;
      } else {
        next.push(result.value);
      }

      if (!(await save({ customAlternatives: next }, "customAltNotice"))) {
        renderCustomAlternatives();
        return;
      }

      el("customAltNotice").textContent = t("customAltSaved", [result.value.title]);
      resetForm();
    });

    el("customAltCancel").addEventListener("click", () => {
      el("customAltNotice").textContent = "";
      resetForm();
    });
  }

  // ---------------------------------------------------------------------------
  // Weekly recap
  // ---------------------------------------------------------------------------

  async function renderRecap() {
    if (!has("recapBody")) {
      return;
    }

    const body = el("recapBody");
    body.replaceChildren();
    el("recapEnabled").checked = settings.recapEnabled;

    if (!settings.recapEnabled) {
      const note = document.createElement("p");
      note.className = "pref-note";
      note.textContent = t("recapHidden");
      body.appendChild(note);
      return;
    }

    // Seven days, and only seven days. `weeklyRecap` takes no options: it used
    // to accept `blockedByCategory` — a LIFETIME running map with no per-day
    // buckets — and return a `topCategory` that this panel rendered under a
    // heading reading "This week", as the raw storage key ("fast_casual") while
    // the list a few sections up rendered "Fast Casual". Both the lifetime
    // figure and the raw identifier are gone; the all-time breakdown is still
    // shown, honestly labelled, in Settings' "Most blocked categories".
    const recap = core.weeklyRecap(settings.stats, Date.now());

    if (!recap.hasActivity) {
      const note = document.createElement("p");
      note.className = "pref-note";
      note.textContent = t("recapNoActivity");
      body.appendChild(note);
      return;
    }

    // Counts only. No score, no streak, no ranking, no projection.
    //
    // `recapPasses` (passesUsed) was here beside `recapContinued`. Every exit
    // from the block page to the interrupted brand goes through grantPass, and
    // grantPass is the only writer of either counter — it writes both, back to
    // back — so the two numbers are mathematically incapable of differing.
    // Printing them side by side invited the reader to draw a conclusion from an
    // agreement guaranteed by construction ("some continues happened without a
    // pass"), and padded the panel with a figure that is not a second
    // observation. The popup's recap already shows only the continue count; this
    // panel now matches it.
    const figures = [
      ["recapInterrupted", recap.totals.interruptions],
      ["recapLeft", recap.totals.left],
      ["recapContinued", recap.totals.continued],
      ["recapSelected", recap.totals.alternativesSelected],
      ["recapMade", recap.totals.alternativesMade]
    ];

    figures.forEach(([key, value]) => {
      const row = document.createElement("div");
      row.className = "recap-figure";

      const label = document.createElement("span");
      label.textContent = t(key);

      const number = document.createElement("span");
      number.className = "recap-value";
      number.textContent = String(value);

      row.append(label, number);
      body.appendChild(row);
    });
  }

  function wireRecap() {
    if (!has("recapEnabled")) {
      return;
    }

    el("recapEnabled").addEventListener("change", async (event) => {
      await save({ recapEnabled: event.target.checked }, "recapNotice");
      renderRecap();
    });
  }

  // ---------------------------------------------------------------------------
  // Preview
  // ---------------------------------------------------------------------------

  // Real site keys, so the preview exercises the same resolution path a genuine
  // interruption does — while ?preview=1 keeps every recording path inert.
  const PREVIEW_SITES = [
    { key: "delivery-doordash-com", labelKey: "previewDelivery" },
    { key: "fast-food-dominos-com", labelKey: "previewPizza" },
    { key: "fast-food-kfc-com", labelKey: "previewChicken" },
    { key: "fast-food-starbucks-com", labelKey: "previewCoffee" }
  ];

  function wirePreview() {
    if (!has("previewCategory")) {
      return;
    }

    const select = el("previewCategory");
    select.replaceChildren();
    PREVIEW_SITES.forEach((site) => {
      const option = document.createElement("option");
      option.value = site.key;
      option.textContent = t(site.labelKey);
      select.appendChild(option);
    });

    el("openPreview").addEventListener("click", () => {
      const url = new URL(chrome.runtime.getURL("warning.html"));
      url.searchParams.set("site", select.value);
      url.searchParams.set("preview", "1");
      window.open(url.toString(), "_blank", "noopener");
    });

    el("openDiagnostics").addEventListener("click", () => {
      window.open(chrome.runtime.getURL("diagnostics.html"), "_blank", "noopener");
    });
  }

  // ---------------------------------------------------------------------------
  // Reporting
  // ---------------------------------------------------------------------------

  const REPORT_TYPES = [
    { value: "missing-site", labelKey: "reportMissingSite" },
    { value: "false-positive", labelKey: "reportFalsePositive" },
    { value: "wrong-category", labelKey: "reportWrongCategory" },
    { value: "broken-alternative", labelKey: "reportBrokenAlternative" },
    { value: "wrong-diet-label", labelKey: "reportWrongDiet" },
    { value: "wrong-allergen-label", labelKey: "reportWrongAllergen" },
    { value: "bad-instructions", labelKey: "reportBadInstructions" },
    { value: "suggest-alternative", labelKey: "reportSuggestAlternative" }
  ];

  // The version of the alternatives catalog: what ties a "broken alternative" or
  // "bad instructions" report to the data it was about. Best-effort and never a
  // hard dependency.
  //
  // Settings did not load recipes.js, and nothing here ever asked it to load the
  // catalog, so every report copied from Settings said "Catalog version: not
  // loaded". settings.html now loads recipes.js, and wireReport asks it for the
  // packaged catalog once (a file inside the extension, the same read the block
  // page makes) and re-renders the report when it arrives.
  function catalogVersion() {
    try {
      const catalog = typeof FitShieldRecipes !== "undefined" ? FitShieldRecipes.getCatalog() : null;
      return (catalog && catalog.version) || "not loaded";
    } catch (error) {
      return "not loaded";
    }
  }

  // What a hostname looks like once core.redactReportSubject has reduced the
  // input to a domain. Same shape the core tests for.
  const DOMAIN_SHAPE = /^[a-z0-9.-]+\.[a-z]{2,}$/;

  /**
   * The note printed above this field promises, unconditionally, that "query
   * strings are stripped and only the domain is included".
   *
   * `core.redactReportSubject` reduces every input that PARSES as a URL to its
   * host, which covers pasted links, intranet hosts and localhost pages. What it
   * cannot reduce it returns verbatim, correctly — free text is a label, not a
   * URL, and truncating it would mangle a perfectly good subject like
   * "pizza w/ extra cheese".
   *
   * But a link pasted into a sentence ("ordered from intranet/checkout?token=x
   * and it broke") does not parse as a URL and so reaches that fallback with its
   * query string intact. A privacy-first product does not print a guarantee next
   * to a field and then keep the token, so drop any query/fragment tail here.
   * Only `?` and `#` — never a path separator, which appears in ordinary prose.
   */
  function redactSubject(value) {
    const redacted = core.redactReportSubject(value);

    if (DOMAIN_SHAPE.test(redacted)) {
      return redacted.slice(0, 253);
    }

    return core.cleanText(redacted.replace(/[?#][\s\S]*$/, ""), 120);
  }

  function buildReport() {
    const type = el("reportType").value;
    const subject = redactSubject(el("reportSubject").value);
    const details = core.cleanText(el("reportDetails").value, 800);
    const version =
      typeof chrome !== "undefined" && chrome.runtime && chrome.runtime.getManifest
        ? chrome.runtime.getManifest().version
        : "";

    const lines = [
      `FitShield report: ${type}`,
      `Subject: ${subject || "(not given)"}`,
      `Extension version: ${version}`,
      `Catalog version: ${catalogVersion()}`,
      "",
      "Details:",
      details || "(none)"
    ];

    return lines.join("\n");
  }

  let copySequence = 0;
  const COPY_DEADLINE_MS = 2000;

  function renderReport() {
    if (!has("reportPreview")) {
      return;
    }

    // Shown verbatim, so what the user sees IS what would be sent.
    el("reportPreview").textContent = buildReport();

    // Any earlier "Copied" notice described the old text.
    copySequence += 1;
    if (has("reportNotice")) {
      el("reportNotice").textContent = "";
    }
  }

  function wireReport() {
    if (!has("reportType")) {
      return;
    }

    const select = el("reportType");
    select.replaceChildren();
    REPORT_TYPES.forEach((type) => {
      const option = document.createElement("option");
      option.value = type.value;
      option.textContent = t(type.labelKey);
      select.appendChild(option);
    });

    ["reportType", "reportSubject", "reportDetails"].forEach((id) => {
      el(id).addEventListener("input", renderReport);
      el(id).addEventListener("change", renderReport);
    });

    el("reportCopy").addEventListener("click", async () => {
      const text = buildReport();
      const mine = ++copySequence;
      el("reportNotice").textContent = "";
      let timer;

      try {
        const deadline = new Promise((resolve, reject) => {
          timer = setTimeout(() => reject(new Error("clipboard timeout")), COPY_DEADLINE_MS);
        });
        await Promise.race([Promise.resolve().then(() => navigator.clipboard.writeText(text)), deadline]);
        if (mine === copySequence) {
          el("reportNotice").textContent = t("reportCopied");
        }
      } catch (error) {
        // Clipboard access can be refused or hang; the text is already on screen
        // and selectable, so say that rather than failing silently.
        if (mine === copySequence) {
          el("reportNotice").textContent = t("reportCopyFailed");
          el("reportPreview").focus();
        }
      } finally {
        clearTimeout(timer);
      }
    });

    // There is deliberately no second action. A "mail draft" button used to sit
    // here targeting reports@fitshield.net; that domain publishes no MX record,
    // so the draft had nowhere to go. The report is composed locally, shown
    // verbatim, and copied on request — the user chooses where it goes, and
    // FitShield never transmits anything.

    renderReport();

    if (typeof FitShieldRecipes !== "undefined" && typeof FitShieldRecipes.loadCatalog === "function") {
      FitShieldRecipes.loadCatalog().then(renderReport, () => {});
    }
  }

  // ---------------------------------------------------------------------------
  // Boot
  // ---------------------------------------------------------------------------

  async function renderAll() {
    renderFriction();
    renderSchedule();
    renderKitchen();
    renderCustomAlternatives();
    await renderRecap();
  }

  // "Your stats" (settings.js) re-renders on chrome.storage.onChanged; this file
  // registered no listener at all, so with Settings open in one window and a
  // blocked site interrupted in another, the card at the top of the page ticked
  // up while the "This week" panel below it stayed frozen until a reload. Two
  // panels sourced from the same `stats` object, on one screen, showing
  // different numbers for the same event is what makes a customer stop trusting
  // both.
  //
  // Deliberately narrow: ONLY the keys the recap is made of, and only the recap
  // is re-rendered. The schedule and custom-alternative editors are live text
  // and time inputs, and rebuilding them from another tab's write would take the
  // focus out from under someone mid-edit — a cure worse than the disagreement.
  // A failure here is logged rather than thrown: this is a refresh, not a load
  // path.
  //
  // The re-render used to go through `load()` first, which is
  // `chrome.storage.local.get(null)` — the whole store, including all three
  // unbounded blockedBy* maps and every custom site — followed by a full
  // `core.readSettings` of it, to repaint one panel. The worker records a stats
  // write on EVERY interruption, so with Settings open that was a complete
  // storage read and a complete settings normalization per interruption. The
  // change notification already carries the new value of the key that changed,
  // so the two fields the recap actually reads are updated in place from it,
  // normalized through the same core helpers `readSettings` uses so the shape is
  // identical (including the absent/removed case: no stats becomes empty totals,
  // and a missing recapEnabled reads as on). This is the idiom settings.js's own
  // onChanged handler already uses for `stats`.
  function watchStorage() {
    if (typeof chrome === "undefined" || !chrome.storage || !chrome.storage.onChanged) {
      return;
    }

    chrome.storage.onChanged.addListener((changes, area) => {
      if (area !== "local" || !settings) {
        return;
      }

      let affectsRecap = false;

      if (changes.stats) {
        const raw = core.safeObject(changes.stats.newValue);

        settings.stats = {
          totals: core.normalizeStatTotals(raw.totals),
          history: core.normalizeStatHistory(raw.history)
        };
        affectsRecap = true;
      }

      if (changes.recapEnabled) {
        settings.recapEnabled = changes.recapEnabled.newValue !== false;
        affectsRecap = true;
      }

      if (!affectsRecap) {
        return;
      }

      renderRecap()
        .catch((error) => console.error("FitShield: could not refresh the weekly recap", error));
    });
  }

  async function initialize() {
    await load();

    wireFriction();
    wireSchedule();
    wireKitchen();
    wireCustomAlternatives();
    wireRecap();
    wirePreview();
    wireReport();
    watchStorage();

    await renderAll();
  }

  if (typeof FitShieldI18n !== "undefined" && FitShieldI18n.onChange) {
    FitShieldI18n.onChange(() => {
      if (settings) {
        renderAll();
      }
    });
  }

  const ready =
    typeof FitShieldI18n !== "undefined" && FitShieldI18n.ready ? FitShieldI18n.ready : Promise.resolve();

  ready.then(initialize).catch((error) => console.error("FitShield: preferences failed to start", error));
})();
