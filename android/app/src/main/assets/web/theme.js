/**
 * FitShield shared theme helpers — one implementation of the glass-preserving
 * color application, used by BOTH the dashboard (app.js) and the block screen
 * (block.js). Panels stay translucent (tinted from the chosen panel color) so the
 * living gradient still shows through; the lit edges, focus rings and accent
 * bloom track the chosen accent. Exposes `self.FitShieldTheme`.
 */
(function (global) {
  "use strict";

  const PRESETS = {
    dark: { bg: "#0d1117", panel: "#161c25", text: "#f3f8fb", accent: "#7ef0a8", radius: 16 },
    light: { bg: "#f5f7fa", panel: "#ffffff", text: "#0d1117", accent: "#7ef0a8", radius: 16 }
  };

  function hexToRgb(hex) {
    let h = String(hex || "").replace("#", "");
    if (h.length === 3) h = h.split("").map((c) => c + c).join("");
    return { r: parseInt(h.slice(0, 2), 16) || 0, g: parseInt(h.slice(2, 4), 16) || 0, b: parseInt(h.slice(4, 6), 16) || 0 };
  }
  function hexToRgba(hex, a) { const { r, g, b } = hexToRgb(hex); return `rgba(${r},${g},${b},${a})`; }
  function isLightColor(hex) { const { r, g, b } = hexToRgb(hex); return (0.2126 * r + 0.7152 * g + 0.0722 * b) / 255 > 0.6; }

  function resolveMode(mode) {
    if (mode === "light" || mode === "dark") return mode;
    return (global.matchMedia && global.matchMedia("(prefers-color-scheme: light)").matches) ? "light" : "dark";
  }
  function presetFor(mode) { return { ...PRESETS[resolveMode(mode)] }; }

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
  function over(fg, alpha, bg) { return mix(fg, bg, alpha); }
  // Every surface text can land on: the page, both glass panels composited over
  // it, and each with the frosted top bloom on top (worst case for light text).
  function surfaces(c, light) {
    const bg = hexToRgb(c.bg), panel = hexToRgb(c.panel), white = { r: 255, g: 255, b: 255 };
    const base = [bg, over(panel, light ? 0.70 : 0.58, bg), over(panel, light ? 0.62 : 0.50, bg)];
    return base.concat(base.map((s) => over(white, light ? 0.5 : 0.06, s)));
  }
  function minContrast(fg, surf) { return Math.min.apply(null, surf.map((s) => contrast(fg, s))); }
  // Pull `from` toward `toward` in 5% steps until it clears `min` on all surfaces.
  // Starts at `startWeight` of `from` (the shipped look); falls back to the
  // best-contrast extreme so the result never fails when any colour could pass.
  function readableMix(from, toward, startWeight, surf, min) {
    for (let w = startWeight; w > 0; w -= 0.05) {
      const m = mix(from, toward, Math.max(0, w));
      if (minContrast(m, surf) >= min) return m;
    }
    if (minContrast(toward, surf) >= min) return toward;
    const black = { r: 0, g: 0, b: 0 }, white = { r: 255, g: 255, b: 255 };
    const ext = minContrast(black, surf) >= minContrast(white, surf) ? black : white;
    for (let w = 0.9; w > 0; w -= 0.1) {
      const m = mix(ext, toward, w);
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

  function applyThemeColors(c) {
    const s = document.documentElement.style;
    const light = isLightColor(c.bg);
    const derived = accentTextColors(c);
    s.setProperty("--accent-text", derived.text);
    s.setProperty("--accent-text-2", derived.text2);
    s.setProperty("--bg", c.bg);
    s.setProperty("--text", c.text);
    s.setProperty("--accent", c.accent);
    s.setProperty("--panel", hexToRgba(c.panel, light ? 0.70 : 0.58));
    s.setProperty("--panel-soft", hexToRgba(c.panel, light ? 0.62 : 0.50));
    s.setProperty("--border", hexToRgba(c.text, 0.12));
    s.setProperty("--muted", hexToRgba(c.text, 0.62));
    s.setProperty("--accent-ink", derived.ink);
    s.setProperty("--radius", (Number(c.radius) || 16) + "px");
    s.setProperty("--accent-soft", hexToRgba(c.accent, 0.28));
    s.setProperty("--glass-hi", light ? "rgba(255,255,255,0.65)" : "rgba(255,255,255,0.10)");
    s.setProperty("--glass-bloom", light ? "rgba(255,255,255,0.5)" : "rgba(255,255,255,0.06)");
  }

  // The colors a stored theme resolves to. Custom colors are the ones the user
  // edited (they carry a `bg`); without them the mode's preset applies, keeping
  // only the radius the user chose. Picking "System" used to store the preset
  // of the moment, which then read as custom colors and pinned the app and the
  // block screen to whatever light or dark the phone was in at the time.
  function hasCustomColors(stored) { return !!(stored && stored.bg); }
  function colorsFor(mode, stored) {
    if (hasCustomColors(stored)) return { ...presetFor(mode), ...stored };
    const preset = presetFor(mode);
    if (stored && stored.radius !== undefined && stored.radius !== null && Number.isFinite(Number(stored.radius))) {
      preset.radius = Number(stored.radius);
    }
    return preset;
  }

  // "System" follows the phone while the screen is open too: the activities
  // handle uiMode changes themselves, so the page is not reloaded when the
  // phone switches between light and dark.
  let followingSystem = false;
  function followSystem(onChange) {
    if (followingSystem || !global.matchMedia) return;
    const query = global.matchMedia("(prefers-color-scheme: light)");
    if (!query) return;
    followingSystem = true;
    const handler = () => { try { onChange(); } catch (e) { /* a theme refresh must never break the page */ } };
    if (typeof query.addEventListener === "function") query.addEventListener("change", handler);
    else if (typeof query.addListener === "function") query.addListener(handler);
  }

  // Read stored theme (mode + optional custom colors) and apply it to <html>.
  async function applyStored(storage) {
    const s = await storage.get(["themeMode", "themeColors"]);
    document.documentElement.setAttribute("data-theme", s.themeMode || "system");
    const colors = colorsFor(s.themeMode, s.themeColors);
    applyThemeColors(colors);
    followSystem(() => applyStored(storage));
    return colors;
  }

  global.FitShieldTheme = { PRESETS, hexToRgb, hexToRgba, isLightColor, resolveMode, presetFor, colorsFor, hasCustomColors, followSystem, applyThemeColors, applyStored, accentTextColors, contrast, surfaces };
})(typeof self !== "undefined" ? self : globalThis);
