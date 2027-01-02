# Parallelism and concurrency

What runs concurrently in FitShield's engineering process and in the product,
what was measured, and what was decided. Numbers are wall-clock from a loaded
developer machine (24 logical CPUs, ~3 GiB of 31 GiB free) unless marked CI;
treat them as orders of magnitude, not budgets. Deterministic budgets live in
`test/performance-budgets.test.js`.

## 1. Engineering process: `npm test`

### Baseline

`tools/run-tests.js` runs one `node --test` over `test/*.test.js` (82 files).
`node --test` runs each file in its own process and, with no flag, runs
`availableParallelism() - 1` of them at once, whatever the memory. Several files
start Firefox (`tools/lib/bidi.js`) or a large `vm` context
(`test/helpers/background-harness.js`); 23 at once on a 24-CPU machine with
little free RAM swaps.

CI baseline (green run on `main`, 4 vCPU / 16 GB runner, from the Actions log):

| Step | Node 24 | Node 22 |
| --- | --- | --- |
| Tests | 8 min 31 s | 8 min 50 s |
| Packages (`build.js`) | 2 min 39 s | about the same |
| Validators | 42 s | about the same |

### Policy (implemented)

`tools/lib/test-concurrency.js`, a pure function:

    concurrency = min(cpus - 1, floor((freeRAM - 2 GiB) / 768 MiB)), floor 1

- `FS_TEST_CONCURRENCY=<n>` overrides it; `FS_TEST_FILE_MB=<n>` changes the
  per-file budget; an explicit `--test-concurrency` argument wins over both.
- The choice and the reason are printed to stderr at start
  (`test-run: file concurrency 2 (memory (2 by RAM, 23 by CPU); 3576 MiB free)`).
  `node tools/run-tests.js --dry-run` prints it and runs nothing.
- CI: 4 vCPU, about 14 GiB free gives min(3, 15) = 3, which is Node's own
  default, so CI scheduling is unchanged. A runner with less free memory is
  bounded instead of swapping.
- Determinism: the value affects scheduling only. Files stay process-isolated,
  and the tree guard (tracked files unchanged after the run) still applies.
  `test/test-concurrency.test.js` pins the function and the `--dry-run` path.

Local effect, six cheap files (`accent-contrast`, `android-alternatives`,
`property-worker`, `performance-budgets`, `tools`, `test-concurrency`), same
machine, back to back:

| `--test-concurrency` | wall time |
| --- | --- |
| 1 | 34.4 s |
| 2 | 17.6 s |
| 3 | 19.7 s |

Two-way parallelism halves the time; a third process gave nothing on this
loaded machine, which is the case for bounding rather than maximising.

### Serialising the browser files: not done

The files that launch Firefox (`bidi-newpage-after-close`, `firefox-gate`,
`firefox-todays-flows`, `layout-contract`, `security-verification-1..4`, and
`chromium-suspension`, which does not launch Chromium) could be run in a
second, lower-concurrency pass. That was not implemented: Chromium and Firefox
launches are forbidden on this machine for now, so no before/after number
exists, and a two-pass run would split the TAP record and the tree guard. Node
already serialises the subtests inside those files (`concurrency: 1`), and
`tools/lib/bidi.js` gives each session its own profile and port. The memory
bound above is the control that applies today. Measure on a quiet CI runner
before adding a second pass: run the eight files with `FS_TEST_CONCURRENCY=1`
against the default and compare step time.

Note: the security-verification browser file was measured above as a single
file, so that one file set a floor the browser group could not split below. It
has since been split into `security-verification-1..4` (see
`test/security-verification-*.test.js`), which removes that one-file floor. No
timing for the split files is recorded here, so the serialising question above
is still unmeasured.

## 2. Product hot paths

`npm run bench:hotpaths` (`tools/bench-hotpaths.js`) measures each path in Node
against the real worker, engine and data. Median of 15 runs after a warm-up,
on the loaded machine; "ms" includes file reads where the path reads files.

| Path | Size | Median | Min |
| --- | --- | --- | --- |
| Blocklist JSON parse | 2 files, 2,505 brands | 8.0 ms | 5.8 ms |
| `buildSiteRecords` | 2,505 entries | 6.9 ms | 5.6 ms |
| `createRules` (catalog plus rules, real worker) | 2,505 rules | 5.9 ms | 3.1 ms |
| `normalizeCustomSites` | 500 entries (the cap) | 1.4 ms | 1.0 ms |
| `normalizeCustomSites` | 5,000-line paste (cut to 500) | 1.0 ms | 0.9 ms |
| `readSettings` | defaults plus 500 custom sites | 1.7 ms | 1.2 ms |
| Locale `messages.json` parse | `en`, 86 KB (the largest) | 0.7 ms | 0.6 ms |
| `android-packages.json` parse | 1,512 packages, 416 KB | 1.3 ms | 1.2 ms |
| Android package match | 10,000 lookups | 0.6 ms | 0.4 ms |

### Decisions

Every path is under 10 ms for its full real-world size, and the whole cold
start (parse, records, rules) is about 20 ms. All stay sequential.

- **Rule generation, blocklist parse, record build.** Runs in the MV3 service
  worker. A `Worker` would cost more to start and to copy 2,505 rules back
  (structured clone) than the work itself, a service worker cannot depend on a
  dedicated worker surviving its own termination, and the rule update is a single
  `updateDynamicRules` call that must be atomic anyway. Blocklists are already
  fetched with `Promise.all`, the only part that waits on I/O. Batching is also
  wrong here: Chrome rejects a whole update on one invalid rule, so splitting the
  set would turn an all-or-nothing guarantee into a partial one. The earlier
  caching work (one filter Set per pass, string concatenation instead of
  `URL`, see the comments in `createRules` and `getRuleCatalog`) already removed
  the avoidable cost.
- **Custom-list normalisation.** The cap is 500 accepted sites: the loop stops
  once it has them, so later entries are not parsed. Refused and repeated entries
  before that point are each examined, so their cost grows with the list. A
  stored list is normally already normalised. A cache would add invalidation
  surface for no gain.
- **i18n load.** One 86 KB JSON parse per page load, under 1 ms, fetched once
  and kept (`i18n.js`). Nothing to parallelise.
- **Android package matching.** A `HashMap` lookup, O(1), on the accessibility
  event path. That path must not allocate threads or take locks per event; the
  matcher is parsed once per process (`PackageBlocklist.shared`) and read-only
  afterwards, so concurrent readers need no synchronisation. The one-time parse
  of 416 KB with `org.json` is in the same range as the JS figure above (low
  milliseconds; not measured on a device here).
- **SIMD / typed-array tricks.** Not applicable: the work is hash lookups and
  small string normalisation, not numeric bulk data.

### Investigation target with a number

Device-side cost of `PackageBlocklist.fromAssets` (org.json parse of 416 KB on a
low-end phone) is not measurable on this machine. If it exceeds about 50 ms on
a reference device, parse on a background thread at `Application.onCreate`
rather than lazily on first accessibility event. The measurement needs a
physical device or an emulator run.

## 3. Concurrency models in use

| Where | Model | Why |
| --- | --- | --- |
| `npm test` | process per file, bounded by CPU and RAM | isolation, deterministic results |
| Inside a test file | `concurrency: 1` for browser subtests | one profile, one port |
| Extension worker | single event loop; `Promise.all` for blocklist fetches; serialised refresh chain | one writer for DNR rules |
| Android | accessibility callbacks on the main thread; read-only shared matcher | no per-event allocation or locks |
