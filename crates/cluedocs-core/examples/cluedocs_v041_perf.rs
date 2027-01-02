//! ClueDocs v0.4.1 preview/source-flow performance probe (specialist C).
//!
//! Test-only Cargo example: built explicitly for measurement and never linked
//! into the application. Every operation goes through the public
//! `Engine`/`store`/`pathing` API. Fixtures are synthetic, generated
//! deterministically under an isolated scratch root, and the report carries
//! only counts, digests and timings — no absolute paths, user documents or
//! document content.
//!
//! Usage:
//!   cargo run --release -p cluedocs-core --example cluedocs_v041_perf -- \
//!       --root <isolated-scratch-root> --out <report.json> --label before
//!
//! Scenarios (all against a fresh isolated `CLUEDOCS_DATA_DIR` per scenario):
//!   * single_file            one supported file, empty database
//!   * small_folder           12 synthetic files, empty database
//!   * mixed_tree_23k         ~23k-entry synthetic mixed tree, empty database
//!   * pop_small_existing     small input against a 22.8k-document database,
//!                            existing destination library
//!   * pop_small_new          same input against the same database, new-library destination
//!   * pop_single_new_file    one new file against the populated database
//!
//! Each scenario measures, separately where the backend can observe them:
//!   preview request -> reply (first call, then repeated calls),
//!   input resolution, folder traversal/metadata, individual DB lookups,
//!   JSON serialization (render size proxy),
//!   confirm: add_sources -> committed row visible from a fresh connection,
//!   index start: add reply -> first indexing progress event (and terminal).
//!
//! Frontend selection feedback and webview render are NOT backend-observable
//! and are deliberately not simulated here.

use std::collections::HashMap;
use std::fs;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{mpsc, Arc};
use std::time::Instant;

use cluedocs_core::model::*;
use cluedocs_core::pathing::{path_key, resolve_existing, scan_folder};
use cluedocs_core::store::{self, Db};
use cluedocs_core::Engine;
use serde_json::{json, Map, Value};
use sha2::{Digest, Sha256};

const EXT_CYCLE: [&str; 10] = [
    "txt", "txt", "txt", "md", "md", "docx", "pdf", "xyz", "csv", "png",
];
const BIG_GROUPS: usize = 20;
const BIG_SUBS: usize = 10;
const BIG_FILES_PER_LEAF: usize = 114;
const BIG_TOTAL_FILES: usize = BIG_GROUPS * BIG_SUBS * BIG_FILES_PER_LEAF; // 22_800

#[derive(Clone, Copy, PartialEq, Eq, Debug)]
enum ScenarioKind {
    SingleFile,
    SmallFolder,
    BigTree,
    PopSmallExisting,
    PopSmallNew,
    PopSingleNewFile,
}

impl ScenarioKind {
    fn name(self) -> &'static str {
        match self {
            ScenarioKind::SingleFile => "single_file",
            ScenarioKind::SmallFolder => "small_folder",
            ScenarioKind::BigTree => "mixed_tree_23k",
            ScenarioKind::PopSmallExisting => "pop_small_existing_dest",
            ScenarioKind::PopSmallNew => "pop_small_new_dest",
            ScenarioKind::PopSingleNewFile => "pop_single_new_file",
        }
    }

    fn needs_populated(self) -> bool {
        matches!(
            self,
            ScenarioKind::PopSmallExisting
                | ScenarioKind::PopSmallNew
                | ScenarioKind::PopSingleNewFile
        )
    }

    fn has_flow(self) -> bool {
        // The confirm -> committed row -> index-start flow is measured with
        // fresh single-file and small-folder libraries. It is omitted for the
        // 23k tree (each extra traversal costs ~75-90 s before optimization)
        // and for the populated-database scenarios (an index worker on the
        // destination library re-walks its 10,260 files with the unchanged
        // full-identity scan, and those scenarios target preview latency).
        matches!(self, ScenarioKind::SingleFile | ScenarioKind::SmallFolder)
    }

    /// Whether the probe cancels the indexing run once the first progress
    /// event has been observed (large trees / populated libraries are not the
    /// subject of this probe; only index start is).
    fn cancel_index_after_first_progress(self) -> bool {
        matches!(
            self,
            ScenarioKind::BigTree
                | ScenarioKind::PopSmallExisting
                | ScenarioKind::PopSingleNewFile
        )
    }

    fn all() -> [ScenarioKind; 6] {
        [
            ScenarioKind::SingleFile,
            ScenarioKind::SmallFolder,
            ScenarioKind::BigTree,
            ScenarioKind::PopSmallExisting,
            ScenarioKind::PopSmallNew,
            ScenarioKind::PopSingleNewFile,
        ]
    }
}

struct Fixture {
    root: PathBuf,
    single_file: PathBuf,
    small_folder: PathBuf,
    big_folder: PathBuf,
    pop_input: PathBuf,
    dest_existing_file: PathBuf,
    other_existing_file: PathBuf,
}

struct Options {
    root: PathBuf,
    out: Option<PathBuf>,
    label: String,
    reps: usize,
    stage_reps: usize,
    scenarios: Option<Vec<String>>,
    skip_flow: bool,
}

struct Populated {
    dest_id: String,
    // Kept for debugging; the probe asserts their document counts through the
    // SQL count below.
    _other1_id: String,
    _other2_id: String,
}

fn parse_args() -> Result<Options, String> {
    let mut args = std::env::args().skip(1);
    let mut root = std::env::temp_dir().join("cluedocs_v041_perf");
    let mut out = None;
    let mut label = "unlabelled".to_string();
    let mut reps = 9usize;
    let mut stage_reps = 5usize;
    let mut scenarios: Option<Vec<String>> = None;
    let mut skip_flow = false;
    while let Some(arg) = args.next() {
        let mut value = |name: &str| {
            args.next()
                .ok_or_else(|| format!("missing value for {name}"))
        };
        match arg.as_str() {
            "--root" => root = PathBuf::from(value("--root")?),
            "--out" => out = Some(PathBuf::from(value("--out")?)),
            "--label" => label = value("--label")?,
            "--reps" => {
                reps = value("--reps")?
                    .parse()
                    .map_err(|_| "--reps must be a positive integer".to_string())?
            }
            "--stage-reps" => {
                stage_reps = value("--stage-reps")?
                    .parse()
                    .map_err(|_| "--stage-reps must be a positive integer".to_string())?
            }
            "--scenarios" => {
                scenarios = Some(
                    value("--scenarios")?
                        .split(',')
                        .map(|name| name.trim().to_string())
                        .filter(|name| !name.is_empty())
                        .collect(),
                )
            }
            "--skip-flow" => skip_flow = true,
            other => return Err(format!("unknown option {other}")),
        }
    }
    if reps == 0 || stage_reps == 0 {
        return Err("--reps and --stage-reps must be positive".into());
    }
    Ok(Options {
        root,
        out,
        label,
        reps,
        stage_reps,
        scenarios,
        skip_flow,
    })
}

fn main() {
    if let Err(error) = run() {
        eprintln!("cluedocs_v041_perf failed: {error}");
        std::process::exit(2);
    }
}

fn trace(message: &str) {
    if std::env::var_os("CLUEDOCS_V041_TRACE").is_some() {
        eprintln!("[trace] {message}");
    }
}

fn run() -> Result<(), String> {
    let options = parse_args()?;
    // Harness constraint: pdfium-render's global engine cannot be initialized
    // twice in one process, while this probe opens several isolated Engines.
    // No probe scenario extracts a PDF (small/single flows index only
    // TXT/Markdown; large and populated-library flows stop at "index start"),
    // so point the PDFium lookup at a non-file sentinel: the registry then
    // reports PDF as unavailable without loading the library.
    std::env::set_var("CLUEDOCS_PDFIUM_PATH", "cluedocs-v041-perf-no-pdfium");
    fs::create_dir_all(&options.root).map_err(|e| format!("create scratch root: {e}"))?;
    let fx = ensure_fixtures(&options.root)?;

    let selected: Vec<ScenarioKind> = ScenarioKind::all()
        .into_iter()
        .filter(|kind| {
            options
                .scenarios
                .as_ref()
                .map(|filter| filter.iter().any(|name| name == kind.name()))
                .unwrap_or(true)
        })
        .collect();

    // Build the populated-database template once (not timed), then give each
    // populated scenario its own copy so the measured previews read identical,
    // isolated data without repeating the 22.8k-document population five times.
    let template = if selected.iter().any(|kind| kind.needs_populated()) {
        Some(build_populated_template(&fx, &options.root)?)
    } else {
        None
    };

    let mut scenarios = Vec::new();
    for kind in selected {
        trace(&format!("scenario {} start", kind.name()));
        scenarios.push(run_scenario(&fx, kind, &options, template.as_deref())?);
        // Progress goes to stderr so stdout stays the pure JSON report.
        eprintln!("scenario {} done", kind.name());
    }

    let report = json!({
        "probe": "cluedocs-v041-preview-flow",
        "schema": 1,
        "label": options.label,
        "profile": if cfg!(debug_assertions) { "debug" } else { "release" },
        "os": std::env::consts::OS,
        "arch": std::env::consts::ARCH,
        "generatedAtUtc": chrono::Utc::now().to_rfc3339_opts(chrono::SecondsFormat::Secs, true),
        "timedPreviewReps": options.reps,
        "timedPreviewRepsBigTreeCap": 2,
        "timedScanStageRepsBigTree": 1,
        "stageReps": options.stage_reps,
        "fixtures": fixtures_json(&fx)?,
        "scenarios": scenarios,
    });
    let text = serde_json::to_string_pretty(&report).map_err(|e| e.to_string())?;
    if let Some(out) = &options.out {
        fs::write(out, &text).map_err(|e| format!("write report: {e}"))?;
    }
    println!("{text}");
    Ok(())
}

// ---------------------------------------------------------------------------
// Deterministic synthetic fixtures
// ---------------------------------------------------------------------------

fn ensure_fixtures(root: &Path) -> Result<Fixture, String> {
    let corpus = root.join("corpus");
    let marker = corpus.join("fixtures-v1.complete");
    if !marker.is_file() {
        if corpus.exists() {
            fs::remove_dir_all(&corpus).map_err(|e| format!("reset corpus: {e}"))?;
        }
        fs::create_dir_all(&corpus).map_err(|e| format!("create corpus: {e}"))?;

        // Single file.
        let single = corpus.join("single");
        fs::create_dir_all(&single).map_err(|e| e.to_string())?;
        fs::write(single.join("one.txt"), b"synthetic single fixture\n").map_err(|e| e.to_string())?;

        // Small folder: 12 files (10 supported, 2 unsupported) in 2 subfolders.
        let small = corpus.join("small");
        fs::create_dir_all(small.join("Archive").join("Old")).map_err(|e| e.to_string())?;
        for (rel, body) in [
            ("a.txt", "synthetic small a\n"),
            ("b.txt", "synthetic small b\n"),
            ("c.txt", "synthetic small c\n"),
            ("d.md", "# synthetic small d\n"),
            ("e.md", "# synthetic small e\n"),
            ("f.txt", "synthetic small f\n"),
            ("notes.xyz", "synthetic unsupported\n"),
            ("Archive/g.txt", "synthetic small g\n"),
            ("Archive/h.md", "# synthetic small h\n"),
            ("Archive/image.png", "synthetic unsupported\n"),
            ("Archive/Old/i.txt", "synthetic small i\n"),
            ("Archive/Old/j.md", "# synthetic small j\n"),
        ] {
            let path = small.join(rel);
            if let Some(parent) = path.parent() {
                fs::create_dir_all(parent).map_err(|e| e.to_string())?;
            }
            fs::write(&path, body.as_bytes()).map_err(|e| e.to_string())?;
        }

        // ~23k-entry mixed tree: 20 groups x 10 subfolders x 114 files.
        let big = corpus.join("big");
        for g in 0..BIG_GROUPS {
            for s in 0..BIG_SUBS {
                let leaf = big.join(format!("grp{g:02}")).join(format!("sub{s:02}"));
                fs::create_dir_all(&leaf).map_err(|e| e.to_string())?;
                for f in 0..BIG_FILES_PER_LEAF {
                    let idx = (g * BIG_SUBS + s) * BIG_FILES_PER_LEAF + f;
                    let ext = EXT_CYCLE[idx % EXT_CYCLE.len()];
                    let name = format!("f{idx:05}.{ext}");
                    let body = if ext == "txt" || ext == "md" {
                        format!("synthetic fixture {idx}\n").into_bytes()
                    } else {
                        b"synthetic fixture placeholder\n".to_vec()
                    };
                    fs::write(leaf.join(name), body).map_err(|e| e.to_string())?;
                }
            }
        }

        // Small new input used by the populated-database scenarios.
        let pop_input = corpus.join("pop-input");
        fs::create_dir_all(&pop_input).map_err(|e| e.to_string())?;
        fs::write(pop_input.join("n1.txt"), b"synthetic pop n1\n").map_err(|e| e.to_string())?;
        fs::write(pop_input.join("n2.md"), b"# synthetic pop n2\n").map_err(|e| e.to_string())?;
        fs::write(pop_input.join("n3.xyz"), b"synthetic pop n3\n").map_err(|e| e.to_string())?;

        fs::write(&marker, b"fixtures-v1\n").map_err(|e| e.to_string())?;
    }

    let corpus = root.join("corpus");
    Ok(Fixture {
        root: root.to_path_buf(),
        single_file: corpus.join("single").join("one.txt"),
        small_folder: corpus.join("small"),
        big_folder: corpus.join("big"),
        pop_input: corpus.join("pop-input"),
        // grp00/sub00 leaf starts at global index 0 -> f00000.txt (supported).
        dest_existing_file: corpus
            .join("big")
            .join("grp00")
            .join("sub00")
            .join("f00000.txt"),
        // grp10/sub00 leaf starts at index 11400 -> f11400.txt (supported).
        other_existing_file: corpus
            .join("big")
            .join("grp10")
            .join("sub00")
            .join("f11400.txt"),
    })
}

fn fixtures_json(fx: &Fixture) -> Result<Value, String> {
    Ok(json!({
        "single": count_tree(&fx.single_file.parent().unwrap_or(&fx.root))?,
        "small": count_tree(&fx.small_folder)?,
        "big": count_tree(&fx.big_folder)?,
        "pop_input": count_tree(&fx.pop_input)?,
    }))
}

fn count_tree(path: &Path) -> Result<Value, String> {
    let mut files = 0u64;
    let mut dirs = 0u64;
    let mut stack = vec![path.to_path_buf()];
    while let Some(dir) = stack.pop() {
        dirs += 1;
        let entries = fs::read_dir(&dir).map_err(|e| format!("count_tree: {e}"))?;
        for entry in entries {
            let entry = entry.map_err(|e| e.to_string())?;
            let meta = entry.metadata().map_err(|e| e.to_string())?;
            if meta.is_dir() {
                stack.push(entry.path());
            } else if meta.is_file() {
                files += 1;
            }
        }
    }
    Ok(json!({"files": files, "dirsIncludingRoot": dirs, "entriesIncludingRoot": files + dirs}))
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

fn clean_dir(path: &Path) -> Result<(), String> {
    if path.exists() {
        fs::remove_dir_all(path).map_err(|e| format!("clean scratch dir: {e}"))?;
    }
    fs::create_dir_all(path).map_err(|e| format!("create scratch dir: {e}"))
}

fn s(path: &Path) -> String {
    path.to_string_lossy().to_string()
}

fn elapsed_ns(started: Instant) -> u64 {
    started.elapsed().as_nanos().min(u128::from(u64::MAX)) as u64
}

fn ms(ns: u64) -> f64 {
    ((ns as f64) / 1_000.0).round() / 1_000.0
}

fn elapsed_ms(started: Instant) -> f64 {
    ms(elapsed_ns(started))
}

fn stats(samples: &[u64]) -> Value {
    let mut sorted = samples.to_vec();
    sorted.sort_unstable();
    let mean_ns = samples.iter().sum::<u64>() as f64 / samples.len() as f64;
    json!({
        "samplesMs": samples.iter().map(|n| ms(*n)).collect::<Vec<_>>(),
        "minMs": ms(sorted[0]),
        "medianMs": ms(sorted[sorted.len() / 2]),
        "meanMs": ms(mean_ns.round() as u64),
        "maxMs": ms(*sorted.last().unwrap_or(&0)),
    })
}

fn sha256_hex(bytes: &[u8]) -> String {
    let digest = Sha256::digest(bytes);
    digest.iter().map(|b| format!("{b:02x}")).collect()
}

fn library_names(engine: &Engine) -> Result<HashMap<String, String>, String> {
    Ok(engine
        .list_libraries()
        .map_err(|e| format!("list_libraries: {e}"))?
        .into_iter()
        .map(|library| (library.id, library.name))
        .collect())
}

/// Full semantic preview output with random database ids replaced by stable
/// synthetic library names, so the SHA-256 is comparable across fresh data
/// directories and across probe builds.
fn parity_value(response: &PreviewSourcesResponse, names: &HashMap<String, String>) -> Value {
    let items: Vec<Value> = response
        .items
        .iter()
        .map(|item| {
            json!({
                "input": item.input,
                "resolvedPath": item.resolved_path,
                "kind": item.kind,
                "displayName": item.display_name,
                "isNetwork": item.is_network,
                "format": item.format,
                "supportedCount": item.supported_count,
                "unsupportedCount": item.unsupported_count,
                "totalBytes": item.total_bytes,
                "warning": item.warning,
                "error": item.error,
            })
        })
        .collect();
    let overlaps: Vec<Value> = response
        .overlaps
        .iter()
        .map(|overlap| {
            json!({
                "input": overlap.input,
                "resolvedPath": overlap.resolved_path,
                "library": names
                    .get(&overlap.library_id)
                    .cloned()
                    .unwrap_or_else(|| "<unknown>".to_string()),
                "displayName": overlap.display_name,
                "status": overlap.status,
            })
        })
        .collect();
    let skipped: Vec<Value> = response
        .skipped
        .iter()
        .map(|skip| json!({"input": skip.input, "reason": skip.reason}))
        .collect();
    json!({
        "items": items,
        "counts": {
            "totalSupported": response.total_supported,
            "totalUnsupported": response.total_unsupported,
            "validCount": response.valid_count,
            "addableCount": response.addable_count,
            "newDocumentCount": response.new_document_count,
            "existingDocumentCount": response.existing_document_count,
            "overlapDocumentCount": response.overlap_document_count,
        },
        "overlaps": overlaps,
        "skipped": skipped,
    })
}

fn parity_sha(response: &PreviewSourcesResponse, names: &HashMap<String, String>) -> String {
    let value = parity_value(response, names);
    let bytes = serde_json::to_vec(&value).unwrap_or_default();
    sha256_hex(&bytes)
}

fn preview_counts(response: &PreviewSourcesResponse) -> Value {
    json!({
        "items": response.items.len(),
        "validCount": response.valid_count,
        "totalSupported": response.total_supported,
        "totalUnsupported": response.total_unsupported,
        "addableCount": response.addable_count,
        "newDocumentCount": response.new_document_count,
        "existingDocumentCount": response.existing_document_count,
        "overlapDocumentCount": response.overlap_document_count,
        "overlapsLen": response.overlaps.len(),
        "skippedLen": response.skipped.len(),
        "itemsWithWarning": response.items.iter().filter(|i| i.warning.is_some()).count(),
        "itemsWithError": response.items.iter().filter(|i| i.error.is_some()).count(),
    })
}

// ---------------------------------------------------------------------------
// Populated database template (fixture setup, not timed)
// ---------------------------------------------------------------------------
//
// The template is written with direct row inserts that mirror exactly what
// `add_sources` stores for already-registered folder sources whose documents
// have not been indexed yet (pending / unsupported rows, physical key NULL).
// Running `add_sources` here would spend minutes on untimed physical-identity
// scans of the 22.8k synthetic files, which would only slow the harness down;
// preview reads nothing else from these tables. Each scenario then receives a
// private byte copy of the checkpointed template database.

const DEST_LIBRARY_ID: &str = "00000000-0000-4000-8000-000000000001";
const OTHER_A_LIBRARY_ID: &str = "00000000-0000-4000-8000-000000000002";
const OTHER_B_LIBRARY_ID: &str = "00000000-0000-4000-8000-000000000003";
const TEMPLATE_NOW: &str = "2027-01-01T00:00:00.000Z";

impl Populated {
    fn synthetic() -> Self {
        Populated {
            dest_id: DEST_LIBRARY_ID.to_string(),
            _other1_id: OTHER_A_LIBRARY_ID.to_string(),
            _other2_id: OTHER_B_LIBRARY_ID.to_string(),
        }
    }
}

fn build_populated_template(fx: &Fixture, root: &Path) -> Result<PathBuf, String> {
    let dir = root.join("template").join("populated-data");
    clean_dir(&dir)?;
    trace("template: direct fixture inserts start (not timed)");
    let db = Db::new(&dir).map_err(|e| format!("template db: {e}"))?;
    {
        let mut conn = db.conn().map_err(|e| format!("template conn: {e}"))?;
        let tx = conn.transaction().map_err(|e| format!("template tx: {e}"))?;
        for (id, name) in [
            (DEST_LIBRARY_ID, "Synthetic Destination"),
            (OTHER_A_LIBRARY_ID, "Synthetic Other A"),
            (OTHER_B_LIBRARY_ID, "Synthetic Other B"),
        ] {
            tx.execute(
                "INSERT INTO libraries(id, name, created_at, updated_at, index_revision)
                 VALUES (?1, ?2, ?3, ?3, 0)",
                rusqlite::params![id, name, TEMPLATE_NOW],
            )
            .map_err(|e| format!("template library: {e}"))?;
        }
        let mut doc_serial = 0usize;
        for (lib_id, group_range) in [
            (DEST_LIBRARY_ID, 0..9usize),
            (OTHER_A_LIBRARY_ID, 9..17usize),
            (OTHER_B_LIBRARY_ID, 17..20usize),
        ] {
            for g in group_range {
                let group_dir = fx.big_folder.join(format!("grp{g:02}"));
                let source_id = format!("synthetic-source-{g:02}");
                let group_path = s(&group_dir);
                tx.execute(
                    "INSERT INTO sources(id, library_id, kind, path, path_key, display_name,
                        include_subfolders, is_network, last_status, last_checked_at, last_error, created_at)
                     VALUES (?1, ?2, 'folder', ?3, ?4, ?5, 1, 0, 'available', ?6, NULL, ?6)",
                    rusqlite::params![
                        source_id,
                        lib_id,
                        group_path,
                        path_key(&group_path),
                        format!("grp{g:02}"),
                        TEMPLATE_NOW,
                    ],
                )
                .map_err(|e| format!("template source: {e}"))?;
                for sub in 0..BIG_SUBS {
                    for f in 0..BIG_FILES_PER_LEAF {
                        let idx = (g * BIG_SUBS + sub) * BIG_FILES_PER_LEAF + f;
                        let ext = EXT_CYCLE[idx % EXT_CYCLE.len()];
                        let file_name = format!("f{idx:05}.{ext}");
                        let path = s(&group_dir.join(format!("sub{sub:02}")).join(&file_name));
                        let format_db: Option<&str> = match ext {
                            "txt" => Some("txt"),
                            "md" => Some("md"),
                            "docx" => Some("docx"),
                            "pdf" => Some("pdf"),
                            _ => None,
                        };
                        let status = if format_db.is_some() { "pending" } else { "unsupported" };
                        let doc_id = format!("00000000-0000-4000-9000-{doc_serial:012x}");
                        tx.execute(
                            "INSERT INTO documents(id, library_id, source_id, path, path_key,
                                relative_path, display_name, format, extension, size_bytes, modified_ns,
                                status, status_detail, page_count, block_count, text_chars,
                                extractor_version, extracted_at, indexed_at, created_at, updated_at,
                                physical_file_key)
                             VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, 0, 0, ?10, NULL, NULL, 0, 0,
                                0, NULL, NULL, ?11, ?11, NULL)",
                            rusqlite::params![
                                doc_id,
                                lib_id,
                                source_id,
                                path,
                                path_key(&path),
                                format!("grp{g:02}/sub{sub:02}/{file_name}"),
                                file_name,
                                format_db,
                                ext,
                                status,
                                TEMPLATE_NOW,
                            ],
                        )
                        .map_err(|e| format!("template document: {e}"))?;
                        doc_serial += 1;
                    }
                }
            }
        }
        if doc_serial != BIG_TOTAL_FILES {
            return Err(format!(
                "template wrote {doc_serial} documents, expected {BIG_TOTAL_FILES}"
            ));
        }
        tx.commit().map_err(|e| format!("template commit: {e}"))?;
    }
    // Fold the WAL into the main database file so each scenario can start
    // from a private byte copy of the populated template.
    {
        let conn = db.conn().map_err(|e| format!("template checkpoint conn: {e}"))?;
        conn.execute_batch("PRAGMA wal_checkpoint(TRUNCATE);")
            .map_err(|e| format!("template checkpoint: {e}"))?;
    }
    drop(db);
    trace("template: populated and checkpointed");
    Ok(dir.join("cluedocs.sqlite3"))
}

fn scenario_inputs(
    fx: &Fixture,
    kind: ScenarioKind,
    populated: Option<&Populated>,
) -> (Vec<String>, bool, Option<String>) {
    match kind {
        ScenarioKind::SingleFile => (vec![s(&fx.single_file)], false, None),
        ScenarioKind::SmallFolder => (vec![s(&fx.small_folder)], true, None),
        ScenarioKind::BigTree => (vec![s(&fx.big_folder)], true, None),
        ScenarioKind::PopSmallExisting => (
            vec![
                s(&fx.dest_existing_file),
                s(&fx.other_existing_file),
                s(&fx.pop_input),
            ],
            true,
            Some(populated.expect("populated").dest_id.clone()),
        ),
        ScenarioKind::PopSmallNew => (
            vec![
                s(&fx.dest_existing_file),
                s(&fx.other_existing_file),
                s(&fx.pop_input),
            ],
            true,
            None,
        ),
        ScenarioKind::PopSingleNewFile => (
            vec![s(&fx.pop_input.join("n1.txt"))],
            false,
            Some(populated.expect("populated").dest_id.clone()),
        ),
    }
}

fn input_descriptor(inputs: &[String], include_subfolders: bool, dest: Option<&str>) -> Value {
    let mut kinds: Vec<&str> = Vec::new();
    let mut inputs_json: Vec<Value> = Vec::new();
    for input in inputs {
        let resolved = resolve_existing(input).ok();
        let kind = match resolved.as_ref().map(|r| r.kind) {
            Some(SourceKind::Folder) => "folder",
            Some(SourceKind::File) => "file",
            None => "invalid",
        };
        if !kinds.contains(&kind) {
            kinds.push(kind);
        }
        // Deliberately no path text: role names are fixed by the probe.
        inputs_json.push(json!({
            "kind": kind,
            "isNetwork": resolved.as_ref().map(|r| r.is_network).unwrap_or(false),
        }));
    }
    json!({
        "count": inputs.len(),
        "kinds": kinds,
        "includeSubfolders": include_subfolders,
        "destination": if dest.is_some() { "existingLibrary" } else { "newLibrary" },
        "roles": inputs_json,
    })
}

// ---------------------------------------------------------------------------
// Scenario execution
// ---------------------------------------------------------------------------

fn run_scenario(
    fx: &Fixture,
    kind: ScenarioKind,
    options: &Options,
    template: Option<&Path>,
) -> Result<Value, String> {
    let scratch = fx.root.join("scratch").join(kind.name());
    let preview_data = scratch.join("preview-data");
    clean_dir(&preview_data)?;

    // Isolated preview data dir: either empty, or a private copy of the
    // already-populated template database.
    let preview_engine = if kind.needs_populated() {
        let template = template.ok_or("populated template missing")?;
        fs::copy(template, preview_data.join("cluedocs.sqlite3"))
            .map_err(|e| format!("copy populated template: {e}"))?;
        let engine = Engine::open(&preview_data, None).map_err(|e| format!("open engine: {e}"))?;
        (engine, Some(Populated::synthetic()))
    } else {
        let engine = Engine::open(&preview_data, None).map_err(|e| format!("open engine: {e}"))?;
        (engine, None)
    };
    let (preview_engine, populated) = preview_engine;
    let (inputs, include_subfolders, dest_id) = scenario_inputs(fx, kind, populated.as_ref());
    let names = library_names(&preview_engine)?;

    // The ~23k-entry tree costs tens of seconds per traversal on this harness,
    // so its repeated preview and separate scan timings use fewer samples; the
    // effective counts are reported per scenario.
    let timed_reps = if kind == ScenarioKind::BigTree {
        options.reps.min(2)
    } else {
        options.reps
    };
    let scan_stage_reps = if kind == ScenarioKind::BigTree {
        1
    } else {
        options.stage_reps
    };

    // ---- Preview: first call (cold, no warmup) --------------------------------
    let t = Instant::now();
    let first = preview_engine
        .preview_sources_for_destination(&inputs, include_subfolders, dest_id.as_deref())
        .map_err(|e| format!("preview first call: {e}"))?;
    let first_call_ms = elapsed_ms(t);
    let first_parity = parity_sha(&first, &names);

    // Warmup call (counted, not timed).
    let warm = preview_engine
        .preview_sources_for_destination(&inputs, include_subfolders, dest_id.as_deref())
        .map_err(|e| format!("preview warmup: {e}"))?;
    if parity_sha(&warm, &names) != first_parity {
        return Err("preview response changed between first and warmup call".into());
    }
    drop(warm);

    // ---- Preview: repeated timed calls ----------------------------------------
    let mut preview_samples: Vec<u64> = Vec::with_capacity(timed_reps);
    let mut response: Option<PreviewSourcesResponse> = None;
    for _ in 0..timed_reps {
        let t = Instant::now();
        let reply = preview_engine
            .preview_sources_for_destination(&inputs, include_subfolders, dest_id.as_deref())
            .map_err(|e| format!("preview timed call: {e}"))?;
        preview_samples.push(elapsed_ns(t));
        if parity_sha(&reply, &names) != first_parity {
            return Err("preview response changed between repeated calls".into());
        }
        response = Some(reply);
    }
    let response = response.expect("at least one timed preview");

    let reply_bytes = serde_json::to_vec(&response).map_err(|e| e.to_string())?;
    let reply_json_bytes = reply_bytes.len();
    let response_sha = sha256_hex(&reply_bytes);

    // ---- Stage isolation: input resolution -------------------------------------
    let mut resolve_samples: Vec<u64> = Vec::with_capacity(options.stage_reps);
    for _ in 0..options.stage_reps {
        let t = Instant::now();
        for input in &inputs {
            resolve_existing(input).map_err(|e| format!("resolve: {e}"))?;
        }
        resolve_samples.push(elapsed_ns(t));
    }

    // ---- Stage isolation: folder traversal / metadata --------------------------
    let mut folder_walks: Vec<Value> = Vec::new();
    for input in &inputs {
        let resolved = resolve_existing(input).map_err(|e| format!("resolve: {e}"))?;
        if resolved.kind != SourceKind::Folder {
            continue;
        }
        let mut walk_samples: Vec<u64> = Vec::with_capacity(scan_stage_reps);
        let mut walked_files = 0usize;
        let mut walked_warnings = 0usize;
        for _ in 0..scan_stage_reps {
            let t = Instant::now();
            let scan = scan_folder(&resolved.path, &resolved.display_name, include_subfolders)
                .map_err(|e| format!("scan_folder: {e}"))?;
            walk_samples.push(elapsed_ns(t));
            walked_files = scan.files.len();
            walked_warnings = scan.warnings.len();
        }
        folder_walks.push(json!({
            "files": walked_files,
            "warnings": walked_warnings,
            "stats": stats(&walk_samples),
        }));
    }

    // ---- Stage isolation: DB lookups (old full reads, still public) ------------
    let db = Db::new(&preview_data).map_err(|e| format!("open db: {e}"))?;
    let mut conn_open_samples: Vec<u64> = Vec::with_capacity(options.stage_reps);
    for _ in 0..options.stage_reps {
        let t = Instant::now();
        let conn = db.conn().map_err(|e| format!("db conn: {e}"))?;
        conn_open_samples.push(elapsed_ns(t));
        drop(conn);
    }
    let conn = db.conn().map_err(|e| format!("db conn: {e}"))?;
    let mut db_stages = Map::new();
    db_stages.insert("connOpen".into(), stats(&conn_open_samples));

    if let Some(dest) = dest_id.as_deref() {
        let mut samples = Vec::with_capacity(options.stage_reps);
        let mut last = None;
        for _ in 0..options.stage_reps {
            let t = Instant::now();
            let v = store::get_library_summary(&conn, dest).map_err(|e| format!("get_library_summary: {e}"))?;
            samples.push(elapsed_ns(t));
            last = Some(v);
        }
        let last = last.expect("stage reps > 0");
        let mut stage = stats(&samples);
        stage["sources"] = json!(last.source_count);
        stage["documents"] = json!(last.coverage.total_documents);
        db_stages.insert("getLibrarySummary(destination)".into(), stage);
    }
    {
        let mut samples = Vec::with_capacity(options.stage_reps);
        let mut rows = 0usize;
        for _ in 0..options.stage_reps {
            let t = Instant::now();
            let v = store::list_libraries(&conn).map_err(|e| format!("list_libraries: {e}"))?;
            samples.push(elapsed_ns(t));
            rows = v.len();
        }
        let mut stage = stats(&samples);
        stage["rows"] = json!(rows);
        db_stages.insert("listLibraries(all summaries)".into(), stage);
    }
    if let Some(dest) = dest_id.as_deref() {
        let mut samples = Vec::with_capacity(options.stage_reps);
        let mut rows = 0usize;
        for _ in 0..options.stage_reps {
            let t = Instant::now();
            let v = store::list_sources(&conn, dest).map_err(|e| format!("list_sources: {e}"))?;
            samples.push(elapsed_ns(t));
            rows = v.len();
        }
        let mut stage = stats(&samples);
        stage["rows"] = json!(rows);
        db_stages.insert("listSources(destination)".into(), stage);
    }
    if let Some(dest) = dest_id.as_deref() {
        let mut samples = Vec::with_capacity(options.stage_reps);
        let mut rows = 0usize;
        for _ in 0..options.stage_reps {
            let t = Instant::now();
            let v = store::list_document_path_keys(&conn, dest)
                .map_err(|e| format!("list_document_path_keys: {e}"))?;
            samples.push(elapsed_ns(t));
            rows = v.len();
        }
        let mut stage = stats(&samples);
        stage["rows"] = json!(rows);
        db_stages.insert("listDocumentPathKeys(destination, full)".into(), stage);
    }
    {
        let mut samples = Vec::with_capacity(options.stage_reps);
        let mut rows = 0usize;
        for _ in 0..options.stage_reps {
            let t = Instant::now();
            let v = store::list_document_overlap_rows(&conn, dest_id.as_deref())
                .map_err(|e| format!("list_document_overlap_rows: {e}"))?;
            samples.push(elapsed_ns(t));
            rows = v.len();
        }
        let mut stage = stats(&samples);
        stage["rows"] = json!(rows);
        db_stages.insert("listDocumentOverlapRows(full, outside destination)".into(), stage);
    }
    drop(conn);

    // ---- Stage isolation: JSON serialization (render payload proxy) ------------
    let mut serialize_samples: Vec<u64> = Vec::with_capacity(timed_reps);
    for _ in 0..timed_reps {
        let t = Instant::now();
        let bytes = serde_json::to_vec(&response).map_err(|e| e.to_string())?;
        serialize_samples.push(elapsed_ns(t));
        if bytes.len() != reply_json_bytes {
            return Err("serialized preview length changed between calls".into());
        }
    }

    let folder_inputs = folder_walks.len();
    let walked_files_total: u64 = folder_walks
        .iter()
        .map(|w| w["files"].as_u64().unwrap_or(0))
        .sum();

    let preview = json!({
        "calls": {
            "first": 1,
            "warmup": 1,
            "timed": timed_reps,
            "totalPerScenarioBeforeFlow": timed_reps + 2,
            "scanStageTraversals": folder_inputs * scan_stage_reps,
            "scanStageRepsPerFolder": scan_stage_reps,
        },
        "firstCallMs": first_call_ms,
        "firstCallCold": true,
        "repeated": stats(&preview_samples),
        "replyJsonBytes": reply_json_bytes,
        "rawReplySha256": response_sha,
        "paritySha256": first_parity,
        "counts": preview_counts(&response),
        "traversal": {
            "folderInputs": folder_inputs,
            "fileInputs": inputs.len() - folder_inputs,
            "scanFolderCallsPerPreview": folder_inputs,
            "scanFileCallsPerPreview": inputs.len() - folder_inputs,
            "walkedFilesPerPreview": walked_files_total,
        },
    });

    let stage_ms = json!({
        "resolveInputs": stats(&resolve_samples),
        "scanFolder": folder_walks,
        "db": Value::Object(db_stages),
        "serializePreviewJson": stats(&serialize_samples),
    });

    trace("scenario: preview and stage timings done");
    let flow = if kind.has_flow() && !options.skip_flow {
        Some(measure_flow(fx, kind, &scratch, template)?)
    } else {
        None
    };
    trace("scenario: flow done");

    Ok(json!({
        "name": kind.name(),
        "inputs": input_descriptor(&inputs, include_subfolders, dest_id.as_deref()),
        "populatedLibraryNames": names.values().cloned().collect::<Vec<_>>(),
        "preview": preview,
        "stageMs": stage_ms,
        "flow": flow,
    }))
}

// ---------------------------------------------------------------------------
// Confirm -> committed row -> index start
// ---------------------------------------------------------------------------

fn measure_flow(
    fx: &Fixture,
    kind: ScenarioKind,
    scratch: &Path,
    template: Option<&Path>,
) -> Result<Value, String> {
    let flow_data = scratch.join("flow-data");
    trace("flow: clean dir");
    clean_dir(&flow_data)?;
    trace("flow: clean dir done; opening engine");
    if kind.needs_populated() {
        let template = template.ok_or("populated template missing")?;
        fs::copy(template, flow_data.join("cluedocs.sqlite3"))
            .map_err(|e| format!("copy populated template: {e}"))?;
    }
    let engine = Engine::open(&flow_data, None).map_err(|e| format!("open flow engine: {e}"))?;
    trace("flow: engine open");
    let populated = if kind.needs_populated() {
        Some(Populated::synthetic())
    } else {
        None
    };
    let (inputs, include_subfolders, dest_id) = scenario_inputs(fx, kind, populated.as_ref());
    let names = library_names(&engine)?;
    trace("flow: names read");
    let folder_inputs = inputs
        .iter()
        .filter(|input| {
            resolve_existing(input)
                .map(|r| r.kind == SourceKind::Folder)
                .unwrap_or(false)
        })
        .count();

    // 1) Preview request -> reply on the flow database.
    let t = Instant::now();
    let first = engine
        .preview_sources_for_destination(&inputs, include_subfolders, dest_id.as_deref())
        .map_err(|e| format!("flow preview: {e}"))?;
    let preview_ms = elapsed_ms(t);
    let first_parity = parity_sha(&first, &names);
    let preview_count_fields = preview_counts(&first);
    trace("flow: first preview done");

    // 2) Fresh confirmation preview before commit (frontend re-validation).
    let t = Instant::now();
    let confirm = engine
        .preview_sources_for_destination(&inputs, include_subfolders, dest_id.as_deref())
        .map_err(|e| format!("flow confirmation preview: {e}"))?;
    let confirmation_preview_ms = elapsed_ms(t);
    let confirmation_parity_equal = parity_sha(&confirm, &names) == first_parity;
    drop(confirm);
    trace("flow: confirmation preview done");

    // 3) Confirm: add_sources writes the library/sources/documents in one tx.
    let t = Instant::now();
    let add = engine
        .add_sources(
            dest_id.as_deref(),
            if dest_id.is_none() {
                Some("Synthetic Flow Library")
            } else {
                None
            },
            &inputs,
            include_subfolders,
        )
        .map_err(|e| format!("flow add_sources: {e}"))?;
    let add_sources_ms = elapsed_ms(t);
    let add_reply = Instant::now();
    let lib_id = add.library.id.clone();
    trace("flow: add_sources done");

    // 4) Index start: mirror the Tauri start_index worker (thread + refresh_library).
    let engine = Arc::new(engine);
    let cancel = Arc::new(AtomicBool::new(false));
    let pause = Arc::new(AtomicBool::new(false));
    let (progress_tx, progress_rx) = mpsc::channel::<(Instant, IndexProgress)>();
    let spawn_started = Instant::now();
    let worker = {
        let engine = Arc::clone(&engine);
        let cancel = Arc::clone(&cancel);
        let pause = Arc::clone(&pause);
        let worker_lib = lib_id.clone();
        std::thread::Builder::new()
            .name("cluedocs-v041-index-probe".into())
            .spawn(move || {
                let progress = |event: IndexProgress| {
                    let _ = progress_tx.send((Instant::now(), event));
                };
                engine.refresh_library(&worker_lib, &cancel, &pause, progress)
            })
            .map_err(|e| format!("spawn index worker: {e}"))?
    };
    let (first_progress_at, first_progress) = progress_rx
        .recv()
        .map_err(|_| "index worker ended without any progress event".to_string())?;
    let spawn_to_first_progress_ms = ms((first_progress_at - spawn_started).as_nanos() as u64);
    let add_reply_to_first_progress_ms = ms((first_progress_at - add_reply).as_nanos() as u64);
    trace(&format!("flow: first progress {:?}", first_progress.phase));

    if kind.cancel_index_after_first_progress() {
        cancel.store(true, Ordering::SeqCst);
    }

    // 5) Committed row: read it back through a fresh DB handle while the index
    //    worker runs (WAL allows a concurrent reader).
    let t = Instant::now();
    let committed_read = (|| -> Result<Value, String> {
        let fresh_db = Db::new(&flow_data).map_err(|e| format!("fresh db: {e}"))?;
        let fresh_conn = fresh_db.conn().map_err(|e| format!("fresh conn: {e}"))?;
        let detail = store::get_library_detail(&fresh_conn, &lib_id)
            .map_err(|e| format!("get_library_detail: {e}"))?;
        let libraries = store::list_libraries(&fresh_conn).map_err(|e| format!("list_libraries: {e}"))?;
        let matching = libraries.iter().filter(|l| l.id == lib_id).count();
        let timestamps_equal = detail.library.created_at == add.library.created_at
            && detail.library.updated_at == add.library.updated_at;
        Ok(json!({
            "libraryListedByIdCount": matching,
            "listedIdEqualsReturnedId": matching == 1,
            "sourcesInDetail": detail.sources.len(),
            "addedSourcesReturned": add.added_sources.len(),
            "totalDocumentsInDetail": detail.coverage.total_documents,
            "totalAddedDocumentsReturned": add.total_added_documents,
            "skippedReturned": add.skipped.len(),
            "needsIndexingReturned": add.needs_indexing,
            "createdAtMatchesAddReply": timestamps_equal,
            "indexRevisionInDetail": detail.library.index_revision,
        }))
    })();
    let committed_read_ms = elapsed_ms(t);
    let committed = committed_read?;
    trace("flow: committed read done");

    // 6) Drain progress until the terminal phase and join the worker.
    let mut last_progress = first_progress.clone();
    let mut terminal_at = first_progress_at;
    let mut progress_count = 1usize;
    let mut phases: Vec<String> = vec![first_progress.phase.clone()];
    while !matches!(last_progress.phase.as_str(), "complete" | "cancelled" | "error") {
        match progress_rx.recv() {
            Ok((at, event)) => {
                progress_count += 1;
                if phases.last() != Some(&event.phase) {
                    phases.push(event.phase.clone());
                }
                terminal_at = at;
                last_progress = event;
            }
            Err(_) => break,
        }
    }
    let add_reply_to_terminal_ms = ms((terminal_at - add_reply).as_nanos() as u64);
    trace(&format!("flow: terminal {:?} events {}", last_progress.phase, progress_count));
    let run = worker
        .join()
        .map_err(|_| "index worker panicked".to_string())?
        .map_err(|e| format!("refresh_library: {e}"))?;
    trace("flow: worker joined");

    let index_summary = json!({
        "phase": run.phase,
        "total": run.total,
        "completed": run.completed,
        "unchanged": run.unchanged,
        "indexed": run.indexed,
        "noText": run.no_text,
        "skippedOther": run.skipped_other,
        "failed": run.failed,
        "removed": run.removed,
        "elapsedMs": run.elapsed_ms,
        "cancelled": run.cancelled,
        "coverageTotalDocuments": run.coverage.total_documents,
    });

    Ok(json!({
        "previewRequestToReplyMs": preview_ms,
        "previewCounts": preview_count_fields,
        "confirmationPreviewMs": confirmation_preview_ms,
        "confirmationParityWithFirstPreview": confirmation_parity_equal,
        "addSourcesConfirmMs": add_sources_ms,
        "addReply": {
            "libraryIdReturned": !add.library.id.is_empty(),
            "addedSources": add.added_sources.len(),
            "skipped": add.skipped.len(),
            "totalAddedDocuments": add.total_added_documents,
            "needsIndexing": add.needs_indexing,
        },
        "committedRowReadMs": committed_read_ms,
        "committedRow": committed,
        "indexStart": {
            "addReplyToSpawnMs": ms((spawn_started - add_reply).as_nanos() as u64),
            "backendSpawnToFirstProgressMs": spawn_to_first_progress_ms,
            "addReplyToFirstProgressMs": add_reply_to_first_progress_ms,
            "firstProgressPhase": first_progress.phase,
            "firstProgressReportedElapsedMs": first_progress.elapsed_ms,
            "progressEvents": progress_count,
            "distinctPhases": phases,
            "addReplyToTerminalMs": add_reply_to_terminal_ms,
            "terminalPhase": last_progress.phase,
            "cancelledByProbeAfterFirstProgress": kind.cancel_index_after_first_progress(),
            "summary": index_summary,
        },
        "flowScanCounts": {
            "previewCalls": 2,
            "previewFolderWalks": folder_inputs,
            "confirmationFolderWalks": folder_inputs,
            "addSourcesFolderWalks": folder_inputs,
            "indexFolderWalksPerSource": folder_inputs,
            "totalFolderWalks": folder_inputs * 4,
        },
    }))
}
