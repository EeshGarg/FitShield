/**
 * Settings page: export stats history and custom sites as spreadsheet (CSV) files.
 *
 * Two buttons, one file each. Browsers often block or prompt on a second download
 * triggered from one click, so one gesture per file keeps both reliable, and each
 * button names the file it saves. The content comes from FitShieldBackup.exportCsv
 * (pure); this file only reads storage via collectBackup(), downloads and announces.
 */
(function (global) {
  "use strict";

  function init() {
    const doc = global.document;
    const notice = doc.getElementById("csvExportNotice");
    const buttons = [
      ["exportCsvHistory", "stats-history.csv"],
      ["exportCsvSites", "custom-sites.csv"]
    ];
    const t = (key, fallback, subs) => {
      const value = typeof FitShieldI18n !== "undefined" ? FitShieldI18n.t(key, subs) : key;
      return value === key ? fallback.replace("$1", subs ? subs[0] : "") : value;
    };
    const say = (message) => { if (notice) notice.textContent = message; };

    const download = (name, text) => {
      if (typeof FitShieldBackupPassphrase === "undefined" || !FitShieldBackupPassphrase.downloadText) throw new Error("download helper unavailable");
      FitShieldBackupPassphrase.downloadText(text, name, "text/csv;charset=utf-8");
    };

    // A storage read that never settles must not leave the button dead.
    const READ_TIMEOUT_MS = 5000;
    const withTimeout = (promise) => new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error("storage read timed out")), READ_TIMEOUT_MS);
      promise.then((v) => { clearTimeout(timer); resolve(v); }, (e) => { clearTimeout(timer); reject(e); });
    });

    buttons.forEach(([id, name]) => {
      const button = doc.getElementById(id);
      if (!button) return;
      let running = false;
      button.addEventListener("click", async () => {
        if (running) return;
        running = true;
        button.disabled = true;
        button.setAttribute("aria-disabled", "true");
        try {
          if (typeof FitShieldBackup === "undefined" || !FitShieldBackup.exportCsv) throw new Error("csv unavailable");
          const state = await withTimeout(Promise.resolve(FitShieldBackup.collectBackup()));
          const text = FitShieldBackup.exportCsv(state, Date.now()).files[name];
          if (typeof text !== "string") throw new Error("missing file");
          download(name, text);
          say(t("exportCsvSuccessNotice", "Saved $1.", [name]));
        } catch (error) {
          console.error("Failed to export CSV:", error);
          say(t("exportCsvErrorNotice", "FitShield could not save the spreadsheet file. Check that downloads are allowed for this browser, then try again."));
        } finally {
          running = false;
          button.disabled = false;
          button.removeAttribute("aria-disabled");
        }
      });
    });
  }

  init();
})(typeof self !== "undefined" ? self : globalThis);
