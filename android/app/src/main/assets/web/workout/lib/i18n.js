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
      minus15Label: 'Subtract 15 seconds from rest', plus15Label: 'Add 15 seconds to rest', timeSecs: 'Time (s)', changeType: 'Tap to change set type', elapsed: 'Elapsed',
      workoutNote: 'Workout notes', supersetN: 'Superset {g}', exerciseNote: 'Notes', exerciseNoteFor: 'Notes for {name}', restSecondsFor: 'Rest (s)', restFor: 'Rest seconds for {name}',
      trackBy: 'Track', trackByFor: 'Track {name} by', trackReps: 'Weight and reps', trackTime: 'Time', weightReps: 'Weight ({unit}) x reps', addSetTo: 'Add set to {name}',
      linkNext: 'Superset with next', unlinkNext: 'Unlink from next', linkNextFor: 'Superset {name} with the next exercise', unlinkNextFor: 'Unlink {name} from the next exercise',
      linked: 'Exercises linked as a superset', unlinked: 'Superset link removed', superset: 'Superset',
      workoutComplete: 'Workout complete', newPrs: 'New records', noNewPrs: 'No new records this time.', saveAsRoutine: 'Save as routine',
      mostReps: 'Most reps', sessions: 'sessions', start: 'Start', edit: 'Edit', duplicate: 'Duplicate', open: 'Open',
      historyView: 'History view', tab_workouts: 'Workouts', tab_records: 'Records', tab_volume: 'Volume',
      weekOf: 'Week of {date}', weekSummary: '{n} workouts, {volume}, {sets} sets', weeklyVolumeFor: 'Weekly volume: {muscle}', latestWeekByMuscle: 'Latest week by muscle group',
      workoutSettings: 'Workout', backup: 'Backup', copyJson: 'Copy backup text', importFile: 'Import backup file', importPaste: 'Or paste backup text', importMode: 'Import mode', importPasteGo: 'Import pasted text',
      savedCopies: 'Saved copies', restore: 'Restore', downloadRaw: 'Download stored data as-is', retry: 'Try again', restoreLatest: 'Restore latest saved copy', startFresh: 'Start fresh', startFreshNote: 'Start fresh keeps a verbatim copy of the unreadable data under Saved copies first.',
      restStarted: 'Rest started, {time}', restTenSeconds: 'Ten seconds of rest left', exportStarted: 'Export started', copyUnavailable: 'Copying is not available here. Use the export button instead.', copied: 'Copied to clipboard',
      workoutStarted: 'Workout started', setRemoved: 'Set removed', confirmRemoveExercise: 'Remove {name} and its sets from this workout?', added: 'Added {name}', restSkipped: 'Rest skipped',
      workoutFinished: 'Workout finished', routineSaved: 'Routine saved', workoutDiscarded: 'Workout discarded', routineDuplicated: 'Created {name}', routineDeleted: 'Routine deleted',
      restored: 'Saved copy restored. The data it replaced was kept as another saved copy.', startedFresh: 'Started fresh. Your previous data is kept under Saved copies.',
      droppedRecords: 'Some old records could not be converted and were left in the backup copy: {n}', migrated: 'Your data was updated to the newest format. A copy of the original is kept.',
      restNotifTitle: 'Rest finished', restNotifText: 'Time for your next set.',
      exportSaved: 'File saved.', exportCancelled: 'Export cancelled. Nothing was saved.', importTooLarge: 'That file is larger than 5 MB, so it was not read. Backups are far smaller; check you chose the right file.',
      saveFail_invalid_mime: 'This file type cannot be saved. Nothing was saved.', saveFail_invalid_name: 'The file name is not allowed. Nothing was saved.', saveFail_too_large: 'The export is larger than 5 MB and cannot be saved here. Nothing was saved.',
      saveFail_busy: 'Another save is still open. Finish or cancel it, then try again.', saveFail_write_failed: 'The file could not be written. Nothing was saved; try another location.', saveFail_no_handler: 'This device has no app to save files. Use Copy backup text instead.', saveFail_generic: 'The file could not be saved. Nothing was saved.',
      nativeFail_setWorkoutRest: 'The rest alert could not be set. The timer on this page still works.', nativeFail_setWorkoutRestText: 'The rest alert text could not be set. The timer on this page still works.', nativeFail_setWorkoutActive: 'Keeping the screen on during a workout is unavailable.',
      updatedElsewhere: 'Workout data was updated in another window.', mergedElsewhere: 'Another window changed your data. Both sets of changes were combined and its copy was kept under Saved copies.',
      mergedSettingsKept: 'Another window changed your data. Both were combined; your settings from this window were kept, and the other window\'s settings are in Saved copies.',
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
