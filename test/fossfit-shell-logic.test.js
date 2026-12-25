'use strict';
// Pure logic behind the FossFit shell: session (set completion, supersets, grouping), schema extensions,
// storage recovery. No DOM.
const test = require('node:test');
const assert = require('node:assert/strict');
const L = (n) => require('../workout/lib/' + n);
const models = L('models'), session = L('session'), schema = L('schema'), storage = L('storage'), migrate = L('migrate');

function state() { return models.emptyState(); }
function active(n) {
  const s = state(); const a = { id: 'w-1', name: 'W', startedAt: 1000, entries: [] };
  for (let i = 0; i < n; i++) a.entries.push({ exerciseId: ['barbell-bench-press', 'barbell-row', 'lateral-raise'][i], sets: [models.makeSet('normal', 50, 8), models.makeSet('normal', 50, 8)] });
  return { s, a };
}

test('setDone: starts rest with the exercise default else the app default; undo and zero rest start nothing', () => {
  const { s, a } = active(1);
  assert.equal(session.setDone(s, a, 0, 0, true, 5000).rest, 90); assert.equal(a.restTimer.startedAt, 5000); assert.equal(a.restTimer.entryIndex, 0);
  a.entries[0].restSeconds = 30; assert.equal(session.setDone(s, a, 0, 1, true, 6000).rest, 30); assert.equal(a.restTimer.durationMs, 30000);
  assert.equal(session.setDone(s, a, 0, 1, false, 7000).rest, null);
  a.entries[0].restSeconds = 0; a.entries[0].sets[0].done = false; delete a.restTimer; assert.equal(session.setDone(s, a, 0, 0, true, 8000).rest, null); assert.equal(a.restTimer, undefined);
  assert.deepEqual(session.setDone(s, a, 5, 5, true, 1), { rest: null, next: null });
});

test('superset rotation with 2 and 3 members', () => {
  let { s, a } = active(2); session.toggleLinkNext(a, 0);
  assert.deepEqual(session.nextAfter(a, 0, 0), { ei: 1, si: 0, rest: false });
  a.entries[0].sets[0].done = true;
  assert.deepEqual(session.nextAfter(a, 1, 0), { ei: 0, si: 1, rest: true });
  ({ s, a } = active(3)); session.toggleLinkNext(a, 0); session.toggleLinkNext(a, 1);
  assert.equal(new Set(a.entries.map((e) => e.supersetId)).size, 1);
  const order = []; let cur = { ei: 0, si: 0 };
  for (let i = 0; i < 6; i++) { order.push(cur.ei + ':' + cur.si); const r = session.setDone(s, a, cur.ei, cur.si, true, 100 * i); order[order.length - 1] += r.rest ? 'R' : ''; cur = r.next; if (!cur) break; }
  assert.deepEqual(order, ['0:0', '1:0', '2:0R', '0:1', '1:1', '2:1R']);
  assert.equal(cur, null, 'workout complete: nothing left');
});

test('linking keeps groups contiguous; unlink splits; removing a member dissolves a pair', () => {
  const { a } = active(3);
  session.toggleLinkNext(a, 1); assert.ok(a.entries[1].supersetId === a.entries[2].supersetId && !a.entries[0].supersetId);
  session.toggleLinkNext(a, 0); assert.equal(new Set(a.entries.map((e) => e.supersetId)).size, 1, 'joined into one group of three');
  session.toggleLinkNext(a, 0); assert.ok(!a.entries[0].supersetId && a.entries[1].supersetId === a.entries[2].supersetId, 'split after the first');
  session.removeEntry(a, 2); assert.ok(!a.entries[1].supersetId, 'a lone member is no longer a superset');
  assert.deepEqual(session.groupOf(a, 0), [0]);
});

test('newEntry: timed exercises get seconds from last time; others stay rep-based', () => {
  const s = state();
  assert.equal(session.newEntry(s, 'plank', 2).mode, 'time'); assert.equal(session.newEntry(s, 'deadlift', 2).mode, undefined);
  s.workouts.push({ id: 'w-0', name: 'x', startedAt: 1, endedAt: 2, entries: [{ exerciseId: 'plank', mode: 'time', sets: [{ type: 'normal', weightKg: 0, reps: 0, seconds: 45, done: true }] }] });
  assert.deepEqual(session.newEntry(s, 'plank', 2).sets.map((x) => x.seconds), [45, 45]);
});

test('finishWorkout keeps note/mode/rest/superset and drops a lone superset link', () => {
  const { a } = active(2); a.entries[0].note = 'n'; a.entries[0].mode = 'reps'; a.entries[0].restSeconds = 20; a.entries[0].supersetId = 'ss-1'; a.entries[1].supersetId = 'ss-1';
  a.entries[0].sets[0].done = true; a.restTimer = { startedAt: 1, durationMs: 1, entryIndex: 0 };
  const f = models.finishWorkout(a, 5000);
  assert.equal(f.entries.length, 1); assert.deepEqual([f.entries[0].note, f.entries[0].mode, f.entries[0].restSeconds], ['n', 'reps', 20]); assert.ok(!('supersetId' in f.entries[0]));
  assert.ok(!('restTimer' in f));
});

test('schema: new optional fields validate and bad ones are rejected; version stays 1', () => {
  assert.equal(schema.CURRENT_VERSION, 1);
  const good = () => { const s = state(); s.workouts.push({ id: 'w-1', name: 'x', startedAt: 1, endedAt: 2, note: 'hi', entries: [{ exerciseId: 'plank', mode: 'time', note: 'n', supersetId: 'ss-1', restSeconds: 30, sets: [{ type: 'normal', weightKg: 0, reps: 0, seconds: 60, done: true }] }] }); return s; };
  assert.deepEqual(schema.validateState(good()), []);
  [['mode', 'x'], ['note', 5], ['supersetId', '../x'], ['supersetId', '__proto__']].forEach(([k, v]) => { const s = good(); s.workouts[0].entries[0][k] = v; assert.ok(schema.validateState(s).length, k); });
  [-1, 1.5, 90000, 'a'].forEach((v) => { const s = good(); s.workouts[0].entries[0].sets[0].seconds = v; assert.ok(schema.validateState(s).length, String(v)); });
  const s = good(); s.workouts[0].entries[0].junk = 1; assert.ok(schema.validateState(s).length);
  assert.ok(migrate.migrate(JSON.stringify(good())).ok);
});

test('history grouping and muscle volume are correct, zero-filled and week-aligned', () => {
  const s = state(), day = 86400000, base = new Date(2026, 11, 7, 12).getTime(); // Monday
  const wk = (id, off, ex, kg, reps) => ({ id, name: id, startedAt: base + off * day, endedAt: base + off * day + 1000, entries: [{ exerciseId: ex, sets: [{ type: 'normal', weightKg: kg, reps, done: true }] }] });
  s.workouts.push(wk('w-a', 0, 'barbell-bench-press', 100, 5), wk('w-b', 2, 'barbell-bench-press', 100, 5), wk('w-c', -14, 'back-squat', 100, 10));
  const g = session.groupByWeek(s.workouts); assert.equal(g.length, 2); assert.equal(g[0].workouts.length, 2); assert.equal(g[0].volume, 1000); assert.ok(g[0].weekStart > g[1].weekStart);
  const chest = session.muscleWeekly(s.workouts, [], 'chest', 4); assert.equal(chest.length, 4); assert.equal(chest[3].kg, 1000); assert.equal(chest[2].kg, 0); assert.equal(chest[1].kg, 0);
  const quads = session.muscleWeekly(s.workouts, [], 'quads', 4); assert.deepEqual(quads.map((x) => x.kg), [0, 1000, 0, 0]);
  assert.equal(session.muscleWeekly(s.workouts, [], '', 4).reduce((n, x) => n + x.kg, 0), 2000);
  assert.deepEqual(session.muscleBreakdown(s.workouts, [], base), [{ muscle: 'chest', kg: 1000 }]);
  assert.deepEqual(session.muscleWeekly([], [], '', 4), []);
});

test('duplicateRoutine and routineFromWorkout', () => {
  const s = state(); const r = models.makeRoutine('A', [{ exerciseId: 'deadlift', targetSets: 5 }], 10); s.routines.push(r);
  const c = session.duplicateRoutine(s, r.id, 20); assert.equal(c.name, 'A (copy)'); assert.notEqual(c.id, r.id); assert.deepEqual(c.items, r.items); c.items[0].targetSets = 1; assert.equal(r.items[0].targetSets, 5);
  assert.equal(session.duplicateRoutine(s, 'nope', 1), null);
  const rf = session.routineFromWorkout({ name: 'W', entries: [{ exerciseId: 'plank', sets: [{}, {}] }] }, '', 5); assert.equal(rf.items[0].targetSets, 2);
});

test('storage: save is verified, quarantine/startFresh/restore never lose bytes, corrupt copies are pruned separately', () => {
  const a = storage.memoryAdapter({ [storage.KEY]: '{bad' }), st = storage.createStore(a, (() => { let n = 0; return () => ++n; })());
  assert.equal(st.load().ok, false); assert.equal(a.getItem(storage.KEY), '{bad');
  const f = st.startFresh(); assert.ok(f.ok); assert.equal(a.getItem(f.backupKey), '{bad'); assert.equal(JSON.parse(a.getItem(storage.KEY)).schemaVersion, 1);
  for (let i = 0; i < 8; i++) { a.setItem(storage.KEY, '{bad' + i); st.quarantine('.t'); }
  assert.ok(a.keys().filter((k) => k.startsWith(storage.CORRUPT_PREFIX)).length <= 5);
  // restore: validates, quarantines current first
  const good = JSON.stringify(models.emptyState()); a.setItem('liftlog.backup.000000000000009.v0', good); a.setItem(storage.KEY, '{"keep":"me"}');
  assert.ok(st.restore('liftlog.backup.000000000000009.v0').ok); assert.ok(a.keys().some((k) => k.includes('.pre-restore') && a.getItem(k) === '{"keep":"me"}'));
  assert.equal(st.restore('liftlog.state').ok, false, 'only backup keys are restorable');
  a.setItem('liftlog.backup.000000000000010.x', '{"nope"'); assert.equal(st.restore('liftlog.backup.000000000000010.x').ok, false);
  // a store that silently drops writes is detected
  const dropper = storage.createStore({ getItem: () => null, setItem() {}, removeItem() {}, keys: () => [] });
  assert.equal(dropper.save(models.emptyState()).ok, false);
  // startFresh refuses when the copy cannot be made
  const nobackup = storage.createStore({ getItem: () => '{bad', setItem() { throw new Error('x'); }, removeItem() {}, keys: () => [] });
  assert.equal(nobackup.startFresh().ok, false);
});
