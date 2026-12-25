/* Live-workout logic that is not pure arithmetic: set completion and rest, superset rotation,
   routine duplication, per-muscle weekly volume. Pure functions over plain data; they mutate only the
   `active` workout object they are handed (the UI owns that object) and never touch storage or the DOM. */
(function (root, factory) {
  var deps = (typeof module === 'object' && module.exports) ? { models: require('./models'), stats: require('./stats'), timer: require('./timer'), ex: require('./exercises') } : { models: root.WK.models, stats: root.WK.stats, timer: root.WK.timer, ex: root.WK.exercises };
  var api = factory(deps);
  if (typeof module === 'object' && module.exports) module.exports = api;
  else { root.WK = root.WK || {}; root.WK.session = api; }
})(typeof self !== 'undefined' ? self : this, function (deps) {
  'use strict';
  var TIME_BASED = { plank: 1, 'jump-rope': 1, 'rowing-machine': 1 };

  function defaultMode(exerciseId) { return TIME_BASED[exerciseId] ? 'time' : 'reps'; }
  function modeOf(entry) { return entry.mode === 'time' ? 'time' : 'reps'; }

  // A new workout entry: sets prefilled from history, a tracking mode, and seconds carried over for timed work.
  function newEntry(state, exerciseId, nSets) {
    var e = deps.models.entryFromHistory(state, exerciseId, nSets || 3);
    var mode = defaultMode(exerciseId);
    if (mode === 'time') {
      e.mode = 'time';
      var prev = null;
      state.workouts.slice().sort(function (a, b) { return b.startedAt - a.startedAt; }).some(function (w) {
        return w.entries.some(function (x) { if (x.exerciseId === exerciseId && x.sets.length) { prev = x; return true; } return false; });
      });
      e.sets.forEach(function (s, i) { var p = prev && (prev.sets[i] || prev.sets[prev.sets.length - 1]); s.seconds = p && p.seconds ? p.seconds : 0; s.reps = 0; });
    }
    return e;
  }
  // Seconds of rest for an entry: its own default if set, else the app default.
  function restFor(state, entry) { return entry && entry.restSeconds != null ? entry.restSeconds : state.settings.restSeconds; }

  // ----- supersets -----
  // A superset is a contiguous run of entries sharing one supersetId. Singleton ids are removed.
  function normalizeGroups(active) {
    var counts = {};
    active.entries.forEach(function (e) { if (e.supersetId) counts[e.supersetId] = (counts[e.supersetId] || 0) + 1; });
    active.entries.forEach(function (e) { if (e.supersetId && counts[e.supersetId] < 2) delete e.supersetId; });
    return active;
  }
  function groupOf(active, ei) {
    var id = active.entries[ei] && active.entries[ei].supersetId, out = [];
    if (!id) return [ei];
    active.entries.forEach(function (e, i) { if (e.supersetId === id) out.push(i); });
    return out;
  }
  // Link entry ei with the one after it, or split the link when they are already linked.
  function toggleLinkNext(active, ei) {
    var a = active.entries[ei], b = active.entries[ei + 1];
    if (!a || !b) return active;
    if (a.supersetId && a.supersetId === b.supersetId) {
      var fresh = deps.models.newId('ss'), i = ei + 1, old = a.supersetId;
      while (active.entries[i] && active.entries[i].supersetId === old) { active.entries[i].supersetId = fresh; i++; }
    } else {
      var id = a.supersetId || b.supersetId || deps.models.newId('ss'), j = ei + 1, oldB = b.supersetId;
      a.supersetId = id;
      // Pull the whole following run in, so groups stay contiguous.
      while (active.entries[j] && (j === ei + 1 || (oldB && active.entries[j].supersetId === oldB))) { active.entries[j].supersetId = id; j++; }
    }
    return normalizeGroups(active);
  }
  function isLinkedToNext(active, ei) {
    var a = active.entries[ei], b = active.entries[ei + 1];
    return !!(a && b && a.supersetId && a.supersetId === b.supersetId);
  }
  function removeEntry(active, ei) {
    active.entries.splice(ei, 1);
    delete active.restTimer;
    return normalizeGroups(active);
  }

  function firstOpenSet(entry, from) {
    for (var i = from || 0; i < entry.sets.length; i++) if (!entry.sets[i].done) return i;
    for (var k = 0; k < (from || 0); k++) if (!entry.sets[k].done) return k;
    return -1;
  }
  // The next place the lifter should go after completing set si of entry ei, and whether to rest first.
  // Superset members alternate (A1, B1, then rest, A2, B2, ...); rest comes after the last member of a round.
  function nextAfter(active, ei, si) {
    var group = groupOf(active, ei), pos = group.indexOf(ei);
    if (group.length > 1) {
      for (var step = 1; step < group.length; step++) {
        var gi = group[(pos + step) % group.length], wrapped = pos + step >= group.length;
        var open = firstOpenSet(active.entries[gi], 0);
        if (open === -1) continue;
        // Keep rounds aligned: while a later member still has this round's set open, go there without rest.
        var roundOpen = active.entries[gi].sets[si] && !active.entries[gi].sets[si].done;
        if (!wrapped && roundOpen) return { ei: gi, si: si, rest: false };
        return { ei: gi, si: wrapped ? firstOpenSet(active.entries[gi], 0) : open, rest: true };
      }
    }
    var own = firstOpenSet(active.entries[ei], si + 1);
    return own === -1 ? { ei: null, si: null, rest: true } : { ei: ei, si: own, rest: true };
  }

  // Mark a set done/undone. Starting rest is automatic when a set becomes done (and a rest period applies).
  // Returns {rest: seconds|null, next: {ei, si}|null, restartedFrom}.
  function setDone(state, active, ei, si, done, now) {
    var e = active.entries[ei], s = e && e.sets[si];
    if (!s) return { rest: null, next: null };
    s.done = !!done;
    if (!s.done) return { rest: null, next: null };
    var nx = nextAfter(active, ei, si), secs = restFor(state, e);
    if (nx.rest && secs > 0) {
      active.restTimer = deps.timer.start(now, secs * 1000); active.restTimer.entryIndex = ei;
      return { rest: secs, next: nx.ei === null ? null : { ei: nx.ei, si: nx.si } };
    }
    if (!nx.rest) delete active.restTimer;
    return { rest: null, next: nx.ei === null ? null : { ei: nx.ei, si: nx.si } };
  }

  // ----- routines -----
  function duplicateRoutine(state, id, now) {
    var r = state.routines.filter(function (x) { return x.id === id; })[0];
    if (!r) return null;
    var copy = deps.models.makeRoutine(r.name + ' (copy)', r.items, now);
    return copy;
  }
  // Save a finished workout's exercise list as a routine.
  function routineFromWorkout(w, name, now) {
    return deps.models.makeRoutine(name || w.name, w.entries.map(function (e) { return { exerciseId: e.exerciseId, targetSets: Math.min(20, Math.max(1, e.sets.length)) }; }), now);
  }

  // ----- history grouping and muscle volume -----
  // Newest week first: [{weekStart, workouts:[...newest first], volume, sets}]
  function groupByWeek(workouts) {
    var map = {};
    workouts.forEach(function (w) {
      var k = deps.stats.weekStart(w.startedAt), g = map[k] || (map[k] = { weekStart: k, workouts: [], volume: 0, sets: 0 });
      g.workouts.push(w); g.volume += deps.stats.workoutVolume(w); g.sets += deps.stats.workoutSetCount(w);
    });
    return Object.keys(map).map(function (k) { map[k].workouts.sort(function (a, b) { return b.startedAt - a.startedAt; }); return map[k]; })
      .sort(function (a, b) { return b.weekStart - a.weekStart; });
  }
  // [{weekStart, kg}] oldest first for one muscle, covering `weeks` calendar weeks ending at the latest workout week (zero-filled).
  function muscleWeekly(workouts, customExercises, muscle, weeks) {
    var byId = deps.ex.byId(customExercises), map = {}, last = 0;
    workouts.forEach(function (w) {
      var k = deps.stats.weekStart(w.startedAt); if (k > last) last = k;
      w.entries.forEach(function (e) {
        var x = byId[e.exerciseId]; if (!x || (muscle && x.muscle !== muscle)) return;
        map[k] = (map[k] || 0) + deps.stats.entryVolume(e);
      });
    });
    if (!last) return [];
    var out = [], d = new Date(last);
    for (var i = (weeks || 8) - 1; i >= 0; i--) {
      var ws = new Date(d.getFullYear(), d.getMonth(), d.getDate() - 7 * i).getTime();
      out.push({ weekStart: ws, kg: map[ws] || 0 });
    }
    return out;
  }
  // Volume per muscle in the week containing `ts`: [{muscle, kg}] largest first, zero muscles omitted.
  function muscleBreakdown(workouts, customExercises, ts) {
    var byId = deps.ex.byId(customExercises), ws = deps.stats.weekStart(ts), m = {};
    workouts.forEach(function (w) {
      if (deps.stats.weekStart(w.startedAt) !== ws) return;
      w.entries.forEach(function (e) { var x = byId[e.exerciseId]; if (x) m[x.muscle] = (m[x.muscle] || 0) + deps.stats.entryVolume(e); });
    });
    return Object.keys(m).filter(function (k) { return m[k] > 0; }).map(function (k) { return { muscle: k, kg: m[k] }; }).sort(function (a, b) { return b.kg - a.kg; });
  }

  return { defaultMode: defaultMode, modeOf: modeOf, newEntry: newEntry, restFor: restFor, normalizeGroups: normalizeGroups, groupOf: groupOf,
    toggleLinkNext: toggleLinkNext, isLinkedToNext: isLinkedToNext, removeEntry: removeEntry, nextAfter: nextAfter, setDone: setDone,
    duplicateRoutine: duplicateRoutine, routineFromWorkout: routineFromWorkout, groupByWeek: groupByWeek, muscleWeekly: muscleWeekly, muscleBreakdown: muscleBreakdown };
});
