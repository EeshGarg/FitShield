/**
 * Passphrase UI for encrypted backups, shared by Settings and the welcome wizard.
 *
 * Owns: the export toggle and its two-field validation, the inline import form (never
 * window.prompt), and clearing every passphrase field. Passphrases live only in input
 * values; they are never stored, logged or kept in a variable past one call.
 *
 * The pages pass their own `t` and error-message function, so this file has no page
 * dependencies and no network, storage or crypto of its own (that is backup.js).
 */
(function (global) {
  "use strict";

  // Errors that keep the import form open so the person can type another passphrase.
  const RETRY_CODES = ["wrongPassphraseOrCorrupt", "passphraseEmpty", "passphraseInvalid"];

  function byId(id) {
    return document.getElementById(id);
  }

  function setInvalid(field, on) {
    if (!field) return;
    if (on) field.setAttribute("aria-invalid", "true");
    else field.removeAttribute("aria-invalid");
  }

  /** Name the export fields (the label text comes from the catalog). */
  function labelFields(t) {
    const label = t("backupPassphraseLabel");
    const set = (id, text) => { const el = byId(id); if (el) el.textContent = text; };
    set("backupPassphraseLabel", label);
    set("backupPassphraseConfirmLabel", t("backupPassphraseConfirmLabel"));
    set("importPassphraseLabel", label);
  }

  /**
   * Export side. Returns { passphrase(), clear() }. `passphrase()` returns the validated
   * passphrase, null when encryption is off, or false after showing a field-level error.
   */
  function initExport(t) {
    const toggle = byId("backupEncryptToggle");
    const fields = byId("backupEncryptFields");
    const pass = byId("backupPassphrase");
    const confirm = byId("backupPassphraseConfirm");
    const error = byId("backupEncryptError");

    if (!toggle || !fields || !pass || !confirm) {
      return { passphrase: () => null, clear() {} };
    }

    const clearError = () => {
      setInvalid(pass, false);
      setInvalid(confirm, false);
      if (error) error.textContent = "";
    };
    const clear = () => { pass.value = ""; confirm.value = ""; };
    const fail = (field, message) => {
      setInvalid(field, true);
      if (error) error.textContent = message;
      field.focus();
      return false;
    };

    toggle.addEventListener("change", () => {
      fields.hidden = !toggle.checked;
      clear();
      clearError();
    });

    return {
      clear,
      passphrase() {
        if (!toggle.checked) return null;
        clearError();
        if (!pass.value) return fail(pass, t("backupError_passphraseEmpty"));
        if (pass.value !== confirm.value) return fail(confirm, t("backupError_passphraseMismatch"));
        return pass.value;
      }
    };
  }

  /**
   * Import side. `submit(text, passphrase)` must throw on failure; a thrown error with
   * code wrongPassphraseOrCorrupt keeps the form for another try, any other error closes
   * it and the message goes to `report`. `errorMessage(error)` words an error for the person.
   * Returns { open(text), close() }.
   */
  function initImport({ t, submit, errorMessage, report, afterCancel }) {
    const form = byId("importPassphraseForm");
    const input = byId("importPassphrase");
    const status = byId("importPassphraseStatus");
    const cancel = byId("importPassphraseCancel");
    let pending = null;
    let seq = 0;          // bumped by every open/close; an attempt is live only while it matches
    let busy = false;

    if (!form || !input) {
      return { open: () => false, close() {} };
    }

    const submitButton = typeof form.querySelector === "function" ? form.querySelector('[type="submit"]') : null;
    const setBusy = (on) => {
      busy = on;
      if (submitButton) {
        submitButton.disabled = on;
        if (on) submitButton.setAttribute("aria-disabled", "true"); else submitButton.removeAttribute("aria-disabled");
      }
    };

    const say = (message) => { if (status) status.textContent = message; else report(message); };

    function close() {
      seq++;
      setBusy(false);
      pending = null;
      input.value = "";
      setInvalid(input, false);
      if (status) status.textContent = "";
      form.hidden = true;
    }

    form.addEventListener("submit", async (event) => {
      if (event && event.preventDefault) event.preventDefault();
      const text = pending;
      const passphrase = input.value;
      if (!text || busy) return;

      setInvalid(input, false);
      say("");

      if (!passphrase) {
        setInvalid(input, true);
        say(t("backupError_passphraseEmpty"));
        input.focus();
        return;
      }

      const attempt = ++seq;
      const cancelled = () => attempt !== seq;
      setBusy(true);
      try {
        await submit(text, passphrase, cancelled);
      } catch (error) {
        if (cancelled()) return; // the person cancelled or reopened: this attempt is history
        setBusy(false);
        input.value = "";
        if (error && (RETRY_CODES.includes(error.code))) {
          setInvalid(input, true);
          say(errorMessage(error));
          input.focus();
        } else {
          close();
          console.error("Failed to import settings:", error);
          report(errorMessage(error));
        }
        return;
      }
      if (cancelled()) return;
      close();
    });

    if (cancel) {
      cancel.addEventListener("click", () => { close(); if (afterCancel) afterCancel(); });
    }
    if (typeof window !== "undefined" && typeof window.addEventListener === "function") {
      window.addEventListener("pagehide", close);
    }

    return {
      close,
      open(text) {
        close();
        pending = text;
        form.hidden = false;
        input.focus();
        return true;
      }
    };
  }

  /**
   * The one download helper for backups and CSV files (settings and welcome load this file).
   * The anchor is always removed and the URL always revoked; on success the revoke is
   * deferred because Firefox can cancel a download whose Blob URL is revoked in the click's tick.
   */
  const REVOKE_DELAY_MS = 4000;
  function downloadText(text, fileName = "fitshield-settings.encrypted.json", type) {
    const doc = global.document;
    const url = URL.createObjectURL(new Blob([text], type ? { type } : undefined));
    let anchor = null;
    let clicked = false;
    try {
      anchor = doc.createElement("a");
      anchor.href = url;
      anchor.download = fileName;
      doc.body.appendChild(anchor);
      anchor.click();
      clicked = true;
    } finally {
      if (anchor) anchor.remove();
      if (clicked) setTimeout(() => URL.revokeObjectURL(url), REVOKE_DELAY_MS);
      else URL.revokeObjectURL(url);
    }
  }

  global.FitShieldBackupPassphrase = { labelFields, initExport, initImport, downloadText };
})(typeof self !== "undefined" ? self : globalThis);
