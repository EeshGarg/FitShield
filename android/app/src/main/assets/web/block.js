/**
 * FitShield native block screen logic. Talks to the platform-agnostic fitshield.*
 * API (android-shim.js) for stats/recipes/theme, plus the block-specific
 * `AndroidBlock` bridge (BlockActivity) for the blocked brand + the leave /
 * temporary-unlock / open-FitShield actions. Mirrors the extension's block page.
 */
(function () {
  "use strict";

  const fs = self.fitshield;
  const AB = self.AndroidBlock || null;
  const $ = (id) => document.getElementById(id);
  const el = (tag, cls, text) => { const e = document.createElement(tag); if (cls) e.className = cls; if (text != null) e.textContent = text; return e; };
  const t = (k, s) => (self.FitShieldI18n ? self.FitShieldI18n.t(k, s) : k);
  // Localized string with an English fallback (t() answers with the KEY when a
  // catalog lacks it). The fallback takes $1..$9 placeholders like a catalog message.
  const tr = (key, fallback, subs) => {
    const value = t(key, subs);
    if (value && value !== key) return value;
    const list = subs == null ? [] : (Array.isArray(subs) ? subs : [subs]);
    return String(fallback).replace(/\$([1-9])|\$\$/g, (m, n) => (m === "$$" ? "$" : (list[Number(n) - 1] == null ? "" : String(list[Number(n) - 1]))));
  };

  function locale() {
    const ui = (self.FitShieldI18n && self.FitShieldI18n.getLanguage) ? self.FitShieldI18n.getLanguage() : "";
    return (ui || "en").replace(/_/g, "-");
  }

  function info() {
    try {
      const parsed = AB ? JSON.parse(AB.getInfo()) : {};
      return parsed && typeof parsed === "object" ? parsed : {};
    } catch (e) { return {}; }
  }
  // The pause when the bridge cannot say what the user configured: friction
  // fails closed, so an unreadable setting never means "no pause".
  const DEFAULT_TIMER_SECONDS = 60;
  function pauseSeconds(meta) {
    if (!AB) return 0;
    const n = Number(meta.timerSeconds);
    const t = meta.timerSeconds;
    const usable = (typeof t === "number" || (typeof t === "string" && t.trim() !== "")) && Number.isFinite(n) && n >= 0;
    return usable ? n : DEFAULT_TIMER_SECONDS;
  }

  // What was blocked, in CURATED terms — the same vocabulary the extension's
  // block page and the recipe selector speak.
  //
  // `meta.category` is the APP GROUPING (delivery / fast_food / restaurant /
  // grocery / coffee / dessert / meal_kit). It decides whether to interrupt at
  // all, and it is coarse by design: roughly two thirds of all shipped packages
  // are `fast_food`. It is not a food category and must never be used as one — a
  // bubble-tea shop, a pizza chain and a burger chain are all `fast_food`.
  const foodCategory = (meta) => meta.foodCategory || meta.category || "";

  // Same namer the extension's block page and Settings use, from the i18n.js
  // this page loads above. The COPY table below is TONE — a title and a nudge
  // for eight categories — and it was doing double duty as the category NAME,
  // which it is not equipped for: the curated data carries 37 categories, so
  // `copyFor` answered the other 29 with COPY.fast_food and a blocked tea shop
  // was labelled "Fast food", in English, in all 83 locales.
  function categoryName(id) {
    return (self.FitShieldI18n && self.FitShieldI18n.categoryName)
      ? self.FitShieldI18n.categoryName(id)
      : String(id || "");
  }

  // ---- theme (respect the user's stored dark/light + custom colors) ---------
  // Uses the shared FitShieldTheme (theme.js) — same application as the dashboard.
  async function applyTheme() {
    if (self.FitShieldTheme) { try { await self.FitShieldTheme.applyStored(fs.storage); } catch (e) {} }
  }
  if (self.FitShieldTheme) self.FitShieldTheme.watchSystem(applyTheme);

  // ---- category-aware messaging --------------------------------------------
  // One entry per APP GROUPING (= one per Settings pill). Kept exactly in step
  // with tools/generate-android-packages.js APP_CATEGORIES by
  // test/android-controls.test.js — a missing entry silently borrows fast_food's
  // tone, and a surplus entry is copy no blocked app can ever reach.
  //
  // The WORDS live in the locale catalogs (androidBlockTitle<Category> takes the
  // app name as $1, androidBlockMessage<Category>); the English here is the
  // fallback for a catalog that does not have them yet. The category NAME on the
  // badge is not here: it comes from FitShieldI18n.categoryName.
  const COPY = {
    delivery: {
      titleKey: "androidBlockTitleDelivery",
      title: "Skip the $1 order?",
      messageKey: "androidBlockMessageDelivery",
      message: "Delivery fees, tips, and the wait add up fast. A quick homemade option is minutes away — and the numbers below are proof it's working."
    },
    fast_food: {
      titleKey: "androidBlockTitleFastFood",
      title: "Before you open $1",
      messageKey: "androidBlockMessageFastFood",
      message: "The craving passes fast. Something lighter you make yourself will feel better in twenty minutes. Here's an idea to get you started."
    },
    restaurant: {
      titleKey: "androidBlockTitleRestaurant",
      title: "Before you open $1",
      messageKey: "androidBlockMessageRestaurant",
      message: "A mindful minute now. You've already saved plenty by cooking in — keep it going."
    },
    grocery: {
      titleKey: "androidBlockTitleGrocery",
      title: "Opening $1?",
      messageKey: "androidBlockMessageGrocery",
      message: "A quick moment before you shop. Stick to what you planned — your stats below show it pays off."
    },
    coffee: {
      titleKey: "androidBlockTitleCoffee",
      title: "Skip the $1 run?",
      messageKey: "androidBlockMessageCoffee",
      message: "A cup made at home costs pennies and skips the queue. The numbers below show how fast it adds up."
    },
    dessert: {
      titleKey: "androidBlockTitleDessert",
      title: "Before you open $1",
      messageKey: "androidBlockMessageDessert",
      message: "Sweet cravings pass quickly. A moment now beats the sugar dip later — here's a lighter idea."
    },
    meal_kit: {
      titleKey: "androidBlockTitleMealKit",
      title: "Opening $1?",
      messageKey: "androidBlockMessageMealKit",
      message: "You likely have what you need already. Something simple from your own kitchen wins — your stats prove it."
    }
  };
  const copyFor = (cat) => COPY[cat] || COPY.fast_food;

  // ---- stats (one observed count, same as the dashboard) -------------------
  //
  // This screen used to show the interruption count, that count multiplied by an
  // assumed meal price as "Estimated savings", and a running total of an assumed
  // per-meal calorie figure. Two of the three were arithmetic on an assumption
  // presented as an outcome; the extension deleted both in 0.55 and said why.
  // What is left is the number the app actually observed. By the time this
  // renders, BlockActivity has already recorded the pause the user is looking
  // at, so the figure includes this one.
  async function renderStats() {
    const d = await fs.stats.get();
    $("visits").textContent = (Number(d.blockedVisits) || 0).toLocaleString(locale());
  }

  // ---- one quick recipe alternative ----------------------------------------
  // ---- block reason + schedule status --------------------------------------
  // The reason line was an English template literal, so it stayed English on a
  // Japanese phone however well the rest of the screen was translated — and it
  // lower-cased an English label to build it, which no other language can be
  // asked to do. One key, one placeholder, the localized category name in it.
  function renderReason(category) {
    const name = categoryName(category);
    $("reason").textContent = name ? t("blockReasonAppCategory", [name]) : "";
  }
  async function renderSchedule() {
    const el = $("sched");
    if (!el) return;
    const s = await fs.storage.get(["scheduleEnabled", "scheduleStart", "scheduleEnd"]);
    el.hidden = false;
    // The no-schedule branch said "Blocking is on whenever app blocking is
    // enabled" — true by definition, and therefore telling the reader nothing
    // about the one thing this line exists for: WHEN blocking applies. It was
    // also hardcoded English on a screen that is otherwise fully localized, the
    // exact fault renderReason above was rewritten to stop committing.
    // scheduleAlwaysSummary already says it, and already ships in all 83 locales.
    el.textContent = s.scheduleEnabled
      ? tr("androidScheduleWindow", "On your schedule · $1–$2", [s.scheduleStart || "18:00", s.scheduleEnd || "23:00"])
      : t("scheduleAlwaysSummary", []);
  }

  // The SAME formatter and keys warning.js uses, so one duration reads the same
  // on both platforms.
  function formatTime(minutes) {
    const value = Number(minutes) || 0;
    if (value < 60) return t("timeMinutes", [String(value)]);
    const hours = Math.floor(value / 60);
    const rest = value % 60;
    return rest === 0 ? t("timeHours", [String(hours)]) : t("timeHoursMinutes", [String(hours), String(rest)]);
  }
  function recipeCard(r) {
    const card = el("div", "recipe");
    card.appendChild(el("h4", null, r.title));
    // Named `metaLine`, not `meta`: `meta` is the bridge payload everywhere else
    // in this file, and a second thing wearing that name here is how a reader —
    // and the guard in test/android-block.test.js that checks every `meta.*`
    // block.js reads against the keys getInfo() sends — loses the thread.
    // Two dead references in one line. `recipeTimeLabel` / `recipeCaloriesLabel`
    // are not keys any locale defines, so this rendered those names verbatim on
    // a device; and `r.timeMinutes` / `r.calories` are not fields any catalog
    // entry has (they are `totalMinutes` and `calorieRange`), so both were
    // undefined regardless. Duration now uses warning.js's formatter and keys.
    // The calorie chip is gone: the extension shows none, and this is not a
    // calorie app.
    const metaLine = [formatTime(r.totalMinutes)];
    card.appendChild(el("div", "m", metaLine.join(" · ")));
    if (r.description) card.appendChild(el("div", "note", r.description));
    return card;
  }

  async function renderRecipe() {
    const R = self.FitShieldRecipes;

    if (!R || !R.primeCatalog || !R.selectAlternative) {
      return;
    }

    let doc = null;
    try { doc = await fs.recipes.load(); } catch (e) {}
    if (!doc) return;

    // The SAME shared module and the SAME entry point as the extension block
    // page — extension/warning.js calls selectAlternative with exactly this
    // shape. It used to call R.selectRecipes, which had been deleted from the
    // module; the truthy guard around it meant nothing failed, it just fell
    // through to a fallback that picked by the LENGTH of the brand id. So
    // McDonald's and Starbucks were answered with the same dish, and Domino's
    // with a chicken sandwich, under a comment claiming this was category-aware.
    //
    // Restoring the call was necessary and not sufficient. It was fed
    // `meta.category` — the app GROUPING — plus `meta.type` and
    // `meta.specialties`, neither of which getInfo() returned, so on a real
    // device the selector was asked `fast_food, undefined, undefined` for most of
    // the catalog. Measured at the time: 963 of 1,511 packages received the
    // identical two answers — a bubble-tea shop, a sandwich chain and a burger chain were all
    // answered with microwave nachos and a microwave mug pizza. The only reason
    // that survived review is that the test drove the selector with blocklist
    // entries — a shape the bridge has never produced.
    //
    // The catalog is primed rather than loaded, because the module's own loader
    // needs chrome.runtime or Node's fs and a WebView has neither.
    R.primeCatalog(doc);

    const meta = info();
    const picks = [];
    const seen = new Set();

    // Two ideas, as before — stepped through the same ranking the extension
    // uses rather than pulled from two hardcoded diet buckets.
    for (let rotation = 0; rotation < 6 && picks.length < 2; rotation++) {
      const selection = R.selectAlternative(
        {
          key: meta.brandId,
          category: foodCategory(meta),
          type: meta.foodType,
          specialties: meta.specialties
        },
        {},
        { rotation, seed: meta.brandId }
      );

      if (!selection || !selection.entry || seen.has(selection.entry.id)) {
        continue;
      }

      seen.add(selection.entry.id);
      picks.push(selection.entry);
    }

    if (!picks.length) return;

    $("recipeList").replaceChildren(...picks.map(recipeCard));
    $("recipeWrap").hidden = false;
  }

  // ---- timer + actions ------------------------------------------------------
  // The countdown is kept for EVERYONE. Reduced motion changes how the pause is
  // drawn, never whether there is one: extension/warning.js keeps the timer under
  // prefers-reduced-motion and skips only the ring animation, and this button label
  // has no animation to skip. Screen-reader users get the same milestones the
  // extension announces (60/30/10/5/0 s) through a visually hidden status region,
  // using its existing keys.
  const ANNOUNCE_AT = new Set([60, 30, 10, 5, 0]);
  function announce(text) {
    const node = $("timerAnnounce");
    if (node) node.textContent = text;
  }
  // Opt-in pass limit. `refused` is true once the daily limit or cooldown says no;
  // the button then stays disabled whatever the timer does.
  let refused = false;
  let counting = false; // the pause countdown is still running
  let refusalTimer = 0;
  const MAX_WAIT_MS = 6 * 60 * 60 * 1000; // setTimeout caps near 24.8 days; re-armed when it fires early
  const REQUERY_MS = 60 * 1000; // a refusal with no known end time is re-checked this often
  // Ends the refusal: message gone, button usable unless the pause still counts.
  function clearRefusal() {
    clearTimeout(refusalTimer);
    refused = false;
    const msg = $("passLimitMsg");
    if (msg) { msg.textContent = ""; msg.hidden = true; }
    const btn = $("openAnyway");
    if (!counting) btn.disabled = false;
  }
  // Clears the refusal once nextPassAt has passed, so a user who waited out the
  // cooldown on this screen is not stuck until they reopen it. With no usable end
  // time it asks the bridge again after REQUERY_MS instead, so it cannot stick.
  function armRefusalTimer(at) {
    clearTimeout(refusalTimer);
    const left = Number(at) - Date.now();
    if (!(Number(at) > 0)) {
      refusalTimer = setTimeout(() => {
        const next = Number(info().nextPassAt) || 0;
        if (next > Date.now()) showRefusal(refusalReason, next);
        else clearRefusal();
      }, REQUERY_MS);
      return;
    }
    if (!(left > 0)) { clearRefusal(); return; }
    refusalTimer = setTimeout(() => {
      if (Number(at) > Date.now()) { armRefusalTimer(at); return; }
      clearRefusal();
    }, Math.min(left, MAX_WAIT_MS));
  }
  const clock = (ms) => new Date(Number(ms) || 0).toLocaleTimeString(locale(), { hour: "numeric", minute: "2-digit" });
  let refusalReason = "cooldown";
  function showRefusal(reason, at) {
    // A time that has already passed means the refusal is over: nothing to show.
    if (Number(at) > 0 && Number(at) <= Date.now()) { clearRefusal(); return; }
    refused = true;
    refusalReason = reason;
    const known = Number(at) > 0;
    const time = clock(at);
    const text = reason === "daily-limit"
      ? (known ? tr("passLimitReached", "You've used today's passes. More are available at $1.", [time])
               : tr("passLimitReachedNoTime", "You've used today's passes."))
      : (known ? tr("passCooldownActive", "Next pass available at $1.", [time])
               : tr("passCooldownActiveNoTime", "The next pass is not available yet."));
    const msg = $("passLimitMsg");
    if (msg) { msg.hidden = false; msg.textContent = ""; msg.textContent = text; }
    const btn = $("openAnyway");
    btn.disabled = true;
    btn.setAttribute("aria-describedby", "passLimitMsg");
    armRefusalTimer(at);
  }
  // From getInfo(): a pass is unavailable now when nextPassAt is in the future.
  // passesLeftToday === 0 means the daily limit; otherwise it is the cooldown.
  function applyInfoLimit(meta) {
    const at = Number(meta.nextPassAt) || 0;
    if (at > Date.now()) showRefusal((typeof meta.passesLeftToday === "number" && meta.passesLeftToday === 0) ? "daily-limit" : "cooldown", at);
  }
  // unlock() answers a JSON string. Anything that is not a parsable refusal
  // (an older bridge returned nothing) is treated as granted, as before.
  function parseUnlock(raw) {
    try {
      const r = typeof raw === "string" ? JSON.parse(raw) : raw;
      return r && typeof r === "object" ? r : { ok: true };
    } catch (e) { return { ok: true }; }
  }

  function startTimer(seconds, unlockMinutes, appName) {
    const btn = $("openAnyway");
    const enable = () => {
      counting = false;
      btn.disabled = refused;
      btn.textContent = tr("androidOpenApp", "Open $1", [appName]);
    };
    if (!seconds || seconds <= 0) { enable(); return; }
    let left = seconds;
    counting = true;
    btn.disabled = true;
    const tick = () => {
      if (ANNOUNCE_AT.has(left)) {
        announce(left === 0 ? t("timerDoneAnnounce") : t("timerRemainingAnnounce", [String(left)]));
      }
      if (left <= 0) { enable(); return; }
      // Countdown lives in the button label (there is no separate ring); the
      // verb is localized and the app name / seconds stay verbatim.
      btn.textContent = tr("androidOpenAppCountdown", "Open $1 · $2s", [appName, String(left)]);
      left -= 1;
      setTimeout(tick, 1000);
    };
    tick();
  }

  function start() {
    const meta = info();
    const name = meta.displayName || tr("androidThisApp", "this app");
    // TONE is keyed on the app grouping — COPY has one entry per Settings pill,
    // and the grouping is the thing that always resolves to one of them.
    const copy = copyFor(meta.category);
    // The BADGE names what the place is, so it takes the curated category: a
    // bubble-tea shop reads "Tea", not "Fast food". Swapping the COPY table for
    // FitShieldI18n.categoryName fixed the mechanism but kept feeding it the
    // grouping, so on a device that tea shop was still labelled "Fast food".
    $("catLabel").textContent = categoryName(foodCategory(meta)) || categoryName(meta.category) || tr("androidMindfulPause", "Mindful moment");
    $("title").textContent = tr(copy.titleKey, copy.title, [name]);
    $("message").textContent = tr(copy.messageKey, copy.message);
    // The REASON names the switch that caused the interruption, so it stays on
    // the grouping — AppBlockPolicy.categoryEnabled switches on exactly that, and
    // "Tea apps are blocked" would send the user hunting for a Tea pill that
    // Settings does not offer.
    renderReason(meta.category);
    document.documentElement.classList.add("on"); // warm accent bloom

    applyTheme();
    renderStats();
    renderSchedule();
    renderRecipe();
    applyInfoLimit(meta);
    startTimer(pauseSeconds(meta), Number(meta.unlockMinutes) || 5, name);

    // The buttons carry data-i18n in block.html, so they are already localized by
    // the time this runs ("Go back" is the extension's own key).

    $("notNow").addEventListener("click", () => { if (AB) AB.leave(); });
    let unlocking = false; // one tap spends one pass: a second tap must not reach native
    $("openAnyway").addEventListener("click", () => {
      const btn = $("openAnyway");
      if (!AB || unlocking || btn.disabled || refused) return;
      unlocking = true;
      btn.disabled = true;
      let r;
      try {
        r = parseUnlock(AB.unlock(Number(meta.unlockMinutes) || 5));
      } catch (e) {
        unlocking = false;
        if (!counting && !refused) btn.disabled = false;
        const msg = $("passLimitMsg");
        if (msg) { msg.hidden = false; msg.textContent = tr("androidUnlockFailed", "Couldn't open the app. Try again."); }
        return;
      }
      if (r.ok === false) {
        // Raced a pass used elsewhere, or a cooldown began: nothing unlocked.
        unlocking = false;
        showRefusal(r.reason === "daily-limit" ? "daily-limit" : "cooldown", r.resetsAt || r.availableAt || r.nextPassAt);
        btn.textContent = tr("androidOpenAnyway", "Open anyway");
      } else {
        // Granted: the activity is closing. The latch stays set so a second tap
        // cannot spend another pass; the button is not left looking dead.
        btn.disabled = false;
      }
    });
    $("openFs").addEventListener("click", () => { if (AB) AB.openFitShield(); });
    const lm = $("learnMore");
    if (lm) lm.addEventListener("click", (e) => { e.preventDefault(); if (fs.tabs && fs.tabs.create) fs.tabs.create("https://fitshield.net"); });
  }

  if (!fs) { start(); return; }
  if (self.FitShieldI18n && self.FitShieldI18n.ready) self.FitShieldI18n.ready.then(start, start);
  else start();
})();
