/* Versioned, idempotent, malformed-input-safe migrations.
   migrate(raw) never throws and never returns a "fresh" state for data that exists but is unreadable:
   it returns {ok:false, code, reason} so the caller can leave the stored bytes untouched.
   Only raw === null/undefined (nothing stored) yields an empty state. */
(function (root, factory) {
  var deps = (typeof module === 'object' && module.exports) ? { schema: require('./schema'), models: require('./models'), units: require('./units') } : { schema: root.WK.schema, models: root.WK.models, units: root.WK.units };
  var api = factory(deps);
  if (typeof module === 'object' && module.exports) module.exports = api;
  else { root.WK = root.WK || {}; root.WK.migrate = api; }
})(typeof self !== 'undefined' ? self : this, function (deps) {
  'use strict';
  function isObj(o) { return o !== null && typeof o === 'object' && !Array.isArray(o); }
  function num(n, d) { return typeof n === 'number' && isFinite(n) ? n : d; }
  function ts(n) { return typeof n === 'number' && isFinite(n) && n >= 0 && n <= deps.schema.LIMITS.maxTs ? Math.floor(n) : null; }

  /* v0 was the unversioned prototype shape:
     { unit, workouts:[{id,name,start,end,exercises:[{exerciseId,sets:[{weight,reps,done,type}]}]}],
       routines:[{id,name,exercises:[{exerciseId,sets}]}], customExercises? }
     Records that cannot be repaired are NOT discarded silently: they are listed in notes.dropped and the
     store keeps a verbatim backup of the original bytes before it overwrites anything. */
  function v0ToV1(raw, notes) {
    var unit = raw.unit === 'lb' ? 'lb' : 'kg';
    var st = deps.models.emptyState();
    st.settings.unit = unit;
    st.settings.restSeconds = Math.min(3600, Math.max(0, Math.floor(num(raw.restSeconds, 90))));
    var ids = {};
    (Array.isArray(raw.customExercises) ? raw.customExercises : []).forEach(function (e, i) {
      if (isObj(e) && deps.schema.isId(e.id) && typeof e.name === 'string' && e.name.trim()) {
        st.customExercises.push({ id: e.id, name: e.name.slice(0, 200), muscle: e.muscle || 'full body', equipment: e.equipment || 'other', custom: true });
      } else notes.dropped.push('customExercises[' + i + ']');
    });
    function toSet(s) {
      var w = Math.max(0, num(s && s.weight, 0)), kg = unit === 'lb' ? deps.units.toKg(w, 'lb') : w;
      return { type: deps.schema.SET_TYPES.indexOf(s && s.type) !== -1 ? s.type : 'normal', weightKg: Math.min(kg, 2000), reps: Math.min(1000, Math.max(0, Math.floor(num(s && s.reps, 0)))), done: !!(s && s.done) };
    }
    (Array.isArray(raw.routines) ? raw.routines : []).forEach(function (r, i) {
      if (!isObj(r) || !deps.schema.isId(r.id) || ids['r' + r.id]) { notes.dropped.push('routines[' + i + ']'); return; }
      ids['r' + r.id] = true;
      st.routines.push({ id: r.id, name: deps.models.cleanName(r.name, 'Routine'), updatedAt: ts(r.updatedAt) || 0,
        items: (Array.isArray(r.exercises) ? r.exercises : []).filter(function (x) { return isObj(x) && typeof x.exerciseId === 'string'; })
          .map(function (x) { return { exerciseId: x.exerciseId, targetSets: Math.min(20, Math.max(1, Math.floor(num(x.sets, 3)))) }; }) });
    });
    (Array.isArray(raw.workouts) ? raw.workouts : []).forEach(function (w, i) {
      var s = isObj(w) ? ts(w.start) : null, e = isObj(w) ? ts(w.end) : null;
      if (!isObj(w) || !deps.schema.isId(w.id) || ids['w' + w.id] || s === null || e === null || e < s) { notes.dropped.push('workouts[' + i + ']'); return; }
      ids['w' + w.id] = true;
      st.workouts.push({ id: w.id, name: deps.models.cleanName(w.name, 'Workout'), startedAt: s, endedAt: e,
        entries: (Array.isArray(w.exercises) ? w.exercises : []).filter(function (x) { return isObj(x) && typeof x.exerciseId === 'string'; })
          .map(function (x) { return { exerciseId: x.exerciseId, sets: (Array.isArray(x.sets) ? x.sets : []).map(toSet) }; }) });
    });
    return st;
  }

  var STEPS = { 0: v0ToV1 };

  function migrate(raw) {
    var notes = { from: null, to: deps.schema.CURRENT_VERSION, dropped: [] };
    if (raw === null || raw === undefined) return { ok: true, state: deps.models.emptyState(), notes: notes, fresh: true };
    var obj = raw;
    if (typeof raw === 'string') {
      if (raw.length > deps.schema.LIMITS.maxJsonBytes) return { ok: false, code: 'too-large', reason: 'data is too large' };
      try { obj = JSON.parse(raw); } catch (e) { return { ok: false, code: 'parse', reason: 'not valid JSON' }; }
    }
    if (!isObj(obj)) return { ok: false, code: 'shape', reason: 'data is not an object' };
    var v = obj.schemaVersion === undefined ? 0 : obj.schemaVersion;
    if (typeof v !== 'number' || !isFinite(v) || Math.floor(v) !== v || v < 0) return { ok: false, code: 'version', reason: 'invalid schemaVersion' };
    if (v > deps.schema.CURRENT_VERSION) return { ok: false, code: 'newer', reason: 'data was written by a newer version (schema ' + v + ')' };
    notes.from = v;
    var cur = obj;
    try {
      while (v < deps.schema.CURRENT_VERSION) { cur = STEPS[v](cur, notes); v++; }
    } catch (e) { return { ok: false, code: 'step', reason: 'migration failed: ' + (e && e.message) }; }
    var state = JSON.parse(JSON.stringify(cur)); // never alias the input
    var errs = deps.schema.validateState(state);
    if (errs.length) return { ok: false, code: 'invalid', reason: errs[0], errors: errs };
    return { ok: true, state: state, notes: notes, fresh: false };
  }

  return { migrate: migrate, STEPS: STEPS };
});
