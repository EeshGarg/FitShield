/* Constructors and pure state transforms. Every function returns new data; none mutate their input. */
(function (root, factory) {
  var deps = (typeof module === 'object' && module.exports) ? { schema: require('./schema'), ex: require('./exercises') } : { schema: root.WK.schema, ex: root.WK.exercises };
  var api = factory(deps);
  if (typeof module === 'object' && module.exports) module.exports = api;
  else { root.WK = root.WK || {}; root.WK.models = api; }
})(typeof self !== 'undefined' ? self : this, function (deps) {
  'use strict';
  var counter = 0;
  // Ids need to be unique, not secret. rng is injectable for tests.
  function newId(prefix, now, rng) {
    counter = (counter + 1) % 1679616;
    var r = Math.floor((rng || Math.random)() * 1679616);
    return (prefix || 'id') + '-' + (now || Date.now()).toString(36) + r.toString(36) + counter.toString(36);
  }

  function emptyState() {
    return { schemaVersion: deps.schema.CURRENT_VERSION, settings: { unit: 'kg', restSeconds: 90 }, customExercises: [], routines: [], workouts: [], active: null };
  }
  function clone(o) { return JSON.parse(JSON.stringify(o)); }
  function cleanName(s, fallback) { s = String(s == null ? '' : s).replace(/\s+/g, ' ').trim().slice(0, 100); return s || fallback; }

  function makeSet(type, weightKg, reps) { return { type: type || 'normal', weightKg: weightKg || 0, reps: reps || 0, done: false }; }

  function makeRoutine(name, items, now) {
    return { id: newId('r', now), name: cleanName(name, 'Routine'), items: (items || []).map(function (i) { return { exerciseId: i.exerciseId, targetSets: i.targetSets || 3 }; }), updatedAt: now || Date.now() };
  }

  // Start a workout from a routine (or empty). Sets are pre-filled from the last time each
  // exercise was done so the user only edits what changed.
  function startWorkout(state, routineId, now) {
    var routine = routineId ? state.routines.filter(function (r) { return r.id === routineId; })[0] : null;
    now = now || Date.now();
    var wk = { id: newId('w', now), name: routine ? routine.name : 'Workout', startedAt: now, entries: [] };
    if (routine) {
      wk.routineId = routine.id;
      routine.items.forEach(function (it) { wk.entries.push(entryFromHistory(state, it.exerciseId, it.targetSets)); });
    }
    return wk;
  }
  function entryFromHistory(state, exerciseId, nSets) {
    var last = null;
    state.workouts.slice().sort(function (a, b) { return b.startedAt - a.startedAt; }).some(function (w) {
      return w.entries.some(function (e) { if (e.exerciseId === exerciseId && e.sets.length) { last = e; return true; } return false; });
    });
    var sets = [];
    for (var i = 0; i < nSets; i++) {
      var p = last && (last.sets[i] || last.sets[last.sets.length - 1]);
      sets.push(makeSet(p && p.type !== 'warmup' ? p.type : 'normal', p ? p.weightKg : 0, p ? p.reps : 0));
    }
    return { exerciseId: exerciseId, sets: sets };
  }

  // Finishing drops sets that were never completed and entries left with no sets.
  function finishWorkout(active, now) {
    var w = clone(active);
    delete w.restTimer;
    w.endedAt = Math.max(now || Date.now(), w.startedAt);
    w.entries = w.entries.map(function (e) {
      var out = { exerciseId: e.exerciseId, sets: e.sets.filter(function (s) { return s.done; }) };
      ['mode', 'note', 'supersetId', 'restSeconds'].forEach(function (k) { if (e[k] != null && e[k] !== '') out[k] = e[k]; });
      return out;
    }).filter(function (e) { return e.sets.length > 0; });
    // A superset needs two members; drop the link when a member had no completed sets.
    var count = {}; w.entries.forEach(function (e) { if (e.supersetId) count[e.supersetId] = (count[e.supersetId] || 0) + 1; });
    w.entries.forEach(function (e) { if (e.supersetId && count[e.supersetId] < 2) delete e.supersetId; });
    return w;
  }

  function moveItem(list, from, to) {
    if (from < 0 || from >= list.length || to < 0 || to >= list.length || from === to) return list.slice();
    var out = list.slice(); var it = out.splice(from, 1)[0]; out.splice(to, 0, it); return out;
  }

  function addCustomExercise(state, name, muscle, equipment, now) {
    var nm = cleanName(name, '');
    if (!nm) return { ok: false, reason: 'name required' };
    if (deps.ex.MUSCLES.indexOf(muscle) === -1 || deps.ex.EQUIPMENT.indexOf(equipment) === -1) return { ok: false, reason: 'invalid muscle or equipment' };
    var exists = deps.ex.all(state.customExercises).some(function (e) { return e.name.toLowerCase() === nm.toLowerCase(); });
    if (exists) return { ok: false, reason: 'an exercise with that name exists' };
    return { ok: true, exercise: { id: newId('c', now), name: nm, muscle: muscle, equipment: equipment, custom: true } };
  }

  return { newId: newId, emptyState: emptyState, clone: clone, cleanName: cleanName, makeSet: makeSet, makeRoutine: makeRoutine,
    startWorkout: startWorkout, entryFromHistory: entryFromHistory, finishWorkout: finishWorkout, moveItem: moveItem, addCustomExercise: addCustomExercise };
});
