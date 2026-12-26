use std::collections::BTreeSet;
use std::fs;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Mutex;

use cluedocs_core::{Engine, ExportKind, Format, Locator, SearchMode, SearchRequest, SearchTarget};
use rusqlite::Connection;
use tempfile::TempDir;

static PDFIUM_TEST_LOCK: Mutex<()> = Mutex::new(());

fn pdfium_path() -> PathBuf {
    PathBuf::from(env!("CARGO_MANIFEST_DIR"))
        .join("..")
        .join("..")
        .join("src-tauri")
        .join("resources")
        .join("pdfium")
        .join("pdfium.dll")
}

fn fixtures_root() -> PathBuf {
    dunce::canonicalize(PathBuf::from(env!("CARGO_MANIFEST_DIR"))
        .join("..")
        .join("..")
        .join("fixtures")
        .join("synthetic-library"))
        .expect("synthetic fixtures exist")
}

fn open_engine(data_dir: &Path) -> Engine {
    Engine::open(data_dir, Some(&pdfium_path())).expect("engine opens")
}

fn refresh(engine: &Engine, library_id: &str) -> cluedocs_core::engine::IndexRunSummary {
    let cancel = AtomicBool::new(false);
    let pause = AtomicBool::new(false);
    engine
        .refresh_library(library_id, &cancel, &pause, |_| {})
        .expect("refresh completes")
}

fn search(
    engine: &Engine,
    investigation_id: Option<&str>,
    library_id: &str,
    query: &str,
    mode: SearchMode,
    match_case: bool,
    target: SearchTarget,
) -> cluedocs_core::SearchRunResponse {
    engine
        .run_search(&SearchRequest {
            investigation_id: investigation_id.map(str::to_string),
            library_id: library_id.to_string(),
            query: query.to_string(),
            mode,
            match_case,
            target,
        })
        .expect("search succeeds")
}

fn write_file(path: &Path, content: &str) {
    if let Some(parent) = path.parent() {
        fs::create_dir_all(parent).unwrap();
    }
    fs::write(path, content).unwrap();
}

#[test]
fn fresh_install_starts_empty() {
    let _guard = PDFIUM_TEST_LOCK.lock().unwrap_or_else(|poison| poison.into_inner());
    let data = TempDir::new().unwrap();
    let engine = open_engine(data.path());
    assert!(engine.pdfium_available());
    let bootstrap = engine.bootstrap().unwrap();
    assert_eq!(bootstrap.libraries.len(), 0);
    assert_eq!(bootstrap.investigations.len(), 0);
    assert!(bootstrap.active_library.is_none());
    assert!(bootstrap.active_investigation.is_none());
    let conn = Connection::open(engine.database_path()).unwrap();
    let docs: i64 = conn
        .query_row("SELECT COUNT(*) FROM documents", [], |row| row.get(0))
        .unwrap();
    let libs: i64 = conn
        .query_row("SELECT COUNT(*) FROM libraries", [], |row| row.get(0))
        .unwrap();
    assert_eq!(docs, 0);
    assert_eq!(libs, 0);
    drop(conn);
    // Clearing app data returns to a clean empty state.
    drop(engine);
    fs::remove_dir_all(data.path()).unwrap();
    fs::create_dir_all(data.path()).unwrap();
    let reopened = open_engine(data.path());
    assert_eq!(reopened.bootstrap().unwrap().libraries.len(), 0);
}

#[test]
fn mixed_library_indexes_and_narrows_successively() {
    let _guard = PDFIUM_TEST_LOCK.lock().unwrap_or_else(|poison| poison.into_inner());
    let data = TempDir::new().unwrap();
    let engine = open_engine(data.path());
    let folder = fixtures_root().join("Harborlight Research");
    let quoted = format!("\"{}\"", folder.display());

    let preview = engine.preview_sources(&[quoted.clone()], true);
    assert_eq!(preview.valid_count, 1);
    assert_eq!(preview.total_supported, 13);
    assert_eq!(preview.total_unsupported, 2);
    assert_eq!(preview.items[0].resolved_path.as_deref(), Some(folder.to_string_lossy().as_ref()));

    let added = engine
        .add_sources(None, None, &[quoted], true)
        .expect("add folder");
    assert_eq!(added.library.name, "Harborlight Research");
    assert_eq!(added.added_sources.len(), 1);
    assert_eq!(added.total_added_documents, 16);
    assert!(added.needs_indexing);
    let library_id = added.library.id.clone();

    let mut events = Vec::new();
    let cancel = AtomicBool::new(false);
    let pause = AtomicBool::new(false);
    let summary = engine
        .refresh_library(&library_id, &cancel, &pause, |event| events.push(event))
        .unwrap();
    assert!(!summary.cancelled);
    assert_eq!(summary.total, 16);
    assert_eq!(summary.completed, 16);
    assert_eq!(summary.indexed, 9);
    assert_eq!(summary.no_text, 2);
    assert_eq!(summary.failed, 2);
    assert_eq!(summary.skipped_other, 3);
    assert_eq!(summary.unchanged, 0);
    assert_eq!(summary.removed, 0);
    assert_eq!(events.last().unwrap().phase, "complete");
    assert!(summary.coverage.searchable == 9);
    assert_eq!(summary.coverage.no_text, 2);
    assert_eq!(summary.coverage.corrupt, 1);
    assert_eq!(summary.coverage.encrypted, 1);
    assert_eq!(summary.coverage.unsupported, 2);
    assert_eq!(summary.coverage.excluded, 1);
    assert_eq!(summary.coverage.pending, 0);

    let issues = engine.list_non_searchable(&library_id).unwrap();
    assert_eq!(issues.len(), 7);
    let statuses: BTreeSet<_> = issues.iter().map(|doc| doc.status.as_str()).collect();
    assert!(statuses.contains("no_text"));
    assert!(statuses.contains("corrupt"));
    assert!(statuses.contains("encrypted"));
    assert!(statuses.contains("unsupported"));
    assert!(statuses.contains("excluded"));
    // Never invent DOCX page numbers.
    for doc in &issues {
        if doc.format == Some(Format::Docx) {
            assert!(doc.page_count.is_none());
        }
    }

    // ---- Stage 1 ---------------------------------------------------------
    let stage1 = search(
        &engine,
        None,
        &library_id,
        "social media post",
        SearchMode::Exact,
        false,
        SearchTarget::Global,
    );
    let inv = stage1.investigation.id.clone();
    let r1 = &stage1.stage_result;
    assert_eq!(r1.scope_document_count, 9);
    assert_eq!(r1.matched_document_count, 5);
    assert_eq!(r1.total_occurrences, 7);
    assert_eq!(r1.matched_location_count, 7);
    assert_eq!(r1.removed_document_count, 4);
    assert!(!stage1.undo_available, "first search has nothing to undo");
    let docs1: BTreeSet<_> = r1.groups.iter().map(|g| g.document.display_name.as_str()).collect();
    assert_eq!(
        docs1,
        BTreeSet::from([
            "civic-dialogue-brief.pdf",
            "editorial-planning.docx",
            "interview-notes.docx",
            "northstar-engagement.pdf",
            "reading-notes.md"
        ])
    );
    assert!(!docs1.contains("mailbox-summary.txt"));
    assert!(!docs1.contains("media-notes.pdf"));
    let pdf_count = r1.format_breakdown.iter().find(|f| f.format == Format::Pdf).unwrap();
    assert_eq!(pdf_count.documents, 2);
    assert_eq!(pdf_count.occurrences, 3);
    let docx_count = r1.format_breakdown.iter().find(|f| f.format == Format::Docx).unwrap();
    assert_eq!(docx_count.documents, 2);
    let md_count = r1.format_breakdown.iter().find(|f| f.format == Format::Markdown).unwrap();
    assert_eq!(md_count.documents, 1);
    let northstar = r1
        .groups
        .iter()
        .find(|g| g.document.display_name == "northstar-engagement.pdf")
        .unwrap();
    assert_eq!(northstar.document.page_count, Some(3));
    let pages: Vec<u32> = northstar
        .locations
        .iter()
        .filter_map(|l| l.locator.pdf_page())
        .collect();
    assert_eq!(pages, vec![1, 2]);
    let editorial = r1
        .groups
        .iter()
        .find(|g| g.document.display_name == "editorial-planning.docx")
        .unwrap();
    assert!(editorial.document.page_count.is_none());
    let editorial_locators: Vec<_> = editorial.locations.iter().map(|l| l.locator.clone()).collect();
    assert_eq!(
        editorial_locators,
        vec![
            Locator::DocxParagraph { paragraph: 3 },
            Locator::DocxParagraph { paragraph: 5 }
        ]
    );
    assert!(editorial.locations[1].heading.as_deref() == Some("Editorial planning"));
    // Mixed formatting runs were joined without invented spaces or word splits.
    assert!(editorial.locations[1].occurrences[0].matched_text == "social media post");

    // ---- Stage 2: search all content of those 5 documents ----------------
    let stage2 = search(
        &engine,
        Some(&inv),
        &library_id,
        "letter to the editor",
        SearchMode::Exact,
        false,
        SearchTarget::Narrow {
            after_stage_id: stage1.active_stage_id.clone(),
        },
    );
    let r2 = &stage2.stage_result;
    assert_eq!(r2.scope_document_count, 5);
    assert_eq!(r2.matched_document_count, 3);
    assert_eq!(r2.total_occurrences, 4);
    assert_eq!(r2.matched_location_count, 4);
    assert_eq!(r2.removed_document_count, 2);
    assert!(stage2.undo_available);
    let docs2: BTreeSet<_> = r2.groups.iter().map(|g| g.document.display_name.as_str()).collect();
    assert_eq!(
        docs2,
        BTreeSet::from([
            "editorial-planning.docx",
            "northstar-engagement.pdf",
            "reading-notes.md"
        ])
    );
    let northstar2 = r2
        .groups
        .iter()
        .find(|g| g.document.display_name == "northstar-engagement.pdf")
        .unwrap();
    assert_eq!(northstar2.locations[0].locator, Locator::PdfPage { page: 3 });
    assert_eq!(northstar2.locations[0].occurrence_count, 1);
    // A document that matched stage 2 outside the earlier scope was not re-included.
    assert!(!docs2.contains("media-notes.pdf"));
    assert!(!r2.groups.iter().any(|g| g.document.display_name == "interview-notes.docx"));
    // MD text locations are line ranges, not pages.
    let reading = r2
        .groups
        .iter()
        .find(|g| g.document.display_name == "reading-notes.md")
        .unwrap();
    assert_eq!(
        reading.locations.iter().map(|l| l.locator.clone()).collect::<Vec<_>>(),
        vec![
            Locator::TextLines { start_line: 4, end_line: 5 },
            Locator::TextLines { start_line: 8, end_line: 9 }
        ]
    );

    // ---- Stage 3: word family, again inside all content of the 3 docs ----
    let stage3 = search(
        &engine,
        Some(&inv),
        &library_id,
        "invit*",
        SearchMode::Prefix,
        false,
        SearchTarget::Narrow {
            after_stage_id: stage2.active_stage_id.clone(),
        },
    );
    let r3 = &stage3.stage_result;
    assert_eq!(r3.scope_document_count, 3);
    assert_eq!(r3.matched_document_count, 2);
    assert_eq!(r3.total_occurrences, 8);
    assert_eq!(r3.matched_location_count, 5);
    assert_eq!(r3.removed_document_count, 1);
    let docs3: BTreeSet<_> = r3.groups.iter().map(|g| g.document.display_name.as_str()).collect();
    assert_eq!(
        docs3,
        BTreeSet::from(["editorial-planning.docx", "northstar-engagement.pdf"])
    );
    let northstar3 = r3
        .groups
        .iter()
        .find(|g| g.document.display_name == "northstar-engagement.pdf")
        .unwrap();
    let northstar3_pages: Vec<u32> = northstar3
        .locations
        .iter()
        .map(|l| l.locator.pdf_page().unwrap())
        .collect();
    assert_eq!(northstar3_pages, vec![2, 3]);
    let mut words = Vec::new();
    for location in &northstar3.locations {
        for occurrence in &location.occurrences {
            words.push(occurrence.matched_text.to_lowercase());
        }
    }
    assert_eq!(
        words,
        vec!["invite", "invitation", "invited", "inviting", "invitation"]
    );
    assert!(!words.iter().any(|word| word.contains("invisible")));
    let editorial3 = r3
        .groups
        .iter()
        .find(|g| g.document.display_name == "editorial-planning.docx")
        .unwrap();
    let editorial3_locators: Vec<_> = editorial3.locations.iter().map(|l| l.locator.clone()).collect();
    assert_eq!(
        editorial3_locators,
        vec![
            Locator::DocxParagraph { paragraph: 5 },
            Locator::DocxParagraph { paragraph: 6 },
            Locator::DocxTableCell { table: 1, row: 2, cell: 1 }
        ]
    );
    assert!(editorial3.locations[2].locator.label() == "DOCX table 1, row 2, cell 1");
    assert!(editorial3.locations[2].heading.as_deref() == Some("Review notes"));
    assert!(!editorial3.locations.iter().any(|l| l.locator_label.to_lowercase().contains("page")));

    // Investigation persistence snapshot.
    let detail = engine.get_investigation(&inv).unwrap();
    assert_eq!(detail.stages.len(), 3);
    assert_eq!(detail.stages[0].matched_document_count, 5);
    assert_eq!(detail.stages[1].matched_document_count, 3);
    assert_eq!(detail.stages[2].matched_document_count, 2);
    assert_eq!(detail.stages[2].scope_document_count, 3);
    assert_eq!(detail.stages[2].query, "invit*");
    assert_eq!(detail.stages[2].mode, SearchMode::Prefix);
    assert_eq!(detail.stages[2].scope_kind, cluedocs_core::ScopeKind::Documents);
    assert!(detail.undo_available);
    assert!(detail.name.starts_with("social media post · "));

    // Stage view returns the same stored counts and full preview data.
    let view = engine.get_stage_view(&stage2.active_stage_id).unwrap();
    assert_eq!(view.stage_result.matched_document_count, 3);
    assert_eq!(view.stage_result.total_occurrences, 4);
    let first_block = view.stage_result.groups[0].locations[0].block_id;
    let preview = engine.get_block_preview(first_block).unwrap();
    assert!(preview.raw_text.len() > 10);
    assert!(!preview.raw_text.is_empty());

    // Undo restores the previous candidate set and marks remain available.
    let undone = engine.undo_last_action(&inv).unwrap();
    assert_eq!(undone.investigation.stages.len(), 2);
    assert_eq!(undone.stage_result.matched_document_count, 3);
    assert_eq!(undone.active_stage_id, stage2.active_stage_id);
    assert!(undone.undo_available);
    let undone2 = engine.undo_last_action(&inv).unwrap();
    assert_eq!(undone2.investigation.stages.len(), 1);
    assert_eq!(undone2.stage_result.matched_document_count, 5);
    assert!(!undone2.undo_available);

    // Saved investigation and active selection survive an app restart.
    engine.set_active_investigation(Some(&inv)).unwrap();
    drop(engine);
    let reopened = open_engine(data.path());
    let bootstrap = reopened.bootstrap().unwrap();
    assert_eq!(bootstrap.libraries.len(), 1);
    assert_eq!(bootstrap.investigations.len(), 1);
    assert_eq!(bootstrap.active_investigation.as_ref().unwrap().id, inv);
    assert_eq!(bootstrap.active_investigation.as_ref().unwrap().stages.len(), 1);
    assert_eq!(bootstrap.active_library.as_ref().unwrap().library.id, library_id);
}

#[test]
fn exact_whole_words_case_and_prefix_are_deterministic() {
    let _guard = PDFIUM_TEST_LOCK.lock().unwrap_or_else(|poison| poison.into_inner());
    let data = TempDir::new().unwrap();
    let corpus = TempDir::new().unwrap();
    write_file(
        &corpus.path().join("a.txt"),
        "Social   media\npost. Social media posts. social-media post. social media posting.\n",
    );
    write_file(
        &corpus.path().join("b.txt"),
        "Social media post? Yes, SOCIAL MEDIA POST! Another social media post.\n",
    );
    write_file(
        &corpus.path().join("c.txt"),
        "invite invites invited inviting invitation invitation, invité invitee reinvite invisible.\n",
    );
    write_file(&corpus.path().join("d.txt"), "xinvite invite\n");
    write_file(&corpus.path().join("e.txt"), "nothing relevant here\n");
    let engine = open_engine(data.path());
    let added = engine
        .add_sources(None, None, &[corpus.path().to_string_lossy().to_string()], true)
        .unwrap();
    let _ = refresh(&engine, &added.library.id);
    let lib = &added.library.id;

    let r = search(
        &engine,
        None,
        lib,
        "social media post",
        SearchMode::Exact,
        false,
        SearchTarget::Global,
    );
    assert_eq!(r.stage_result.matched_document_count, 2);
    assert_eq!(r.stage_result.total_occurrences, 4);
    let a = r
        .stage_result
        .groups
        .iter()
        .find(|g| g.document.display_name == "a.txt")
        .unwrap();
    assert_eq!(a.occurrence_count, 1);
    assert_eq!(a.locations[0].occurrences[0].matched_text, "Social media post");
    let b = r
        .stage_result
        .groups
        .iter()
        .find(|g| g.document.display_name == "b.txt")
        .unwrap();
    assert_eq!(b.occurrence_count, 3);
    assert_eq!(b.locations.len(), 1);
    assert_eq!(b.locations[0].occurrence_count, 3);

    // Match case is exact and respects runs across original whitespace.
    let cased = search(
        &engine,
        None,
        lib,
        "Social media post",
        SearchMode::Exact,
        true,
        SearchTarget::Global,
    );
    assert_eq!(cased.stage_result.matched_document_count, 2);
    assert_eq!(cased.stage_result.total_occurrences, 2);

    let cased_miss = search(
        &engine,
        None,
        lib,
        "social media post",
        SearchMode::Exact,
        true,
        SearchTarget::Global,
    );
    // b.txt contains one lowercase "social media post" after a capitalised phrase.
    assert_eq!(cased_miss.stage_result.matched_document_count, 1);
    assert_eq!(cased_miss.stage_result.total_occurrences, 1);
    assert_eq!(cased_miss.stage_result.groups[0].document.display_name, "b.txt");
    assert_eq!(cased_miss.stage_result.removed_document_count, 4);

    let family = search(
        &engine,
        None,
        lib,
        "invit*",
        SearchMode::Prefix,
        false,
        SearchTarget::Global,
    );
    assert_eq!(family.stage_result.matched_document_count, 2);
    assert_eq!(family.stage_result.total_occurrences, 9);
    let c = family
        .stage_result
        .groups
        .iter()
        .find(|g| g.document.display_name == "c.txt")
        .unwrap();
    let words: Vec<_> = c.locations[0]
        .occurrences
        .iter()
        .map(|occurrence| occurrence.matched_text.to_lowercase())
        .collect();
    assert_eq!(
        words,
        vec![
            "invite",
            "invites",
            "invited",
            "inviting",
            "invitation",
            "invitation",
            "invité",
            "invitee"
        ]
    );
    let d = family
        .stage_result
        .groups
        .iter()
        .find(|g| g.document.display_name == "d.txt")
        .unwrap();
    assert_eq!(d.occurrence_count, 1);
    assert_eq!(d.locations[0].occurrences[0].matched_text, "invite");

    let no_star = search(
        &engine,
        None,
        lib,
        "invit",
        SearchMode::Prefix,
        false,
        SearchTarget::Global,
    );
    assert_eq!(no_star.stage_result.total_occurrences, 9);
    // Invalid word-family input gives a clear error.
    let invalid = engine.run_search(&SearchRequest {
        investigation_id: None,
        library_id: lib.clone(),
        query: "two words".into(),
        mode: SearchMode::Prefix,
        match_case: false,
        target: SearchTarget::Global,
    });
    assert!(invalid.is_err());
}

#[test]
fn path_validation_quotes_environment_expansion_and_source_scope() {
    let _guard = PDFIUM_TEST_LOCK.lock().unwrap_or_else(|poison| poison.into_inner());
    let data = TempDir::new().unwrap();
    let corpus = TempDir::new().unwrap();
    let root = corpus.path().join("Folder With Spaces");
    write_file(&root.join("inside.txt"), "alpha evidence\n");
    write_file(&root.join("nested").join("deep.txt"), "alpha deep\n");
    write_file(&corpus.path().join("outside.txt"), "alpha outside\n");
    write_file(&corpus.path().join("unsupported.xyz"), "alpha unsupported\n");
    let engine = open_engine(data.path());

    // Relative, missing, and unsupported paths are rejected with friendly errors.
    assert!(engine.add_sources(None, None, &["relative\\folder".into()], true).is_err());
    let missing = format!("{}\\does-not-exist", corpus.path().display());
    assert!(engine.add_sources(None, None, &[missing], true).is_err());
    let unsupported = corpus.path().join("unsupported.xyz");
    assert!(engine
        .add_sources(None, None, &[unsupported.to_string_lossy().to_string()], true)
        .is_err());

    // Quoted path with spaces, environment expansion, and include_subfolders=false.
    std::env::set_var("CLUEDOCS_TEST_CORPUS", root.to_string_lossy().to_string());
    let quoted = format!(" \"%CLUEDOCS_TEST_CORPUS%\" ");
    let preview = engine.preview_sources(&[quoted.clone()], false);
    assert_eq!(preview.valid_count, 1);
    assert_eq!(preview.total_supported, 1, "only direct children when subfolders are off");
    let added = engine.add_sources(None, None, &[quoted], false).unwrap();
    assert_eq!(added.total_added_documents, 1);
    let _ = refresh(&engine, &added.library.id);
    let r = search(
        &engine,
        None,
        &added.library.id,
        "alpha",
        SearchMode::Exact,
        false,
        SearchTarget::Global,
    );
    assert_eq!(r.stage_result.matched_document_count, 1);
    assert_eq!(r.stage_result.groups[0].document.display_name, "inside.txt");
    assert!(!r.stage_result.groups[0].document.path.to_lowercase().contains("outside"));

    // Multiple sources in one library, direct individual file, and duplicate rejection.
    let direct = corpus.path().join("outside.txt").to_string_lossy().to_string();
    let added2 = engine
        .add_sources(Some(&added.library.id), None, &[direct.clone()], false)
        .unwrap();
    assert_eq!(added2.added_sources.len(), 1);
    assert_eq!(added2.total_added_documents, 1);
    assert!(added2.skipped.is_empty());
    let duplicate = engine.add_sources(Some(&added.library.id), None, &[direct], false);
    assert!(duplicate.is_err());
    let detail = engine.get_library_detail(&added.library.id).unwrap();
    assert_eq!(detail.sources.len(), 2);
    let _ = refresh(&engine, &added.library.id);
    let r2 = search(
        &engine,
        None,
        &added.library.id,
        "alpha",
        SearchMode::Exact,
        false,
        SearchTarget::Global,
    );
    assert_eq!(r2.stage_result.matched_document_count, 2);

    // Remove one source; the other remains.
    let removed = engine.remove_source(&detail.sources[0].id).unwrap();
    assert_eq!(removed.sources.len(), 1);
    let _ = refresh(&engine, &added.library.id);
    let r3 = search(
        &engine,
        None,
        &added.library.id,
        "alpha",
        SearchMode::Exact,
        false,
        SearchTarget::Global,
    );
    assert_eq!(r3.stage_result.matched_document_count, 1);

    // Rename the library and saved investigation.
    let renamed = engine.rename_library(&added.library.id, "Renamed Library").unwrap();
    assert_eq!(renamed.name, "Renamed Library");
    engine.rename_investigation(&r3.investigation.id, "Alpha check").unwrap();
    assert_eq!(engine.get_investigation(&r3.investigation.id).unwrap().name, "Alpha check");
    std::env::remove_var("CLUEDOCS_TEST_CORPUS");
}

#[test]
fn incremental_refresh_reconciles_saved_trails_and_clears_stale_hits() {
    let _guard = PDFIUM_TEST_LOCK.lock().unwrap_or_else(|poison| poison.into_inner());
    let data = TempDir::new().unwrap();
    let corpus = TempDir::new().unwrap();
    let folder = corpus.path().join("Refresh Lab");
    write_file(&folder.join("a.txt"), "alpha one\n");
    write_file(&folder.join("b.txt"), "alpha beta two\n");
    write_file(&folder.join("c.txt"), "gamma three\n");
    write_file(&folder.join("d.txt"), "alpha unchanged four\n");
    let engine = open_engine(data.path());
    let added = engine
        .add_sources(None, None, &[folder.to_string_lossy().to_string()], true)
        .unwrap();
    let lib = added.library.id.clone();
    let first = refresh(&engine, &lib);
    assert_eq!(first.indexed, 4);

    let s1 = search(&engine, None, &lib, "alpha", SearchMode::Exact, false, SearchTarget::Global);
    let inv = s1.investigation.id.clone();
    assert_eq!(s1.stage_result.matched_document_count, 3);
    let s2 = search(
        &engine,
        Some(&inv),
        &lib,
        "beta",
        SearchMode::Exact,
        false,
        SearchTarget::Narrow {
            after_stage_id: s1.active_stage_id,
        },
    );
    assert_eq!(s2.stage_result.matched_document_count, 1);
    assert_eq!(s2.stage_result.groups[0].document.display_name, "b.txt");

    // Modify b, delete d, modify c to gain alpha+beta, add e, leave a untouched.
    write_file(&folder.join("b.txt"), "omega revised content\n");
    fs::remove_file(folder.join("d.txt")).unwrap();
    write_file(&folder.join("c.txt"), "gamma alpha beta added\n");
    write_file(&folder.join("e.txt"), "alpha beta epsilon\n");
    let second = refresh(&engine, &lib);
    assert_eq!(second.total, 4);
    assert_eq!(second.unchanged, 1);
    assert_eq!(second.indexed, 3);
    assert_eq!(second.removed, 1);
    let detail = engine.get_investigation(&inv).unwrap();
    assert_eq!(detail.stages.len(), 2);
    assert!(detail.refresh_note.as_deref().unwrap().contains("Results now reflect the current index"));
    // Earlier scope 3 docs (a, c, e) -> beta matches c and e, not removed b.
    assert_eq!(detail.stages[1].scope_document_count, 3);
    assert_eq!(detail.stages[1].matched_document_count, 2);
    assert!(!detail.undo_available, "refresh clears stale undo snapshots");
    let view = engine.get_stage_view(&detail.stages[1].id).unwrap();
    let names: BTreeSet<_> = view
        .stage_result
        .groups
        .iter()
        .map(|g| g.document.display_name.as_str())
        .collect();
    assert_eq!(names, BTreeSet::from(["c.txt", "e.txt"]));
    assert!(!names.contains("b.txt"));
    assert!(view
        .stage_result
        .groups
        .iter()
        .all(|group| group.document.display_name != "a.txt"));

    // Reload from disk: results remain current, and missing deleted file stays visible.
    let library = engine.get_library_detail(&lib).unwrap();
    assert_eq!(library.coverage.searchable, 4);
    assert_eq!(library.coverage.missing, 1, "deleted file remains visible as missing");
    let sources = &library.sources;
    assert_eq!(sources.len(), 1);
    // Simulate an unplugged/renamed source: docs become missing, sources stay visible.
    let moved = corpus.path().join("Refresh Lab Moved");
    fs::rename(&folder, &moved).unwrap();
    let missing_run = refresh(&engine, &lib);
    assert!(missing_run.removed >= 4);
    let library = engine.get_library_detail(&lib).unwrap();
    assert_eq!(library.sources[0].last_status, cluedocs_core::SourceStatus::Missing);
    assert_eq!(library.coverage.missing, 5);
    assert_eq!(library.coverage.searchable, 0);
    let refreshed = engine.get_investigation(&inv).unwrap();
    assert_eq!(refreshed.stages[0].matched_document_count, 0);
    assert_eq!(refreshed.stages[1].matched_document_count, 0);
    // Relink to the moved folder, then refresh; trail becomes meaningful again.
    engine
        .relink_source(&library.sources[0].id, &moved.to_string_lossy(), None)
        .unwrap();
    let relinked = refresh(&engine, &lib);
    assert_eq!(relinked.indexed, 4);
    let revived = engine.get_investigation(&inv).unwrap();
    assert_eq!(revived.stages[0].matched_document_count, 3);
    assert_eq!(revived.stages[1].matched_document_count, 2);
}

#[test]
fn copy_never_overwrites_and_exports_keep_locator_semantics() {
    let _guard = PDFIUM_TEST_LOCK.lock().unwrap_or_else(|poison| poison.into_inner());
    let data = TempDir::new().unwrap();
    let engine = open_engine(data.path());
    let folder = fixtures_root().join("Harborlight Research");
    let added = engine
        .add_sources(None, None, &[folder.to_string_lossy().to_string()], true)
        .unwrap();
    let lib = added.library.id.clone();
    let _ = refresh(&engine, &lib);
    let s1 = search(&engine, None, &lib, "social media post", SearchMode::Exact, false, SearchTarget::Global);
    let inv = s1.investigation.id.clone();
    let s2 = search(
        &engine,
        Some(&inv),
        &lib,
        "letter to the editor",
        SearchMode::Exact,
        false,
        SearchTarget::Narrow { after_stage_id: s1.active_stage_id },
    );
    let s3 = search(
        &engine,
        Some(&inv),
        &lib,
        "invit*",
        SearchMode::Prefix,
        false,
        SearchTarget::Narrow { after_stage_id: s2.active_stage_id },
    );
    let stage_id = s3.active_stage_id.clone();
    let stage3 = engine.get_stage_view(&stage_id).unwrap().stage_result;
    assert_eq!(stage3.matched_document_count, 2);
    assert_eq!(stage3.total_occurrences, 8);

    // --- Copy (COPY only) with a pre-existing collision --------------------
    let dest = TempDir::new().unwrap();
    write_file(&dest.path().join("northstar-engagement.pdf"), "do-not-overwrite");
    let originals: Vec<_> = stage3
        .groups
        .iter()
        .map(|g| {
            (
                g.document.path.clone(),
                fs::read(&g.document.path).unwrap(),
            )
        })
        .collect();
    let report = engine.copy_stage_documents(&stage_id, &dest.path().to_string_lossy()).unwrap();
    assert_eq!(report.copied.len(), 2);
    assert!(report.errors.is_empty());
    assert!(report.copied.iter().all(|item| item.verified));
    assert_eq!(fs::read_to_string(dest.path().join("northstar-engagement.pdf")).unwrap(), "do-not-overwrite");
    let renamed = dest.path().join("northstar-engagement (1).pdf");
    assert!(renamed.is_file());
    assert!(dest.path().join("editorial-planning.docx").is_file());
    for (source, bytes) in &originals {
        assert_eq!(&fs::read(source).unwrap(), bytes, "originals are untouched");
    }
    let second_copy = engine.copy_stage_documents(&stage_id, &dest.path().to_string_lossy()).unwrap();
    assert!(second_copy.copied.iter().any(|item| item.dest_path.ends_with("northstar-engagement (2).pdf")));
    assert!(second_copy.copied.iter().any(|item| item.dest_path.ends_with("editorial-planning (1).docx")));

    // --- Exports -----------------------------------------------------------
    let out = TempDir::new().unwrap();
    let html_path = out.path().join("report.html");
    let html = engine
        .export_stage(&stage_id, ExportKind::Html, &html_path.to_string_lossy())
        .unwrap();
    let html_text = fs::read_to_string(&html_path).unwrap();
    assert!(html.bytes > 5000);
    assert!(html_text.contains("2 documents · 8 matches on 5 locations"));
    assert!(html_text.contains("letter to the editor"));
    assert!(html_text.contains("PDF p.3"));
    assert!(html_text.contains("DOCX table 1, row 2, cell 1"));
    assert!(html_text.contains("<mark>"));
    assert!(!html_text.contains("<script"));
    assert!(!html_text.contains("http://"));
    assert!(!html_text.contains("https://"));
    assert!(html_text.contains("DOCX locations are sequential paragraph numbers"));

    let occ_path = out.path().join("occurrences.csv");
    let occ = engine
        .export_stage(&stage_id, ExportKind::OccurrencesCsv, &occ_path.to_string_lossy())
        .unwrap();
    assert_eq!(occ.rows, Some(8));
    let mut reader = csv::Reader::from_path(&occ_path).unwrap();
    let headers = reader.headers().unwrap().clone();
    for expected in [
        "investigation_id",
        "stage_id",
        "stage_position",
        "mode",
        "relative_path",
        "format",
        "locator_type",
        "locator_label",
        "occurrence_number_at_location",
        "occurrence_number_in_document",
        "matched_wording",
        "context",
    ] {
        assert!(headers.iter().any(|h| h == expected), "missing {expected}");
    }
    let records: Vec<csv::StringRecord> = reader.records().map(|row| row.unwrap()).collect();
    assert_eq!(records.len(), 8);
    let col = |name: &str| headers.iter().position(|h| h == name).unwrap();
    let labels: BTreeSet<_> = records.iter().map(|r| r[col("locator_label")].to_string()).collect();
    assert!(labels.contains("PDF p.2"));
    assert!(labels.contains("PDF p.3"));
    assert!(labels.contains("DOCX paragraph 5"));
    assert!(labels.contains("DOCX table 1, row 2, cell 1"));
    assert!(!labels
        .iter()
        .any(|label| label.contains("DOCX p.") || label.contains("DOCX page")));
    assert_eq!(records[0][col("stage_position")], "3".to_string());
    assert_eq!(records[0][col("mode")].to_string(), "word_family");
    for record in &records {
        assert_eq!(record[col("investigation_id")], inv);
        assert_eq!(record[col("stage_id")], stage_id);
    }

    let short_path = out.path().join("shortlist.csv");
    let short = engine
        .export_stage(&stage_id, ExportKind::ShortlistCsv, &short_path.to_string_lossy())
        .unwrap();
    assert_eq!(short.rows, Some(2));
    let mut reader = csv::Reader::from_path(&short_path).unwrap();
    let headers = reader.headers().unwrap().clone();
    for expected in [
        "final_stage_occurrences",
        "final_stage_locators",
        "stage_1_query",
        "stage_2_matched",
        "stage_3_locator_type",
    ] {
        assert!(headers.iter().any(|h| h == expected), "missing {expected}");
    }
    let rows: Vec<csv::StringRecord> = reader.records().map(|row| row.unwrap()).collect();
    assert_eq!(rows.len(), 2);
    let col = |name: &str| headers.iter().position(|h| h == name).unwrap();
    let north = rows
        .iter()
        .find(|row| row[col("filename")].to_string() == "northstar-engagement.pdf")
        .unwrap();
    assert_eq!(north[col("final_stage_occurrences")].to_string(), "5");
    assert_eq!(north[col("final_stage_locations")].to_string(), "2");
    assert_eq!(north[col("stage_1_matched")].to_string(), "yes");
    assert_eq!(north[col("stage_2_matched")].to_string(), "yes");
    assert_eq!(north[col("stage_3_occurrences")].to_string(), "5");
    assert!(north[col("final_stage_locators")].contains("PDF p.2"));
    let editorial_row = rows
        .iter()
        .find(|row| row[col("filename")].to_string() == "editorial-planning.docx")
        .unwrap();
    assert!(editorial_row[col("final_stage_locators")].contains("DOCX paragraph 5"));
    assert!(editorial_row[col("final_stage_locators")].contains("DOCX table 1, row 2, cell 1"));
    assert_eq!(
        editorial_row[col("final_stage_locator_type")].to_string(),
        "docx_paragraph+docx_table_cell"
    );

    // Citations use correct mixed locator labels.
    let citations = engine.citations_for_stage(&stage_id).unwrap();
    assert!(citations.contains("northstar-engagement.pdf — PDF p.2"));
    assert!(citations.contains("editorial-planning.docx — DOCX paragraph 5"));
    assert!(citations.contains("DOCX table 1, row 2, cell 1"));
    assert!(!citations.contains("DOCX p."));
}

#[test]
fn immediate_cancel_never_reports_success_and_html_is_escaped() {
    let _guard = PDFIUM_TEST_LOCK.lock().unwrap_or_else(|poison| poison.into_inner());
    let data = TempDir::new().unwrap();
    let corpus = TempDir::new().unwrap();
    let folder = corpus.path().join("Cancel and Escape");
    write_file(
        &folder.join("markup.txt"),
        "alpha <script>alert('x')</script> & beta\n",
    );
    let engine = open_engine(data.path());
    let added = engine
        .add_sources(None, None, &[folder.to_string_lossy().to_string()], true)
        .unwrap();
    let lib = added.library.id.clone();
    let cancel = AtomicBool::new(true);
    let pause = AtomicBool::new(false);
    let cancelled = engine.refresh_library(&lib, &cancel, &pause, |_| {}).unwrap();
    assert!(cancelled.cancelled);
    assert_eq!(cancelled.phase, "cancelled");
    assert_eq!(cancelled.indexed, 0);
    assert_eq!(cancelled.coverage.searchable, 0);
    assert_eq!(cancelled.coverage.pending, 1);
    // Cannot search pending docs; no misleading success index.
    assert!(engine
        .run_search(&SearchRequest {
            investigation_id: None,
            library_id: lib.clone(),
            query: "alpha".into(),
            mode: SearchMode::Exact,
            match_case: false,
            target: SearchTarget::Global,
        })
        .is_err());
    // Real indexing succeeds on the retry.
    let cancel = AtomicBool::new(false);
    let summary = engine.refresh_library(&lib, &cancel, &pause, |_| {}).unwrap();
    assert!(!summary.cancelled);
    assert_eq!(summary.indexed, 1);

    // HTML escaping of snippet content.
    let run = search(&engine, None, &lib, "alpha", SearchMode::Exact, false, SearchTarget::Global);
    let out = TempDir::new().unwrap();
    let html_path = out.path().join("escaped.html");
    engine
        .export_stage(&run.active_stage_id, ExportKind::Html, &html_path.to_string_lossy())
        .unwrap();
    let html = fs::read_to_string(&html_path).unwrap();
    assert!(html.contains("&lt;script&gt;alert(&#39;x&#39;)&lt;/script&gt; &amp; beta"));
    assert!(!html.contains("<script>alert"));

    // Deleting the saved investigation only removes local investigation state.
    engine.delete_investigation(&run.investigation.id).unwrap();
    assert!(engine.get_investigation(&run.investigation.id).is_err());
    // Delete library leaves originals intact.
    engine.delete_library(&lib).unwrap();
    assert!(folder.join("markup.txt").is_file());
    assert_eq!(engine.bootstrap().unwrap().libraries.len(), 0);
}
