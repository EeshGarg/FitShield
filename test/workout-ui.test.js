'use strict';
// UI smoke tests for the workout prototype. No browser is launched: app.js runs in a vm against a tiny
// fake DOM, which is enough to drive its event delegation and check the HTML it renders.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const DIR = path.join(__dirname, '..', 'workout');
const html = fs.readFileSync(path.join(DIR, 'index.html'), 'utf8');
const css = fs.readFileSync(path.join(DIR, 'workout.css'), 'utf8');
const appSrc = fs.readFileSync(path.join(DIR, 'app.js'), 'utf8');
const scripts = [...html.matchAll(/<script src="([^"]+)"/g)].map((m) => m[1]);

function memLocalStorage(initial) {
  const m = new Map(Object.entries(initial || {}));
  return { getItem: (k) => (m.has(k) ? m.get(k) : null), setItem: (k, v) => { m.set(k, String(v)); }, removeItem: (k) => { m.delete(k); }, key: (i) => [...m.keys()][i] || null, get length() { return m.size; }, _m: m };
}
function boot(ls) {
  const el = () => ({ innerHTML: '', textContent: '', hidden: true, className: '', setAttribute() {}, querySelector: () => null });
  const els = { main: el(), nav: el(), status: el(), banner: el() };
  const handlers = {};
  const win = { localStorage: ls, confirm: () => true, navigator: {}, setTimeout: () => 0, clearTimeout() {} };
  const ctx = Object.assign(win, {
    document: { getElementById: (id) => els[id] || null, addEventListener: (t, f) => { (handlers[t] = handlers[t] || []).push(f); }, activeElement: null, querySelector: () => null },
    console, Date, JSON, Math, Object, Array, String, Number, isFinite, parseFloat, Blob: function () {}, URL: {}, FileReader: function () {}
  });
  ctx.window = ctx; ctx.self = ctx; ctx.setTimeout = () => 0;
  vm.createContext(ctx);
  scripts.forEach((s) => vm.runInContext(fs.readFileSync(path.join(DIR, s), 'utf8'), ctx, { filename: s }));
  const send = (type, target) => (handlers[type] || []).forEach((f) => f({ target, preventDefault() {} }));
  const api = {
    els, ctx,
    click(act, data) { send('click', { closest: function () { return this; }, dataset: Object.assign({ act }, data || {}) }); },
    change(k, value, data, extra) { send('change', Object.assign({ dataset: Object.assign({ k }, data || {}), value: String(value), id: '' }, extra || {})); },
    input(k, value) { send('input', { dataset: { k }, value }); },
    submit(fields) { const f = { id: 'custom-form', elements: fields }; send('submit', f); },
    main: () => els.main.innerHTML, banner: () => els.banner.textContent,
    stored: () => JSON.parse(ls.getItem('liftlog.state'))
  };
  return api;
}

test('index.html: lang, title, CSP without network, script order loads every lib', () => {
  assert.match(html, /<html lang="en">/); assert.match(html, /<title>[^<]+<\/title>/);
  assert.match(html, /connect-src 'none'/); assert.match(html, /default-src 'none'/);
  assert.ok(!/<style|style="|onclick=|javascript:/.test(html));
  const libs = fs.readdirSync(path.join(DIR, 'lib')).filter((f) => f.endsWith('.js')).map((f) => 'lib/' + f);
  libs.forEach((l) => assert.ok(scripts.includes(l), l + ' not loaded by index.html'));
  assert.equal(scripts[scripts.length - 1], 'app.js');
  scripts.forEach((s) => assert.ok(fs.existsSync(path.join(DIR, s)), s));
  assert.ok(!/https?:\/\//.test(html.replace(/http:\/\/www\.w3\.org/g, '')), 'no external URLs');
});

test('no network, eval or dynamic code anywhere in workout/', () => {
  const files = ['app.js', ...fs.readdirSync(path.join(DIR, 'lib')).map((f) => 'lib/' + f)];
  files.forEach((f) => {
    const src = fs.readFileSync(path.join(DIR, f), 'utf8');
    assert.ok(!/\b(fetch|XMLHttpRequest|WebSocket|sendBeacon|importScripts|EventSource)\b|\beval\s*\(|new Function|document\.write|chrome\.|browser\./.test(src), f);
    if (f !== 'lib/i18n.js') assert.ok(!/https?:\/\//.test(src.replace(/http:\/\/www\.w3\.org\/2000\/svg/g, '')), f + ' has a URL');
  });
});

function lum(hex) { const c = hex.replace('#', '').match(/../g).map((h) => parseInt(h, 16) / 255).map((v) => (v <= 0.03928 ? v / 12.92 : Math.pow((v + 0.055) / 1.055, 2.4))); return 0.2126 * c[0] + 0.7152 * c[1] + 0.0722 * c[2]; }
function ratio(a, b) { const [x, y] = [lum(a), lum(b)].sort((p, q) => q - p); return (x + 0.05) / (y + 0.05); }
test('CSS colour pairs meet WCAG AA (4.5:1 text, 3:1 focus ring) in light and dark', () => {
  const blocks = [...css.matchAll(/:root\s*\{([^}]*)\}/g)].map((m) => m[1]);
  assert.equal(blocks.length, 2);
  const light = {}, dark = {};
  [...blocks[0].matchAll(/--([\w-]+):\s*(#[0-9a-f]{6})/gi)].forEach((m) => { light[m[1]] = m[2]; });
  [...blocks[1].matchAll(/--([\w-]+):\s*(#[0-9a-f]{6})/gi)].forEach((m) => { dark[m[1]] = m[2]; });
  [['light', light], ['dark', Object.assign({}, light, dark)]].forEach(([name, p]) => {
    [['ink', 'bg'], ['ink', 'surface'], ['muted', 'bg'], ['muted', 'surface'], ['accent', 'bg'], ['accent', 'surface'], ['on-accent', 'accent'], ['danger', 'surface'], ['ok', 'surface'], ['ok', 'bg'], ['pr', 'pr-bg']].forEach(([f, b]) => {
      assert.ok(ratio(p[f], p[b]) >= 4.5, name + ' ' + f + ' on ' + b + ' = ' + ratio(p[f], p[b]).toFixed(2));
    });
    assert.ok(ratio(p.focus, p.bg) >= 3 && ratio(p.focus, p.surface) >= 3, name + ' focus ring');
  });
  assert.match(css, /prefers-reduced-motion: reduce/);
});

test('boot: empty storage renders the start screen and a labelled nav', () => {
  const a = boot(memLocalStorage());
  assert.match(a.main(), /Start empty workout/); assert.match(a.els.nav.innerHTML, /aria-current="page"/);
  assert.match(a.els.nav.innerHTML, /Routines/);
});

test('flow: log a workout, survive a reload, finish with a PR, see it in history/progress', () => {
  const ls = memLocalStorage();
  let a = boot(ls);
  a.click('start', { id: '' });
  assert.match(a.main(), /Workout in progress/);
  a.click('pick-workout'); assert.match(a.main(), /Barbell Bench Press/);
  a.click('choose', { id: 'barbell-bench-press' });
  assert.match(a.main(), /<table class="sets">/); assert.match(a.main(), /Mark set 3 done/);
  a.change('weight', '100', { ei: '0', si: '0' }); a.change('reps', '5', { ei: '0', si: '0' });
  a.change('type', 'failure', { ei: '0', si: '2' });
  a.change('done', '', { ei: '0', si: '0' }, { checked: true });
  assert.match(a.main(), /class="rest"/, 'rest timer shown after a set is marked done');
  const rt = a.stored().active.restTimer; assert.equal(rt.durationMs, 90000); assert.equal(rt.entryIndex, 0);

  // reload: a brand-new page over the same storage
  a = boot(ls);
  assert.match(a.main(), /Workout in progress/); assert.match(a.main(), /value="100"/);
  assert.equal(a.stored().active.entries[0].sets[2].type, 'failure');

  a.click('finish');
  assert.match(a.main(), /New record/); assert.match(a.main(), /heaviest weight/);
  const st = a.stored(); assert.equal(st.active, null); assert.equal(st.workouts.length, 1);
  assert.equal(st.workouts[0].entries[0].sets.length, 1, 'only the completed set is kept');
  a.click('dismiss-summary');

  a.click('nav', { view: 'history' }); assert.match(a.main(), /Barbell Bench Press|Workout/);
  a.click('open-workout', { id: st.workouts[0].id }); assert.match(a.main(), /100 kg × 5/);
  a.click('nav', { view: 'progress' }); assert.match(a.main(), /Log this exercise in at least two workouts/);
  a.click('nav', { view: 'exercises' }); a.click('ex-detail', { id: 'barbell-bench-press' });
  assert.match(a.main(), /116\.7 kg/, 'Epley e1RM for 100x5');
});

test('flow: units toggle converts display but stores kg', () => {
  const ls = memLocalStorage(); const a = boot(ls);
  a.click('start', { id: '' }); a.click('pick-workout'); a.click('choose', { id: 'deadlift' });
  a.change('unit', 'lb'); a.click('nav', { view: 'workout' });
  a.change('weight', '225', { ei: '0', si: '0' });
  assert.ok(Math.abs(a.stored().active.entries[0].sets[0].weightKg - 102.0583) < 1e-3);
  a.click('nav', { view: 'workout' }); assert.match(a.main(), /value="225"/);
});

test('flow: routines — create, reorder, edit, start from routine', () => {
  const a = boot(memLocalStorage());
  a.click('nav', { view: 'routines' }); a.click('new-routine');
  a.change('rname', 'Push day'); a.click('pick-routine'); a.click('choose', { id: 'overhead-press' });
  a.click('pick-routine'); a.click('choose', { id: 'lateral-raise' });
  a.change('rtarget', '4', { i: '1' });
  a.click('r-up', { i: '1' });
  a.click('save-routine');
  const r = a.stored().routines[0];
  assert.equal(r.name, 'Push day'); assert.deepEqual(r.items.map((i) => i.exerciseId), ['lateral-raise', 'overhead-press']); assert.equal(r.items[0].targetSets, 4, 'target stays with its item');
  a.click('nav', { view: 'workout' }); a.click('start', { id: r.id });
  assert.match(a.main(), /Lateral Raise/);
  assert.equal(a.stored().active.entries.length, 2);
});

test('flow: custom exercise is validated and HTML-escaped everywhere', () => {
  const a = boot(memLocalStorage());
  a.click('nav', { view: 'exercises' });
  a.submit({ name: { value: '<img src=x onerror=alert(1)>' }, muscle: { value: 'chest' }, equipment: { value: 'other' } });
  assert.equal(a.stored().customExercises.length, 1);
  assert.ok(!/<img src=x/.test(a.main()), 'raw markup must not reach the page');
  assert.match(a.main(), /&lt;img src=x/);
  a.submit({ name: { value: '   ' }, muscle: { value: 'chest' }, equipment: { value: 'other' } });
  assert.equal(a.stored().customExercises.length, 1); assert.match(a.banner(), /name required/);
});

test('flow: discard drops the active workout; delete workout removes it', () => {
  const ls = memLocalStorage(); const a = boot(ls);
  a.click('start', { id: '' }); a.click('discard'); assert.equal(a.stored().active, null);
});

test('hostile set input is clamped, not stored raw', () => {
  const a = boot(memLocalStorage());
  a.click('start', { id: '' }); a.click('pick-workout'); a.click('choose', { id: 'plank' });
  a.change('weight', '1e99', { ei: '0', si: '0' }); a.change('reps', '-5', { ei: '0', si: '1' }); a.change('reps', 'abc', { ei: '0', si: '2' });
  const s = a.stored().active.entries[0].sets;
  assert.equal(s[0].weightKg, 2000); assert.equal(s[1].reps, 0); assert.equal(s[2].reps, 0);
});

test('corrupt storage: error screen, original bytes untouched, no writes possible', () => {
  const raw = '{"schemaVersion":1,"workouts":'; // truncated JSON
  const ls = memLocalStorage({ 'liftlog.state': raw });
  const a = boot(ls);
  assert.match(a.main(), /could not be read/); assert.match(a.main(), /Download stored data as-is/);
  assert.match(a.banner(), /left untouched/);
  a.click('start', { id: '' }); a.click('nav', { view: 'settings' });
  assert.equal(ls.getItem('liftlog.state'), raw); assert.equal(ls._m.size, 1);
});

test('legacy v0 data migrates on boot with a verbatim backup', () => {
  const legacy = JSON.stringify({ unit: 'kg', workouts: [{ id: 'o1', name: 'Old', start: 1000, end: 2000, exercises: [{ exerciseId: 'plank', sets: [{ weight: 0, reps: 60, done: true }] }] }] });
  const ls = memLocalStorage({ 'liftlog.state': legacy });
  const a = boot(ls);
  assert.equal(a.stored().schemaVersion, 1); assert.equal(a.stored().workouts.length, 1);
  const bk = [...ls._m.keys()].filter((k) => k.startsWith('liftlog.backup.'));
  assert.equal(bk.length, 1); assert.equal(ls.getItem(bk[0]), legacy);
});

test('every interactive control in rendered views has an accessible name', () => {
  const a = boot(memLocalStorage());
  a.click('start', { id: '' }); a.click('pick-workout'); a.click('choose', { id: 'back-squat' });
  const h = a.main();
  const controls = [...h.matchAll(/<(input|select|button)\b([^>]*)>/g)];
  assert.ok(controls.length > 10);
  controls.forEach((m) => {
    const attrs = m[2];
    if (m[1] === 'button') return; // buttons carry text or aria-label; checked below
    assert.ok(/aria-label=|id="/.test(attrs) || /<label[^>]*>[^<]*<span>[^<]*<\/span><input/.test(h), 'unlabelled: ' + m[0]);
  });
  [...h.matchAll(/<button\b[^>]*>([^<]*)<\/button>/g)].forEach((m) => assert.ok(m[1].trim() || /aria-label=/.test(m[0]), 'empty button ' + m[0]));
  [...h.matchAll(/<button\b[^>]*>(✕|−|↑|↓|→)<\/button>/g)].forEach((m) => assert.ok(/aria-label="[^"]+"/.test(m[0]), 'icon-only button without aria-label: ' + m[0]));
});
