"use strict";
// Behavioural guarantee: text/ink derived from ANY user-picked accent keeps
// >= 4.5:1 on every surface it can land on. Contrast is computed independently
// here (WCAG 2.x relative luminance), not via the modules' own helpers.
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");

const ROOT = path.join(__dirname, "..");
const ACCENTS = ["#ffff00", "#00ffff", "#ff00ff", "#ffffff", "#000000", "#777777", "#ff0000", "#0000ff", "#7ef0a8"];
const MIN = 4.5;

const rgb = (h) => [1, 3, 5].map((i) => parseInt(h.slice(i, i + 2), 16));
const lum = (c) => {
  const [r, g, b] = c.map((v) => { const s = v / 255; return s <= 0.04045 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4; });
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
};
const ratio = (a, b) => { const x = lum(a), y = lum(b); return (Math.max(x, y) + 0.05) / (Math.min(x, y) + 0.05); };
const mixc = (a, b, w) => a.map((v, i) => v * w + b[i] * (1 - w));
const asRgb = (o) => [o.r, o.g, o.b];

// ---- Android theme.js ----
function loadAndroidTheme() {
  const sandbox = { document: {}, matchMedia: () => ({ matches: false }) };
  sandbox.self = sandbox;
  vm.runInNewContext(fs.readFileSync(path.join(ROOT, "android/app/src/main/assets/web/theme.js"), "utf8"), sandbox);
  return sandbox.FitShieldTheme;
}
const T = loadAndroidTheme();

for (const mode of ["dark", "light"]) {
  for (const accent of ACCENTS) {
    test(`android ${mode} accent ${accent}: accent-text, accent-text-2 and ink >= 4.5:1`, () => {
      const preset = T.presetFor(mode);
      const colors = { ...preset, accent };
      const light = mode === "light";
      // Applied through the real entry point into a stub root.
      const props = {};
      const doc = { documentElement: { style: { setProperty: (k, v) => { props[k] = v; } } } };
      const ctx = { document: doc, matchMedia: () => ({ matches: false }) };
      ctx.self = ctx;
      vm.runInNewContext(fs.readFileSync(path.join(ROOT, "android/app/src/main/assets/web/theme.js"), "utf8"), ctx);
      ctx.FitShieldTheme.applyThemeColors(colors);

      const bg = rgb(colors.bg), panel = rgb(colors.panel), white = [255, 255, 255];
      const over = (fg, a, b) => mixc(fg, b, a);
      const base = [bg, over(panel, light ? 0.70 : 0.58, bg), over(panel, light ? 0.62 : 0.50, bg)];
      const surfaces = base.concat(base.map((s) => over(white, light ? 0.5 : 0.06, s)));
      assert.equal(surfaces.length, 6);
      // The module's own surface list must be at least as demanding as ours.
      assert.equal(T.surfaces(colors, light).length, surfaces.length);

      for (const prop of ["--accent-text", "--accent-text-2"]) {
        assert.match(props[prop], /^#[0-9a-f]{6}$/, prop);
        surfaces.forEach((s, i) => {
          const r = ratio(rgb(props[prop]), s);
          assert.ok(r >= MIN, `${prop} ${props[prop]} on surface ${i} = ${r.toFixed(3)} (accent ${accent}, ${mode})`);
        });
      }
      const r = ratio(rgb(props["--accent-ink"]), rgb(accent));
      assert.ok(r >= MIN, `--accent-ink ${props["--accent-ink"]} on ${accent} = ${r.toFixed(3)} (${mode})`);
    });
  }
}

test("android preset accent-text and ink outputs are pinned", () => {
  const dark = JSON.parse(JSON.stringify(T.accentTextColors({ ...T.presetFor("dark") })));
  const light = JSON.parse(JSON.stringify(T.accentTextColors({ ...T.presetFor("light") })));
  assert.deepEqual(dark, PINNED.androidDark);
  assert.deepEqual(light, PINNED.androidLight);
});

// ---- Extension page scripts ----
const PAGES = ["popup", "settings", "warning", "whats-new"];
function extractFn(src, name) {
  const start = src.indexOf(`function ${name}(`);
  assert.ok(start >= 0, `${name} not found`);
  let i = src.indexOf("{", start), depth = 0;
  for (; i < src.length; i++) {
    if (src[i] === "{") depth++;
    else if (src[i] === "}" && --depth === 0) break;
  }
  return src.slice(start, i + 1);
}
function runPage(page, theme) {
  const src = fs.readFileSync(path.join(ROOT, "extension", `${page}.js`), "utf8");
  const fn = vm.runInNewContext(`(${extractFn(src, "applyAccentContrast")})`, {});
  const props = {};
  fn({ style: { setProperty: (k, v) => { props[k] = v; } } }, theme);
  return props;
}
const PALETTES = {
  dark: { bg: "#0f141b", panel: "#1a212b", text: "#edf2f7" },
  light: { bg: "#f5f7fa", panel: "#ffffff", text: "#0d1117" }
};

for (const mode of ["dark", "light"]) {
  for (const accent of ACCENTS) {
    test(`extension ${mode} accent ${accent}: all four pages agree and clear 4.5:1`, () => {
      const theme = { ...PALETTES[mode], accent };
      const outs = PAGES.map((p) => runPage(p, theme));
      for (let i = 1; i < outs.length; i++) {
        assert.deepEqual(outs[i], outs[0], `${PAGES[i]} drifted from ${PAGES[0]}`);
      }
      const o = outs[0];
      assert.match(o["--accent-text"], /^#[0-9a-f]{6}$/);
      const bg = rgb(theme.bg), panel = rgb(theme.panel), text = rgb(theme.text);
      const surfaces = [bg, panel, mixc(text, panel, 0.06), mixc(text, bg, 0.06)];
      surfaces.forEach((s, i) => {
        const r = ratio(rgb(o["--accent-text"]), s);
        assert.ok(r >= MIN, `--accent-text ${o["--accent-text"]} on surface ${i} = ${r.toFixed(3)} (accent ${accent}, ${mode})`);
      });
      const r = ratio(rgb(o["--accent-ink"]), rgb(accent));
      assert.ok(r >= MIN, `--accent-ink ${o["--accent-ink"]} on ${accent} = ${r.toFixed(3)} (${mode})`);
    });
  }
}

test("extension helper ignores malformed colours without throwing or writing", () => {
  for (const p of PAGES) {
    assert.deepEqual(runPage(p, { bg: "#000000", text: "red", accent: "nope" }), {});
  }
});

test("extension preset #7ef0a8 outputs are pinned", () => {
  for (const p of PAGES) {
    assert.deepEqual(runPage(p, { ...PALETTES.dark, accent: "#7ef0a8" }), PINNED.extDark, p);
    assert.deepEqual(runPage(p, { ...PALETTES.light, accent: "#7ef0a8" }), PINNED.extLight, p);
  }
});

const PINNED = {
  androidDark: { text: "#bef4d6", text2: "#cef5e1", ink: "#07120b" },
  androidLight: { text: "#1b5c2e", text2: "#1a4727", ink: "#07120b" },
  extDark: { "--accent-text": "#a5f1c4", "--accent-ink": "#102016" },
  extLight: { "--accent-text": "#3a6a51", "--accent-ink": "#102016" }
};
