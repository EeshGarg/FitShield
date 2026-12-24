/* All user-visible strings live here. English only for now; add a locale by adding a table. */
(function (root, factory) {
  var api = factory();
  if (typeof module === 'object' && module.exports) module.exports = api;
  else { root.WK = root.WK || {}; root.WK.i18n = api; }
})(typeof self !== 'undefined' ? self : this, function () {
  'use strict';
  var TABLES = {
    en: {
      appName: 'Lift Log', tagline: 'A private workout log that never leaves your device.',
      navWorkout: 'Workout', navRoutines: 'Routines', navExercises: 'Exercises', navHistory: 'History', navProgress: 'Progress', navSettings: 'Settings',
      startEmpty: 'Start empty workout', startFromRoutine: 'Start {name}', resumeWorkout: 'Resume workout', noActive: 'No workout in progress.',
      workoutInProgress: 'Workout in progress', finish: 'Finish workout', discard: 'Discard workout', confirmDiscard: 'Discard this workout? Its sets will be lost.',
      confirmFinishEmpty: 'No sets are marked done. Finish anyway?', workoutName: 'Workout name', addExercise: 'Add exercise', removeExercise: 'Remove {name}',
      addSet: 'Add set', removeSet: 'Remove set {n}', setN: 'Set {n}', setType: 'Set type', weight: 'Weight ({unit})', reps: 'Reps', done: 'Done', markDone: 'Mark set {n} done',
      typeNormal: 'Normal', typeWarmup: 'Warm-up', typeDrop: 'Drop', typeFailure: 'Failure',
      restTimer: 'Rest timer', startRest: 'Start rest', restDone: 'Rest finished', skipRest: 'Skip', plus15: '+15 s', minus15: '-15 s', restRemaining: 'Rest remaining {time}',
      previous: 'Previous', newPr: 'New record: {kinds}', prHeaviest: 'heaviest weight', prE1rm: 'estimated 1RM', prReps: 'most reps at weight', prVolume: 'session volume',
      routines: 'Routines', newRoutine: 'New routine', editRoutine: 'Edit routine', routineName: 'Routine name', targetSets: 'Target sets', saveRoutine: 'Save routine', deleteRoutine: 'Delete routine', confirmDeleteRoutine: 'Delete this routine? Past workouts are kept.',
      moveUp: 'Move {name} up', moveDown: 'Move {name} down', noRoutines: 'No routines yet.', exercisesCount: '{n} exercises',
      exercises: 'Exercises', searchExercises: 'Search exercises', allMuscles: 'All muscles', newExercise: 'New custom exercise', exerciseName: 'Name', muscle: 'Muscle group', equipment: 'Equipment', saveExercise: 'Save exercise', custom: 'Custom', pick: 'Choose', cancel: 'Cancel', close: 'Close',
      history: 'History', noHistory: 'No finished workouts yet.', duration: 'Duration', volume: 'Volume', sets: 'Sets', date: 'Date', delete: 'Delete', confirmDeleteWorkout: 'Delete this workout permanently?', back: 'Back',
      exerciseStats: 'Exercise stats', e1rm: 'Estimated 1RM (Epley)', bestE1rm: 'Best estimated 1RM', heaviest: 'Heaviest weight', bestVolume: 'Best session volume', repsAtWeight: 'Most reps at a weight', noData: 'No completed sets yet.',
      progress: 'Progress', chooseExercise: 'Choose an exercise', e1rmOverTime: 'Estimated 1RM over time', volumeOverTime: 'Volume over time', weeklyWorkouts: 'Workouts per week', weeklyVolume: 'Volume per week', chartNeedsTwo: 'Log this exercise in at least two workouts to see a trend.',
      settings: 'Settings', units: 'Weight units', defaultRest: 'Default rest (seconds)', exportJson: 'Export backup (JSON)', exportCsv: 'Export sets (CSV)', importJson: 'Import backup (JSON)', importMerge: 'Merge into my data', importReplace: 'Replace my data', importOk: 'Imported {n} workouts.', importFail: 'Import rejected: {reason}', confirmReplace: 'Replace ALL current data with this file? A copy of your current data is kept for recovery.',
      storageProblem: 'Saved data could not be read ({reason}). Your original data was left untouched; export or contact the maintainer before continuing.', saveFailed: 'Could not save: {reason}', savedLocal: 'Stored only on this device.',
      skipToContent: 'Skip to content', yes: 'Yes', no: 'No', untitled: 'Workout', kg: 'kg', lb: 'lb',
      bridgeTitle: 'Before you order', bridgeBody: 'Ten minutes of lifting first? You can still order afterwards.'
    }
  };
  var current = 'en';
  function setLocale(l) { if (TABLES[l]) current = l; return current; }
  function t(key, params) {
    var s = (TABLES[current] && TABLES[current][key]) || TABLES.en[key] || key;
    return s.replace(/\{(\w+)\}/g, function (m, k) { return params && params[k] != null ? String(params[k]) : m; });
  }
  return { t: t, setLocale: setLocale, TABLES: TABLES };
});
