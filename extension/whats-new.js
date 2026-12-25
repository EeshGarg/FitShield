// Renders the local changelog.json. No network calls.

// Localization helper (i18n.js loads first). Falls back to the key when a
// message is missing so the gap is visible rather than blank.
const t = (key, subs) =>
  (typeof FitShieldI18n !== "undefined" ? FitShieldI18n.t(key, subs) : key);

const DEFAULT_THEME = {
  bg: "#0d1117",
  panel: "rgba(21, 27, 35, 0.92)",
  border: "rgba(126, 240, 168, 0.18)",
  text: "#f3f8fb",
  muted: "#a8b4c3",
  accent: "#7ef0a8",
  radius: 20
};

/**
 * Resolve the stored theme the same way the popup and the settings page do.
 *
 * With Theme = System they re-resolve the preset against the OS at every load
 * and neither writes the result back, so after the first OS light↔dark flip the
 * stored `theme` is stale. Reading it alone left this page dark while the rest
 * of the product was light. `shouldUseResolvedPreset` is false as soon as the
 * user has hand-picked colours, so a custom palette is never overwritten.
 */
function resolveTheme(theme, themeMode) {
  const core = typeof FitShieldCore !== "undefined" ? FitShieldCore : null;

  if (!core || !core.shouldUseResolvedPreset || !core.shouldUseResolvedPreset(theme, themeMode)) {
    return theme;
  }

  const prefersLight = !!(window.matchMedia && window.matchMedia("(prefers-color-scheme: light)").matches);
  return { ...(theme || {}), ...core.THEME_MODE_PRESETS[core.resolveThemeMode(themeMode, prefersLight)] };
}

function isLightSurface(color) {
  const hex = /^#([0-9a-f]{3}|[0-9a-f]{6})$/i.exec(String(color || "").trim());

  if (!hex) {
    return false;
  }

  const digits = hex[1].length === 3 ? hex[1].split("").map((c) => c + c).join("") : hex[1];
  const [r, g, b] = [0, 2, 4].map((i) => Number.parseInt(digits.slice(i, i + 2), 16));
  return (0.2126 * r + 0.7152 * g + 0.0722 * b) / 255 > 0.5;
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

// Used only when the engine did not load: keep valid hex colours and a text
// colour that stays readable. Rendering only; nothing here touches storage.
function guardTheme(theme) {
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
  const out = {};
  for (const [k, v] of Object.entries(theme && typeof theme === "object" ? theme : {})) {
    if (hexRe.test(String(v))) { out[k] = String(v); }
  }
  const bg = rgb(out.bg || DEFAULT_THEME.bg), panel = rgb(out.panel || DEFAULT_THEME.panel);
  const worst = (c) => Math.min(ratio(c, bg), ratio(c, panel));
  if (out.text && worst(rgb(out.text)) < 4.5) {
    out.text = worst([0, 0, 0]) >= worst([255, 255, 255]) ? "#000000" : "#ffffff";
  }
  return out;
}

function applyTheme(theme = {}) {
  const core = typeof FitShieldCore !== "undefined" ? FitShieldCore : null;
  const merged = { ...DEFAULT_THEME, ...(core && core.normalizeTheme ? core.normalizeTheme(theme) : guardTheme(theme)) };
  const root = document.documentElement;
  root.style.setProperty("--bg", merged.bg);
  root.style.setProperty("--panel", merged.panel);
  root.style.setProperty("--border", merged.border);
  root.style.setProperty("--text", merged.text);
  root.style.setProperty("--muted", merged.muted);
  root.style.setProperty("--accent", merged.accent);
  applyAccentContrast(root, merged);
  // The sheet declares `color-scheme: dark`, which is the UA's answer for the
  // scrollbar and the pre-paint canvas — wrong the moment the palette is light.
  root.style.colorScheme = isLightSurface(merged.bg) ? "light" : "dark";
}

const currentVersion = (() => {
  try {
    return chrome.runtime.getManifest().version;
  } catch (error) {
    return "";
  }
})();

function renderReleases(entries) {
  const container = document.getElementById("releases");
  container.replaceChildren();

  if (!Array.isArray(entries) || entries.length === 0) {
    const empty = document.createElement("p");
    empty.className = "empty";
    empty.textContent = t("whatsNewEmpty");
    container.appendChild(empty);
    return;
  }

  entries.forEach((entry) => {
    // One malformed entry must not blank the releases around it.
    if (!entry || typeof entry !== "object" || Array.isArray(entry)) {
      return;
    }
    const release = document.createElement("section");
    release.className = "release";
    if (entry.version === currentVersion) {
      release.classList.add("current");
    }

    const head = document.createElement("div");
    head.className = "release-head";

    const versionWrap = document.createElement("div");
    const version = document.createElement("span");
    version.className = "release-version";
    version.textContent = t("whatsNewVersion", [entry.version]);
    versionWrap.appendChild(version);

    if (entry.version === currentVersion) {
      const badge = document.createElement("span");
      badge.className = "release-badge";
      badge.textContent = t("whatsNewBadge");
      versionWrap.appendChild(badge);
    }

    const date = document.createElement("span");
    date.className = "release-date";
    date.textContent = entry.date || "";

    head.append(versionWrap, date);
    release.appendChild(head);

    if (entry.title) {
      const title = document.createElement("p");
      title.className = "release-title";
      title.textContent = entry.title;
      release.appendChild(title);
    }

    const list = document.createElement("ul");
    (Array.isArray(entry.changes) ? entry.changes : []).forEach((change) => {
      // Primitives are coerced; objects would print "[object Object]", so skip.
      if (change === null || change === undefined || typeof change === "object" || typeof change === "function") {
        return;
      }
      const item = document.createElement("li");
      item.textContent = String(change);
      list.appendChild(item);
    });
    release.appendChild(list);

    container.appendChild(release);
  });
}

async function init() {
  // Wait until the stored UI language is applied so the page renders in the
  // right locale instead of flashing the browser default.
  if (typeof FitShieldI18n !== "undefined" && FitShieldI18n.ready) {
    await FitShieldI18n.ready;
  }

  try {
    const { theme, themeMode } = await chrome.storage.local.get(["theme", "themeMode"]);
    applyTheme(resolveTheme(theme, themeMode));
  } catch (error) {
    console.error("Failed to load theme:", error);
  }

  let loaded = false;
  try {
    const response = await fetch(chrome.runtime.getURL("changelog.json"));
    const data = await response.json();
    renderReleases(data && data.entries);
    loaded = true;
  } catch (error) {
    console.error("Failed to load changelog:", error);
    try { renderReleases([]); } catch (e) { /* page stays as is */ }
  }

  // Mark this version as seen so it does not re-open on the next launch, but
  // only when the changelog actually loaded: a failed load must not consume the
  // once-per-update notice.
  if (!loaded) {
    return;
  }
  try {
    await chrome.storage.local.set({ lastSeenVersion: currentVersion });
  } catch (error) {
    console.error("Failed to record seen version:", error);
  }
}

document.getElementById("openSettings").addEventListener("click", () => {
  window.location.href = chrome.runtime.getURL("settings.html");
});

document.getElementById("close").addEventListener("click", () => {
  window.close();
});

init();
