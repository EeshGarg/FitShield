'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const L = (m) => require('../workout/lib/' + m);
const units = L('units'), stats = L('stats'), timer = L('timer'), models = L('models'), ex = L('exercises'), charts = L('charts'), i18n = L('i18n');

// Seeded PRNG (mulberry32) so property tests are reproducible. No dependencies.
function prng(seed) {
  let a = seed >>> 0;
  return () => { a = (a + 0x6D2B79F5) >>> 0; let t = a; t = Math.imul(t ^ (t >>> 15), t | 1); t ^= t + Math.imul(t ^ (t >>> 7), t | 61); return ((t ^ (t >>> 14)) >>> 0) / 4294967296; };
}
const set = (w, r, o) => Object.assign({ type: 'normal', weightKg: w, reps: r, done: true }, o || {});
const wk = (id, t, entries) => ({ id, name: id, startedAt: t, endedAt: t + 1, entries });

test('units: kg<->lb round trip is stable for random values (seeded)', () => {
  const r = prng(42);
  for (let i = 0; i < 2000; i++) {
    const kg = Math.round(r() * 5000) / 10;
    const back = units.toKg(units.fromKg(kg, 'lb'), 'lb');
    assert.ok(Math.abs(back - kg) <= 0.006, kg + ' -> ' + back);
    assert.equal(units.toKg(units.fromKg(kg, 'kg'), 'kg'), Math.round(kg * 1e4) / 1e4);
  }
});
test('units: known conversions and formatting', () => {
  assert.equal(units.fromKg(100, 'lb'), 220.46);
  assert.equal(units.toKg(225, 'lb'), 102.0583);
  assert.equal(units.format(60, 'kg'), '60 kg');
  assert.equal(units.format(0.45359237, 'lb'), '1 lb');
  assert.ok(units.isUnit('kg') && units.isUnit('lb') && !units.isUnit('stone'));
});
test('units: converting twice through the cycle does not drift', () => {
  let kg = 83.3;
  for (let i = 0; i < 100; i++) kg = units.toKg(units.fromKg(kg, 'lb'), 'lb');
  assert.ok(Math.abs(kg - 83.3) < 0.01);
});

test('stats: Epley e1RM', () => {
  assert.equal(stats.epley(100, 1), 100);
  assert.equal(stats.epley(100, 30), 200);
  assert.ok(Math.abs(stats.epley(100, 5) - 116.6667) < 1e-3);
  assert.equal(stats.epley(0, 5), 0);
  assert.equal(stats.epley(100, 0), 0);
  assert.equal(stats.epley(100, 31), 0);
  assert.equal(stats.epley(-5, 5), 0);
  assert.equal(stats.epley(NaN, 5), 0);
});
test('stats: e1RM is monotonic in weight and reps (property)', () => {
  const r = prng(7);
  for (let i = 0; i < 1000; i++) {
    const w = 1 + r() * 300, n = 2 + Math.floor(r() * 28);
    assert.ok(stats.epley(w + 1, n) > stats.epley(w, n));
    assert.ok(stats.epley(w, n + 1) >= stats.epley(w, n));
  }
});
test('stats: volume ignores warm-ups, undone and empty sets', () => {
  const e = { exerciseId: 'deadlift', sets: [set(100, 5), set(60, 10, { type: 'warmup' }), set(100, 5, { done: false }), set(0, 5), set(50, 0), set(80, 3, { type: 'drop' })] };
  assert.equal(stats.entryVolume(e), 500 + 240);
  assert.equal(stats.workoutVolume({ entries: [e, e] }), (500 + 240) * 2);
  assert.equal(stats.workoutSetCount({ entries: [e] }), 5);
});
test('stats: records across workouts', () => {
  const ws = [
    wk('a', 1000, [{ exerciseId: 'back-squat', sets: [set(100, 5), set(100, 8)] }]),
    wk('b', 2000, [{ exerciseId: 'back-squat', sets: [set(120, 3), set(100, 6)] }]),
    wk('c', 3000, [{ exerciseId: 'deadlift', sets: [set(200, 1)] }])
  ];
  const r = stats.records(ws, 'back-squat');
  assert.equal(r.heaviest.weightKg, 120);
  assert.equal(r.bestE1rm.weightKg, 120); // 132 beats 126.67
  assert.equal(r.repsAtWeight['100'].reps, 8);
  assert.equal(r.bestVolume.volume, 100 * 5 + 100 * 8);
  assert.equal(stats.records(ws, 'nothing').heaviest, null);
});
test('stats: best e1RM picks the larger estimate', () => {
  const ws = [wk('a', 1, [{ exerciseId: 'x', sets: [set(100, 8), set(120, 3)] }])];
  const r = stats.records(ws, 'x');
  assert.equal(r.bestE1rm.weightKg, 120); // 132 beats 126.67
});
test('stats: detectPRs flags only genuine improvements, warm-ups excluded', () => {
  const prior = [wk('a', 1000, [{ exerciseId: 'bp', sets: [set(100, 5)] }])];
  const now = wk('b', 2000, [{ exerciseId: 'bp', sets: [set(60, 10, { type: 'warmup' }), set(100, 5), set(100, 6), set(105, 3)] }]);
  const prs = stats.detectPRs(prior, now);
  const byIdx = {}; prs.forEach((p) => { byIdx[p.setIndex] = p.kinds; });
  assert.equal(byIdx[0], undefined); // warm-up
  assert.equal(byIdx[1], undefined); // equals the old best
  assert.deepEqual(byIdx[2].sort(), ['e1rm', 'reps']);
  assert.ok(byIdx[3].includes('heaviest'));
  assert.ok(prs.some((p) => p.kinds.includes('volume')));
});
test('stats: first ever workout reports set PRs but no volume PR', () => {
  const prs = stats.detectPRs([], wk('a', 1, [{ exerciseId: 'bp', sets: [set(50, 5)] }]));
  assert.ok(prs.every((p) => !p.kinds.includes('volume')));
  assert.ok(prs.some((p) => p.kinds.includes('heaviest')));
});
test('stats: sessions and weekly summary', () => {
  const day = 86400000, base = new Date(2025, 0, 6).getTime(); // a Monday
  const ws = [wk('a', base, [{ exerciseId: 'x', sets: [set(10, 10)] }]), wk('b', base + 2 * day, [{ exerciseId: 'x', sets: [set(20, 10)] }]), wk('c', base + 8 * day, [{ exerciseId: 'x', sets: [set(30, 10)] }])];
  const s = stats.exerciseSessions(ws, 'x');
  assert.equal(s.length, 3); assert.equal(s[1].volume, 200);
  const wkly = stats.weeklySummary(ws);
  assert.equal(wkly.length, 2); assert.equal(wkly[0].workouts, 2); assert.equal(wkly[0].volume, 300); assert.equal(wkly[1].volume, 300);
});

test('timer: remaining is computed from timestamps, not ticks', () => {
  const t = timer.start(1000, 90000);
  assert.equal(timer.remainingMs(t, 1000), 90000);
  assert.equal(timer.remainingMs(t, 61000), 30000);
  assert.equal(timer.remainingMs(t, 1000 + 3600000), 0); // tab slept for an hour
  assert.ok(timer.isDone(t, 91000)); assert.ok(!timer.isDone(t, 90999));
  assert.equal(timer.remainingMs(null, 5), 0);
});
test('timer: adjust, clamp, format, stale', () => {
  let t = timer.start(0, 10000);
  assert.equal(timer.adjust(t, 15000).durationMs, 25000);
  assert.equal(timer.adjust(t, -99999).durationMs, 0);
  assert.equal(timer.start(0, 1e12).durationMs, timer.MAX_MS);
  assert.equal(timer.start(0, NaN).durationMs, 0);
  assert.equal(timer.format(90000), '1:30'); assert.equal(timer.format(1), '0:01'); assert.equal(timer.format(-5), '0:00');
  assert.ok(timer.isStale(t, 10000 + 6 * 60000)); assert.ok(!timer.isStale(t, 11000)); assert.ok(timer.isStale(null, 0));
  // survives JSON persistence (reload)
  const back = JSON.parse(JSON.stringify(t));
  assert.equal(timer.remainingMs(back, 4000), 6000);
});

test('exercises: ~60 seed exercises, unique ids, valid taxonomy, original names', () => {
  assert.ok(ex.SEED.length >= 55 && ex.SEED.length <= 70, 'count ' + ex.SEED.length);
  const ids = new Set(), names = new Set();
  ex.SEED.forEach((e) => {
    assert.match(e.id, /^[a-z0-9-]+$/); assert.ok(!ids.has(e.id)); ids.add(e.id);
    assert.ok(!names.has(e.name.toLowerCase())); names.add(e.name.toLowerCase());
    assert.ok(ex.MUSCLES.includes(e.muscle), e.id); assert.ok(ex.EQUIPMENT.includes(e.equipment), e.id);
  });
  assert.ok(Object.isFrozen(ex.SEED[0]));
});
test('exercises: search filters by name, muscle and text', () => {
  assert.ok(ex.search(ex.SEED, 'squat').length >= 4);
  assert.ok(ex.search(ex.SEED, '', 'chest').every((e) => e.muscle === 'chest'));
  assert.equal(ex.search(ex.SEED, 'zzzz').length, 0);
});

test('models: routine -> workout prefill from history, finish drops undone sets', () => {
  const st = models.emptyState();
  st.workouts.push(wk('h', 1000, [{ exerciseId: 'back-squat', sets: [set(100, 5), set(110, 3)] }]));
  const r = models.makeRoutine('  Leg   day ', [{ exerciseId: 'back-squat', targetSets: 3 }, { exerciseId: 'plank', targetSets: 2 }], 5);
  assert.equal(r.name, 'Leg day');
  st.routines.push(r);
  const a = models.startWorkout(st, r.id, 5000);
  assert.equal(a.entries.length, 2);
  assert.deepEqual(a.entries[0].sets.map((s) => s.weightKg), [100, 110, 110]);
  assert.ok(a.entries[0].sets.every((s) => s.done === false));
  a.entries[0].sets[0].done = true; a.restTimer = { entryIndex: 0, startedAt: 1, durationMs: 1 };
  const f = models.finishWorkout(a, 9000);
  assert.equal(f.entries.length, 1); assert.equal(f.entries[0].sets.length, 1); assert.equal(f.endedAt, 9000); assert.equal(f.restTimer, undefined);
  assert.equal(a.entries[0].sets.length, 3, 'input not mutated');
  assert.equal(models.finishWorkout(a, 1).endedAt, a.startedAt, 'endedAt never before start');
});
test('models: moveItem reorders and ignores out-of-range', () => {
  assert.deepEqual(models.moveItem([1, 2, 3], 0, 2), [2, 3, 1]);
  assert.deepEqual(models.moveItem([1, 2, 3], 2, 1), [1, 3, 2]);
  assert.deepEqual(models.moveItem([1, 2, 3], -1, 1), [1, 2, 3]);
  assert.deepEqual(models.moveItem([1, 2, 3], 1, 9), [1, 2, 3]);
});
test('models: custom exercise validation and unique ids', () => {
  const st = models.emptyState();
  assert.equal(models.addCustomExercise(st, '  ', 'chest', 'barbell').ok, false);
  assert.equal(models.addCustomExercise(st, 'Foo', 'nonsense', 'barbell').ok, false);
  assert.equal(models.addCustomExercise(st, 'barbell bench press', 'chest', 'barbell').ok, false);
  const a = models.addCustomExercise(st, 'Sled Push', 'quads', 'other', 1);
  assert.ok(a.ok);
  const ids = new Set(); for (let i = 0; i < 500; i++) ids.add(models.newId('x', 1));
  assert.equal(ids.size, 500);
});

test('charts: valid, escaped, accessible SVG; empty and single-point safe', () => {
  const pts = [{ x: 1, y: 100, label: 'a <b>', tick: 'Jan' }, { x: 2, y: 110, label: 'b', tick: 'Feb' }];
  const s = charts.chart(pts, { title: 'T & "q"', desc: 'D' });
  assert.match(s, /^<svg [^>]*role="img"/); assert.ok(s.includes('<title id="ct">T &amp; &quot;q&quot;</title>'));
  assert.ok(!s.includes('<b>')); assert.ok(!/NaN|Infinity/.test(s));
  assert.ok(!/NaN|Infinity/.test(charts.chart([pts[0]], {})));
  assert.ok(charts.chart([], {}).endsWith('</svg>'));
  const bars = charts.chart(pts, { bars: true });
  assert.ok(bars.includes('class="bar"')); assert.ok(!/NaN|Infinity/.test(bars));
  const flat = charts.chart([{ x: 1, y: 5, label: 'a' }, { x: 2, y: 5, label: 'b' }], {});
  assert.ok(!/NaN|Infinity/.test(flat));
});

test('i18n: lookup, params, unknown key falls back to key', () => {
  assert.equal(i18n.t('setN', { n: 3 }), 'Set 3');
  assert.equal(i18n.t('no.such.key'), 'no.such.key');
  assert.equal(i18n.t('importOk'), 'Imported {n} workouts.');
});
