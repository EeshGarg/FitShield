# FossFit exercise library

`exercises.json` is an original exercise library for the FossFit workout-tracker
exploration. Every name, step and tag was written from scratch for this
project. Nothing was copied or adapted from any other app, website or
database, and no images or media are included. Names are standard generic
exercise names.

The content is released under the repository's data licence; see
[`DATA_LICENSE.md`](../../DATA_LICENSE.md).

## Fields

`id` (stable kebab-case, never rename), `name`, `muscle` (legacy single group
used by `workout/lib/exercises.js`), `primary`, `secondary`, `equipment`,
`mechanic`, `force`, `category`, `tracking`, `pattern` (movement pattern used
to link substitutions), `substitutions` (ids with the same primary muscle and
pattern but different equipment; may be empty when no alternative exists),
`contraindications` and `steps`. The allowed values are listed under `enums`
in the file.

- `contraindications` is a factual "loads this joint heavily" signal for
  injury-aware exclusion. It is not medical advice.
- `steps` are 3 to 6 short, plain-language sentences covering setup, the
  movement and a safety cue. They never rely on images.

`test/fossfit-exercises-data.test.js` enforces the rules above.
