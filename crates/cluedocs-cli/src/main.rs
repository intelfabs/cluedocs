//! Headless ClueDocs harness for benchmarks and explicitly supplied corpus checks.

use std::path::PathBuf;
use std::sync::atomic::AtomicBool;
use std::time::Instant;

use cluedocs_core::{
    Engine, SearchMode, SearchRequest, SearchTarget,
};
use serde_json::json;

fn usage() -> &'static str {
    "cluedocs-cli — headless ClueDocs harness\n\n\
     USAGE:\n\
       cluedocs-cli --data-dir <ISOLATED_DATA_DIR> [--pdfium <PDFIUM_DLL>] index <FOLDER_OR_FILE> [--name <NAME>] [--no-subfolders] [--quiet]\n\
       cluedocs-cli --data-dir <ISOLATED_DATA_DIR> [--pdfium <PDFIUM_DLL>] search <QUERY> [--mode exact|prefix] [--case-sensitive] [--narrow] [--investigation <ID>] [--quiet]\n\n\
     `search` without --narrow starts a new saved search. `--narrow` continues the selected search\n\
     node of --investigation, or of the most recently active saved search in this data dir.\n"
}

struct Options {
    data_dir: Option<PathBuf>,
    pdfium: Option<PathBuf>,
    command: Option<String>,
    positional: Vec<String>,
    name: Option<String>,
    mode: SearchMode,
    case_sensitive: bool,
    narrow: bool,
    investigation: Option<String>,
    no_subfolders: bool,
    quiet: bool,
}

fn parse_args() -> Result<Options, String> {
    let args: Vec<String> = std::env::args().skip(1).collect();
    if args.is_empty() || args.iter().any(|arg| arg == "--help" || arg == "-h") {
        return Err(usage().to_string());
    }
    let mut options = Options {
        data_dir: None,
        pdfium: None,
        command: None,
        positional: Vec::new(),
        name: None,
        mode: SearchMode::Exact,
        case_sensitive: false,
        narrow: false,
        investigation: None,
        no_subfolders: false,
        quiet: false,
    };
    let mut index = 0usize;
    while index < args.len() {
        let arg = &args[index];
        match arg.as_str() {
            "--data-dir" | "--pdfium" | "--name" | "--mode" | "--investigation" => {
                index += 1;
                let value = args
                    .get(index)
                    .ok_or_else(|| format!("{arg} needs a value"))?
                    .clone();
                match arg.as_str() {
                    "--data-dir" => options.data_dir = Some(PathBuf::from(value)),
                    "--pdfium" => options.pdfium = Some(PathBuf::from(value)),
                    "--name" => options.name = Some(value),
                    "--investigation" => options.investigation = Some(value),
                    "--mode" => {
                        options.mode = match value.as_str() {
                            "exact" => SearchMode::Exact,
                            "prefix" => SearchMode::Prefix,
                            other => {
                                return Err(format!(
                                    "Unknown --mode “{other}”. Use exact or prefix."
                                ))
                            }
                        }
                    }
                    _ => {}
                }
            }
            "--case-sensitive" => options.case_sensitive = true,
            "--narrow" => options.narrow = true,
            "--no-subfolders" => options.no_subfolders = true,
            "--quiet" => options.quiet = true,
            _ if arg.starts_with("--") => {
                return Err(format!("Unknown option {arg}.\n\n{}", usage()));
            }
            _ => {
                if options.command.is_none() {
                    options.command = Some(arg.clone());
                } else {
                    options.positional.push(arg.clone());
                }
            }
        }
        index += 1;
    }
    if options.data_dir.is_none() {
        return Err("--data-dir is required so benchmarks never touch a real workspace.".into());
    }
    if options.command.is_none() {
        return Err(usage().to_string());
    }
    Ok(options)
}

fn format_mode(mode: SearchMode) -> &'static str {
    match mode {
        SearchMode::Exact => "exact",
        SearchMode::Prefix => "prefix",
    }
}

fn run() -> Result<(), String> {
    let options = parse_args()?;
    let data_dir = options.data_dir.as_ref().expect("required above");
    let engine = Engine::open(data_dir, options.pdfium.as_deref())
        .map_err(|error| error.to_string())?;
    match options.command.as_deref() {
        Some("index") => {
            let target = options
                .positional
                .first()
                .ok_or_else(|| "index needs a folder or supported document path".to_string())?;
            let preview = engine.preview_sources(std::slice::from_ref(target), !options.no_subfolders);
            if preview.valid_count == 0 {
                return Err(preview
                    .items
                    .first()
                    .and_then(|item| item.error.clone())
                    .unwrap_or_else(|| "That path is not a valid supported source.".into()));
            }
            let added = engine
                .add_sources(
                    None,
                    options.name.as_deref(),
                    std::slice::from_ref(target),
                    !options.no_subfolders,
                )
                .map_err(|error| error.to_string())?;
            let library_id = added.library.id.clone();
            let cancel = AtomicBool::new(false);
            let pause = AtomicBool::new(false);
            let mut last_printed = 0u32;
            let summary = engine
                .refresh_library(&library_id, &cancel, &pause, |progress| {
                    if options.quiet {
                        return;
                    }
                    let step = (progress.total / 20).max(1);
                    let terminal = matches!(
                        progress.phase.as_str(),
                        "complete" | "cancelled" | "error"
                    );
                    if terminal || progress.completed >= last_printed.saturating_add(step) {
                        last_printed = progress.completed;
                        eprintln!(
                            "[{}] {}/{} completed · indexed {} · unchanged {} · no text {} · skipped {} · failed {}",
                            progress.phase,
                            progress.completed,
                            progress.total,
                            progress.indexed,
                            progress.unchanged,
                            progress.no_text,
                            progress.skipped_other,
                            progress.failed
                        );
                    }
                })
                .map_err(|error| error.to_string())?;
            let output = json!({
                "libraryId": library_id,
                "libraryName": added.library.name,
                "phase": summary.phase,
                "cancelled": summary.cancelled,
                "total": summary.total,
                "completed": summary.completed,
                "indexed": summary.indexed,
                "unchanged": summary.unchanged,
                "noText": summary.no_text,
                "skippedOther": summary.skipped_other,
                "failed": summary.failed,
                "removed": summary.removed,
                "elapsedMs": summary.elapsed_ms,
                "coverage": summary.coverage,
            });
            println!(
                "{}",
                serde_json::to_string_pretty(&output).map_err(|error| error.to_string())?
            );
            Ok(())
        }
        Some("search") => {
            let query = options
                .positional
                .first()
                .ok_or_else(|| "search needs a query argument".to_string())?;
            let bootstrap = engine.bootstrap().map_err(|error| error.to_string())?;
            let (investigation_id, library_id, target) = if options.narrow {
                let active = match &options.investigation {
                    Some(id) => Some(
                        engine
                            .get_investigation(id)
                            .map_err(|error| error.to_string())?,
                    ),
                    None => bootstrap.active_investigation.clone(),
                }
                .ok_or_else(|| {
                    "No saved search is available to narrow. Run a first search first.".to_string()
                })?;
                let last_stage = active
                    .active_stage_id
                    .as_ref()
                    .and_then(|id| active.stages.iter().find(|stage| &stage.id == id))
                    .or_else(|| active.stages.iter().max_by_key(|stage| stage.position))
                    .ok_or_else(|| {
                        "The saved search has no node to search inside.".to_string()
                    })?;
                (
                    active.id.clone(),
                    active.library_id.clone(),
                    SearchTarget::Narrow {
                        after_stage_id: last_stage.id.clone(),
                    },
                )
            } else {
                let library_id = bootstrap
                    .active_library
                    .as_ref()
                    .map(|detail| detail.library.id.clone())
                    .ok_or_else(|| {
                        "No library exists in this data directory. Run index first.".to_string()
                    })?;
                (String::new(), library_id, SearchTarget::Global)
            };
            if options.narrow && options.investigation.is_some() {
                // Ensure the requested investigation is active for scripts that capture it.
                engine
                    .set_active_investigation(Some(&investigation_id))
                    .map_err(|error| error.to_string())?;
            }
            let search_started = Instant::now();
            let response = engine
                .run_search(&SearchRequest {
                    investigation_id: if options.narrow {
                        Some(investigation_id.clone())
                    } else {
                        None
                    },
                    library_id,
                    query: query.clone(),
                    mode: options.mode,
                    match_case: options.case_sensitive,
                    target,
                })
                .map_err(|error| error.to_string())?;
            let query_elapsed_ms = search_started.elapsed().as_millis() as u64;
            let result = &response.stage_result;
            let documents: Vec<_> = result
                .groups
                .iter()
                .map(|group| {
                    json!({
                        "name": group.document.display_name,
                        "relativePath": group.document.relative_path,
                        "format": group.document.format,
                        "pageCount": group.document.page_count,
                        "occurrences": group.occurrence_count,
                        "locations": group.location_count,
                        "pages": group.locations.iter().filter_map(|loc| loc.locator.pdf_page()).collect::<Vec<_>>(),
                        "locatorLabels": group.locations.iter().map(|loc| loc.locator_label.clone()).collect::<Vec<_>>(),
                    })
                })
                .collect();
            let stage_position = response
                .investigation
                .stages
                .iter()
                .find(|stage| stage.id == response.active_stage_id)
                .map(|stage| stage.position)
                .unwrap_or(0);
            let output = json!({
                "investigationId": response.investigation.id,
                "investigationName": response.investigation.name,
                "stageId": response.active_stage_id,
                "stagePosition": stage_position,
                "query": result.query,
                "mode": format_mode(result.mode),
                "matchCase": result.match_case,
                "scopeKind": result.scope_kind,
                "scopeDocuments": result.scope_document_count,
                "matchedDocuments": result.matched_document_count,
                "matchedLocations": result.matched_location_count,
                "occurrences": result.total_occurrences,
                "removedDocuments": result.removed_document_count,
                "formatBreakdown": result.format_breakdown,
                "documents": documents,
                "queryElapsedMs": query_elapsed_ms,
            });
            println!(
                "{}",
                serde_json::to_string_pretty(&output).map_err(|error| error.to_string())?
            );
            Ok(())
        }
        Some(other) => Err(format!("Unknown command “{other}”.\n\n{}", usage())),
        None => Err(usage().to_string()),
    }
}

fn main() {
    if let Err(error) = run() {
        eprintln!("{error}");
        std::process::exit(1);
    }
}
