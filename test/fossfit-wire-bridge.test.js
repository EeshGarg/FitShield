'use strict';
// FossFit page <-> native bridge (window.Android): workout screen-on, rest alert scheduling, native save,
// import size limit, Back-button history. The real index.html scripts run in a vm over a fake DOM and a fake
// bridge that records every call; the file-name and mime rules below mirror WorkoutRules.kt independently.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const WEB = path.join(__dirname, '..', 'android', 'app', 'src', 'main', 'assets', 'web');
const html = fs.readFileSync(path.join(WEB, 'index.html'), 'utf8');
const ids = [...html.matchAll(/\sid="([A-Za-z0-9_-]+)"/g)].map((m) => m[1]);
const scripts = [...html.matchAll(/<script src="(workout\/[^"]+)"/g)].map((m) => m[1]);
const KEY = 'liftlog.state';
const MIME = { 'application/json': ['json'], 'text/csv': ['csv'], 'text/plain': ['txt', 'text'] };
function nativeNameOk(name, mime) {
  if (typeof name !== 'string' || !MIME[mime]) return false;
  if (name.length < 1 || name.length > 100 || !/^[A-Za-z0-9][A-Za-z0-9 ._-]*$/.test(name) || name.includes('..') || name.endsWith('.') || name.endsWith(' ')) return false;
  const dot = name.lastIndexOf('.');
  return dot >= 1 && MIME[mime].includes(name.slice(dot + 1).toLowerCase());
}

function memLocalStorage(initial) {
  const m = new Map(Object.entries(initial || {}));
  return { getItem: (k) => (m.has(k) ? m.get(k) : null), setItem: (k, v) => { m.set(k, String(v)); }, removeItem: (k) => { m.delete(k); }, key: (i) => [...m.keys()][i] || null, get length() { return m.size; } };
}
function fakeHistory(state) {
  const h = { entries: [state === undefined ? null : state], index: 0, pushes: 0, replaces: 0 };
  h.pushState = (s) => { h.entries.length = h.index + 1; h.entries.push(s); h.index++; h.pushes++; };
  h.replaceState = (s) => { h.entries[h.index] = s; h.replaces++; };
  Object.defineProperty(h, 'state', { get: () => h.entries[h.index] });
  return h;
}
// bridge: methods may be omitted (opts.methods); results are configurable per method
function makeBridge(opts) {
  opts = opts || {};
  const calls = [];
  const A = {};
  const result = (action, o) => JSON.stringify(Object.assign({ action, ok: true }, o || {}));
  const impl = {
    setWorkoutActive: (v) => { calls.push(['setWorkoutActive', v]); return result('setWorkoutActive'); },
    setWorkoutRestText: (a, b) => { calls.push(['setWorkoutRestText', a, b]); return result('setWorkoutRestText'); },
    setWorkoutRest: (ms) => { calls.push(['setWorkoutRest', ms]); return opts.restResult ? opts.restResult(ms) : result('setWorkoutRest'); },
    saveTextFile: (name, mime, text) => {
      calls.push(['saveTextFile', name, mime, text]);
      if (opts.save) return opts.save(name, mime, text);
      if (!MIME[mime]) return result('saveTextFile', { ok: false, reason: 'invalid_mime' });
      if (!nativeNameOk(name, mime)) return result('saveTextFile', { ok: false, reason: 'invalid_name' });
      return result('saveTextFile');
    }
  };
  (opts.methods || Object.keys(impl)).forEach((k) => { A[k] = impl[k]; });
  A.calls = calls;
  return A;
}
function boot(ls, opts) {
  opts = opts || {};
  const clock = { now: opts.now || Date.UTC(2026, 11, 7, 10, 0, 0) };
  const tasks = []; let seq = 0;
  const els = {};
  ids.forEach((id) => { els[id] = { id, innerHTML: '', textContent: '', hidden: false, className: '', attrs: {}, dataset: {}, setAttribute(k, v) { this.attrs[k] = v; }, removeAttribute(k) { delete this.attrs[k]; }, querySelector: () => null, focus() {} }; });
  const handlers = {}, winHandlers = {};
  class FakeDate extends Date { constructor(...a) { if (a.length) super(...a); else super(clock.now); } static now() { return clock.now; } }
  const downloads = [];
  const ctx = {
    localStorage: ls, navigator: {}, console, Date: FakeDate, JSON, Math, Object, Array, String, Number, isFinite, parseFloat, Intl,
    Blob: function (parts) { this.parts = parts; }, URL: { createObjectURL: () => 'blob:x', revokeObjectURL() {} }, FileReader: opts.FileReader || function () {},
    setTimeout: (fn, ms) => { tasks.push({ id: ++seq, at: clock.now + (ms || 0), fn }); return seq; },
    clearTimeout: (id) => { const i = tasks.findIndex((t) => t.id === id); if (i >= 0) tasks.splice(i, 1); },
    addEventListener: (t, f) => { (winHandlers[t] = winHandlers[t] || []).push(f); },
    document: { getElementById: (id) => els[id] || null, addEventListener: (t, f) => { (handlers[t] = handlers[t] || []).push(f); }, activeElement: null, querySelector: () => null, createElement: () => { const a = { click() { downloads.push(a.download); }, remove() {} }; return a; }, body: { appendChild() {} } }
  };
  if (opts.bridge) ctx.Android = opts.bridge;
  if (opts.history) ctx.history = opts.history;
  ctx.window = ctx; ctx.self = ctx;
  vm.createContext(ctx);
  scripts.forEach((s) => vm.runInContext(fs.readFileSync(path.join(WEB, s), 'utf8'), ctx, { filename: s }));
  const send = (type, target) => (handlers[type] || []).forEach((f) => f({ target, preventDefault() {}, key: target.key }));
  const api = {
    els, ctx, clock, ls, downloads,
    click(act, data) { send('click', { closest() { return this; }, dataset: Object.assign({ act }, data || {}) }); },
    change(k, value, data, extra) { send('change', Object.assign({ dataset: Object.assign({ k }, data || {}), value: String(value), id: '' }, extra || {})); },
    done(ei, si, checked) { api.change('done', '', { ei: String(ei), si: String(si) }, { checked: checked !== false }); },
    input(k, value) { send('input', { dataset: { k }, value }); },
    file(f) { send('change', { id: 'import-file', files: [f], dataset: {}, value: 'x' }); },
    nativeEvent(detail) { (winHandlers['fitshield:native-result'] || []).forEach((f) => f({ detail })); },
    pop(state) { (winHandlers.popstate || []).forEach((f) => f({ state })); },
    main: () => els.fossMain.innerHTML, banner: () => els.fossBanner.textContent, bannerClass: () => els.fossBanner.className,
    stored: () => JSON.parse(ls.getItem(KEY)),
    say: () => Array.from(ctx.FossFit.announcements)
  };
  return api;
}
function startWith(a, exIds) { a.click('start', { id: '' }); exIds.forEach((id) => { a.click('pick-workout'); a.click('choose', { id }); }); }
const names = (calls, n) => calls.filter((c) => c[0] === n);

test('workout active: on at start, off at finish and at discard, on again after a reload with an active workout', () => {
  const ls = memLocalStorage(), A = makeBridge(), a = boot(ls, { bridge: A });
  assert.deepEqual(names(A.calls, 'setWorkoutActive'), [['setWorkoutActive', false]], 'idle boot releases any stale screen-on');
  startWith(a, ['barbell-bench-press']);
  assert.deepEqual(names(A.calls, 'setWorkoutActive').pop(), ['setWorkoutActive', true]);
  const onCount = names(A.calls, 'setWorkoutActive').length;
  a.change('weight', '60', { ei: '0', si: '0' }); a.change('reps', '5', { ei: '0', si: '0' });
  assert.equal(names(A.calls, 'setWorkoutActive').length, onCount, 'no call per edit');
  // reload mid-workout
  const A2 = makeBridge(); boot(ls, { bridge: A2 });
  assert.deepEqual(names(A2.calls, 'setWorkoutActive'), [['setWorkoutActive', true]]);
  // finish
  a.done(0, 0, true); a.click('finish');
  assert.deepEqual(names(A.calls, 'setWorkoutActive').pop(), ['setWorkoutActive', false]);
  // discard
  const B = makeBridge(), b = boot(memLocalStorage(), { bridge: B });
  startWith(b, ['barbell-bench-press']); b.click('discard'); b.click('confirm-yes');
  assert.deepEqual(names(B.calls, 'setWorkoutActive').map((c) => c[1]), [false, true, false]);
});

test('rest alert: text then time on start, cancelled on skip and finish, rescheduled on +/-15 s', () => {
  const A = makeBridge(), a = boot(memLocalStorage(), { bridge: A });
  startWith(a, ['barbell-bench-press']);
  a.change('weight', '60', { ei: '0', si: '0' }); a.change('reps', '5', { ei: '0', si: '0' });
  A.calls.length = 0;
  a.done(0, 0, true);
  const rt = a.stored().active.restTimer, end = rt.startedAt + rt.durationMs;
  assert.deepEqual(A.calls.filter((c) => /Rest/.test(c[0])).map((c) => c[0]), ['setWorkoutRestText', 'setWorkoutRest']);
  const [, title, text] = names(A.calls, 'setWorkoutRestText')[0];
  assert.ok(title && text && title !== 'restNotifTitle' && text !== 'restNotifText', 'real i18n strings');
  assert.equal(names(A.calls, 'setWorkoutRest')[0][1], end);
  assert.ok(end > a.clock.now && end - a.clock.now <= 3600000);
  // reschedule
  A.calls.length = 0; a.click('rest-adj', { d: '15' });
  assert.equal(names(A.calls, 'setWorkoutRest')[0][1], end + 15000);
  A.calls.length = 0; a.click('rest-adj', { d: '-15' }); a.click('rest-adj', { d: '-15' });
  assert.deepEqual(names(A.calls, 'setWorkoutRest').map((c) => c[1]), [end, end - 15000]);
  // skip cancels
  A.calls.length = 0; a.click('rest-skip');
  assert.deepEqual(A.calls, [['setWorkoutRest', 0]]);
  // no duplicate cancel on later renders
  A.calls.length = 0; a.click('add-set', { ei: '0' });
  assert.deepEqual(A.calls, []);
  // finish while resting cancels
  a.change('weight', '60', { ei: '0', si: '1' }); a.change('reps', '5', { ei: '0', si: '1' }); a.done(0, 1, true);
  assert.ok(names(A.calls, 'setWorkoutRest').pop()[1] > 0);
  A.calls.length = 0; a.click('finish');
  assert.equal(names(A.calls, 'setWorkoutRest')[0][1], 0);
});

test('rest alert: reload re-sends a live timer; an expired timer does not cancel the alarm that already rang; >1 h is not scheduled', () => {
  const ls = memLocalStorage(), A = makeBridge(), a = boot(ls, { bridge: A });
  startWith(a, ['barbell-bench-press']); a.change('weight', '60', { ei: '0', si: '0' }); a.change('reps', '5', { ei: '0', si: '0' }); a.done(0, 0, true);
  const end = a.stored().active.restTimer.startedAt + a.stored().active.restTimer.durationMs;
  const A2 = makeBridge(); boot(ls, { bridge: A2, now: a.clock.now + 5000 });
  assert.equal(names(A2.calls, 'setWorkoutRest')[0][1], end);
  // expired but not stale: no setWorkoutRest at all
  const A3 = makeBridge(); boot(ls, { bridge: A3, now: end + 1000 });
  assert.deepEqual(names(A3.calls, 'setWorkoutRest'), []);
  // very long rest stays page-only
  const A4 = makeBridge(), d = boot(memLocalStorage(), { bridge: A4 });
  startWith(d, ['barbell-bench-press']); d.change('erest', '3600', { ei: '0' }); d.change('weight', '60', { ei: '0', si: '0' }); d.change('reps', '5', { ei: '0', si: '0' });
  A4.calls.length = 0; d.done(0, 0, true); d.click('rest-adj', { d: '15' });
  assert.ok(names(A4.calls, 'setWorkoutRest').every((c) => c[1] === 0 || c[1] - d.clock.now <= 3600000));
});

test('export: native saveTextFile with names that satisfy the native rules, for many dates', () => {
  const dates = [Date.UTC(2026, 0, 1, 0, 0), Date.UTC(2026, 11, 31, 23, 59), Date.UTC(2024, 1, 29, 12), Date.UTC(2000, 5, 9, 3), Date.UTC(2099, 9, 10, 10)];
  for (let i = 0; i < 40; i++) dates.push(Date.UTC(2020 + (i % 12), i % 12, 1 + (i * 7) % 28, i % 24, 0));
  dates.forEach((now) => {
    const A = makeBridge(), a = boot(memLocalStorage(), { bridge: A, now });
    a.click('nav', { view: 'settings' }); a.click('export-json'); a.click('export-csv'); a.click('export-raw');
    const saves = names(A.calls, 'saveTextFile');
    assert.equal(saves.length, 3);
    assert.deepEqual(saves.map((c) => c[2]), ['application/json', 'text/csv', 'text/plain']);
    saves.forEach((c) => { assert.ok(nativeNameOk(c[1], c[2]), c[1] + ' ' + c[2]); assert.match(c[1], /^fossfit-[a-z]+-\d{8}\.(json|csv|txt)$/); });
    assert.match(saves[0][1], /^fossfit-backup-\d{8}\.json$/);
    const d = new Date(now);
    assert.ok(saves[0][1].endsWith(String(d.getFullYear()) + String(d.getMonth() + 1).padStart(2, '0') + String(d.getDate()).padStart(2, '0') + '.json'));
    assert.equal(a.downloads.length, 0, 'no Blob download when the bridge is present');
    assert.doesNotThrow(() => JSON.parse(saves[0][3]));
  });
});

test('export failures: every synchronous reason and every async outcome is shown honestly', () => {
  const reasons = ['invalid_mime', 'invalid_name', 'too_large', 'busy', 'no_activity'];
  reasons.forEach((reason) => {
    const A = makeBridge({ save: () => JSON.stringify({ action: 'saveTextFile', ok: false, reason }) }), a = boot(memLocalStorage(), { bridge: A });
    a.click('nav', { view: 'settings' }); a.click('export-json');
    assert.match(a.bannerClass(), /err/, reason);
    assert.match(a.banner(), /Nothing was saved|Another save|could not be saved/, reason);
    assert.ok(a.say().includes(a.banner()), 'announced: ' + reason);
  });
  const seen = new Set();
  ['write_failed', 'no_handler', 'cancelled', 'something_new'].forEach((reason) => {
    const A = makeBridge(), a = boot(memLocalStorage(), { bridge: A });
    a.nativeEvent({ action: 'saveTextFile', ok: false, reason });
    seen.add(reason + a.banner());
    assert.ok(a.banner().length > 10, reason);
    assert.match(a.bannerClass(), reason === 'cancelled' ? /ok/ : /err/);
    if (reason === 'cancelled') assert.match(a.banner(), /cancel/i);
    if (reason === 'no_handler') assert.match(a.banner(), /no app/i);
    if (reason === 'write_failed') assert.match(a.banner(), /could not be written/i);
  });
  const A = makeBridge(), a = boot(memLocalStorage(), { bridge: A });
  a.nativeEvent({ action: 'saveTextFile', ok: true });
  assert.match(a.banner(), /saved/i); assert.match(a.bannerClass(), /ok/);
  a.nativeEvent({ action: 'exportSettings', ok: false, reason: 'x' }); // another feature's event is ignored
  assert.match(a.banner(), /saved/i);
  // sync failure plus the event for the same failure announces once
  const B = makeBridge({ save: () => JSON.stringify({ action: 'saveTextFile', ok: false, reason: 'busy' }) }), b = boot(memLocalStorage(), { bridge: B });
  b.click('nav', { view: 'settings' }); b.click('export-csv'); b.nativeEvent({ action: 'saveTextFile', ok: false, reason: 'busy' });
  assert.equal(b.say().filter((m) => m === b.banner()).length, 1);
  // a failed rest alert never breaks the in-page timer
  const C = makeBridge({ restResult: () => JSON.stringify({ action: 'setWorkoutRest', ok: false, reason: 'invalid_time' }) }), c = boot(memLocalStorage(), { bridge: C });
  startWith(c, ['barbell-bench-press']); c.change('weight', '60', { ei: '0', si: '0' }); c.change('reps', '5', { ei: '0', si: '0' }); c.done(0, 0, true);
  assert.match(c.bannerClass(), /err/); assert.match(c.banner(), /rest alert/i);
  assert.ok(c.stored().active.restTimer, 'timer still running in the page');
});

test('import: a file over 5 MB is rejected before it is read or parsed; a normal file still imports', () => {
  const a = boot(memLocalStorage(), { bridge: makeBridge(), FileReader: function () { throw new Error('must not read an oversize file'); } });
  a.click('nav', { view: 'settings' });
  const big = { size: 5 * 1024 * 1024 + 1, name: 'huge.json' };
  assert.doesNotThrow(() => a.file(big));
  assert.match(a.bannerClass(), /err/); assert.match(a.banner(), /5 MB/);
  // exactly 5 MB is allowed through to the reader
  let read = 0;
  const b = boot(memLocalStorage(), { FileReader: function () { this.readAsText = () => { read++; }; } });
  b.file({ size: 5 * 1024 * 1024 });
  assert.equal(read, 1);
  // pasted text over the limit is also refused before parsing
  const c = boot(memLocalStorage());
  c.click('nav', { view: 'settings' }); c.input('importText', 'x'.repeat(5 * 1024 * 1024 + 1)); c.click('import-text');
  assert.match(c.banner(), /5 MB/);
});

test('no bridge, or a partial bridge: the page works and falls back to the Blob download', () => {
  const a = boot(memLocalStorage());
  startWith(a, ['barbell-bench-press']); a.change('weight', '60', { ei: '0', si: '0' }); a.change('reps', '5', { ei: '0', si: '0' }); a.done(0, 0, true); a.click('finish');
  a.click('nav', { view: 'settings' }); a.click('export-json'); a.click('export-csv');
  assert.equal(a.downloads.length, 2);
  assert.ok(a.downloads.every((n) => /^fossfit-(backup|sets)-\d{8}\.(json|csv)$/.test(n)));
  assert.equal(a.stored().workouts.length, 1);
  // bridge with only the old methods: each missing method is skipped, export falls back
  const A = makeBridge({ methods: ['setWorkoutActive'] }), b = boot(memLocalStorage(), { bridge: A });
  startWith(b, ['barbell-bench-press']); b.change('weight', '60', { ei: '0', si: '0' }); b.change('reps', '5', { ei: '0', si: '0' }); assert.doesNotThrow(() => b.done(0, 0, true));
  b.click('nav', { view: 'settings' }); b.click('export-json');
  assert.equal(b.downloads.length, 1);
  assert.deepEqual(A.calls.map((c) => c[0]).filter((x, i, l) => l.indexOf(x) === i), ['setWorkoutActive']);
  // a bridge that throws or returns garbage never breaks the page
  const bad = { setWorkoutActive() { throw new Error('boom'); }, setWorkoutRest() { return 'not json'; }, setWorkoutRestText() { return null; }, saveTextFile() { return 'garbage'; } };
  const c = boot(memLocalStorage(), { bridge: bad });
  startWith(c, ['barbell-bench-press']); c.change('weight', '60', { ei: '0', si: '0' }); c.change('reps', '5', { ei: '0', si: '0' });
  assert.doesNotThrow(() => { c.done(0, 0, true); c.click('nav', { view: 'settings' }); c.click('export-json'); });
  assert.ok(c.stored().active);
});

test('Back button: one history entry per tab change, popstate restores the tab, reload adds none', () => {
  const h = fakeHistory(), a = boot(memLocalStorage(), { history: h });
  assert.equal(h.pushes, 0); assert.equal(h.replaces, 1); assert.equal(JSON.stringify(h.state), '{"fx":"workout"}');
  a.click('nav', { view: 'history' });
  assert.equal(h.pushes, 1); assert.equal(h.state.fx, 'history');
  a.click('nav', { view: 'history' }); // same tab again: no new entry
  assert.equal(h.pushes, 1);
  a.click('nav', { view: 'exercises' }); a.click('nav', { view: 'settings' });
  assert.equal(h.pushes, 3);
  // Back to exercises, then history
  h.index--; a.pop(h.state); assert.match(a.main(), /<h1[^>]*>Exercises/);
  h.index--; a.pop(h.state); assert.match(a.main(), /<h1[^>]*>History/);
  assert.equal(a.els.settingsView.hidden, true);
  assert.equal(h.pushes, 3, 'popstate never pushes');
  h.index--; a.pop(h.state); assert.match(a.main(), /<h1[^>]*>Workout/);
  // reload on the settings entry: the tab is restored, history is replaced not extended
  h.index = 3; const before = h.entries.length;
  const b = boot(memLocalStorage(), { history: h });
  assert.equal(h.entries.length, before); assert.equal(h.pushes, 3); assert.equal(b.els.settingsView.hidden, false);
  // a stray state with no fx goes to the workout tab
  b.pop(null); assert.match(b.main(), /<h1[^>]*>Workout/);
  // Back closes an open dialog but keeps the tab and the history position
  const c = boot(memLocalStorage(), { history: fakeHistory() });
  startWith(c, ['barbell-bench-press']); c.click('discard'); assert.ok(c.els.fossDialog.innerHTML);
  c.pop({ fx: 'workout' }); assert.equal(c.els.fossDialog.innerHTML, ''); assert.ok(c.stored().active, 'dialog dismissed, workout kept');
  // an active workout wins over a stored tab on reload
  const h2 = fakeHistory({ fx: 'history' }), ls = memLocalStorage(), d = boot(ls, { history: fakeHistory() });
  startWith(d, ['barbell-bench-press']);
  const e = boot(ls, { history: h2 }); assert.match(e.main(), /Workout in progress/); assert.equal(JSON.stringify(h2.state), '{"fx":"workout"}');
});

test('app.js: workout/save failures are not toasted generically (fossfit.js reports them once); other failures still toast', () => {
  const src = fs.readFileSync(path.join(WEB, 'app.js'), 'utf8');
  const set = src.match(/const PAGE_REPORTED = new Set\([^;]+;/)[0];
  const fn = src.match(/function onNativeResult\(detail\) \{[\s\S]*?\n  \}\n/)[0];
  // onNativeResult also drives the encrypted-backup state; no backup is in flight here.
  const kindOf = src.match(/const kindOf = [^\n]+/)[0];
  const failures = src.match(/const PASSPHRASE_FAILURES = [^\n]+/)[0];
  const toasts = [];
  const ctx = { toast: (m, k) => toasts.push([m, k]), nativeFailureText: (r, a) => a + ':' + r, closeImportDialog() {}, setPending() {}, announceNotCarried() {} };
  vm.createContext(ctx);
  vm.runInContext('let pending = null;\n' + failures + '\n' + kindOf + '\n' + set + '\n' + fn + '\nthis.onNativeResult = onNativeResult;', ctx);
  ['saveTextFile', 'setWorkoutActive', 'setWorkoutRest', 'setWorkoutRestText'].forEach((action) => ctx.onNativeResult({ action, ok: false, reason: 'busy' }));
  assert.equal(toasts.length, 0, 'page-reported actions: no generic toast');
  ctx.onNativeResult({ action: 'exportSettings', ok: false, reason: 'no_handler' });
  ctx.onNativeResult({ action: 'setAppBlock', ok: false, reason: 'x' });
  assert.equal(toasts.length, 2, 'blocker actions still toast');
  ctx.onNativeResult({ action: 'exportSettings', ok: false, reason: 'cancelled' });
  assert.equal(toasts.length, 2);
  // fossfit side: one failed save, one announcement
  const a = boot(memLocalStorage(), { bridge: makeBridge({ save: () => JSON.stringify({ action: 'saveTextFile', ok: false, reason: 'too_large' }) }) });
  a.click('nav', { view: 'settings' }); a.click('export-json'); a.nativeEvent({ action: 'saveTextFile', ok: false, reason: 'too_large' });
  assert.equal(a.say().filter((m) => /5 MB/.test(m)).length, 1);
});
