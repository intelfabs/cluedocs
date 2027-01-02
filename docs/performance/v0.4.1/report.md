# ClueDocs v0.4.1 — decision 5 preview/source-flow timing (specialist C)

Scope: backend-observable preview work for the add-sources flow only. No search,
normalization, extraction, index, schema, identity, saved-search, copy/export or
frontend code was touched. No commit, tag, push or publish was made.

Evidence files (same directory):

- `before.json` — probe built against the unmodified baseline core (`a621f0e` sources)
- `after.json` — probe built against the modified core (`engine.rs`, `pathing.rs`, `store.rs`)
- probe: `crates/cluedocs-core/examples/cluedocs_v041_perf.rs`
- runner: `scripts/cluedocs_v041_perf.ps1`

## 1. Method

- Build: `cargo build --release -p cluedocs-core --example cluedocs_v041_perf`
  (release profile, `rustc 1.94.1`), run with
  `--root %TEMP%\cluedocs_v041_perf --out docs/performance/v0.4.1\<label>.json --label <label> --reps 9 --stage-reps 5`.
- Machine: Intel Core Ultra 7 258V, 8 cores / 8 logical processors, 32 GB RAM,
  Windows 11 Home 10.0.26300. Scratch root and all SQLite databases live outside
  the repository under the temp directory; each scenario uses its own fresh data
  directory (`CLUEDOCS_DATA_DIR` equivalent). Fixtures are deterministic synthetic
  files written by the probe; no user documents are read.
- The probe's stdout report contains only counts, digests and timings — no
  absolute paths and no document content.
- "Before" binary: baseline core files restored with `git checkout --` (verified
  `git diff --stat -- crates/cluedocs-core/src` empty), the same probe compiled,
  the binary saved as `target/release/examples/cluedocs_v041_perf_baseline.exe`.
  "After" binary: the modified core, same probe source. Same scratch root, same
  fixtures, same arguments.
- Preview call measured: `Engine::preview_sources_for_destination(...)` — exactly
  what the Tauri `preview_sources` command calls. Per scenario: one first call
  with no warm-up, one warm-up call, then 9 timed calls (the ~23k tree uses 2
  timed calls; the scan-stage traversal it runs once). Stage-isolation timings: 5
  repetitions (scan stage once for the 23k tree).
- The `stageMs.scanFolder` entries time `pathing::scan_folder` — the full scan
  (physical-identity probe included) that `add_sources` and `refresh_library`
  use — in both the before and after build, to show that shared scan is
  unchanged. They are not the preview's own traversal time in the after build.
- Probe harness constraint: `pdfium-render`'s global engine cannot be initialized
  twice in one process, and the probe opens several Engines. The probe points
  `CLUEDOCS_PDFIUM_PATH` at a non-file sentinel so PDF extraction is unavailable;
  no measured scenario extracts a PDF (single/small flows index only TXT/MD or
  unsupported files). `Engine::open` itself is not changed.
- Fixtures:
  - `single`: 1 TXT file.
  - `small`: 12 files in 2 subfolders — 10 supported (TXT/MD), 2 unsupported (XYZ/PNG).
  - `big` (~23k-entry mixed tree): 20 groups × 10 subfolders × 114 files = 22,800
    files + 220 folders = 23,020 entries. Extension cycle TXT,TXT,TXT,MD,MD,DOCX,PDF,XYZ,CSV,PNG
    → 15,960 supported, 6,840 unsupported.
  - Populated database: 3 libraries, 22,800 documents total — `Synthetic Destination`
    9 groups (10,260 docs, 9 folder sources), `Synthetic Other A` 8 groups (9,120),
    `Synthetic Other B` 3 groups (3,420); documents are in their pending (supported)
    or unsupported rows with `physical_file_key` NULL, `block_count` 0. The template
    is written with direct row inserts that mirror `add_sources`' pending layout (to
    avoid five untimed, multi-minute identity scans of 22.8k files) and each
    scenario starts from a private byte copy of the checkpointed template.
  - Populated-scenario inputs (3): an existing destination file addressed
    directly (`big/grp00/sub00/f00000.txt`), an existing Other-A file
    (`big/grp10/sub00/f11400.txt`), and `pop-input` (N1.TXT, N2.MD, N3.XYZ).

## 2. Preview request → reply, before vs after (ms)

| scenario | before first | before repeated median (min–max) | after first | after repeated median (min–max) | repeated-median change |
| --- | ---: | ---: | ---: | ---: | ---: |
| single_file (empty DB) | 2.41 | 3.73 (1.61–5.19) | 1.29 | 1.18 (1.05–3.23) | 3.7 → 1.2 (fixed-cost dominated) |
| small_folder (empty DB) | 61.09 | 57.69 (47.06–73.49) | 2.82 | 1.72 (1.54–4.70) | 33× faster |
| mixed_tree_23k (empty DB) | 105,604.24 | 92,283.17 (65,920.45–92,283.17), n=2 | 1,073.68 | 1,185.19 (1,004.93–1,185.19), n=2 | 78× faster (first call 98×) |
| small input vs populated DB, existing destination | 53.98 | 57.35 (53.13–62.08) | 1.90 | 1.61 (1.45–2.87) | 36× faster |
| small input vs populated DB, new library | 57.32 | 59.07 (56.73–63.12) | 1.80 | 1.78 (1.40–3.04) | 33× faster |
| one new file vs populated DB, existing destination | 51.23 | 50.10 (47.93–52.05) | 1.29 | 1.26 (1.15–2.37) | 40× faster |

Wall time of the whole probe process (fixtures already on disk, fresh scratch and
template): before 402.5 s, after 51.2 s. Per-scenario repeat samples are in the
JSON (`preview.repeated.samplesMs`).

### Where the before wait came from (measured parts, medians)

| scenario | preview total | resolve inputs | traversal/metadata | DB lookups (parts) | JSON serialize | reply bytes |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| single_file | 3.73 | 0.055 | 0 (file: resolve only) | conn open 0.94, others < 0.02 | 0.001 | 534 |
| small_folder | 57.69 | 0.15 | full scan 48.87 (12 files) | conn open 2.05, others < 0.02 | 0.001 | 517 |
| mixed_tree_23k | 92,283 | 0.05 | full scan 48,550 (22,800 files, 1 sample) | < 0.01 | 0.005 | 529 |
| pop_small_existing_dest | 57.35 | 0.26 | full scan 4.72 (3 files) | listLibraries 15.97, getLibrarySummary(dest) 7.55, overlapRows 17.31 (12,540 rows), pathKeys 1.61 (10,260 rows), sources 0.02, conn 0.53 | 0.003 | 1,664 |
| pop_small_new_dest | 59.07 | 0.24 | full scan 4.91 | listLibraries 16.76, overlapRows 31.76 (22,800 rows), conn 0.74 | 0.003 | 2,038 |
| pop_single_new_file | 50.10 | 0.08 | 0 (file) | listLibraries 16.41, getLibrarySummary(dest) 7.38, overlapRows 17.09 (12,540 rows), pathKeys 1.33 (10,260 rows), conn 0.68 | 0.001 | 537 |

Interpretation:

- Folder previews were dominated by `scan_folder`: for every file it computed the
  physical file identity (`pathing::physical_file_key`: `symlink_metadata`,
  `GetVolumePathNameW`, `GetDriveTypeW`, `GetVolumeNameForVolumeMountPointW`,
  `CreateFileW`, `GetFinalPathNameByHandleW` + volume GUID resolve,
  `GetFileInformationByHandleEx`). On this machine one such probe costs several
  hundred microseconds to milliseconds under real-time scanning, so 12 files cost
  ~49 ms and 22,800 files cost ~50–105 s per preview. The preview response never
  reads `physical_file_key`; the probe opened every candidate file for nothing.
- Populated-database previews were dominated by full reads the preview then
  filtered in memory: all library summaries (coverage, source counts, MAX(indexed_at)),
  the destination's entire `path_key` list, and every document row outside the
  destination — for a handful of candidate keys. Serialization was ≤ 0.005 ms and
  the JSON reply is 0.5–2 KB in every scenario.
- Single-file previews are already at the noise floor (connection open + fixed
  call overhead).

## 3. Changes (preview-only; exact hunks)

All hunks are in the three owned shared files; `crates/cluedocs-core/src/engine.rs`,
`pathing.rs`, `store.rs`. No search/normalization module, schema, migration,
index, `add_sources`, `prepare_source`, `refresh_library`, listing, counting,
export or copy code was changed. `git diff --numstat -- crates/cluedocs-core/src`:
`engine.rs +41/-25`, `pathing.rs +38/-3`, `store.rs +129/-0` (208 insertions,
28 deletions); `tests/integration.rs +251/-0` (one new test).

`engine.rs`

1. Import list: adds `scan_folder_for_preview`; removes the now-unused
   `list_document_overlap_rows` and `list_document_path_keys` names.
2. `preview_sources_for_destination`:
   - destination existence: `get_library_summary(&conn, id)?` → primary-key
     `store::require_library_exists(&conn, id)?` (same `NotFound` error; the
     summary's coverage/count fields were never used);
   - `list_libraries(&conn)` → `store::list_library_ids(&conn)` for the
     `existing_library_ids` set (same ids; no per-library aggregates);
   - destination source keys: `list_sources` + `path_key(&source.path)` →
     `store::list_source_path_keys(&conn, id)` (same `path_key` function applied
     to the same stored source paths);
   - candidate document keys are collected from all valid candidates before the
     classification loop (same set the loop built before), then destination
     membership is fetched with `store::list_document_path_keys_among(&conn, id, &keys)`
     instead of `list_document_path_keys` (all keys in the destination);
   - overlap rows: `list_document_overlap_rows(&conn, excluded)` →
     `store::list_document_overlap_rows_among(&conn, destination, &existing_library_ids, &would_add_keys)`
     (only keys that would actually be added, only existing libraries). The
     on-row filters (`existing_library_ids.contains`, destination skip,
     `would_add_source.get`, `seen_overlaps` dedupe) and the push logic are
     unchanged.
3. `scan_preview_sources`: folder branch calls `scan_folder_for_preview` instead
   of `scan_folder`. Nothing else in that function changes.

`pathing.rs`

1. `make_scanned` takes `probe_physical_identity: bool`; `physical_file_key` is
   computed only when true (otherwise `None`). Every other field is identical.
2. `scan_folder` is now a wrapper for `scan_folder_inner(..., true)` (full scan
   with identity, as before). New `scan_folder_for_preview` wraps
   `scan_folder_inner(..., false)`; it shares the entire walker, sorting,
   metadata/reparse/cloud checks, warnings, format/size classification, relative
   paths and `path_key`s. `scan_file` passes `true` (unchanged behaviour).
   No preview-only change to which entries are visited, sorted or reported.

`store.rs` (new preview-only functions; no existing function edited)

1. `list_library_ids`: same ORDER BY as `list_libraries`, ids only.
2. `require_library_exists`: `SELECT 1 FROM libraries WHERE id = ?1`, else `NotFound`.
3. `list_source_path_keys`: `SELECT path FROM sources WHERE library_id = ?1` mapped
   through `pathing::path_key`.
4. `list_document_path_keys_among`: membership probe `WHERE library_id = ?1 AND
   path_key IN (...)`, chunked at 900 bind parameters, answered through the
   existing `UNIQUE(library_id, path_key)` index.
5. `list_document_overlap_rows_among`: per existing library (destination skipped)
   the same membership probe, selecting the same five columns via
   `overlap_row_from_db`, then sorted by `(library_id, id)` in Rust — bytewise
   `String` ordering equals SQLite's default BINARY `ORDER BY library_id ASC, id ASC`
   for TEXT; `id` is the primary key so the order is total.

Why skipping the identity probe in preview is behaviour-preserving: the preview
branch of `scan_preview_sources` reads only `path_key`, `pre_status`, `format`,
`size_bytes` and `relative_path`/`display_name` from scanned files. `physical_file_key`
is consumed only by `add_sources` (INSERT) and `refresh_library` (unchanged/identity
logic), both of which still call the full `scan_folder`/`scan_file`. Warnings and
skip decisions are derived from metadata before the identity probe and do not
depend on it. Skipping it also removes an unintended file open during preview
(the probe opens with `FILE_READ_ATTRIBUTES`), consistent with the scan comment's
intent that previews stay cheap and cloud placeholders stay cold.

No schema, index, or migration change; the narrowed queries use the existing
`UNIQUE(library_id, path_key)` index.

## 4. Parity evidence

- `preview.paritySha256` in the JSON is SHA-256 over the complete semantic preview
  output with random IDs replaced by the synthetic library names: every item
  (input, resolvedPath, kind, displayName, isNetwork, format, supportedCount,
  unsupportedCount, totalBytes, warning, error), every count (totalSupported,
  totalUnsupported, validCount, addableCount, newDocumentCount,
  existingDocumentCount, overlapDocumentCount), every overlap (input, resolvedPath,
  library name, displayName, status, in order) and every skipped entry (input,
  reason, in order). Identical before/after in all six scenarios:
  - single_file `0bc8e4e74874353f…`
  - small_folder `7eac239863b6c458…`
  - mixed_tree_23k `b8007dd9355bda94…`
  - pop_small_existing_dest `d0e2288dc67b9cd0…`
  - pop_small_new_dest `95ce11bfa30a5550…`
  - pop_single_new_file `3129d0e21efb13a1…`
- `preview.replyJsonBytes` is identical per scenario before/after (534, 517, 529,
  1664, 2038, 537). `rawReplySha256` differs only because overlap document/library
  UUIDs are random per fresh data directory.
- Counts before = after (valid/supported/unsupported/addable/new/existing/overlap/skipped,
  items with warning/error): single 1/1/0/1/1/0/0/0; small 1/10/2/1/12/0/0/0;
  23k tree 1/15,960/6,840/1/22,800/0/0/0; pop existing 3/4/1/3/4/1/1/0 (1 overlap
  row); pop new 3/4/1/3/5/0/2/0 (2 overlap rows); pop single file 1/1/0/1/1/0/0/0.
  No item carries a warning or error in these fixtures.
- Inside each flow the fresh confirmation preview equals the first preview
  (`confirmationParityWithFirstPreview: true`).
- New regression test
  `v041_preview_narrowed_reads_match_full_reference_across_chunk_boundaries`
  (`crates/cluedocs-core/tests/integration.rs`) covers: 950-document candidate
  sets crossing the 900-key chunk boundary against two other libraries (1,900
  overlaps, asserted equal in order to an independent SQL `(library_id, id)`
  reference of every document outside the destination); mixed selection with
  existing/new/skipped-duplicate/missing inputs; skipped already-registered
  source whose documents still count as existing; legacy `preview_sources` equals
  explicit new-library destination; missing destination is `NotFound`; preview
  leaves libraries/sources/documents/blocks untouched (`immutable_counts`);
  `add_sources` on the same files still stores `physical_file_key` for every
  inserted document (2/2); previewing the freshly added folder reports it as
  already registered with 2 existing documents.
- The 71 unit + 91 integration tests pass, including the new one and all
  pre-existing frozen single-library search/export goldens and search-overlap
  fixtures.

## 5. Confirm → committed row → index start (backend-observable)

Single flow sample per scenario on a fresh data directory; single file and small
folder only. `add_sources` is called with a new library name; `refresh_library`
runs on a worker thread that mirrors the Tauri `start_index` thread and reports
progress; committed row is read through a fresh `Db`/connection while the worker
runs.

| step (ms) | single before | single after | small folder before | small folder after |
| --- | ---: | ---: | ---: | ---: |
| preview request → reply | 1.79 | 1.23 | 44.72 | 1.63 |
| confirmation preview (fresh) | 1.31 | 1.15 | 45.47 | 2.21 |
| `add_sources` (confirm → reply) | 16.22 | 5.53 | 58.56 | 23.75 |
| committed row read via fresh connection | 1.41 | 1.16 | 2.73 | 1.14 |
| add reply → index worker spawned | 0.008 | 0.009 | 0.009 | 0.004 |
| add reply → first index progress (`preparing`) | 5.12 | 1.96 | 3.17 | 2.97 |
| add reply → terminal progress (`complete`) | 16.92 | 5.33 | 107.15 | 25.00 |

- The committed row was observable in every flow: library listed by returned id
  exactly once, detail sources 1 = added sources returned 1, detail documents
  1 (single) / 12 (small) = `totalAddedDocuments`, created/updated timestamps equal
  the add reply, `needsIndexing` true, `skipped` 0.
- Index run: progress events 4 (single, phases preparing → indexing → complete)
  and 13 (small, same phases); summary indexed 1/1 (single), indexed 10 + skipped
  other 2 of total 12 (small), failed 0; before and after identical.
- `add_sources` and `refresh_library` were not modified. The add_sources deltas
  above (16.2 → 5.5 ms, 58.6 → 23.8 ms) are single-sample machine/caching variance;
  add_sources still resolves and fully scans with the identity probe for the same
  files. The small-folder flow terminal delta is likewise not caused by a change
  to indexing.
- `flowScanCounts` (folder flow): preview calls 2 (first + confirmation), folder
  walks 1 + 1, add_sources 1, index 1 → **4 folder walks** for one confirmed
  folder (single-file flow: 0 folder walks). In the after build the two preview
  walks no longer probe identity; the add and index walks still do.
- Not measured in flow: the 23k tree (each added traversal costs ~45–90 s before
  optimization; add/refresh use the unchanged full scan and were deliberately not
  sped up) and the populated-database scenarios (an index worker on the destination
  library re-walks its 10,260 files with the unchanged full scan; also the
  preview-only optimization is the subject there). Their flows are `null` in the
  JSON, not zero.

## 6. Remaining bottleneck (after)

- ~23k-entry tree, 1.0–1.2 s preview: this is now plain traversal — one
  `fs::metadata` per file (22,800 + 220), `read_dir` per folder, per-directory
  entry sorting, relative-path/`path_key` string building and `read_dir`/metadata
  syscalls. With a fresh empty database no DB work is involved. The unchanged full
  `scan_folder` stage still measured 44.9 s in the after run, showing the removed
  identity probe is the difference and that `add_sources`/`refresh_library` still
  pay it (they must, to keep stored file identity).
- Populated DB, 1.3–1.9 ms preview: now dominated by fixed per-call costs —
  opening a fresh SQLite connection and running the four PRAGMAs (~0.5–0.9 ms),
  plus candidate-key index lookups (< 0.1 ms for ≤ 5 keys) and the small input scan.
  The after run's stage table still measures the old full reads (listLibraries
  ~15.4–15.8 ms, getLibrarySummary ~6.7–7.5 ms, overlapRows ~16.0–16.3 ms for
  12,540 rows / ~29.9 ms for 22,800 rows, pathKeys ~1.3–1.6 ms for 10,260 rows):
  those are no longer on the preview path. Connection setup is shared by every
  Engine call and was left alone.
- Frontend: the 280 ms debounce in `AddSourcesCard`, first visible feedback,
  webview render/paint and Tauri IPC are outside this Rust probe and were not
  measured here. The backend reply is 0.5–2 KB of JSON (serialization ≤ 0.005 ms),
  so the remaining browser-side wait is not payload size.
- The unchecked folder-walk count remains 4 per confirmed folder (preview,
  fresh confirmation, add preparation, index). Decision 5's name-edit/zero-scan
  requirement is frontend-side (specialist B/lead) and was not touched.

## 7. Checks run (modified core)

- `cargo test -p cluedocs-core -- --test-threads=1`: unit 71 passed, 0 failed;
  integration 91 passed, 0 failed (24.28 s); doc-tests 0. Includes the new
  preview chunk-boundary/parity test.
- `cargo check --workspace`: finished cleanly (cluedocs-core, cluedocs, cluedocs-cli).
- `git diff --check -- crates/cluedocs-core/src crates/cluedocs-core/tests`: clean.

## 8. Limitations

- One machine, one process per measurement; file-cache/Defender state and other
  agents' builds/tests sharing the machine affect absolute numbers. The before
  run took 402.5 s and ran while other components were being built/tested; large
  tree samples vary (before repeated 92.3 s and 65.9 s; after 1.00 s and 1.19 s).
  Before/after are separated runs, not interleaved; the parity digests, not the
  timings, are the correctness evidence.
- Scan counts are established by the probe's construction (one `scan_folder` call
  per folder input per preview; one per folder input in `add_sources` via
  `prepare_source`; one per folder source in `refresh_library`, confirmed by the
  measured full-scan stage and `flowScanCounts`), not by kernel-level FS tracing.
  In the JSON, `traversal.scanFileCallsPerPreview` counts file inputs handled by
  `resolve_existing` (the preview does not call `scan_file` for them), and
  `walkedFilesPerPreview` counts files returned by the separate full `scan_folder`
  stage.
- The populated database is a synthetic copy of `add_sources`' pending-state rows,
  not an indexed library; preview never reads blocks or extraction fields, and
  every preview query was measured against it.
- Flow timings are one sample each (fresh data dir per scenario) and are
  descriptive; the 23k and populated flows were omitted as stated.
- PDFium was disabled in the probe (harness constraint); PDF/DOCX indexing is not
  measured here.
- `cargo test -p cluedocs-cli`, `cargo test -p cluedocs`, npm suites and native
  Explorer verification are outside this task's ownership and were not run by me.
