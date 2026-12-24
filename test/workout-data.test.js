'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const L = (m) => require('../workout/lib/' + m);
const schema = L('schema'), migrate = L('migrate'), port = L('portability'), storage = L('storage'), models = L('models');

function prng(seed) {
  let a = seed >>> 0;
  return () => { a = (a + 0x6D2B79F5) >>> 0; let t = a; t = Math.imul(t ^ (t >>> 15), t | 1); t ^= t + Math.imul(t ^ (t >>> 7), t | 61); return ((t ^ (t >>> 14)) >>> 0) / 4294967296; };
}
function goodState() {
  const s = models.emptyState();
  s.customExercises.push({ id: 'c-1', name: 'Sled Push', muscle: 'quads', equipment: 'other', custom: true });
  s.routines.push({ id: 'r-1', name: 'Push', updatedAt: 5, items: [{ exerciseId: 'barbell-bench-press', targetSets: 3 }, { exerciseId: 'c-1', targetSets: 2 }] });
  s.workouts.push({ id: 'w-1', name: 'Push', routineId: 'r-1', startedAt: 1000, endedAt: 2000, entries: [{ exerciseId: 'barbell-bench-press', sets: [{ type: 'normal', weightKg: 80, reps: 5, done: true }] }] });
  return s;
}
const legacy = () => ({ unit: 'lb', workouts: [{ id: 'old1', name: 'Old', start: 1000, end: 5000, exercises: [{ exerciseId: 'deadlift', sets: [{ weight: 225, reps: 5, done: true, type: 'weird' }] }] }, { id: 'bad', start: 'x' }, 7], routines: [{ id: 'r9', name: 'R', exercises: [{ exerciseId: 'plank', sets: 2 }] }] });

test('validate: a good state passes; wrong version fails', () => {
  assert.deepEqual(schema.validateState(goodState()), []);
  const s = goodState(); s.schemaVersion = 2;
  assert.ok(schema.validateState(s).length);
});

test('migrate: nothing stored -> fresh empty state (and only then)', () => {
  const r = migrate.migrate(null);
  assert.ok(r.ok && r.fresh); assert.equal(r.state.schemaVersion, 1);
  assert.ok(migrate.migrate(undefined).ok);
});
test('migrate: v0 legacy converts lb to kg and reports dropped records', () => {
  const r = migrate.migrate(JSON.stringify(legacy()));
  assert.ok(r.ok, r.reason);
  assert.equal(r.state.settings.unit, 'lb');
  assert.ok(Math.abs(r.state.workouts[0].entries[0].sets[0].weightKg - 102.0583) < 1e-3);
  assert.equal(r.state.workouts[0].entries[0].sets[0].type, 'normal');
  assert.deepEqual(r.notes.dropped, ['workouts[1]', 'workouts[2]']);
  assert.equal(r.state.routines[0].items[0].targetSets, 2);
});
test('migrate: idempotent (migrating the result again changes nothing)', () => {
  const once = migrate.migrate(legacy());
  const twice = migrate.migrate(once.state);
  assert.ok(twice.ok); assert.deepEqual(twice.state, once.state); assert.equal(twice.notes.dropped.length, 0);
  assert.deepEqual(migrate.migrate(JSON.stringify(once.state)).state, once.state);
});
test('migrate: does not mutate or alias its input', () => {
  const g = goodState(), snap = JSON.stringify(g);
  const r = migrate.migrate(g);
  r.state.workouts[0].name = 'changed';
  assert.equal(JSON.stringify(g), snap);
});
test('migrate: malformed inputs return ok:false and never throw', () => {
  const cases = ['', '{', 'null', '[]', '"x"', '123', 'true', '{"schemaVersion":"1"}', '{"schemaVersion":-1}', '{"schemaVersion":1.5}', '{"schemaVersion":99}',
    '{"schemaVersion":1}', '{"schemaVersion":1,"settings":null,"customExercises":[],"routines":[],"workouts":[]}', [], 5, true, 'x'.repeat(9 * 1024 * 1024)];
  cases.forEach((c) => { let r; assert.doesNotThrow(() => { r = migrate.migrate(c); }); assert.equal(r.ok, false, JSON.stringify(c).slice(0, 40)); assert.ok(r.reason); });
  assert.equal(migrate.migrate('{"schemaVersion":99}').code, 'newer');
});
test('migrate: v0 with hostile contents is repaired or rejected, never throws (fuzz, seeded)', () => {
  const r = prng(1234);
  const junk = [null, undefined, 0, -1, 1e999, NaN, 'x', '', [], {}, true, { __proto__: null }, [[]], { weight: 'a' }];
  const pick = () => junk[Math.floor(r() * junk.length)];
  for (let i = 0; i < 500; i++) {
    const raw = { unit: pick(), restSeconds: pick(), workouts: [{ id: pick(), start: pick(), end: pick(), exercises: [{ exerciseId: pick(), sets: [pick(), { weight: pick(), reps: pick() }] }, pick()] }, pick()], routines: [pick(), { id: 'r', exercises: [pick()] }], customExercises: [pick()] };
    let out; assert.doesNotThrow(() => { out = migrate.migrate(raw); });
    if (out.ok) assert.deepEqual(schema.validateState(out.state), []);
  }
});

// ---- import validation ----
const wrap = (state, extra) => JSON.stringify(Object.assign({ format: 'liftlog-backup', exportedAt: 1, state }, extra));
test('import: export -> parse round trip is lossless', () => {
  const s = goodState();
  const back = port.parseImport(port.exportJson(s, 123));
  assert.ok(back.ok, back.reason); assert.deepEqual(back.state, s);
});
test('import: export never includes an in-progress workout', () => {
  const s = goodState(); s.active = { id: 'a', name: 'x', startedAt: 1, entries: [] };
  assert.equal(JSON.parse(port.exportJson(s)).state.active, null);
});
const hostile = {
  'not json': 'nope', 'array': '[]', 'null': 'null', 'wrong format': wrap(goodState(), { format: 'other' }),
  'extra top key': wrap(goodState(), { evil: 1 }),
  'newer schema': wrap(Object.assign(goodState(), { schemaVersion: 2 })),
  'proto key': '{"format":"liftlog-backup","exportedAt":1,"state":{"__proto__":{"x":1},"schemaVersion":1}}',
  'unknown exercise': (() => { const s = goodState(); s.workouts[0].entries[0].exerciseId = 'nope'; return wrap(s); })(),
  'negative weight': (() => { const s = goodState(); s.workouts[0].entries[0].sets[0].weightKg = -1; return wrap(s); })(),
  'huge weight': (() => { const s = goodState(); s.workouts[0].entries[0].sets[0].weightKg = 1e9; return wrap(s); })(),
  'fractional reps': (() => { const s = goodState(); s.workouts[0].entries[0].sets[0].reps = 1.5; return wrap(s); })(),
  'string weight': (() => { const s = goodState(); s.workouts[0].entries[0].sets[0].weightKg = '80'; return wrap(s); })(),
  'bad set type': (() => { const s = goodState(); s.workouts[0].entries[0].sets[0].type = 'x'; return wrap(s); })(),
  'end before start': (() => { const s = goodState(); s.workouts[0].endedAt = 1; return wrap(s); })(),
  'duplicate workout id': (() => { const s = goodState(); s.workouts.push(JSON.parse(JSON.stringify(s.workouts[0]))); return wrap(s); })(),
  'custom id shadows seed': (() => { const s = goodState(); s.customExercises[0].id = 'deadlift'; return wrap(s); })(),
  'unknown field': (() => { const s = goodState(); s.workouts[0].evil = '<script>'; return wrap(s); })(),
  'html id': (() => { const s = goodState(); s.workouts[0].id = '<img src=x>'; return wrap(s); })(),
  'active included': (() => { const s = goodState(); s.active = { id: 'a', name: 'x', startedAt: 1, entries: [] }; return wrap(s); })(),
  'routine target 0': (() => { const s = goodState(); s.routines[0].items[0].targetSets = 0; return wrap(s); })(),
  'too large': 'x'.repeat(9 * 1024 * 1024)
};
Object.keys(hostile).forEach((name) => {
  test('import rejects with a reason: ' + name, () => {
    const r = port.parseImport(hostile[name]);
    assert.equal(r.ok, false); assert.ok(typeof r.reason === 'string' && r.reason.length > 0);
  });
});
test('import: non-string input rejected', () => {
  [null, undefined, 5, {}, []].forEach((v) => assert.equal(port.parseImport(v).ok, false));
});
test('import: random single-field corruption of a valid file is always rejected or still valid (property, seeded)', () => {
  const r = prng(99), base = JSON.parse(wrap(goodState()));
  const bad = [null, -1, 1e999, 'x', [], {}, true, 1.5, 'x'.repeat(300), NaN];
  const paths = [['state', 'settings', 'unit'], ['state', 'settings', 'restSeconds'], ['state', 'workouts', 0, 'startedAt'], ['state', 'workouts', 0, 'entries', 0, 'sets', 0, 'reps'], ['state', 'workouts', 0, 'entries', 0, 'sets', 0, 'weightKg'], ['state', 'workouts', 0, 'entries', 0, 'sets', 0, 'done'], ['state', 'routines', 0, 'items', 0, 'targetSets'], ['state', 'customExercises', 0, 'muscle'], ['state', 'workouts', 0, 'name'], ['exportedAt']];
  for (let i = 0; i < 1000; i++) {
    const o = JSON.parse(JSON.stringify(base)); const p = paths[Math.floor(r() * paths.length)];
    let t = o; for (let k = 0; k < p.length - 1; k++) t = t[p[k]];
    t[p[p.length - 1]] = bad[Math.floor(r() * bad.length)];
    let res; assert.doesNotThrow(() => { res = port.parseImport(JSON.stringify(o)); });
    if (res.ok) assert.deepEqual(schema.validateState(res.state), [], 'accepted state must be valid: ' + p.join('.'));
    else assert.ok(res.reason);
  }
});
test('import: random byte soup never throws', () => {
  const r = prng(5);
  for (let i = 0; i < 300; i++) {
    let s = ''; const n = Math.floor(r() * 80); for (let j = 0; j < n; j++) s += String.fromCharCode(Math.floor(r() * 128));
    assert.doesNotThrow(() => port.parseImport(s));
    assert.equal(port.parseImport(s).ok, false);
  }
});
test('import: merge adds only new ids; replace keeps the active workout', () => {
  const cur = goodState(); cur.active = { id: 'act', name: 'x', startedAt: 9, entries: [] };
  const imp = goodState(); imp.workouts.push({ id: 'w-2', name: 'N', startedAt: 3000, endedAt: 4000, entries: [] });
  const m = port.applyImport(cur, imp, 'merge');
  assert.equal(m.added, 1); assert.equal(m.state.workouts.length, 2); assert.equal(m.state.routines.length, 1);
  assert.equal(m.state.active.id, 'act');
  const rep = port.applyImport(cur, imp, 'replace');
  assert.equal(rep.state.workouts.length, 2); assert.equal(rep.state.active.id, 'act');
  assert.equal(cur.workouts.length, 1, 'current not mutated');
});

test('csv: header, rows, escaping and formula-injection guard', () => {
  const s = goodState(); s.workouts[0].name = '=HYPERLINK("x"),a\nb';
  const csv = port.exportCsv(s).split('\r\n');
  assert.equal(csv[0], 'date,workout,exercise,set_number,set_type,weight_kg,reps,done');
  assert.ok(csv[1].includes('"\'=HYPERLINK(""x""),a'));
  const plain = port.exportCsv(goodState()).split('\r\n')[1];
  assert.ok(plain.endsWith('Barbell Bench Press,1,normal,80,5,true'));
  assert.equal(port.csvCell(-5), '-5', 'numbers are not prefixed');
  assert.equal(port.csvCell('-5'), "'-5");
});

// ---- storage ----
test('storage: fresh load, save, reload', () => {
  const a = storage.memoryAdapter(), st = storage.createStore(a);
  const l = st.load(); assert.ok(l.ok && !l.migrated);
  assert.ok(st.save(goodState()).ok);
  assert.deepEqual(storage.createStore(a).load().state, goodState());
});
test('storage: active workout survives a reload', () => {
  const a = storage.memoryAdapter(), st = storage.createStore(a), s = goodState();
  s.active = { id: 'act', name: 'W', startedAt: 5, entries: [{ exerciseId: 'plank', sets: [{ type: 'normal', weightKg: 0, reps: 30, done: false }] }], restTimer: { entryIndex: 0, startedAt: 10, durationMs: 90000 } };
  st.save(s);
  assert.deepEqual(storage.createStore(a).load().state.active, s.active);
});
test('storage: v0 data is backed up verbatim before migration', () => {
  const raw = JSON.stringify(legacy()), a = storage.memoryAdapter({ [storage.KEY]: raw });
  const l = storage.createStore(a, () => 5).load();
  assert.ok(l.ok && l.migrated); assert.equal(l.dropped.length, 2);
  const bk = a.keys().filter((k) => k.startsWith(storage.BACKUP_PREFIX));
  assert.equal(bk.length, 1); assert.equal(a.getItem(bk[0]), raw);
  assert.equal(JSON.parse(a.getItem(storage.KEY)).schemaVersion, 1);
  assert.equal(storage.createStore(a).load().migrated, false, 'second load is a no-op');
});
test('storage: corrupt data is NOT reset; bytes stay untouched', () => {
  ['{ broken', '{"schemaVersion":99}', '[]', '{"schemaVersion":1,"workouts":"x"}'].forEach((raw) => {
    const a = storage.memoryAdapter({ [storage.KEY]: raw });
    const l = storage.createStore(a).load();
    assert.equal(l.ok, false); assert.ok(l.reason);
    assert.equal(a.getItem(storage.KEY), raw);
    assert.deepEqual(a.keys(), [storage.KEY]);
  });
});
test('storage: backup failure blocks migration; write failure is reported', () => {
  const raw = JSON.stringify(legacy());
  const m = storage.memoryAdapter({ [storage.KEY]: raw });
  const failing = Object.assign({}, m, { setItem() { throw new Error('quota'); } });
  const l = storage.createStore(failing).load();
  assert.equal(l.ok, false); assert.equal(m.getItem(storage.KEY), raw);
  const q = storage.createStore({ getItem: () => null, setItem() { const e = new Error('q'); e.name = 'QuotaExceededError'; throw e; }, removeItem() {}, keys: () => [] });
  assert.deepEqual(q.save(goodState()), { ok: false, reason: 'storage is full' });
  const th = storage.createStore({ getItem() { throw new Error('denied'); }, setItem() {}, removeItem() {}, keys: () => [] });
  assert.equal(th.load().ok, false);
});
test('storage: only the newest 3 backups are kept; snapshot copies current bytes', () => {
  const a = storage.memoryAdapter(); let t = 0; const st = storage.createStore(a, () => ++t);
  st.save(goodState());
  for (let i = 0; i < 6; i++) assert.ok(st.snapshot('.t'));
  assert.equal(a.keys().filter((k) => k.startsWith(storage.BACKUP_PREFIX)).length, 3);
  assert.equal(a.getItem(a.keys().find((k) => k.startsWith(storage.BACKUP_PREFIX))), a.getItem(storage.KEY));
});
