/* Strict structural validation of a v1 state object. Returns a list of reasons; empty list = valid.
   Used for imports (reject on any reason) and for post-migration checks on load. */
(function (root, factory) {
  var deps = (typeof module === 'object' && module.exports) ? { ex: require('./exercises') } : { ex: root.WK.exercises };
  var api = factory(deps);
  if (typeof module === 'object' && module.exports) module.exports = api;
  else { root.WK = root.WK || {}; root.WK.schema = api; }
})(typeof self !== 'undefined' ? self : this, function (deps) {
  'use strict';
  var CURRENT_VERSION = 1;
  var SET_TYPES = ['normal', 'warmup', 'drop', 'failure'];
  var LIMITS = { workouts: 5000, routines: 500, customExercises: 1000, entries: 100, sets: 200, items: 100, str: 200, note: 2000, maxKg: 2000, maxReps: 1000, maxTs: 4102444800000, maxJsonBytes: 8 * 1024 * 1024, maxStateBytes: 8 * 1024 * 1024 - 4096 };
  var ID_RE = /^[A-Za-z0-9_-]{1,64}$/;
  var BAD_KEYS = ['__proto__', 'constructor', 'prototype'];

  function isObj(o) { return o !== null && typeof o === 'object' && !Array.isArray(o); }
  function isInt(n, min, max) { return typeof n === 'number' && isFinite(n) && Math.floor(n) === n && n >= min && n <= max; }
  function isNum(n, min, max) { return typeof n === 'number' && isFinite(n) && n >= min && n <= max; }
  function isStr(s, max) { return typeof s === 'string' && s.length <= max; }
  function isId(s) { return typeof s === 'string' && ID_RE.test(s) && BAD_KEYS.indexOf(s) === -1; }

  // Reject prototype-pollution style keys anywhere in the tree (JSON.parse makes them own properties).
  function hasBadKey(v, depth) {
    if (depth > 12) return true;
    if (Array.isArray(v)) return v.some(function (x) { return hasBadKey(x, depth + 1); });
    if (isObj(v)) {
      var ks = Object.keys(v);
      for (var i = 0; i < ks.length; i++) { if (BAD_KEYS.indexOf(ks[i]) !== -1 || hasBadKey(v[ks[i]], depth + 1)) return true; }
    }
    return false;
  }
  function onlyKeys(o, allowed, where, errs) {
    Object.keys(o).forEach(function (k) { if (allowed.indexOf(k) === -1) errs.push(where + ': unknown field "' + k.slice(0, 40) + '"'); });
  }

  function validateSet(s, w, errs) {
    if (!isObj(s)) return errs.push(w + ': set must be an object');
    onlyKeys(s, ['type', 'weightKg', 'reps', 'seconds', 'done'], w, errs);
    if (s.seconds != null && !isInt(s.seconds, 0, 86400)) errs.push(w + ': seconds must be an integer 0-86400');
    if (SET_TYPES.indexOf(s.type) === -1) errs.push(w + ': invalid set type');
    if (!isNum(s.weightKg, 0, LIMITS.maxKg)) errs.push(w + ': weightKg out of range');
    if (!isInt(s.reps, 0, LIMITS.maxReps)) errs.push(w + ': reps must be an integer 0-' + LIMITS.maxReps);
    if (typeof s.done !== 'boolean') errs.push(w + ': done must be boolean');
  }

  function validateWorkout(wk, w, exIds, errs, isActive) {
    if (!isObj(wk)) return errs.push(w + ': must be an object');
    onlyKeys(wk, ['id', 'name', 'routineId', 'startedAt', 'endedAt', 'note', 'entries'].concat(isActive ? ['restTimer'] : []), w, errs);
    if (!isId(wk.id)) errs.push(w + ': invalid id');
    if (!isStr(wk.name, LIMITS.str)) errs.push(w + ': invalid name');
    if (wk.routineId != null && !isId(wk.routineId)) errs.push(w + ': invalid routineId');
    if (wk.note != null && !isStr(wk.note, LIMITS.note)) errs.push(w + ': invalid note');
    if (!isInt(wk.startedAt, 0, LIMITS.maxTs)) errs.push(w + ': invalid startedAt');
    if (isActive) { if (wk.endedAt != null) errs.push(w + ': active workout cannot have endedAt'); }
    else if (!isInt(wk.endedAt, 0, LIMITS.maxTs) || wk.endedAt < wk.startedAt) errs.push(w + ': invalid endedAt');
    if (!Array.isArray(wk.entries) || wk.entries.length > LIMITS.entries) return errs.push(w + ': invalid entries');
    wk.entries.forEach(function (e, i) {
      var we = w + '.entries[' + i + ']';
      if (!isObj(e)) return errs.push(we + ': must be an object');
      onlyKeys(e, ['exerciseId', 'sets', 'restSeconds', 'mode', 'note', 'supersetId'], we, errs);
      if (e.mode != null && e.mode !== 'reps' && e.mode !== 'time') errs.push(we + ': invalid mode');
      if (e.note != null && !isStr(e.note, LIMITS.note)) errs.push(we + ': invalid note');
      if (e.supersetId != null && !isId(e.supersetId)) errs.push(we + ': invalid supersetId');
      if (!isId(e.exerciseId) || !exIds[e.exerciseId]) errs.push(we + ': unknown exerciseId');
      if (e.restSeconds != null && !isInt(e.restSeconds, 0, 3600)) errs.push(we + ': invalid restSeconds');
      if (!Array.isArray(e.sets) || e.sets.length > LIMITS.sets) return errs.push(we + ': invalid sets');
      e.sets.forEach(function (s, j) { validateSet(s, we + '.sets[' + j + ']', errs); });
    });
    if (isActive && wk.restTimer != null) {
      var rt = wk.restTimer;
      if (!isObj(rt) || !isInt(rt.entryIndex, 0, LIMITS.entries) || !isInt(rt.startedAt, 0, LIMITS.maxTs) || !isInt(rt.durationMs, 0, 3600000)) errs.push(w + ': invalid restTimer');
      else onlyKeys(rt, ['entryIndex', 'startedAt', 'durationMs'], w + '.restTimer', errs);
    }
  }

  function validateState(st) {
    var errs = [];
    if (!isObj(st)) return ['state must be an object'];
    if (hasBadKey(st, 0)) return ['forbidden key (__proto__/constructor/prototype) or nesting too deep'];
    onlyKeys(st, ['schemaVersion', 'revision', 'settings', 'customExercises', 'routines', 'workouts', 'active'], 'state', errs);
    if (st.revision != null && !isInt(st.revision, 0, 9007199254740991)) errs.push('revision must be a non-negative integer');
    if (st.schemaVersion !== CURRENT_VERSION) errs.push('unsupported schemaVersion');
    if (!isObj(st.settings)) errs.push('settings must be an object');
    else {
      onlyKeys(st.settings, ['unit', 'restSeconds'], 'settings', errs);
      if (st.settings.unit !== 'kg' && st.settings.unit !== 'lb') errs.push('settings.unit must be kg or lb');
      if (!isInt(st.settings.restSeconds, 0, 3600)) errs.push('settings.restSeconds must be an integer 0-3600');
    }
    ['customExercises', 'routines', 'workouts'].forEach(function (k) {
      if (!Array.isArray(st[k])) errs.push(k + ' must be an array');
      else if (st[k].length > LIMITS[k]) errs.push(k + ' has too many records');
    });
    if (errs.length) return errs;

    var seedIds = {}; deps.ex.SEED.forEach(function (e) { seedIds[e.id] = true; });
    var exIds = {}; Object.keys(seedIds).forEach(function (k) { exIds[k] = true; });
    var seen = {};
    st.customExercises.forEach(function (e, i) {
      var w = 'customExercises[' + i + ']';
      if (!isObj(e)) return errs.push(w + ': must be an object');
      onlyKeys(e, ['id', 'name', 'muscle', 'equipment', 'custom'], w, errs);
      if (!isId(e.id)) errs.push(w + ': invalid id');
      else if (seedIds[e.id] || seen['x' + e.id]) errs.push(w + ': duplicate or reserved id');
      else { seen['x' + e.id] = true; exIds[e.id] = true; }
      if (!isStr(e.name, LIMITS.str) || !e.name.trim()) errs.push(w + ': invalid name');
      if (deps.ex.MUSCLES.indexOf(e.muscle) === -1) errs.push(w + ': invalid muscle');
      if (deps.ex.EQUIPMENT.indexOf(e.equipment) === -1) errs.push(w + ': invalid equipment');
      if (e.custom !== true) errs.push(w + ': custom must be true');
    });
    st.routines.forEach(function (r, i) {
      var w = 'routines[' + i + ']';
      if (!isObj(r)) return errs.push(w + ': must be an object');
      onlyKeys(r, ['id', 'name', 'items', 'updatedAt'], w, errs);
      if (!isId(r.id)) errs.push(w + ': invalid id'); else if (seen['r' + r.id]) errs.push(w + ': duplicate id'); else seen['r' + r.id] = true;
      if (!isStr(r.name, LIMITS.str) || !r.name.trim()) errs.push(w + ': invalid name');
      if (!isInt(r.updatedAt, 0, LIMITS.maxTs)) errs.push(w + ': invalid updatedAt');
      if (!Array.isArray(r.items) || r.items.length > LIMITS.items) return errs.push(w + ': invalid items');
      r.items.forEach(function (it, j) {
        var wi = w + '.items[' + j + ']';
        if (!isObj(it)) return errs.push(wi + ': must be an object');
        onlyKeys(it, ['exerciseId', 'targetSets'], wi, errs);
        if (!isId(it.exerciseId) || !exIds[it.exerciseId]) errs.push(wi + ': unknown exerciseId');
        if (!isInt(it.targetSets, 1, 20)) errs.push(wi + ': targetSets must be an integer 1-20');
      });
    });
    st.workouts.forEach(function (wk, i) {
      validateWorkout(wk, 'workouts[' + i + ']', exIds, errs, false);
      if (isObj(wk) && isId(wk.id)) { if (seen['w' + wk.id]) errs.push('workouts[' + i + ']: duplicate id'); seen['w' + wk.id] = true; }
    });
    if (st.active != null) validateWorkout(st.active, 'active', exIds, errs, true);
    return errs.slice(0, 20);
  }

  return { CURRENT_VERSION: CURRENT_VERSION, SET_TYPES: SET_TYPES, LIMITS: LIMITS, validateState: validateState, isId: isId };
});
