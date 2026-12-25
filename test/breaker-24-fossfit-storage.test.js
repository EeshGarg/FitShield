"use strict";
/**
 * Breaker round 24, part B: FossFit (workout/**) storage, import/export, PRs, supersets, units, clocks.
 * Pure logic against workout/lib/*.js with an in-memory localStorage-shaped adapter (no DOM, no browser).
 *
 * `todo` tests are confirmed defects: they run and are reported without failing the suite.
 * When the owning lane fixes one, drop the todo option.
 */
const test = require("node:test");
const assert = require("node:assert/strict");
const { spawnSync } = require("node:child_process");
const path = require("node:path");
const L = (m) => require("../workout/lib/" + m);
const schema = L("schema"), migrate = L("migrate"), port = L("portability"), storage = L("storage"),
  models = L("models"), stats = L("stats"), units = L("units"), session = L("session"), timer = L("timer");

const SEED = Number(process.env.BREAKER_SEED || 24024);
function prng(seed) { let s = seed >>> 0; return () => { s = (s * 1664525 + 1013904223) >>> 0; return s / 4294967296; }; }

const set = (type, weightKg, reps, done = true) => ({ type, weightKg, reps, done });
const wk = (id, startedAt, entries) => ({ id, name: "W " + id, startedAt, endedAt: startedAt + 1000, entries });
function good() {
  const s = models.emptyState();
  s.customExercises.push({ id: "c-1", name: "Sled Push", muscle: "quads", equipment: "other", custom: true });
  s.workouts.push(wk("w-1", 1000, [{ exerciseId: "barbell-bench-press", sets: [set("normal", 100, 5)] }]));
  return s;
}
const v0 = () => ({ unit: "lb", workouts: [{ id: "old1", name: "Old", start: 1000, end: 5000, exercises: [{ exerciseId: "deadlift", sets: [{ weight: 225, reps: 5, done: true }] }] }] });
const wrap = (state) => JSON.stringify({ format: "liftlog-backup", exportedAt: 1, state });

/** localStorage-shaped adapter whose failures are scripted. */
function flaky(initial, opts = {}) {
  const m = new Map(Object.entries(initial || {}));
  const a = {
    m,
    getItem: (k) => { if (opts.getThrows) throw new Error("denied"); return m.has(k) ? m.get(k) : null; },
    setItem: (k, v) => {
      if (opts.setThrows && opts.setThrows(k, v)) { const e = new Error("full"); e.name = "QuotaExceededError"; throw e; }
      if (opts.dropWrites) return;
      m.set(k, String(v));
    },
    removeItem: (k) => { m.delete(k); },
    keys: () => [...m.keys()]
  };
  return a;
}

// ---------- quota, silent drops, unreadable data ----------

test("quota exceeded mid-save reports storage is full and leaves the previous bytes intact", () => {
  const before = JSON.stringify(good());
  const ad = flaky({ [storage.KEY]: before }, { setThrows: (k) => k === storage.KEY });
  const r = storage.createStore(ad).save(models.emptyState());
  assert.equal(r.ok, false);
  assert.match(r.reason, /full/);
  assert.equal(ad.m.get(storage.KEY), before);
});

test("a storage that silently drops writes is detected, not assumed saved", () => {
  const ad = flaky({}, { dropWrites: true });
  assert.equal(storage.createStore(ad).save(good()).ok, false);
});

test("a throwing getItem reports a read failure and writes nothing", () => {
  const ad = flaky({ [storage.KEY]: "{}" }, { getThrows: true });
  const r = storage.createStore(ad).load();
  assert.equal(r.ok, false);
  assert.equal(r.code, "read");
});

test("unreadable stored data is never overwritten by load: corrupt, future, odd versions, wrong shapes", () => {
  const cases = {
    truncated: JSON.stringify(good()).slice(0, 40),
    empty: "",
    bom: "\uFEFF" + JSON.stringify(good()),
    array: "[]",
    scalar: "7",
    nullText: "null",
    future: JSON.stringify({ ...good(), schemaVersion: 2 }),
    futureHuge: JSON.stringify({ ...good(), schemaVersion: 1e9 }),
    negative: JSON.stringify({ ...good(), schemaVersion: -1 }),
    fractional: JSON.stringify({ ...good(), schemaVersion: 0.5 }),
    stringVersion: JSON.stringify({ ...good(), schemaVersion: "1" }),
    nullVersion: JSON.stringify({ ...good(), schemaVersion: null }),
    oversized: " ".repeat(schema.LIMITS.maxJsonBytes + 1),
    badId: JSON.stringify({ ...good(), workouts: [{ ...good().workouts[0], id: "../x" }] })
  };
  for (const [name, raw] of Object.entries(cases)) {
    const ad = flaky({ [storage.KEY]: raw });
    const r = storage.createStore(ad).load();
    assert.equal(r.ok, false, name);
    assert.equal(ad.m.get(storage.KEY), raw, name + ": bytes changed");
    assert.equal(ad.keys().length, 1, name + ": load wrote extra keys");
  }
  assert.equal(storage.createStore(flaky({ [storage.KEY]: cases.future })).load().code, "newer");
});

test("migration refuses to overwrite when the verbatim backup cannot be written", () => {
  const raw = JSON.stringify(v0());
  const ad = flaky({ [storage.KEY]: raw }, { setThrows: (k) => k.startsWith(storage.BACKUP_PREFIX) });
  const r = storage.createStore(ad).load();
  assert.equal(r.ok, false);
  assert.equal(r.code, "backup");
  assert.equal(ad.m.get(storage.KEY), raw);
});

test("migration keeps the backup when the migrated write fails", () => {
  const raw = JSON.stringify(v0());
  const ad = flaky({ [storage.KEY]: raw }, { setThrows: (k) => k === storage.KEY });
  const r = storage.createStore(ad).load();
  assert.equal(r.code, "write");
  assert.equal(ad.m.get(storage.KEY), raw);
  assert.ok(ad.keys().some((k) => k.startsWith(storage.BACKUP_PREFIX)));
});

test("migration is idempotent: a second load does not migrate or write again", () => {
  const ad = flaky({ [storage.KEY]: JSON.stringify(v0()) });
  const st = storage.createStore(ad, () => 5000);
  const a = st.load(), after = ad.m.get(storage.KEY);
  const b = st.load();
  assert.equal(a.migrated, true);
  assert.equal(b.migrated, false);
  assert.equal(ad.m.get(storage.KEY), after);
  assert.deepEqual(b.state, a.state);
});

test("startFresh and restore quarantine the current bytes first; a failed quarantine changes nothing", () => {
  const raw = "{not json";
  const ad = flaky({ [storage.KEY]: raw }, { setThrows: (k) => k.startsWith(storage.CORRUPT_PREFIX) });
  const r = storage.createStore(ad).startFresh();
  assert.equal(r.ok, false);
  assert.equal(ad.m.get(storage.KEY), raw);
  const ok = flaky({ [storage.KEY]: raw });
  const f = storage.createStore(ok).startFresh();
  assert.equal(f.ok, true);
  assert.equal(ok.m.get(f.backupKey), raw);
});

test("a v0 file with a hostile payload migrates only whitelisted fields", () => {
  const evil = JSON.parse('{"unit":"lb","__proto__":{"polluted":1},"constructor":{"prototype":{"polluted":2}},"workouts":[{"id":"o1","name":"=cmd","start":1,"end":2,"__proto__":{"x":1},"exercises":[{"exerciseId":"deadlift","sets":[{"weight":1e308,"reps":1e308,"done":true,"type":"__proto__"}]}]}]}');
  const r = migrate.migrate(evil);
  assert.equal(r.ok, true);
  assert.equal({}.polluted, undefined);
  assert.deepEqual(schema.validateState(r.state), []);
  assert.equal(r.state.workouts[0].entries[0].sets[0].weightKg, 2000);
  assert.equal(r.state.workouts[0].entries[0].sets[0].reps, 1000);
  assert.equal(r.state.workouts[0].entries[0].sets[0].type, "normal");
});

// ---------- hostile imports ----------

test("hostile JSON imports are rejected with a reason and never throw", () => {
  const base = () => JSON.parse(wrap(good()));
  const withSet = (fn) => { const o = base(); fn(o.state.workouts[0].entries[0].sets[0]); return JSON.stringify(o); };
  const cases = {
    negativeWeight: withSet((s) => { s.weightKg = -1; }),
    hugeWeight: withSet((s) => { s.weightKg = 2001; }),
    infiniteWeight: withSet((s) => { s.weightKg = 1e999; }).replace("1e999", "1e999"),
    stringWeight: withSet((s) => { s.weightKg = "100"; }),
    nullWeight: withSet((s) => { s.weightKg = null; }),
    negativeReps: withSet((s) => { s.reps = -1; }),
    floatReps: withSet((s) => { s.reps = 5.5; }),
    hugeReps: withSet((s) => { s.reps = 1001; }),
    unknownSetKey: withSet((s) => { s.extra = 1; }),
    badType: withSet((s) => { s.type = "constructor"; }),
    notBool: withSet((s) => { s.done = 1; }),
    protoInSet: JSON.stringify(base()).replace('"done":true', '"done":true,"__proto__":{"a":1}').replace(/"done":true,"__proto__"/, '"done":true,"__proto__"'),
    ctorTop: '{"format":"liftlog-backup","exportedAt":1,"state":' + JSON.stringify(good()).replace("{", '{"constructor":{"prototype":{"p":1}},') + "}",
    extraTop: JSON.stringify({ ...base(), extra: 1 }),
    nanExported: JSON.stringify({ ...base(), exportedAt: "NaN" }),
    activeWorkout: JSON.stringify({ ...base(), state: { ...good(), active: wk("a", 1, []) } }),
    deepBomb: "[".repeat(500000) + "]".repeat(500000),
    notText: null,
    array: "[]",
    empty: ""
  };
  const rawInfinite = wrap(good()).replace('"weightKg":100', '"weightKg":1e999');
  for (const [name, text] of Object.entries(cases)) {
    let r;
    assert.doesNotThrow(() => { r = port.parseImport(text); }, name);
    assert.equal(r.ok, false, name);
    assert.equal(typeof r.reason, "string", name);
  }
  assert.equal(port.parseImport(rawInfinite).ok, false, "1e999 parses to Infinity");
  assert.equal({}.polluted, undefined);
});

test("a prototype key anywhere inside an import is rejected, including inside a record", () => {
  for (const key of ["__proto__", "constructor", "prototype"]) {
    const text = wrap(good()).replace('"name":"W w-1"', '"name":"W w-1","' + key + '":{"a":1}');
    const r = port.parseImport(text);
    assert.equal(r.ok, false, key);
  }
});

test("seeded fuzz: mutating a valid export never throws and never yields an invalid state", () => {
  const rnd = prng(SEED);
  const text = port.exportJson(good(), 1);
  const junk = [null, true, -1, 0.5, "", "x", [], {}, 1e21, "__proto__", 2 ** 53, -0];
  for (let i = 0; i < 300; i += 1) {
    const obj = JSON.parse(text);
    const nodes = [];
    (function walk(o) { if (o && typeof o === "object") { nodes.push(o); Object.keys(o).forEach((k) => walk(o[k])); } })(obj);
    const n = nodes[Math.floor(rnd() * nodes.length)], keys = Object.keys(n);
    if (!keys.length) continue;
    const k = keys[Math.floor(rnd() * keys.length)];
    if (rnd() < 0.2) delete n[k]; else n[k] = junk[Math.floor(rnd() * junk.length)];
    let r;
    assert.doesNotThrow(() => { r = port.parseImport(JSON.stringify(obj)); }, "seed " + SEED + " iteration " + i);
    if (r.ok) assert.deepEqual(schema.validateState(r.state), [], "seed " + SEED + " iteration " + i);
  }
});

test("a valid import is idempotent: merging the same file twice adds nothing the second time", () => {
  const imported = port.parseImport(port.exportJson(good(), 1)).state;
  const cur = models.emptyState();
  const first = port.applyImport(cur, imported, "merge");
  const second = port.applyImport(first.state, imported, "merge");
  assert.equal(first.added, 1);
  assert.equal(second.added, 0);
  assert.deepEqual(second.state, first.state);
  assert.equal(imported.workouts.length, 1, "import input not mutated");
});

test("replace keeps the live workout; a backup never carries one", () => {
  const cur = good(); cur.active = wk("live", 5, []); delete cur.active.endedAt;
  const out = port.applyImport(cur, models.emptyState(), "replace");
  assert.equal(out.state.active.id, "live");
  assert.equal(JSON.parse(port.exportJson(cur, 1)).state.active, null);
});

test("a state with a record per seat of the limits still validates and round-trips (boundaries)", () => {
  const s = models.emptyState();
  s.workouts.push(wk("w-max", 1, [{ exerciseId: "plank", sets: Array.from({ length: schema.LIMITS.sets }, () => set("normal", 2000, 1000)) }]));
  s.workouts[0].name = "n".repeat(schema.LIMITS.str);
  assert.deepEqual(schema.validateState(s), []);
  assert.equal(port.parseImport(port.exportJson(s, 1)).ok, true);
  s.workouts[0].entries[0].sets.push(set("normal", 1, 1));
  assert.ok(schema.validateState(s).length);
});

test("validating 100k sets finishes quickly (no quadratic behaviour)", () => {
  const s = models.emptyState();
  for (let i = 0; i < 5000; i += 1) s.workouts.push(wk("w" + i, i, [{ exerciseId: "plank", sets: Array.from({ length: 20 }, () => set("normal", 50, 5)) }]));
  const t = Date.now();
  assert.deepEqual(schema.validateState(s), []);
  assert.ok(Date.now() - t < 3000, "validateState took " + (Date.now() - t) + " ms");
  assert.ok(schema.validateState({ ...s, workouts: s.workouts.concat([wk("extra", 1, [])]) }).length, "5001 workouts rejected");
});

test("a large valid history can be exported and re-imported (export must stay under the import size cap)", { todo: "breaker-24: workout/lib/portability.js:13 exportJson pretty-prints with 2-space indent; a valid 100k-set state is ~5.6 MB compact (loadable) but ~16.7 MB exported, over LIMITS.maxJsonBytes (schema.js:12, 8 MB), so parseImport rejects the user's own backup with 'file is too large'. Export compact, or measure the cap against the compact form" }, () => {
  const s = models.emptyState();
  for (let i = 0; i < 5000; i += 1) s.workouts.push(wk("w" + i, i, [{ exerciseId: "plank", sets: Array.from({ length: 20 }, () => set("normal", 50, 5)) }]));
  assert.ok(JSON.stringify(s).length < schema.LIMITS.maxJsonBytes);
  assert.equal(port.parseImport(port.exportJson(s, 1)).ok, true);
});

test("merging an import cannot push the stored state past the load limits", { todo: "breaker-24: workout/lib/portability.js:36-46 applyImport(merge) re-validates nothing and fossfit.js:402-403 saves the result; two 3000-workout histories merge to 6000 > LIMITS.workouts (5000), save() succeeds, and the next load() fails 'workouts has too many records', locking the user out of all their history until restore. Check validateState on the merged state and refuse the import with a reason" }, () => {
  const mk = (p, n) => Array.from({ length: n }, (_, i) => wk(p + i, i, []));
  const a = models.emptyState(), b = models.emptyState();
  a.workouts = mk("a", 3000); b.workouts = mk("b", 3000);
  const merged = port.applyImport(a, b, "merge").state;
  assert.deepEqual(schema.validateState(merged), []);
});

// ---------- two tabs, clocks ----------

test("two tabs sharing one store: the later save must not silently discard the other tab's workout", { todo: "breaker-24: workout/lib/storage.js:48-55 save() is a blind whole-state overwrite and workout/fossfit.js registers no 'storage' event listener, so each tab keeps its boot-time copy; tab B changing the rest default overwrites tab A's just-finished workout with no warning. Add a revision counter or reload-on-storage-event and refuse to save over a newer revision" }, () => {
  const ad = storage.memoryAdapter();
  const A = storage.createStore(ad), B = storage.createStore(ad);
  A.save(models.emptyState());
  const sa = A.load().state, sb = B.load().state;
  sa.workouts.push(wk("from-a", 1, [{ exerciseId: "plank", sets: [set("normal", 10, 10)] }]));
  assert.equal(A.save(sa).ok, true);
  sb.settings.restSeconds = 120;
  B.save(sb);
  const final = A.load().state;
  assert.ok(final.workouts.some((w) => w.id === "from-a"), "tab A's workout was lost");
});

test("a rest timer never shows more than its own duration after the clock is set back", { todo: "breaker-24: workout/lib/timer.js:14 remainingMs = endsAt - now with no upper clamp; set the clock back an hour mid-rest and a 90 s rest displays 61:30, and isStale (timer.js:21) keeps it because now - endsAt is negative. Clamp remaining to durationMs and treat a start in the future as stale" }, () => {
  const t = timer.start(1_000_000, 90_000);
  assert.ok(timer.remainingMs(t, 1_000_000 - 3_600_000) <= 90_000);
});

test("a clock set back mid-workout still finishes into a valid, importable workout", () => {
  const a = { id: "x", name: "W", startedAt: 5_000_000, entries: [{ exerciseId: "plank", sets: [set("normal", 0, 0, true)] }] };
  const fin = models.finishWorkout(a, 1_000);
  assert.equal(fin.endedAt, fin.startedAt);
  const s = models.emptyState(); s.workouts.push(fin);
  assert.deepEqual(schema.validateState(s), []);
  assert.equal(timer.format(-5), "0:00");
  assert.equal(timer.remainingMs(null, 5), 0);
  assert.equal(timer.clampMs(NaN), 0);
  assert.equal(timer.start(0, 1e12).durationMs, timer.MAX_MS);
});

test("backups taken under a clock set back are not the first thing pruned", { todo: "breaker-24: workout/lib/storage.js:26-31 backup() names keys by clock() and pruneBackups sorts by name, dropping the lowest first; when the clock reads earlier than the three kept backups, the backup just written is the one deleted while backup() still returns true, so load() overwrites the stored data with no verbatim copy left. Reproduced: 3 backups stamped in the future, clock earlier, v0 migrate -> 0 '.v0' backups remain. Prune by write order (a counter) or verify the key still exists before returning true" }, () => {
  const ad = storage.memoryAdapter();
  for (const t of [5e12, 5e12 + 1, 5e12 + 2]) ad.setItem(storage.BACKUP_PREFIX + String(t).padStart(15, "0") + ".x", "{}");
  ad.setItem(storage.KEY, JSON.stringify(v0()));
  const r = storage.createStore(ad, () => 1e12).load();
  assert.equal(r.migrated, true);
  assert.ok(ad.keys().some((k) => k.endsWith(".v0")), "the verbatim pre-migration copy is gone");
});

test("week grouping and rest timers are exact across DST in several zones", () => {
  const code = `
    const L = (m) => require(${JSON.stringify(path.join(__dirname, "..", "workout", "lib"))} + "/" + m);
    const stats = L("stats"), session = L("session"), timer = L("timer");
    const out = [];
    const days = [new Date(2026, 2, 8, 23, 30), new Date(2026, 2, 9, 0, 30), new Date(2026, 10, 1, 0, 30), new Date(2026, 10, 1, 23, 59), new Date(2026, 10, 2, 0, 1), new Date(2026, 2, 29, 1, 30), new Date(2026, 2, 29, 12)];
    for (const d of days) {
      const k = new Date(stats.weekStart(d.getTime()));
      out.push(k.getDay() === 1 && k.getHours() === 0 && k.getMinutes() === 0 && k.getTime() <= d.getTime() && d.getTime() - k.getTime() < 7 * 86400000 + 3600000);
    }
    const mk = (id, t) => ({ id, name: "w", startedAt: t, endedAt: t + 1, entries: [{ exerciseId: "plank", sets: [{ type: "normal", weightKg: 1, reps: 1, done: true }] }] });
    const g = session.groupByWeek([mk("a", days[0].getTime()), mk("b", days[1].getTime())]);
    out.push(g.length === 2);
    const weeks = session.muscleWeekly([mk("c", new Date(2026, 10, 9, 12).getTime())], [], "core", 12);
    out.push(new Set(weeks.map((w) => w.weekStart)).size === 12 && weeks.every((w) => new Date(w.weekStart).getDay() === 1 && new Date(w.weekStart).getHours() === 0));
    const t = timer.start(new Date(2026, 2, 8, 1, 59, 30).getTime(), 90000);
    out.push(timer.remainingMs(t, t.startedAt + 90000) === 0 && timer.remainingMs(t, t.startedAt + 1) === 89999);
    console.log(JSON.stringify(out));
  `;
  for (const tz of ["America/Detroit", "Australia/Lord_Howe"]) {
    const r = spawnSync(process.execPath, ["-e", code], { env: { ...process.env, TZ: tz }, encoding: "utf8" });
    assert.equal(r.status, 0, tz + ": " + r.stderr);
    const flags = JSON.parse(r.stdout.trim());
    assert.ok(flags.every(Boolean), tz + " -> " + r.stdout.trim());
  }
});

// ---------- PRs, supersets, deletion, units, CSV ----------

test("warm-up, undone, zero-weight and zero-rep sets never create records, volume or PRs", () => {
  const prior = [wk("p", 1, [{ exerciseId: "barbell-bench-press", sets: [set("normal", 80, 5)] }])];
  const today = wk("t", 2, [{ exerciseId: "barbell-bench-press", sets: [set("warmup", 200, 10), set("normal", 300, 5, false), set("normal", 0, 5), set("normal", 90, 0), set("normal", 80, 5)] }]);
  assert.deepEqual(stats.detectPRs(prior, today), []);
  assert.equal(stats.workoutVolume(today), 400);
  const rec = stats.records([today], "barbell-bench-press");
  assert.equal(rec.heaviest.weightKg, 80);
  assert.equal(stats.exerciseSessions([today], "barbell-bench-press")[0].topWeight, 80);
  const real = wk("r", 3, [{ exerciseId: "barbell-bench-press", sets: [set("normal", 85, 5)] }]);
  assert.ok(stats.detectPRs(prior, real).some((p) => p.kinds.includes("heaviest")));
  assert.equal(stats.epley(100, 31), 0);
  assert.equal(stats.epley(NaN, 5), 0);
  assert.equal(stats.epley(100, 1), 100);
});

test("the first-ever workout for an exercise reports weight records but no volume PR", () => {
  const t = wk("t", 2, [{ exerciseId: "plank", sets: [set("normal", 10, 10)] }]);
  const prs = stats.detectPRs([], t);
  assert.ok(prs.length === 1 && !prs[0].kinds.includes("volume"));
});

test("a prefilled set copied from a warm-up is a normal set and cannot become a PR by itself", () => {
  const s = models.emptyState();
  s.workouts.push(wk("h", 1, [{ exerciseId: "barbell-bench-press", sets: [set("warmup", 40, 10), set("normal", 100, 5)] }]));
  const e = models.entryFromHistory(s, "barbell-bench-press", 2);
  assert.equal(e.sets[0].type, "normal");
  e.sets.forEach((x) => { x.done = true; });
  const fin = models.finishWorkout({ id: "n", name: "n", startedAt: 5, entries: [e] }, 9);
  assert.deepEqual(stats.detectPRs(s.workouts, fin).filter((p) => p.kinds.includes("heaviest")), []);
});

test("superset: removing members keeps groups contiguous, drops singletons and the stale rest timer", () => {
  const a = { entries: [{ exerciseId: "plank", sets: [] }, { exerciseId: "deadlift", sets: [] }, { exerciseId: "burpee", sets: [] }], restTimer: { startedAt: 1, durationMs: 1, entryIndex: 2 } };
  session.toggleLinkNext(a, 0); session.toggleLinkNext(a, 1);
  assert.equal(new Set(a.entries.map((e) => e.supersetId)).size, 1);
  session.removeEntry(a, 1);
  assert.equal(a.restTimer, undefined);
  assert.equal(a.entries.length, 2);
  assert.ok(a.entries[0].supersetId && a.entries[0].supersetId === a.entries[1].supersetId);
  session.removeEntry(a, 0);
  assert.equal(a.entries[0].supersetId, undefined, "singleton link removed");
  assert.deepEqual(session.toggleLinkNext(a, 0), a, "no neighbour: no-op");
  assert.equal(session.setDone({ settings: { restSeconds: 90 } }, a, 5, 0, true, 1).next, null, "out-of-range set is a no-op");
});

test("superset rotation after a member is removed mid-round never points at a missing entry", () => {
  const rnd = prng(SEED);
  for (let i = 0; i < 200; i += 1) {
    const n = 2 + Math.floor(rnd() * 3);
    const a = { entries: Array.from({ length: n }, () => ({ exerciseId: "plank", sets: Array.from({ length: 1 + Math.floor(rnd() * 3) }, () => set("normal", 1, 1, rnd() < 0.3)) })) };
    for (let j = 0; j < n - 1; j += 1) if (rnd() < 0.8) session.toggleLinkNext(a, j);
    if (rnd() < 0.5) session.removeEntry(a, Math.floor(rnd() * a.entries.length));
    for (let step = 0; step < 6 && a.entries.length; step += 1) {
      const ei = Math.floor(rnd() * a.entries.length), si = Math.floor(rnd() * a.entries[ei].sets.length);
      if (!a.entries[ei].sets[si]) continue;
      const r = session.setDone({ settings: { restSeconds: 30 } }, a, ei, si, true, 1000);
      if (r.next) assert.ok(a.entries[r.next.ei] && a.entries[r.next.ei].sets[r.next.si], "seed " + SEED + " iteration " + i);
    }
  }
});

test("an exercise missing from the catalog makes the whole state invalid rather than silently dropping history", () => {
  const s = good(); s.customExercises = [];
  s.workouts.push(wk("w-2", 2, [{ exerciseId: "c-1", sets: [set("normal", 1, 1)] }]));
  assert.ok(schema.validateState(s).some((e) => /unknown exerciseId/.test(e)));
  const ad = flaky({ [storage.KEY]: JSON.stringify(s) });
  const r = storage.createStore(ad).load();
  assert.equal(r.ok, false);
  assert.equal(ad.m.get(storage.KEY), JSON.stringify(s), "bytes untouched, recoverable");
});

test("kg to lb to kg: a unit switch never rewrites stored kilograms; lb entries round-trip exactly", () => {
  const s = good();
  const copy = JSON.stringify(s);
  s.settings.unit = "lb";
  const back = JSON.parse(JSON.stringify(s)); back.settings.unit = "kg";
  assert.equal(JSON.stringify(back.workouts), JSON.stringify(JSON.parse(copy).workouts));
  for (let lb = 0; lb <= 4409; lb += 0.25) assert.equal(units.fromKg(units.toKg(lb, "lb"), "lb"), lb, "lb " + lb);
  for (let kg = 0; kg <= 2000; kg += 0.125) assert.equal(units.fromKg(units.toKg(kg, "kg"), "kg"), kg);
  let worst = 0;
  const rnd = prng(SEED);
  for (let i = 0; i < 5000; i += 1) { const kg = Math.round(rnd() * 2000 * 1e4) / 1e4; worst = Math.max(worst, Math.abs(units.toKg(units.fromKg(kg, "lb"), "lb") - kg)); }
  assert.ok(worst <= 0.0025, "seed " + SEED + " worst re-entry drift " + worst + " kg");
});

test("CSV export neutralises spreadsheet formulas in every text cell and keeps quoting correct", () => {
  const s = models.emptyState();
  const evil = ["=HYPERLINK(\"http://x\")", "+1+1", "-2+3", "@SUM(A1)", "\t=1", "\r=1", "=1,\"2\"\n3"];
  evil.forEach((name, i) => s.customExercises.push({ id: "c" + i, name, muscle: "core", equipment: "other", custom: true }));
  s.workouts.push({ ...wk("w", 1, evil.map((_, i) => ({ exerciseId: "c" + i, sets: [set("normal", 1, 1)] }))), name: evil[0] });
  const csv = port.exportCsv(s);
  const rows = []; let cur = [], cell = "", q = false;
  for (let i = 0; i < csv.length; i += 1) {
    const ch = csv[i];
    if (q) { if (ch === '"') { if (csv[i + 1] === '"') { cell += '"'; i += 1; } else q = false; } else cell += ch; }
    else if (ch === '"') q = true;
    else if (ch === ",") { cur.push(cell); cell = ""; }
    else if (ch === "\r" && csv[i + 1] === "\n") { cur.push(cell); rows.push(cur); cur = []; cell = ""; i += 1; }
    else cell += ch;
  }
  assert.equal(rows.length, 1 + evil.length);
  for (const r of rows.slice(1)) {
    assert.equal(r.length, 8, "column count preserved");
    for (const c of [r[1], r[2]]) assert.ok(!/^[=+\-@\t\r]/.test(c), "formula cell: " + JSON.stringify(c));
  }
  assert.equal(rows[1][2], "'" + evil[0]);
});
