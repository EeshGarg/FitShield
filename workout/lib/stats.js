/* Workout maths: e1RM, volume, PR detection. Pure functions over plain data. */
(function (root, factory) {
  var api = factory();
  if (typeof module === 'object' && module.exports) module.exports = api;
  else { root.WK = root.WK || {}; root.WK.stats = api; }
})(typeof self !== 'undefined' ? self : this, function () {
  'use strict';

  // Epley formula (Epley, B. 1985, "Poundage Chart", Boyd Epley Workout):
  //   1RM = w * (1 + reps / 30)      and 1RM = w for a single.
  // It is an estimate and degrades above ~10 reps, so we do not extrapolate past 30 reps.
  function epley(weightKg, reps) {
    if (!(weightKg > 0) || !(reps > 0)) return 0;
    if (reps === 1) return weightKg;
    if (reps > 30) return 0;
    return weightKg * (1 + reps / 30);
  }

  // Only completed, non-warm-up sets with positive weight and reps count towards records/volume.
  function countsForRecords(set) {
    return !!set && set.done === true && set.type !== 'warmup' && set.weightKg > 0 && set.reps > 0;
  }
  function setVolume(set) { return countsForRecords(set) ? set.weightKg * set.reps : 0; }

  function entryVolume(entry) {
    var v = 0;
    (entry.sets || []).forEach(function (s) { v += setVolume(s); });
    return v;
  }
  function workoutVolume(w) {
    var v = 0;
    (w.entries || []).forEach(function (e) { v += entryVolume(e); });
    return v;
  }
  function workoutSetCount(w) {
    var n = 0;
    (w.entries || []).forEach(function (e) { (e.sets || []).forEach(function (s) { if (s.done) n++; }); });
    return n;
  }

  // Per-exercise session summaries, oldest first. Each: {workoutId, date, volume, topWeight, bestE1rm, bestSet}
  function exerciseSessions(workouts, exerciseId) {
    var out = [];
    workouts.slice().sort(function (a, b) { return a.startedAt - b.startedAt; }).forEach(function (w) {
      var vol = 0, top = 0, best = 0, bestSet = null, any = false;
      (w.entries || []).forEach(function (e) {
        if (e.exerciseId !== exerciseId) return;
        (e.sets || []).forEach(function (s) {
          if (!countsForRecords(s)) return;
          any = true;
          vol += s.weightKg * s.reps;
          if (s.weightKg > top) top = s.weightKg;
          var e1 = epley(s.weightKg, s.reps);
          if (e1 > best) { best = e1; bestSet = { weightKg: s.weightKg, reps: s.reps }; }
        });
      });
      if (any) out.push({ workoutId: w.id, date: w.startedAt, volume: vol, topWeight: top, bestE1rm: best, bestSet: bestSet });
    });
    return out;
  }

  // Records over a set of workouts for one exercise.
  // Returns {heaviest:{weightKg,reps,date}|null, bestE1rm:{...}|null, bestVolume:{volume,date}|null, repsAtWeight:{ "<kg>": {reps,date} }}
  function records(workouts, exerciseId) {
    var rec = { heaviest: null, bestE1rm: null, bestVolume: null, repsAtWeight: {} };
    workouts.slice().sort(function (a, b) { return a.startedAt - b.startedAt; }).forEach(function (w) {
      var sessionVol = 0;
      (w.entries || []).forEach(function (e) {
        if (e.exerciseId !== exerciseId) return;
        (e.sets || []).forEach(function (s) {
          if (!countsForRecords(s)) return;
          sessionVol += s.weightKg * s.reps;
          var d = w.startedAt;
          if (!rec.heaviest || s.weightKg > rec.heaviest.weightKg) rec.heaviest = { weightKg: s.weightKg, reps: s.reps, date: d };
          var e1 = epley(s.weightKg, s.reps);
          if (!rec.bestE1rm || e1 > rec.bestE1rm.e1rm) rec.bestE1rm = { e1rm: e1, weightKg: s.weightKg, reps: s.reps, date: d };
          var k = String(s.weightKg), cur = rec.repsAtWeight[k];
          if (!cur || s.reps > cur.reps) rec.repsAtWeight[k] = { reps: s.reps, date: d };
        });
      });
      if (sessionVol > 0 && (!rec.bestVolume || sessionVol > rec.bestVolume.volume)) rec.bestVolume = { volume: sessionVol, date: w.startedAt };
    });
    return rec;
  }

  // Which sets of `workout` set a new record versus all workouts strictly before it?
  // Returns a list of {exerciseId, setIndex, kinds:[...]} where kinds are heaviest|e1rm|reps.
  // Session-volume PRs are reported separately as {exerciseId, kinds:['volume']}.
  function detectPRs(priorWorkouts, workout) {
    var found = [];
    (workout.entries || []).forEach(function (entry) {
      var prior = records(priorWorkouts, entry.exerciseId);
      var maxW = prior.heaviest ? prior.heaviest.weightKg : 0;
      var maxE = prior.bestE1rm ? prior.bestE1rm.e1rm : 0;
      var repsAt = {}; Object.keys(prior.repsAtWeight).forEach(function (k) { repsAt[k] = prior.repsAtWeight[k].reps; });
      var vol = 0;
      (entry.sets || []).forEach(function (s, i) {
        if (!countsForRecords(s)) return;
        vol += s.weightKg * s.reps;
        var kinds = [];
        if (s.weightKg > maxW) { kinds.push('heaviest'); maxW = s.weightKg; }
        var e1 = epley(s.weightKg, s.reps);
        if (e1 > maxE) { kinds.push('e1rm'); maxE = e1; }
        var k = String(s.weightKg);
        if (k in repsAt ? s.reps > repsAt[k] : false) { kinds.push('reps'); }
        if (!(k in repsAt) || s.reps > repsAt[k]) repsAt[k] = s.reps;
        if (kinds.length) found.push({ exerciseId: entry.exerciseId, setIndex: i, kinds: kinds });
      });
      var pv = prior.bestVolume ? prior.bestVolume.volume : 0;
      if (vol > 0 && prior.bestVolume && vol > pv) found.push({ exerciseId: entry.exerciseId, setIndex: -1, kinds: ['volume'] });
    });
    return found;
  }

  // Monday-start ISO-ish week key in local time: YYYY-MM-DD of that Monday.
  function weekStart(ts) {
    var d = new Date(ts);
    var day = (d.getDay() + 6) % 7; // Mon=0
    var m = new Date(d.getFullYear(), d.getMonth(), d.getDate() - day);
    return m.getTime();
  }
  function weeklySummary(workouts) {
    var map = {};
    workouts.forEach(function (w) {
      var k = weekStart(w.startedAt);
      var o = map[k] || (map[k] = { weekStart: k, workouts: 0, volume: 0 });
      o.workouts++; o.volume += workoutVolume(w);
    });
    return Object.keys(map).map(function (k) { return map[k]; }).sort(function (a, b) { return a.weekStart - b.weekStart; });
  }

  return { epley: epley, countsForRecords: countsForRecords, setVolume: setVolume, entryVolume: entryVolume,
    workoutVolume: workoutVolume, workoutSetCount: workoutSetCount, exerciseSessions: exerciseSessions,
    records: records, detectPRs: detectPRs, weekStart: weekStart, weeklySummary: weeklySummary };
});
