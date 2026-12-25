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

    function download(name, text) {
      const url = URL.createObjectURL(new Blob([text], { type: "text/csv;charset=utf-8" }));
      const anchor = doc.createElement("a");
      anchor.href = url;
      anchor.download = name;
      doc.body.appendChild(anchor);
      anchor.click();
      anchor.remove();
      URL.revokeObjectURL(url);
    }

    buttons.forEach(([id, name]) => {
      const button = doc.getElementById(id);
      if (!button) return;
      button.addEventListener("click", async () => {
        try {
          if (typeof FitShieldBackup === "undefined" || !FitShieldBackup.exportCsv) throw new Error("csv unavailable");
          const state = await FitShieldBackup.collectBackup();
          const text = FitShieldBackup.exportCsv(state, Date.now()).files[name];
          if (typeof text !== "string") throw new Error("missing file");
          download(name, text);
          say(t("exportCsvSuccessNotice", "Saved $1.", [name]));
        } catch (error) {
          console.error("Failed to export CSV:", error);
          say(t("exportCsvErrorNotice", "FitShield could not save the spreadsheet file. Check that downloads are allowed for this browser, then try again."));
        }
      });
    });
  }

  init();
})(typeof self !== "undefined" ? self : globalThis);
