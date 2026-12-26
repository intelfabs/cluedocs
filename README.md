# ClueDocs

**Search. Narrow. Find the evidence.**

ClueDocs is a private, local-first Windows desktop workspace for investigating wording across PDFs, Word documents, plain text, and Markdown. It is built for researchers, analysts, teachers, students, lawyers, and anyone who needs to follow a clue through confidential documents without sending them to a cloud service.

The defining idea is **successive narrowing**:

```text
all indexed documents
  → exact phrase “social media post” → matching documents
  → search only those documents for “letter to the editor” → smaller set
  → search only those documents for the word family invit* → smaller set
```

Every later search reads the **full extracted content** of the documents kept by the previous step, not just the snippets or pages that matched before. Every step stays in a visible trail and can be reopened, edited, undone, or restored.

> **Status: v0.1.1, open-source preview.** Prebuilt Windows x64 downloads are available from [GitHub Releases](https://github.com/intelfabs/cluedocs/releases): an unsigned installer `.exe` and a portable `.zip`.

![ClueDocs after three successive narrowing steps, using synthetic documents](docs/screenshots/04-narrowed-trail.png)

Every screenshot and fixture in this repository is synthetic. No private documents are included.

## Build and run

### Prerequisites

- Windows 10/11 x64
- Rust stable (MSVC toolchain)
- Node.js 20+ and npm
- Visual Studio Build Tools with the C++ workload and Windows SDK
- Microsoft Edge WebView2 Runtime

PDFium 144.0.7543.0 is already bundled under `src-tauri/resources/pdfium/`; its SHA-256 and notices are recorded in [`THIRD_PARTY_NOTICES.md`](THIRD_PARTY_NOTICES.md).

```powershell
npm install
npm run build                 # strict TypeScript check + Vite bundle
npm test                      # frontend unit/component tests
cargo test -p cluedocs-core -- --test-threads=1
cargo build --release -p cluedocs-cli
npm run tauri build           # release exe + Windows installer
```

Local build outputs:

- `target/release/cluedocs.exe`
- `target/release/bundle/nsis/ClueDocs_0.1.1_x64-setup.exe`
- `target/release/cluedocs-cli.exe`

The installer is not code-signed yet. Windows SmartScreen may warn when running a locally built installer. Publishing under a trusted certificate is a future distribution task.

### Release packages

GitHub Releases for v0.1.1 provide two Windows x64 downloads:

- `ClueDocs_0.1.1_x64-setup.exe` — unsigned NSIS installer.
- `ClueDocs_0.1.1_x64-portable.zip` — extract anywhere and run `ClueDocs.exe`; portable data is kept in `ClueDocsData` beside the executable, with PDFium and licence notices included.

Both require Windows 10/11 x64 and the Microsoft Edge WebView2 Runtime. To reproduce the release assets after `npm run tauri build`:

```powershell
powershell -NoProfile -ExecutionPolicy Bypass -File scripts/package-release.ps1 -Version 0.1.1
```

For an isolated development run:

```powershell
$env:CLUEDOCS_DATA_DIR = "$env:TEMP\cluedocs-dev-data"
$env:CLUEDOCS_PDFIUM_PATH = ".\src-tauri\resources\pdfium\pdfium.dll"
.\target\release\cluedocs.exe
```

## A fresh installation starts empty

ClueDocs does not create a sample library, scan Desktop/Documents/home/drives, or read any folder until the user explicitly adds it. A fresh data directory shows a welcoming empty state with:

- a labelled **Folder or document path** field (placeholder example `C:\Users\Name\Documents\Research`);
- **Choose folder…** and **Choose files…** native Windows pickers;
- an explicit **Include subfolders** checkbox;
- drag-and-drop for folders and supported documents;
- an **Add sources** action that validates the entered path first.

Adding the first source creates a library automatically. A library is a named, persisted collection of chosen sources. Rename it from the library header or the Sources & coverage dialog.

## Quick start with synthetic fixtures

A self-contained synthetic library is included for evaluation:

1. Launch ClueDocs and add `fixtures\synthetic-library\Harborlight Research` by typing or pasting the folder path. Surrounding quotes and spaces are supported.
2. Choose **Add sources**. ClueDocs discovers 16 files, starts a local index, and reports coverage.
3. Search for `social media post` using **Exact phrase**, then choose **Find in all indexed documents**.
4. Enter `letter to the editor`, then choose **Find within these 5 documents**.
5. Switch to **Word family**, enter `invit*`, then choose **Find within these 3 documents**.
6. Select a passage to read it in context; return to any trail crumb; edit a step; undo a narrowing; export a report or CSV; or copy the matched documents.

The synthetic library contains 16 discovered files: 9 searchable, 2 with no extractable text (an empty-page PDF and an image-only DOCX), 2 unsupported (`.xlsx`, `.pptx`), 1 excluded temporary Office lock file, 1 damaged PDF, and 1 password-protected PDF.

| Step | Scope before | Documents kept | Occurrences | Locations | Documents removed |
|---|---:|---:|---:|---:|---:|
| `social media post` — Exact phrase, ignore case | 9 | 5 | 7 | 7 | 4 |
| `letter to the editor` — inside those 5 | 5 | 3 | 4 | 4 | 2 |
| `invit*` — Word family, inside those 3 | 3 | 2 | 8 | 5 | 1 |

The second step deliberately finds a hit on page 3 of `northstar-engagement.pdf`, even though that document’s first-step matches were on pages 1 and 2. That demonstrates narrowing searches the whole extracted content of the candidate documents.

## Supported formats

| Format | Extensions | Extracted unit / locator | Notes |
|---|---|---|---|
| PDF | `.pdf` | Physical 1-based **page** (`PDF p.14`) | Extractable text layer only. Scanned/image-only pages become **No extractable text**. No OCR. |
| Word | `.docx` | Sequential body **paragraph** (`DOCX paragraph 12`) or **table n, row r, cell c** | Visible main-body paragraphs and table cells in document order. DOCX has no fixed pages in ClueDocs. |
| Plain text | `.txt` | Extracted **line** or **line range** (`Lines 4–7`) | Paragraph blocks separated by blank lines; LF or CRLF. |
| Markdown | `.md`, `.markdown` | Extracted **line** or **line range** | Plain-text extraction with ATX headings used as section context. |

Anything else is listed as unsupported and never described as searched. RTF, ODT, HTML, EPUB, PPTX, XLSX, email formats, legacy `.doc`, and other formats are future extensions.

### PDF handling

- PDFium runs locally in-process for text extraction.
- Physical page numbers are counted from 1, never taken from printed labels.
- Password-protected PDFs are reported as **Password-protected**; passwords are never guessed or bypassed.
- Damaged files are reported as **Damaged or unreadable**.
- Limits: 512 MiB per file, 20,000 pages, 120 million extracted characters.

### DOCX coverage and safety

- Main document part: `word/document.xml`; optional `word/styles.xml` improves heading detection.
- Included: visible main-body paragraphs, mixed-format runs joined exactly, line breaks, tabs, non-breaking hyphens, and table-cell text. Nested tables are flattened into the enclosing cell. Multiple paragraphs in one cell become one block separated by newlines.
- Excluded: headers, footers, comments, footnotes, text boxes/drawings, field instructions, tracked deletions, and embedded images. Tracked insertions represented as normal runs may be included.
- Encrypted Office containers are reported as **Password-protected**.
- Bounds: 128 MiB compressed archive, 4,096 entries, 256 MiB total declared uncompressed size, 64 MiB main XML, 8 MiB styles XML, 500,000 blocks, and 64 MiB extracted text. Oversized archives are **Excluded**; malformed archives/XML are **Damaged or unreadable**. Nothing is extracted to disk or executed.
- **DOCX locations are paragraph/table positions, never page numbers.** “Open original” opens the file in its registered Windows application at the top; paragraph jumping is not implemented.

### TXT and Markdown encodings

- UTF-8, UTF-8 with BOM, UTF-16 LE/BE with BOM, and UTF-32 LE/BE with BOM.
- Without a BOM, valid UTF-8 is used directly; otherwise `chardetng` detects a legacy encoding and `encoding_rs` decodes it (e.g. Windows-1252 or GB18030).
- A no-BOM file containing NUL bytes is treated as binary and reported as damaged.
- 64 MiB per-file limit.

## Search semantics

### Exact phrase

- Case-insensitive by default; **Match case** makes it case-sensitive.
- Words must occur consecutively as whole words.
- Only whitespace is normalized: any Unicode whitespace run (including PDF line wraps, CRLF, tabs, repeated spaces) becomes one space, and edges are trimmed.
- `social media post` matches `Social   media\npost.` but **not** `social media posts`, `social media posting`, or `social-media post`.
- No stemming, synonyms, fuzzy matching, phonetic matching, translation, automatic dehyphenation, semantic ranking, embeddings, or LLM.
- Whole-word boundaries use Unicode alphanumeric/underscore characters.

### Word family / prefix

- Accepts `invit` or `invit*`; a trailing `*` is optional syntax, not a literal.
- Matches whole tokens beginning with that prefix, case-insensitively unless Match case is on.
- `invit*` matches `invite`, `invites`, `invited`, `inviting`, `invitation`, etc., but not `reinvite`, `invisible`, or unrelated words.
- The interface explains this plainly: *Matches words starting with invit — for example invite, invited, inviting, invitation. This is prefix matching, not AI or semantic search.*
- One word/prefix is accepted per search; spaces, embedded `*`, or empty prefixes produce a clear message.

### Candidate scoping and counts

- Stage 1 searches every indexed block in the library.
- After a stage, the primary action is **Find within these N documents**; **Search entire library** remains a secondary action.
- Stage n searches every indexed block of the documents returned by stage n−1, regardless of format or where earlier hits occurred. Excluded documents can never re-enter a narrowed stage.
- Clicking an earlier trail crumb restores that stage’s candidates and becomes the scope for continuing. Running another query from there replaces later steps only after saving an explicit Undo snapshot.
- **Edit this step** recomputes that step in its original scope and also replaces later steps with Undo available.
- **Undo narrowing** or Ctrl+Z (when focus is not editable) restores the last search change, including replaced steps.
- **Start over** opens a fresh draft while the previous trail remains in Recent until deleted.
- Counts are deterministic: matched documents, matched locations (blocks), and literal occurrences. Repeated hits in one page/paragraph/line count separately.
- Mixed-format results say “documents” and “locations”. PDF-only results also say “pages”.

## Results, evidence, and investigations

- Results are grouped by document with a textual format badge, filename, relative path, size, modified time, status, and occurrence/location counts.
- Documents expand to show matching locations, per-location counts, normalized surrounding context, and highlighted source wording.
- The result list is virtualized with `@tanstack/react-virtual`; displayed counts always come from the engine.
- Selecting a passage opens an evidence pane with the full extracted block, all occurrences highlighted, the selected occurrence emphasized, the locator, section heading when known, file metadata, match explanation, and format-specific notes.
- At wide widths the evidence pane sits beside results; on narrower windows it becomes a right-hand overlay.
- **Open PDF p.N** uses Microsoft Edge with a `#page=N` file URL when available, falling back to the registered PDF handler. **Open original** uses the registered Windows application for every format.
- **Copy citations** copies one line per matched location, e.g. `Harborlight Research/briefings/report.pdf — PDF p.14`.
- The MVP uses a clear extracted-text preview with highlights and an “open original” action; it does not include a full PDF page renderer.

### Saved trails and refresh

- Investigations autosave locally. Each stage stores its query, mode, Match case setting, original scope IDs, timestamp, counts, format breakdown, matched document IDs, and index revision.
- Scoped Undo snapshots are retained (up to 20 per investigation).
- The last active library and investigation reopen on later launches. New investigation, rename, delete with confirmation, resume, trail crumbs, Undo, Start over, and Ctrl+Z are supported.
- Default investigation names use the first query and date, e.g. `social media post · Dec 26`, and can be renamed.
- Refresh skips unchanged files, extracts new/changed files, and removes blocks for changed or missing files before re-indexing.
- After an index change, saved investigations are reconciled in order when next opened: every stage is recomputed against the current index and a note explains changed counts and how many previously matched documents are no longer searchable. Stale undo snapshots are cleared.
- Missing, unplugged, renamed, or inaccessible sources stay listed with Relink… and Remove actions. Relinking and removing affect only the library, never original files.
- Online-only/offline files with Windows cloud-recall attributes are reported as **Unavailable** without opening them. Reparse-point folders are not followed; linked, hidden, and system files are skipped with plain reasons.

### Coverage accounting

Sources & coverage lists each source and every non-searchable file, filterable by reason: No extractable text, Password-protected, Damaged or unreadable, Unsupported format, Excluded, Unavailable, Waiting to index, Changed, and Missing.

Stored metadata includes canonical path, format, extension, byte size, modified time, page count (PDF only), block count, character count, extraction timestamps, extractor version, and status.

## Copy and export

- **Copy documents** copies only the documents matched at the current step to a chosen folder. Originals are read-only and never moved, renamed, or deleted.
- Existing destination files are never overwritten: collisions become `name (1).ext`, `name (2).ext`, etc.
- Copying computes SHA-256 while reading the original, creates a brand-new destination file, verifies the source did not change mid-copy, then hashes the destination and compares size and SHA-256. Mismatches remove the bad copy and report an error.
- Reports separate copied, skipped, and error entries.
- **Occurrences CSV:** one row per literal occurrence with investigation/stage identifiers, query/mode/case, scope, document metadata, locator type/label/index/JSON, occurrence numbers, matched wording, context, and raw offsets.
- **Shortlist CSV:** one row per matched document with format-aware locators and per-stage columns (query, mode, matched, occurrences, locations, locator type, locators).
- **Evidence report:** a self-contained offline HTML document with title, library, timestamp, full trail, stage counts, format breakdown, grouped documents, locator labels, and highlighted snippets. All text is HTML-escaped; there are no scripts, remote fonts, images, or network requests.
- Native Save dialogs choose destinations; copying, hashing, CSV, and HTML generation run in Rust.
- Copied documents, exports, and indexes contain sensitive text. Treat them as carefully as the originals.

## Privacy

- Runtime is fully local and offline: no accounts, telemetry, analytics, crash uploads, ads, remote scripts, update checks, LLMs, embeddings, or semantic ranking.
- Installed app data lives under `%LOCALAPPDATA%\ClueDocs\`; the portable build uses `ClueDocsData\` beside `ClueDocs.exe` (detected by the bundled `ClueDocs.portable` marker):
  - `cluedocs.sqlite3` — libraries, sources, metadata, raw/normalized block text, investigations, undo stack, settings;
  - `webview\` — WebView2 profile for the interface;
  - `logs\cluedocs.log` — bounded local operational log, rotated at 512 KiB. Logs contain timestamps, phases, and counts only: no document text, filenames, queries, or paths.
- Development overrides: `CLUEDOCS_DATA_DIR` redirects app data; `CLUEDOCS_PDFIUM_PATH` chooses a PDFium DLL; `CLUEDOCS_INDEX_THREADS` bounds the non-PDF worker pool (1–8).
- Selected source files are strictly read-only. App writes go only to the app data directory, exports/copies the user explicitly requests, and nothing under the selected sources.
- Deleting `%LOCALAPPDATA%\ClueDocs` (or `ClueDocsData` for the portable build) with the app closed, or using a fresh data directory, returns ClueDocs to its empty state.
- `.gitignore` excludes build output, SQLite/WAL files, logs, local app/benchmark data, private corpus folders, and document extensions. Synthetic fixtures under `fixtures/synthetic-library/` are explicitly re-included.

## Keyboard and accessibility

- **Ctrl+K** or **Ctrl+F** focuses and selects search; **Enter** runs the primary search.
- **Ctrl+Z** undoes the last narrowing when focus is not in an editable control.
- **Esc** closes an open dialog, the export menu, or the narrow-layout search-tree drawer.
- Dialogs use `role="dialog"`, `aria-modal`, labelled titles, focus entry, Tab trapping, and focus restoration.
- Mode controls are a labelled radio group; checkboxes are real labels; icon buttons have accessible names; search-tree steps, filtered document leaves, and sidebar selections use `aria-current`; expandable branches use `aria-expanded`.
- Format and status meanings never rely on colour alone; focus rings are visible.
- `prefers-reduced-motion: reduce` collapses decorative transitions/animations and turns the indeterminate progress ring and activity bar static without hiding content or textual progress feedback.

## Screenshots

All captures use synthetic fixtures only.

| | |
|---|---|
| ![Empty state](docs/screenshots/01-empty-state.png) Fresh install — welcoming empty state | ![Library ready](docs/screenshots/02-library-ready.png) Library after first index |
| ![First search](docs/screenshots/03-first-search.png) First exact-phrase search | ![Narrowed trail](docs/screenshots/04-narrowed-trail.png) Three narrowing steps in the search tree |
| ![Evidence preview](docs/screenshots/05-evidence-preview.png) Evidence embedded in the right pane at 1280×800 | ![Wide evidence pane](docs/screenshots/06-wide-evidence-pane.png) Evidence stays in the right pane on a wide window |
| ![Coverage dialog](docs/screenshots/07-sources-and-coverage.png) Sources & coverage | ![Export menu](docs/screenshots/08-export-menu.png) Export options |
| ![Laptop width](docs/screenshots/09-laptop-width.png) 1024×700 three-pane layout | ![Document view filter](docs/screenshots/10-tree-document-filter.png) Selecting a tree document filters only the result pane |
| ![Search tree drawer](docs/screenshots/11-search-tree-drawer.png) Slide-over search tree below 980px | ![Large stage](docs/screenshots/12-search-tree-large-stage.png) Bounded disclosure for a 3,001-document stage |
| ![Index progress](docs/screenshots/13-index-progress.png) Index progress ring, real counts, current file, and honest ETA | ![Long non-Latin label](docs/screenshots/14-long-nonlatin-label.png) Long non-Latin document label with full-value title |

## Architecture

```text
crates/
  cluedocs-core/        Independent Rust engine (no webview, no Tauri)
    extract/            FormatExtractor trait + PDF, DOCX, TXT/Markdown extractors
    normalize.rs        Whitespace/case normalization with raw offset mapping
    search.rs           Exact/prefix compiler + literal block matcher
    pathing.rs          Path validation, env expansion, safe scanning
    store.rs            rusqlite schema, queries, undo snapshots
    engine.rs           Libraries, indexing, scoped search, reconciliation
    copy.rs             Collision-safe SHA-256-verified copying
    export.rs           Occurrence CSV, shortlist CSV, self-contained HTML
  cluedocs-cli/         Headless benchmark harness
src-tauri/              Tauri 2 adapter: commands, events, window, resources
src/                    React 18 + TypeScript strict interface, Vite, custom CSS
fixtures/               Synthetic library + generator
tests/e2e/              Real Tauri/WebView2 end-to-end harness via CDP
scripts/                Benchmark corpus generator + icon generator
docs/                   Screenshots + dependency inventory
```

### Engine notes

- `cluedocs-core` owns extraction, SQLite, search, copy, and export. Tauri commands are thin adapters and the core test suite runs without a UI.
- Every format implements `FormatExtractor::extract(path)`, returning ordered blocks, structural `Locator` values, optional PDF page counts, and classified failures. Search, storage, preview, copy, and export stay format-independent.
- SQLite uses bundled SQLite via `rusqlite` in WAL mode with foreign keys and a busy timeout. Tables: `libraries`, `sources`, `documents`, `blocks`, `investigations`, `stages`, `undo_stack`, `settings`.
- Whole-library and narrowed searches stream stored blocks restricted to a per-connection candidate scope table and match literally in Rust. No re-extraction occurs during search. A token/FTS index is a possible future optimization behind the same scope interface.
- PDFium's global engine guard is initialized once, so PDF extraction runs sequentially on the coordinator thread while a bounded worker pool (at most 8) extracts DOCX/TXT/Markdown in parallel.
- Incremental refresh compares size, modified time, format, and extractor version. Terminal files (`indexed`, `no_text`, `encrypted`, `corrupt`) are skipped when unchanged.
- Indexing runs in a background thread with progress events. Pause applies between documents; Cancel stops dispatching, commits completed work, marks waiting files pending/changed, increments the index revision if anything changed, and emits a distinct cancelled state—not a false success.
- When a library’s index revision differs from saved stages, opening/rendering the investigation recomputes each stage in order with a refresh note. Copy/export/citation commands reconcile first.
- Tauri’s production CSP restricts assets and connections to the bundled app and IPC; no remote origins are permitted.

## Tests and measured performance

| Suite | Command | Coverage |
|---|---|---|
| Rust unit tests (18) | `cargo test -p cluedocs-core --lib` | normalization/raw offsets, exact/prefix matching and boundaries, invalid input, encodings, Markdown headings, copy hash/collision behavior, path validation |
| Rust integration tests (7) | `cargo test -p cluedocs-core --test integration -- --test-threads=1` | fresh empty data, synthetic mixed-format indexing, special PDF/DOCX cases, successive narrowing, exact/prefix variants, path scope, incremental refresh/reconciliation, undo, copy, CSV/HTML exports, cancellation |
| Frontend unit/component tests (30) | `npm test` | result terminology, highlight range handling, helper copy, scope actions, disabled states; honest ETA estimator; index ring/count/pause/cancel/error states; search-tree selection, large-stage disclosure and scope isolation |
| Desktop E2E | `node tests/e2e/run-e2e.mjs target/release/cluedocs.exe` | launches the real app with isolated data/WebView2 profile; empty state, typed path add, indexing, search tree navigation, document view filter and scope isolation, embedded evidence and scroll return, 1024/1280/1440 layouts, slide-over drawer, keyboard, reduced motion, long/non-Latin labels, large-stage bounded disclosure, undo/start over, rename, no-results fallback, runtime copy/export commands, restart/resume, Ctrl+K, Ctrl+Z, fresh-data reset |

The release executable passed the desktop E2E suite on Windows 11 x64. The E2E harness uses an isolated `CLUEDOCS_DATA_DIR` and communicates with WebView2 via CDP.

### Synthetic benchmark

`scripts/make_benchmark_corpus.py` generates deterministic mixed-format test data. On the Windows development machine with the release CLI and PDFium 7543:

| Dataset | Initial index | Whole-library exact | Narrowed exact | Narrowed prefix |
|---|---:|---:|---:|---:|
| 1,220 files (1,100 searchable; 50,780 locations; 9.7 MB input) | 9.44 s | 164 ms | 63 ms | 66 ms |
| 3,620 files (3,260 searchable; 152,300 locations; 27.8 MiB input) | 25.19 s | 366 ms | 168 ms | 135 ms |

For the 3,620-file set, `social media post` matched 1,080 documents / 1,440 occurrences; `letter to the editor` inside those matched 600 documents / 600 occurrences; `invit*` inside those matched 300 documents / 1,320 occurrences / 420 locations.

Timings are single-run measurements on synthetic data and include scope resolution and database access in the engine call (process startup excluded). They are not a guarantee for larger corpora.

## Known limitations

- **Early preview:** v0.1.1 releases are unsigned; Windows SmartScreen may warn on first launch.
- **No OCR:** scanned PDFs and images inside DOCX are never searched. PDFs with partial text layers show only pages containing extractable text.
- **DOCX:** paragraph/table positions only; no fixed page mapping. Headers, footers, comments, footnotes, tracked deletions, drawing/text-box content, and field instructions are excluded. Nested tables are flattened into the enclosing cell. Password-protected and legacy `.doc` files are not decrypted.
- **Other formats:** unsupported files are listed, never searched.
- **Search:** no regex UI, fuzzy matching, stemming, synonyms, dehyphenation, or semantics. Prefix mode accepts a single token. Whole-word checks apply to alphanumeric edges.
- **Preview:** extracted text only, not a rendered page. PDF page opening prefers Edge; fallback opens the PDF without a guaranteed page jump. DOCX paragraph jumping is not implemented.
- **Indexing:** PDF extraction is serialized; DOCX/text extraction uses up to 8 workers. One index job runs at a time. Pausing stops new work after the current document; Cancelling waits for active workers to finish their current file.
- **Cloud and network files:** cloud placeholders are detected using Windows attributes before opening. UNC paths are accepted, flagged as network locations, and may be slow or unavailable; live UNC shares were not part of automated testing.
- **Scale:** only synthetic corpora up to a few thousand files were benchmarked. Whole-library search scans stored block text and SQLite stores raw + normalized text, so larger corpora may need token/FTS indexing and a larger index footprint.
- **Native dialogs and real drag-drop:** typed-path entry, path validation, runtime copy/export commands, and underlying handlers are tested automatically. The OS folder/file/save picker click-through and a real Explorer drag-drop should be included in manual QA on each Windows release.
- **Windows x64 only for this MVP.** No single-instance lock is enforced across two processes sharing the same data directory.
- **Installer distribution:** code signing, automatic updates, telemetry-free crash reporting, and clean-machine testing across Windows 10 and 11 remain future product work.

## Licence

Original ClueDocs code, design, documentation, and synthetic fixtures are MIT-licensed. See [`LICENSE`](LICENSE), [`THIRD_PARTY_NOTICES.md`](THIRD_PARTY_NOTICES.md), and [`docs/DEPENDENCY_INVENTORY.md`](docs/DEPENDENCY_INVENTORY.md).

ClueDocs is an independent implementation and includes no code, assets, or content from other search products.
