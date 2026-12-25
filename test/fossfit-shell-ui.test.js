'use strict';
// FossFit shell: the workout tracker inside the Android WebView page (index.html + workout/fossfit.js).
// The real index.html declares which elements exist; the real scripts it loads run in a vm over a small
// fake DOM with a controllable clock. Assertions are on rendered output, storage and announcements.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const ROOT = path.join(__dirname, '..');
const WEB = path.join(ROOT, 'android', 'app', 'src', 'main', 'assets', 'web');
const html = fs.readFileSync(path.join(WEB, 'index.html'), 'utf8');
const css = fs.readFileSync(path.join(WEB, 'fitshield.css'), 'utf8');
const ids = [...html.matchAll(/\sid="([A-Za-z0-9_-]+)"/g)].map((m) => m[1]);
const scripts = [...html.matchAll(/<script src="(workout\/[^"]+)"/g)].map((m) => m[1]);
const KEY = 'liftlog.state';

function memLocalStorage(initial) {
  const m = new Map(Object.entries(initial || {}));
  return { _m: m, getItem: (k) => (m.has(k) ? m.get(k) : null), setItem: (k, v) => { m.set(k, String(v)); }, removeItem: (k) => { m.delete(k); }, key: (i) => [...m.keys()][i] || null, get length() { return m.size; } };
}
function boot(ls, opts) {
  opts = opts || {};
  const clock = { now: opts.now || Date.UTC(2026, 11, 7, 10, 0, 0) };
  const tasks = []; let seq = 0;
  const els = {};
  ids.forEach((id) => { els[id] = { id, innerHTML: '', textContent: '', hidden: false, className: '', attrs: {}, dataset: {}, setAttribute(k, v) { this.attrs[k] = v; }, removeAttribute(k) { delete this.attrs[k]; }, querySelector: () => null, focus() {} }; });
  const handlers = {}, winHandlers = {};
  class FakeDate extends Date { constructor(...a) { if (a.length) super(...a); else super(clock.now); } static now() { return clock.now; } }
  const ctx = {
    addEventListener: (t, f) => { (winHandlers[t] = winHandlers[t] || []).push(f); },
    localStorage: ls, navigator: opts.navigator || {}, console, Date: FakeDate, JSON, Math, Object, Array, String, Number, isFinite, parseFloat, Intl,
    Blob: function (parts) { this.parts = parts; }, URL: { createObjectURL: () => 'blob:x', revokeObjectURL() {} }, FileReader: function () {},
    setTimeout: (fn, ms) => { tasks.push({ id: ++seq, at: clock.now + (ms || 0), fn }); return seq; },
    clearTimeout: (id) => { const i = tasks.findIndex((t) => t.id === id); if (i >= 0) tasks.splice(i, 1); },
    document: { getElementById: (id) => els[id] || null, addEventListener: (t, f) => { (handlers[t] = handlers[t] || []).push(f); }, activeElement: null, querySelector: () => null, createElement: () => ({ click() {}, remove() {} }), body: { appendChild() {} } }
  };
  ctx.window = ctx; ctx.self = ctx;
  vm.createContext(ctx);
  scripts.forEach((s) => vm.runInContext(fs.readFileSync(path.join(WEB, s), 'utf8'), ctx, { filename: s }));
  const send = (type, target) => (handlers[type] || []).forEach((f) => f({ target, preventDefault() {}, key: target.key }));
  const api = {
    els, ctx, clock, ls,
    advance(ms) {
      const end = clock.now + ms;
      for (;;) {
        const due = tasks.filter((t) => t.at <= end).sort((a, b) => a.at - b.at || a.id - b.id)[0];
        if (!due) break;
        tasks.splice(tasks.indexOf(due), 1); clock.now = Math.max(clock.now, due.at); due.fn();
      }
      clock.now = end;
    },
    fire(type, ev) { (winHandlers[type] || []).forEach((f) => f(ev || {})); },
    click(act, data) { send('click', { closest() { return this; }, dataset: Object.assign({ act }, data || {}) }); },
    change(k, value, data, extra) { send('change', Object.assign({ dataset: Object.assign({ k }, data || {}), value: String(value), id: '' }, extra || {})); },
    done(ei, si, checked) { api.change('done', '', { ei: String(ei), si: String(si) }, { checked: checked !== false }); },
    submit(fields) { send('submit', { id: 'custom-form', elements: fields }); },
    main: () => els.fossMain.innerHTML, nav: () => els.fossNav.innerHTML, banner: () => els.fossBanner.textContent, settings: () => els.fossSettings.innerHTML,
    dialog: () => els.fossDialog.innerHTML,
    stored: () => JSON.parse(ls.getItem(KEY)),
    say: () => Array.from(ctx.FossFit.announcements)
  };
  return api;
}
// start a workout and add exercises by id
function startWith(a, exIds) { a.click('start', { id: '' }); exIds.forEach((id) => { a.click('pick-workout'); a.click('choose', { id }); }); }

test('index.html: workout scripts exist in the WebView bundle, in sync with workout/, no network', () => {
  const { sync, files } = require('../workout/sync-android.js');
  assert.deepEqual(sync(true), [], 'assets/web/workout is out of date: run node workout/sync-android.js');
  assert.ok(scripts.length >= 12 && scripts[scripts.length - 1] === 'workout/fossfit.js');
  scripts.forEach((s) => assert.ok(fs.existsSync(path.join(WEB, s)), s));
  const libs = files().map((f) => 'workout/' + f[0].replace(/\\/g, '/'));
  libs.forEach((l) => assert.ok(scripts.includes(l), l + ' is not loaded by index.html'));
  scripts.forEach((s) => { const src = fs.readFileSync(path.join(WEB, s), 'utf8'); if (s !== 'workout/lib/i18n.js') assert.ok(!/https?:\/\//.test(src.replace(/http:\/\/www\.w3\.org\/2000\/svg/g, '')), s); assert.ok(!/\b(fetch|XMLHttpRequest|WebSocket|sendBeacon|importScripts)\b|\beval\s*\(|new Function/.test(src), s); });
  assert.ok(!/https?:\/\/(?!www\.w3\.org)/.test(html.replace(/<!--[\s\S]*?-->/g, '')), 'index.html has an external URL');
});

test('settings: every original blocker element id is still present, inside #settingsView, with its data-cat pills', () => {
  const original = 'accentGlow welcome welcomeTitle welcomeGo a11yDisclosure a11yDisclosureTitle a11yDecline a11yAccept status statusText toggle appBlockSetup appBlockSetupText appBlockSetupOpen visits mostBlockedAppsWrap mostBlockedApps appBlockPanel appStatus stAccessibility stOverlay a11yStatus a11yOpen notifStatus notifOpen overlayCard overlayOpen keepAliveCard keepAliveEnabled keepAliveNote batteryStatus batteryOpen appBlockCount blockWhichLabel appUnlockMinutes appSearch appList timerSeconds scheduleEnabled scheduleStart scheduleEnd recipeSearch recipeCount recipeList langSearch langResults themeMode bgColor panelColor textColor accentColor radiusValue radiusRange resetTheme resetStats resetSettings factoryReset resetNote exportBtn importBtn bmcBtn footerVersion nativeToast'.split(' ');
  original.forEach((id) => assert.ok(ids.includes(id), 'missing id ' + id));
  assert.equal(new Set(ids).size, ids.length, 'duplicate ids');
  const start = html.indexOf('<div id="settingsView"'), end = html.indexOf('<nav id="fossNav"');
  const inside = html.slice(start, end);
  const outside = ['accentGlow', 'welcome', 'a11yDisclosure', 'nativeToast'];
  original.filter((id) => !outside.includes(id) && id !== 'welcomeTitle' && id !== 'welcomeGo' && id !== 'a11yDisclosureTitle' && id !== 'a11yDecline' && id !== 'a11yAccept').forEach((id) => assert.ok(inside.includes('id="' + id + '"'), id + ' is not under Settings'));
  assert.equal((inside.match(/data-cat="/g) || []).length, 7);
  assert.match(inside, /FitShield blocker/);
  assert.match(html, /<script src="app\.js"><\/script>/);
});

test('navigation: five bottom tabs in order, labelled, aria-current, settings reveals the blocker', () => {
  const a = boot(memLocalStorage());
  const labels = [...a.nav().matchAll(/data-view="(\w+)"[^>]*>([^<]+)/g)].map((m) => m[1] + ':' + m[2]);
  assert.deepEqual(labels, ['workout:Workout', 'routines:Routines', 'history:History', 'exercises:Exercises', 'settings:Settings']);
  assert.match(a.nav(), /data-view="workout" aria-current="page"/);
  assert.equal(a.els.settingsView.hidden, true); assert.equal(a.els.fossMain.hidden, false);
  assert.match(a.main(), /Start empty workout/);
  a.click('nav', { view: 'routines' }); assert.match(a.main(), /<h1[^>]*>Routines/); assert.match(a.nav(), /data-view="routines" aria-current="page"/);
  a.click('nav', { view: 'history' }); assert.match(a.main(), /<h1[^>]*>History/);
  a.click('nav', { view: 'exercises' }); assert.match(a.main(), /Barbell Bench Press/);
  a.click('nav', { view: 'settings' });
  assert.equal(a.els.settingsView.hidden, false); assert.equal(a.els.fossMain.hidden, true);
  assert.match(a.settings(), /Weight units/); assert.match(a.settings(), /Export backup/);
  a.click('nav', { view: 'workout' }); assert.equal(a.els.settingsView.hidden, true); assert.equal(a.els.fossMain.hidden, false);
});

test('logging end to end: add exercises, weight/reps, set types, rest auto-starts, finish with PRs, history', () => {
  const ls = memLocalStorage(), a = boot(ls);
  startWith(a, ['barbell-bench-press']);
  assert.match(a.main(), /Workout in progress/); assert.match(a.main(), /class="fx-sets"/);
  assert.match(a.main(), /<th scope="col">Previous/); assert.match(a.main(), /Weight \(kg\) x reps/); assert.match(a.main(), /Mark set 3 done/);
  a.change('weight', '100', { ei: '0', si: '0' }); a.change('reps', '5', { ei: '0', si: '0' });
  a.click('cycle-type', { ei: '0', si: '1' }); assert.equal(a.stored().active.entries[0].sets[1].type, 'warmup');
  a.click('cycle-type', { ei: '0', si: '1' }); a.click('cycle-type', { ei: '0', si: '1' }); assert.equal(a.stored().active.entries[0].sets[1].type, 'failure');
  a.click('cycle-type', { ei: '0', si: '1' }); assert.equal(a.stored().active.entries[0].sets[1].type, 'normal');
  a.click('cycle-type', { ei: '0', si: '2' }); a.click('cycle-type', { ei: '0', si: '2' }); assert.equal(a.stored().active.entries[0].sets[2].type, 'drop');
  assert.equal(a.stored().active.restTimer, undefined);
  a.done(0, 0);
  const rt = a.stored().active.restTimer;
  assert.ok(rt && rt.durationMs === 90000 && rt.entryIndex === 0, 'rest timer starts automatically when a set is checked done');
  assert.match(a.main(), /role="timer"/); assert.match(a.main(), /1:30/);
  a.change('wnote', 'felt strong'); a.change('enote', 'paused reps', { ei: '0' });
  assert.equal(a.stored().active.note, 'felt strong'); assert.equal(a.stored().active.entries[0].note, 'paused reps');
  a.advance(20 * 60000);
  a.click('finish');
  assert.match(a.main(), /Workout complete/); assert.match(a.main(), /New record/); assert.match(a.main(), /heaviest weight/);
  assert.match(a.main(), /<dt>Duration<\/dt><dd>20 min/); assert.match(a.main(), /<dt>Volume<\/dt><dd>500 kg/); assert.match(a.main(), /<dt>Sets<\/dt><dd>1/);
  const st = a.stored(); assert.equal(st.active, null); assert.equal(st.workouts.length, 1);
  assert.equal(st.workouts[0].entries[0].sets.length, 1); assert.equal(st.workouts[0].entries[0].note, 'paused reps'); assert.equal(st.workouts[0].note, 'felt strong');
  a.click('dismiss-summary'); a.click('nav', { view: 'history' });
  assert.match(a.main(), /Week of/); assert.match(a.main(), /1 workouts, 500 kg, 1 sets/);
  a.click('open-workout', { id: st.workouts[0].id }); assert.match(a.main(), /100 kg × 5/); assert.match(a.main(), /paused reps/);
  a.click('hist-back'); a.click('htab', { tab: 'records' });
  assert.match(a.main(), /Barbell Bench Press/); assert.match(a.main(), /116\.7 kg/); assert.match(a.main(), /Most reps/); assert.match(a.main(), /Best session volume/);
});

test('discard and remove-exercise go through an in-page confirm (no window.confirm needed)', () => {
  const a = boot(memLocalStorage());
  startWith(a, ['deadlift', 'barbell-row']);
  a.click('rm-entry', { ei: '1' }); assert.match(a.dialog(), /alertdialog/); assert.match(a.dialog(), /Remove Barbell Row/);
  a.click('add-set', { ei: '0' }); assert.equal(a.stored().active.entries[0].sets.length, 3, 'controls behind the dialog are inert');
  a.click('confirm-no'); assert.equal(a.els.fossDialog.hidden, true); assert.equal(a.stored().active.entries.length, 2);
  a.click('rm-entry', { ei: '1' }); a.click('confirm-yes'); assert.equal(a.stored().active.entries.length, 1);
  a.click('discard'); assert.match(a.dialog(), /Discard this workout/); assert.equal(a.stored().active.entries.length, 1, 'nothing lost before confirming');
  a.click('confirm-yes'); assert.equal(a.stored().active, null); assert.match(a.main(), /Start empty workout/); assert.equal(a.stored().workouts.length, 0);
  assert.equal(a.els.fossNav.attrs.inert, undefined, 'inert cleared after the dialog closes');
});

test('supersets: link, alternate A1 B1 rest A2 B2, rest only after the round; unlink; singleton links are dropped on finish', () => {
  const a = boot(memLocalStorage());
  startWith(a, ['barbell-bench-press', 'barbell-row', 'lateral-raise']);
  a.click('link-next', { ei: '0' });
  const e = a.stored().active.entries; assert.ok(e[0].supersetId && e[0].supersetId === e[1].supersetId && !e[2].supersetId);
  assert.match(a.main(), /Superset A/); assert.match(a.main(), /Unlink Barbell Bench Press from the next exercise/);
  [0, 1].forEach((i) => { a.change('weight', '50', { ei: String(i), si: '0' }); a.change('reps', '8', { ei: String(i), si: '0' }); });
  a.done(0, 0);
  assert.equal(a.stored().active.restTimer, undefined, 'no rest between superset members');
  a.done(1, 0);
  assert.ok(a.stored().active.restTimer, 'rest after the last member of the round');
  assert.equal(a.stored().active.restTimer.entryIndex, 1);
  a.click('rest-skip'); assert.equal(a.stored().active.restTimer, undefined);
  a.done(0, 1); assert.equal(a.stored().active.restTimer, undefined); a.done(1, 1); assert.ok(a.stored().active.restTimer);
  // finishing keeps both members linked; a member with no done sets loses the link
  a.click('finish'); const w = a.stored().workouts[0];
  assert.equal(w.entries.length, 2); assert.equal(w.entries[0].supersetId, w.entries[1].supersetId); assert.ok(w.entries[0].supersetId);
  assert.ok(!('supersetId' in (w.entries[2] || {})));
  a.click('dismiss-summary');
  startWith(a, ['deadlift', 'plank']); a.click('link-next', { ei: '0' }); a.click('link-next', { ei: '0' });
  assert.ok(!a.stored().active.entries[0].supersetId, 'second press unlinks');
});

test('rest timer: announces only on start, at 10 seconds, and on finish; per-exercise default is adjustable; +/-15 s', () => {
  const a = boot(memLocalStorage());
  startWith(a, ['barbell-bench-press']);
  a.change('erest', '45', { ei: '0' }); assert.equal(a.stored().active.entries[0].restSeconds, 45);
  a.done(0, 0);
  assert.equal(a.stored().active.restTimer.durationMs, 45000, 'per-exercise rest overrides the app default');
  const before = a.say().length;
  a.advance(1000); a.advance(20000); a.advance(10000);   // 31 s elapsed, 14 s left: nothing new
  assert.equal(a.say().length, before, 'ticking is silent: ' + a.say().slice(before));
  a.advance(4000);                                       // 35 s elapsed, 10 s left
  assert.deepEqual(a.say().slice(before), ['Ten seconds of rest left']);
  a.advance(5000); assert.equal(a.say().length, before + 1);
  a.advance(5000);                                       // 45 s: finished
  assert.deepEqual(a.say().slice(before), ['Ten seconds of rest left', 'Rest finished']);
  a.advance(30000); assert.equal(a.say().length, before + 2, 'finish is announced once');
  assert.ok(a.say()[before - 1] !== undefined);
  assert.ok(a.say().some((m) => /^Rest started, 45 s$/.test(m)), a.say().join('|'));
  // adjust and skip
  a.change('erest', '60', { ei: '0' }); a.done(0, 1);
  a.click('rest-adj', { d: '15' }); assert.equal(a.stored().active.restTimer.durationMs, 75000);
  a.click('rest-adj', { d: '-15' }); a.click('rest-adj', { d: '-15' }); assert.equal(a.stored().active.restTimer.durationMs, 45000);
  a.click('rest-skip'); assert.equal(a.stored().active.restTimer, undefined);
  // unchecking does not start a rest; rest 0 disables it
  a.done(0, 1, false); assert.equal(a.stored().active.restTimer, undefined);
  a.change('erest', '0', { ei: '0' }); a.done(0, 2); assert.equal(a.stored().active.restTimer, undefined);
});

test('rest timer survives a reload and a stale one is dropped', () => {
  const ls = memLocalStorage();
  let a = boot(ls); startWith(a, ['deadlift']); a.done(0, 0);
  const t0 = a.clock.now;
  a = boot(ls, { now: t0 + 30000 }); assert.match(a.main(), /1:00/); assert.ok(a.stored().active.restTimer);
  a = boot(ls, { now: t0 + 20 * 60000 }); assert.ok(!a.stored().active.restTimer, 'timer that ended long ago is not resurrected');
});

test('timed exercises use seconds, switch modes, and previous values show', () => {
  const ls = memLocalStorage(), a = boot(ls);
  startWith(a, ['plank']);
  assert.match(a.main(), /Time \(s\)/); assert.match(a.main(), /data-k="secs"/); assert.ok(!/data-k="weight"/.test(a.main()));
  a.change('secs', '60', { ei: '0', si: '0' }); a.done(0, 0); a.click('finish');
  assert.equal(a.stored().workouts[0].entries[0].mode, 'time'); assert.equal(a.stored().workouts[0].entries[0].sets[0].seconds, 60);
  a.click('dismiss-summary'); startWith(a, ['plank']);
  assert.match(a.main(), /60 s/, 'previous column shows last time');
  a.change('emode', 'reps', { ei: '0' }); assert.match(a.main(), /data-k="weight"/);
});

test('routines: create, edit, reorder, duplicate, delete, start from routine', () => {
  const a = boot(memLocalStorage());
  a.click('nav', { view: 'routines' }); assert.match(a.main(), /No routines yet/);
  a.click('new-routine'); a.change('rname', 'Push day');
  ['barbell-bench-press', 'overhead-press', 'triceps-pushdown'].forEach((id) => { a.click('pick-routine'); a.click('choose', { id }); });
  a.click('r-down', { i: '0' }); a.change('rtarget', '4', { i: '1' });
  a.click('r-up', { i: '2' });
  a.click('save-routine');
  let r = a.stored().routines[0];
  assert.equal(r.name, 'Push day'); assert.deepEqual(r.items.map((i) => i.exerciseId), ['overhead-press', 'triceps-pushdown', 'barbell-bench-press']); assert.equal(r.items[2].targetSets, 4);
  assert.equal(r.items.length, 3);
  a.click('edit-routine', { id: r.id }); a.change('rname', 'Push A'); a.click('r-rm', { i: '0' }); a.click('save-routine');
  r = a.stored().routines[0]; assert.equal(r.name, 'Push A'); assert.equal(r.items.length, 2); assert.equal(a.stored().routines.length, 1);
  a.click('dup-routine', { id: r.id }); assert.equal(a.stored().routines.length, 2); assert.equal(a.stored().routines[1].name, 'Push A (copy)'); assert.notEqual(a.stored().routines[1].id, r.id);
  assert.match(a.main(), /Push A \(copy\)/);
  a.click('del-routine', { id: a.stored().routines[1].id }); assert.equal(a.stored().routines.length, 2, 'delete asks first'); a.click('confirm-no'); assert.equal(a.stored().routines.length, 2);
  a.click('del-routine', { id: a.stored().routines[1].id }); a.click('confirm-yes'); assert.equal(a.stored().routines.length, 1);
  a.click('start', { id: r.id });
  const act = a.stored().active; assert.equal(act.name, 'Push A'); assert.equal(act.entries.length, 2); assert.equal(act.routineId, r.id);
  assert.match(a.main(), /Workout in progress/);
  a.click('nav', { view: 'routines' }); assert.match(a.main(), /Resume workout/);
});

test('routine reorder keeps exact order (up/down)', () => {
  const a = boot(memLocalStorage());
  a.click('nav', { view: 'routines' }); a.click('new-routine'); a.change('rname', 'R');
  ['deadlift', 'back-squat', 'plank'].forEach((id) => { a.click('pick-routine'); a.click('choose', { id }); });
  a.click('r-up', { i: '2' }); a.click('r-up', { i: '1' }); a.click('save-routine');
  assert.deepEqual(a.stored().routines[0].items.map((i) => i.exerciseId), ['plank', 'deadlift', 'back-squat']);
  a.click('edit-routine', { id: a.stored().routines[0].id }); a.click('r-down', { i: '0' }); a.click('save-routine');
  assert.deepEqual(a.stored().routines[0].items.map((i) => i.exerciseId), ['deadlift', 'plank', 'back-squat']);
});

test('PR detection: second workout shows only the records actually beaten; per-exercise page, volume tab', () => {
  const ls = memLocalStorage(), a = boot(ls);
  const lift = (kg, reps) => { startWith(a, ['back-squat']); a.change('weight', String(kg), { ei: '0', si: '0' }); a.change('reps', String(reps), { ei: '0', si: '0' }); a.done(0, 0); a.click('finish'); const m = a.main(); a.click('dismiss-summary'); a.advance(7 * 86400000); return m; };
  assert.match(lift(100, 5), /class="fx-pr"/);
  const second = lift(100, 5);
  assert.ok(!/class="fx-pr"/.test(second), 'an identical lift is not a record');
  const third = lift(110, 5); assert.match(third, /heaviest weight/); assert.match(third, /estimated 1RM/);
  const fourth = lift(100, 8); assert.match(fourth, /most reps at weight/); assert.match(fourth, /session volume/); assert.ok(!/estimated 1RM/.test(fourth)); assert.ok(!/heaviest weight/.test(fourth));
  a.click('ex-detail', { id: 'back-squat' });
  assert.match(a.main(), /<h1[^>]*>Back Squat/); assert.match(a.main(), /110 kg × 5/); assert.match(a.main(), /<svg[^>]*role="img"/); assert.match(a.main(), /Estimated 1RM over time/);
  a.click('nav', { view: 'history' }); a.click('htab', { tab: 'volume' });
  assert.match(a.main(), /Weekly volume: All muscles/); assert.match(a.main(), /<svg/); assert.match(a.main(), /<progress/);
  a.change('vmuscle', 'quads'); assert.match(a.main(), /Weekly volume: quads/);
  a.click('htab', { tab: 'workouts' });
  const weeks = [...a.main().matchAll(/<h2 id="wk-\d+">/g)].length; assert.ok(weeks >= 4, 'grouped by week, one section per week: ' + weeks);
});

test('persistence: state survives a reload; workout data is separate from blocker settings; units store kg', () => {
  const ls = memLocalStorage({ themeMode: 'dark', androidWelcomed: 'true' });
  let a = boot(ls);
  startWith(a, ['deadlift']); a.change('weight', '225', { ei: '0', si: '0' }); a.change('reps', '3', { ei: '0', si: '0' });
  a.click('nav', { view: 'settings' }); a.change('unit', 'lb'); a.change('restSeconds', '120');
  a = boot(ls);
  assert.match(a.main(), /Workout in progress/); assert.equal(a.stored().settings.unit, 'lb'); assert.equal(a.stored().settings.restSeconds, 120);
  assert.match(a.main(), /value="496\.04"/, '225 kg shown in lb');
  assert.equal(a.stored().active.entries[0].sets[0].weightKg, 225, 'stored in kg');
  a.change('weight', '225', { ei: '0', si: '1' });
  assert.ok(Math.abs(a.stored().active.entries[0].sets[1].weightKg - 102.0583) < 0.001, 'lb input converted to kg');
  assert.equal(ls.getItem('themeMode'), 'dark'); assert.equal(ls.getItem('androidWelcomed'), 'true');
  [...ls._m.keys()].filter((k) => k !== KEY && !k.startsWith('liftlog.')).forEach((k) => assert.ok(!/workout|entries/.test(ls.getItem(k)), k + ' must not carry workout data'));
});

test('corrupt storage: error screen, original bytes kept, nothing written until the user chooses; start fresh quarantines a verbatim copy', () => {
  const raw = '{"schemaVersion":1,"workouts":'; // truncated
  const ls = memLocalStorage({ [KEY]: raw });
  let a = boot(ls);
  assert.match(a.main(), /could not be read/); assert.match(a.banner(), /not valid JSON|could not be read/);
  assert.equal(ls.getItem(KEY), raw, 'untouched');
  assert.deepEqual([...ls._m.keys()], [KEY], 'no writes on a failed load');
  a.click('start', { id: '' }); assert.equal(ls.getItem(KEY), raw, 'workout controls do nothing while the store is unreadable');
  a.click('start-fresh');
  const corrupt = [...ls._m.keys()].filter((k) => k.startsWith('liftlog.corrupt.'));
  assert.equal(corrupt.length, 1); assert.equal(ls.getItem(corrupt[0]), raw, 'verbatim copy');
  assert.equal(a.stored().workouts.length, 0); assert.match(a.main(), /Start empty workout/);
  // the copy is offered for restore and brings the data back after it is repaired
  const good = JSON.stringify({ schemaVersion: 1, settings: { unit: 'kg', restSeconds: 90 }, customExercises: [], routines: [], workouts: [], active: null });
  ls.setItem(corrupt[0], good);
  a.click('nav', { view: 'settings' }); assert.match(a.settings(), /Restore/);
  a.click('restore-backup', { key: corrupt[0] }); assert.match(a.banner(), /restored/i);
  assert.ok([...ls._m.keys()].filter((k) => k.startsWith('liftlog.corrupt.')).length >= 2, 'the data replaced by a restore is kept too');
  // newer-version data is refused the same way
  a = boot(memLocalStorage({ [KEY]: '{"schemaVersion":99}' })); assert.match(a.main(), /newer version/);
});

test('storage failure is reported, not swallowed', () => {
  const ls = memLocalStorage(); const a = boot(ls);
  startWith(a, ['deadlift']);
  const orig = ls.setItem; ls.setItem = () => { const e = new Error('q'); e.name = 'QuotaExceededError'; throw e; };
  a.change('weight', '100', { ei: '0', si: '0' });
  assert.match(a.banner(), /storage is full/); assert.equal(a.els.fossBanner.attrs.role, 'alert');
  ls.setItem = orig; a.change('weight', '105', { ei: '0', si: '0' }); assert.equal(a.els.fossBanner.hidden, true);
});

test('import/export: paste import merges; replace asks first and keeps a pre-import copy', () => {
  const src = boot(memLocalStorage());
  startWith(src, ['deadlift']); src.change('weight', '100', { ei: '0', si: '0' }); src.change('reps', '5', { ei: '0', si: '0' }); src.done(0, 0); src.click('finish');
  const backup = require('../workout/lib/portability').exportJson(src.stored(), 1);
  const a = boot(memLocalStorage());
  a.els['import-text'] = { value: backup }; a.ctx.document.getElementById = ((orig) => (id) => (id === 'import-text' ? a.els['import-text'] : orig(id)))(a.ctx.document.getElementById);
  a.click('import-text'); assert.equal(a.stored().workouts.length, 1); assert.match(a.banner(), /Imported 1/);
  a.click('import-text'); assert.equal(a.stored().workouts.length, 1, 'merge is idempotent');
  a.els['import-text'].value = '{ nope'; a.click('import-text'); assert.match(a.banner(), /Import rejected/); assert.equal(a.stored().workouts.length, 1);
});

test('accessibility of rendered controls: every button, input and select has a name; touch targets and timer live-region rules', () => {
  const a = boot(memLocalStorage());
  const views = [];
  const grab = () => views.push(a.main(), a.nav(), a.settings());
  grab(); startWith(a, ['barbell-bench-press', 'plank']); a.click('link-next', { ei: '0' }); a.done(0, 0); a.done(1, 0); grab();
  a.click('pick-workout'); grab(); a.click('cancel-pick');
  a.click('nav', { view: 'routines' }); a.click('new-routine'); a.click('pick-routine'); a.click('choose', { id: 'plank' }); grab(); a.click('cancel-routine');
  a.click('nav', { view: 'history' }); grab(); a.click('htab', { tab: 'volume' }); grab(); a.click('htab', { tab: 'records' }); grab();
  a.click('nav', { view: 'exercises' }); grab(); a.click('nav', { view: 'settings' }); grab();
  views.join('\n').split(/(?=<button)/).forEach((chunk) => {
    const m = /^<button\b[^>]*>([\s\S]*?)<\/button>/.exec(chunk); if (!m) return;
    const named = /aria-label="[^"]+"/.test(chunk.slice(0, chunk.indexOf('>') + 1)) || m[1].replace(/<[^>]*>/g, '').trim();
    assert.ok(named, 'unnamed button: ' + chunk.slice(0, 120));
  });
  const all = views.join('\n');
  [...all.matchAll(/<(input|select|textarea)\b([^>]*)>/g)].forEach((m) => {
    if (/type="(hidden|radio|file)"/.test(m[2])) return;
    const at = all.indexOf(m[0]), before = all.slice(Math.max(0, at - 400), at);
    assert.ok(/aria-label="/.test(m[2]) || /<label[^>]*>(?:(?!<\/label>)[\s\S])*$/.test(before), 'unlabelled control: ' + m[0].slice(0, 100));
  });
  assert.ok(!/aria-live="assertive"/.test(all)); assert.match(a.main() + all, /role="timer" aria-live="off"/);
  assert.match(css, /\.foss-view button[^{]*\{[^}]*min-height: 48px/); assert.match(css, /#fossNav button[^{]*\{[^}]*min-height: 56px/);
  assert.match(css, /\.fx-check \{[^}]*width: 48px; height: 48px/);
  assert.match(html, /<nav id="fossNav" aria-label="Sections">/); assert.match(html, /id="fossStatus" class="sr-only" role="status" aria-live="polite"/);
});

test('shell styles use the shared design tokens, not hard-coded palette colours (themes keep working)', () => {
  const block = css.slice(css.indexOf('FossFit shell (workout tracker)'));
  assert.ok(block.length > 500);
  const hex = (block.match(/#[0-9a-fA-F]{3,6}\b/g) || []).filter((h) => !['#e5484d', '#ff8a80'].includes(h));
  assert.deepEqual(hex, [], 'only the shared error tint may be a literal colour');
  ['--accent', '--border', '--muted', '--panel-soft', '--bg', '--text'].forEach((v) => assert.ok(block.includes('var(' + v + ')'), v));
});

test('hostile text is escaped everywhere it is rendered', () => {
  const a = boot(memLocalStorage());
  a.click('nav', { view: 'exercises' });
  a.submit({ name: { value: '<img src=x onerror=alert(1)>' }, muscle: { value: 'chest' }, equipment: { value: 'other' } });
  assert.ok(!/<img src=x/.test(a.main())); assert.match(a.main(), /&lt;img/);
  startWith(a, [a.stored().customExercises[0].id]); a.change('wname', '"><script>1</script>'); a.change('enote', '<b>x</b>', { ei: '0' });
  assert.ok(!/<script>1/.test(a.main())); assert.ok(!/<b>x<\/b>/.test(a.main()));
});

test('two windows: a save in the stale window merges instead of overwriting; the other window\'s live workout is kept in a saved copy', () => {
  const ls = memLocalStorage(), A = boot(ls), B = boot(ls);
  startWith(A, ['deadlift']); A.change('weight', '100', { ei: '0', si: '0' }); A.change('reps', '5', { ei: '0', si: '0' }); A.done(0, 0); A.click('finish'); A.click('dismiss-summary');
  assert.equal(A.stored().workouts.length, 1);
  startWith(A, ['plank']);                       // A has a live workout
  const aActiveId = A.stored().active.id;
  B.click('nav', { view: 'settings' }); B.change('restSeconds', '120');   // B is stale: conflict, merged
  const st = B.stored();
  assert.equal(st.workouts.length, 1, 'A\'s finished workout survived B\'s save');
  assert.equal(st.settings.restSeconds, 120);
  assert.equal(st.active.id, aActiveId, 'A\'s live workout survived (B had none)');
  assert.match(B.banner(), /Both sets of changes were combined/);
  // both sides have a live workout: this window\'s wins, the other is kept verbatim as a saved copy
  const C = boot(ls); C.click('start', { id: '' });
  assert.notEqual(C.stored().active, null);
  A.click('discard'); A.click('confirm-yes');
  const keys = [...ls._m.keys()].filter((k) => k.startsWith('liftlog.backup.') && k.endsWith('.other-window'));
  assert.ok(keys.length >= 1);
  assert.ok(keys.some((k) => ls.getItem(k).includes(aActiveId)), 'the replaced live workout is recoverable');
});

test('storage event: reloads when idle; with a workout running it only says so and does not touch state', () => {
  const ls = memLocalStorage(), A = boot(ls), B = boot(ls);
  startWith(A, ['deadlift']); A.change('weight', '100', { ei: '0', si: '0' }); A.change('reps', '5', { ei: '0', si: '0' }); A.done(0, 0); A.click('finish');
  B.fire('storage', { key: KEY });
  assert.equal(B.ctx.FossFit.state().workouts.length, 1); assert.match(B.banner(), /updated in another window/);
  B.fire('storage', { key: 'themeMode' });
  startWith(B, ['plank']);
  const before = JSON.stringify(B.ctx.FossFit.state().active);
  B.fire('storage', { key: KEY }); assert.equal(JSON.stringify(B.ctx.FossFit.state().active), before); assert.match(B.banner(), /updated in another window/);
});

test('merge import that would exceed the record limits is refused with a reason and changes nothing', () => {
  const mk = (p, n) => Array.from({ length: n }, (_, i) => ({ id: p + i, name: 'w', startedAt: i + 1, endedAt: i + 2, entries: [] }));
  const cur = { schemaVersion: 1, settings: { unit: 'kg', restSeconds: 90 }, customExercises: [], routines: [], workouts: mk('a', 3000), active: null };
  const ls = memLocalStorage({ [KEY]: JSON.stringify(cur) });
  const a = boot(ls);
  const file = JSON.stringify({ format: 'liftlog-backup', exportedAt: 1, state: { ...cur, workouts: mk('b', 3000) } });
  a.els['import-text'] = { value: file }; const orig = a.ctx.document.getElementById; a.ctx.document.getElementById = (id) => (id === 'import-text' ? a.els['import-text'] : orig(id));
  const before = ls.getItem(KEY), keysBefore = [...ls._m.keys()].length;
  a.click('import-text');
  assert.match(a.banner(), /Import rejected: the combined data would exceed the limits/); assert.equal(ls.getItem(KEY), before); assert.equal([...ls._m.keys()].length, keysBefore);
  assert.equal(a.ctx.FossFit.state().workouts.length, 3000);
  assert.equal(boot(ls).ctx.FossFit.state().workouts.length, 3000, 'still loads');
});

test('two windows: the other window\'s saved settings are adopted when this window did not change settings, else kept in the saved copy', () => {
  // clean: A changes the rest default; B (stale) only logs a workout -> B adopts A's setting
  let ls = memLocalStorage(), A = boot(ls), B = boot(ls);
  A.click('nav', { view: 'settings' }); A.change('restSeconds', '150'); A.change('unit', 'lb');
  startWith(B, ['deadlift']);
  assert.equal(B.stored().settings.restSeconds, 150, 'the other window\'s saved change is not lost');
  assert.equal(B.stored().settings.unit, 'lb');
  assert.ok(B.stored().active, 'this window\'s workout is kept');
  assert.match(B.banner(), /Both sets of changes were combined/);
  // dirty: both change settings -> B keeps its own, A's are recoverable and the banner says so
  ls = memLocalStorage(); A = boot(ls); B = boot(ls);
  A.click('nav', { view: 'settings' }); A.change('restSeconds', '150');
  B.click('nav', { view: 'settings' }); B.change('restSeconds', '45');
  assert.equal(B.stored().settings.restSeconds, 45);
  assert.match(B.banner(), /your settings from this window were kept/);
  const copy = [...ls._m.keys()].find((k) => k.endsWith('.other-window'));
  assert.ok(copy && JSON.parse(ls.getItem(copy)).settings.restSeconds === 150, 'the other window\'s settings are in the saved copy');
  // after a merge the window is clean again: a later conflict adopts the other side
  A.change('restSeconds', '200'); startWith(B, ['plank']);
  assert.equal(B.stored().settings.restSeconds, 200);
});
