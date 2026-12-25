/* Seed exercise library, written for this project (no third-party database).
   Ids are stable slugs: never rename one once released, or history detaches. */
(function (root, factory) {
  var api = factory();
  if (typeof module === 'object' && module.exports) module.exports = api;
  else { root.WK = root.WK || {}; root.WK.exercises = api; }
})(typeof self !== 'undefined' ? self : this, function () {
  'use strict';
  var MUSCLES = ['chest', 'back', 'shoulders', 'biceps', 'triceps', 'forearms', 'quads', 'hamstrings', 'glutes', 'calves', 'core', 'full body', 'cardio'];
  var EQUIPMENT = ['barbell', 'dumbbell', 'machine', 'cable', 'bodyweight', 'kettlebell', 'band', 'other'];

  // [id, name, muscle, equipment]
  var RAW = [
    ['barbell-bench-press', 'Barbell Bench Press', 'chest', 'barbell'],
    ['incline-barbell-press', 'Incline Barbell Press', 'chest', 'barbell'],
    ['dumbbell-bench-press', 'Dumbbell Bench Press', 'chest', 'dumbbell'],
    ['incline-dumbbell-press', 'Incline Dumbbell Press', 'chest', 'dumbbell'],
    ['dumbbell-fly', 'Dumbbell Fly', 'chest', 'dumbbell'],
    ['cable-crossover', 'Cable Crossover', 'chest', 'cable'],
    ['machine-chest-press', 'Machine Chest Press', 'chest', 'machine'],
    ['push-up', 'Push-Up', 'chest', 'bodyweight'],
    ['chest-dip', 'Chest Dip', 'chest', 'bodyweight'],
    ['deadlift', 'Deadlift', 'back', 'barbell'],
    ['barbell-row', 'Barbell Row', 'back', 'barbell'],
    ['one-arm-dumbbell-row', 'One-Arm Dumbbell Row', 'back', 'dumbbell'],
    ['pull-up', 'Pull-Up', 'back', 'bodyweight'],
    ['chin-up', 'Chin-Up', 'back', 'bodyweight'],
    ['lat-pulldown', 'Lat Pulldown', 'back', 'cable'],
    ['seated-cable-row', 'Seated Cable Row', 'back', 'cable'],
    ['t-bar-row', 'T-Bar Row', 'back', 'barbell'],
    ['machine-row', 'Machine Row', 'back', 'machine'],
    ['back-extension', 'Back Extension', 'back', 'bodyweight'],
    ['overhead-press', 'Overhead Press', 'shoulders', 'barbell'],
    ['dumbbell-shoulder-press', 'Dumbbell Shoulder Press', 'shoulders', 'dumbbell'],
    ['lateral-raise', 'Lateral Raise', 'shoulders', 'dumbbell'],
    ['front-raise', 'Front Raise', 'shoulders', 'dumbbell'],
    ['rear-delt-fly', 'Rear Delt Fly', 'shoulders', 'dumbbell'],
    ['face-pull', 'Face Pull', 'shoulders', 'cable'],
    ['upright-row', 'Upright Row', 'shoulders', 'barbell'],
    ['barbell-shrug', 'Barbell Shrug', 'shoulders', 'barbell'],
    ['barbell-curl', 'Barbell Curl', 'biceps', 'barbell'],
    ['dumbbell-curl', 'Dumbbell Curl', 'biceps', 'dumbbell'],
    ['hammer-curl', 'Hammer Curl', 'biceps', 'dumbbell'],
    ['preacher-curl', 'Preacher Curl', 'biceps', 'machine'],
    ['cable-curl', 'Cable Curl', 'biceps', 'cable'],
    ['close-grip-bench-press', 'Close-Grip Bench Press', 'triceps', 'barbell'],
    ['triceps-pushdown', 'Triceps Pushdown', 'triceps', 'cable'],
    ['overhead-triceps-extension', 'Overhead Triceps Extension', 'triceps', 'dumbbell'],
    ['skull-crusher', 'Skull Crusher', 'triceps', 'barbell'],
    ['bench-dip', 'Bench Dip', 'triceps', 'bodyweight'],
    ['wrist-curl', 'Wrist Curl', 'forearms', 'barbell'],
    ['farmer-carry', 'Farmer Carry', 'forearms', 'dumbbell'],
    ['back-squat', 'Back Squat', 'quads', 'barbell'],
    ['front-squat', 'Front Squat', 'quads', 'barbell'],
    ['goblet-squat', 'Goblet Squat', 'quads', 'kettlebell'],
    ['leg-press', 'Leg Press', 'quads', 'machine'],
    ['leg-extension', 'Leg Extension', 'quads', 'machine'],
    ['walking-lunge', 'Walking Lunge', 'quads', 'dumbbell'],
    ['bulgarian-split-squat', 'Bulgarian Split Squat', 'quads', 'dumbbell'],
    ['romanian-deadlift', 'Romanian Deadlift', 'hamstrings', 'barbell'],
    ['lying-leg-curl', 'Lying Leg Curl', 'hamstrings', 'machine'],
    ['seated-leg-curl', 'Seated Leg Curl', 'hamstrings', 'machine'],
    ['good-morning', 'Good Morning', 'hamstrings', 'barbell'],
    ['hip-thrust', 'Hip Thrust', 'glutes', 'barbell'],
    ['glute-bridge', 'Glute Bridge', 'glutes', 'bodyweight'],
    ['cable-kickback', 'Cable Kickback', 'glutes', 'cable'],
    ['standing-calf-raise', 'Standing Calf Raise', 'calves', 'machine'],
    ['seated-calf-raise', 'Seated Calf Raise', 'calves', 'machine'],
    ['plank', 'Plank', 'core', 'bodyweight'],
    ['hanging-leg-raise', 'Hanging Leg Raise', 'core', 'bodyweight'],
    ['cable-crunch', 'Cable Crunch', 'core', 'cable'],
    ['ab-wheel-rollout', 'Ab Wheel Rollout', 'core', 'other'],
    ['russian-twist', 'Russian Twist', 'core', 'bodyweight'],
    ['kettlebell-swing', 'Kettlebell Swing', 'full body', 'kettlebell'],
    ['burpee', 'Burpee', 'full body', 'bodyweight'],
    ['power-clean', 'Power Clean', 'full body', 'barbell'],
    ['rowing-machine', 'Rowing Machine', 'cardio', 'machine'],
    ['jump-rope', 'Jump Rope', 'cardio', 'other']
  ];

  var SEED = RAW.map(function (r) { return Object.freeze({ id: r[0], name: r[1], muscle: r[2], equipment: r[3], custom: false }); });

  function all(customExercises) { return SEED.concat(customExercises || []); }
  function byId(customExercises) {
    var m = {}; all(customExercises).forEach(function (e) { m[e.id] = e; }); return m;
  }
  function search(list, query, muscle) {
    var q = String(query || '').trim().toLowerCase();
    return list.filter(function (e) {
      return (!muscle || e.muscle === muscle) && (!q || e.name.toLowerCase().indexOf(q) !== -1 || e.equipment.indexOf(q) !== -1 || e.muscle.indexOf(q) !== -1);
    }).sort(function (a, b) { return a.name.localeCompare(b.name); });
  }

  return { SEED: SEED, MUSCLES: MUSCLES, EQUIPMENT: EQUIPMENT, all: all, byId: byId, search: search };
});
