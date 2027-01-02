/**
 * FitShield Android UI logic. Talks ONLY to the platform-agnostic fitshield.*
 * API (implemented by android-shim.js over the narrow native bridge) plus the
 * reused FitShieldI18n module. No chrome.*, no direct
 * Android calls. Settings are persisted via fitshield.storage; the Android app
 * blocks food-delivery APPS only (websites are the browser extension's job).
 */
(function () {
  "use strict";

  const fs = self.fitshield;
  const t = (k, s) => (self.FitShieldI18n ? self.FitShieldI18n.t(k, s) : k);
  // Localized string with an English fallback. FitShieldI18n.t answers with the
  // KEY when nothing resolves, so a string whose key is not in a catalog yet
  // would otherwise render as an identifier. The fallback also takes $1..$9
  // placeholders, exactly as a catalog message does.
  const tr = (key, fallback, subs) => {
    const value = t(key, subs);
    if (value && value !== key) return value;
    const list = subs == null ? [] : (Array.isArray(subs) ? subs : [subs]);
    return String(fallback).replace(/\$([1-9])|\$\$/g, (m, n) => (m === "$$" ? "$" : (list[Number(n) - 1] == null ? "" : String(list[Number(n) - 1]))));
  };
  const $ = (id) => document.getElementById(id);
  const el = (tag, cls, text) => { const e = document.createElement(tag); if (cls) e.className = cls; if (text != null) e.textContent = text; return e; };
  // Write only when there is something different to write — the rule
  // extension/popup.js states outright, and the reason is the same here: an
  // unconditional `textContent` assignment destroys the existing text node and
  // builds a new one. Most callers below sit on the 2s status poll, where the
  // string is identical to the one already on screen almost every time.
  const setText = (node, text) => { if (node && node.textContent !== text) node.textContent = text; };

  // ---- native action feedback ------------------------------------------------
  // The native bridge reports every failure (and the final outcome of export and
  // import) as a `fitshield:native-result` event; android-shim.js also rejects a
  // failed storage write. Both end up here, in one polite live region, so a failed
  // save is never presented as a success. Writing the same text twice is a no-op,
  // so the event and the rejection of one failure announce once.
  // reason -> [message key, English fallback]
  const NATIVE_FAILURES = {
    consent_required: ["androidFailureConsentRequired", "Read and accept the accessibility explanation first."],
    no_activity: ["androidFailureNoActivity", "FitShield isn\u2019t ready for that right now. Try again."],
    cannot_open: ["androidFailureCannotOpen", "Couldn\u2019t open that on this device."],
    blocked_url: ["androidFailureBlockedUrl", "That link can\u2019t be opened from FitShield."],
    protected_key: ["androidFailureProtectedKey", "That setting can\u2019t be changed from here."],
    save_failed: ["androidFailureSaveFailed", "Couldn\u2019t save that. Your phone\u2019s storage may be full."],
    write_failed: ["androidFailureWriteFailed", "Couldn\u2019t write the backup file. Pick another location and try again."],
    no_handler: ["androidFailureNoHandler", "No app on this phone can handle that."],
    too_large: ["androidFailureTooLarge", "That file is too large to be a FitShield backup."],
    too_large_after_merge: ["androidFailureTooLargeAfterMerge", "Nothing was changed. After restoring this backup, your data would be too large to back up again."],
    newer_format: ["androidFailureNewerFormat", "That backup was made by a newer version of FitShield. Update FitShield and try again."],
    no_settings: ["androidFailureNoSettings", "That file has no FitShield settings in it."],
    invalid_backup: ["androidFailureInvalidBackup", "That file isn\u2019t a valid FitShield backup."],
    // The app dropped the held file when it left the screen; the file itself is fine.
    import_expired: ["importExpired", "The file is no longer open. Choose it again to restore."],
    // The app restarted while the save picker was open, so no file was written.
    export_expired: ["exportExpired", "FitShield restarted before the encrypted backup could be saved, so nothing was written. Export again."],
    // A refused pass-limit write; the fields are then redrawn from storage.
    invalid_value: ["saveFailedNotice", "Could not save that change. Showing what is stored."],
    bridge_error: ["androidFailureBridgeError", "Couldn\u2019t reach the app. Try again."],
    // Encrypted backup (the codes native reports and the page raises itself).
    passphraseEmpty: ["backupError_passphraseEmpty", "Enter a passphrase."],
    passphraseMismatch: ["backupError_passphraseMismatch", "The two passphrases do not match."],
    passphraseInvalid: ["backupError_passphraseInvalid", "That passphrase contains a character that cannot be encoded. Use a different passphrase."],
    wrongPassphraseOrCorrupt: ["backupError_wrongPassphraseOrCorrupt", "Wrong passphrase, or the file is damaged. Nothing was changed."],
    invalidEnvelope: ["backupError_invalidEnvelope", "That encrypted backup is damaged. Nothing was changed."],
    unsupportedVersion: ["backupError_unsupportedVersion", "That encrypted backup was made by a different version of FitShield. Update FitShield, then try again."],
    cryptoUnavailable: ["backupError_cryptoUnavailable", "Encryption is not available on this device."]
  };
  let toastTimer;
  let unseenToast = null;   // written while the page was hidden: its clock has not started
  // While a modal dialog is open the page behind it (including #nativeToast) is
  // inert, so a message written there is never announced. The message goes to a
  // role=status region inside the open dialog instead (and only there, so it is
  // announced once); closeDialog clears it.
  function openDialogNode() {
    return Array.from(document.querySelectorAll('[role="dialog"]')).find((d) => !d.hidden) || null;
  }
  function dialogToastNode(dialog) {
    let node = dialog.querySelector(".dialog-toast");
    if (!node) {
      node = el("div", "native-toast dialog-toast");
      node.setAttribute("role", "status");
      node.setAttribute("aria-live", "polite");
      node.setAttribute("aria-atomic", "true");
      dialog.appendChild(node);
    }
    return node;
  }
  function toast(message, kind, holdMs) {
    const dialog = openDialogNode();
    const node = dialog ? dialogToastNode(dialog) : $("nativeToast");
    if (!node) return;
    node.dataset.kind = kind || "info";
    setText(node, message);
    clearTimeout(toastTimer);
    unseenToast = null;
    if (document.hidden) unseenToast = { node, message, kind, holdMs };
    // Cleared after a while so a stale message is not announced again on re-focus;
    // long enough to read, and the text is also in the live region's history.
    else toastTimer = setTimeout(() => { node.textContent = ""; }, holdMs || 9000);
  }
  // Back on screen: write the held message afresh, so a screen reader announces it now,
  // and start its clock.
  document.addEventListener("visibilitychange", () => {
    const held = unseenToast;
    if (document.hidden || !held || held.node.textContent !== held.message) return;
    held.node.textContent = "";
    toast(held.message, held.kind, held.holdMs);
  });
  function nativeFailureText(reason, action) {
    if (reason === "no_handler" && action === "exportSettings") return tr("androidFailureNoHandlerExport", "No app on this phone can save or share the backup.");
    if (reason === "no_handler" && action === "importSettings") return tr("androidFailureNoHandlerImport", "This phone has no file picker to choose a backup with.");
    if (reason === "save_failed" && action === "importSettings") return tr("androidFailureSaveFailedImport", "Couldn\u2019t save the imported settings. Your phone\u2019s storage may be full.");
    const known = NATIVE_FAILURES[reason];
    return known ? tr(known[0], known[1]) : tr("androidFailureGeneric", "Something went wrong. Try again.");
  }
  // ---- encrypted backup: in-flight state and passphrase failures ------------
  // One backup request at a time. `pending` is set when Export/Import is tapped
  // and cleared by the matching TERMINAL native result (success, failure or
  // cancel), so a second tap while the picker is open does nothing and a late
  // result for the other action cannot clear or reopen anything.
  const PASSPHRASE_FAILURES = ["wrongPassphraseOrCorrupt", "invalidEnvelope", "unsupportedVersion", "passphraseEmpty", "passphraseInvalid", "cryptoUnavailable"];
  const PASSPHRASE_RETRY = ["wrongPassphraseOrCorrupt", "passphraseEmpty", "passphraseInvalid"];
  const passphraseText = (code) => nativeFailureText(code);   // codes live in NATIVE_FAILURES
  const PENDING_FAILSAFE_MS = 5 * 60 * 1000;   // a lost result must not leave the buttons dead
  let pending = null;   // { kind: "export" | "import", phase: "picker" | "passphrase" | "submitting" }
  let pendingTimer;
  // The failsafe ran out while an import was still in the file picker. The buttons are
  // freed, but the passphrase prompt for the file the user then picks is still honoured.
  let latePicker = false;
  const kindOf = (action) => (/^export/i.test(String(action || "")) ? "export" : (/^import/i.test(String(action || "")) ? "import" : ""));
  function setPending(kind) {
    if (kind) forgetShown(kind);
    pending = kind ? { kind, phase: "picker" } : null;
    latePicker = false;
    clearTimeout(pendingTimer);
    if (pending) pendingTimer = setTimeout(() => { latePicker = kind === "import"; pending = null; syncBackupButtons(); }, PENDING_FAILSAFE_MS);
    syncBackupButtons();
  }
  function syncBackupButtons() {
    ["exportBtn", "importBtn"].forEach((id) => {
      const b = $(id);
      if (!b) return;
      if (pending) b.setAttribute("aria-disabled", "true"); else b.removeAttribute("aria-disabled");
    });
  }
  function clearField(input) { if (input) input.value = ""; }
  function showFieldError(box, input, text) {
    if (!box) return;
    setText(box, text);
    box.hidden = false;
    if (input) input.setAttribute("aria-invalid", "true");
  }
  function clearFieldError(box, inputs) {
    if (box) { box.textContent = ""; box.hidden = true; }
    inputs.forEach((i) => { if (i) i.removeAttribute("aria-invalid"); });
  }
  function closeImportDialog() {
    const dlg = $("backupImportDialog");
    clearField($("backupImportPass"));
    clearFieldError($("backupImportError"), [$("backupImportPass")]);
    if (dlg && !dlg.hidden) closeDialog(dlg);
  }
  function onPassphraseResult(detail) {
    const code = detail.reason;
    const dlg = $("backupImportDialog");
    const input = $("backupImportPass");
    if (!dlg || dlg.hidden) { setPending(null); toast(passphraseText(code), "error"); return; }
    clearField(input);
    if (PASSPHRASE_RETRY.includes(code)) {
      pending.phase = "passphrase";
      clearTimeout(pendingTimer); // the submit failsafe; the page waits on the user again
      $("backupImportGo").disabled = false;
      showFieldError($("backupImportError"), input, passphraseText(code));
      input.focus();
      return;
    }
    closeImportDialog();
    setPending(null);
    toast(nativeFailureText(code, detail.action), "error");
  }
  function onNativeResult(detail) {
    if (!detail || typeof detail !== "object") return;
    const kind = kindOf(detail.action);
    // Native needs the passphrase of an encrypted backup. Only meaningful while
    // an import is waiting; a late or duplicate prompt is ignored.
    if (detail.status === "needs_passphrase") {
      if (!pending && latePicker && kind === "import") { pending = { kind, phase: "picker" }; syncBackupButtons(); }
      latePicker = false;
      if (!pending || pending.kind !== "import" || kind !== "import") return;
      const dlg = $("backupImportDialog");
      if (!dlg) return;
      pending.phase = "passphrase";
      // Waiting on the user, not on native: the failsafe would leave Restore dead.
      clearTimeout(pendingTimer);
      clearField($("backupImportPass"));
      clearFieldError($("backupImportError"), [$("backupImportPass")]);
      $("backupImportGo").disabled = false;
      if (dlg.hidden) openDialog(dlg, $("backupImportPass"));
      return;
    }
    // Every failure from here on is shown (a backing-out is not), so record it.
    if (detail.ok === false && detail.reason !== "cancelled" && (detail.id || isExpired(detail))) markShown(detail, kind, detail.reason);
    if (kind === "import" && (detail.ok === true || detail.ok === false)) latePicker = false;
    // A result for the other action is stale: it must not end this request.
    const mine = pending && kind && kind === pending.kind;
    if (detail.ok === false && PASSPHRASE_FAILURES.includes(detail.reason) && mine && pending.kind === "import") {
      onPassphraseResult(detail);
      return;
    }
    if (mine && (detail.ok === true || detail.ok === false)) {
      closeImportDialog();
      setPending(null);
    }
    if (detail.ok === false) {
      if (detail.reason === "cancelled") return;   // the user backed out: not an error
      toast(nativeFailureText(detail.reason, detail.action), "error");
    }
    // Successes (export saved, import done) are shown natively; the page does not
    // repeat them, except what an import could not carry over from the other
    // platform (the import then reloads the page; see announceNotCarried).
    else if (detail.ok === true && detail.action === "importSettings") announceNotCarried(detail, true);
  }
  // Some results can reach a page that is not listening yet (the reload after an import,
  // a recreated Activity), so they are also read back from Android.lastResult() on load.
  // That lasts as long as the process, so what was shown is marked in localStorage (a
  // recreated WebView has an empty sessionStorage), by the result's `id`. A build whose
  // results have none is marked per kind by what it says, and starting a new export/import
  // forgets that mark: its result is news even if it reads the same.
  const shownStore = () => (typeof localStorage !== "undefined" ? localStorage : sessionStorage);
  // Without storage the worst case is a line announced again.
  const markOf = (result, kind, says) => (result.id ? ["fsShownId", String(result.id)] : ["fsShown_" + kind, says]);
  // "awaiting:" = shown by a page that is about to be reloaded (an import's success): the
  // reload still owes the user the line. To any other load (a recreated Activity, a fresh
  // start) it counts as shown.
  const AWAITING = "awaiting:";
  // Unable to tell means yes: saying the line once more beats never showing it.
  function isReload() {
    try {
      const nav = performance.getEntriesByType("navigation")[0];
      return !nav || nav.type === "reload";
    } catch (e) { return true; }
  }
  function wasShown(result, kind, says) {
    const [key, value] = markOf(result, kind, says);
    try {
      const stored = shownStore().getItem(key);
      return stored === value || (stored === AWAITING + value && !isReload());
    } catch (e) { return false; }
  }
  function markShown(result, kind, says, awaitingReload) {
    const [key, value] = markOf(result, kind, says);
    try { shownStore().setItem(key, (awaitingReload ? AWAITING : "") + value); } catch (e) { /* see wasShown */ }
  }
  function forgetShown(kind) {
    // Only the marks by content: an id is never news twice.
    shownHere.forEach((key) => { if (key.startsWith("fsShown_" + kind + "|")) shownHere.delete(key); });
    try { shownStore().removeItem("fsShown_" + kind); } catch (e) { /* see wasShown */ }
  }
  // The app restarted under an export, or no longer holds the file of an import.
  const isExpired = (r) => r.ok === false && ((r.action === "exportSettings" && r.reason === "export_expired") || (r.action === "importSettings" && r.reason === "import_expired"));
  // Settings an import could not carry, one honest line each, in the same live region as
  // every other native result.
  const NOT_CARRIED_TEXT = {
    schedule: ["importNotCarriedSchedule", "Your schedule has more than one window or only some days, which this app can\u2019t follow, so blocking is on all day. You can set a daily window in Schedule."],
    theme: ["importNotCarriedTheme", "Your theme colors couldn\u2019t be carried over."]
  };
  // The other names the native import reports. `legacy.custom*` entries were saved: said below.
  const LEFT_OUT = /^(customSites|customAlternatives|legacy|alternativeFavorites|pantry|equipment|avoidAllergens|cardOrder|appAllowBrands|(enabled|quickAccess)(Countries|Categories)|disabled\w*SiteKeys|blockedBy\w+)$/;
  function notCarriedText(detail) {
    const list = detail && detail.notCarried;
    if (!Array.isArray(list)) return "";
    const seen = [];
    list.forEach((item) => { if (NOT_CARRIED_TEXT[item] && !seen.includes(item)) seen.push(item); });
    const lines = seen.map((item) => tr(NOT_CARRIED_TEXT[item][0], NOT_CARRIED_TEXT[item][1]));
    // A list or setting that was cut, lost entries or was refused whole.
    if (list.some((item) => LEFT_OUT.test(item))) {
      lines.push(tr("importNotCarriedEntries", "Some entries in this file weren't carried over."));
    }
    // Custom sites that were saved but are not blocked, with the native count.
    const parked = detail.parkedCustomSites;
    if (list.includes("legacy.customSites") && Number.isInteger(parked) && parked > 0) {
      lines.push(tr("importNotCarriedSites", "Custom sites from this file that were saved but aren't blocked: $1.", [String(parked)]));
      if (detail.parkedOverLimit === true) lines.push(tr("importNotCarriedSitesLimit", "FitShield blocks at most 500 custom sites."));
    }
    const alternatives = detail.parkedCustomAlternatives;
    if (list.includes("legacy.customAlternatives") && Number.isInteger(alternatives) && alternatives > 0) {
      lines.push(tr("importNotCarriedAlternatives", "Custom alternatives from this file that were saved but aren't shown: $1. FitShield shows at most 60.", [String(alternatives)]));
    }
    return lines.join(" ");
  }
  // A live success is followed at once by MainActivity's reload, which throws this page
  // away, so it is marked as awaiting that reload. shownHere stops one page saying one
  // result twice.
  const shownHere = new Set();
  function announceNotCarried(detail, live) {
    const text = notCarriedText(detail);
    if (!text) return;
    const key = markOf(detail, "import", text).join("|");
    if (shownHere.has(key)) return;
    const seen = wasShown(detail, "import", text);
    // A load that reads it back settles it, whether or not it has to say it.
    if (!live) markShown(detail, "import", text);
    if (seen) return;
    shownHere.add(key);
    if (live) markShown(detail, "import", text, true);
    toast(text, "info", 20000);
  }
  function replayLastResult() {
    try {
      if (typeof Android === "undefined" || !Android || typeof Android.lastResult !== "function") return;
      const last = JSON.parse(Android.lastResult() || "null");
      if (!last || pending) return;   // a request already under way makes it old news
      if (last.ok === true && last.action === "importSettings") announceNotCarried(last);
      else if (isExpired(last) && !wasShown(last, kindOf(last.action), last.reason)) onNativeResult(last);
    } catch (e) { /* no bridge, or an unreadable result: nothing to announce */ }
  }
  // The result of STARTING an export/import: ok:true only means the picker opened
  // (the outcome comes later as the event), so only a failure is reported here.
  const startFailed = (r) => { if (r && r.ok === false) onNativeResult(r); };
  if (typeof window.addEventListener === "function") window.addEventListener("fitshield:native-result", (e) => onNativeResult(e && e.detail));
  // Tell native the listener exists (it then suppresses its own failure toasts).
  // Resets on every page start, so this runs on every load.
  try {
    if (typeof Android !== "undefined" && Android && typeof Android.resultListenerReady === "function") Android.resultListenerReady();
  } catch (e) { /* no bridge (tests, preview): nothing to tell */ }
  // After the catalog is ready, so the line is in the user's language.
  Promise.resolve(self.FitShieldI18n && self.FitShieldI18n.ready).catch(() => {}).then(replayLastResult);

  // Await a save. Resolves true when it stuck; on failure says so and resolves
  // false, so the caller can put the screen back instead of showing a lie.
  async function saved(promise) {
    try {
      await promise;
      return true;
    } catch (e) {
      toast(nativeFailureText(e && e.reason, e && e.action), "error");
      return false;
    }
  }

  // ---- modal dialogs ---------------------------------------------------------
  // One pattern for every overlay (welcome, accessibility disclosure): focus moves
  // into the dialog, everything behind it is inert (no focus, no reading, no taps
  // by assistive tech), and closing puts focus back where it came from.
  const dialogReturn = new Map();
  function setBackgroundInert(dialog, on) {
    Array.from(document.body.children).forEach((node) => {
      if (node === dialog || node.tagName === "SCRIPT") return;
      if (node.getAttribute && node.getAttribute("role") === "dialog" && !node.hidden) return;
      if (on) node.setAttribute("inert", ""); else node.removeAttribute("inert");
    });
  }
  function openDialog(dialog, focusTarget) {
    dialogReturn.set(dialog, document.activeElement);
    setBackgroundInert(dialog, true);
    dialog.hidden = false;
    if (focusTarget) focusTarget.focus();
  }
  function closeDialog(dialog) {
    dialog.hidden = true;
    setBackgroundInert(dialog, false);
    const dt = dialog.querySelector(".dialog-toast");
    if (dt) dt.textContent = "";   // already announced inside the dialog; not repeated outside
    const back = dialogReturn.get(dialog);
    dialogReturn.delete(dialog);
    if (back && back.isConnected && typeof back.focus === "function") back.focus();
  }

  // ---- dashboard / status --------------------------------------------------
  //
  // WRITE-IF-CHANGED. extension/popup.js states the rule where it implements the
  // same idiom: "assigning textContent unconditionally destroys and rebuilds the
  // text node… Write only when there is something different to write." This
  // function is on a 2s poll, and it was rewriting four textContents, a class
  // name, a classList flag and a `hidden` flag on every tick of it — for a
  // dashboard that had not changed since the tick before.
  //
  // Only the two values that CAN differ between ticks are in the signature. The
  // version/host line is drawn once: see below.
  let statusSig = null;
  let statusMetaDrawn = false;
  async function renderStatus() {
    let enabled;
    try {
      enabled = await fs.blocking.isEnabled();
    } catch (e) {
      // The bridge could not say: state that rather than leave the placeholder.
      $("statusText").textContent = tr("androidFailureBridgeError", "Couldn\u2019t reach the app. Try again.");
      statusSig = null;
      return;
    }
    appBlockingOn = enabled;
    let a11y = false;
    try { a11y = !!(await fs.appBlocking.accessibilityEnabled()); } catch (e) {}
    const lang = self.FitShieldI18n && self.FitShieldI18n.getLanguage ? self.FitShieldI18n.getLanguage() : "";

    // IMMUTABLE for the life of the process, so derived once rather than per
    // tick: `rulesVersion` is the APK's own version string. (The shim memoises
    // the bridge call too, which takes the PackageManager binder IPC out of the
    // poll.) `statusMetaDrawn` is only latched once a version has actually come
    // back, so a bridge that is not ready yet is retried.
    if (!statusMetaDrawn) {
      let version = "";
      try { version = await fs.blocking.rulesVersion(); } catch (e) {}
      $("footerVersion").textContent = version ? `FitShield ${version}` : "FitShield";
      statusMetaDrawn = !!version;
    }

    const sig = `${enabled}|${a11y}|${lang}`;   // language: the text below is localized
    if (sig === statusSig) return;
    statusSig = sig;

    // "On" claims blocking only when it can actually happen: app blocking needs
    // the accessibility service.
    const active = enabled && a11y;
    $("status").className = active ? "status on" : "status";
    document.documentElement.classList.toggle("on", active); // context-aware accent lighting

    // The switch being on is not the same as blocking: without the accessibility
    // service nothing is paused, so the text must not open with "On".
    $("statusText").textContent = !enabled ? tr("androidStatusOff", "Turned off")
      : (a11y ? tr("androidStatusOn", "On — blocking apps") : tr("androidStatusNeedsService", "Switched on, but not blocking yet — turn on the accessibility service"));
    $("toggle").textContent = enabled ? tr("androidDisableButton", "Disable FitShield") : tr("androidEnableButton", "Enable FitShield");
  }

  // ---- stats (observed counts only; parity with the extension) -------------
  //
  // There is no currency helper here any more, and that is the whole point. The
  // panel used to format `blockedVisits * avgMealCost` as money and call it
  // "Estimated savings". extension/fitshield-core.js states the objection where
  // the 0.55 migration lives: an interruption says nothing about whether an
  // order would have happened, so that multiplication "would invent a saving out
  // of a page load". The extension kept one estimate only because it could
  // ground it in `alternativesMade`, an event the user personally confirms.
  // Android observes no such event — its pause screen shows alternatives and
  // never asks whether one was made — so there is nothing honest to multiply,
  // and currency.js is no longer loaded by this page.

  // Animated counter: eases a stat value from its previous number to the new one
  // (One UI feel). Instant when reduced-motion is on or the value is unchanged.
  function animateNumber(node, to, fmt) {
    if (!node) return;
    fmt = fmt || ((n) => Math.round(n).toLocaleString());
    const target = Number(to) || 0;
    const from = Number(node.dataset.n);
    // Already showing this number: return without touching it. Writing the same
    // string back destroys and rebuilds the text node for no visible reason, and
    // on the 2s poll below that was the overwhelmingly common case.
    if (from === target) return;
    node.dataset.n = String(target);
    if (reduceMotion || !isFinite(from)) { node.textContent = fmt(target); return; }
    const now = () => (self.performance ? performance.now() : Date.now());
    const dur = 650, t0 = now();
    const ease = (p) => 1 - Math.pow(1 - p, 3);
    (function tick() {
      const p = Math.min(1, (now() - t0) / dur);
      node.textContent = fmt(from + (target - from) * ease(p));
      if (p < 1) requestAnimationFrame(tick);
    })();
  }
  // The SAME formatter and the SAME keys warning.js uses, so a duration reads
  // identically on both platforms. `recipeTimeLabel` was not a key at all.
  function formatTime(minutes) {
    const value = Number(minutes) || 0;
    if (value < 60) return t("timeMinutes", [String(value)]);
    const hours = Math.floor(value / 60);
    const rest = value % 60;
    return rest === 0 ? t("timeHours", [String(hours)]) : t("timeHoursMinutes", [String(hours), String(rest)]);
  }
  // Write-if-changed, per list — the same rule renderStatus follows above, and it
  // matters more here. Four of these run per tick, and each one unconditionally
  // `replaceChildren()`-ed its list and rebuilt up to five rows of two spans, so
  // a poll that found nothing new still discarded and re-created ~60 nodes every
  // two seconds.
  //
  // The signature holds the RENDERED LABELS, not just the counts. That is what
  // makes a language change redraw on its own: the numbers are identical after
  // `setLanguage`, but "Hong Kong" becoming "Hongkong" is a different row, so the
  // signature differs and the list is rebuilt. Twenty memoised label lookups is
  // a far cheaper way to be correct than clearing a cache from every caller and
  // hoping none is forgotten.
  const mostBlockedSig = new Map();
  function renderMostBlocked(listId, wrapId, map, labelFor) {
    const entries = Object.entries((map && typeof map === "object") ? map : {})
      .filter(([, n]) => Number(n) > 0)
      .sort((a, b) => b[1] - a[1] || String(a[0]).localeCompare(String(b[0]))).slice(0, 5);
    const rows = entries.map(([k, n]) => [labelFor(k), `${n}×`]);
    const sig = JSON.stringify(rows);
    if (mostBlockedSig.get(listId) === sig) return;
    mostBlockedSig.set(listId, sig);
    const list = $(listId); list.replaceChildren();
    rows.forEach(([label, count]) => { const li = el("li", "item"); li.append(el("span", null, label), el("span", "c", count)); list.appendChild(li); });
    $(wrapId).hidden = rows.length === 0;
  }
  async function renderStats() {
    const data = await fs.stats.get();

    // `blockedVisits` is the stored name; what it counts is an interruption, and
    // that is what the tile is labelled. The key is left alone rather than
    // renamed because renaming it on a phone that already holds a value would
    // reset a number the user has watched grow.
    animateNumber($("visits"), Number(data.blockedVisits) || 0);

    renderMostBlocked("mostBlockedApps", "mostBlockedAppsWrap", data.blockedByApp, (n) => n);
  }
  // ---- last-7-days recap (parity with the extension popup's recap) -----------
  //
  // Same definition as the extension engine's weeklyRecap: a ROLLING
  // window of the last seven LOCAL days ending today (no Monday or Sunday
  // reset), summed from per-day history rows { day: "YYYY-MM-DD", <events> }.
  // The five figures and their labels are the popup's RECAP_FIGURES.
  //
  // Android's native side records only lifetime counters (`blockedVisits`,
  // `blockedByApp`) and no per-day history, so today `stats.history` is absent
  // and every figure reads "Not recorded on this device" instead of a zero. If
  // the native side ever writes `stats` in the extension's shape, the same
  // numbers appear here without another change.
  const RECAP_FIGURES = [
    ["interruptions", () => tr("recapInterrupted", "Ordering pages interrupted")],
    ["left", () => tr("recapLeft", "Times you left")],
    ["continued", () => tr("recapContinued", "Times you continued")],
    ["alternativesSelected", () => tr("recapSelected", "Alternatives you chose")],
    ["alternativesMade", () => tr("recapMade", "Alternatives you marked as made")]
  ];
  const RECAP_EVENTS = ["interruptions", "left", "continued", "passesUsed", "alternativesViewed", "alternativesSelected", "alternativesMade"];
  const dayKey = (d) => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
  // Mirrors StatsHistoryRules.count: only a finite, non-negative number (or numeric
  // string) is a recorded figure; anything else is null (not recorded). Clamped at 1e9.
  const NUMERIC = /^[+-]?(\d+\.?\d*|\.\d+)([eE][+-]?\d+)?$/;
  const recapCount = (v) => {
    let n = null;
    if (typeof v === "number") n = v;
    else if (typeof v === "string" && NUMERIC.test(v.trim())) n = Number(v.trim());
    return n !== null && Number.isFinite(n) && n >= 0 ? Math.min(1e9, Math.floor(n)) : null;
  };
  const RECAP_MAX_DAYS = 70;
  const RECAP_DAY = /^\d{4}-\d{2}-\d{2}$/;
  // Same window as StatsHistoryRules.sanitize: valid days only, duplicate days summed,
  // days after tomorrow dropped (a skewed clock; tomorrow is kept for a time-zone
  // change), newest 70 kept.
  function recapRows(history, today) {
    const next = new Date(`${today}T12:00:00`);
    next.setDate(next.getDate() + 1);
    const latest = dayKey(next);
    const byDay = new Map();
    history.forEach((x) => {
      if (!x || typeof x !== "object" || typeof x.day !== "string") return;
      const day = x.day.slice(0, 10);
      if (!RECAP_DAY.test(day) || day > latest) return;
      const into = byDay.get(day) || {};
      RECAP_EVENTS.forEach((e) => {
        if (!Object.prototype.hasOwnProperty.call(x, e)) return;
        const c = recapCount(x[e]);
        if (c !== null) into[e] = Math.min(1e9, (into[e] || 0) + c);
      });
      byDay.set(day, into);
    });
    return new Map([...byDay.entries()].sort((p, q) => (p[0] < q[0] ? -1 : 1)).slice(-RECAP_MAX_DAYS));
  }
  function androidWeeklyRecap(stats, now) {
    let source = stats;
    if (typeof source === "string") { try { source = JSON.parse(source); } catch (e) { source = null; } }
    // null = this device recorded no per-day history (as opposed to a quiet week).
    if (!source || typeof source !== "object" || !Array.isArray(source.history)) return null;
    const at = now instanceof Date ? now : new Date(Number.isFinite(Number(now)) ? Number(now) : Date.now());
    const days = [];
    // Seven days ending today, plus tomorrow's row (time-zone travel slack): same window as fitshield-core.js weeklyRecap.
    // Each day is built at local noon: keeping the time of day skips a day where DST removes that hour (23:00 in America/Nuuk).
    for (let offset = 6; offset >= -1; offset -= 1) days.push(dayKey(new Date(at.getFullYear(), at.getMonth(), at.getDate() - offset, 12)));
    const totals = {};
    // recorded[e]: some row inside the window carries a valid count for the key. Android rows hold
    // only interruptions/left/continued/passesUsed, so the alternatives* figures
    // are never recorded here, and an absent figure is not a zero.
    const recorded = {};
    RECAP_EVENTS.forEach((e) => { totals[e] = 0; recorded[e] = false; });
    const rows = recapRows(source.history, dayKey(at));
    days.forEach((day) => {
      const row = rows.get(day);
      if (row) RECAP_EVENTS.forEach((e) => { if (Object.prototype.hasOwnProperty.call(row, e)) { recorded[e] = true; totals[e] += row[e]; } });
    });
    return { from: days[0], to: days[6], totals, recorded, hasActivity: RECAP_EVENTS.some((e) => totals[e] > 0) };
  }
  // The plain-text summary that "Copy recap" puts on the clipboard.
  const recapValue = (recap, event) => (recap && recap.recorded && recap.recorded[event] ? String(recap.totals[event] || 0) : tr("androidRecapNotRecorded", "Not recorded on this device"));
  function recapText(recap) {
    const lines = [tr("popupRecapTitle", "Last 7 days") + (recap ? ` (${recap.from} – ${recap.to})` : "")];
    RECAP_FIGURES.forEach(([event, labelOf]) => {
      const label = labelOf();
      lines.push(label + ": " + recapValue(recap, event));
    });
    return lines.join("\n");
  }
  self.FitShieldAndroidRecap = { weeklyRecap: androidWeeklyRecap, text: recapText };
  let currentRecap = null;
  let recapDrawn = "";
  async function renderRecap() {
    const wrap = $("recapWrap");
    if (!wrap) return;
    let data = {};
    try { data = (await fs.storage.get(["stats"])) || {}; } catch (e) { data = {}; }
    currentRecap = androidWeeklyRecap(data.stats, Date.now());
    setText($("recapCopy"), tr("androidRecapCopy", "Copy recap"));
    // Rebuilt only when a label or figure changed: this runs on the status poll,
    // and new nodes would move a screen reader off the one it is reading.
    const figures = RECAP_FIGURES.map(([event, labelOf]) => [labelOf(), recapValue(currentRecap, event)]);
    const signature = JSON.stringify(figures);
    if (signature !== recapDrawn) {
      recapDrawn = signature;
      const grid = $("recapGrid");
      grid.replaceChildren();
      figures.forEach(([label, value]) => grid.append(el("dt", null, label), el("dd", null, value)));
    }
    setText($("recapQuiet"), currentRecap && !currentRecap.hasActivity && RECAP_FIGURES.some(([e]) => currentRecap.recorded[e]) ? tr("recapNoActivity", "Nothing to summarize for the last 7 days.") : "");
  }
  async function copyRecap() {
    const text = recapText(currentRecap);
    const notice = $("recapNotice");
    let ok = false;
    try {
      if (self.navigator && navigator.clipboard && navigator.clipboard.writeText) { await navigator.clipboard.writeText(text); ok = true; }
    } catch (e) { ok = false; }
    if (!ok) {
      // Fallback for a WebView that refuses the async clipboard.
      try {
        const area = document.createElement("textarea");
        area.value = text; area.setAttribute("readonly", ""); area.style.position = "fixed"; area.style.opacity = "0";
        document.body.appendChild(area); area.select();
        ok = !!(document.execCommand && document.execCommand("copy"));
        area.remove();
      } catch (e) { ok = false; }
    }
    setText(notice, ok ? tr("reportCopied", "Copied. Nothing has been sent — paste it wherever you want to.")
      : tr("reportCopyFailed", "Could not reach the clipboard. The report is shown above; select and copy it."));
  }
  // Re-render dynamic strings/values (called after language change / reset).
  // renderMostBlocked's signature is built from the rendered labels, so a
  // language change redraws the ranked lists by itself.
  async function refresh() {
    renderStatus();
    renderStats();
    renderRecap();
  }

  // ---- timer / schedule (stored; read by the app-blocking policy) ---------

  // The product's ranges, stated ONCE for the Android UI.
  //
  // extension/fitshield-core.js is the source of truth and exports these numbers
  // (MIN/MAX_TIMER_SECONDS = 10..900, MIN/MAX_PASS_DURATION_MINUTES = 1..240).
  // Android disagreed with it at the top end of both, in a way the user could
  // only discover by being overruled:
  //
  //   `timerSeconds`  index.html had min="10" and NO max, and the clamp here was
  //     `Math.max(10, …)` — a floor with nothing above it. So the dashboard
  //     accepted 600, stored 600 and showed 600 back, and then
  //     BlockActivity.timerSeconds() applied `.coerceIn(0, 300)` and counted down
  //     for five minutes. The setting was accepted, persisted, displayed, and
  //     silently not honoured.
  //   `appUnlockMinutes`  same open top against AppBlockPolicy.unlockMinutes'
  //     `.coerceIn(1, 240)`.
  //
  // ARCHITECTURE.md states the failure mode for the neighbouring case: when the
  // two places a setting lives disagree, "the switch shows one state and the
  // behaviour is the other, which is strictly worse than either being wrong on
  // its own." A range is the same kind of fact as a default. The UI honours
  // core's range rather than narrowing itself to Kotlin's old 300, because
  // 10..900 is what the product says it offers — so BlockActivity was corrected
  // instead. All three layers (the input's min/max, this clamp, the Kotlin
  // coerceIn) now carry the same two numbers, and test/android-controls.test.js
  // reads core's exported constants and holds every layer to them.
  const LIMITS = { timerSeconds: [10, 900], appUnlockMinutes: [1, 240], passDailyLimit: [0, 20], passCooldownMinutes: [0, 240] };
  // `clampInt` from extension/fitshield-core.js, to the letter: parse as an
  // integer, fall back only when that is not a number at all, and otherwise clamp.
  //
  // The distinction matters for ONE input and it is the kind that hides: with
  // `Number(value) || fallback`, a typed `0` is falsy and becomes the DEFAULT, so
  // Android stored 5 minutes where core stores 1, and 60 seconds where core stores
  // 10. Both are defensible in isolation; disagreeing is not, and the whole point
  // of this block is that the two platforms answer the same way.
  const clampLimit = (key, value, fallback) => {
    const [min, max] = LIMITS[key];
    const parsed = Number.parseInt(value, 10);
    if (!Number.isFinite(parsed)) return fallback;
    return Math.min(max, Math.max(min, parsed));
  };

  async function renderTiming() {
    const s = await fs.storage.get(["timerSeconds", "scheduleStart", "scheduleEnd"]);
    $("timerSeconds").value = Number(s.timerSeconds) || 60;
    // AppBlockPolicy.bool(def=false): ON only for a clear "true".
    $("scheduleEnabled").checked = (await fs.blocking.flags({ scheduleEnabled: false })).scheduleEnabled;
    $("scheduleStart").value = s.scheduleStart || "18:00";
    $("scheduleEnd").value = s.scheduleEnd || "23:00";
    const save = () => {
      const next = {
        timerSeconds: clampLimit("timerSeconds", $("timerSeconds").value, 60),
        scheduleEnabled: $("scheduleEnabled").checked,
        scheduleStart: $("scheduleStart").value || "18:00",
        scheduleEnd: $("scheduleEnd").value || "23:00"
      };
      // Show what is stored, not what was typed.
      $("timerSeconds").value = next.timerSeconds;
      $("scheduleStart").value = next.scheduleStart;
      $("scheduleEnd").value = next.scheduleEnd;
      return saved(fs.storage.set(next)).then(async (ok) => {
        if (ok) return true;
        // Rejected: show what storage holds, not what was typed.
        const now = await fs.storage.get(["timerSeconds", "scheduleStart", "scheduleEnd"]);
        now.scheduleEnabled = (await fs.blocking.flags({ scheduleEnabled: false })).scheduleEnabled;
        $("timerSeconds").value = String(Number(now.timerSeconds) || 60);
        $("scheduleEnabled").checked = !!now.scheduleEnabled;
        $("scheduleStart").value = now.scheduleStart || "18:00";
        $("scheduleEnd").value = now.scheduleEnd || "23:00";
        return false;
      });
    };
    ["timerSeconds", "scheduleStart", "scheduleEnd"].forEach((id) => $(id).addEventListener("change", save));
    $("scheduleEnabled").addEventListener("change", save);
  }

  // ---- recipes (canonical data) --------------------------------------------

  // "piece" is a bare counter, not a measure — it exists in the data so every
  // ingredient has a unit, but printing it gives "2 piece naan breads".
  const FILLER_UNIT = "piece";
  // Countable units read naturally with "of" and need pluralising: "2 cloves of
  // garlic". Measures (tbsp, cup, g, ml) do not: "2 tbsp oil".
  const COUNTABLE_UNITS = {
    slice: "slices", clove: "cloves", leaf: "leaves", pinch: "pinches",
    pouch: "pouches", packet: "packets", scoop: "scoops"
  };

  /**
   * Render one catalog ingredient as a phrase.
   *
   * This panel did `(r.ingredients || []).join(", ")` over a list of
   * `{quantity, unit, item}` objects, so every alternative's ingredient line read
   * "[object Object], [object Object], …" on the device — a panel whose entire
   * job is telling you what you could make instead.
   *
   * The rules are the extension's, from `formatIngredient` in
   * extension/warning.js. They are restated here rather than imported because
   * extension/warning.js is not one of the modules bundled into the APK, and
   * test/android-alternatives.test.js drives BOTH implementations across every
   * ingredient in the shipped catalog and fails if they ever disagree — so this
   * is a mirror with a gate on it, not a fork. The right end state is one copy in
   * extension/recipes.js, which is already bundled; that file belongs to another
   * lane.
   */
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

  let recipeSearchHandler = null;
  async function renderRecipes() {
    let recipes = [];
    // `load()` resolves the WHOLE catalog document — the selector needs the
    // taxonomy — and this used to call it and then `.slice(0, 24)` an object.
    // That threw inside an async function nobody awaited, so there was no crash
    // and no log: the panel was simply empty on every device, permanently.
    // `loadEntries()` is the accessor that returns the flat array.
    let failed = false;
    try { recipes = await fs.recipes.loadEntries(); } catch (e) { failed = true; }
    if (!Array.isArray(recipes)) { recipes = []; failed = true; }
    const all = recipes;
    const wrap = $("recipeList");
    const search = $("recipeSearch");
    const count = $("recipeCount");
    if (failed) {
      // A load failure is not "0 alternatives": say so and offer a retry.
      if (count) count.textContent = tr("androidAltsLoadFailed", "Couldn’t load the alternatives.");
      const retry = el("button", "secondary", tr("androidTryAgain", "Try again"));
      retry.addEventListener("click", () => renderRecipes());
      wrap.replaceChildren(retry);
      return;
    }

    // The search haystack, derived ONCE, parallel to `all`.
    //
    // `draw()` is the search box's `input` handler, so it runs per keystroke, and
    // it used to call `matchText` for all 88 entries inside the filter — a join
    // of the title, the description and every ingredient run through
    // formatIngredient, then `.toLowerCase()`, ~88 times per character typed. The
    // catalog is fetched once and never mutated, so the text it is searched by
    // cannot change either.
    const haystack = all.map((r) => matchText(r));

    // This drew `.slice(0, 24)` of 88 entries and said nothing about the other
    // 64 — a browse panel that quietly hid two thirds of the catalog. Everything
    // is rendered now, with a filter for finding one and a count that states
    // plainly how many of how many are on screen.
    function draw() {
      const query = (search && search.value || "").trim().toLowerCase();
      const matches = query
        ? all.filter((r, i) => haystack[i].includes(query))
        : all;
      if (count) {
        count.textContent = query
          ? tr("androidAltsMatchCount", "$1 of $2 alternatives match “$3”.", [String(matches.length), String(all.length), search.value.trim()])
          : (all.length === 1
            ? tr("androidAltsCountOne", "1 alternative.")
            : tr("androidAltsCount", "$1 alternatives.", [String(all.length)]));
      }
      wrap.replaceChildren();
      matches.forEach(renderRecipeCard);
    }

    function matchText(r) {
      return [
        r.title,
        r.description,
        ...(Array.isArray(r.ingredients) ? r.ingredients.map(formatIngredient) : [])
      ].filter(Boolean).join(" ").toLowerCase();
    }

    function renderRecipeCard(r) {
      const card = el("div", "recipe");
      card.appendChild(el("h4", null, r.title));
      // `totalMinutes` is what the catalog carries. This read `r.timeMinutes`,
      // which no entry has ever had, through `t("recipeTimeLabel", …)`, which no
      // locale has ever defined — so the line would have rendered the literal
      // "recipeTimeLabel" had the panel ever managed to draw at all. The calorie
      // chip is gone rather than re-keyed: `r.calories` does not exist either
      // (the catalog carries `calorieRange`), the extension shows no calorie
      // figure anywhere, and FitShield is not a calorie tracker.
      const meta = [formatTime(r.totalMinutes)];
      card.appendChild(el("div", "m", meta.join(" · ")));
      if (r.description) card.appendChild(el("div", "note", r.description));
      const det = el("details");
      det.appendChild(el("summary", null, `${t("recipeIngredientsLabel")} · ${t("recipeStepsLabel")}`));
      const ingredients = (Array.isArray(r.ingredients) ? r.ingredients : []).map(formatIngredient).filter(Boolean);
      det.appendChild(el("div", "note", `${t("recipeIngredientsLabel")}: ${ingredients.join(", ")}`));
      const ol = el("ol", "limits"); (r.steps || []).forEach((s) => ol.appendChild(el("li", null, s))); det.appendChild(ol);
      card.appendChild(det);
      wrap.appendChild(card);
    }

    if (search) {
      // Re-rendered on a language change: swap the handler, never stack them.
      if (recipeSearchHandler) search.removeEventListener("input", recipeSearchHandler);
      recipeSearchHandler = draw;
      search.addEventListener("input", draw);
    }
    draw();
  }

  // ---- theme (mode + full color customization; glass-preserving) ----------
  // Color math + application live in the shared theme.js (FitShieldTheme), used
  // by both this dashboard and the block screen.
  const { presetFor, resolveColors, watchSystem, applyThemeColors } = self.FitShieldTheme;
  // The slider clamps what it is given, so the radius is held here and only a
  // moved slider changes it.
  let radius = 8;
  function populateThemeInputs(c) {
    radius = c.radius;
    $("bgColor").value = c.bg; $("panelColor").value = c.panel; $("textColor").value = c.text; $("accentColor").value = c.accent;
    $("radiusRange").value = c.radius; $("radiusValue").textContent = String(c.radius);
  }
  function readThemeInputs() {
    return { bg: $("bgColor").value, panel: $("panelColor").value, text: $("textColor").value, accent: $("accentColor").value, radius };
  }
  async function renderTheme() {
    const mode = await fs.theme.getMode();
    const stored = (await fs.storage.get(["themeColors"])).themeColors;
    document.documentElement.setAttribute("data-theme", mode || "system");
    $("themeMode").value = mode;
    let savedMode = mode; // the last mode that actually reached storage
    const colors = resolveColors(stored, mode);
    populateThemeInputs(colors);
    applyThemeColors(colors);

    // The phone switched dark/light: redraw, inputs included, so a later edit
    // does not save the previous scheme's colours.
    watchSystem(async () => {
      try {
        const now = resolveColors((await fs.storage.get(["themeColors"])).themeColors, savedMode);
        populateThemeInputs(now);
        applyThemeColors(now);
      } catch (e) { /* unreadable storage: keep what is on screen */ }
    });

    $("themeMode").addEventListener("change", async () => {
      const m = $("themeMode").value;
      if (!(await saved(fs.theme.setMode(m)))) { $("themeMode").value = savedMode; return; }
      savedMode = m;
      const preset = presetFor(m);
      preset.radius = radius; // keep chosen radius across light/dark
      document.documentElement.setAttribute("data-theme", m);
      populateThemeInputs(preset);
      applyThemeColors(preset);
      // "System" stores no colours, or it would stop following the phone; only a
      // chosen radius is kept.
      if (m !== "system") await saved(fs.storage.set({ themeColors: preset }));
      else if (preset.radius === presetFor(m).radius) await saved(fs.storage.remove(["themeColors"]));
      else await saved(fs.storage.set({ themeColors: { radius: preset.radius } }));
    });
    const onColor = async () => { const c = readThemeInputs(); $("radiusValue").textContent = String(c.radius); applyThemeColors(c); await saved(fs.storage.set({ themeColors: c })); };
    ["bgColor", "panelColor", "textColor", "accentColor"].forEach((id) => $(id).addEventListener("input", onColor));
    $("radiusRange").addEventListener("input", () => { radius = Number($("radiusRange").value); onColor(); });
    $("resetTheme").addEventListener("click", async () => {
      if (!(await saved(fs.storage.remove(["themeColors"])))) return;
      const preset = presetFor($("themeMode").value);
      populateThemeInputs(preset); applyThemeColors(preset);
    });
  }

  // ---- language (searchable; reuses the shared 83-language list + i18n) -----
  function renderLanguage() {
    const search = $("langSearch");
    const list = $("langResults");
    const i18n = self.FitShieldI18n;
    // Skip the "" (System default) entry: Android has no native i18n fallback,
    // so a language is always explicitly selected (all 83 locales are bundled).
    const opts = (self.FITSHIELD_LANGUAGE_OPTIONS || []).filter((o) => o.value);
    if (!search || !list || !i18n) return;
    const currentLang = () => (i18n.getLanguage ? i18n.getLanguage() : "en");
    const nameOf = (o) => { const n = t(o.labelKey); return (n && n !== o.labelKey) ? n : (o.native || o.value); };
    function draw() {
      const q = (search.value || "").trim().toLowerCase();
      const cur = currentLang();
      list.replaceChildren();
      const matches = opts.filter((o) => !q
        || (o.native || "").toLowerCase().includes(q)
        || nameOf(o).toLowerCase().includes(q)
        || o.value.toLowerCase().includes(q));
      if (!matches.length) { list.appendChild(el("li", "item muted", tr("noLanguagesMatch", "No languages match that search."))); return; }
      matches.forEach((o) => {
        const name = nameOf(o);
        const label = (o.native && o.native !== name) ? `${o.native} · ${name}` : name;
        const row = el("li", "item");
        row.append(el("span", null, label));
        const on = o.value === cur;
        const pill = el("button", on ? "pill on" : "pill", on ? "✓" : tr("languageUseButton", "Use"));
        pill.dataset.lang = o.value;
        pill.setAttribute("aria-pressed", String(on));
        pill.setAttribute("aria-label", on ? tr("androidItemSelected", "$1 (selected)", [name]) : name);
        pill.addEventListener("click", async () => {
          await i18n.setLanguage(o.value, { persist: true }); // re-localizes static labels
          draw(); // the dynamic strings elsewhere redraw from the onChange handler in start()
          const again = list.querySelector(`button[data-lang="${o.value}"]`);
          if (again) again.focus();   // draw() rebuilt the list; keep the user's place
        });
        row.appendChild(pill);
        list.appendChild(row);
      });
    }
    search.addEventListener("input", draw);
    draw();
  }

  // ---- reset (tap-again confirm; no JS dialog dependency) ------------------
  // First tap arms, second tap (within 3 s, but not within the first half second,
  // which is the second half of a double tap) confirms. The armed state is spoken
  // through #resetNote (role=status) together with what the action removes, so the
  // label change on the button is not the only signal.
  const armedResets = new Set(); // disarm(): put a button back without announcing
  const CONFIRM_GUARD_MS = 500;
  const clockNow = () => (self.performance && self.performance.now ? self.performance.now() : Date.now());
  function armConfirm(btn, action, removes) {
    let armed = false, armedAt = 0, timer, orig = "";
    const disarm = () => { clearTimeout(timer); if (armed) { armed = false; btn.textContent = orig; } };
    armedResets.add(disarm);
    const note = $("resetNote");
    const say = (m) => { if (note) note.textContent = m; };
    btn.addEventListener("click", async () => {
      if (!armed) {
        // Read at the tap, not at wiring: the label follows the chosen language.
        // Only one button is armed at a time; the earlier one is put back
        // quietly so no "canceled" is announced while another is armed.
        armedResets.forEach((d) => { if (d !== disarm) d(); });
        orig = btn.textContent;
        armed = true;
        armedAt = clockNow();
        btn.textContent = tr("androidResetTapAgain", "Tap again to confirm");
        say(tr("androidResetArmed", "$1: this removes $2. Tap the button again within 3 seconds to confirm.", [orig, removes()]));
        timer = setTimeout(() => { armed = false; btn.textContent = orig; say(tr("androidResetCancelled", "$1 canceled. Nothing was changed.", [orig])); }, 3000);
        return;
      }
      if (clockNow() - armedAt < CONFIRM_GUARD_MS) return;
      clearTimeout(timer); armed = false; btn.textContent = orig;
      await action();
    });
  }
  function renderReset() {
    // `caloriesAvoided` and `recipesChosen` are LEGACY keys, kept on this list
    // deliberately. Nothing writes either any more — the calorie figure was an
    // assumed per-meal number multiplied by every block, and it stopped being
    // computed and stopped being shown — but a phone that ran an earlier build
    // still holds the value. CLAUDE.md §6 forbids silently resetting it, and the
    // extension keeps its own copy verbatim for the same reason ("it is no
    // longer a headline number, but it is their data"). Listing it here is what
    // makes it the USER's to clear: drop it and the value is orphaned on the
    // device with no control anywhere that can reach it.
    const STATS = ["stats", "legacy", "blockedVisits", "blockedByApp", "blockedByDomain", "blockedByCategory", "blockedByCountry", "caloriesAvoided", "recipesChosen"];
    // `avgMealCost`, `avgMealCalories`, `mealStatsCustomized` and `currency` are
    // legacy for the same reason: the estimate row they fed is gone, and the
    // values stay on the device until the user asks for them to go.
    // `appBlockConvenience` is a LEGACY key: the Convenience pill is gone (no
    // blocklist row was ever `convenience`, so it could never match an app), but
    // a phone that ran an earlier build may still hold the value. It stays on the
    // removal list so "Reset settings" sweeps it instead of orphaning it.
    const SETTINGS = ["timerSeconds", "passDurationMinutes", "scheduleEnabled", "scheduleStart", "scheduleEnd", "customSites", "androidAllowlist", "enabledCountries", "enabledCategories", "themeMode", "themeColors", "avgMealCost", "avgMealCalories", "mealStatsCustomized", "currency", "appBlockingEnabled", "appBlockDelivery", "appBlockFastFood", "appBlockRestaurant", "appBlockGrocery", "appBlockConvenience", "appBlockCoffee", "appBlockDessert", "appBlockMealKit", "appUnlockMinutes", "passDailyLimit", "passCooldownMinutes", "appUnlocks", "appAllowBrands", "blockedByApp"];
    const note = (m) => { $("resetNote").textContent = m; };
    armConfirm($("resetStats"), async () => { if (!(await saved(fs.storage.remove(STATS)))) { note(tr("androidStatsNotReset", "Stats were not reset.")); return; } note(tr("androidStatsReset", "Stats reset.")); refresh(); },
      () => tr("androidResetRemovesStats", "your counts of interrupted apps and the most-blocked-apps list; settings stay"));
    armConfirm($("resetSettings"), async () => { if (!(await saved(fs.storage.remove(SETTINGS)))) { note(tr("androidSettingsNotReset", "Settings were not reset.")); return; } note(tr("resetDoneNotice", "Done. Reloading…")); setTimeout(() => location.reload(), 500); },
      () => tr("androidResetRemovesSettings", "your timer, schedule, blocked categories, per-app choices, unlocks, theme and the most-blocked-apps list; other stats stay"));
    armConfirm($("factoryReset"), async () => { if (!(await saved(fs.storage.clear()))) { note(tr("androidFactoryNotReset", "Factory reset did not complete.")); return; } note(tr("resetDoneNotice", "Done. Reloading…")); setTimeout(() => location.reload(), 500); },
      () => tr("androidResetRemovesFactory", "your stats, settings, theme and the welcome screen choice; pass limits stay in force until midnight"));
  }

  // ---- tilting tiles (Aero/One-UI press tilt; reduced-motion aware) --------
  const reduceMotion = !!(self.matchMedia && self.matchMedia("(prefers-reduced-motion: reduce)").matches);
  function initTilt() {
    if (reduceMotion) return;
    document.querySelectorAll(".stat, [data-tilt]").forEach((tile) => {
      let pressed = false;
      // The rect is read ONCE per press, not per sample. `getBoundingClientRect`
      // forces a synchronous layout flush, and this read it inside the
      // `pointermove` handler and then wrote `style.transform` straight after —
      // so every touch sample was read-after-write against a dirty layout tree.
      // A tile cannot move or resize while a finger is held down on it, so one
      // measurement covers the whole gesture.
      let rect = null;
      // …and the write is coalesced to ONE per frame. `pointermove` is delivered
      // at the touch digitiser's rate (120-240 Hz on current phones), while the
      // display can only show one transform per frame, so the extra writes were
      // layout work with no pixel to show for it — on the same main thread the
      // synchronous storage bridge runs on. extension/settings.js already
      // rAF-coalesces its equivalent; this was the platform-local regression from
      // that shared design. The rendered output is unchanged: the transform is
      // still computed from the newest pointer position, just once per frame.
      let queued = null, frame = 0;
      const apply = () => {
        frame = 0;
        const e = queued;
        queued = null;
        if (!e || !rect || !rect.width || !rect.height) return;
        const px = ((e.clientX - rect.left) / rect.width) - 0.5;   // -0.5 … 0.5
        const py = ((e.clientY - rect.top) / rect.height) - 0.5;
        const max = 7;
        tile.style.transform = `perspective(760px) rotateX(${(-py * max).toFixed(2)}deg) rotateY(${(px * max).toFixed(2)}deg) scale(.985)`;
      };
      const move = (e) => {
        queued = { clientX: e.clientX, clientY: e.clientY };
        if (!frame) frame = requestAnimationFrame(apply);
      };
      const reset = () => {
        pressed = false;
        queued = null;
        if (frame) { cancelAnimationFrame(frame); frame = 0; }
        tile.style.transform = "";
      };
      tile.addEventListener("pointerdown", (e) => { pressed = true; rect = tile.getBoundingClientRect(); move(e); });
      tile.addEventListener("pointermove", (e) => { if (pressed) move(e); });
      ["pointerup", "pointercancel", "pointerleave"].forEach((ev) => tile.addEventListener(ev, reset));
    });
  }

  // Permission/status refresh, published out of renderAppBlocking so the poll
  // below and the main toggle can both run it.
  //
  // It used to be reachable only from inside that function and from a
  // `visibilitychange` listener, and the 2s interval refreshed the headline and
  // the stats but none of the permission rows, so a granted permission stayed
  // shown as "Off" until the app was backgrounded and brought back.
  let refreshPermissionStatuses = () => {};
  // Redraw hooks for text that is built once and not on the poll; the language
  // change handler in start() calls them.
  let appCountDraw = () => {};
  let appListDraw = () => {};
  let limitsDraw = () => {};

  // Mirrors the stored `appBlockingEnabled`, defaulting ON like AppBlockPolicy.
  // Held here rather than re-read inside refreshStatuses so renderAppBlocking
  // keeps reading its whole state in ONE storage.get — the shape
  // test/android-controls.test.js relies on to prove every pill it draws is
  // drawn from storage.
  let appBlockingOn = true;

  // App-grouping categories the user has switched off (`delivery`, `coffee`, …).
  // An app in one of them is not blocked whatever its own row says, because
  // AppBlockPolicy checks the category first, so the per-app list reads it too.
  const appCategoryOff = new Set();

  // ---- native app blocking (Android AccessibilityService) ------------------
  // Whether the restricted-settings help applies to this install: Android 13+
  // (SDK 33) and not installed from Google Play. Neither value changes while
  // the app runs, so both are read once per page load and the promise is kept.
  // A missing bridge method or a null result counts as "unknown", which the
  // caller treats as "show the help".
  let restrictedSettingsPromise = null;
  function restrictedSettingsApply(ab) {
    if (!restrictedSettingsPromise) {
      restrictedSettingsPromise = (async () => {
        let sdk = null, playStore = null;
        try { if (typeof ab.sdkInt === "function") sdk = await ab.sdkInt(); } catch (e) { sdk = null; }
        try { if (typeof ab.installedFromPlayStore === "function") playStore = await ab.installedFromPlayStore(); } catch (e) { playStore = null; }
        if (typeof sdk !== "number" || typeof playStore !== "boolean") return true;
        return sdk >= 33 && !playStore;
      })();
    }
    return restrictedSettingsPromise;
  }

  async function renderAppBlocking() {
    const ab = fs.appBlocking;
    const panel = $("appBlockPanel");
    if (!panel || !ab || !ab.available) return;   // browser / unsupported: stays hidden
    panel.hidden = false;

    // One entry per app-grouping category, matching the pills in index.html and
    // AppBlockPolicy.categoryEnabled. `convenience` was here, and in the pills,
    // and in the policy — and no package could ever carry it, because no
    // blocklist row is `convenience`. It was a switch that did nothing.
    // test/android-controls.test.js now holds all four lists to each other.
    const CATS = { delivery: "appBlockDelivery", fast_food: "appBlockFastFood", restaurant: "appBlockRestaurant", grocery: "appBlockGrocery", coffee: "appBlockCoffee", dessert: "appBlockDessert", meal_kit: "appBlockMealKit" };

    function mark(id, on, label) {
      const wrap = $(id);
      if (!wrap) return;
      // Write-if-changed. Three of these run on every tick of the 2s poll and the
      // answer is the same almost every time. The signature carries the LABEL as
      // well as the boolean, because the label is localised text that a language
      // change moves while the boolean stands still.
      //
      // The state is real TEXT ("Accessibility service · On"), read by every
      // screen reader. It used to be mirrored into aria-label on a role-less span,
      // which assistive tech ignores, so the state was announced by nobody.
      const sig = `${on}|${label}`;
      if (wrap.dataset.mark === sig) return;
      wrap.dataset.mark = sig;
      wrap.classList.toggle("on", on);
      const tspan = wrap.querySelector(".t");
      if (tspan) tspan.textContent = tr("androidLabelState", "$1 · $2", [label, on ? tr("androidStateOn", "Turned on") : tr("androidStateOff", "Turned off")]);
    }
    async function refreshStatuses() {
      let a11y = false, overlay = false;
      try { a11y = await ab.accessibilityEnabled(); } catch (e) {}
      try { overlay = await ab.overlayEnabled(); } catch (e) {}
      mark("stAccessibility", a11y, tr("androidAccessibilityService", "Accessibility service"));
      mark("stOverlay", overlay, tr("androidDisplayOverApps", "Display over other apps"));
      setText($("a11yStatus"), a11y
        ? tr("androidA11yOn", "Accessibility service is on — app blocking can run.")
        : tr("androidA11yOff", "Turn on the FitShield accessibility service to block apps. It only reads which app comes to the front — never screen content."));
      $("a11yOpen").hidden = a11y;
      // "Toggle greyed out?" help. Android 13+ greys out the accessibility
      // toggle only for sideloaded installs, so the help is offered when the
      // service is off AND this is Android 13+ AND not a Play Store install.
      // If either fact cannot be read, the help is shown (the old behaviour).
      const restrictedHelp = !a11y && (await restrictedSettingsApply(ab));
      document.querySelectorAll(".restricted-help").forEach((d) => { d.hidden = !restrictedHelp; });
      $("overlayCard").hidden = overlay;   // shown only when the permission is missing

      // Dashboard prompt for the one step that is left. Shown only when app
      // blocking is switched on (it defaults on) and the service that carries
      // it out is not, which is exactly the state where opening a food app does
      // nothing and there is otherwise no sign of why.
      const setup = $("appBlockSetup");
      if (setup) {
        setup.hidden = a11y || !appBlockingOn;
        if (!setup.hidden) {
          setText($("appBlockSetupText"),
            tr("androidSetupText", "To block food apps on this phone, FitShield needs Android's accessibility service — it only reads which app comes to the front, never screen content."));
        }
      }

      // Notifications. The optional keep-alive notification needs the permission
      // on Android 13+; say so when it is off.
      if ($("notifStatus") && ab.notificationsEnabled) {
        // Only relevant once the user has opted in to the keep-alive.
        let notifications = true;
        let keepAlive = false;
        try { keepAlive = ab.keepAliveEnabled ? await ab.keepAliveEnabled() : false; } catch (e) {}
        try { notifications = !keepAlive || await ab.notificationsEnabled(); } catch (e) {}
        $("notifStatus").hidden = notifications;
        $("notifOpen").hidden = notifications;
        if (!notifications) {
          setText($("notifStatus"),
            tr("androidNotifOff", "Notifications are turned off for FitShield, so the optional background-reliability notification cannot be shown."));
        }
      }
      // Optional background-protection status (battery-optimization exemption).
      if ($("batteryStatus") && ab.batteryUnrestricted) {
        let unrestricted = false;
        try { unrestricted = await ab.batteryUnrestricted(); } catch (e) {}
        setText($("batteryStatus"), unrestricted
          ? tr("androidBatteryUnrestricted", "Battery: unrestricted — the background service won't be stopped.")
          : tr("androidBatteryOptimized", "Battery: optimized. For best reliability, set FitShield to unrestricted."));
        $("batteryOpen").hidden = unrestricted;
      }
    }
    const refreshA11y = refreshStatuses;   // (name kept for the toggle handler below)
    refreshPermissionStatuses = refreshStatuses;

    // Prominent disclosure before the accessibility request.
    //
    // "Open Accessibility settings" used to open the system screen immediately.
    // Google requires the disclosure to be shown in the app, before the request,
    // and accepted by an affirmative action — and the AccessibilityService
    // declaration is one of the two most scrutinised things on this listing. The
    // native bridge refuses to open anything until recordConsent() has run, so
    // this is a gate rather than a courtesy.
    const disclosure = $("a11yDisclosure");
    function showDisclosure() {
      if (!disclosure) { ab.openSettings(); return; }
      openDialog(disclosure, $("a11yAccept"));
    }
    async function requestAccessibility() {
      let consented = false;
      try { consented = ab.consentGiven ? await ab.consentGiven() : true; } catch (e) {}
      if (consented) { ab.openSettings(); return; }
      showDisclosure();
    }

    $("a11yOpen").addEventListener("click", requestAccessibility);

    // The dashboard prompt takes the SAME path: the disclosure is a Play
    // requirement and a second entry point that skipped it would be the
    // violation, not a shortcut.
    if ($("appBlockSetupOpen")) {
      $("appBlockSetupOpen").addEventListener("click", requestAccessibility);
    }
    if (disclosure) {
      $("a11yAccept").addEventListener("click", async () => {
        try { if (ab.recordConsent) await ab.recordConsent(); } catch (e) {}
        closeDialog(disclosure);
        ab.openSettings();
      });
      $("a11yDecline").addEventListener("click", () => {
        // Declining records nothing and enables nothing. The accessibility
        // service stays off, so no app is blocked.
        closeDialog(disclosure);
      });
    }
    $("overlayOpen").addEventListener("click", () => ab.openOverlaySettings());
    if ($("notifOpen") && ab.openNotificationSettings) {
      $("notifOpen").addEventListener("click", () => ab.openNotificationSettings());
    }
    // Optional "background protection" keep-alive toggle + battery exemption.
    if ($("keepAliveEnabled") && ab.keepAliveEnabled) {
      try { $("keepAliveEnabled").checked = await ab.keepAliveEnabled(); } catch (e) {}
      $("keepAliveEnabled").addEventListener("change", async () => {
        if (!ab.setKeepAlive) return;
        const box = $("keepAliveEnabled");
        const want = box.checked;
        if (!(await saved(ab.setKeepAlive(want)))) box.checked = !want;
      });
    }
    if ($("batteryOpen") && ab.openBatterySettings) {
      $("batteryOpen").addEventListener("click", () => ab.openBatterySettings());
    }
    // Returning from a system settings screen is covered by the single resume
    // handler in start(), which refreshes the headline and the stats as well as
    // these rows. The listener that used to sit here refreshed only the
    // permission rows — and it was registered INSIDE this function, so on any
    // build where the early return above fires there was no resume refresh at
    // all.

    // How many apps can be blocked — and, when that is ZERO, saying so.
    //
    // This was `if (n)`, so a count of 0 left the line blank. Zero is not a boring
    // case: `WebAppBridge.appPackageCount()` now reports the size of the matcher the
    // AccessibilityService actually holds, and the one way it reaches 0 is
    // `PackageBlocklist.fromAssets` failing to read the generated dataset. That
    // failure is deliberately absorbed rather than thrown — a crash-looping
    // accessibility service is worse for the user than app blocking being off — but
    // absorbing it silently left every category pill showing "on" above a feature
    // that could not match a single app. This is the existing line for app-blocking
    // readiness, so it carries the news rather than a new control being invented for
    // it.
    try {
      const n = await ab.packageCount();
      // Redrawn on a language change, from the same count.
      appCountDraw = () => setText($("appBlockCount"), n
        ? (n === 1
          ? tr("androidAppCountOne", "1 app can be blocked (more brands added over time).")
          : tr("androidAppCount", "$1 apps can be blocked (more brands added over time).", [String(n)]))
        : tr("androidAppCountZero", "No apps can be blocked on this build — FitShield could not read its bundled app list, so app blocking is inactive. Reinstalling the app should restore it."));
      appCountDraw();
    } catch (e) {}

    // Read the key for EVERY pill, not a hand-written subset. This listed four of
    // the eight category keys, so Coffee, Dessert, Meal kit and Convenience read
    // back `undefined` and took the `default ON` branch below: a user who turned
    // Coffee off and reopened Settings was shown Coffee on, while the policy —
    // which reads the stored value — was still not blocking it. The switch and
    // the behaviour disagreed, and only the switch was visible.
    // The master switch is the dashboard toggle (fs.blocking), not a second
    // control here. Defaults ON when absent, matching AppBlockPolicy.isEnabled.
    let s = {};
    try { s = await fs.storage.get(["appUnlockMinutes", "passDurationMinutes", ...Object.values(CATS)]); } catch (e) { /* defaults apply; the pills stay usable */ }
    // Decided like AppBlockPolicy.bool(def=true): ON unless clearly "false".
    const catFlags = {};
    Object.values(CATS).forEach((k) => { catFlags[k] = true; });
    let catOn = {};
    try { catOn = await fs.blocking.flags(catFlags); } catch (e) { /* all ON, like an absent key */ }
    try { appBlockingOn = await fs.blocking.isEnabled(); } catch (e) { /* keep the last known state */ }

    appCategoryOff.clear();
    Object.keys(CATS).forEach((cat) => { if (s[CATS[cat]] === false) appCategoryOff.add(cat); });

    document.querySelectorAll("#appBlockPanel .pill[data-cat]").forEach((pill) => {
      const key = CATS[pill.dataset.cat];
      const on = catOn[key] !== false;   // categories default ON, fail closed
      pill.classList.toggle("on", on);
      pill.setAttribute("aria-pressed", String(on));
      pill.addEventListener("click", async () => {
        const next = !pill.classList.contains("on");
        pill.classList.toggle("on", next);
        pill.setAttribute("aria-pressed", String(next));
        if (!(await saved(fs.storage.set({ [key]: next })))) {
          // Not stored: show the real state, not the one that was tapped.
          pill.classList.toggle("on", !next);
          pill.setAttribute("aria-pressed", String(!next));
          return;
        }
        if (next) appCategoryOff.delete(pill.dataset.cat); else appCategoryOff.add(pill.dataset.cat);
        appListDraw();
      });
    });

    // Opt-in pass limits; 0 = off. Same range and same clamp as core / PassLimit.kt.
    // A looser value is held by the app until local midnight, so after every write
    // the two keys and `passLimitPending` are read back and the inputs show the
    // limits in force, with a note saying when a looser one starts.
    const LIMIT_KEYS = ["passDailyLimit", "passCooldownMinutes"];
    const pendingOf = (raw) => {
      let p = raw;
      if (typeof p === "string") { try { p = JSON.parse(p); } catch (e) { p = null; } }
      return p && typeof p === "object" && Number(p.effectiveAt) > 0 ? p : null;
    };
    const timeOf = (ms) => {
      const o = { hour: "numeric", minute: "2-digit" };
      const lang = self.FitShieldI18n && self.FitShieldI18n.getLanguage ? self.FitShieldI18n.getLanguage() : "";
      try { return new Date(Number(ms) || 0).toLocaleTimeString(lang || [], o); } catch (e) { return new Date(Number(ms) || 0).toLocaleTimeString([], o); }
    };
    async function showLimits(force) {
      const pl = await fs.storage.get(LIMIT_KEYS.concat("passLimitPending"));
      LIMIT_KEYS.forEach((key) => {
        if (force || document.activeElement !== $(key)) $(key).value = String(clampLimit(key, pl[key], 0));
      });
      const note = $("passLimitPendingNote");
      if (note) {
        const pending = pendingOf(pl.passLimitPending);
        note.hidden = !pending;
        setText(note, pending ? tr("passLimitPending", "Your looser limit takes effect at $1.", [timeOf(pending.effectiveAt)]) : "");
      }
    }
    limitsDraw = () => showLimits().catch(() => {});
    await showLimits();
    LIMIT_KEYS.forEach((key) => {
      $(key).addEventListener("change", async () => {
        const value = clampLimit(key, $(key).value, 0);
        $(key).value = value;
        const ok = await saved(fs.storage.set({ [key]: value }));
        await showLimits(!ok); // a rejected save redraws from storage even while focused
      });
    });

    // AppBlockPolicy.unlockMinutes falls back to passDurationMinutes when
    // appUnlockMinutes is absent (an extension backup restored on the phone), so
    // show the number "Open anyway" will actually grant.
    $("appUnlockMinutes").value = clampLimit(
      "appUnlockMinutes",
      s.appUnlockMinutes !== undefined ? s.appUnlockMinutes : s.passDurationMinutes,
      5
    );
    $("appUnlockMinutes").addEventListener("change", async () => {
      // Show what is stored, not what was typed.
      $("appUnlockMinutes").value = String(clampLimit("appUnlockMinutes", $("appUnlockMinutes").value, 5));
      if (!(await saved(fs.storage.set({ appUnlockMinutes: clampLimit("appUnlockMinutes", $("appUnlockMinutes").value, 5) })))) {
        const now = await fs.storage.get(["appUnlockMinutes"]);
        $("appUnlockMinutes").value = String(Number(now.appUnlockMinutes) || 5);
      }
    });

    renderAppList();
    refreshA11y();
  }

  // Per-app on/off list (opt out specific apps even when their category is on).
  async function renderAppList() {
    const search = $("appSearch"), list = $("appList");
    if (!search || !list) return;
    let apps = [];
    let failed = false;
    try { apps = await fs.appBlocking.list(); } catch (e) { failed = true; }
    if (!Array.isArray(apps)) { apps = []; failed = true; }
    apps = apps.filter((a) => a && typeof a === "object" && typeof a.displayName === "string" && a.displayName.trim() !== "");
    apps.sort((a, b) => String(a.displayName).localeCompare(String(b.displayName)));
    let storedAllow;
    try { storedAllow = (await fs.storage.get(["appAllowBrands"])).appAllowBrands; } catch (e) { failed = true; }
    let allowed = new Set(Array.isArray(storedAllow) ? storedAllow : []);
    // Allowed apps first, pinned as the panel opened so a row does not jump on tap:
    // past the 60-row cap an allowed app was hidden unless searched for.
    const pinned = new Set(allowed);
    function draw() {
      const q = (search.value || "").trim().toLowerCase();
      list.replaceChildren();
      if (failed) {
        // A load failure is not "no apps": say what happened and offer a retry.
        const row = el("li", "item");
        row.append(el("span", null, tr("androidAppListFailed", "Couldn’t load the app list.")));
        const retry = el("button", "secondary", tr("androidTryAgain", "Try again"));
        retry.addEventListener("click", () => { search.removeEventListener("input", draw); renderAppList(); });
        row.appendChild(retry);
        list.appendChild(row);
        return;
      }
      const matches = apps.filter((a) => !q || String(a.displayName).toLowerCase().includes(q) || String(a.brandId).includes(q));
      if (!matches.length) { list.appendChild(el("li", "item muted", apps.length ? tr("androidNoMatches", "No matches") : tr("androidNoAppsMapped", "No apps mapped yet."))); return; }
      const SHOWN = 60;
      [...matches.filter((a) => pinned.has(a.brandId)), ...matches.filter((a) => !pinned.has(a.brandId))].slice(0, SHOWN).forEach((a) => {
        const row = el("li", "item");
        row.append(el("span", null, a.displayName));
        // "on" = blocked. A switched-off category wins over the app's own row,
        // exactly as in AppBlockPolicy; the row used to say "Blocked" for an app
        // that opened with no pause at all.
        const categoryOff = appCategoryOff.has(a.category);
        const on = !categoryOff && !allowed.has(a.brandId);
        const stateText = categoryOff
          ? tr("androidAppCategoryOff", "Category off")
          : on ? tr("androidBlocked", "Blocked") : tr("androidAllowed", "Allowed");
        const pill = el("button", on ? "pill on" : "pill", stateText);
        pill.dataset.brand = a.brandId;
        pill.disabled = categoryOff;
        pill.setAttribute("aria-pressed", String(on));
        pill.setAttribute("aria-label", tr("androidLabelColon", "$1: $2", [a.displayName, stateText]));
        pill.addEventListener("click", async () => {
          const wasAllowed = allowed.has(a.brandId);
          if (wasAllowed) allowed.delete(a.brandId); else allowed.add(a.brandId);
          if (!(await saved(fs.storage.set({ appAllowBrands: [...allowed] })))) {
            // Not stored: put the in-memory list back so the row shows the truth.
            if (wasAllowed) allowed.add(a.brandId); else allowed.delete(a.brandId);
          }
          draw();
          const again = Array.from(list.querySelectorAll("button[data-brand]")).find((b) => b.dataset.brand === a.brandId);
          if (again) again.focus();
        });
        row.appendChild(pill);
        list.appendChild(row);
      });
      if (matches.length > SHOWN) {
        list.appendChild(el("li", "item muted", tr("androidAppListShowing", "Showing $1 of $2. Search to narrow the list.", [String(SHOWN), String(matches.length)])));
      }
    }
    search.addEventListener("input", draw);
    appListDraw = draw;
    draw();
  }

  // ---- backup export / import wiring ----------------------------------------
  function wireBackup() {
    const exportBtn = $("exportBtn");
    const importBtn = $("importBtn");
    const exDlg = $("backupExportDialog");
    const encrypt = $("backupEncrypt");
    const pass = $("backupPass");
    const confirm = $("backupPassConfirm");
    const exErr = $("backupExportError");
    const resetExport = () => {
      clearField(pass); clearField(confirm);
      clearFieldError(exErr, [pass, confirm]);
      if (encrypt) encrypt.checked = false;
      const f = $("backupExportFields"); if (f) f.hidden = true;
    };
    function closeExport() { resetExport(); if (exDlg && !exDlg.hidden) closeDialog(exDlg); }
    if (exportBtn) exportBtn.addEventListener("click", () => {
      if (pending || !exDlg || !exDlg.hidden) return;
      resetExport();
      openDialog(exDlg, encrypt);
    });
    if (encrypt) encrypt.addEventListener("change", () => {
      $("backupExportFields").hidden = !encrypt.checked;
      clearField(pass); clearField(confirm);
      clearFieldError(exErr, [pass, confirm]);
      if (encrypt.checked) pass.focus();
    });
    const exCancel = $("backupExportCancel");
    if (exCancel) exCancel.addEventListener("click", closeExport);
    const exForm = $("backupExportForm");
    if (exForm) exForm.addEventListener("submit", (e) => {
      if (e && e.preventDefault) e.preventDefault();
      if (pending) return;
      let passphrase = "";
      if (encrypt && encrypt.checked) {
        clearFieldError(exErr, [pass, confirm]);
        passphrase = pass.value;
        if (!passphrase) { showFieldError(exErr, pass, passphraseText("passphraseEmpty")); pass.focus(); return; }
        if (passphrase !== confirm.value) {
          clearField(confirm);
          showFieldError(exErr, confirm, passphraseText("passphraseMismatch"));
          confirm.focus();
          return;
        }
      }
      closeExport();   // clears both fields before the (async) native hop
      setPending("export");
      fs.importExport.export(passphrase).then((r) => {
        if (r && r.ok === false) { setPending(null); startFailed(r); }
      }, () => { setPending(null); startFailed({ ok: false, reason: "bridge_error", action: "exportSettings" }); });
      passphrase = "";
    });

    if (importBtn) importBtn.addEventListener("click", () => {
      if (pending) return;
      setPending("import");
      fs.importExport.import().then((r) => {
        if (r && r.ok === false) { setPending(null); startFailed(r); }
      }, () => { setPending(null); startFailed({ ok: false, reason: "bridge_error", action: "importSettings" }); });
    });
    const impForm = $("backupImportForm");
    const impPass = $("backupImportPass");
    if (impForm) impForm.addEventListener("submit", (e) => {
      if (e && e.preventDefault) e.preventDefault();
      if (!pending || pending.kind !== "import" || pending.phase !== "passphrase") return;
      const value = impPass.value;
      clearFieldError($("backupImportError"), [impPass]);
      if (!value) { showFieldError($("backupImportError"), impPass, passphraseText("passphraseEmpty")); impPass.focus(); return; }
      clearField(impPass);
      pending.phase = "submitting";
      clearTimeout(pendingTimer);
      pendingTimer = setTimeout(() => {
        pending = null; closeImportDialog(); syncBackupButtons();
        toast(nativeFailureText("bridge_error", "importSettings"), "error"); // after the close, which clears the dialog's own message
      }, PENDING_FAILSAFE_MS);
      $("backupImportGo").disabled = true;
      const fail = (r) => { if (pending && pending.kind === "import" && pending.phase === "submitting") onPassphraseResult(r); };
      fs.importExport.importWithPassphrase(value).then((r) => {
        if (r && r.ok === false) fail(r);
      }, () => fail({ ok: false, reason: "bridge_error", action: "importSettings" }));
    });
    const impCancel = $("backupImportCancel");
    if (impCancel) impCancel.addEventListener("click", () => {
      closeImportDialog();
      const was = pending;
      setPending(null);
      if (was && was.kind === "import") Promise.resolve(fs.importExport.cancelImport && fs.importExport.cancelImport()).catch(() => {});
    });
  }

  // ---- wiring --------------------------------------------------------------
  function wire() {
    // One toggle at a time: a second tap while the first is in flight would read
    // the same state and repeat it, silently losing a tap. The lock always
    // releases (finally), and a bridge that never answers is cut off by a timeout.
    let toggling = false;
    const withTimeout = (p, ms) => new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject({ reason: "timeout", action: "toggle" }), ms);
      Promise.resolve(p).then((v) => { clearTimeout(timer); resolve(v); }, (e) => { clearTimeout(timer); reject(e); });
    });
    $("toggle").addEventListener("click", async () => {
      if (toggling) return;
      toggling = true;
      $("toggle").setAttribute("aria-busy", "true");
      try {
        await saved(withTimeout((async () => ((await fs.blocking.isEnabled()) ? fs.blocking.disable() : fs.blocking.enable()))(), 15000));
        // The setup prompt follows the switch too.
        await renderStatus();
        refreshPermissionStatuses();
      } catch (e) { /* render errors are written by renderStatus itself */ }
      finally {
        toggling = false;
        $("toggle").removeAttribute("aria-busy");
      }
    });
    wireBackup();
    const bmc = $("bmcBtn");
    if (bmc) bmc.addEventListener("click", () => { if (fs.tabs && fs.tabs.create) fs.tabs.create("https://buymeacoffee.com/eeshgarg"); });
  }
  // ---- first-run welcome (shown once) --------------------------------------
  async function renderWelcome() {
    const overlay = $("welcome");
    if (!overlay) return;
    const seen = (await fs.storage.get(["androidWelcomed"])).androidWelcomed;
    if (seen) return;
    openDialog(overlay, $("welcomeGo"));
    $("welcomeGo").addEventListener("click", () => { saved(fs.storage.set({ androidWelcomed: true })); closeDialog(overlay); });
  }

  async function start() {
    if (!fs || !fs.blocking) { $("statusText").textContent = tr("androidBridgeUnavailable", "Platform bridge unavailable."); return; }
    renderWelcome();
    wire();
    renderTheme();
    renderLanguage();
    renderReset();
    // A bridge read that rejects must never become an unhandled rejection that
    // stops the rest of start(); renderStatus writes its own error line.
    const safe = (p) => Promise.resolve(p).catch(() => {});
    safe(renderAppBlocking());
    safe(renderStatus());
    safe(renderStats());
    safe(renderRecap());
    if ($("recapCopy")) $("recapCopy").addEventListener("click", copyRecap);
    renderTiming();
    renderRecipes();
    initTilt();

    // Everything the poll refreshes, in one place, so the poll and the resume
    // path cannot drift apart.
    const tick = () => { safe(renderStatus()); safe(renderStats()); safe(renderRecap()); safe(refreshPermissionStatuses()); };

    // ONE resume refresh, and it covers all three.
    //
    // The only `visibilitychange` listener used to live inside renderAppBlocking
    // and call refreshStatuses alone, so the permission rows were re-read on
    // resume while the headline and the stats were not — and with the poll now
    // paused while hidden, that would have been the difference between "nothing
    // is stale on resume" and "two thirds of the screen is". It is registered
    // here, unconditionally, rather than behind renderAppBlocking's early return.
    // Pass limits are re-read on resume only: a looser limit may have taken effect.
    document.addEventListener("visibilitychange", () => { if (!document.hidden) { tick(); limitsDraw(); } });

    // A language change re-localizes the static markup by itself (i18n.js); this
    // redraws the text this file builds. It is fired by setLanguage, whichever
    // surface asked for the change.
    if (self.FitShieldI18n && self.FitShieldI18n.onChange) {
      self.FitShieldI18n.onChange(() => {
        refresh();
        renderRecipes();
        appCountDraw();
        appListDraw();
        limitsDraw();
        refreshPermissionStatuses();
      });
    }

    // THE POLL STAYS, AT THE SAME PERIOD. ARCHITECTURE.md records why: the
    // permission rows are polled rather than latched because Android publishes no
    // change event for accessibility-enabled, overlay-granted, notifications-
    // enabled or battery-unrestricted. Lengthening the period is a user-visible
    // latency change that wants a device to judge, so it is left alone.
    //
    // What changes is that it no longer runs with the app off-screen. MainActivity
    // has no `onPause` override, so WebView timers are never paused for us, and
    // this interval was making roughly seven synchronous bridge hops a second —
    // several of them real binder IPCs (PackageManager, Settings.Global,
    // Settings.Secure, canDrawOverlays, NotificationManagerCompat, PowerManager) —
    // forever, including while the user was in another app entirely. That was the
    // single largest avoidable battery cost in the product, and nothing on screen
    // could be read while it was being paid.
    setInterval(() => { if (!document.hidden) tick(); }, 2000);
  }

  if (self.FitShieldI18n && self.FitShieldI18n.ready) self.FitShieldI18n.ready.then(start, start);
  else start();
})();
