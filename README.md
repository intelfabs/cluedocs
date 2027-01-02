# ClueDocs

**Search. Narrow. Find the evidence.**

ClueDocs is a private, local-first Windows desktop workspace for investigating wording across PDFs, Word documents, plain text, and Markdown. It is built for researchers, analysts, teachers, students, lawyers, and anyone who needs to follow a clue through confidential documents without sending them to a cloud service.

The defining idea is **branching successive narrowing**:

```text
all indexed documents
  → exact phrase “social media post” → matching documents
  → search only those documents for “letter to the editor” → smaller set
  → search only those documents for the word family invit* → smaller set
```

Every search inside a result set reads the **full extracted content** of the documents matched by its parent search, not just the snippets or pages that matched before. A saved search is one persistent tree: searching from **All documents** adds a new root-level branch, searching inside a selected node adds a child, and existing branches are never replaced. Every search node can be reopened, edited, recomputed with its descendants, or undone.

> **Status: v0.4.1 is the latest published Windows x64 release.** Download the unsigned installer `.exe` and portable `.zip` from [GitHub Releases v0.4.1](https://github.com/intelfabs/cluedocs/releases/tag/v0.4.1). This release makes finding the file first: compact document rows, matching locations on demand, clearer library actions and checking feedback, Show in folder, a centered indexing panel, and faster folder previews while preserving the existing search algorithm and indexing semantics. Release builds are produced on GitHub Actions from the tagged commit.

![ClueDocs v0.4.1 showing compact file-first matches from a synthetic document library](docs/screenshots/v0.4.1/after/02-results-1280x720.png)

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
- `target/release/bundle/nsis/ClueDocs_0.4.1_x64-setup.exe`
- `target/release/cluedocs-cli.exe`

The installer is not code-signed yet. Windows SmartScreen may warn when running a locally built installer. Publishing under a trusted certificate is a future distribution task.

### Release packages

GitHub Releases for v0.4.1 provide two Windows x64 downloads:

- `ClueDocs_0.4.1_x64-setup.exe` — unsigned NSIS installer.
- `ClueDocs_0.4.1_x64-portable.zip` — extract anywhere and run `ClueDocs.exe`; portable data is kept in `ClueDocsData` beside the executable, with PDFium and licence notices included.

Both require Windows 10/11 x64 and the Microsoft Edge WebView2 Runtime. Release notes are kept in [`docs/releases/v0.4.1.md`](docs/releases/v0.4.1.md).

Release builds are automated by the **Release Windows** GitHub Actions workflow ([`.github/workflows/release-windows.yml`](.github/workflows/release-windows.yml)). Pushing a `v*` tag runs the frontend and Rust core tests on a clean `windows-latest` runner, builds the Tauri app and NSIS installer, packages the portable ZIP and `SHA256SUMS.txt`, and publishes all three files to the GitHub Release for that tag.

To reproduce the release assets locally after `npm run tauri build`:

```powershell
powershell -NoProfile -ExecutionPolicy Bypass -File scripts/package-release.ps1 -Version 0.4.1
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
- **Choose folder…** and **Choose files…** native Windows pickers; choosing a folder adds it immediately with the current **Include subfolders** setting (including when creating the first library);
- an explicit **Include subfolders** checkbox;
- drag-and-drop for folders and supported documents;
- an **Add sources** action that validates typed or pasted paths, chosen files, and dropped items first.

The sidebar leads with **Add source** and then **New search**. **New search** opens a fresh saved-search workspace; **Add source** opens the source picker or inline path entry. Clicking a library always opens that library's home, even when it is already active, and never drafts a new search. Saved searches nest beneath their library under a compact status line (`6,223 docs`, or a short waiting count when files need indexing). Each library with saved searches has its own chevron disclosure; the active library starts expanded, and switching libraries or opening a saved search elsewhere expands the newly active group automatically. Adding the first source creates a library automatically. A library is a named, persisted collection of chosen sources. Rename it from the library header or the Sources & coverage dialog.

## Quick start with synthetic fixtures

A self-contained synthetic library is included for evaluation:

1. Launch ClueDocs and add `fixtures\synthetic-library\Harborlight Research` by typing or pasting the folder path. Surrounding quotes and spaces are supported.
2. Choose **Add sources**. ClueDocs discovers 16 files, starts a local index, and reports coverage.
3. Search for `social media post` using **Exact phrase**, then choose **Find in all indexed documents**.
4. Enter `letter to the editor`, then choose **Find within these 5 documents**.
5. Switch to **Word family**, enter `invit*`, then choose **Find within these 3 documents**.
6. Select a passage to read it in context; select any search node or **All documents**; search the entire library from a deep node to add another root-level branch; edit a search (its descendants recompute and Undo restores the previous branch); export a report or CSV; or copy the matched documents.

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

- From **All documents**, a search adds a new root-level branch and never replaces earlier searches.
- After selecting a search node, the primary action is **Find within these N documents**; it adds a child search inside that node's matched documents while existing children and siblings remain untouched.
- **Search entire library** from any node (including a deep one) adds a new root-level branch to the same tree.
- A child searches every indexed block of the documents matched by its parent, regardless of format or where the parent's hits occurred. Excluded documents can never re-enter a narrowed scope. A descendant can legitimately end with zero matches and stays visible as an empty branch.
- Selecting any node displays its results. Selecting **All documents** shows the root while every existing branch remains visible.
- **Edit this search** recomputes that node in its original scope, keeps its node id and all descendants, recomputes descendants in parent-before-child order against their parent's updated matches, and leaves sibling branches alone. **Undo** or Ctrl+Z (when focus is not editable) restores the previous structure and results after an edit; normal branch creation is non-destructive and needs no undo.
- **New search** opens a fresh saved-search workspace while the previous tree stays available under its library in the sidebar. Clicking a library opens its home instead of drafting a new search. **Start over** in the tree controls opens the same fresh workspace as New search.
- Counts are deterministic: matched documents, matched locations (blocks), and literal occurrences. Repeated hits in one page/paragraph/line count separately.
- Mixed-format results say “documents” and “locations”. PDF-only results also say “pages”.

### Compact search composer

- The composer is one 48px toolbar: scope chip, borderless query field, mode trigger, and a single icon submit button. Enter runs the same submit path as the button.
- The scope chip shows the selected stage’s matched-document count and opens a menu with **Search entire library**; that action still runs the existing global submit with the current query text. Global and editing states show a static chip because their scope is fixed.
- The mode trigger opens **Exact phrase**, **Word family**, and **Match case** options with their plain-language explanations. A visible `Aa` mark reminds you when Match case is active.
- Scope and mode popovers close on outside click or Escape (returning focus to the trigger), stay inside the viewport, and use native radios/checkbox semantics.
- While editing, a rose outline and quiet note explain that the search and its descendants are recomputed and that Undo restores previous results; **Cancel edit** stays available. Disabled and busy feedback remains visible beneath the toolbar.

## Results, evidence, and saved searches

- The result pane is one flat research sheet: the active query leads as a large Georgia headline, the count sits beside it in a smaller sans-serif summary, and the scope sentence carries candidate and removal percentages with a slim rust meter and quiet unboxed format metadata. Format labels are plain letter-spaced text, not pills.
- Results are grouped by document with a filename, relative path, size, modified time, status, and a single-line occurrence/location count. Warm hairlines separate documents instead of nested cards; expanded locations use a flat two-pixel left rule.
- Documents expand to show matching locations, plain per-location counts, normalized surrounding context, and highlighted source wording. The matched sentence is the largest body text in the list (`14.5px / 1.6`), with the gold highlight as the main color accent.
- The result list is virtualized with `@tanstack/react-virtual`; displayed counts always come from the engine.
- Selecting a passage opens an evidence pane with the full extracted block, all occurrences highlighted, the selected occurrence emphasized, the locator, section heading when known, file metadata, match explanation, and format-specific notes.
- At wide widths the evidence pane sits beside results; on narrower windows it becomes a right-hand overlay.
- **Open PDF p.N** uses Microsoft Edge with a `#page=N` file URL when available, falling back to the registered PDF handler. **Open original** uses the registered Windows application for every format.
- **Copy citations** copies one line per matched location, e.g. `Harborlight Research/briefings/report.pdf — PDF p.14`.
- The MVP uses a clear extracted-text preview with highlights and an “open original” action; it does not include a full PDF page renderer.

### Saved search trees and refresh

- Saved searches autosave locally as one tree per saved search. Each search node stores its durable parent link (`parentStageId`, stored in the existing `scope_previous_stage_id` column), a stable creation-order `position`, its query, mode, Match case setting, scope IDs, timestamp, counts, format breakdown, matched document IDs, and index revision. Roots have no parent; multiple roots and multiple children per parent are valid.
- The selected node is remembered explicitly by id (`activeStageId`) and survives restarts and reopening another saved search; `null` means **All documents** is selected.
- Edit Undo snapshots are retained (up to 20 per saved search); adding branches clears older edit snapshots so Undo can never erase a branch created afterwards.
- Right-click is deliberately scoped. A right-clicked **branch** row in the Search tree opens one **Delete branch…** command; a right-clicked **saved search** row in the sidebar opens one **Delete saved search…** command. Right-click never selects or activates the target first. Text-editing controls (search composer, path entry, rename field) keep the native Cut/Copy/Paste/Select All menu. Everywhere else—including documents, results, toolbars, blank space, disabled controls, and dialogs—the native menu is suppressed and no app menu appears. Busy or dialog states ignore new menu requests rather than queueing them.
- **Delete branch…** removes only the right-clicked branch and all its transitive descendants, never its ancestors, siblings, another root branch, or another saved search. Confirmation names the branch, saved search, and total scope; deletion cannot be undone and clears that saved search’s edit-undo snapshots so Undo cannot resurrect removed nodes. If the active branch was removed, the view switches immediately to the nearest surviving ancestor, otherwise the preceding surviving root by `position`, otherwise the following surviving root; the library home appears only when no branches remain and the empty saved-search record is removed. If the active branch was not in the removed subtree, results, evidence, selection, and composer draft stay unchanged.
- **Delete saved search…**, also available from the header trash button, removes the entire saved search and all its branches after confirmation. Deleting an inactive sidebar row refreshes only the sidebar. Deleting the active saved search selects the saved search immediately above it in the same library’s sidebar order (or immediately below when it was first), restoring its stored active branch/results or its root view. When no saved search remains in that library, ClueDocs stays in that library and shows its home. Original documents, indexed blocks, and other saved searches are never touched.
- The last active library and saved search reopen on later launches. New search, rename to Search/Rename search, whole-saved-search deletion with confirmation, reopen, node selection, edit, Undo, Start over, and branch deletion are supported.
- Default saved-search names use the first query and date, e.g. `social media post · Dec 27`, and can be renamed. Recent cards and sidebar metadata show the number of searches and the date rather than a single "final" branch count. In the sidebar, saved searches are nested directly beneath their library and grouped by durable library ID rather than display name. Child metadata shows only the search count and date; the library name is not repeated. Library and search names truncate with ellipses while retaining their full text in `title` attributes. Only the actual selected destination receives `aria-current="page"`; an open search selects its child row, while a library's home selects the library row. Its parent library may show a quieter active-context cue without selected-card styling.
- Refresh skips unchanged files, extracts new/changed files, and removes blocks for changed or missing files before re-indexing.
- After an index change, saved search trees are reconciled in parent-before-child order when next opened: every node keeps its id and parent link, is recomputed against the current index, and a note explains how many searches changed and the aggregate matched-document/match counts. Stale undo snapshots are cleared.
- Missing, unplugged, renamed, or inaccessible sources stay listed with Relink… and Remove actions. Relinking and removing affect only the library, never original files.
- Online-only/offline files with Windows cloud-recall attributes are reported as **Unavailable** without opening them. Reparse-point folders are not followed; linked, hidden, and system files are skipped with plain reasons.

### Coverage accounting

Sources & coverage lists each source and every non-searchable file, filterable by reason: No extractable text, Password-protected, Damaged or unreadable, Unsupported format, Excluded, Unavailable, Waiting to index, Changed, and Missing.

Stored metadata includes canonical path, format, extension, byte size, modified time, page count (PDF only), block count, character count, extraction timestamps, extractor version, and status.

## Copy and export

- **Copy documents** copies only the documents matched by the selected search to a chosen folder. Originals are read-only and never moved, renamed, or deleted.
- Existing destination files are never overwritten: collisions become `name (1).ext`, `name (2).ext`, etc.
- Copying computes SHA-256 while reading the original, creates a brand-new destination file, verifies the source did not change mid-copy, then hashes the destination and compares size and SHA-256. Mismatches remove the bad copy and report an error.
- Reports separate copied, skipped, and error entries.
- **Occurrences CSV:** one row per literal occurrence with investigation/stage identifiers, query/mode/case, scope, document metadata, locator type/label/index/JSON, occurrence numbers, matched wording, context, and raw offsets.
- **Shortlist CSV:** one row per matched document with format-aware locators and per-search columns along the exported branch (query, mode, matched, occurrences, locations, locator type, locators).
- **Evidence report:** a self-contained offline HTML document for the selected node's branch (root to selected search) with title, library, timestamp, search path, counts, format breakdown, grouped documents, locator labels, and highlighted snippets. All text is HTML-escaped; there are no scripts, remote fonts, images, or network requests.
- Native Save dialogs choose destinations; copying, hashing, CSV, and HTML generation run in Rust.
- Copied documents, exports, and indexes contain sensitive text. Treat them as carefully as the originals.

## Privacy

- Runtime is fully local and offline: no accounts, telemetry, analytics, crash uploads, ads, remote scripts, update checks, LLMs, embeddings, or semantic ranking.
- Installed app data lives under `%LOCALAPPDATA%\ClueDocs\`; the portable build uses `ClueDocsData\` beside `ClueDocs.exe` (detected by the bundled `ClueDocs.portable` marker):
  - `cluedocs.sqlite3` — libraries, sources, metadata, raw/normalized block text, saved searches, search tree nodes, undo stack, settings;
  - `webview\` — WebView2 profile for the interface;
  - `logs\cluedocs.log` — bounded local operational log, rotated at 512 KiB. Logs contain timestamps, phases, and counts only: no document text, filenames, queries, or paths.
- Development overrides: `CLUEDOCS_DATA_DIR` redirects app data; `CLUEDOCS_PDFIUM_PATH` chooses a PDFium DLL; `CLUEDOCS_INDEX_THREADS` bounds the non-PDF worker pool (1–8).
- Selected source files are strictly read-only. App writes go only to the app data directory, exports/copies the user explicitly requests, and nothing under the selected sources.
- Deleting `%LOCALAPPDATA%\ClueDocs` (or `ClueDocsData` for the portable build) with the app closed, or using a fresh data directory, returns ClueDocs to its empty state.
- `.gitignore` excludes build output, SQLite/WAL files, logs, local app/benchmark data, private corpus folders, and document extensions. Synthetic fixtures under `fixtures/synthetic-library/` are explicitly re-included.

## Keyboard and accessibility

- **Ctrl+K** or **Ctrl+F** focuses and selects search; **Enter** runs the primary search.
- **Ctrl+Z** undoes the last search edit when focus is not in an editable control.
- **Esc** closes an open dialog, the export menu, an open context menu, or the narrow-layout search-tree drawer. **Shift+F10** or the **Context Menu** key on a focused branch or saved-search row opens the same app menu at that row; Escape or Tab closes it and restores focus to the originating row. Arrow/Home/End keys stay harmlessly focused on its single item, and Enter/Space invokes it.
- Dialogs use `role="dialog"`, `aria-modal`, labelled titles, focus entry, Tab trapping, and focus restoration.
- Mode controls are a labelled radio group; checkboxes are real labels; icon buttons have accessible names; search-tree nodes, filtered document leaves, and sidebar selections use `aria-current`. Expandable branches use `aria-expanded`. Each sidebar library with saved searches has a separate disclosure button with `aria-expanded` and `aria-controls` pointing at its own list; toggling that button changes only expansion and never activates the library. Library and search selection remain separate semantic buttons, and only one destination is current at a time.
- Format and status meanings never rely on colour alone; focus rings are visible.
- `prefers-reduced-motion: reduce` collapses decorative transitions/animations and turns the indeterminate progress ring and activity bar static without hiding content or textual progress feedback.

### Notifications

- Successful confirmations auto-dismiss after 3 seconds. Informational notices remain visible for the existing 4.8 seconds, and errors remain for 9 seconds. Manual dismissal clears the associated timer; unmount clears all pending toast timers.
- A displayed index progress card dismisses itself 3 seconds after the run reaches the stopped **complete** phase, with the **Index up to date** state shown even when some files were unreadable. Those failures remain available in Sources & coverage.
- Preparing, scanning, indexing, finishing, paused, running, cancelled, and error states never auto-dismiss. Cancelled and error cards stay until manually dismissed. Starting another index run before the completion timeout cancels the old timer and keeps the new run's card visible. The bootstrap refresh that follows an index-finished event neither re-shows a dismissed completed card nor restarts its timer.

## Screenshots

All captures use synthetic fixtures only.

| | |
|---|---|
| ![Empty state](docs/screenshots/01-empty-state.png) Fresh install — welcoming empty state | ![Library ready](docs/screenshots/02-library-ready.png) Library after first index |
| ![First search](docs/screenshots/03-first-search.png) First exact-phrase search | ![Nested tree](docs/screenshots/04-narrowed-trail.png) Three nested narrowing searches in the tree |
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
    store.rs            rusqlite schema, queries, parent links, undo snapshots
    engine.rs           Libraries, indexing, branching scoped search, tree reconciliation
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
- SQLite uses bundled SQLite via `rusqlite` in WAL mode with foreign keys and a busy timeout. Tables: `libraries`, `sources`, `documents`, `blocks`, `investigations`, `stages`, `undo_stack`, `settings`. Migration v2 adds `investigations.active_stage_id` and backfills existing saved searches with their last created node; existing parent links are preserved and nothing is flattened.
- Whole-library and narrowed searches stream stored blocks restricted to a per-connection candidate scope table and match literally in Rust. No re-extraction occurs during search. A token/FTS index is a possible future optimization behind the same scope interface.
- PDFium's global engine guard is initialized once, so PDF extraction runs sequentially on the coordinator thread while a bounded worker pool (at most 8) extracts DOCX/TXT/Markdown in parallel.
- Incremental refresh compares size, modified time, format, and extractor version. Terminal files (`indexed`, `no_text`, `encrypted`, `corrupt`) are skipped when unchanged.
- Indexing runs in a background thread with progress events. Pause applies between documents; Cancel stops dispatching, commits completed work, marks waiting files pending/changed, increments the index revision if anything changed, and emits a distinct cancelled state—not a false success.
- When a library’s index revision differs from saved search nodes, opening/rendering the saved search recomputes the tree in parent-before-child order (keeping every branch and node id) with a refresh note. Copy/export/citation commands reconcile first, and exports follow only the selected node's ancestor branch.
- Tauri’s production CSP restricts assets and connections to the bundled app and IPC; no remote origins are permitted.

## Tests and measured performance

| Suite | Command | Coverage |
|---|---|---|
| Rust unit tests (41) | `cargo test -p cluedocs-core --lib` | normalization/raw offsets, canonical excerpt identity and highlight ranges (including Unicode lowercase expansion), Unicode whitespace and context-extraction boundaries, exact/prefix matching and boundaries, invalid input, encodings, Markdown headings, copy hash/collision behavior, path validation, stage-view cache accounting and stale-fill protection, and branch fallback selection (parent, preceding/following root, missing-parent roots, cyclic links) |
| Rust integration tests (40) | `cargo test -p cluedocs-core --test integration -- --test-threads=1` | fresh empty data, synthetic mixed-format indexing, special PDF/DOCX cases, successive narrowing, persistent branching tree, exact/prefix variants, excerpt grouping, path scope, incremental refresh, copy, CSV/HTML exports, cancellation, branch-subtree deletion and fallback results, undo clearing, root-view last-branch removal, same-library saved-search fallback, fixed-ID excerpt-key order, snapshot clone identity, refresh/relink and export reference comparisons, scope-first narrowing, and warmed stage-view caching |
| Frontend unit/component tests (122) | `npm test` | existing composer, sidebar, search-tree, indexing, notifications, and utility coverage plus grouped-excerpt projection, scoped context-menu targeting/predicates/clamping/focus, tree descendant logic, branch and saved-search deletion dialogs, response transitions, API-error resync, preview stale-reply/race handling, and evidence-pane UTF-8 baseline characterization |
| Grouped-results desktop E2E | `node tests/e2e/run-grouped-results-e2e.mjs target/release/cluedocs.exe` | real WebView2 profile: grouped single-hit default, four-copy duplicate card with four independent evidence sources, punctuation near matches, scoped filtering, persisted **By document** choice across restart, and a 95-document mixed set with 1-, 5-, and 30-source cards |
| Desktop E2E | `node tests/e2e/run-e2e.mjs target/release/cluedocs.exe` | launches the real app with isolated data/WebView2 profile; empty state, sidebar actions, typed path add, indexing, nested search tree navigation, root-level branching from deep nodes and All documents, document view filter and scope isolation, embedded evidence and scroll return, 1024/1280/1440 layouts, slide-over drawer, keyboard, reduced motion, long/non-Latin labels, large-stage bounded disclosure, edit/undo, Start over, rename, no-results branch recovery, runtime copy/export commands, restart/resume, Ctrl+K, Ctrl+Z, fresh-data reset |
| Scoped deletion desktop E2E | `node tests/e2e/run-delete-e2e.mjs target/release/cluedocs.exe` | real Tauri/WebView2 run with isolated data: tree right-click targeting, leaf/subtree confirmation, active-branch parent replacement with real results, no home/loading flash, inactive sibling preservation, last-branch-to-library-home path, saved-search inactive/active fallback, header trash, narrow drawer and viewport-edge clamping, ancestor-scroll dismissal, keyboard opening/focus restoration |
| Native WebView2 menu check | `node tests/e2e/run-native-menu-e2e.mjs target/release/cluedocs.exe` | real Windows pointer input and native popup window detection: native editing menu appears only in composer/path/rename inputs and its Paste item is invoked through UI Automation; branch, background, results, sidebar, document-leaf, toolbar, checkbox, and disabled surfaces show no native popup |
| Release CI | GitHub Actions **Release Windows** workflow on `v*` tags | runs frontend and Rust core tests, builds the unsigned Windows x64 installer and portable ZIP on a clean runner, writes `SHA256SUMS.txt`, and publishes the assets to GitHub Releases |

The v0.3.0 build passed 122 frontend tests across 15 files, 41 Rust unit tests, and 40 Rust integration tests, plus real-WebView2 desktop checks for typed-path preview, indexed search, exports, restart/resume, and concurrent status responsiveness. The release keeps four verified performance changes: scope-first narrowed SQL, bounded deterministic stage-view reuse, bounded context extraction, and off-thread folder preview scanning. Paired benchmarks on the Windows test host measured **+14.916%** for exact narrowed queries at 3,620 files, **+26.060%** for warm alternating stage views at 1,220 files, **+93.717%** on the 2,048-hit long-block stress case (**+43.185%** on dense queries at 3,620 files), and **+97.325%** for concurrent status round trips during folder preview (78.5 ms → 2.1 ms). These are per-row paired measurements against the immediately preceding accepted build, not a cumulative guarantee; other candidate optimizations that missed their thresholds or guardrails were reverted and are not shipped. The E2E harnesses use isolated `CLUEDOCS_DATA_DIR` profiles. The GitHub Actions release workflow covers the frontend tests, Rust core tests, production build, installer, portable ZIP, checksums, and GitHub Release publication when a `v*` tag is pushed.

### Synthetic benchmark

`scripts/make_benchmark_corpus.py` generates deterministic mixed-format test data. On the Windows development machine with the release CLI and PDFium 7543:

| Dataset | Initial index | Whole-library exact | Narrowed exact | Narrowed prefix |
|---|---:|---:|---:|---:|
| 1,220 files (1,100 searchable; 50,780 locations; 9.7 MB input) | 9.44 s | 164 ms | 63 ms | 66 ms |
| 3,620 files (3,260 searchable; 152,300 locations; 27.8 MiB input) | 25.19 s | 366 ms | 168 ms | 135 ms |

For the 3,620-file set, `social media post` matched 1,080 documents / 1,440 occurrences; `letter to the editor` inside those matched 600 documents / 600 occurrences; `invit*` inside those matched 300 documents / 1,320 occurrences / 420 locations.

Timings are single-run measurements on synthetic data and include scope resolution and database access in the engine call (process startup excluded). They are not a guarantee for larger corpora.

## Known limitations

- **Early preview:** preview releases are unsigned; Windows SmartScreen may warn on first launch.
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
