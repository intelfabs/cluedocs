//! Headless ClueDocs harness for benchmarks and explicitly supplied corpus checks.

use std::path::PathBuf;
use std::sync::atomic::AtomicBool;
use std::time::Instant;

use cluedocs_core::{
    ActiveScope, Engine, InvestigationDetail, LibraryDetail, OwnerKind, SearchMode, SearchRequest,
    SearchTarget,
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

const ALL_LIBRARIES_ROOT_ERROR: &str = "The active workspace scope is All libraries. cluedocs-cli can only search a single library; activate one library first.";
const COMBINED_NARROW_ERROR: &str = "This saved search uses All libraries. cluedocs-cli can only search a single library; activate one library first.";

/// Pick the physical library for a root search from the bootstrapped scope.
/// `AllLibraries` is a clear error: the CLI never searches a member on its
/// behalf, even when a member happens to be present.
fn root_search_library(
    scope: &ActiveScope,
    active_library: Option<&LibraryDetail>,
) -> Result<String, String> {
    match scope {
        ActiveScope::AllLibraries => Err(ALL_LIBRARIES_ROOT_ERROR.to_string()),
        ActiveScope::Library { library_id } => match active_library {
            Some(detail) if detail.library.id == *library_id => Ok(library_id.clone()),
            _ => Err("No library exists in this data directory. Run index first.".to_string()),
        },
        ActiveScope::Empty => {
            Err("No library exists in this data directory. Run index first.".to_string())
        }
    }
}

/// A narrow search can only continue a single-library saved search.
fn narrow_owner_library(investigation: &InvestigationDetail) -> Result<String, String> {
    match investigation.owner_kind {
        OwnerKind::AllLibraries => Err(COMBINED_NARROW_ERROR.to_string()),
        OwnerKind::Library => investigation.library_id.clone().ok_or_else(|| {
            "This saved search has no single-library owner. cluedocs-cli can only search a single library; activate one library first."
                .to_string()
        }),
    }
}

/// Legacy single-library request: `ownerKind` is omitted and `libraryId` names
/// the physical library, exactly as before the multi-library CLI contract.
fn single_library_request(
    investigation_id: Option<String>,
    library_id: String,
    query: String,
    mode: SearchMode,
    match_case: bool,
    target: SearchTarget,
) -> SearchRequest {
    SearchRequest {
        investigation_id,
        owner_kind: None,
        library_id: Some(library_id),
        query,
        mode,
        match_case,
        target,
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
                let library_id = narrow_owner_library(&active)?;
                (
                    active.id.clone(),
                    library_id,
                    SearchTarget::Narrow {
                        after_stage_id: last_stage.id.clone(),
                    },
                )
            } else {
                let library_id =
                    root_search_library(&bootstrap.active_scope, bootstrap.active_library.as_ref())?;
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
                .run_search(&single_library_request(
                    if options.narrow {
                        Some(investigation_id.clone())
                    } else {
                        None
                    },
                    library_id,
                    query.clone(),
                    options.mode,
                    options.case_sensitive,
                    target,
                ))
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

#[cfg(test)]
mod tests {
    use super::*;
    use cluedocs_core::{CoverageSummary, LibrarySummary};
    use serde_json::json;

    fn library_detail(id: &str, name: &str) -> LibraryDetail {
        LibraryDetail {
            library: LibrarySummary {
                id: id.into(),
                name: name.into(),
                created_at: "2026-01-01T00:00:00.000Z".into(),
                updated_at: "2026-01-01T00:00:00.000Z".into(),
                index_revision: 0,
                source_count: 0,
                last_indexed_at: None,
                coverage: CoverageSummary::default(),
            },
            sources: Vec::new(),
            coverage: CoverageSummary::default(),
        }
    }

    fn investigation(owner_kind: OwnerKind, library_id: Option<&str>) -> InvestigationDetail {
        InvestigationDetail {
            id: "inv-1".into(),
            library_id: library_id.map(str::to_string),
            library_name: if owner_kind == OwnerKind::AllLibraries {
                "All libraries".into()
            } else {
                "Library A".into()
            },
            owner_kind,
            name: "signal".into(),
            stages: Vec::new(),
            active_stage_id: None,
            undo_available: false,
            refresh_note: None,
            created_at: "2026-01-01T00:00:00.000Z".into(),
            updated_at: "2026-01-01T00:00:00.000Z".into(),
        }
    }

    #[test]
    fn cli_rejects_all_libraries_active_scope_instead_of_searching_first_member() {
        let error = root_search_library(&ActiveScope::AllLibraries, None).unwrap_err();
        assert!(error.contains("All libraries"), "{error}");
        assert!(error.contains("single library"), "{error}");
        assert!(error.contains("activate one library first"), "{error}");

        // Library scope returns exactly the active library ID.
        let active = library_detail("lib-b", "Library B");
        assert_eq!(
            root_search_library(
                &ActiveScope::Library {
                    library_id: "lib-b".into()
                },
                Some(&active)
            )
            .unwrap(),
            "lib-b"
        );
        // A mismatched or missing active library, and the empty scope, are
        // clear errors rather than a silent fallback to any member.
        assert!(root_search_library(
            &ActiveScope::Library {
                library_id: "lib-a".into()
            },
            Some(&active)
        )
        .is_err());
        assert!(root_search_library(&ActiveScope::Empty, None)
            .unwrap_err()
            .contains("Run index first"));
    }

    #[test]
    fn cli_narrow_rejects_combined_owner_investigation() {
        let combined = investigation(OwnerKind::AllLibraries, None);
        let error = narrow_owner_library(&combined).unwrap_err();
        assert!(error.contains("All libraries"), "{error}");
        assert!(error.contains("single library"), "{error}");
        assert!(error.contains("activate one library first"), "{error}");

        // A single-library investigation keeps working and names its library.
        let single = investigation(OwnerKind::Library, Some("lib-a"));
        assert_eq!(narrow_owner_library(&single).unwrap(), "lib-a");
        // A single owner without a library ID is an error, never combined.
        let ownerless = investigation(OwnerKind::Library, None);
        assert!(narrow_owner_library(&ownerless).is_err());
    }

    #[test]
    fn cli_keeps_library_scoped_legacy_requests_unchanged() {
        let request = single_library_request(
            None,
            "lib-a".into(),
            "signal".into(),
            SearchMode::Exact,
            false,
            SearchTarget::Global,
        );
        let value = serde_json::to_value(&request).unwrap();
        assert_eq!(value["libraryId"], "lib-a");
        assert_eq!(value["investigationId"], serde_json::Value::Null);
        assert!(
            value.get("ownerKind").is_none(),
            "legacy request omits ownerKind: {value}"
        );
        assert_eq!(value["target"], json!({"type": "global"}));

        let narrow = single_library_request(
            Some("inv-1".into()),
            "lib-a".into(),
            "invit*".into(),
            SearchMode::Prefix,
            true,
            SearchTarget::Narrow {
                after_stage_id: "stage-1".into(),
            },
        );
        let value = serde_json::to_value(&narrow).unwrap();
        assert_eq!(value["investigationId"], "inv-1");
        assert_eq!(value["libraryId"], "lib-a");
        assert!(value.get("ownerKind").is_none());
        assert_eq!(value["matchCase"], true);
        assert_eq!(value["mode"], "prefix");
        assert_eq!(value["target"]["type"], "narrow");
        assert_eq!(value["target"]["after_stage_id"], "stage-1");
    }

    #[test]
    fn cli_root_scope_tracks_bootstrap_and_never_picks_a_member_all_libraries() {
        use std::fs;
        use std::sync::atomic::AtomicBool;

        let suffix = format!("{}-root", std::process::id());
        let data = std::env::temp_dir().join(format!("cluedocs-cli-test-{suffix}-data"));
        let corpus = std::env::temp_dir().join(format!("cluedocs-cli-test-{suffix}-corpus"));
        let _ = fs::remove_dir_all(&data);
        let _ = fs::remove_dir_all(&corpus);
        fs::create_dir_all(corpus.join("A")).unwrap();
        fs::create_dir_all(corpus.join("B")).unwrap();
        fs::write(corpus.join("A").join("a.txt"), "signal a\n").unwrap();
        fs::write(corpus.join("B").join("b.txt"), "signal b\n").unwrap();

        let engine = Engine::open(&data, None).unwrap();
        let cancel = AtomicBool::new(false);
        let pause = AtomicBool::new(false);
        let added_a = engine
            .add_sources(
                None,
                Some("A"),
                &[corpus.join("A").to_string_lossy().to_string()],
                true,
            )
            .unwrap();
        let library_a = added_a.library.id.clone();
        engine
            .refresh_library(&library_a, &cancel, &pause, |_| {})
            .unwrap();

        // Library scope: the root search uses the active physical library.
        let bootstrap = engine.bootstrap().unwrap();
        assert_eq!(
            bootstrap.active_scope,
            ActiveScope::Library {
                library_id: library_a.clone()
            }
        );
        assert_eq!(
            root_search_library(&bootstrap.active_scope, bootstrap.active_library.as_ref()).unwrap(),
            library_a
        );

        // A second library makes All libraries available. Once active, the CLI
        // root refuses clearly instead of choosing A or B.
        let added_b = engine
            .add_sources(
                None,
                Some("B"),
                &[corpus.join("B").to_string_lossy().to_string()],
                true,
            )
            .unwrap();
        engine
            .refresh_library(&added_b.library.id, &cancel, &pause, |_| {})
            .unwrap();
        engine.activate_all_libraries().unwrap();
        let bootstrap = engine.bootstrap().unwrap();
        assert_eq!(bootstrap.active_scope, ActiveScope::AllLibraries);
        assert!(bootstrap.active_library.is_none());
        let error =
            root_search_library(&bootstrap.active_scope, bootstrap.active_library.as_ref())
                .unwrap_err();
        assert!(error.contains("All libraries"));
        assert!(error.contains("activate one library first"));

        // A valid single-library root search still succeeds with the legacy
        // request shape and remains owned by that physical library.
        let response = engine
            .run_search(&single_library_request(
                None,
                library_a.clone(),
                "signal".into(),
                SearchMode::Exact,
                false,
                SearchTarget::Global,
            ))
            .unwrap();
        assert_eq!(response.stage_result.matched_document_count, 1);
        assert_eq!(response.investigation.owner_kind, OwnerKind::Library);
        assert_eq!(response.investigation.library_id.as_deref(), Some(library_a.as_str()));

        drop(engine);
        let _ = fs::remove_dir_all(&data);
        let _ = fs::remove_dir_all(&corpus);
    }
}
