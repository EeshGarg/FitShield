/**
 * FitShield diagnostics page controller.
 *
 * Asks the background service worker for a runtime snapshot (getDiagnostics) and
 * renders it. This is the fast answer to "why isn't blocking working?": it shows
 * whether the background service responded at all, whether the blocking engine
 * loaded, how many brands are in the blocklist, how many redirect rules are live
 * in Chrome right now, the last blocking decision, and the last error.
 *
 * WHO READS THIS PAGE. Settings' "Check FitShield is working" opens it, so the
 * reader is whoever installed FitShield — from a store, with no repository, no
 * Node, and no dist/ folder. Every sentence here is written for that person: it
 * says what is wrong and what they can do about it. It must never name a
 * repository file, a build command, or an internal module. It did: for several
 * releases the "not responding" banner told customers to "run `node build.js`,
 * then Load unpacked from dist/chrome", and the block-page row rendered as
 * "open warning.html".
 *
 * The two rows that still show text verbatim from the worker — "Last blocking
 * decision" and "Last error" — are evidence rather than copy: they are whatever
 * the engine or the browser reported, shown so it can be quoted in a support
 * message, and neither is an instruction.
 *
 * Classic script (no ES modules, no inline code) to stay within the MV3 CSP.
 */
"use strict";

// Localization. browser-shim.js and i18n.js load before this file, so the page
// speaks the user's language like every other FitShield surface.
const t = (key, subs) =>
  (typeof FitShieldI18n !== "undefined" ? FitShieldI18n.t(key, subs) : key);

// Positional substitutions, resolved exactly as i18n.js resolves them, so a
// fallback sentence reads the same as the translated one.
function fill(text, subs) {
  if (subs == null) {
    return String(text);
  }

  const list = Array.isArray(subs) ? subs : [subs];

  return String(text).replace(/\$([1-9])/g, (match, index) => {
    const value = list[Number(index) - 1];
    return value == null ? "" : String(value);
  });
}

/**
 * A message, with the English text beside it.
 *
 * `t` returns the raw KEY when a message is missing — which is right for a label
 * (the gap is obvious) and wrong for a sentence, because the user reads
 * "diagWorkerDown" at the exact moment they are trying to find out why blocking
 * stopped. settings.js established this fallback for the same reason; the one
 * addition here is that the fallback takes the substitutions too, so a
 * parameterized sentence is still complete when its message is missing.
 */
function tOr(key, fallback, subs) {
  const value = t(key, subs);
  return value === key ? fill(fallback, subs) : value;
}

/**
 * Time of day the pass ends, in the language pinned in FitShield (like popup.js
 * and warning.js), else the browser's. "" when the expiry is missing, not a
 * number, or already past, so the caller can use a sentence without a time.
 */
function passEndText(expiresAt) {
  const ms = Number(expiresAt);
  if (!expiresAt || !Number.isFinite(ms) || ms <= Date.now()) {
    return "";
  }
  const when = new Date(ms);
  if (Number.isNaN(when.getTime())) {
    return "";
  }
  const options = { hour: "numeric", minute: "2-digit" };
  try {
    const language = String(FitShieldI18n.getLanguage() || "").replace(/_/g, "-");
    return when.toLocaleTimeString(language || [], options);
  } catch (error) {
    return when.toLocaleTimeString([], options);
  }
}

const el = (id) => document.getElementById(id);

function setText(id, text, cls) {
  const node = el(id);
  if (!node) {
    return;
  }
  node.textContent = text;
  node.className = "value" + (cls ? " " + cls : "");
}

function showBanner(kind, message, detail) {
  const banner = el("banner");
  if (!banner) {
    return;
  }

  banner.className = "banner " + kind;

  // Unhidden BEFORE it is written. #banner is a live region (role="status"), and
  // a live region mutated while it is still `hidden` is announced
  // inconsistently: some screen readers never see the change, some announce the
  // previous text. Making it visible first means the write itself is the change
  // that gets announced.
  banner.hidden = false;
  banner.textContent = message;

  if (detail) {
    const code = document.createElement("code");
    code.textContent = detail;
    banner.appendChild(code);
  }
}

function hideBanner() {
  const banner = el("banner");
  if (banner) {
    banner.hidden = true;
  }
}

/**
 * The tick or cross is the non-colour half of the answer: the class alone would
 * leave a colour-blind reader with two identically shaped sentences. It is
 * nothing to a LISTENER, though — the sentence beside it already says whether
 * the domain would be interrupted, so announcing the glyph only prepends
 * "check mark" to the answer. Marking it aria-hidden keeps it on screen for the
 * eye and out of what #test-result, a live region, announces.
 */
function writeResult(node, mark, message) {
  const glyph = document.createElement("span");
  glyph.setAttribute("aria-hidden", "true");
  glyph.textContent = `${mark} `;
  node.replaceChildren(glyph, document.createTextNode(message));
}

// What a customer can actually do when FitShield is not answering or did not
// load. Shared by both failure banners because the remedy is the same one, and
// it is the only one available to someone who installed from a store.
function recoveryAdvice() {
  return tOr(
    "diagWorkerDownFix",
    "Turn FitShield off and back on from your browser's extensions page. If that does not help, restart your browser."
  );
}

// The raw text the browser or the engine reported, labelled as the technical
// evidence it is. Empty when there is nothing to quote.
function detailsLine(reported) {
  const text = String(reported || "").trim();
  return text ? tOr("diagDetails", "Details: $1", [text]) : "";
}

// Promise wrapper around sendMessage that rejects on a dead worker / lastError.
function ask(message) {
  return new Promise((resolve, reject) => {
    let settled = false;
    try {
      chrome.runtime.sendMessage(message, (response) => {
        settled = true;
        const err = chrome.runtime.lastError;
        if (err) {
          reject(new Error(err.message));
          return;
        }
        resolve(response);
      });
    } catch (error) {
      reject(error);
    }
    // Guard against a worker that never calls back. This one is OUR deadline
    // rather than something the browser reported, so it is marked as carrying
    // nothing worth showing: the banner already says the service is not
    // responding, and a hand-written English "timed out" underneath it would be
    // the only untranslated line on the page.
    setTimeout(() => {
      if (!settled) {
        const timeout = new Error("getDiagnostics timed out");
        timeout.fsNothingToShow = true;
        reject(timeout);
      }
    }, 4000);
  });
}

function renderError(error) {
  const reported = error && error.fsNothingToShow ? "" : (error && error.message ? error.message : "");
  const details = detailsLine(reported);

  showBanner(
    "error",
    tOr("diagWorkerDown", "FitShield's background service is not responding, so nothing is being blocked."),
    details ? `${recoveryAdvice()} ${details}` : recoveryAdvice()
  );

  ["v-manifest", "v-sw", "v-engine", "v-blockurl", "v-brands", "v-buckets", "v-rules", "v-decision", "v-error"]
    .forEach((id) => setText(id, "—", "bad"));
  setText("v-sw", tOr("diagValueNotResponding", "Not responding"), "bad");
  showHostAccessRow(false);
}

// Present only when the worker says site access is off.
function showHostAccessRow(off) {
  const row = el("row-hostaccess");
  if (row) {
    row.hidden = !off;
  }
}

// Only a page of this extension may be linked from here; anything else in the
// answer (a script URL, a web page, another extension) renders no link.
function ownPageUrl(value) {
  try {
    if (typeof value !== "string" || !value) {
      return "";
    }
    const api = typeof chrome !== "undefined" && chrome.runtime && chrome.runtime.getURL
      ? chrome
      : (typeof browser !== "undefined" && browser.runtime && browser.runtime.getURL ? browser : null);
    if (!api) {
      return "";
    }
    // Non-special schemes (chrome-extension:, moz-extension:) have an opaque
    // origin in URL, so compare the "scheme://id/" prefix the shim hands out.
    const base = String(api.runtime.getURL(""));
    if (!/^[a-z][a-z0-9+.-]*:\/\/[^/?#@]+\/$/i.test(base) || /^https?:/i.test(base)) {
      return "";
    }
    return value.startsWith(base) && new URL(value).href.startsWith(base) ? value : "";
  } catch (error) {
    return "";
  }
}

// Worker text is shown only when it really is text.
function textOnly(value) {
  return typeof value === "string" ? value : "";
}

function render(d) {
  if (!d || !d.ok) {
    // A worker that answered with a failure has something to quote; one that
    // answered with nothing at all does not, and an invented sentence would be
    // worse than none.
    const reported = d && d.error ? String(d.error) : "";
    const error = new Error(reported);
    error.fsNothingToShow = !reported;
    renderError(error);
    return;
  }

  // The worker responded, so it is registered and alive.
  setText("v-sw", tOr("diagValueResponding", "Responding"), "ok");
  const manifestName = textOnly(d.manifestName);
  const hasVersion = typeof d.manifestVersion === "string" && d.manifestVersion !== "";
  setText(
    "v-manifest",
    hasVersion ? `${manifestName || "FitShield"} v${d.manifestVersion}` : "—",
    hasVersion ? "" : "warn"
  );

  // Whether this snapshot is allowed to claim "everything is fine". Collected as
  // it is read and answered once, at the end of render().
  let healthy = true;
  // "Good" is only painted for a snapshot that carries a version and a finite
  // rule count; a partial answer is an honest "incomplete", never green.
  let incomplete = !hasVersion;

  if (d.engineLoaded) {
    setText("v-engine", tOr("diagValueLoaded", "Loaded"), "ok");
    hideBanner();
  } else {
    healthy = false;
    const details = detailsLine(d.bootError);
    setText("v-engine", tOr("diagValueMissing", "Missing"), "bad");
    showBanner(
      "error",
      tOr("diagEngineDown", "Part of FitShield did not load, so nothing will be blocked."),
      details ? `${recoveryAdvice()} ${details}` : recoveryAdvice()
    );
  }

  // Rules do nothing without site access, so this is never "all good". A
  // missing engine keeps its own banner.
  const accessOff = d.hostAccess === false;
  showHostAccessRow(accessOff);
  if (accessOff && healthy) {
    healthy = false;
    showBanner("error", tOr("hostAccessOff", "Site access is off, so FitShield can't block sites."));
  }

  const blockUrlNode = el("v-blockurl");
  blockUrlNode.className = "value";
  blockUrlNode.replaceChildren();
  const blockUrl = ownPageUrl(d.blockPageUrl);
  if (blockUrl) {
    const link = document.createElement("a");
    link.href = blockUrl;
    link.target = "_blank";
    link.rel = "noopener";
    link.textContent = tOr("diagOpenBlockPage", "Open the block page");
    blockUrlNode.appendChild(link);
  } else {
    blockUrlNode.textContent = "—";
  }

  const brands = Number(d.blocklistCount) || 0;
  setText("v-brands", String(brands), brands > 0 ? "ok" : "warn");
  setText("v-buckets", `${Number(d.deliveryCount) || 0} / ${Number(d.fastFoodCount) || 0}`);

  // `blocklistCount` deliberately does NOT gate the verdict. It is populated as
  // a side effect of the worker loading its datasets, and an MV3 worker is torn
  // down when idle — so on a perfectly healthy install this row reads 0 whenever
  // the page happens to be the thing that woke the worker, and the real count
  // whenever it does not. Hanging "is FitShield working?" on it would make the
  // answer flicker with worker lifecycle rather than with anything about the
  // install. The row still shows what it shows.

  if (d.dynamicRuleError) {
    healthy = false;
    const ruleError = textOnly(d.dynamicRuleError);
    setText("v-rules", ruleError ? tOr("diagValueError", "Error: $1", [ruleError]) : "—", "bad");
  } else {
    const rules = typeof d.dynamicRuleCount === "number" ? d.dynamicRuleCount : NaN;
    if (!Number.isFinite(rules)) {
      incomplete = true;
    }
    setText("v-rules", Number.isFinite(rules) ? String(rules) : "—", rules > 0 ? "ok" : "warn");
  }

  const decision = typeof d.lastDecision === "string" ? d.lastDecision : "";
  setText("v-decision", decision || "—", decision.startsWith("active") ? "ok" : "");

  if (d.lastError && d.lastError.message) {
    healthy = false;
    const message = textOnly(d.lastError.message);
    const detailText = textOnly(d.lastError.detail);
    const detail = detailText ? ` (${detailText})` : "";
    setText("v-error", message ? message + detail : "—", "bad");
  } else {
    setText("v-error", tOr("diagValueNone", "None"), "ok");
  }

  /**
   * The verdict.
   *
   * This page exists to answer one question — "is this working?" — and it only
   * ever answered it when the answer was NO. A healthy install produced a page
   * of rows and a hidden banner, so the reader had to assemble a conclusion out
   * of eight values, and "no banner" was indistinguishable from "the banner
   * failed to render". For a screen-reader user it was worse than that: #banner
   * is the page's role="status", so the failure paths announce a verdict and the
   * healthy path announced nothing at all.
   *
   * What it may claim is bounded by what the snapshot proves. Zero live redirect
   * rules is NOT a fault — it is the correct state with blocking switched off or
   * outside a schedule window — so the sentence says the extension is installed
   * and running and points at the rows for what it is doing, rather than
   * promising protection that the user may have deliberately paused.
   *
   * Anything less than fully healthy leaves the banner where it was: the failure
   * paths above have already spoken, and the remaining cases are marked on the
   * individual rows. Silence is never used to mean "fine".
   */
  if (healthy && incomplete) {
    showBanner("warn", tOr("diagIncomplete", "FitShield answered, but the diagnostics are incomplete, so this page cannot confirm it is working. Press Refresh to try again."), recoveryAdvice());
  } else if (healthy) {
    showBanner(
      "good",
      tOr(
        "diagAllGood",
        "FitShield is installed and running. The rows below show what it is doing right now."
      )
    );
  }
}

let refreshSeq = 0;

async function refresh() {
  const seq = ++refreshSeq;
  let d;
  try {
    d = await ask({ type: "getDiagnostics" });
  } catch (error) {
    if (seq === refreshSeq) {
      renderError(error);
    }
    return;
  }
  if (seq !== refreshSeq) {
    return;
  }
  // A fault while drawing an answer that DID arrive is a page fault, never a
  // worker outage.
  try {
    render(d);
  } catch (error) {
    showBanner("warn", tOr("diagNoResult", "No result."), recoveryAdvice());
  }
}

let testSeq = 0;

async function testDomain() {
  const seq = ++testSeq;
  const input = el("domain").value.trim();
  const out = el("test-result");
  if (!input) {
    out.textContent = "";
    return;
  }
  out.textContent = tOr("diagChecking", "Checking…");
  out.className = "test-result";
  try {
    const d = await ask({ type: "getDiagnostics", domain: input });
    if (seq !== testSeq) {
      return;
    }
    const test = d && d.test;
    if (!test) {
      out.textContent = tOr("diagNoResult", "No result.");
      return;
    }
    if (test.error) {
      const sentence = test.error === "ip-address"
        ? tOr("diagErrorIpAddress", "“$1” is an IP address. FitShield blocks sites by name, not by IP address.", [test.input])
        : test.error === "not-a-hostname"
          ? tOr("diagErrorNotHostname", "“$1” is not a website address. Try a name like example.com.", [test.input])
          : tOr("diagCheckFailed", "Could not check “$1”: $2", [test.input, test.error]);
      out.textContent = sentence;
      out.className = "test-result bad";
      return;
    }
    const host = test.host;
    const when = passEndText(test.passExpiresAt);
    const reason = test.reason || (test.blocked ? "brand" : "not-listed");
    const mark = test.blocked ? "✓" : "✕";
    let sentence;

    if (reason === "custom") {
      sentence = tOr("diagReasonCustom", "“$1” is on your own blocklist, so FitShield would show the block page.", [host]);
    } else if (reason === "brand") {
      sentence = tOr("diagTestBlocked", "“$1” would be interrupted — FitShield would show the block page instead.", [host]);
    } else if (reason === "off") {
      sentence = tOr("diagReasonOff", "“$1” is on the blocklist, but FitShield is turned off, so it would open normally.", [host]);
    } else if (reason === "outside-schedule") {
      sentence = tOr("diagReasonOutsideSchedule", "“$1” is on the blocklist, but it is outside your blocking hours, so it would open normally.", [host]);
    } else if (reason === "pass") {
      sentence = when
        ? tOr("diagReasonPass", "“$1” has a temporary pass until $2, so it would open normally until then.", [host, when])
        : tOr("diagReasonPassNoTime", "“$1” has a temporary pass, so it would open normally while the pass lasts.", [host]);
    } else if (reason === "category-off") {
      sentence = tOr("diagReasonCategoryOff", "“$1” is on the blocklist, but its whole group is switched off in Settings, so it would open normally.", [host]);
    } else if (reason === "public-suffix") {
      sentence = tOr("diagReasonTooBroad", "“$1” falls under a saved entry that is too broad to block, so it would open normally.", [host]);
    } else if (reason === "brand-off") {
      sentence = tOr("diagReasonBrandOff", "“$1” is on the blocklist, but you switched that site off, so it would open normally.", [host]);
    } else {
      sentence = tOr("diagTestOpen", "“$1” is not on the blocklist — it would open normally.", [host]);
    }

    // Without site access nothing is interrupted, whatever the list says.
    if (d.hostAccess === false && test.blocked) {
      writeResult(out, "✕", tOr("hostAccessOff", "Site access is off, so FitShield can't block sites."));
      out.className = "test-result warn";
      return;
    }

    writeResult(out, mark, sentence);
    out.className = "test-result " + (test.blocked ? "ok" : "warn");
  } catch (error) {
    if (seq !== testSeq) {
      return;
    }
    out.textContent = error && error.fsNothingToShow
      ? tOr("diagWorkerDown", "FitShield's background service is not responding, so nothing is being blocked.")
      : tOr(
          "diagTestNoAnswer",
          "FitShield's background service did not respond: $1",
          [error && error.message ? error.message : String(error)]
        );
    out.className = "test-result bad";
  }
}

// Theme: resolved exactly as whats-new.js does (stored preset re-resolved
// against the OS when Theme = System; hand-picked colours are left alone).
function isLightSurface(color) {
  const hex = /^#([0-9a-f]{3}|[0-9a-f]{6})$/i.exec(String(color || "").trim());

  if (!hex) {
    return false;
  }

  const d = hex[1].length === 3 ? hex[1].split("").map((c) => c + c).join("") : hex[1];
  const [r, g, b] = [0, 2, 4].map((i) => Number.parseInt(d.slice(i, i + 2), 16));
  return (0.2126 * r + 0.7152 * g + 0.0722 * b) / 255 > 0.5;
}

function applyTheme(theme, themeMode) {
  const core = typeof FitShieldCore !== "undefined" ? FitShieldCore : null;
  let resolved = theme || {};

  if (core && core.shouldUseResolvedPreset && core.shouldUseResolvedPreset(theme, themeMode)) {
    const prefersLight = !!(window.matchMedia && window.matchMedia("(prefers-color-scheme: light)").matches);
    resolved = { ...resolved, ...core.THEME_MODE_PRESETS[core.resolveThemeMode(themeMode, prefersLight)] };
  }

  if (core && core.normalizeTheme) { resolved = core.normalizeTheme(resolved); }

  const root = document.documentElement;
  const map = { bg: "--bg", panel: "--panel", border: "--border", text: "--text", muted: "--muted", accent: "--accent" };

  for (const [key, prop] of Object.entries(map)) {
    if (typeof resolved[key] === "string" && resolved[key]) {
      root.style.setProperty(prop, resolved[key]);
    }
  }

  const light = isLightSurface(resolved.bg);
  root.dataset.scheme = light ? "light" : "dark";
  root.style.colorScheme = light ? "light" : "dark";
}

async function loadTheme() {
  try {
    const { theme, themeMode } = await chrome.storage.local.get(["theme", "themeMode"]);
    applyTheme(theme, themeMode);
  } catch (error) {
    // Keep the default dark palette; the page is still fully usable.
  }
}

loadTheme();

if (window.matchMedia) {
  const query = window.matchMedia("(prefers-color-scheme: light)");
  const again = () => { loadTheme(); };
  if (query.addEventListener) { query.addEventListener("change", again); }
}

el("refresh").addEventListener("click", refresh);
el("test").addEventListener("click", testDomain);
el("domain").addEventListener("keydown", (event) => {
  if (event.key === "Enter") {
    testDomain();
  }
});

// i18n.js rewrites the static data-i18n markup on its own, but every value and
// banner on this page is written by script — so the first render has to wait for
// the stored language, or a user who pinned a language reads the browser default
// until they press Refresh. Same gate the popup and Settings use.
const i18nReady = (typeof FitShieldI18n !== "undefined" && FitShieldI18n.ready)
  ? FitShieldI18n.ready
  : Promise.resolve();

i18nReady.then(refresh);

// A language change in another tab rewrites the tagged markup; these values are
// re-read so the whole page ends up in one language rather than two.
if (typeof FitShieldI18n !== "undefined" && FitShieldI18n.onChange) {
  FitShieldI18n.onChange(() => {
    refresh();
  });
}
