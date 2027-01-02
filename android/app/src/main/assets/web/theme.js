/**
 * FitShield shared theme helpers — one implementation of the color application,
 * used by BOTH the dashboard (app.js) and the block screen (block.js). The look
 * is the website's (fitshield.net): solid surfaces, ink borders, hard shadows and
 * accent cards, all derived from the chosen colors. Exposes `self.FitShieldTheme`.
 */
(function (global) {
  "use strict";

  const PRESETS = {
    dark: { bg: "#0d1117", panel: "#161c25", text: "#f3f8fb", accent: "#7ef0a8", radius: 8 },
    light: { bg: "#f2f2ee", panel: "#fffdf7", text: "#161616", accent: "#22b14c", radius: 8 }
  };
  // The radius earlier releases stored inside their presets.
  const RETIRED_RADIUS = 16;

  function hexToRgb(hex) {
    let h = String(hex || "").replace("#", "");
    // #rgb and #rgba expand to 6/8 digits; alpha is ignored (the panel and
    // text alphas are applied separately), digits are never misread.
    if (h.length === 3 || h.length === 4) h = h.split("").map((c) => c + c).join("");
    h = h.slice(0, 6);
    return { r: parseInt(h.slice(0, 2), 16) || 0, g: parseInt(h.slice(2, 4), 16) || 0, b: parseInt(h.slice(4, 6), 16) || 0 };
  }
  function hexToRgba(hex, a) { const { r, g, b } = hexToRgb(hex); return `rgba(${r},${g},${b},${a})`; }
  function isLightColor(hex) { const { r, g, b } = hexToRgb(hex); return (0.2126 * r + 0.7152 * g + 0.0722 * b) / 255 > 0.6; }

  function resolveMode(mode) {
    if (mode === "light" || mode === "dark") return mode;
    return (global.matchMedia && global.matchMedia("(prefers-color-scheme: light)").matches) ? "light" : "dark";
  }
  function presetFor(mode) { return { ...PRESETS[resolveMode(mode)] }; }

  // Light presets that earlier releases stored (Android's, then the extension's,
  // which a restored extension backup carries over). Nobody hand-picked them, so
  // they draw as today's preset in Light as well as System.
  const RETIRED_LIGHT = [
    { bg: "#f5f7fa", panel: "#ffffff", text: "#0d1117", accent: "#7ef0a8" },
    { bg: "#f4f6fa", panel: "#ffffff", text: "#1b2430", accent: "#15a05a" }];
  // Colour sets nobody hand-picked: the presets above (earlier builds stored one
  // when "System" was chosen), the retired ones and the extension's dark preset.
  const UNTOUCHED = [PRESETS.dark, PRESETS.light, ...RETIRED_LIGHT,
    { bg: "#0f141b", panel: "#1a212b", text: "#edf2f7", accent: "#7ef0a8" }];
  const COLOR_KEYS = ["bg", "panel", "text", "accent"];
  // The colours to show for a stored set. In "system" mode an untouched preset
  // follows the phone (core's shouldUseResolvedPreset); only a chosen corner
  // radius is kept. Hand-picked colours are never overwritten, and nothing here
  // rewrites storage.
  function resolveColors(stored, mode) {
    const base = presetFor(mode);
    if (!stored || typeof stored !== "object") return base;
    const matches = (list) => list.some((p) =>
      COLOR_KEYS.every((k) => stored[k] == null || String(stored[k]).toLowerCase() === p[k]));
    const retired = mode !== "dark" && stored.bg != null && matches(RETIRED_LIGHT);
    const system = mode !== "light" && mode !== "dark";
    if (!retired && !(system && matches(UNTOUCHED))) return { ...base, ...stored };
    const oldDefault = retired && Number(stored.radius) === RETIRED_RADIUS;
    return stored.radius == null || oldDefault ? base : { ...base, radius: stored.radius };
  }

  // Call `onChange` when the phone switches between dark and light while the app
  // stays alive (uiMode is in configChanges, so the page is not reloaded).
  function watchSystem(onChange) {
    const query = global.matchMedia && global.matchMedia("(prefers-color-scheme: dark)");
    if (!query) return;
    if (query.addEventListener) query.addEventListener("change", onChange);
    else if (query.addListener) query.addListener(onChange);
  }

  // --- WCAG contrast helpers -------------------------------------------------
  // The accent is user-pickable, so text derived from it must be computed, not
  // assumed: pure yellow on the light theme is ~3.9:1 under a fixed 45% mix.
  const TEXT_MIN = 4.5;
  function hex2(n) { return Math.max(0, Math.min(255, Math.round(n))).toString(16).padStart(2, "0"); }
  function rgbToHex(c) { return "#" + hex2(c.r) + hex2(c.g) + hex2(c.b); }
  function lin(v) { const s = v / 255; return s <= 0.03928 ? s / 12.92 : Math.pow((s + 0.055) / 1.055, 2.4); }
  function luminance(c) { return 0.2126 * lin(c.r) + 0.7152 * lin(c.g) + 0.0722 * lin(c.b); }
  function contrast(a, b) {
    const la = luminance(a), lb = luminance(b);
    return (Math.max(la, lb) + 0.05) / (Math.min(la, lb) + 0.05);
  }
  // sRGB mix, same as CSS color-mix(in srgb, a w%, b).
  function mix(a, b, w) {
    return { r: a.r * w + b.r * (1 - w), g: a.g * w + b.g * (1 - w), b: a.b * w + b.b * (1 - w) };
  }
  // The quieter surface (list rows, fields): halfway between panel and page.
  function softPanel(c) { return mix(hexToRgb(c.panel), hexToRgb(c.bg), 0.5); }
  // Every surface accent text can land on, plus a slightly lighter version of
  // each as headroom (worst case for light text).
  function surfaces(c, light) {
    const white = { r: 255, g: 255, b: 255 };
    const base = [hexToRgb(c.bg), hexToRgb(c.panel), softPanel(c)];
    return base.concat(base.map((s) => mix(white, s, light ? 0.5 : 0.06)));
  }
  function minContrast(fg, surf) { return Math.min.apply(null, surf.map((s) => contrast(fg, s))); }
  // Pull `from` toward `toward` in 5% steps until it clears `min` on all surfaces.
  // Starts at `startWeight` of `from` (the shipped look); falls back to the
  // best-contrast extreme so the result never fails when any colour could pass.
  // Candidates are rounded to the emitted hex BEFORE the contrast test, so the
  // colour that is written is the colour that was measured.
  function snap(c) { return hexToRgb(rgbToHex(c)); }
  function readableMix(from, toward, startWeight, surf, min) {
    for (let w = startWeight; w > 0; w -= 0.05) {
      const m = snap(mix(from, toward, Math.max(0, w)));
      if (minContrast(m, surf) >= min) return m;
    }
    if (minContrast(toward, surf) >= min) return toward;
    const black = { r: 0, g: 0, b: 0 }, white = { r: 255, g: 255, b: 255 };
    const ext = minContrast(black, surf) >= minContrast(white, surf) ? black : white;
    for (let w = 0.9; w > 0; w -= 0.1) {
      const m = snap(mix(ext, toward, w));
      if (minContrast(m, surf) >= min) return m;
    }
    return ext;
  }
  function accentInk(accent) {
    const dark = { r: 7, g: 18, b: 11 }, light = { r: 243, g: 248, b: 251 };
    const a = hexToRgb(accent);
    const best = contrast(dark, a) >= contrast(light, a) ? dark : light;
    if (contrast(best, a) >= TEXT_MIN) return rgbToHex(best);
    return luminance(a) > 0.179 ? "#000000" : "#ffffff";
  }
  function accentTextColors(c) {
    const light = isLightColor(c.bg), surf = surfaces(c, light);
    const text = hexToRgb(c.text), accent = hexToRgb(c.accent);
    const t1 = readableMix(accent, text, 0.45, surf, TEXT_MIN);
    // accent-text-2 is t1 pulled 30% toward text; it must clear the bar by itself.
    const t2 = readableMix(t1, text, 0.70, surf, TEXT_MIN);
    return { text: rgbToHex(t1), text2: rgbToHex(t2), ink: accentInk(c.accent) };
  }

  // A text colour the user picked can equal (or nearly equal) the background,
  // which makes every label, including the Reset button, unreadable. Below the
  // WCAG bar it is replaced by the nearest readable colour for display; the
  // stored choice is untouched, so changing the background brings it back.
  function readableText(c) {
    const bg = hexToRgb(c.bg);
    if (contrast(hexToRgb(c.text), bg) >= TEXT_MIN) return c.text;
    const light = isLightColor(c.bg), surf = surfaces(c, light);
    const black = { r: 0, g: 0, b: 0 }, white = { r: 255, g: 255, b: 255 };
    const ext = minContrast(black, surf) >= minContrast(white, surf) ? black : white;
    return rgbToHex(readableMix(hexToRgb(c.text), ext, 1, surf, TEXT_MIN));
  }

  // [name, light fill, dark tint hue]
  const CARDS = [["yellow", "#f4ce46"], ["blue", "#8ec7ed"], ["pink", "#f6b3c3"], ["mint", "#dff3e5", "#22b14c"]];

  // Only literal hex colours (what the theme UI's colour inputs write) may
  // reach a style property; anything else falls back to the preset value.
  const HEX = /^#(?:[0-9a-f]{3,4}|[0-9a-f]{6}|[0-9a-f]{8})$/i;
  function sanitizeColors(input) {
    const src = input && typeof input === "object" ? input : {};
    const base = PRESETS[resolveMode(null)];
    const out = {};
    for (const k of ["bg", "panel", "text", "accent"]) {
      out[k] = typeof src[k] === "string" && HEX.test(src[k]) ? src[k] : base[k];
    }
    const r = Number(src.radius);
    out.radius = Number.isFinite(r) ? Math.min(1000, Math.max(0, Math.round(r))) : 8;
    return out;
  }

  function applyThemeColors(raw) {
    const s = document.documentElement.style;
    const input = sanitizeColors(raw);
    const c = { ...input, text: readableText(input) };
    const light = isLightColor(c.bg);
    const derived = accentTextColors(c);
    s.setProperty("--accent-text", derived.text);
    s.setProperty("--accent-text-2", derived.text2);
    s.setProperty("--bg", c.bg);
    s.setProperty("--text", c.text);
    s.setProperty("--accent", c.accent);
    // The site's near-black border in Light; the same structure, pale, in Dark.
    const ink = light ? c.text : rgbToHex(mix(hexToRgb(c.text), hexToRgb(c.bg), 0.62));
    s.setProperty("--panel", rgbToHex(hexToRgb(c.panel)));
    s.setProperty("--panel-soft", rgbToHex(softPanel(c)));
    s.setProperty("--ink", ink);
    s.setProperty("--muted", hexToRgba(c.text, light ? 0.72 : 0.66));
    s.setProperty("--accent-ink", derived.ink);
    s.setProperty("--radius", c.radius + "px");
    s.setProperty("--danger", light ? "#b3261e" : "#ff8a80");
    // Accent cards: the site's colours with the site's ink on a light theme, a
    // quiet tint of the panel under the theme's text on a dark one.
    s.setProperty("--fs-card-ink", light ? "#161616" : c.text);
    for (const [name, solid, soft] of CARDS) {
      s.setProperty("--fs-" + name, light ? solid : `color-mix(in srgb, ${soft || solid} 22%, var(--panel))`);
    }
  }

  // Read stored theme (mode + optional custom colors) and apply it to <html>.
  async function applyStored(storage) {
    const s = await storage.get(["themeMode", "themeColors"]);
    document.documentElement.setAttribute("data-theme", s.themeMode || "system");
    const colors = resolveColors(s.themeColors, s.themeMode);
    applyThemeColors(colors);
    return colors;
  }

  global.FitShieldTheme = { PRESETS, hexToRgb, hexToRgba, isLightColor, resolveMode, presetFor, resolveColors, watchSystem, applyThemeColors, applyStored, accentTextColors, readableText, contrast, surfaces };
})(typeof self !== "undefined" ? self : globalThis);
