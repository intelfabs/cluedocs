use std::collections::{BTreeMap, BTreeSet, HashMap, HashSet};
use std::fs;
use std::io::Write;
#[cfg(debug_assertions)]
use std::panic::{catch_unwind, AssertUnwindSafe};
use std::path::{Path, PathBuf};
use std::sync::atomic::AtomicBool;
use std::sync::Mutex;

use cluedocs_core::normalize::{
    build_context, collapse_ws, normalize_cased, normalize_for_search, normalize_with_map,
};
use cluedocs_core::pathing::{modified_iso, modified_ns};
use cluedocs_core::search::CompiledQuery;
use cluedocs_core::store::{self, StageRow};
use cluedocs_core::{
    DocumentStatus, DocumentSummary, Engine, ExportKind, Format, Locator, ScopeKind, SearchMode,
    SearchRequest, SearchTarget, StageResult, StageViewResponse,
};
use rusqlite::{params, Connection};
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
    assert!(
        !stage2.undo_available,
        "adding a child branch is non-destructive and needs no undo"
    );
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
    assert_eq!(detail.stages[0].parent_stage_id, None);
    assert_eq!(
        detail.stages[1].parent_stage_id.as_deref(),
        Some(stage1.active_stage_id.as_str())
    );
    assert_eq!(
        detail.stages[2].parent_stage_id.as_deref(),
        Some(stage2.active_stage_id.as_str())
    );
    assert_eq!(detail.active_stage_id.as_deref(), Some(stage3.active_stage_id.as_str()));
    assert!(!detail.undo_available, "branch creation must not offer Undo narrowing");
    assert!(detail.name.starts_with("social media post · "));

    // Stage view returns the same stored counts and full preview data.
    let view = engine.get_stage_view(&stage2.active_stage_id).unwrap();
    assert_eq!(view.stage_result.matched_document_count, 3);
    assert_eq!(view.stage_result.total_occurrences, 4);
    assert_eq!(view.investigation.stages.len(), 3, "all branches stay intact");
    let first_block = view.stage_result.groups[0].locations[0].block_id;
    let preview = engine.get_block_preview(first_block).unwrap();
    assert!(preview.raw_text.len() > 10);
    assert!(!preview.raw_text.is_empty());

    // Every node loads by id; selecting one makes the active selection explicit.
    let view3 = engine.get_stage_view(&stage3.active_stage_id).unwrap();
    assert_eq!(view3.stage_result.matched_document_count, 2);
    assert_eq!(view3.stage_result.total_occurrences, 8);
    assert_eq!(
        view3.investigation.active_stage_id.as_deref(),
        Some(stage3.active_stage_id.as_str())
    );
    let root_selected = engine.set_active_stage(&inv, None).unwrap();
    assert_eq!(root_selected.active_stage_id, None);
    assert_eq!(root_selected.stages.len(), 3);
    let back = engine
        .set_active_stage(&inv, Some(&stage3.active_stage_id))
        .unwrap();
    assert_eq!(back.active_stage_id.as_deref(), Some(stage3.active_stage_id.as_str()));

    // Saved investigation and active selection survive an app restart.
    engine.set_active_investigation(Some(&inv)).unwrap();
    drop(engine);
    let reopened = open_engine(data.path());
    let bootstrap = reopened.bootstrap().unwrap();
    assert_eq!(bootstrap.libraries.len(), 1);
    assert_eq!(bootstrap.investigations.len(), 1);
    assert_eq!(bootstrap.investigations[0].search_count, 3);
    assert_eq!(bootstrap.active_investigation.as_ref().unwrap().id, inv);
    assert_eq!(bootstrap.active_investigation.as_ref().unwrap().stages.len(), 3);
    assert_eq!(
        bootstrap.active_investigation.as_ref().unwrap().active_stage_id.as_deref(),
        Some(stage3.active_stage_id.as_str())
    );
    assert_eq!(bootstrap.active_library.as_ref().unwrap().library.id, library_id);
}

#[test]
fn persistent_search_tree_branches_edits_and_reconciliation() {
    let _guard = PDFIUM_TEST_LOCK.lock().unwrap_or_else(|poison| poison.into_inner());
    let data = TempDir::new().unwrap();
    let corpus = TempDir::new().unwrap();
    let folder = corpus.path().join("Tree Lab");
    write_file(&folder.join("a.txt"), "speech post alpha\n");
    write_file(&folder.join("b.txt"), "speech only beta\n");
    write_file(&folder.join("c.txt"), "script gamma post\n");
    write_file(&folder.join("d.txt"), "alpha delta\n");
    let engine = open_engine(data.path());
    let added = engine
        .add_sources(None, None, &[folder.to_string_lossy().to_string()], true)
        .unwrap();
    let lib = added.library.id.clone();
    let first_index = refresh(&engine, &lib);
    assert_eq!(first_index.indexed, 4);

    // 1. Search "speech" from All documents, then "post" inside it:
    //    All documents -> speech -> post.
    let s1 = search(&engine, None, &lib, "speech", SearchMode::Exact, false, SearchTarget::Global);
    let inv = s1.investigation.id.clone();
    let speech_id = s1.active_stage_id.clone();
    assert_eq!(s1.stage_result.matched_document_count, 2);
    let s2 = search(
        &engine,
        Some(&inv),
        &lib,
        "post",
        SearchMode::Exact,
        false,
        SearchTarget::Narrow { after_stage_id: speech_id.clone() },
    );
    let post_id = s2.active_stage_id.clone();
    assert_eq!(s2.stage_result.matched_document_count, 1);
    assert_eq!(s2.stage_result.scope_document_count, 2);
    let after_first_branch = engine.get_investigation(&inv).unwrap();
    assert_eq!(after_first_branch.stages.len(), 2);
    assert_eq!(after_first_branch.stages[0].parent_stage_id, None);
    assert_eq!(after_first_branch.stages[1].parent_stage_id.as_deref(), Some(speech_id.as_str()));
    assert_eq!(after_first_branch.active_stage_id.as_deref(), Some(post_id.as_str()));
    assert!(!after_first_branch.undo_available);

    // 2. From All documents search "script": a second root branch appears and
    //    nothing disappears or is replaced.
    let s3 = search(&engine, Some(&inv), &lib, "script", SearchMode::Exact, false, SearchTarget::Global);
    let script_id = s3.active_stage_id.clone();
    assert_eq!(s3.stage_result.matched_document_count, 1);
    assert!(s3.notice.is_none(), "adding a root branch is non-destructive");
    let after_root_branch = engine.get_investigation(&inv).unwrap();
    assert_eq!(after_root_branch.stages.len(), 3);
    assert_eq!(after_root_branch.active_stage_id.as_deref(), Some(script_id.as_str()));
    let speech_node = after_root_branch.stages.iter().find(|s| s.id == speech_id).unwrap();
    assert_eq!(speech_node.parent_stage_id, None);
    assert_eq!(speech_node.matched_document_count, 2);
    let post_node = after_root_branch.stages.iter().find(|s| s.id == post_id).unwrap();
    assert_eq!(post_node.parent_stage_id.as_deref(), Some(speech_id.as_str()));
    let script_node = after_root_branch.stages.iter().find(|s| s.id == script_id).unwrap();
    assert_eq!(script_node.parent_stage_id, None);
    assert!(script_node.position > post_node.position, "positions are stable creation order");
    assert!(!after_root_branch.undo_available);

    // 3. Search again inside a node that already has children: the new child
    //    is added while the existing child remains.
    let s4 = search(
        &engine,
        Some(&inv),
        &lib,
        "beta",
        SearchMode::Exact,
        false,
        SearchTarget::Narrow { after_stage_id: speech_id.clone() },
    );
    let beta_child_id = s4.active_stage_id.clone();
    assert_eq!(s4.stage_result.matched_document_count, 1);
    assert_eq!(s4.stage_result.groups[0].document.display_name, "b.txt");
    let after_second_child = engine.get_investigation(&inv).unwrap();
    assert_eq!(after_second_child.stages.len(), 4);
    assert_eq!(
        after_second_child
            .stages
            .iter()
            .filter(|s| s.parent_stage_id.as_deref() == Some(speech_id.as_str()))
            .count(),
        2
    );
    assert!(after_second_child.stages.iter().any(|s| s.id == post_id));
    assert_eq!(after_second_child.active_stage_id.as_deref(), Some(beta_child_id.as_str()));

    // Add a grandchild under post to exercise parent-before-child recompute.
    let s5 = search(
        &engine,
        Some(&inv),
        &lib,
        "alpha",
        SearchMode::Exact,
        false,
        SearchTarget::Narrow { after_stage_id: post_id.clone() },
    );
    let grandchild_id = s5.active_stage_id.clone();
    assert_eq!(s5.stage_result.matched_document_count, 1);

    // 4. "Search entire library" from the deep node adds another root branch
    //    without changing the existing branch.
    let s6 = search(&engine, Some(&inv), &lib, "delta", SearchMode::Exact, false, SearchTarget::Global);
    let delta_root_id = s6.active_stage_id.clone();
    assert_eq!(s6.stage_result.matched_document_count, 1);
    assert!(s6.notice.is_none());
    let after_all_branches = engine.get_investigation(&inv).unwrap();
    assert_eq!(after_all_branches.stages.len(), 6);
    assert_eq!(after_all_branches.active_stage_id.as_deref(), Some(delta_root_id.as_str()));
    assert_eq!(
        after_all_branches
            .stages
            .iter()
            .filter(|s| s.parent_stage_id.is_none())
            .count(),
        3
    );
    let post_before = after_all_branches.stages.iter().find(|s| s.id == post_id).unwrap().clone();
    assert_eq!(post_before.matched_document_count, 1);
    let speech_before = after_all_branches.stages.iter().find(|s| s.id == speech_id).unwrap().clone();
    assert_eq!(speech_before.matched_document_count, 2);

    // Exporting a node follows only its branch (speech -> post -> alpha).
    let out_dir = TempDir::new().unwrap();
    let branch_html = out_dir.path().join("branch.html");
    engine
        .export_stage(&grandchild_id, ExportKind::Html, &branch_html.to_string_lossy())
        .unwrap();
    let branch_text = fs::read_to_string(&branch_html).unwrap();
    assert!(branch_text.contains("speech"));
    assert!(branch_text.contains("post"));
    assert!(branch_text.contains("alpha"));
    assert!(!branch_text.contains("delta"));
    assert!(!branch_text.contains("beta"));

    // 5. Close and reopen: every node id, parent link, and result loads by id.
    drop(engine);
    let engine = open_engine(data.path());
    let reopened = engine.get_investigation(&inv).unwrap();
    assert_eq!(reopened.stages.len(), 6);
    assert_eq!(reopened.active_stage_id.as_deref(), Some(delta_root_id.as_str()));
    for expected in [
        (&speech_id, 2usize),
        (&post_id, 1),
        (&script_id, 1),
        (&beta_child_id, 1),
        (&grandchild_id, 1),
        (&delta_root_id, 1),
    ] {
        let view = engine.get_stage_view(expected.0).unwrap();
        assert_eq!(view.stage_result.matched_document_count as usize, expected.1);
        assert_eq!(view.investigation.stages.len(), 6);
    }
    assert_eq!(
        engine.get_investigation(&inv).unwrap().active_stage_id.as_deref(),
        Some(delta_root_id.as_str())
    );

    // Index reconciliation recomputes the whole tree in parent-before-child
    // order, preserving every branch and node id.
    write_file(&folder.join("b.txt"), "speech post beta alpha\n");
    write_file(&folder.join("e.txt"), "speech beta epsilon\n");
    let refreshed = refresh(&engine, &lib);
    assert_eq!(refreshed.indexed, 2);
    let reconciled = engine.get_investigation(&inv).unwrap();
    assert_eq!(reconciled.stages.len(), 6);
    assert!(reconciled
        .refresh_note
        .as_deref()
        .unwrap()
        .contains("Results now reflect the current index"));
    let count_of = |detail: &cluedocs_core::InvestigationDetail, id: &str| {
        detail.stages.iter().find(|s| s.id == id).unwrap().matched_document_count
    };
    assert_eq!(count_of(&reconciled, &speech_id), 3);
    assert_eq!(count_of(&reconciled, &post_id), 2);
    assert_eq!(count_of(&reconciled, &script_id), 1);
    assert_eq!(count_of(&reconciled, &beta_child_id), 2);
    assert_eq!(count_of(&reconciled, &grandchild_id), 2);
    assert_eq!(count_of(&reconciled, &delta_root_id), 1);
    for id in [&speech_id, &post_id, &script_id, &beta_child_id, &grandchild_id, &delta_root_id] {
        assert!(reconciled.stages.iter().any(|s| &s.id == id), "node id {id} preserved");
    }
    let post_after = reconciled.stages.iter().find(|s| s.id == post_id).unwrap();
    assert_eq!(post_after.parent_stage_id.as_deref(), Some(speech_id.as_str()));
    let grandchild_after = reconciled.stages.iter().find(|s| s.id == grandchild_id).unwrap();
    assert_eq!(grandchild_after.parent_stage_id.as_deref(), Some(post_id.as_str()));
    let grandchild_names: BTreeSet<_> = engine
        .get_stage_view(&grandchild_id)
        .unwrap()
        .stage_result
        .groups
        .iter()
        .map(|g| g.document.display_name.clone())
        .collect();
    assert_eq!(grandchild_names, BTreeSet::from(["a.txt".into(), "b.txt".into()]));
    let beta_names: BTreeSet<_> = engine
        .get_stage_view(&beta_child_id)
        .unwrap()
        .stage_result
        .groups
        .iter()
        .map(|g| g.document.display_name.clone())
        .collect();
    assert_eq!(beta_names, BTreeSet::from(["b.txt".into(), "e.txt".into()]));

    drop(engine);
    let engine = open_engine(data.path());
    let reloaded = engine.get_investigation(&inv).unwrap();
    assert_eq!(reloaded.stages.len(), 6);
    assert_eq!(count_of(&reloaded, &grandchild_id), 2);
    assert_eq!(count_of(&reloaded, &post_id), 2);

    // 6. Edit a parent: descendants stay and recompute against their parent's
    //    updated matches; sibling branches are untouched; Undo restores it.
    let edit = search(
        &engine,
        Some(&inv),
        &lib,
        "gamma",
        SearchMode::Exact,
        false,
        SearchTarget::Edit { stage_id: speech_id.clone() },
    );
    assert!(edit.undo_available, "editing a search offers Undo");
    assert!(edit.notice.as_deref().unwrap_or_default().contains("Undo"));
    assert_eq!(edit.active_stage_id, speech_id);
    assert_eq!(edit.stage_result.query, "gamma");
    assert_eq!(edit.stage_result.matched_document_count, 1);
    let edited = engine.get_investigation(&inv).unwrap();
    assert_eq!(edited.stages.len(), 6);
    assert_eq!(count_of(&edited, &speech_id), 1);
    assert_eq!(count_of(&edited, &post_id), 1, "post recomputed inside gamma's matches");
    assert_eq!(count_of(&edited, &beta_child_id), 0, "empty descendant stays visible");
    assert_eq!(count_of(&edited, &grandchild_id), 0, "empty grandchild stays visible");
    assert_eq!(count_of(&edited, &script_id), 1, "sibling branch untouched");
    assert_eq!(count_of(&edited, &delta_root_id), 1, "other root branch untouched");
    for id in [&speech_id, &post_id, &script_id, &beta_child_id, &grandchild_id, &delta_root_id] {
        assert!(edited.stages.iter().any(|s| &s.id == id), "edit kept node id {id}");
    }
    let post_edited = edited.stages.iter().find(|s| s.id == post_id).unwrap();
    assert_eq!(post_edited.parent_stage_id.as_deref(), Some(speech_id.as_str()));
    let grandchild_edited = edited.stages.iter().find(|s| s.id == grandchild_id).unwrap();
    assert_eq!(grandchild_edited.parent_stage_id.as_deref(), Some(post_id.as_str()));
    assert_eq!(grandchild_edited.matched_document_count, 0);
    let empty_view = engine.get_stage_view(&grandchild_id).unwrap();
    assert!(empty_view.stage_result.groups.is_empty());
    assert_eq!(empty_view.investigation.stages.len(), 6);

    engine.set_active_stage(&inv, Some(&speech_id)).unwrap();
    let undone = engine.undo_last_action(&inv).unwrap();
    assert!(!undone.undo_available);
    assert_eq!(undone.investigation.stages.len(), 6);
    assert_eq!(undone.active_stage_id, speech_id);
    assert_eq!(undone.stage_result.query, "speech");
    assert_eq!(undone.stage_result.matched_document_count, 3);
    assert_eq!(count_of(&undone.investigation, &speech_id), 3);
    assert_eq!(count_of(&undone.investigation, &post_id), 2);
    assert_eq!(count_of(&undone.investigation, &beta_child_id), 2);
    assert_eq!(count_of(&undone.investigation, &grandchild_id), 2);
    assert_eq!(count_of(&undone.investigation, &script_id), 1);
    assert_eq!(count_of(&undone.investigation, &delta_root_id), 1);
    for id in [&speech_id, &post_id, &script_id, &beta_child_id, &grandchild_id, &delta_root_id] {
        assert!(undone.investigation.stages.iter().any(|s| &s.id == id), "undo kept node id {id}");
    }

    // 7. New Search opens a fresh workspace while the previous tree stays
    //    saved under Saved searches.
    engine.set_active_investigation(None).unwrap();
    let draft = engine.bootstrap().unwrap();
    assert!(draft.active_investigation.is_none());
    assert_eq!(draft.investigations.len(), 1);
    assert_eq!(draft.investigations[0].search_count, 6);
    let fresh = search(&engine, None, &lib, "script", SearchMode::Exact, false, SearchTarget::Global);
    assert_ne!(fresh.investigation.id, inv);
    assert_eq!(fresh.investigation.stages.len(), 1);
    let listed = engine.bootstrap().unwrap();
    assert_eq!(listed.investigations.len(), 2);
    assert_eq!(
        listed
            .investigations
            .iter()
            .find(|item| item.id == inv)
            .unwrap()
            .search_count,
        6
    );
    let old_tree = engine.get_investigation(&inv).unwrap();
    assert_eq!(old_tree.stages.len(), 6);
    assert_eq!(count_of(&old_tree, &speech_id), 3);
    assert_eq!(count_of(&old_tree, &grandchild_id), 2);
    assert_eq!(engine.get_stage_view(&post_id).unwrap().stage_result.query, "post");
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
fn excerpt_keys_group_exact_visible_excerpts_without_collapsing_occurrences() {
    let _guard = PDFIUM_TEST_LOCK.lock().unwrap_or_else(|poison| poison.into_inner());
    let data = TempDir::new().unwrap();
    let corpus = TempDir::new().unwrap();
    let folder = corpus.path().join("Excerpt Lab");
    write_file(&folder.join("a.txt"), "Alpha beta gamma.\n");
    write_file(&folder.join("b.txt"), "ALPHA   beta\ngamma.\n");
    write_file(
        &folder.join("dup.txt"),
        "Alpha beta gamma.\n\nAlpha beta gamma.\n",
    );
    write_file(&folder.join("c.txt"), "Alpha-beta gamma.\n");
    write_file(&folder.join("f.txt"), "Alpha beta, gamma.\n");
    write_file(&folder.join("g.txt"), "Alpha beta gamma…\n");
    write_file(&folder.join("h.txt"), "alpha alpha\n");
    write_file(&folder.join("e.txt"), "alpha beta gamma.\n");

    let engine = open_engine(data.path());
    let added = engine
        .add_sources(None, None, &[folder.to_string_lossy().to_string()], true)
        .unwrap();
    let library_id = added.library.id.clone();
    let indexed = refresh(&engine, &library_id);
    assert_eq!(indexed.indexed, 8);

    let run = search(
        &engine,
        None,
        &library_id,
        "alpha",
        SearchMode::Exact,
        false,
        SearchTarget::Global,
    );
    let result = &run.stage_result;
    // Grouping is a derived view: every document, location, and occurrence
    // total is still the raw engine count.
    assert_eq!(result.matched_document_count, 8);
    assert_eq!(result.matched_location_count, 9);
    assert_eq!(result.total_occurrences, 10);

    let document = |name: &str| {
        result
            .groups
            .iter()
            .find(|group| group.document.display_name == name)
            .unwrap_or_else(|| panic!("missing document {name}"))
    };
    let only_key = |name: &str| document(name).locations[0].occurrences[0].excerpt_key;

    let base = only_key("a.txt");
    assert_eq!(
        document("a.txt").locations[0].occurrences[0].matched_text,
        "Alpha"
    );
    assert_eq!(only_key("b.txt"), base, "case and whitespace variants share a key");
    assert_eq!(only_key("e.txt"), base);

    // One document can hold the same excerpt at two different locations.
    let repeated = document("dup.txt");
    assert_eq!(repeated.locations.len(), 2);
    assert_eq!(repeated.location_count, 2);
    assert_eq!(repeated.occurrence_count, 2);
    for location in &repeated.locations {
        assert_eq!(location.occurrences.len(), 1);
        assert_eq!(location.occurrences[0].excerpt_key, base);
    }

    let hyphen = only_key("c.txt");
    let comma = only_key("f.txt");
    let ellipsis = only_key("g.txt");
    for (label, key) in [("hyphen", hyphen), ("comma", comma), ("ellipsis", ellipsis)] {
        assert_ne!(key, base, "{label} variant must not group with the base excerpt");
    }
    assert_ne!(hyphen, comma);
    assert_ne!(hyphen, ellipsis);
    assert_ne!(comma, ellipsis);

    // Repeated hits in one block remain separate occurrences. Their full
    // visible text matches, but the highlighted span is in a different place.
    let repeated_block = document("h.txt");
    assert_eq!(repeated_block.locations.len(), 1);
    let repeated_hits = &repeated_block.locations[0].occurrences;
    assert_eq!(repeated_hits.len(), 2);
    let repeated_first = repeated_hits[0].excerpt_key;
    let repeated_second = repeated_hits[1].excerpt_key;
    assert_ne!(repeated_first, repeated_second);
    for key in [repeated_first, repeated_second] {
        assert_ne!(key, base);
        assert_ne!(key, hyphen);
        assert_ne!(key, comma);
        assert_ne!(key, ellipsis);
    }

    let all_keys: BTreeSet<u32> = result
        .groups
        .iter()
        .flat_map(|group| group.locations.iter())
        .flat_map(|location| location.occurrences.iter())
        .map(|occurrence| occurrence.excerpt_key)
        .collect();
    assert_eq!(all_keys.len(), 6, "one shared base key, three punctuation variants, two positions");

    // The IPC shape uses the new camel-case field, while recomputing the view
    // returns stage-local keys with the same exact-equality relationships.
    let serialized = serde_json::to_value(result).unwrap();
    assert_eq!(
        serialized["groups"][0]["locations"][0]["occurrences"][0]["excerptKey"]
            .as_u64()
            .unwrap() as u32,
        base
    );
    let flatten_keys = |stage: &cluedocs_core::StageResult| -> Vec<u32> {
        stage
            .groups
            .iter()
            .flat_map(|group| group.locations.iter())
            .flat_map(|location| location.occurrences.iter())
            .map(|occurrence| occurrence.excerpt_key)
            .collect()
    };
    let original_keys = flatten_keys(result);
    let first_view = engine.get_stage_view(&run.active_stage_id).unwrap();
    let second_view = engine.get_stage_view(&run.active_stage_id).unwrap();
    assert_eq!(flatten_keys(&first_view.stage_result), original_keys);
    assert_eq!(flatten_keys(&second_view.stage_result), original_keys);

    // The same identity rule applies to word-family and Match case searches.
    let family = search(
        &engine,
        None,
        &library_id,
        "alpha*",
        SearchMode::Prefix,
        false,
        SearchTarget::Global,
    );
    assert_eq!(family.stage_result.total_occurrences, 10);
    let family_keys: BTreeSet<u32> = family
        .stage_result
        .groups
        .iter()
        .flat_map(|group| group.locations.iter())
        .flat_map(|location| location.occurrences.iter())
        .map(|occurrence| occurrence.excerpt_key)
        .collect();
    assert_eq!(family_keys.len(), 6);

    let cased = search(
        &engine,
        None,
        &library_id,
        "Alpha",
        SearchMode::Exact,
        true,
        SearchTarget::Global,
    );
    assert_eq!(cased.stage_result.total_occurrences, 6);
    let cased_keys: BTreeSet<u32> = cased
        .stage_result
        .groups
        .iter()
        .flat_map(|group| group.locations.iter())
        .flat_map(|location| location.occurrences.iter())
        .map(|occurrence| occurrence.excerpt_key)
        .collect();
    assert_eq!(cased_keys.len(), 4);
}

#[test]
fn repeated_occurrences_can_share_an_excerpt_key_without_being_merged() {
    let _guard = PDFIUM_TEST_LOCK.lock().unwrap_or_else(|poison| poison.into_inner());
    let data = TempDir::new().unwrap();
    let corpus = TempDir::new().unwrap();
    let folder = corpus.path().join("Periodic Lab");
    // A periodic single block: interior occurrences have identical truncated
    // context before (last 72 chars) and after (first 96 chars), so their
    // bounded excerpts are canonically equal even though every occurrence has
    // its own raw and normalized offsets.
    write_file(&folder.join("periodic.txt"), &"alpha beta gamma delta ".repeat(20));

    let engine = open_engine(data.path());
    let added = engine
        .add_sources(None, None, &[folder.to_string_lossy().to_string()], true)
        .unwrap();
    let library_id = added.library.id.clone();
    assert_eq!(refresh(&engine, &library_id).indexed, 1);
    let run = search(
        &engine,
        None,
        &library_id,
        "alpha",
        SearchMode::Exact,
        false,
        SearchTarget::Global,
    );
    let result = &run.stage_result;
    assert_eq!(result.matched_document_count, 1);
    assert_eq!(result.matched_location_count, 1);
    assert_eq!(result.total_occurrences, 20);

    let location = &result.groups[0].locations[0];
    assert_eq!(location.occurrence_count, 20);
    assert_eq!(location.occurrences.len(), 20);
    let mut counts: HashMap<u32, usize> = HashMap::new();
    for occurrence in &location.occurrences {
        *counts.entry(occurrence.excerpt_key).or_insert(0) += 1;
        assert_eq!(occurrence.matched_text, "alpha");
    }
    assert_eq!(counts.len(), 9, "beside the 12 identical interiors, each boundary occurrence differs");
    assert_eq!(counts.values().filter(|count| **count == 12).count(), 1);
    assert_eq!(counts.values().sum::<usize>(), 20);
    let interior: Vec<_> = location
        .occurrences
        .iter()
        .filter(|occurrence| counts[&occurrence.excerpt_key] == 12)
        .collect();
    assert_eq!(interior.len(), 12);
    assert_eq!(interior[0].context_before, interior[11].context_before);
    assert_eq!(interior[0].context_after, interior[11].context_after);
    assert!(interior[0].context_before.starts_with('…'));
    assert!(interior[0].context_after.ends_with('…'));
    assert!(interior.windows(2).all(|pair| pair[0].raw_start < pair[1].raw_start));
    // Equal canonical keys never collapse the raw occurrence entries.
    let distinct_offsets: BTreeSet<(usize, usize)> = location
        .occurrences
        .iter()
        .map(|occurrence| (occurrence.raw_start, occurrence.raw_end))
        .collect();
    assert_eq!(distinct_offsets.len(), 20);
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

struct BranchFixture {
    _data: TempDir,
    corpus: TempDir,
    engine: Engine,
    library_id: String,
    investigation_id: String,
    report: String,
    speech: String,
    editor: String,
    script: String,
    sibling: String,
    appendix: String,
    second: String,
}

fn build_branch_fixture() -> BranchFixture {
    let data = TempDir::new().unwrap();
    let corpus = TempDir::new().unwrap();
    let folder = corpus.path().join("Context Menu Lab");
    write_file(
        &folder.join("a.txt"),
        "report speech editor script sibling appendix second\n",
    );
    write_file(
        &folder.join("b.txt"),
        "report speech editor sibling appendix\n",
    );
    write_file(&folder.join("c.txt"), "report appendix\n");
    let engine = open_engine(data.path());
    let added = engine
        .add_sources(None, None, &[folder.to_string_lossy().to_string()], true)
        .unwrap();
    let library_id = added.library.id.clone();
    let summary = refresh(&engine, &library_id);
    assert_eq!(summary.indexed, 3);

    let report_run = search(
        &engine,
        None,
        &library_id,
        "report",
        SearchMode::Exact,
        false,
        SearchTarget::Global,
    );
    let investigation_id = report_run.investigation.id.clone();
    let report = report_run.active_stage_id.clone();
    let speech = search(
        &engine,
        Some(&investigation_id),
        &library_id,
        "speech",
        SearchMode::Exact,
        false,
        SearchTarget::Narrow {
            after_stage_id: report.clone(),
        },
    )
    .active_stage_id;
    let editor = search(
        &engine,
        Some(&investigation_id),
        &library_id,
        "editor",
        SearchMode::Exact,
        false,
        SearchTarget::Narrow {
            after_stage_id: speech.clone(),
        },
    )
    .active_stage_id;
    let script = search(
        &engine,
        Some(&investigation_id),
        &library_id,
        "script",
        SearchMode::Exact,
        false,
        SearchTarget::Narrow {
            after_stage_id: editor.clone(),
        },
    )
    .active_stage_id;
    let sibling = search(
        &engine,
        Some(&investigation_id),
        &library_id,
        "sibling",
        SearchMode::Exact,
        false,
        SearchTarget::Narrow {
            after_stage_id: speech.clone(),
        },
    )
    .active_stage_id;
    let appendix = search(
        &engine,
        Some(&investigation_id),
        &library_id,
        "appendix",
        SearchMode::Exact,
        false,
        SearchTarget::Global,
    )
    .active_stage_id;
    let second = search(
        &engine,
        Some(&investigation_id),
        &library_id,
        "second",
        SearchMode::Exact,
        false,
        SearchTarget::Global,
    )
    .active_stage_id;
    BranchFixture {
        _data: data,
        corpus,
        engine,
        library_id,
        investigation_id,
        report,
        speech,
        editor,
        script,
        sibling,
        appendix,
        second,
    }
}

#[derive(Debug, PartialEq, Eq)]
struct ImmutableCounts {
    libraries: i64,
    sources: i64,
    documents: i64,
    blocks: i64,
}

fn immutable_counts(engine: &Engine) -> ImmutableCounts {
    let conn = Connection::open(engine.database_path()).unwrap();
    let count = |table: &str| -> i64 {
        conn.query_row(&format!("SELECT COUNT(*) FROM {table}"), [], |row| {
            row.get(0)
        })
        .unwrap()
    };
    ImmutableCounts {
        libraries: count("libraries"),
        sources: count("sources"),
        documents: count("documents"),
        blocks: count("blocks"),
    }
}

fn stage_snapshot(detail: &cluedocs_core::InvestigationDetail) -> HashMap<String, String> {
    detail
        .stages
        .iter()
        .map(|stage| (stage.id.clone(), serde_json::to_string(stage).unwrap()))
        .collect()
}

fn investigation_row_count(engine: &Engine, investigation_id: &str) -> i64 {
    Connection::open(engine.database_path())
        .unwrap()
        .query_row(
            "SELECT COUNT(*) FROM investigations WHERE id = ?1",
            [investigation_id],
            |row| row.get(0),
        )
        .unwrap()
}

fn undo_row_count(engine: &Engine, investigation_id: &str) -> i64 {
    Connection::open(engine.database_path())
        .unwrap()
        .query_row(
            "SELECT COUNT(*) FROM undo_stack WHERE investigation_id = ?1",
            [investigation_id],
            |row| row.get(0),
        )
        .unwrap()
}

fn set_updated_at(engine: &Engine, investigation_id: &str, timestamp: &str) {
    let conn = Connection::open(engine.database_path()).unwrap();
    conn.execute(
        "UPDATE investigations SET updated_at = ?1 WHERE id = ?2",
        params![timestamp, investigation_id],
    )
    .unwrap();
}

fn clear_active_stage_in_db(engine: &Engine, investigation_id: &str) {
    let conn = Connection::open(engine.database_path()).unwrap();
    conn.execute(
        "UPDATE investigations SET active_stage_id = NULL WHERE id = ?1",
        [investigation_id],
    )
    .unwrap();
}

#[test]
fn deleting_an_inactive_leaf_preserves_active_view_and_untouched_rows() {
    let _guard = PDFIUM_TEST_LOCK
        .lock()
        .unwrap_or_else(|poison| poison.into_inner());
    let fixture = build_branch_fixture();
    let before_detail = fixture
        .engine
        .get_investigation(&fixture.investigation_id)
        .unwrap();
    let before_stages = stage_snapshot(&before_detail);
    let before_counts = immutable_counts(&fixture.engine);
    let source_a = fixture.corpus.path().join("Context Menu Lab").join("a.txt");
    let original_source = fs::read_to_string(&source_a).unwrap();

    fixture.engine.get_stage_view(&fixture.script).unwrap();
    let before_active = fixture.engine.get_stage_view(&fixture.script).unwrap();
    let before_result = serde_json::to_value(&before_active.stage_result).unwrap();

    let response = fixture.engine.delete_stage(&fixture.sibling).unwrap();
    assert_eq!(response.deleted_stage_count, 1);
    assert!(!response.active_changed);
    assert!(response.stage_result.is_none());
    assert_eq!(
        response.active_stage_id.as_deref(),
        Some(fixture.script.as_str())
    );
    let updated = response.investigation.expect("surviving investigation");
    assert_eq!(
        updated.active_stage_id.as_deref(),
        Some(fixture.script.as_str())
    );
    assert_eq!(updated.stages.len(), 6);
    assert!(!updated
        .stages
        .iter()
        .any(|stage| stage.id == fixture.sibling));
    let after_stages = stage_snapshot(&updated);
    for (id, serialized) in &after_stages {
        assert_eq!(
            before_stages.get(id),
            Some(serialized),
            "untouched stage row changed: {id}"
        );
    }
    assert_eq!(
        updated
            .stages
            .iter()
            .find(|stage| stage.id == fixture.speech)
            .unwrap()
            .parent_stage_id
            .as_deref(),
        Some(fixture.report.as_str())
    );
    assert_eq!(
        updated
            .stages
            .iter()
            .find(|stage| stage.id == fixture.report)
            .unwrap()
            .parent_stage_id,
        None
    );

    let after_active = fixture.engine.get_stage_view(&fixture.script).unwrap();
    assert_eq!(
        serde_json::to_value(&after_active.stage_result).unwrap(),
        before_result
    );
    let bootstrap = fixture.engine.bootstrap().unwrap();
    assert_eq!(
        bootstrap
            .active_investigation
            .unwrap()
            .active_stage_id
            .as_deref(),
        Some(fixture.script.as_str())
    );
    assert_eq!(immutable_counts(&fixture.engine), before_counts);
    assert_eq!(fs::read_to_string(&source_a).unwrap(), original_source);
}

#[test]
fn deleting_an_internal_node_removes_only_its_subtree_without_renumbering() {
    let _guard = PDFIUM_TEST_LOCK
        .lock()
        .unwrap_or_else(|poison| poison.into_inner());
    let fixture = build_branch_fixture();
    let before_detail = fixture
        .engine
        .get_investigation(&fixture.investigation_id)
        .unwrap();
    let before_stages = stage_snapshot(&before_detail);
    let before_positions: HashMap<_, _> = before_detail
        .stages
        .iter()
        .map(|stage| (stage.id.clone(), stage.position))
        .collect();
    let before_counts = immutable_counts(&fixture.engine);

    let response = fixture.engine.delete_stage(&fixture.editor).unwrap();
    assert_eq!(response.deleted_stage_count, 2);
    assert!(response.stage_result.is_none());
    let updated = response.investigation.unwrap();
    let ids: BTreeSet<_> = updated
        .stages
        .iter()
        .map(|stage| stage.id.as_str())
        .collect();
    assert!(!ids.contains(fixture.editor.as_str()));
    assert!(!ids.contains(fixture.script.as_str()));
    assert!(ids.contains(fixture.speech.as_str()));
    assert!(ids.contains(fixture.sibling.as_str()));
    assert!(ids.contains(fixture.report.as_str()));
    assert!(ids.contains(fixture.appendix.as_str()));
    assert!(ids.contains(fixture.second.as_str()));
    for stage in &updated.stages {
        assert_eq!(before_positions.get(&stage.id), Some(&stage.position));
        if let Some(parent_id) = &stage.parent_stage_id {
            assert!(
                ids.contains(parent_id.as_str()),
                "orphan promoted for {}",
                stage.id
            );
        }
    }
    let after_stages = stage_snapshot(&updated);
    for (id, serialized) in &after_stages {
        assert_eq!(
            before_stages.get(id),
            Some(serialized),
            "surviving stage row changed: {id}"
        );
    }
    assert_eq!(immutable_counts(&fixture.engine), before_counts);
}

#[test]
fn deleting_the_active_leaf_selects_its_parent_and_returns_fresh_results() {
    let _guard = PDFIUM_TEST_LOCK
        .lock()
        .unwrap_or_else(|poison| poison.into_inner());
    let fixture = build_branch_fixture();
    fixture.engine.get_stage_view(&fixture.script).unwrap();
    let response = fixture.engine.delete_stage(&fixture.script).unwrap();
    assert_eq!(response.deleted_stage_count, 1);
    assert!(response.active_changed);
    assert_eq!(
        response.active_stage_id.as_deref(),
        Some(fixture.editor.as_str())
    );
    let result = response.stage_result.expect("fresh parent result");
    assert_eq!(result.stage_id, fixture.editor);
    assert_eq!(result.query, "editor");
    assert!(result.matched_document_count > 0);
    let updated = response.investigation.unwrap();
    assert_eq!(
        updated.active_stage_id.as_deref(),
        Some(fixture.editor.as_str())
    );
    assert!(!updated
        .stages
        .iter()
        .any(|stage| stage.id == fixture.script));
    let expected = fixture.engine.get_stage_view(&fixture.editor).unwrap();
    assert_eq!(
        serde_json::to_value(&result).unwrap(),
        serde_json::to_value(&expected.stage_result).unwrap()
    );
    let bootstrap = fixture.engine.bootstrap().unwrap();
    assert_eq!(
        bootstrap
            .active_investigation
            .unwrap()
            .active_stage_id
            .as_deref(),
        Some(fixture.editor.as_str())
    );
}

#[test]
fn deleting_a_branch_containing_the_active_descendant_selects_its_parent() {
    let _guard = PDFIUM_TEST_LOCK
        .lock()
        .unwrap_or_else(|poison| poison.into_inner());
    let fixture = build_branch_fixture();
    fixture.engine.get_stage_view(&fixture.script).unwrap();
    let response = fixture.engine.delete_stage(&fixture.editor).unwrap();
    assert_eq!(response.deleted_stage_count, 2);
    assert!(response.active_changed);
    assert_eq!(
        response.active_stage_id.as_deref(),
        Some(fixture.speech.as_str())
    );
    let result = response.stage_result.expect("fresh replacement result");
    assert_eq!(result.stage_id, fixture.speech);
    assert_eq!(result.query, "speech");
    assert!(result.matched_document_count > 0);
    let updated = response.investigation.unwrap();
    assert_eq!(
        updated.active_stage_id.as_deref(),
        Some(fixture.speech.as_str())
    );
    assert!(updated
        .stages
        .iter()
        .any(|stage| stage.id == fixture.sibling));
    let bootstrap = fixture.engine.bootstrap().unwrap();
    assert_eq!(
        bootstrap
            .active_investigation
            .unwrap()
            .active_stage_id
            .as_deref(),
        Some(fixture.speech.as_str())
    );
}

#[test]
fn deleting_a_root_branch_prefers_the_preceding_surviving_root() {
    let _guard = PDFIUM_TEST_LOCK
        .lock()
        .unwrap_or_else(|poison| poison.into_inner());
    let fixture = build_branch_fixture();
    fixture.engine.get_stage_view(&fixture.appendix).unwrap();
    let response = fixture.engine.delete_stage(&fixture.appendix).unwrap();
    assert_eq!(response.deleted_stage_count, 1);
    assert!(response.active_changed);
    assert_eq!(
        response.active_stage_id.as_deref(),
        Some(fixture.report.as_str())
    );
    let result = response.stage_result.expect("fresh root result");
    assert_eq!(result.stage_id, fixture.report);
    assert_eq!(result.query, "report");
    assert!(result.matched_document_count > 0);
}

#[test]
fn deleting_the_first_root_branch_with_no_preceding_root_uses_the_following_root() {
    let _guard = PDFIUM_TEST_LOCK
        .lock()
        .unwrap_or_else(|poison| poison.into_inner());
    let fixture = build_branch_fixture();
    fixture.engine.get_stage_view(&fixture.report).unwrap();
    let response = fixture.engine.delete_stage(&fixture.report).unwrap();
    assert_eq!(response.deleted_stage_count, 5);
    assert!(response.active_changed);
    assert_eq!(
        response.active_stage_id.as_deref(),
        Some(fixture.appendix.as_str())
    );
    let result = response.stage_result.expect("fresh following root result");
    assert_eq!(result.stage_id, fixture.appendix);
    assert_eq!(result.query, "appendix");
    assert!(result.matched_document_count > 0);
    let updated = response.investigation.unwrap();
    let ids: BTreeSet<_> = updated
        .stages
        .iter()
        .map(|stage| stage.id.as_str())
        .collect();
    assert_eq!(
        ids,
        BTreeSet::from([fixture.appendix.as_str(), fixture.second.as_str()])
    );
}

#[test]
fn deleting_the_only_branch_removes_search_undo_and_keeps_library_and_documents() {
    let _guard = PDFIUM_TEST_LOCK
        .lock()
        .unwrap_or_else(|poison| poison.into_inner());
    let data = TempDir::new().unwrap();
    let corpus = TempDir::new().unwrap();
    let folder = corpus.path().join("Only Branch Lab");
    let source = folder.join("only.txt");
    write_file(&source, "report alpha report beta\n");
    let engine = open_engine(data.path());
    let added = engine
        .add_sources(None, None, &[folder.to_string_lossy().to_string()], true)
        .unwrap();
    let library_id = added.library.id.clone();
    refresh(&engine, &library_id);
    let run = search(
        &engine,
        None,
        &library_id,
        "report",
        SearchMode::Exact,
        false,
        SearchTarget::Global,
    );
    let investigation_id = run.investigation.id.clone();
    let stage_id = run.active_stage_id.clone();
    let edited = search(
        &engine,
        Some(&investigation_id),
        &library_id,
        "alpha",
        SearchMode::Exact,
        false,
        SearchTarget::Edit {
            stage_id: stage_id.clone(),
        },
    );
    assert!(edited.investigation.undo_available);
    assert_eq!(undo_row_count(&engine, &investigation_id), 1);
    let before_counts = immutable_counts(&engine);
    let original = fs::read_to_string(&source).unwrap();

    let response = engine.delete_stage(&stage_id).unwrap();
    assert_eq!(response.deleted_stage_count, 1);
    assert!(response.active_changed);
    assert!(response.investigation.is_none());
    assert!(response.stage_result.is_none());
    assert!(response.active_stage_id.is_none());
    assert_eq!(investigation_row_count(&engine, &investigation_id), 0);
    assert_eq!(undo_row_count(&engine, &investigation_id), 0);
    assert!(!engine.get_investigation(&investigation_id).is_ok());
    let conn = Connection::open(engine.database_path()).unwrap();
    let stage_rows: i64 = conn
        .query_row(
            "SELECT COUNT(*) FROM stages WHERE investigation_id = ?1",
            [&investigation_id],
            |row| row.get(0),
        )
        .unwrap();
    assert_eq!(stage_rows, 0);
    assert!(engine.undo_last_action(&investigation_id).is_err());
    assert_eq!(immutable_counts(&engine), before_counts);
    let bootstrap = engine.bootstrap().unwrap();
    assert!(bootstrap.active_investigation.is_none());
    assert_eq!(bootstrap.active_library.unwrap().library.id, library_id);
    assert!(bootstrap.investigations.is_empty());
    assert_eq!(fs::read_to_string(&source).unwrap(), original);
}

#[test]
fn deleting_a_branch_clears_undo_snapshots_so_a_subtree_cannot_return() {
    let _guard = PDFIUM_TEST_LOCK
        .lock()
        .unwrap_or_else(|poison| poison.into_inner());
    let fixture = build_branch_fixture();
    let edited = search(
        &fixture.engine,
        Some(&fixture.investigation_id),
        &fixture.library_id,
        "speech",
        SearchMode::Exact,
        false,
        SearchTarget::Edit {
            stage_id: fixture.speech.clone(),
        },
    );
    assert!(edited.investigation.undo_available);
    assert!(undo_row_count(&fixture.engine, &fixture.investigation_id) > 0);

    let response = fixture.engine.delete_stage(&fixture.script).unwrap();
    assert!(!response.active_changed);
    let updated = response.investigation.unwrap();
    assert!(!updated.undo_available);
    assert!(!updated
        .stages
        .iter()
        .any(|stage| stage.id == fixture.script));
    assert_eq!(
        undo_row_count(&fixture.engine, &fixture.investigation_id),
        0
    );
    assert!(fixture
        .engine
        .undo_last_action(&fixture.investigation_id)
        .is_err());
    let reloaded = fixture
        .engine
        .get_investigation(&fixture.investigation_id)
        .unwrap();
    assert!(!reloaded.undo_available);
    assert!(!reloaded
        .stages
        .iter()
        .any(|stage| stage.id == fixture.script));
}

#[test]
fn deleting_a_missing_stage_returns_not_found_without_changes() {
    let _guard = PDFIUM_TEST_LOCK
        .lock()
        .unwrap_or_else(|poison| poison.into_inner());
    let fixture = build_branch_fixture();
    let before_detail = fixture
        .engine
        .get_investigation(&fixture.investigation_id)
        .unwrap();
    let before_counts = immutable_counts(&fixture.engine);
    let before_bootstrap = serde_json::to_value(fixture.engine.bootstrap().unwrap()).unwrap();

    let error = fixture.engine.delete_stage("missing-stage-id").unwrap_err();
    assert!(matches!(error, cluedocs_core::ClueDocsError::NotFound));
    assert_eq!(
        fixture
            .engine
            .get_investigation(&fixture.investigation_id)
            .unwrap()
            .stages
            .len(),
        before_detail.stages.len()
    );
    assert_eq!(
        stage_snapshot(
            &fixture
                .engine
                .get_investigation(&fixture.investigation_id)
                .unwrap()
        ),
        stage_snapshot(&before_detail)
    );
    assert_eq!(immutable_counts(&fixture.engine), before_counts);
    assert_eq!(
        serde_json::to_value(fixture.engine.bootstrap().unwrap()).unwrap(),
        before_bootstrap
    );
}

#[test]
fn deleting_an_inactive_saved_search_leaves_the_active_workspace_untouched() {
    let _guard = PDFIUM_TEST_LOCK
        .lock()
        .unwrap_or_else(|poison| poison.into_inner());
    let fixture = build_branch_fixture();
    let inactive = search(
        &fixture.engine,
        None,
        &fixture.library_id,
        "appendix",
        SearchMode::Exact,
        false,
        SearchTarget::Global,
    );
    let inactive_id = inactive.investigation.id.clone();
    fixture
        .engine
        .set_active_investigation(Some(&fixture.investigation_id))
        .unwrap();
    fixture.engine.get_stage_view(&fixture.script).unwrap();
    let before_result = serde_json::to_value(
        fixture
            .engine
            .get_stage_view(&fixture.script)
            .unwrap()
            .stage_result,
    )
    .unwrap();
    let before_counts = immutable_counts(&fixture.engine);

    let response = fixture.engine.delete_investigation(&inactive_id).unwrap();
    assert!(!response.active_changed);
    assert!(response.active_investigation.is_none());
    assert!(response.stage_result.is_none());
    assert!(response.active_stage_id.is_none());
    assert_eq!(investigation_row_count(&fixture.engine, &inactive_id), 0);
    let bootstrap = fixture.engine.bootstrap().unwrap();
    assert_eq!(bootstrap.investigations.len(), 1);
    let active = bootstrap.active_investigation.unwrap();
    assert_eq!(active.id, fixture.investigation_id);
    assert_eq!(
        active.active_stage_id.as_deref(),
        Some(fixture.script.as_str())
    );
    let after_result = fixture
        .engine
        .get_stage_view(&fixture.script)
        .unwrap()
        .stage_result;
    assert_eq!(serde_json::to_value(after_result).unwrap(), before_result);
    assert_eq!(immutable_counts(&fixture.engine), before_counts);
}

#[test]
fn deleting_active_saved_searches_uses_previous_then_next_in_the_same_library() {
    let _guard = PDFIUM_TEST_LOCK
        .lock()
        .unwrap_or_else(|poison| poison.into_inner());
    let fixture = build_branch_fixture();
    let b_run = search(
        &fixture.engine,
        None,
        &fixture.library_id,
        "appendix",
        SearchMode::Exact,
        false,
        SearchTarget::Global,
    );
    let c_run = search(
        &fixture.engine,
        None,
        &fixture.library_id,
        "second",
        SearchMode::Exact,
        false,
        SearchTarget::Global,
    );
    let b_id = b_run.investigation.id.clone();
    let b_stage = b_run.active_stage_id.clone();
    let c_id = c_run.investigation.id.clone();
    let c_stage = c_run.active_stage_id.clone();
    let a_id = fixture.investigation_id.clone();
    let a_stage = fixture.second.clone();
    set_updated_at(&fixture.engine, &a_id, "2026-12-27T12:03:00.000Z");
    set_updated_at(&fixture.engine, &b_id, "2026-12-27T12:02:00.000Z");
    set_updated_at(&fixture.engine, &c_id, "2026-12-27T12:01:00.000Z");

    // A second library with a saved search must never become the fallback.
    let other_folder = fixture.corpus.path().join("Other Library");
    write_file(&other_folder.join("other.txt"), "zeta alpha\n");
    let other_added = fixture
        .engine
        .add_sources(
            None,
            None,
            &[other_folder.to_string_lossy().to_string()],
            true,
        )
        .unwrap();
    let other_library = other_added.library.id.clone();
    refresh(&fixture.engine, &other_library);
    let other_run = search(
        &fixture.engine,
        None,
        &other_library,
        "zeta",
        SearchMode::Exact,
        false,
        SearchTarget::Global,
    );
    let other_investigation = other_run.investigation.id.clone();
    let before_counts = immutable_counts(&fixture.engine);

    // Sidebar order in the target library is A, B, C. Deleting active B picks
    // previous A and returns A's stored active branch and result.
    fixture
        .engine
        .set_active_investigation(Some(&b_id))
        .unwrap();
    fixture.engine.get_stage_view(&b_stage).unwrap();
    let remove_b = fixture.engine.delete_investigation(&b_id).unwrap();
    assert!(remove_b.active_changed);
    assert_eq!(remove_b.active_stage_id.as_deref(), Some(a_stage.as_str()));
    assert_eq!(remove_b.active_investigation.as_ref().unwrap().id, a_id);
    let a_result = remove_b
        .stage_result
        .expect("replacement's stored active result");
    assert_eq!(a_result.stage_id, a_stage);
    assert_eq!(a_result.query, "second");
    assert_eq!(investigation_row_count(&fixture.engine, &b_id), 0);
    let after_b = fixture.engine.bootstrap().unwrap();
    assert_eq!(after_b.active_investigation.unwrap().id, a_id);

    // After B is gone the order is A, C. Deleting first A picks next C.
    let remove_a = fixture.engine.delete_investigation(&a_id).unwrap();
    assert!(remove_a.active_changed);
    assert_eq!(remove_a.active_stage_id.as_deref(), Some(c_stage.as_str()));
    let replaced = remove_a.active_investigation.as_ref().unwrap();
    assert_eq!(replaced.id, c_id);
    assert_eq!(replaced.active_stage_id.as_deref(), Some(c_stage.as_str()));
    let c_result = remove_a.stage_result.expect("next saved search result");
    assert_eq!(c_result.stage_id, c_stage);
    assert_eq!(c_result.query, "second");
    assert_eq!(investigation_row_count(&fixture.engine, &a_id), 0);

    // Removing the last saved search in this library stays in this library and
    // never falls through to the other library's saved search.
    let remove_c = fixture.engine.delete_investigation(&c_id).unwrap();
    assert!(remove_c.active_changed);
    assert!(remove_c.active_investigation.is_none());
    assert!(remove_c.stage_result.is_none());
    assert!(remove_c.active_stage_id.is_none());
    let after_all = fixture.engine.bootstrap().unwrap();
    assert!(after_all.active_investigation.is_none());
    assert_eq!(
        after_all.active_library.unwrap().library.id,
        fixture.library_id
    );
    assert_eq!(after_all.investigations.len(), 1);
    assert_eq!(after_all.investigations[0].id, other_investigation);
    assert_eq!(
        investigation_row_count(&fixture.engine, &other_investigation),
        1
    );
    assert_eq!(immutable_counts(&fixture.engine), before_counts);
}

#[test]
fn active_saved_search_fallback_preserves_root_view_and_undo_availability() {
    let _guard = PDFIUM_TEST_LOCK
        .lock()
        .unwrap_or_else(|poison| poison.into_inner());
    let fixture = build_branch_fixture();
    let edited = search(
        &fixture.engine,
        Some(&fixture.investigation_id),
        &fixture.library_id,
        "speech",
        SearchMode::Exact,
        false,
        SearchTarget::Edit {
            stage_id: fixture.speech.clone(),
        },
    );
    assert!(edited.investigation.undo_available);
    clear_active_stage_in_db(&fixture.engine, &fixture.investigation_id);
    let replacement_run = search(
        &fixture.engine,
        None,
        &fixture.library_id,
        "appendix",
        SearchMode::Exact,
        false,
        SearchTarget::Global,
    );
    let active_id = replacement_run.investigation.id.clone();
    set_updated_at(
        &fixture.engine,
        &fixture.investigation_id,
        "2026-12-27T13:03:00.000Z",
    );
    set_updated_at(&fixture.engine, &active_id, "2026-12-27T13:02:00.000Z");
    fixture
        .engine
        .set_active_investigation(Some(&active_id))
        .unwrap();
    assert!(
        fixture
            .engine
            .get_investigation(&fixture.investigation_id)
            .unwrap()
            .undo_available
    );

    let response = fixture.engine.delete_investigation(&active_id).unwrap();
    assert!(response.active_changed);
    assert!(response.stage_result.is_none());
    assert!(response.active_stage_id.is_none());
    let replacement = response
        .active_investigation
        .expect("root-state replacement");
    assert_eq!(replacement.id, fixture.investigation_id);
    assert!(replacement.active_stage_id.is_none());
    assert!(replacement.undo_available);
    let bootstrap = fixture.engine.bootstrap().unwrap();
    let active = bootstrap.active_investigation.unwrap();
    assert_eq!(active.id, fixture.investigation_id);
    assert!(active.active_stage_id.is_none());
    assert!(active.undo_available);
    assert_eq!(
        bootstrap.active_library.unwrap().library.id,
        fixture.library_id
    );
}

#[test]
fn deleting_last_branch_from_root_view_still_reports_active_change() {
    let _guard = PDFIUM_TEST_LOCK
        .lock()
        .unwrap_or_else(|poison| poison.into_inner());
    let data = TempDir::new().unwrap();
    let corpus = TempDir::new().unwrap();
    let folder = corpus.path().join("Root View Lab");
    write_file(&folder.join("only.txt"), "report alpha beta\n");
    let engine = open_engine(data.path());
    let added = engine
        .add_sources(None, None, &[folder.to_string_lossy().to_string()], true)
        .unwrap();
    let library_id = added.library.id.clone();
    refresh(&engine, &library_id);
    let run = search(
        &engine,
        None,
        &library_id,
        "report",
        SearchMode::Exact,
        false,
        SearchTarget::Global,
    );
    let investigation_id = run.investigation.id.clone();
    let stage_id = run.active_stage_id.clone();
    let root_view = engine.set_active_stage(&investigation_id, None).unwrap();
    assert!(root_view.active_stage_id.is_none());
    assert!(root_view.stages.iter().any(|stage| stage.id == stage_id));

    let response = engine.delete_stage(&stage_id).unwrap();
    assert!(response.active_changed);
    assert!(response.investigation.is_none());
    assert!(response.stage_result.is_none());
    assert!(response.active_stage_id.is_none());
    assert_eq!(response.deleted_stage_count, 1);
    let bootstrap = engine.bootstrap().unwrap();
    assert!(bootstrap.active_investigation.is_none());
    assert_eq!(bootstrap.active_library.unwrap().library.id, library_id);
    assert!(bootstrap.investigations.is_empty());
}

// ---------------------------------------------------------------------------
// P0b reference-test helpers and fixtures. These are test-only: they build
// small synthetic inputs, inspect persisted rows, and compare complete public
// projections without changing production code.
// ---------------------------------------------------------------------------

fn p0b_write_docx(path: &Path) {
    if let Some(parent) = path.parent() {
        fs::create_dir_all(parent).unwrap();
    }
    let document_xml = concat!(
        r#"<?xml version="1.0" encoding="UTF-8" standalone="yes"?>"#,
        r#"<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">"#,
        "<w:body>",
        r#"<w:p><w:pPr><w:pStyle w:val="Heading1"/></w:pPr><w:r><w:t>Signal Brief</w:t></w:r></w:p>"#,
        r#"<w:p><w:r><w:t xml:space="preserve">Alpha </w:t></w:r><w:r><w:t>signal</w:t></w:r><w:r><w:t xml:space="preserve"> middle signal tail</w:t></w:r></w:p>"#,
        "<w:tbl><w:tr><w:tc><w:p><w:r><w:t>Table signal cell</w:t></w:r></w:p></w:tc></w:tr></w:tbl>",
        "<w:sectPr/></w:body></w:document>",
    );
    let file = fs::File::create(path).unwrap();
    let mut zip = zip::ZipWriter::new(file);
    let options = zip::write::SimpleFileOptions::default()
        .compression_method(zip::CompressionMethod::Stored);
    zip.start_file("word/document.xml", options).unwrap();
    zip.write_all(document_xml.as_bytes()).unwrap();
    zip.finish().unwrap();
}

fn p0b_pdf_escape(text: &str) -> String {
    text.replace('\\', "\\\\")
        .replace('(', "\\(")
        .replace(')', "\\)")
}

fn p0b_write_pdf(path: &Path, pages: &[&str]) {
    if let Some(parent) = path.parent() {
        fs::create_dir_all(parent).unwrap();
    }
    assert!(!pages.is_empty());
    let mut objects: Vec<String> = Vec::new();
    objects.push("<< /Type /Catalog /Pages 2 0 R >>".to_string());
    let kids: Vec<String> = (0..pages.len())
        .map(|index| format!("{} 0 R", 4 + index * 2))
        .collect();
    objects.push(format!(
        "<< /Type /Pages /Kids [{}] /Count {} >>",
        kids.join(" "),
        pages.len()
    ));
    objects.push("<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>".to_string());
    for (index, page) in pages.iter().enumerate() {
        let content_object = 5 + index * 2;
        objects.push(format!(
            "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 3 0 R >> >> /Contents {content_object} 0 R >>"
        ));
        let mut stream = String::from("BT\n/F1 12 Tf\n72 720 Td\n");
        for (line_index, line) in page.split('\n').enumerate() {
            if line_index > 0 {
                stream.push_str("0 -18 Td\n");
            }
            stream.push_str(&format!("({}) Tj\n", p0b_pdf_escape(line)));
        }
        stream.push_str("ET");
        objects.push(format!(
            "<< /Length {} >>\nstream\n{}\nendstream",
            stream.len(),
            stream
        ));
    }

    let mut bytes: Vec<u8> = b"%PDF-1.4\n%\xE2\xE3\xCF\xD3\n".to_vec();
    let mut offsets = Vec::with_capacity(objects.len());
    for (index, object) in objects.iter().enumerate() {
        offsets.push(bytes.len());
        bytes.extend_from_slice(format!("{} 0 obj\n{}\nendobj\n", index + 1, object).as_bytes());
    }
    let xref_offset = bytes.len();
    let mut xref = format!(
        "xref\n0 {}\n0000000000 65535 f \n",
        objects.len() + 1
    );
    for offset in offsets {
        xref.push_str(&format!("{offset:010} 00000 n \n"));
    }
    xref.push_str(&format!(
        "trailer\n<< /Size {} /Root 1 0 R >>\nstartxref\n{}\n%%EOF\n",
        objects.len() + 1,
        xref_offset
    ));
    bytes.extend_from_slice(xref.as_bytes());
    fs::write(path, bytes).unwrap();
}

struct P0bFixture {
    data: TempDir,
    corpus: TempDir,
    folder: PathBuf,
    engine: Engine,
    library_id: String,
    source_id: String,
}

fn p0b_add_and_index(folder_name: &str, prepare: impl FnOnce(&Path)) -> P0bFixture {
    p0b_add_and_index_with_pdfium(folder_name, prepare, true)
}

fn p0b_open_text_engine(data_dir: &Path) -> Engine {
    Engine::open(data_dir, Some(Path::new("__p0b_intentionally_absent_pdfium__.dll")))
        .expect("text-only test engine opens without loading PDFium")
}

fn p0b_add_and_index_with_pdfium(
    folder_name: &str,
    prepare: impl FnOnce(&Path),
    with_pdfium: bool,
) -> P0bFixture {
    let data = TempDir::new().unwrap();
    let corpus = TempDir::new().unwrap();
    let raw_folder = corpus.path().join(folder_name);
    fs::create_dir_all(&raw_folder).unwrap();
    prepare(&raw_folder);
    let folder = dunce::canonicalize(&raw_folder).unwrap();
    let engine = if with_pdfium {
        open_engine(data.path())
    } else {
        p0b_open_text_engine(data.path())
    };
    let added = engine
        .add_sources(None, None, &[folder.to_string_lossy().to_string()], true)
        .unwrap();
    let library_id = added.library.id.clone();
    let summary = refresh(&engine, &library_id);
    assert_eq!(summary.failed, 0);
    assert_eq!(summary.no_text, 0);
    let detail = engine.get_library_detail(&library_id).unwrap();
    let source_id = detail.sources[0].id.clone();
    P0bFixture {
        data,
        corpus,
        folder,
        engine,
        library_id,
        source_id,
    }
}

fn p0b_write_signal_fixture(folder: &Path) {
    write_file(
        &folder.join("a.txt"),
        "Signal in alpha first.\n\nSecond signal and SIGNAL again.\n",
    );
    write_file(
        &folder.join("b.md"),
        "# Signal heading\n\nMarkdown signal once.\n\nLast signal signal.\n",
    );
    p0b_write_docx(&folder.join("c.docx"));
    p0b_write_pdf(&folder.join("d.pdf"), &["PDF signal page one"]);
}

fn p0b_build_signal_fixture() -> P0bFixture {
    let fixture = p0b_add_and_index("Signal Projection Lab", p0b_write_signal_fixture);
    assert_eq!(fixture.engine.get_library_detail(&fixture.library_id).unwrap().coverage.searchable, 4);
    fixture
}

fn p0b_assign_fixed_document_ids(
    engine: &Engine,
    library_id: &str,
    ids_by_relative_path: &[(&str, &str)],
    fixed_document_time: Option<&str>,
) {
    let conn = Connection::open(engine.database_path()).unwrap();
    let mut replacements = Vec::new();
    for (relative_path, new_id) in ids_by_relative_path {
        let old_id: String = conn
            .query_row(
                "SELECT id FROM documents WHERE library_id = ?1 AND display_name = ?2",
                params![library_id, relative_path],
                |row| row.get(0),
            )
            .unwrap();
        replacements.push((old_id, (*new_id).to_string()));
    }
    conn.execute_batch("PRAGMA foreign_keys = OFF; BEGIN IMMEDIATE;")
        .unwrap();
    for (old_id, new_id) in &replacements {
        conn.execute(
            "UPDATE blocks SET document_id = ?1 WHERE document_id = ?2",
            params![new_id, old_id],
        )
        .unwrap();
        conn.execute(
            "UPDATE documents SET id = ?1 WHERE id = ?2",
            params![new_id, old_id],
        )
        .unwrap();
    }
    if let Some(timestamp) = fixed_document_time {
        conn.execute(
            "UPDATE documents SET extracted_at = ?1, indexed_at = ?1 WHERE library_id = ?2",
            params![timestamp, library_id],
        )
        .unwrap();
    }
    conn.execute_batch("COMMIT; PRAGMA foreign_keys = ON;")
        .unwrap();
    let violations: i64 = conn
        .query_row("SELECT COUNT(*) FROM pragma_foreign_key_check", [], |row| row.get(0))
        .unwrap();
    assert_eq!(violations, 0);
}

fn p0b_document_ids_by_relative_path(engine: &Engine, library_id: &str) -> BTreeMap<String, String> {
    let conn = Connection::open(engine.database_path()).unwrap();
    let mut statement = conn
        .prepare("SELECT relative_path, id FROM documents WHERE library_id = ?1 ORDER BY relative_path")
        .unwrap();
    statement
        .query_map([library_id], |row| Ok((row.get::<_, String>(0)?, row.get::<_, String>(1)?)))
        .unwrap()
        .map(|row| row.unwrap())
        .collect()
}

fn p0b_clone_engine(source: &Engine, clone_root: &Path) -> Engine {
    fs::create_dir_all(clone_root).unwrap();
    let destination = clone_root.join("cluedocs.sqlite3");
    assert!(!destination.exists(), "clone destination must be fresh");
    let source_conn = Connection::open(source.database_path()).unwrap();
    source_conn
        .execute("VACUUM INTO ?1", [destination.to_string_lossy().as_ref()])
        .unwrap();
    drop(source_conn);
    p0b_open_text_engine(clone_root)
}

#[derive(Debug, Clone, PartialEq, Eq)]
struct P0bStageRow {
    id: String,
    investigation_id: String,
    position: u32,
    query: String,
    mode: SearchMode,
    match_case: bool,
    scope_kind: ScopeKind,
    parent_stage_id: Option<String>,
    scope_document_ids: Vec<String>,
    scope_document_count: u32,
    timestamp: String,
    matched_document_ids: Vec<String>,
    matched_document_count: u32,
    matched_location_count: u32,
    total_occurrences: u32,
    removed_document_count: u32,
    format_breakdown: Vec<(Format, u32, u32, u32)>,
    library_index_revision: i64,
}

impl From<StageRow> for P0bStageRow {
    fn from(row: StageRow) -> Self {
        Self {
            id: row.id,
            investigation_id: row.investigation_id,
            position: row.position,
            query: row.query,
            mode: row.mode,
            match_case: row.match_case,
            scope_kind: row.scope_kind,
            parent_stage_id: row.parent_stage_id,
            scope_document_ids: row.scope_document_ids,
            scope_document_count: row.scope_document_count,
            timestamp: row.timestamp,
            matched_document_ids: row.matched_document_ids,
            matched_document_count: row.matched_document_count,
            matched_location_count: row.matched_location_count,
            total_occurrences: row.total_occurrences,
            removed_document_count: row.removed_document_count,
            format_breakdown: row
                .format_breakdown
                .into_iter()
                .map(|item| (item.format, item.documents, item.locations, item.occurrences))
                .collect(),
            library_index_revision: row.library_index_revision,
        }
    }
}

fn p0b_stage_rows(engine: &Engine, investigation_id: &str) -> Vec<P0bStageRow> {
    let conn = Connection::open(engine.database_path()).unwrap();
    store::list_stages(&conn, investigation_id)
        .unwrap()
        .into_iter()
        .map(P0bStageRow::from)
        .collect()
}

fn p0b_raw_investigation_state(
    engine: &Engine,
    investigation_id: &str,
) -> (Option<String>, String, Option<String>) {
    Connection::open(engine.database_path())
        .unwrap()
        .query_row(
            "SELECT active_stage_id, updated_at, refresh_note FROM investigations WHERE id = ?1",
            [investigation_id],
            |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?)),
        )
        .unwrap()
}

fn p0b_library_revision(engine: &Engine, library_id: &str) -> i64 {
    Connection::open(engine.database_path())
        .unwrap()
        .query_row(
            "SELECT index_revision FROM libraries WHERE id = ?1",
            [library_id],
            |row| row.get(0),
        )
        .unwrap()
}

fn p0b_assert_occurrence_contract(
    engine: &Engine,
    result: &StageResult,
    raw_by_block: &HashMap<i64, String>,
) {
    let compiled = CompiledQuery::compile(&result.query, result.mode, result.match_case).unwrap();
    let mut total_occurrences = 0u32;
    let mut total_locations = 0u32;
    for group in &result.groups {
        assert_eq!(group.location_count as usize, group.locations.len());
        assert_eq!(
            group.occurrence_count,
            group.locations.iter().map(|location| location.occurrence_count).sum::<u32>()
        );
        let mut in_document = 0u32;
        for location in &group.locations {
            total_locations += 1;
            assert_eq!(location.occurrences.len() as u32, location.occurrence_count);
            let preview = engine.get_block_preview(location.block_id).unwrap();
            assert_eq!(preview.block_id, location.block_id);
            assert_eq!(preview.document.id, group.document.id);
            assert_eq!(preview.ordinal, location.ordinal);
            assert_eq!(preview.locator, location.locator);
            assert_eq!(preview.locator_label, location.locator_label);
            assert_eq!(preview.heading, location.heading);
            assert_eq!(&preview.raw_text, raw_by_block.get(&location.block_id).unwrap());
            let raw = preview.raw_text.as_str();
            let normalized = if result.match_case {
                normalize_cased(raw)
            } else {
                normalize_for_search(raw)
            };
            let mut previous_raw_end = 0usize;
            for (location_index, occurrence) in location.occurrences.iter().enumerate() {
                total_occurrences += 1;
                assert_eq!(occurrence.index_at_location as usize, location_index + 1);
                assert_eq!(occurrence.index_in_document, in_document + 1);
                in_document += 1;
                assert!(occurrence.raw_start >= previous_raw_end);
                assert!(occurrence.raw_start < occurrence.raw_end);
                assert!(occurrence.raw_end <= raw.len());
                assert!(raw.is_char_boundary(occurrence.raw_start));
                assert!(raw.is_char_boundary(occurrence.raw_end));
                previous_raw_end = occurrence.raw_end;
                let raw_slice = &raw[occurrence.raw_start..occurrence.raw_end];
                assert_eq!(collapse_ws(raw_slice), occurrence.matched_text);

                assert!(occurrence.normalized_start < occurrence.normalized_end);
                assert!(occurrence.normalized_end <= normalized.len());
                assert!(normalized.is_char_boundary(occurrence.normalized_start));
                assert!(normalized.is_char_boundary(occurrence.normalized_end));
                let normalized_slice =
                    &normalized[occurrence.normalized_start..occurrence.normalized_end];
                match result.mode {
                    SearchMode::Exact => assert_eq!(normalized_slice, compiled.needle),
                    SearchMode::Prefix => {
                        assert!(normalized_slice.starts_with(&compiled.needle));
                    }
                }
                let mapped = normalize_with_map(raw, !result.match_case);
                assert_eq!(mapped.map[occurrence.normalized_start].0, occurrence.raw_start);
                assert_eq!(mapped.map[occurrence.normalized_end - 1].1, occurrence.raw_end);
                let (before, matched, after) =
                    build_context(raw, occurrence.raw_start, occurrence.raw_end, 72, 96);
                assert_eq!(occurrence.context_before, before);
                assert_eq!(occurrence.matched_text, matched);
                assert_eq!(occurrence.context_after, after);
            }
        }
        assert_eq!(in_document, group.occurrence_count);
    }
    assert_eq!(total_locations, result.matched_location_count);
    assert_eq!(total_occurrences, result.total_occurrences);
    assert_eq!(result.groups.len() as u32, result.matched_document_count);
    assert_eq!(
        result.removed_document_count,
        result.scope_document_count.saturating_sub(result.matched_document_count)
    );
}

#[derive(Debug, Clone, PartialEq, Eq)]
struct P0bFormatProjection {
    format: Format,
    documents: u32,
    locations: u32,
    occurrences: u32,
}

#[derive(Debug, Clone, PartialEq, Eq)]
struct P0bDocumentProjection {
    id: String,
    library_id: String,
    source_id: String,
    path: String,
    relative_path: String,
    display_name: String,
    format: Option<Format>,
    extension: String,
    size_bytes: i64,
    modified_ns: i64,
    modified_iso: Option<String>,
    status: DocumentStatus,
    status_detail: Option<String>,
    page_count: Option<u32>,
    block_count: u32,
    text_chars: u32,
    extracted_at: Option<String>,
    indexed_at: Option<String>,
}

impl P0bDocumentProjection {
    fn from_summary(document: &DocumentSummary) -> Self {
        Self {
            id: document.id.clone(),
            library_id: document.library_id.clone(),
            source_id: document.source_id.clone(),
            path: document.path.clone(),
            relative_path: document.relative_path.clone(),
            display_name: document.display_name.clone(),
            format: document.format,
            extension: document.extension.clone(),
            size_bytes: document.size_bytes,
            modified_ns: document.modified_ns,
            modified_iso: document.modified_iso.clone(),
            status: document.status,
            status_detail: document.status_detail.clone(),
            page_count: document.page_count,
            block_count: document.block_count,
            text_chars: document.text_chars,
            extracted_at: document.extracted_at.clone(),
            indexed_at: document.indexed_at.clone(),
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
struct P0bOccurrenceProjection {
    index_at_location: u32,
    index_in_document: u32,
    normalized_start: usize,
    normalized_end: usize,
    raw_start: usize,
    raw_end: usize,
    matched_text: String,
    context_before: String,
    context_after: String,
    excerpt_key: u32,
}

#[derive(Debug, Clone, PartialEq, Eq)]
struct P0bLocationProjection {
    block_id: i64,
    ordinal: u32,
    locator: Locator,
    locator_label: String,
    heading: Option<String>,
    occurrence_count: u32,
    occurrences: Vec<P0bOccurrenceProjection>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
struct P0bGroupProjection {
    document: P0bDocumentProjection,
    occurrence_count: u32,
    location_count: u32,
    locations: Vec<P0bLocationProjection>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
struct P0bStageProjection {
    stage_id: String,
    investigation_id: String,
    query: String,
    mode: SearchMode,
    match_case: bool,
    scope_kind: ScopeKind,
    scope_document_count: u32,
    matched_document_count: u32,
    matched_location_count: u32,
    total_occurrences: u32,
    removed_document_count: u32,
    format_breakdown: Vec<P0bFormatProjection>,
    groups: Vec<P0bGroupProjection>,
}

fn p0b_project_stage(result: &StageResult) -> P0bStageProjection {
    P0bStageProjection {
        stage_id: result.stage_id.clone(),
        investigation_id: result.investigation_id.clone(),
        query: result.query.clone(),
        mode: result.mode,
        match_case: result.match_case,
        scope_kind: result.scope_kind,
        scope_document_count: result.scope_document_count,
        matched_document_count: result.matched_document_count,
        matched_location_count: result.matched_location_count,
        total_occurrences: result.total_occurrences,
        removed_document_count: result.removed_document_count,
        format_breakdown: result
            .format_breakdown
            .iter()
            .map(|item| P0bFormatProjection {
                format: item.format,
                documents: item.documents,
                locations: item.locations,
                occurrences: item.occurrences,
            })
            .collect(),
        groups: result
            .groups
            .iter()
            .map(|group| P0bGroupProjection {
                document: P0bDocumentProjection::from_summary(&group.document),
                occurrence_count: group.occurrence_count,
                location_count: group.location_count,
                locations: group
                    .locations
                    .iter()
                    .map(|location| P0bLocationProjection {
                        block_id: location.block_id,
                        ordinal: location.ordinal,
                        locator: location.locator.clone(),
                        locator_label: location.locator_label.clone(),
                        heading: location.heading.clone(),
                        occurrence_count: location.occurrence_count,
                        occurrences: location
                            .occurrences
                            .iter()
                            .map(|occurrence| P0bOccurrenceProjection {
                                index_at_location: occurrence.index_at_location,
                                index_in_document: occurrence.index_in_document,
                                normalized_start: occurrence.normalized_start,
                                normalized_end: occurrence.normalized_end,
                                raw_start: occurrence.raw_start,
                                raw_end: occurrence.raw_end,
                                matched_text: occurrence.matched_text.clone(),
                                context_before: occurrence.context_before.clone(),
                                context_after: occurrence.context_after.clone(),
                                excerpt_key: occurrence.excerpt_key,
                            })
                            .collect(),
                    })
                    .collect(),
            })
            .collect(),
    }
}

fn p0b_occ(
    index_at_location: u32,
    index_in_document: u32,
    start: usize,
    end: usize,
    matched_text: &str,
    context_before: &str,
    context_after: &str,
    excerpt_key: u32,
) -> P0bOccurrenceProjection {
    P0bOccurrenceProjection {
        index_at_location,
        index_in_document,
        normalized_start: start,
        normalized_end: end,
        raw_start: start,
        raw_end: end,
        matched_text: matched_text.to_string(),
        context_before: context_before.to_string(),
        context_after: context_after.to_string(),
        excerpt_key,
    }
}

#[test]
fn mixed_format_stage_result_matches_complete_reference_projection() {
    let _guard = PDFIUM_TEST_LOCK.lock().unwrap_or_else(|poison| poison.into_inner());
    let fixture = p0b_build_signal_fixture();
    let fixed_time = "2026-01-02T03:04:05.000Z";
    p0b_assign_fixed_document_ids(
        &fixture.engine,
        &fixture.library_id,
        &[
            ("a.txt", "proj-01-a"),
            ("b.md", "proj-02-b"),
            ("c.docx", "proj-03-c"),
            ("d.pdf", "proj-04-d"),
        ],
        Some(fixed_time),
    );
    let run = search(
        &fixture.engine,
        None,
        &fixture.library_id,
        "signal",
        SearchMode::Exact,
        false,
        SearchTarget::Global,
    );
    assert_eq!(run.investigation.stages.len(), 1);
    let result = &run.stage_result;
    let previews: HashMap<i64, cluedocs_core::BlockPreview> = result
        .groups
        .iter()
        .flat_map(|group| group.locations.iter())
        .map(|location| (location.block_id, fixture.engine.get_block_preview(location.block_id).unwrap()))
        .collect();
    let block_id = |relative_path: &str, ordinal: u32| -> i64 {
        previews
            .values()
            .find(|preview| preview.document.display_name == relative_path && preview.ordinal == ordinal)
            .unwrap_or_else(|| panic!("missing block {relative_path}#{ordinal}"))
            .block_id
    };

    let document = |relative_path: &str,
                    id: &str,
                    format: Format,
                    extension: &str,
                    page_count: Option<u32>,
                    block_count: u32,
                    text_chars: u32| {
        let path = fixture.folder.join(relative_path);
        let metadata = fs::metadata(&path).unwrap();
        let ns = modified_ns(&metadata);
        P0bDocumentProjection {
            id: id.to_string(),
            library_id: fixture.library_id.clone(),
            source_id: fixture.source_id.clone(),
            path: path.to_string_lossy().to_string(),
            relative_path: format!("Signal Projection Lab/{relative_path}"),
            display_name: relative_path.to_string(),
            format: Some(format),
            extension: extension.to_string(),
            size_bytes: metadata.len() as i64,
            modified_ns: ns,
            modified_iso: modified_iso(ns),
            status: DocumentStatus::Indexed,
            status_detail: None,
            page_count,
            block_count,
            text_chars,
            extracted_at: Some(fixed_time.to_string()),
            indexed_at: Some(fixed_time.to_string()),
        }
    };

    let expected = P0bStageProjection {
        stage_id: run.active_stage_id.clone(),
        investigation_id: run.investigation.id.clone(),
        query: "signal".to_string(),
        mode: SearchMode::Exact,
        match_case: false,
        scope_kind: ScopeKind::Library,
        scope_document_count: 4,
        matched_document_count: 4,
        matched_location_count: 9,
        total_occurrences: 12,
        removed_document_count: 0,
        format_breakdown: vec![
            P0bFormatProjection { format: Format::Pdf, documents: 1, locations: 1, occurrences: 1 },
            P0bFormatProjection { format: Format::Docx, documents: 1, locations: 3, occurrences: 4 },
            P0bFormatProjection { format: Format::Txt, documents: 1, locations: 2, occurrences: 3 },
            P0bFormatProjection { format: Format::Markdown, documents: 1, locations: 3, occurrences: 4 },
        ],
        groups: vec![
            P0bGroupProjection {
                document: document("a.txt", "proj-01-a", Format::Txt, "txt", None, 2, 53),
                occurrence_count: 3,
                location_count: 2,
                locations: vec![
                    P0bLocationProjection {
                        block_id: block_id("a.txt", 1),
                        ordinal: 1,
                        locator: Locator::TextLines { start_line: 1, end_line: 1 },
                        locator_label: "Line 1".to_string(),
                        heading: None,
                        occurrence_count: 1,
                        occurrences: vec![p0b_occ(1, 1, 0, 6, "Signal", "", " in alpha first.", 0)],
                    },
                    P0bLocationProjection {
                        block_id: block_id("a.txt", 2),
                        ordinal: 2,
                        locator: Locator::TextLines { start_line: 3, end_line: 3 },
                        locator_label: "Line 3".to_string(),
                        heading: None,
                        occurrence_count: 2,
                        occurrences: vec![
                            p0b_occ(1, 2, 7, 13, "signal", "Second ", " and SIGNAL again.", 1),
                            p0b_occ(2, 3, 18, 24, "SIGNAL", "Second signal and ", " again.", 2),
                        ],
                    },
                ],
            },
            P0bGroupProjection {
                document: document("b.md", "proj-02-b", Format::Markdown, "md", None, 3, 56),
                occurrence_count: 4,
                location_count: 3,
                locations: vec![
                    P0bLocationProjection {
                        block_id: block_id("b.md", 1),
                        ordinal: 1,
                        locator: Locator::TextLines { start_line: 1, end_line: 1 },
                        locator_label: "Line 1".to_string(),
                        heading: Some("Signal heading".to_string()),
                        occurrence_count: 1,
                        occurrences: vec![p0b_occ(1, 1, 2, 8, "Signal", "# ", " heading", 3)],
                    },
                    P0bLocationProjection {
                        block_id: block_id("b.md", 2),
                        ordinal: 2,
                        locator: Locator::TextLines { start_line: 3, end_line: 3 },
                        locator_label: "Line 3".to_string(),
                        heading: Some("Signal heading".to_string()),
                        occurrence_count: 1,
                        occurrences: vec![p0b_occ(1, 2, 9, 15, "signal", "Markdown ", " once.", 4)],
                    },
                    P0bLocationProjection {
                        block_id: block_id("b.md", 3),
                        ordinal: 3,
                        locator: Locator::TextLines { start_line: 5, end_line: 5 },
                        locator_label: "Line 5".to_string(),
                        heading: Some("Signal heading".to_string()),
                        occurrence_count: 2,
                        occurrences: vec![
                            p0b_occ(1, 3, 5, 11, "signal", "Last ", " signal.", 5),
                            p0b_occ(2, 4, 12, 18, "signal", "Last signal ", ".", 6),
                        ],
                    },
                ],
            },
            P0bGroupProjection {
                document: document("c.docx", "proj-03-c", Format::Docx, "docx", None, 3, 60),
                occurrence_count: 4,
                location_count: 3,
                locations: vec![
                    P0bLocationProjection {
                        block_id: block_id("c.docx", 1),
                        ordinal: 1,
                        locator: Locator::DocxParagraph { paragraph: 1 },
                        locator_label: "DOCX paragraph 1".to_string(),
                        heading: Some("Signal Brief".to_string()),
                        occurrence_count: 1,
                        occurrences: vec![p0b_occ(1, 1, 0, 6, "Signal", "", " Brief", 7)],
                    },
                    P0bLocationProjection {
                        block_id: block_id("c.docx", 2),
                        ordinal: 2,
                        locator: Locator::DocxParagraph { paragraph: 2 },
                        locator_label: "DOCX paragraph 2".to_string(),
                        heading: Some("Signal Brief".to_string()),
                        occurrence_count: 2,
                        occurrences: vec![
                            p0b_occ(1, 2, 6, 12, "signal", "Alpha ", " middle signal tail", 8),
                            p0b_occ(2, 3, 20, 26, "signal", "Alpha signal middle ", " tail", 9),
                        ],
                    },
                    P0bLocationProjection {
                        block_id: block_id("c.docx", 3),
                        ordinal: 3,
                        locator: Locator::DocxTableCell { table: 1, row: 1, cell: 1 },
                        locator_label: "DOCX table 1, row 1, cell 1".to_string(),
                        heading: Some("Signal Brief".to_string()),
                        occurrence_count: 1,
                        occurrences: vec![p0b_occ(1, 4, 6, 12, "signal", "Table ", " cell", 10)],
                    },
                ],
            },
            P0bGroupProjection {
                document: document("d.pdf", "proj-04-d", Format::Pdf, "pdf", Some(1), 1, 19),
                occurrence_count: 1,
                location_count: 1,
                locations: vec![P0bLocationProjection {
                    block_id: block_id("d.pdf", 1),
                    ordinal: 1,
                    locator: Locator::PdfPage { page: 1 },
                    locator_label: "PDF p.1".to_string(),
                    heading: None,
                    occurrence_count: 1,
                    occurrences: vec![p0b_occ(1, 1, 4, 10, "signal", "PDF ", " page one", 11)],
                }],
            },
        ],
    };

    assert_eq!(p0b_project_stage(result), expected);
    let raw_by_block: HashMap<i64, String> = previews
        .iter()
        .map(|(id, preview)| (*id, preview.raw_text.clone()))
        .collect();
    assert_eq!(raw_by_block[&block_id("a.txt", 1)], "Signal in alpha first.");
    assert_eq!(raw_by_block[&block_id("a.txt", 2)], "Second signal and SIGNAL again.");
    assert_eq!(raw_by_block[&block_id("b.md", 1)], "# Signal heading");
    assert_eq!(raw_by_block[&block_id("b.md", 2)], "Markdown signal once.");
    assert_eq!(raw_by_block[&block_id("b.md", 3)], "Last signal signal.");
    assert_eq!(raw_by_block[&block_id("c.docx", 1)], "Signal Brief");
    assert_eq!(raw_by_block[&block_id("c.docx", 2)], "Alpha signal middle signal tail");
    assert_eq!(raw_by_block[&block_id("c.docx", 3)], "Table signal cell");
    assert_eq!(raw_by_block[&block_id("d.pdf", 1)], "PDF signal page one");
    p0b_assert_occurrence_contract(&fixture.engine, result, &raw_by_block);
}

const P0B_FIXED_IDS_OPPOSITE_PATH_ORDER: &[(&str, &str)] = &[
    ("a.txt", "z-document"),
    ("b.txt", "m-document"),
    ("c.txt", "a-document"),
];

const P0B_FIXED_IDS_PATH_ORDER: &[(&str, &str)] = &[
    ("a.txt", "a-document"),
    ("b.txt", "b-document"),
    ("c.txt", "c-document"),
];

fn p0b_write_identity_fixture(folder: &Path) {
    write_file(&folder.join("a.txt"), "A first alpha tail.\n\nShared alpha passage.\n");
    write_file(&folder.join("b.txt"), "B first alpha tail.\n\nShared alpha passage.\n");
    write_file(&folder.join("c.txt"), "C first alpha tail.\n\nShared alpha passage.\n");
}

fn p0b_keys_by_group(result: &StageResult) -> Vec<Vec<u32>> {
    result
        .groups
        .iter()
        .map(|group| {
            group
                .locations
                .iter()
                .flat_map(|location| location.occurrences.iter().map(|hit| hit.excerpt_key))
                .collect()
        })
        .collect()
}

fn p0b_key_indices_by_group(result: &StageResult) -> Vec<Vec<usize>> {
    result
        .groups
        .iter()
        .map(|group| {
            group
                .locations
                .iter()
                .map(|location| location.occurrences.len())
                .collect()
        })
        .collect()
}

fn p0b_document_identity_keys(engine: &Engine, library_id: &str) -> HashMap<String, String> {
    let conn = Connection::open(engine.database_path()).unwrap();
    let mut statement = conn
        .prepare(
            "SELECT d.id, s.path || char(0) || d.relative_path
             FROM documents d JOIN sources s ON s.id = d.source_id
             WHERE d.library_id = ?1",
        )
        .unwrap();
    statement
        .query_map([library_id], |row| Ok((row.get::<_, String>(0)?, row.get::<_, String>(1)?)))
        .unwrap()
        .map(|row| row.unwrap())
        .collect()
}

fn p0b_assert_portable_stage_equal(
    left_engine: &Engine,
    left_library: &str,
    left: &StageResult,
    right_engine: &Engine,
    right_library: &str,
    right: &StageResult,
) {
    assert_eq!(left.query, right.query);
    assert_eq!(left.mode, right.mode);
    assert_eq!(left.match_case, right.match_case);
    assert_eq!(left.scope_kind, right.scope_kind);
    assert_eq!(left.scope_document_count, right.scope_document_count);
    assert_eq!(left.matched_document_count, right.matched_document_count);
    assert_eq!(left.matched_location_count, right.matched_location_count);
    assert_eq!(left.total_occurrences, right.total_occurrences);
    assert_eq!(left.removed_document_count, right.removed_document_count);
    let left_formats: Vec<_> = left
        .format_breakdown
        .iter()
        .map(|item| (item.format, item.documents, item.locations, item.occurrences))
        .collect();
    let right_formats: Vec<_> = right
        .format_breakdown
        .iter()
        .map(|item| (item.format, item.documents, item.locations, item.occurrences))
        .collect();
    assert_eq!(left_formats, right_formats);
    assert_eq!(left.groups.len(), right.groups.len());
    let left_keys = p0b_document_identity_keys(left_engine, left_library);
    let right_keys = p0b_document_identity_keys(right_engine, right_library);

    let mut left_partition: HashMap<u32, usize> = HashMap::new();
    let mut right_partition: HashMap<u32, usize> = HashMap::new();
    let mut next_left_partition = 0usize;
    let mut next_right_partition = 0usize;
    for (group_index, (left_group, right_group)) in
        left.groups.iter().zip(right.groups.iter()).enumerate()
    {
        let left_document = &left_group.document;
        let right_document = &right_group.document;
        let left_key = left_keys.get(&left_document.id).unwrap();
        let right_key = right_keys.get(&right_document.id).unwrap();
        assert_eq!(
            left_key, right_key,
            "document order/identity differs at group {group_index}"
        );
        for (field, left_value, right_value) in [
            ("relative_path", left_document.relative_path.clone(), right_document.relative_path.clone()),
            ("display_name", left_document.display_name.clone(), right_document.display_name.clone()),
            ("extension", left_document.extension.clone(), right_document.extension.clone()),
            ("modified_iso", format!("{:?}", left_document.modified_iso), format!("{:?}", right_document.modified_iso)),
            ("status_detail", format!("{:?}", left_document.status_detail), format!("{:?}", right_document.status_detail)),
        ] {
            assert_eq!(left_value, right_value, "document {field} differs at group {group_index}");
        }
        assert_eq!(left_document.format, right_document.format);
        assert_eq!(left_document.size_bytes, right_document.size_bytes);
        assert_eq!(left_document.modified_ns, right_document.modified_ns);
        assert_eq!(left_document.status, right_document.status);
        assert_eq!(left_document.page_count, right_document.page_count);
        assert_eq!(left_document.block_count, right_document.block_count);
        assert_eq!(left_document.text_chars, right_document.text_chars);
        assert_eq!(left_document.extracted_at.is_some(), right_document.extracted_at.is_some());
        assert_eq!(left_document.indexed_at.is_some(), right_document.indexed_at.is_some());
        assert_eq!(left_group.occurrence_count, right_group.occurrence_count);
        assert_eq!(left_group.location_count, right_group.location_count);
        assert_eq!(left_group.locations.len(), right_group.locations.len());

        for (location_index, (left_location, right_location)) in left_group
            .locations
            .iter()
            .zip(right_group.locations.iter())
            .enumerate()
        {
            let path = format!("group {group_index} location {location_index}");
            assert_eq!(left_location.ordinal, right_location.ordinal, "{path} ordinal");
            assert_eq!(left_location.locator, right_location.locator, "{path} locator");
            assert_eq!(left_location.locator_label, right_location.locator_label, "{path} label");
            assert_eq!(left_location.heading, right_location.heading, "{path} heading");
            assert_eq!(
                left_location.occurrence_count, right_location.occurrence_count,
                "{path} occurrence count"
            );
            let left_preview = left_engine.get_block_preview(left_location.block_id).unwrap();
            let right_preview = right_engine.get_block_preview(right_location.block_id).unwrap();
            assert_eq!(left_preview.document.relative_path, left_document.relative_path);
            assert_eq!(right_preview.document.relative_path, right_document.relative_path);
            assert_eq!(left_preview.ordinal, right_preview.ordinal, "{path} block ordinal");
            assert_eq!(left_preview.locator, right_preview.locator, "{path} block locator");
            assert_eq!(left_preview.raw_text, right_preview.raw_text, "{path} raw wording");

            for (occurrence_index, (left_hit, right_hit)) in left_location
                .occurrences
                .iter()
                .zip(right_location.occurrences.iter())
                .enumerate()
            {
                let hit_path = format!("{path} occurrence {occurrence_index}");
                assert_eq!(left_hit.index_at_location, right_hit.index_at_location, "{hit_path}");
                assert_eq!(left_hit.index_in_document, right_hit.index_in_document, "{hit_path}");
                assert_eq!(left_hit.normalized_start, right_hit.normalized_start, "{hit_path}");
                assert_eq!(left_hit.normalized_end, right_hit.normalized_end, "{hit_path}");
                assert_eq!(left_hit.raw_start, right_hit.raw_start, "{hit_path}");
                assert_eq!(left_hit.raw_end, right_hit.raw_end, "{hit_path}");
                assert_eq!(left_hit.matched_text, right_hit.matched_text, "{hit_path}");
                assert_eq!(left_hit.context_before, right_hit.context_before, "{hit_path}");
                assert_eq!(left_hit.context_after, right_hit.context_after, "{hit_path}");

                let left_assigned = *left_partition.entry(left_hit.excerpt_key).or_insert_with(|| {
                    let label = next_left_partition;
                    next_left_partition += 1;
                    label
                });
                let right_assigned = *right_partition.entry(right_hit.excerpt_key).or_insert_with(|| {
                    let label = next_right_partition;
                    next_right_partition += 1;
                    label
                });
                assert_eq!(
                    left_assigned, right_assigned,
                    "{hit_path} excerpt equivalence partition"
                );
            }
        }
    }
    assert_eq!(
        left_partition.len(),
        right_partition.len(),
        "a key equivalence class exists on only one side"
    );
}

fn p0b_map_new_investigation_rows(
    rows: &[P0bStageRow],
    reference_rows: &[P0bStageRow],
    new_stage_to_reference: &HashMap<String, String>,
    reference_investigation: &str,
) -> Vec<P0bStageRow> {
    assert_eq!(rows.len(), reference_rows.len());
    rows.iter()
        .enumerate()
        .map(|(index, row)| {
            assert!(!row.timestamp.is_empty());
            let mut mapped = row.clone();
            mapped.id = new_stage_to_reference
                .get(&row.id)
                .unwrap_or_else(|| panic!("unmapped stage id {}", row.id))
                .clone();
            mapped.parent_stage_id = row.parent_stage_id.as_ref().map(|parent| {
                new_stage_to_reference
                    .get(parent)
                    .unwrap_or_else(|| panic!("unmapped parent stage id {parent}"))
                    .clone()
            });
            mapped.investigation_id = reference_investigation.to_string();
            // Timestamps are newly sampled clock reads on the second clone,
            // unlike all mapped identifiers and persisted vectors.
            mapped.timestamp = reference_rows[index].timestamp.clone();
            mapped
        })
        .collect()
}

#[test]
fn same_snapshot_clones_match_existing_ids_blocks_keys_and_mapped_new_references() {
    let _guard = PDFIUM_TEST_LOCK.lock().unwrap_or_else(|poison| poison.into_inner());
    let fixture = p0b_add_and_index_with_pdfium("Identity Lab", p0b_write_identity_fixture, false);
    assert_eq!(fixture.engine.get_library_detail(&fixture.library_id).unwrap().coverage.searchable, 3);
    p0b_assign_fixed_document_ids(
        &fixture.engine,
        &fixture.library_id,
        P0B_FIXED_IDS_OPPOSITE_PATH_ORDER,
        Some("2026-01-02T03:04:05.000Z"),
    );
    let clones = TempDir::new().unwrap();
    let left_engine = p0b_clone_engine(&fixture.engine, &clones.path().join("left"));
    let right_engine = p0b_clone_engine(&fixture.engine, &clones.path().join("right"));

    let run_on = |engine: &Engine| {
        let root_alpha = search(
            engine,
            None,
            &fixture.library_id,
            "alpha",
            SearchMode::Exact,
            false,
            SearchTarget::Global,
        );
        let investigation = root_alpha.investigation.id.clone();
        let child_shared = search(
            engine,
            Some(&investigation),
            &fixture.library_id,
            "shared",
            SearchMode::Exact,
            false,
            SearchTarget::Narrow {
                after_stage_id: root_alpha.active_stage_id.clone(),
            },
        );
        let root_first = search(
            engine,
            Some(&investigation),
            &fixture.library_id,
            "first",
            SearchMode::Exact,
            false,
            SearchTarget::Global,
        );
        (root_alpha, child_shared, root_first)
    };
    let (left_alpha, left_child, left_first) = run_on(&left_engine);
    let (right_alpha, right_child, right_first) = run_on(&right_engine);

    assert_ne!(left_alpha.investigation.id, right_alpha.investigation.id);
    assert_eq!(
        left_alpha.investigation.active_stage_id.as_deref(),
        Some(left_alpha.active_stage_id.as_str())
    );
    assert_eq!(
        left_child.investigation.active_stage_id.as_deref(),
        Some(left_child.active_stage_id.as_str())
    );
    let left_inv = &left_first.investigation;
    let right_inv = &right_first.investigation;
    assert_eq!(left_inv.stages.len(), 3);
    assert_eq!(right_inv.stages.len(), 3);
    let mut right_stage_to_left = HashMap::new();
    for (left_stage, right_stage) in left_inv.stages.iter().zip(right_inv.stages.iter()) {
        assert_ne!(left_stage.id, right_stage.id);
        assert_eq!(left_stage.position, right_stage.position);
        let inserted = right_stage_to_left.insert(right_stage.id.clone(), left_stage.id.clone());
        assert!(inserted.is_none(), "right stage IDs must be unique");
    }
    assert_eq!(
        right_stage_to_left.values().collect::<HashSet<_>>().len(),
        3,
        "stage ID mapping must be bijective"
    );

    let left_rows = p0b_stage_rows(&left_engine, &left_alpha.investigation.id);
    let right_rows = p0b_stage_rows(&right_engine, &right_alpha.investigation.id);
    assert_eq!(left_rows.len(), 3);
    assert_eq!(
        p0b_map_new_investigation_rows(
            &right_rows,
            &left_rows,
            &right_stage_to_left,
            &left_alpha.investigation.id,
        ),
        left_rows
    );
    assert_eq!(left_rows[0].parent_stage_id, None);
    assert_eq!(
        left_rows[1].parent_stage_id.as_deref(),
        Some(left_alpha.active_stage_id.as_str())
    );
    assert_eq!(left_rows[2].parent_stage_id, None);
    assert_eq!(
        left_rows[0].scope_document_ids,
        vec!["z-document", "m-document", "a-document"]
    );
    assert_eq!(left_rows[0].matched_document_ids, left_rows[0].scope_document_ids);
    assert_eq!(left_rows[1].scope_document_ids, left_rows[0].matched_document_ids);
    assert_eq!(left_rows[1].matched_document_ids, left_rows[0].matched_document_ids);
    assert_eq!(left_rows[2].scope_document_ids, left_rows[0].scope_document_ids);
    assert_eq!(left_rows[2].matched_document_ids, vec!["z-document", "m-document", "a-document"]);
    assert_eq!(
        left_inv.active_stage_id.as_deref(),
        Some(left_first.active_stage_id.as_str())
    );
    assert_eq!(
        left_inv.active_stage_id.as_deref(),
        right_inv
            .active_stage_id
            .as_deref()
            .and_then(|id| right_stage_to_left.get(id))
            .map(String::as_str)
    );

    for (left_run, right_run) in [
        (&left_alpha, &right_alpha),
        (&left_child, &right_child),
        (&left_first, &right_first),
    ] {
        let mut left_projection = p0b_project_stage(&left_run.stage_result);
        left_projection.investigation_id = right_alpha.investigation.id.clone();
        left_projection.stage_id = left_projection
            .stage_id
            .clone();
        let mapped_left_stage = right_stage_to_left
            .iter()
            .find_map(|(right, left)| (left == &left_run.active_stage_id).then(|| right.clone()))
            .unwrap();
        left_projection.stage_id = mapped_left_stage;
        let right_projection = p0b_project_stage(&right_run.stage_result);
        assert_eq!(left_projection, right_projection);
        let prefix_len = left_run.investigation.stages.len();
        assert_eq!(prefix_len, right_run.investigation.stages.len());
        assert_eq!(
            left_run.investigation.stages.iter().map(|stage| stage.id.as_str()).collect::<Vec<_>>(),
            left_inv.stages[..prefix_len].iter().map(|stage| stage.id.as_str()).collect::<Vec<_>>()
        );
        assert_eq!(
            right_run.investigation.stages.iter().map(|stage| stage.id.as_str()).collect::<Vec<_>>(),
            right_inv.stages[..prefix_len].iter().map(|stage| stage.id.as_str()).collect::<Vec<_>>()
        );
    }

    // Display order is path order a, b, c. Numeric keys are assigned in
    // document-ID scan order c (a-document), b (m-document), a (z-document),
    // opposite to display order and the same on both clones.
    assert_eq!(
        p0b_keys_by_group(&left_alpha.stage_result),
        vec![vec![3, 1], vec![2, 1], vec![0, 1]]
    );
    assert_eq!(
        p0b_keys_by_group(&right_alpha.stage_result),
        vec![vec![3, 1], vec![2, 1], vec![0, 1]]
    );
    assert_eq!(
        p0b_keys_by_group(&left_child.stage_result),
        vec![vec![0], vec![0], vec![0]]
    );
    assert_eq!(
        p0b_keys_by_group(&left_first.stage_result),
        vec![vec![2], vec![1], vec![0]]
    );
    let raw_by_block: HashMap<i64, String> = left_child
        .stage_result
        .groups
        .iter()
        .flat_map(|group| group.locations.iter())
        .map(|location| {
            (
                location.block_id,
                left_engine.get_block_preview(location.block_id).unwrap().raw_text,
            )
        })
        .collect();
    p0b_assert_occurrence_contract(&left_engine, &left_child.stage_result, &raw_by_block);

    // A view on two clones of the already-saved snapshot uses the same
    // existing investigation/stage identities, metadata, blocks and keys.
    let view_left_engine = p0b_clone_engine(&left_engine, &clones.path().join("view-left"));
    let view_right_engine = p0b_clone_engine(&left_engine, &clones.path().join("view-right"));
    let view_left = view_left_engine.get_stage_view(&left_child.active_stage_id).unwrap();
    let view_right = view_right_engine.get_stage_view(&left_child.active_stage_id).unwrap();
    assert!(view_left.notice.is_none());
    assert!(view_right.notice.is_none());
    assert_eq!(view_left.stage_result.stage_id, view_right.stage_result.stage_id);
    assert_eq!(view_left.stage_result.investigation_id, view_right.stage_result.investigation_id);
    assert_eq!(
        p0b_project_stage(&view_left.stage_result),
        p0b_project_stage(&view_right.stage_result)
    );
    assert_eq!(
        serde_json::to_value(&view_left.investigation).unwrap(),
        serde_json::to_value(&view_right.investigation).unwrap()
    );
    assert_eq!(
        p0b_stage_rows(&view_left_engine, &left_alpha.investigation.id),
        p0b_stage_rows(&view_right_engine, &left_alpha.investigation.id)
    );
    assert_eq!(
        p0b_keys_by_group(&view_left.stage_result),
        vec![vec![0], vec![0], vec![0]]
    );
}

#[test]
fn independently_indexed_fixtures_keep_order_and_partition_but_not_numeric_ids_or_keys() {
    let _guard = PDFIUM_TEST_LOCK.lock().unwrap_or_else(|poison| poison.into_inner());
    let corpus = TempDir::new().unwrap();
    let raw_folder = corpus.path().join("Identity Lab");
    fs::create_dir_all(&raw_folder).unwrap();
    p0b_write_identity_fixture(&raw_folder);
    let folder = dunce::canonicalize(&raw_folder).unwrap();

    let build_independent = || {
        let data = TempDir::new().unwrap();
        let engine = p0b_open_text_engine(data.path());
        let added = engine
            .add_sources(None, None, &[folder.to_string_lossy().to_string()], true)
            .unwrap();
        let library_id = added.library.id.clone();
        let summary = refresh(&engine, &library_id);
        assert_eq!(summary.indexed, 3);
        (data, engine, library_id)
    };
    let (_data_left, left_engine, left_library) = build_independent();
    let (_data_right, right_engine, right_library) = build_independent();
    let left_docs_before = p0b_document_identity_keys(&left_engine, &left_library);
    let right_docs_before = p0b_document_identity_keys(&right_engine, &right_library);
    assert_eq!(
        left_docs_before.values().collect::<HashSet<_>>(),
        right_docs_before.values().collect::<HashSet<_>>()
    );
    assert_ne!(
        left_docs_before.keys().collect::<HashSet<_>>(),
        right_docs_before.keys().collect::<HashSet<_>>(),
        "independently generated document UUIDs should not be the same identities"
    );

    p0b_assign_fixed_document_ids(
        &left_engine,
        &left_library,
        P0B_FIXED_IDS_OPPOSITE_PATH_ORDER,
        None,
    );
    p0b_assign_fixed_document_ids(
        &right_engine,
        &right_library,
        P0B_FIXED_IDS_PATH_ORDER,
        None,
    );
    let left_run = search(
        &left_engine,
        None,
        &left_library,
        "alpha",
        SearchMode::Exact,
        false,
        SearchTarget::Global,
    );
    let right_run = search(
        &right_engine,
        None,
        &right_library,
        "alpha",
        SearchMode::Exact,
        false,
        SearchTarget::Global,
    );
    assert_ne!(left_run.investigation.id, right_run.investigation.id);
    assert_ne!(left_run.active_stage_id, right_run.active_stage_id);
    p0b_assert_portable_stage_equal(
        &left_engine,
        &left_library,
        &left_run.stage_result,
        &right_engine,
        &right_library,
        &right_run.stage_result,
    );
    let left_keys = p0b_keys_by_group(&left_run.stage_result);
    let right_keys = p0b_keys_by_group(&right_run.stage_result);
    assert_eq!(left_keys, vec![vec![3, 1], vec![2, 1], vec![0, 1]]);
    assert_eq!(right_keys, vec![vec![0, 1], vec![2, 1], vec![3, 1]]);
    assert_ne!(left_keys, right_keys);
    assert_eq!(
        p0b_key_indices_by_group(&left_run.stage_result),
        p0b_key_indices_by_group(&right_run.stage_result)
    );

    // The shared-source key, not the random numeric block ID, is the block
    // identity used by the portable comparison.
    let left_block_ids: BTreeSet<i64> = left_run
        .stage_result
        .groups
        .iter()
        .flat_map(|group| group.locations.iter().map(|location| location.block_id))
        .collect();
    let right_block_ids: BTreeSet<i64> = right_run
        .stage_result
        .groups
        .iter()
        .flat_map(|group| group.locations.iter().map(|location| location.block_id))
        .collect();
    assert_eq!(left_block_ids.len(), 6);
    assert_eq!(right_block_ids.len(), 6);
}

struct P0bSavedIdentityBranch {
    fixture: P0bFixture,
    investigation_id: String,
    root_stage_id: String,
    child_stage_id: String,
    revision_before: i64,
    rows_before: Vec<P0bStageRow>,
}

fn p0b_build_saved_identity_branch() -> P0bSavedIdentityBranch {
    let fixture = p0b_add_and_index_with_pdfium(
        "Refresh Identity Lab",
        |folder| {
            write_file(
                &folder.join("a.txt"),
                "alpha first\n\nanchor only\n",
            );
            write_file(
                &folder.join("b.txt"),
                "alpha second\n\nalpha beta\n",
            );
            write_file(&folder.join("c.txt"), "alpha third\n");
        },
        false,
    );
    assert_eq!(
        fixture
            .engine
            .get_library_detail(&fixture.library_id)
            .unwrap()
            .coverage
            .searchable,
        3
    );
    p0b_assign_fixed_document_ids(
        &fixture.engine,
        &fixture.library_id,
        &[("a.txt", "doc-a"), ("b.txt", "doc-b"), ("c.txt", "doc-c")],
        Some("2026-01-02T03:04:05.000Z"),
    );
    let root = search(
        &fixture.engine,
        None,
        &fixture.library_id,
        "alpha",
        SearchMode::Exact,
        false,
        SearchTarget::Global,
    );
    let investigation_id = root.investigation.id.clone();
    let child = search(
        &fixture.engine,
        Some(&investigation_id),
        &fixture.library_id,
        "beta",
        SearchMode::Exact,
        false,
        SearchTarget::Narrow {
            after_stage_id: root.active_stage_id.clone(),
        },
    );
    assert_eq!(root.stage_result.matched_document_count, 3);
    assert_eq!(root.stage_result.total_occurrences, 4);
    assert_eq!(child.stage_result.scope_document_count, 3);
    assert_eq!(child.stage_result.matched_document_count, 1);
    assert_eq!(child.stage_result.total_occurrences, 1);
    let revision_before = p0b_library_revision(&fixture.engine, &fixture.library_id);
    let rows_before = p0b_stage_rows(&fixture.engine, &investigation_id);
    assert_eq!(rows_before.len(), 2);
    assert_eq!(rows_before[0].scope_document_ids, vec!["doc-a", "doc-b", "doc-c"]);
    assert_eq!(rows_before[0].matched_document_ids, vec!["doc-a", "doc-b", "doc-c"]);
    assert_eq!(rows_before[1].scope_document_ids, vec!["doc-a", "doc-b", "doc-c"]);
    assert_eq!(rows_before[1].matched_document_ids, vec!["doc-b"]);
    P0bSavedIdentityBranch {
        fixture,
        investigation_id,
        root_stage_id: root.active_stage_id.clone(),
        child_stage_id: child.active_stage_id,
        revision_before,
        rows_before,
    }
}

fn p0b_replace_document_id(row: &mut P0bStageRow, old: &str, replacement: &str) {
    for id in &mut row.scope_document_ids {
        if id == old {
            *id = replacement.to_string();
        }
    }
    for id in &mut row.matched_document_ids {
        if id == old {
            *id = replacement.to_string();
        }
    }
}

#[test]
fn refresh_on_snapshot_clones_preserves_survivor_ids_and_replays_exact_shared_snapshot() {
    let _guard = PDFIUM_TEST_LOCK.lock().unwrap_or_else(|poison| poison.into_inner());
    let branch = p0b_build_saved_identity_branch();
    let clones = TempDir::new().unwrap();
    let left_engine = p0b_clone_engine(&branch.fixture.engine, &clones.path().join("refresh-left"));
    let right_engine = p0b_clone_engine(&branch.fixture.engine, &clones.path().join("refresh-right"));
    let left_docs_before = p0b_document_ids_by_relative_path(&left_engine, &branch.fixture.library_id);
    let right_docs_before = p0b_document_ids_by_relative_path(&right_engine, &branch.fixture.library_id);
    assert_eq!(left_docs_before, right_docs_before);
    assert_eq!(left_docs_before.len(), 3);
    let active_before = p0b_raw_investigation_state(&left_engine, &branch.investigation_id);
    assert_eq!(active_before.0.as_deref(), Some(branch.child_stage_id.as_str()));

    // Mutate only the shared synthetic source after cloning the saved branch.
    // b is rewritten, c/a stay unchanged, and a-new is a brand-new document.
    write_file(
        &branch.fixture.folder.join("b.txt"),
        "alpha second revised\n\nalpha beta beta\n",
    );
    write_file(
        &branch.fixture.folder.join("a-new.txt"),
        "novel alpha opening\n\nnew beta closing\n",
    );
    let left_summary = refresh(&left_engine, &branch.fixture.library_id);
    assert_eq!(left_summary.total, 4);
    assert_eq!(left_summary.indexed, 2);
    assert_eq!(left_summary.unchanged, 2);
    let right_summary = refresh(&right_engine, &branch.fixture.library_id);
    assert_eq!(right_summary.total, 4);
    assert_eq!(right_summary.indexed, 2);
    assert_eq!(right_summary.unchanged, 2);
    assert_eq!(
        p0b_library_revision(&left_engine, &branch.fixture.library_id),
        branch.revision_before + 1
    );
    assert_eq!(
        p0b_library_revision(&right_engine, &branch.fixture.library_id),
        branch.revision_before + 1
    );

    // No get_investigation/get_stage_view call has happened yet: the old
    // persisted rows, selection and revision-reconciliation debt are intact.
    assert_eq!(
        p0b_stage_rows(&left_engine, &branch.investigation_id),
        branch.rows_before
    );
    assert_eq!(
        p0b_stage_rows(&right_engine, &branch.investigation_id),
        branch.rows_before
    );
    assert_eq!(
        p0b_raw_investigation_state(&left_engine, &branch.investigation_id),
        active_before
    );
    assert_eq!(
        p0b_raw_investigation_state(&right_engine, &branch.investigation_id),
        active_before
    );

    let left_view = left_engine.get_stage_view(&branch.child_stage_id).unwrap();
    let right_view = right_engine.get_stage_view(&branch.child_stage_id).unwrap();
    assert!(left_view
        .notice
        .as_deref()
        .unwrap_or_default()
        .contains("Results now reflect the current index"));
    assert!(right_view
        .notice
        .as_deref()
        .unwrap_or_default()
        .contains("Results now reflect the current index"));
    assert_eq!(left_view.stage_result.matched_document_count, 2);
    assert_eq!(left_view.stage_result.total_occurrences, 3);
    assert_eq!(left_view.stage_result.scope_document_count, 4);
    assert_eq!(left_view.investigation.stages.len(), 2);
    let left_root_id = left_view.investigation.stages[0].id.clone();
    let left_child_id = left_view.investigation.stages[1].id.clone();
    assert_eq!(left_root_id, branch.root_stage_id);
    assert_eq!(left_child_id, branch.child_stage_id);
    assert_eq!(
        left_view.investigation.stages[0].timestamp,
        branch.rows_before[0].timestamp
    );
    assert_eq!(
        left_view.investigation.stages[1].timestamp,
        branch.rows_before[1].timestamp
    );
    assert_eq!(left_view.investigation.stages[1].parent_stage_id.as_deref(), Some(left_root_id.as_str()));

    let left_docs_after = p0b_document_ids_by_relative_path(&left_engine, &branch.fixture.library_id);
    let right_docs_after = p0b_document_ids_by_relative_path(&right_engine, &branch.fixture.library_id);
    let new_relative = "Refresh Identity Lab/a-new.txt";
    for old_relative in ["Refresh Identity Lab/a.txt", "Refresh Identity Lab/b.txt", "Refresh Identity Lab/c.txt"] {
        assert_eq!(left_docs_after[old_relative], left_docs_before[old_relative]);
        assert_eq!(right_docs_after[old_relative], right_docs_before[old_relative]);
        assert_eq!(left_docs_after[old_relative], right_docs_after[old_relative]);
    }
    let left_new_id = &left_docs_after[new_relative];
    let right_new_id = &right_docs_after[new_relative];
    assert!(!left_docs_before.values().any(|id| id == left_new_id));
    assert!(!right_docs_before.values().any(|id| id == right_new_id));
    assert_ne!(left_new_id, right_new_id, "new documents get independent identities");

    let expected_scope_left = vec![
        left_new_id.clone(),
        "doc-a".to_string(),
        "doc-b".to_string(),
        "doc-c".to_string(),
    ];
    let expected_child_matches_left = vec![left_new_id.clone(), "doc-b".to_string()];
    let expected_scope_right = vec![
        right_new_id.clone(),
        "doc-a".to_string(),
        "doc-b".to_string(),
        "doc-c".to_string(),
    ];
    let expected_child_matches_right = vec![right_new_id.clone(), "doc-b".to_string()];
    let left_rows_after = p0b_stage_rows(&left_engine, &branch.investigation_id);
    let right_rows_after = p0b_stage_rows(&right_engine, &branch.investigation_id);
    assert_eq!(left_rows_after[0].scope_document_ids, expected_scope_left);
    assert_eq!(left_rows_after[0].matched_document_ids, expected_scope_left);
    assert_eq!(left_rows_after[1].scope_document_ids, expected_scope_left);
    assert_eq!(left_rows_after[1].matched_document_ids, expected_child_matches_left);
    assert_eq!(right_rows_after[0].scope_document_ids, expected_scope_right);
    assert_eq!(right_rows_after[0].matched_document_ids, expected_scope_right);
    assert_eq!(right_rows_after[1].scope_document_ids, expected_scope_right);
    assert_eq!(right_rows_after[1].matched_document_ids, expected_child_matches_right);
    for row in &left_rows_after {
        assert_eq!(row.library_index_revision, branch.revision_before + 1);
    }
    assert_eq!(left_rows_after[0].id, branch.root_stage_id);
    assert_eq!(left_rows_after[1].id, branch.child_stage_id);
    assert_eq!(left_rows_after[0].timestamp, branch.rows_before[0].timestamp);
    assert_eq!(left_rows_after[1].timestamp, branch.rows_before[1].timestamp);
    let mut right_rows_aligned = right_rows_after;
    for row in &mut right_rows_aligned {
        p0b_replace_document_id(row, right_new_id, left_new_id);
    }
    assert_eq!(right_rows_aligned, left_rows_after);

    p0b_assert_portable_stage_equal(
        &left_engine,
        &branch.fixture.library_id,
        &left_view.stage_result,
        &right_engine,
        &branch.fixture.library_id,
        &right_view.stage_result,
    );
    let left_root_view = left_engine.get_stage_view(&branch.root_stage_id).unwrap();
    let right_root_view = right_engine.get_stage_view(&branch.root_stage_id).unwrap();
    assert_eq!(left_root_view.stage_result.matched_document_count, 4);
    assert_eq!(left_root_view.stage_result.total_occurrences, 5);
    assert!(left_root_view.notice.is_none(), "already reconciled above");
    assert!(right_root_view.notice.is_none());
    p0b_assert_portable_stage_equal(
        &left_engine,
        &branch.fixture.library_id,
        &left_root_view.stage_result,
        &right_engine,
        &branch.fixture.library_id,
        &right_root_view.stage_result,
    );

    // Replay on two clones of the shared post-refresh snapshot. Here every
    // document UUID is shared, so exact numeric keys, block IDs and ordering
    // must agree, including for a newly created query on that snapshot.
    let replay_one_engine = p0b_clone_engine(&left_engine, &clones.path().join("replay-refresh-one"));
    let replay_two_engine = p0b_clone_engine(&left_engine, &clones.path().join("replay-refresh-two"));
    let replay_one = replay_one_engine.get_stage_view(&branch.child_stage_id).unwrap();
    let replay_two = replay_two_engine.get_stage_view(&branch.child_stage_id).unwrap();
    assert!(replay_one.notice.is_none());
    assert!(replay_two.notice.is_none());
    assert_eq!(
        p0b_project_stage(&replay_one.stage_result),
        p0b_project_stage(&replay_two.stage_result)
    );
    assert_eq!(
        p0b_stage_rows(&replay_one_engine, &branch.investigation_id),
        p0b_stage_rows(&replay_two_engine, &branch.investigation_id)
    );
    let replay_new_one = search(
        &replay_one_engine,
        None,
        &branch.fixture.library_id,
        "beta",
        SearchMode::Exact,
        false,
        SearchTarget::Global,
    );
    let replay_new_two = search(
        &replay_two_engine,
        None,
        &branch.fixture.library_id,
        "beta",
        SearchMode::Exact,
        false,
        SearchTarget::Global,
    );
    assert_ne!(replay_new_one.investigation.id, replay_new_two.investigation.id);
    let mut projected_one = p0b_project_stage(&replay_new_one.stage_result);
    projected_one.investigation_id = replay_new_two.investigation.id.clone();
    projected_one.stage_id = replay_new_two.active_stage_id.clone();
    assert_eq!(projected_one, p0b_project_stage(&replay_new_two.stage_result));
}

#[test]
fn relink_on_snapshot_clones_regenerates_documents_ids_and_replays_exact_shared_snapshot() {
    let _guard = PDFIUM_TEST_LOCK.lock().unwrap_or_else(|poison| poison.into_inner());
    let branch = p0b_build_saved_identity_branch();
    let clones = TempDir::new().unwrap();
    let left_engine = p0b_clone_engine(&branch.fixture.engine, &clones.path().join("relink-left"));
    let right_engine = p0b_clone_engine(&branch.fixture.engine, &clones.path().join("relink-right"));
    let old_documents = p0b_document_ids_by_relative_path(&left_engine, &branch.fixture.library_id);
    let old_ids: HashSet<String> = old_documents.values().cloned().collect();
    let detail_before = p0b_raw_investigation_state(&left_engine, &branch.investigation_id);
    assert_eq!(detail_before.0.as_deref(), Some(branch.child_stage_id.as_str()));

    let moved_raw = branch.fixture.corpus.path().join("Refresh Identity Lab Relinked");
    fs::rename(&branch.fixture.folder, &moved_raw).unwrap();
    let moved = dunce::canonicalize(&moved_raw).unwrap();
    for engine in [&left_engine, &right_engine] {
        let relinked = engine
            .relink_source(&branch.fixture.source_id, &moved.to_string_lossy(), None)
            .unwrap();
        assert_eq!(relinked.sources.len(), 1);
        assert_eq!(relinked.sources[0].path, moved.to_string_lossy());
        let summary = refresh(engine, &branch.fixture.library_id);
        assert_eq!(summary.total, 3);
        assert_eq!(summary.indexed, 3);
        assert_eq!(summary.unchanged, 0);
    }
    // Relink increments once and indexing the fresh pending documents
    // increments once more. No query has reconciled the old stage rows yet.
    let expected_revision = branch.revision_before + 2;
    assert_eq!(p0b_library_revision(&left_engine, &branch.fixture.library_id), expected_revision);
    assert_eq!(p0b_library_revision(&right_engine, &branch.fixture.library_id), expected_revision);
    assert_eq!(p0b_stage_rows(&left_engine, &branch.investigation_id), branch.rows_before);
    assert_eq!(p0b_stage_rows(&right_engine, &branch.investigation_id), branch.rows_before);
    assert_eq!(p0b_raw_investigation_state(&left_engine, &branch.investigation_id), detail_before);
    assert_eq!(p0b_raw_investigation_state(&right_engine, &branch.investigation_id), detail_before);

    let left_docs = p0b_document_ids_by_relative_path(&left_engine, &branch.fixture.library_id);
    let right_docs = p0b_document_ids_by_relative_path(&right_engine, &branch.fixture.library_id);
    assert_eq!(left_docs.len(), 3);
    assert_eq!(right_docs.len(), 3);
    for documents in [&left_docs, &right_docs] {
        let filenames: BTreeSet<&str> = documents
            .keys()
            .map(|relative| relative.rsplit('/').next().unwrap())
            .collect();
        assert_eq!(filenames, BTreeSet::from(["a.txt", "b.txt", "c.txt"]));
    }
    assert!(left_docs.values().all(|id| !old_ids.contains(id)));
    assert!(right_docs.values().all(|id| !old_ids.contains(id)));
    assert!(left_docs.values().all(|id| !right_docs.values().any(|other| other == id)));

    let left_view = left_engine.get_stage_view(&branch.child_stage_id).unwrap();
    let right_view = right_engine.get_stage_view(&branch.child_stage_id).unwrap();
    assert!(left_view.notice.as_deref().unwrap_or_default().contains("rechecked"));
    assert!(right_view.notice.as_deref().unwrap_or_default().contains("rechecked"));
    assert_eq!(left_view.stage_result.stage_id, branch.child_stage_id);
    assert_eq!(left_view.stage_result.matched_document_count, 1);
    assert_eq!(left_view.stage_result.total_occurrences, 1);
    assert_eq!(
        left_view.investigation.stages[0].timestamp,
        branch.rows_before[0].timestamp
    );
    assert_eq!(
        left_view.investigation.stages[1].timestamp,
        branch.rows_before[1].timestamp
    );
    let left_rows = p0b_stage_rows(&left_engine, &branch.investigation_id);
    let right_rows = p0b_stage_rows(&right_engine, &branch.investigation_id);
    assert_eq!(
        left_rows.iter().map(|row| row.id.as_str()).collect::<Vec<_>>(),
        [branch.root_stage_id.as_str(), branch.child_stage_id.as_str()]
    );
    assert_eq!(
        right_rows.iter().map(|row| row.id.as_str()).collect::<Vec<_>>(),
        [branch.root_stage_id.as_str(), branch.child_stage_id.as_str()]
    );
    let expected_left_scope: Vec<String> = [
        "Refresh Identity Lab Relinked/a.txt",
        "Refresh Identity Lab Relinked/b.txt",
        "Refresh Identity Lab Relinked/c.txt",
    ]
    .iter()
    .map(|relative| left_docs[*relative].clone())
    .collect();
    assert_eq!(left_rows[0].scope_document_ids, expected_left_scope);
    assert_eq!(left_rows[0].matched_document_ids, expected_left_scope);
    assert_eq!(left_rows[1].scope_document_ids, expected_left_scope);
    assert_eq!(
        left_rows[1].matched_document_ids,
        vec![left_docs["Refresh Identity Lab Relinked/b.txt"].clone()]
    );
    for row in left_rows.iter().chain(right_rows.iter()) {
        assert_eq!(row.library_index_revision, expected_revision);
    }
    p0b_assert_portable_stage_equal(
        &left_engine,
        &branch.fixture.library_id,
        &left_view.stage_result,
        &right_engine,
        &branch.fixture.library_id,
        &right_view.stage_result,
    );
    let left_root = left_engine.get_stage_view(&branch.root_stage_id).unwrap();
    let right_root = right_engine.get_stage_view(&branch.root_stage_id).unwrap();
    assert_eq!(left_root.stage_result.matched_document_count, 3);
    assert_eq!(left_root.stage_result.total_occurrences, 4);
    assert!(left_root.notice.is_none());
    p0b_assert_portable_stage_equal(
        &left_engine,
        &branch.fixture.library_id,
        &left_root.stage_result,
        &right_engine,
        &branch.fixture.library_id,
        &right_root.stage_result,
    );

    let replay_one_engine = p0b_clone_engine(&left_engine, &clones.path().join("replay-relink-one"));
    let replay_two_engine = p0b_clone_engine(&left_engine, &clones.path().join("replay-relink-two"));
    let replay_one = replay_one_engine.get_stage_view(&branch.child_stage_id).unwrap();
    let replay_two = replay_two_engine.get_stage_view(&branch.child_stage_id).unwrap();
    assert_eq!(
        p0b_project_stage(&replay_one.stage_result),
        p0b_project_stage(&replay_two.stage_result)
    );
    assert_eq!(
        p0b_stage_rows(&replay_one_engine, &branch.investigation_id),
        p0b_stage_rows(&replay_two_engine, &branch.investigation_id)
    );
}

fn p0b_row<'a>(rows: &'a [P0bStageRow], stage_id: &str) -> &'a P0bStageRow {
    rows.iter()
        .find(|row| row.id == stage_id)
        .unwrap_or_else(|| panic!("missing stage row {stage_id}"))
}

#[test]
fn edit_undo_full_document_narrowing_and_zero_match_state_use_persisted_vectors() {
    let _guard = PDFIUM_TEST_LOCK.lock().unwrap_or_else(|poison| poison.into_inner());
    let fixture = p0b_add_and_index_with_pdfium(
        "State Lab",
        |folder| {
            write_file(
                &folder.join("a.txt"),
                "alpha beta first\n\ngamma delta second\n",
            );
            write_file(&folder.join("b.txt"), "alpha beta beta third\n");
            write_file(&folder.join("c.txt"), "alpha gamma fourth\n");
        },
        false,
    );
    let lib = fixture.library_id.clone();
    p0b_assign_fixed_document_ids(
        &fixture.engine,
        &lib,
        &[("a.txt", "doc-a"), ("b.txt", "doc-b"), ("c.txt", "doc-c")],
        Some("2026-01-02T03:04:05.000Z"),
    );
    let revision = p0b_library_revision(&fixture.engine, &lib);
    let original_a = fs::read(fixture.folder.join("a.txt")).unwrap();
    let s1 = search(
        &fixture.engine,
        None,
        &lib,
        "alpha",
        SearchMode::Exact,
        false,
        SearchTarget::Global,
    );
    let investigation = s1.investigation.id.clone();
    let s1_id = s1.active_stage_id.clone();
    assert_eq!(s1.stage_result.scope_document_count, 3);
    assert_eq!(s1.stage_result.matched_document_count, 3);
    assert_eq!(s1.stage_result.matched_location_count, 3);
    assert_eq!(s1.stage_result.total_occurrences, 3);
    let s2 = search(
        &fixture.engine,
        Some(&investigation),
        &lib,
        "beta",
        SearchMode::Exact,
        false,
        SearchTarget::Narrow {
            after_stage_id: s1_id.clone(),
        },
    );
    let s2_id = s2.active_stage_id.clone();
    assert_eq!(s2.stage_result.scope_document_count, 3);
    assert_eq!(s2.stage_result.matched_document_count, 2);
    assert_eq!(s2.stage_result.matched_location_count, 2);
    assert_eq!(s2.stage_result.total_occurrences, 3);
    let s4 = search(
        &fixture.engine,
        Some(&investigation),
        &lib,
        "gamma",
        SearchMode::Exact,
        false,
        SearchTarget::Narrow {
            after_stage_id: s1_id.clone(),
        },
    );
    let s4_id = s4.active_stage_id.clone();
    assert_eq!(s4.stage_result.scope_document_count, 3);
    assert_eq!(s4.stage_result.matched_document_count, 2);
    assert_eq!(s4.stage_result.total_occurrences, 2);
    // a.txt matched alpha only on block 1, but its full document was in the
    // child scope and gamma matched block 2 there. Confirm the ordinal/span.
    let a_gamma = s4
        .stage_result
        .groups
        .iter()
        .find(|group| group.document.display_name == "a.txt")
        .unwrap();
    assert_eq!(a_gamma.locations.len(), 1);
    assert_eq!(a_gamma.locations[0].ordinal, 2);
    assert_eq!(
        a_gamma.locations[0].locator,
        Locator::TextLines {
            start_line: 3,
            end_line: 3
        }
    );
    assert_eq!(a_gamma.locations[0].occurrences[0].matched_text, "gamma");

    let zero = search(
        &fixture.engine,
        Some(&investigation),
        &lib,
        "missingterm",
        SearchMode::Exact,
        false,
        SearchTarget::Narrow {
            after_stage_id: s2_id.clone(),
        },
    );
    let zero_id = zero.active_stage_id.clone();
    assert_eq!(zero.stage_result.scope_document_count, 2);
    assert_eq!(zero.stage_result.matched_document_count, 0);
    assert_eq!(zero.stage_result.matched_location_count, 0);
    assert_eq!(zero.stage_result.total_occurrences, 0);
    assert_eq!(zero.stage_result.removed_document_count, 2);
    assert!(zero.stage_result.groups.is_empty());
    let zero_row = p0b_row(&p0b_stage_rows(&fixture.engine, &investigation), &zero_id).clone();
    assert_eq!(zero_row.scope_document_ids, vec!["doc-a", "doc-b"]);
    assert!(zero_row.matched_document_ids.is_empty());
    assert_eq!(zero_row.removed_document_count, 2);

    // A new narrow search from an empty parent is rejected without inserting
    // a stage, changing selection, or disturbing regenerated undo state.
    let rows_before_reject = p0b_stage_rows(&fixture.engine, &investigation);
    let state_before_reject = p0b_raw_investigation_state(&fixture.engine, &investigation);
    let rejected = fixture.engine.run_search(&SearchRequest {
        investigation_id: Some(investigation.clone()),
        library_id: lib.clone(),
        query: "alpha".into(),
        mode: SearchMode::Exact,
        match_case: false,
        target: SearchTarget::Narrow {
            after_stage_id: zero_id.clone(),
        },
    });
    let error = rejected.unwrap_err();
    assert!(
        matches!(&error, cluedocs_core::ClueDocsError::InvalidQuery(message) if message.contains("matched no documents to search inside")),
        "unexpected error: {error}"
    );
    assert_eq!(p0b_stage_rows(&fixture.engine, &investigation), rows_before_reject);
    assert_eq!(p0b_raw_investigation_state(&fixture.engine, &investigation), state_before_reject);
    assert_eq!(state_before_reject.0.as_deref(), Some(zero_id.as_str()));
    assert_eq!(undo_row_count(&fixture.engine, &investigation), 0);

    let rows_before_edit = p0b_stage_rows(&fixture.engine, &investigation);
    assert_eq!(rows_before_edit.len(), 4);
    assert_eq!(
        p0b_row(&rows_before_edit, &s1_id).matched_document_ids,
        vec!["doc-a", "doc-b", "doc-c"]
    );
    assert_eq!(p0b_row(&rows_before_edit, &s2_id).matched_document_ids, vec!["doc-a", "doc-b"]);
    assert_eq!(p0b_row(&rows_before_edit, &zero_id).scope_document_ids, vec!["doc-a", "doc-b"]);
    assert_eq!(p0b_row(&rows_before_edit, &s4_id).matched_document_ids, vec!["doc-a", "doc-c"]);
    set_updated_at(&fixture.engine, &investigation, "2020-01-01T00:00:00.000Z");
    let before_edit = cluedocs_core::store::now_iso();
    let edited = fixture
        .engine
        .run_search(&SearchRequest {
            investigation_id: Some(investigation.clone()),
            library_id: lib.clone(),
            query: "gamma".into(),
            mode: SearchMode::Exact,
            match_case: false,
            target: SearchTarget::Edit {
                stage_id: s2_id.clone(),
            },
        })
        .unwrap();
    let after_edit = cluedocs_core::store::now_iso();
    assert_eq!(edited.active_stage_id, s2_id);
    assert!(edited.undo_available);
    assert!(edited.notice.as_deref().unwrap_or_default().contains("Undo"));
    assert_eq!(edited.stage_result.query, "gamma");
    assert_eq!(edited.stage_result.scope_document_count, 3);
    assert_eq!(edited.stage_result.matched_document_count, 2);
    assert_eq!(edited.stage_result.total_occurrences, 2);
    assert_eq!(edited.stage_result.removed_document_count, 1);
    assert_eq!(edited.stage_result.stage_id, s2_id);
    assert_eq!(edited.investigation.stages.len(), 4);

    // Inspect persisted state directly before any call that could reconcile it.
    let rows_after_edit = p0b_stage_rows(&fixture.engine, &investigation);
    let s2_edited = p0b_row(&rows_after_edit, &s2_id);
    assert_eq!(s2_edited.query, "gamma");
    assert_eq!(s2_edited.scope_document_ids, vec!["doc-a", "doc-b", "doc-c"]);
    assert_eq!(s2_edited.matched_document_ids, vec!["doc-a", "doc-c"]);
    assert_eq!(s2_edited.matched_document_count, 2);
    assert_eq!(s2_edited.matched_location_count, 2);
    assert_eq!(s2_edited.total_occurrences, 2);
    assert_eq!(s2_edited.removed_document_count, 1);
    assert_eq!(s2_edited.library_index_revision, revision);
    assert!(s2_edited.timestamp >= before_edit && s2_edited.timestamp <= after_edit);
    assert_ne!(s2_edited.timestamp, p0b_row(&rows_before_edit, &s2_id).timestamp);
    assert_eq!(*p0b_row(&rows_after_edit, &s1_id), *p0b_row(&rows_before_edit, &s1_id));
    assert_eq!(*p0b_row(&rows_after_edit, &s4_id), *p0b_row(&rows_before_edit, &s4_id));
    let s3_edited = p0b_row(&rows_after_edit, &zero_id);
    let s3_before = p0b_row(&rows_before_edit, &zero_id);
    assert_eq!(s3_edited.query, s3_before.query);
    assert_eq!(s3_edited.timestamp, s3_before.timestamp);
    assert_eq!(s3_edited.parent_stage_id, s3_before.parent_stage_id);
    assert_eq!(s3_edited.scope_document_ids, vec!["doc-a", "doc-c"]);
    assert_eq!(s3_edited.scope_document_count, 2);
    assert_eq!(s3_edited.matched_document_ids, Vec::<String>::new());
    assert_eq!(s3_edited.matched_document_count, 0);
    assert_eq!(s3_edited.total_occurrences, 0);
    assert_eq!(s3_edited.removed_document_count, 2);
    assert_eq!(s3_edited.library_index_revision, revision);
    let raw_after_edit = p0b_raw_investigation_state(&fixture.engine, &investigation);
    assert_eq!(raw_after_edit.0.as_deref(), Some(s2_id.as_str()));
    assert_eq!(raw_after_edit.1, s2_edited.timestamp);
    assert!(raw_after_edit.1 >= before_edit && raw_after_edit.1 <= after_edit);
    assert!(raw_after_edit.2.is_none());
    assert_eq!(undo_row_count(&fixture.engine, &investigation), 1);
    assert_eq!(p0b_library_revision(&fixture.engine, &lib), revision);

    let before_undo = cluedocs_core::store::now_iso();
    let undone = fixture.engine.undo_last_action(&investigation).unwrap();
    let after_undo = cluedocs_core::store::now_iso();
    assert!(!undone.undo_available);
    assert_eq!(undone.active_stage_id, s2_id);
    assert_eq!(undone.notice.as_deref(), Some("Undid the last search edit."));
    assert_eq!(undone.stage_result.query, "beta");
    assert_eq!(undone.stage_result.scope_document_count, 3);
    assert_eq!(undone.stage_result.matched_document_count, 2);
    assert_eq!(undone.stage_result.total_occurrences, 3);
    assert_eq!(undone.investigation.stages.len(), 4);
    assert!(!undone.investigation.undo_available);
    assert_eq!(p0b_stage_rows(&fixture.engine, &investigation), rows_before_edit);
    let raw_after_undo = p0b_raw_investigation_state(&fixture.engine, &investigation);
    assert_eq!(raw_after_undo.0.as_deref(), Some(s2_id.as_str()));
    assert!(raw_after_undo.1 >= before_undo && raw_after_undo.1 <= after_undo);
    assert_ne!(raw_after_undo.1, "2020-01-01T00:00:00.000Z");
    assert!(raw_after_undo.2.is_none());
    assert_eq!(undo_row_count(&fixture.engine, &investigation), 0);
    assert_eq!(p0b_library_revision(&fixture.engine, &lib), revision);

    // Root selection is durable and does not rewrite stage rows, timestamps,
    // investigation.updated_at, or selection order.
    let updated_before_root = raw_after_undo.1.clone();
    let root = fixture.engine.set_active_stage(&investigation, None).unwrap();
    assert!(root.active_stage_id.is_none());
    assert_eq!(root.stages.len(), 4);
    let raw_root = p0b_raw_investigation_state(&fixture.engine, &investigation);
    assert_eq!(raw_root.0, None);
    assert_eq!(raw_root.1, updated_before_root);
    assert_eq!(p0b_stage_rows(&fixture.engine, &investigation), rows_before_edit);
    assert_eq!(undo_row_count(&fixture.engine, &investigation), 0);

    let P0bFixture {
        data,
        engine,
        library_id,
        source_id: _,
        folder: _,
        corpus: _,
    } = fixture;
    drop(engine);
    let reopened = p0b_open_text_engine(data.path());
    let bootstrap = reopened.bootstrap().unwrap();
    let active = bootstrap.active_investigation.unwrap();
    assert_eq!(active.id, investigation);
    assert!(active.active_stage_id.is_none());
    assert_eq!(active.stages.len(), 4);
    assert_eq!(p0b_stage_rows(&reopened, &investigation), rows_before_edit);
    assert_eq!(p0b_raw_investigation_state(&reopened, &investigation).1, updated_before_root);
    let selected = reopened.get_stage_view(&s2_id).unwrap();
    assert_eq!(selected.stage_result.query, "beta");
    assert!(selected.notice.is_none());
    assert_eq!(selected.investigation.active_stage_id.as_deref(), Some(s2_id.as_str()));
    assert_eq!(p0b_raw_investigation_state(&reopened, &investigation).1, updated_before_root);

    // Deleting the inactive sibling keeps the active stage and every surviving
    // persisted row byte-for-byte equivalent, and leaves originals untouched.
    let rows_before_delete = p0b_stage_rows(&reopened, &investigation);
    let removed = reopened.delete_stage(&s4_id).unwrap();
    assert!(!removed.active_changed);
    assert_eq!(removed.deleted_stage_count, 1);
    assert_eq!(removed.active_stage_id.as_deref(), Some(s2_id.as_str()));
    assert!(removed.stage_result.is_none());
    let rows_after_delete = p0b_stage_rows(&reopened, &investigation);
    assert_eq!(rows_after_delete.len(), 3);
    for row in &rows_after_delete {
        assert_eq!(*row, *p0b_row(&rows_before_delete, &row.id));
    }
    assert!(rows_after_delete.iter().all(|row| row.id != s4_id));
    assert_eq!(p0b_raw_investigation_state(&reopened, &investigation).0.as_deref(), Some(s2_id.as_str()));
    assert_eq!(fs::read(fixture_path_for_assert(&reopened, "doc-a")).unwrap(), original_a);
    assert_eq!(p0b_library_revision(&reopened, &library_id), revision);
    assert_eq!(undo_row_count(&reopened, &investigation), 0);
}

fn fixture_path_for_assert(engine: &Engine, document_id: &str) -> String {
    Connection::open(engine.database_path())
        .unwrap()
        .query_row(
            "SELECT path FROM documents WHERE id = ?1",
            [document_id],
            |row| row.get(0),
        )
        .unwrap()
}

#[test]
fn unchanged_and_changed_refresh_state_is_checked_before_reconciliation() {
    let _guard = PDFIUM_TEST_LOCK.lock().unwrap_or_else(|poison| poison.into_inner());
    let fixture = p0b_add_and_index_with_pdfium(
        "Refresh State Lab",
        |folder| {
            write_file(&folder.join("a.txt"), "alpha beta\n");
            write_file(&folder.join("b.txt"), "alpha\n");
            write_file(&folder.join("c.txt"), "beta\n");
        },
        false,
    );
    let lib = fixture.library_id.clone();
    p0b_assign_fixed_document_ids(
        &fixture.engine,
        &lib,
        &[("a.txt", "state-a"), ("b.txt", "state-b"), ("c.txt", "state-c")],
        Some("2026-01-02T03:04:05.000Z"),
    );
    let revision = p0b_library_revision(&fixture.engine, &lib);
    let s1 = search(
        &fixture.engine,
        None,
        &lib,
        "alpha",
        SearchMode::Exact,
        false,
        SearchTarget::Global,
    );
    let inv = s1.investigation.id.clone();
    let s1_id = s1.active_stage_id.clone();
    let s2 = search(
        &fixture.engine,
        Some(&inv),
        &lib,
        "beta",
        SearchMode::Exact,
        false,
        SearchTarget::Narrow {
            after_stage_id: s1_id.clone(),
        },
    );
    let s2_id = s2.active_stage_id.clone();
    let s3 = search(
        &fixture.engine,
        Some(&inv),
        &lib,
        "missing",
        SearchMode::Exact,
        false,
        SearchTarget::Narrow {
            after_stage_id: s2_id.clone(),
        },
    );
    let s3_id = s3.active_stage_id.clone();
    assert_eq!(s3.stage_result.matched_document_count, 0);

    // Leave an undo snapshot on the deepest stage without changing s1/s2.
    let edited_s3 = fixture
        .engine
        .run_search(&SearchRequest {
            investigation_id: Some(inv.clone()),
            library_id: lib.clone(),
            query: "alpha".into(),
            mode: SearchMode::Exact,
            match_case: false,
            target: SearchTarget::Edit {
                stage_id: s3_id.clone(),
            },
        })
        .unwrap();
    assert!(edited_s3.undo_available);
    assert_eq!(edited_s3.stage_result.scope_document_count, 1);
    assert_eq!(edited_s3.stage_result.matched_document_count, 1);
    assert_eq!(edited_s3.stage_result.total_occurrences, 1);
    let pinned = "2020-01-01T00:00:00.000Z";
    set_updated_at(&fixture.engine, &inv, pinned);
    let rows_before_unchanged = p0b_stage_rows(&fixture.engine, &inv);
    assert_eq!(rows_before_unchanged.len(), 3);
    assert_eq!(undo_row_count(&fixture.engine, &inv), 1);
    let row_s2_before = p0b_row(&rows_before_unchanged, &s2_id).clone();
    let row_s3_before = p0b_row(&rows_before_unchanged, &s3_id).clone();

    // Every source is byte/metadata unchanged: no revision bump, no
    // recompute, no undo clearing, and no selection/timestamp rewrite.
    let unchanged = refresh(&fixture.engine, &lib);
    assert_eq!(unchanged.total, 3);
    assert_eq!(unchanged.unchanged, 3);
    assert_eq!(unchanged.indexed, 0);
    assert_eq!(unchanged.removed, 0);
    assert_eq!(p0b_library_revision(&fixture.engine, &lib), revision);
    assert_eq!(p0b_stage_rows(&fixture.engine, &inv), rows_before_unchanged);
    let raw_after_unchanged = p0b_raw_investigation_state(&fixture.engine, &inv);
    assert_eq!(raw_after_unchanged.0.as_deref(), Some(s3_id.as_str()));
    assert_eq!(raw_after_unchanged.1, pinned);
    assert!(raw_after_unchanged.2.is_none());
    assert_eq!(undo_row_count(&fixture.engine, &inv), 1);

    let get_unchanged = fixture.engine.get_investigation(&inv).unwrap();
    assert!(get_unchanged.refresh_note.is_none());
    assert!(get_unchanged.undo_available);
    assert_eq!(get_unchanged.stages.len(), 3);
    let view_unchanged = fixture.engine.get_stage_view(&s3_id).unwrap();
    assert!(view_unchanged.notice.is_none());
    assert_eq!(view_unchanged.stage_result.matched_document_count, 1);
    assert_eq!(view_unchanged.stage_result.total_occurrences, 1);
    assert_eq!(p0b_stage_rows(&fixture.engine, &inv), rows_before_unchanged);
    assert_eq!(p0b_raw_investigation_state(&fixture.engine, &inv).1, pinned);
    assert_eq!(undo_row_count(&fixture.engine, &inv), 1);

    // Changed refresh: a loses beta, b gains beta, c enters the parent scope
    // and gains beta, and d is a new document. Both s2 (child) and s3
    // (grandchild) need parent-before-child recomputation.
    write_file(&fixture.folder.join("a.txt"), "alpha\n");
    write_file(&fixture.folder.join("b.txt"), "alpha beta\n");
    write_file(&fixture.folder.join("c.txt"), "alpha beta gamma\n");
    write_file(&fixture.folder.join("d.txt"), "alpha beta beta delta\n");
    let changed = refresh(&fixture.engine, &lib);
    assert_eq!(changed.total, 4);
    assert_eq!(changed.indexed, 4);
    assert_eq!(changed.unchanged, 0);
    assert_eq!(changed.removed, 0);
    assert_eq!(p0b_library_revision(&fixture.engine, &lib), revision + 1);

    // Before any getter reconciles the tree, finalize has bumped revision and
    // cleared undo, while the old stage rows and selection are intact.
    assert_eq!(p0b_stage_rows(&fixture.engine, &inv), rows_before_unchanged);
    assert_eq!(undo_row_count(&fixture.engine, &inv), 0);
    let raw_before_reconcile = p0b_raw_investigation_state(&fixture.engine, &inv);
    assert_eq!(raw_before_reconcile.0.as_deref(), Some(s3_id.as_str()));
    assert_eq!(raw_before_reconcile.1, pinned);
    assert!(raw_before_reconcile.2.is_none());

    let before_reconcile = cluedocs_core::store::now_iso();
    let reconciled = fixture.engine.get_stage_view(&s3_id).unwrap();
    let after_reconcile = cluedocs_core::store::now_iso();
    let notice = reconciled.notice.expect("changed refresh must leave a notice");
    assert!(notice.contains("Results now reflect the current index"));
    assert_eq!(reconciled.stage_result.query, "alpha");
    assert_eq!(reconciled.stage_result.scope_document_count, 3);
    assert_eq!(reconciled.stage_result.matched_document_count, 3);
    assert_eq!(reconciled.stage_result.total_occurrences, 3);
    assert_eq!(reconciled.stage_result.groups.len(), 3);
    assert!(!reconciled.investigation.undo_available);
    assert_eq!(reconciled.investigation.refresh_note.as_deref(), Some(notice.as_str()));
    assert_eq!(reconciled.investigation.active_stage_id.as_deref(), Some(s3_id.as_str()));

    let reconciled_rows = p0b_stage_rows(&fixture.engine, &inv);
    assert_eq!(reconciled_rows.len(), 3);
    assert_eq!(
        reconciled_rows.iter().map(|row| row.id.as_str()).collect::<Vec<_>>(),
        [s1_id.as_str(), s2_id.as_str(), s3_id.as_str()]
    );
    assert_eq!(p0b_row(&reconciled_rows, &s1_id).timestamp, p0b_row(&rows_before_unchanged, &s1_id).timestamp);
    assert_eq!(p0b_row(&reconciled_rows, &s2_id).timestamp, row_s2_before.timestamp);
    assert_eq!(p0b_row(&reconciled_rows, &s3_id).timestamp, row_s3_before.timestamp);
    for row in &reconciled_rows {
        assert_eq!(row.library_index_revision, revision + 1);
    }
    let docs = p0b_document_ids_by_relative_path(&fixture.engine, &lib);
    let all_four = vec![
        "state-a".to_string(),
        "state-b".to_string(),
        "state-c".to_string(),
        docs["Refresh State Lab/d.txt"].clone(),
    ];
    let last_three = vec![
        "state-b".to_string(),
        "state-c".to_string(),
        docs["Refresh State Lab/d.txt"].clone(),
    ];
    assert_eq!(p0b_row(&reconciled_rows, &s1_id).scope_document_ids, all_four);
    assert_eq!(p0b_row(&reconciled_rows, &s1_id).matched_document_ids, all_four);
    assert_eq!(p0b_row(&reconciled_rows, &s2_id).scope_document_ids, all_four);
    assert_eq!(p0b_row(&reconciled_rows, &s2_id).matched_document_ids, last_three);
    assert_eq!(p0b_row(&reconciled_rows, &s3_id).scope_document_ids, last_three);
    assert_eq!(p0b_row(&reconciled_rows, &s3_id).matched_document_ids, last_three);
    assert_eq!(p0b_row(&reconciled_rows, &s1_id).matched_document_count, 4);
    assert_eq!(p0b_row(&reconciled_rows, &s1_id).total_occurrences, 4);
    assert_eq!(p0b_row(&reconciled_rows, &s2_id).matched_document_count, 3);
    assert_eq!(p0b_row(&reconciled_rows, &s2_id).total_occurrences, 4);
    assert_eq!(p0b_row(&reconciled_rows, &s3_id).matched_document_count, 3);
    assert_eq!(p0b_row(&reconciled_rows, &s3_id).total_occurrences, 3);
    let raw_after_reconcile = p0b_raw_investigation_state(&fixture.engine, &inv);
    assert_eq!(raw_after_reconcile.0.as_deref(), Some(s3_id.as_str()));
    assert!(raw_after_reconcile.1 >= before_reconcile && raw_after_reconcile.1 <= after_reconcile);
    assert_ne!(raw_after_reconcile.1, pinned);
    assert_eq!(raw_after_reconcile.2.as_deref(), Some(notice.as_str()));
    assert_eq!(undo_row_count(&fixture.engine, &inv), 0);

    let get_reconciled = fixture.engine.get_investigation(&inv).unwrap();
    assert_eq!(get_reconciled.refresh_note.as_deref(), Some(notice.as_str()));
    assert!(!get_reconciled.undo_available);
    let second_view = fixture.engine.get_stage_view(&s3_id).unwrap();
    assert!(second_view.notice.is_none(), "already reconciled");
    assert_eq!(second_view.stage_result.total_occurrences, 3);
    assert_eq!(second_view.investigation.refresh_note.as_deref(), Some(notice.as_str()));
}

#[test]
fn narrowing_scans_every_page_of_a_parent_matched_document() {
    let _guard = PDFIUM_TEST_LOCK.lock().unwrap_or_else(|poison| poison.into_inner());
    let fixture = p0b_add_and_index("Page Scope Lab", |folder| {
        p0b_write_pdf(
            &folder.join("two-pages.pdf"),
            &["parentonly first page", "second page childterm"],
        );
    });
    let lib = fixture.library_id.clone();
    let parent = search(
        &fixture.engine,
        None,
        &lib,
        "parentonly",
        SearchMode::Exact,
        false,
        SearchTarget::Global,
    );
    let inv = parent.investigation.id.clone();
    assert_eq!(parent.stage_result.matched_document_count, 1);
    assert_eq!(parent.stage_result.matched_location_count, 1);
    assert_eq!(parent.stage_result.total_occurrences, 1);
    let parent_location = &parent.stage_result.groups[0].locations[0];
    assert_eq!(parent_location.ordinal, 1);
    assert_eq!(parent_location.locator, Locator::PdfPage { page: 1 });
    let parent_preview = fixture.engine.get_block_preview(parent_location.block_id).unwrap();
    assert_eq!(parent_preview.document.page_count, Some(2));
    assert!(parent_preview.raw_text.contains("parentonly"));
    assert!(!parent_preview.raw_text.contains("childterm"));

    let child = search(
        &fixture.engine,
        Some(&inv),
        &lib,
        "childterm",
        SearchMode::Exact,
        false,
        SearchTarget::Narrow {
            after_stage_id: parent.active_stage_id.clone(),
        },
    );
    let project_doc_id = parent.stage_result.groups[0].document.id.clone();
    let child_row = p0b_row(&p0b_stage_rows(&fixture.engine, &inv), &child.active_stage_id).clone();
    assert_eq!(child_row.scope_document_ids, vec![project_doc_id.clone()]);
    assert_eq!(child_row.scope_document_count, 1);
    assert_eq!(child_row.matched_document_ids, vec![project_doc_id]);
    assert_eq!(child.stage_result.matched_document_count, 1);
    assert_eq!(child.stage_result.matched_location_count, 1);
    assert_eq!(child.stage_result.total_occurrences, 1);
    let child_location = &child.stage_result.groups[0].locations[0];
    assert_eq!(child_location.ordinal, 2);
    assert_eq!(child_location.locator, Locator::PdfPage { page: 2 });
    assert_eq!(child_location.locator_label, "PDF p.2");
    assert_eq!(child_location.occurrences[0].matched_text, "childterm");
    let child_preview = fixture.engine.get_block_preview(child_location.block_id).unwrap();
    assert_eq!(child_preview.ordinal, 2);
    assert_eq!(child_preview.locator, Locator::PdfPage { page: 2 });
    assert!(child_preview.raw_text.contains("childterm"));
    let raws: HashMap<i64, String> = [
        (parent_location.block_id, parent_preview.raw_text),
        (child_location.block_id, child_preview.raw_text),
    ]
    .into_iter()
    .collect();
    p0b_assert_occurrence_contract(&fixture.engine, &child.stage_result, &raws);

    // Reading the parent back still shows only its own page-1 match; the child
    // search did not rewrite the parent, and its scope remains the parent's
    // matched document rather than only the parent's matched blocks.
    let parent_view = fixture.engine.get_stage_view(&parent.active_stage_id).unwrap();
    assert_eq!(parent_view.stage_result.matched_document_count, 1);
    assert_eq!(parent_view.stage_result.matched_location_count, 1);
    assert_eq!(parent_view.stage_result.groups[0].locations[0].ordinal, 1);
    assert_eq!(parent_view.stage_result.groups[0].locations[0].locator, Locator::PdfPage { page: 1 });
}

#[test]
fn root_selection_deleting_one_of_multiple_branches_characterizes_debug_and_release() {
    let _guard = PDFIUM_TEST_LOCK.lock().unwrap_or_else(|poison| poison.into_inner());
    let fixture = build_branch_fixture();
    fixture.engine.get_stage_view(&fixture.script).unwrap();
    let selected_root = fixture
        .engine
        .set_active_stage(&fixture.investigation_id, None)
        .unwrap();
    assert!(selected_root.active_stage_id.is_none());
    let rows_before = p0b_stage_rows(&fixture.engine, &fixture.investigation_id);
    let raw_before = p0b_raw_investigation_state(&fixture.engine, &fixture.investigation_id);
    let counts_before = immutable_counts(&fixture.engine);
    assert_eq!(raw_before.0, None);
    assert_eq!(rows_before.len(), 7);

    #[cfg(debug_assertions)]
    {
        // Baseline issue, intentionally not fixed in P0b: active_stage_id is
        // None even though other branches remain, while branch_fallback_id
        // only runs when the selection itself is in the removed subtree.
        let outcome = catch_unwind(AssertUnwindSafe(|| {
            fixture.engine.delete_stage(&fixture.appendix)
        }));
        assert!(
            outcome.is_err(),
            "debug_assert! must reject a selection-less investigation with remaining branches"
        );
        assert_eq!(p0b_stage_rows(&fixture.engine, &fixture.investigation_id), rows_before);
        assert_eq!(
            p0b_raw_investigation_state(&fixture.engine, &fixture.investigation_id),
            raw_before
        );
        assert_eq!(immutable_counts(&fixture.engine), counts_before);
    }

    #[cfg(not(debug_assertions))]
    {
        // Release builds omit the assertion. The deletion proceeds, the root
        // selection stays None, and the other six branch rows are untouched.
        let response = fixture.engine.delete_stage(&fixture.appendix).unwrap();
        assert_eq!(response.deleted_stage_count, 1);
        assert!(!response.active_changed);
        assert_eq!(response.active_stage_id, None);
        assert!(response.stage_result.is_none());
        let updated = response.investigation.unwrap();
        assert_eq!(updated.active_stage_id, None);
        assert_eq!(updated.stages.len(), 6);
        let rows_after = p0b_stage_rows(&fixture.engine, &fixture.investigation_id);
        assert_eq!(rows_after.len(), 6);
        for row in &rows_after {
            assert_eq!(*row, *p0b_row(&rows_before, &row.id));
        }
        assert!(rows_after.iter().all(|row| row.id != fixture.appendix));
        assert_eq!(
            p0b_raw_investigation_state(&fixture.engine, &fixture.investigation_id).0,
            None
        );
        assert_eq!(immutable_counts(&fixture.engine), counts_before);
    }
}

#[test]
fn search_text_contract_covers_unicode_whitespace_expansion_case_modes_and_invalid_queries() {
    let _guard = PDFIUM_TEST_LOCK.lock().unwrap_or_else(|poison| poison.into_inner());
    let fixture = p0b_add_and_index_with_pdfium(
        "Text Lab",
        |folder| {
            write_file(
                &folder.join("text.txt"),
                concat!(
                    "_ (draft) C++ and C+++ AC++.\n\n",
                    "Cafe\u{0301} café CAFÉ.\n\n",
                    "İSTANBUL i\u{0307}stanbul İ.\n\n",
                    "emoji 😀alpha beta_alpha alpha_beta alpha.\n\n",
                    "repeat repeat repeat\n\n",
                    "tab\tbetween\u{2003}words\u{3000}and\nline end\n",
                ),
            );
        },
        false,
    );
    let lib = fixture.library_id.clone();
    assert_eq!(
        fixture.engine.preview_sources(&[fixture.folder.to_string_lossy().to_string()], true).total_supported,
        1
    );
    let run_case = |query: &str, mode: SearchMode, match_case: bool| {
        let response = search(
            &fixture.engine,
            None,
            &lib,
            query,
            mode,
            match_case,
            SearchTarget::Global,
        );
        assert_eq!(response.stage_result.query, query.trim());
        assert_eq!(response.stage_result.mode, mode);
        assert_eq!(response.stage_result.match_case, match_case);
        let raw_by_block: HashMap<i64, String> = response
            .stage_result
            .groups
            .iter()
            .flat_map(|group| group.locations.iter())
            .map(|location| {
                (
                    location.block_id,
                    fixture
                        .engine
                        .get_block_preview(location.block_id)
                        .unwrap()
                        .raw_text,
                )
            })
            .collect();
        p0b_assert_occurrence_contract(&fixture.engine, &response.stage_result, &raw_by_block);
        response
    };
    let matched_texts = |run: &cluedocs_core::SearchRunResponse| -> Vec<String> {
        run.stage_result
            .groups
            .iter()
            .flat_map(|group| group.locations.iter())
            .flat_map(|location| location.occurrences.iter())
            .map(|hit| hit.matched_text.clone())
            .collect()
    };

    let underscore = run_case("_", SearchMode::Exact, false);
    assert_eq!(underscore.stage_result.matched_document_count, 1);
    assert_eq!(underscore.stage_result.matched_location_count, 1);
    assert_eq!(underscore.stage_result.total_occurrences, 1);
    assert_eq!(matched_texts(&underscore), ["_"]);
    assert_eq!(run_case("_", SearchMode::Exact, true).stage_result.total_occurrences, 1);

    let draft = run_case("(draft)", SearchMode::Exact, false);
    assert_eq!(draft.stage_result.matched_document_count, 1);
    assert_eq!(draft.stage_result.total_occurrences, 1);
    assert_eq!(matched_texts(&draft), ["(draft)"]);
    assert_eq!(run_case("(draft)", SearchMode::Exact, true).stage_result.total_occurrences, 1);

    let cpp = run_case("C++", SearchMode::Exact, false);
    assert_eq!(cpp.stage_result.matched_document_count, 1);
    assert_eq!(cpp.stage_result.matched_location_count, 1);
    assert_eq!(cpp.stage_result.total_occurrences, 2);
    assert_eq!(matched_texts(&cpp), ["C++", "C++"]);
    assert_eq!(run_case("C++", SearchMode::Exact, true).stage_result.total_occurrences, 2);

    let cafe_folded = run_case("café", SearchMode::Exact, false);
    assert_eq!(cafe_folded.stage_result.matched_document_count, 1);
    assert_eq!(cafe_folded.stage_result.matched_location_count, 1);
    assert_eq!(cafe_folded.stage_result.total_occurrences, 2);
    assert_eq!(matched_texts(&cafe_folded), ["café", "CAFÉ"]);
    assert_eq!(run_case("CAFÉ", SearchMode::Exact, true).stage_result.total_occurrences, 1);
    assert_eq!(run_case("café", SearchMode::Exact, true).stage_result.total_occurrences, 1);
    let decomposed = run_case("cafe\u{0301}", SearchMode::Exact, false);
    assert_eq!(decomposed.stage_result.total_occurrences, 1);
    assert_eq!(matched_texts(&decomposed), ["Cafe\u{0301}"]);
    assert_eq!(
        run_case("cafe\u{0301}", SearchMode::Exact, true).stage_result.total_occurrences,
        0,
        "the raw decomposed spelling starts with an uppercase C"
    );

    let dotted_folded = run_case("İ", SearchMode::Exact, false);
    assert_eq!(dotted_folded.stage_result.matched_document_count, 1);
    assert_eq!(dotted_folded.stage_result.matched_location_count, 1);
    assert_eq!(dotted_folded.stage_result.total_occurrences, 3);
    assert_eq!(matched_texts(&dotted_folded), ["İ", "i\u{0307}", "İ"]);
    let dotted_cased = run_case("İ", SearchMode::Exact, true);
    assert_eq!(dotted_cased.stage_result.total_occurrences, 1);
    assert_eq!(matched_texts(&dotted_cased), ["İ"]);
    let lower_dotted = run_case("i\u{0307}stanbul", SearchMode::Exact, false);
    assert_eq!(lower_dotted.stage_result.total_occurrences, 2);
    assert_eq!(matched_texts(&lower_dotted), ["İSTANBUL", "i\u{0307}stanbul"]);
    assert_eq!(
        run_case("İSTANBUL", SearchMode::Exact, true).stage_result.total_occurrences,
        1
    );

    let alpha = run_case("alpha", SearchMode::Exact, false);
    assert_eq!(alpha.stage_result.matched_document_count, 1);
    assert_eq!(alpha.stage_result.matched_location_count, 1);
    assert_eq!(alpha.stage_result.total_occurrences, 2);
    assert_eq!(matched_texts(&alpha), ["alpha", "alpha"]);
    let alpha_cased = run_case("alpha", SearchMode::Exact, true);
    assert_eq!(alpha_cased.stage_result.total_occurrences, 2);
    assert_eq!(
        run_case("ALPHA", SearchMode::Exact, true).stage_result.total_occurrences,
        0
    );
    let alpha_prefix = run_case("alpha*", SearchMode::Prefix, false);
    assert_eq!(alpha_prefix.stage_result.matched_document_count, 1);
    assert_eq!(alpha_prefix.stage_result.matched_location_count, 1);
    assert_eq!(alpha_prefix.stage_result.total_occurrences, 3);
    assert_eq!(matched_texts(&alpha_prefix), ["alpha", "alpha_beta", "alpha"]);
    assert_eq!(run_case("ALPHA*", SearchMode::Prefix, true).stage_result.total_occurrences, 0);
    let beta_prefix = run_case("beta*", SearchMode::Prefix, false);
    assert_eq!(matched_texts(&beta_prefix), ["beta_alpha"]);
    assert_eq!(run_case("Beta_ALPHA", SearchMode::Prefix, true).stage_result.total_occurrences, 0);

    let repeats = run_case("repeat", SearchMode::Exact, false);
    assert_eq!(repeats.stage_result.matched_document_count, 1);
    assert_eq!(repeats.stage_result.matched_location_count, 1);
    assert_eq!(repeats.stage_result.total_occurrences, 3);
    let repeat_hits = &repeats.stage_result.groups[0].locations[0].occurrences;
    assert_eq!(
        repeat_hits.iter().map(|hit| hit.index_at_location).collect::<Vec<_>>(),
        [1, 2, 3]
    );
    assert_eq!(
        repeat_hits.iter().map(|hit| hit.index_in_document).collect::<Vec<_>>(),
        [1, 2, 3]
    );
    assert_eq!(run_case("repeat*", SearchMode::Prefix, false).stage_result.total_occurrences, 3);
    assert_eq!(run_case("REPEAT", SearchMode::Exact, true).stage_result.total_occurrences, 0);

    let whitespace = run_case("between words and line end", SearchMode::Exact, false);
    assert_eq!(whitespace.stage_result.matched_document_count, 1);
    assert_eq!(whitespace.stage_result.matched_location_count, 1);
    assert_eq!(whitespace.stage_result.total_occurrences, 1);
    assert_eq!(matched_texts(&whitespace), ["between words and line end"]);
    assert_eq!(
        run_case("between words and line end", SearchMode::Exact, true)
            .stage_result
            .total_occurrences,
        1
    );
    assert_eq!(
        run_case("Between words and line end", SearchMode::Exact, true)
            .stage_result
            .total_occurrences,
        0
    );
    let padded = run_case("  between   words\tand line  ", SearchMode::Exact, false);
    assert_eq!(padded.stage_result.query, "between   words\tand line");
    assert_eq!(padded.stage_result.total_occurrences, 1);

    let investigation_count = || -> i64 {
        Connection::open(fixture.engine.database_path())
            .unwrap()
            .query_row("SELECT COUNT(*) FROM investigations", [], |row| row.get(0))
            .unwrap()
    };
    let before_invalid = investigation_count();
    let long_exact = "a".repeat(513);
    let long_prefix = "a".repeat(65);
    for (query, mode) in [
        ("   ".to_string(), SearchMode::Exact),
        (long_exact, SearchMode::Exact),
        ("two words".to_string(), SearchMode::Prefix),
        ("*".to_string(), SearchMode::Prefix),
        ("C++".to_string(), SearchMode::Prefix),
        (long_prefix, SearchMode::Prefix),
    ] {
        let error = fixture
            .engine
            .run_search(&SearchRequest {
                investigation_id: None,
                library_id: lib.clone(),
                query,
                mode,
                match_case: false,
                target: SearchTarget::Global,
            })
            .unwrap_err();
        assert!(
            matches!(error, cluedocs_core::ClueDocsError::InvalidQuery(_)),
            "invalid query returned {error}"
        );
        assert_eq!(investigation_count(), before_invalid);
    }
}

fn p0b_mask_html_generated_time(html: &str) -> (String, String) {
    let first_prefix = "Evidence report<br>";
    let first_value_start = html
        .find(first_prefix)
        .expect("HTML header has the evidence-report label")
        + first_prefix.len();
    let first_value_end = first_value_start
        + html[first_value_start..]
            .find("</div>")
            .expect("generated header time closes its div");
    let second_prefix = "Report generated ";
    let second_value_start = html[first_value_end..]
        .find(second_prefix)
        .expect("HTML has the report-generated label")
        + first_value_end
        + second_prefix.len();
    let second_value_end = second_value_start
        + html[second_value_start..]
            .find("</p>")
            .expect("generated report time closes its paragraph");
    let first_value = &html[first_value_start..first_value_end];
    let second_value = &html[second_value_start..second_value_end];
    assert!(!first_value.is_empty(), "generated time must not be empty");
    assert_eq!(
        first_value, second_value,
        "both Local::now() renderings in one export must be identical"
    );
    assert!(!first_value.contains('<') && !first_value.contains('>'));
    let mut masked = String::with_capacity(html.len());
    masked.push_str(&html[..first_value_start]);
    masked.push_str("<GENERATED_TIME>");
    masked.push_str(&html[first_value_end..second_value_start]);
    masked.push_str("<GENERATED_TIME>");
    masked.push_str(&html[second_value_end..]);
    (masked, first_value.to_string())
}

#[test]
fn saved_branch_exports_and_copies_match_between_snapshot_clones() {
    let _guard = PDFIUM_TEST_LOCK.lock().unwrap_or_else(|poison| poison.into_inner());
    let fixture = p0b_add_and_index_with_pdfium(
        "Export Clone Lab",
        |folder| {
            write_file(
                &folder.join("alpha.txt"),
                "First alpha <tag> & \"quote\" one.\n\nSecond alpha\n",
            );
            write_file(
                &folder.join("beta.md"),
                "# Alpha heading & <tag>\n\nBody alpha line.\n",
            );
        },
        false,
    );
    let lib = fixture.library_id.clone();
    let original_alpha = fs::read(fixture.folder.join("alpha.txt")).unwrap();
    let original_beta = fs::read(fixture.folder.join("beta.md")).unwrap();
    let alpha_mtime = modified_ns(&fs::metadata(fixture.folder.join("alpha.txt")).unwrap());
    let beta_mtime = modified_ns(&fs::metadata(fixture.folder.join("beta.md")).unwrap());
    let root = search(
        &fixture.engine,
        None,
        &lib,
        "alpha",
        SearchMode::Exact,
        false,
        SearchTarget::Global,
    );
    let investigation_id = root.investigation.id.clone();
    let root_stage_id = root.active_stage_id.clone();
    let renamed = "Audit <alpha> & \"quotes\"";
    fixture
        .engine
        .rename_investigation(&investigation_id, renamed)
        .unwrap();
    let child = search(
        &fixture.engine,
        Some(&investigation_id),
        &lib,
        "body alpha",
        SearchMode::Exact,
        false,
        SearchTarget::Narrow {
            after_stage_id: root_stage_id.clone(),
        },
    );
    let stage_id = child.active_stage_id.clone();
    assert_eq!(child.stage_result.matched_document_count, 1);
    assert_eq!(child.stage_result.total_occurrences, 1);
    assert_eq!(child.investigation.stages.len(), 2);
    let saved_stage_timestamps: Vec<String> = child
        .investigation
        .stages
        .iter()
        .map(|stage| stage.timestamp.clone())
        .collect();
    assert_eq!(saved_stage_timestamps[0], root.investigation.stages[0].timestamp);
    assert_eq!(child.investigation.name, renamed);
    assert_eq!(child.investigation.id, investigation_id);
    assert_eq!(child.investigation.stages[1].id, stage_id);

    let clones = TempDir::new().unwrap();
    let left_engine = p0b_clone_engine(&fixture.engine, &clones.path().join("export-left"));
    let right_engine = p0b_clone_engine(&fixture.engine, &clones.path().join("export-right"));
    let outputs = TempDir::new().unwrap();
    let export_all = |engine: &Engine, label: &str| {
        let out = outputs.path().join(label);
        fs::create_dir_all(&out).unwrap();
        let html_path = out.join("report.html");
        let occurrences_path = out.join("occurrences.csv");
        let shortlist_path = out.join("shortlist.csv");
        let html_report = engine
            .export_stage(&stage_id, ExportKind::Html, &html_path.to_string_lossy())
            .unwrap();
        let occurrences_report = engine
            .export_stage(&stage_id, ExportKind::OccurrencesCsv, &occurrences_path.to_string_lossy())
            .unwrap();
        let shortlist_report = engine
            .export_stage(&stage_id, ExportKind::ShortlistCsv, &shortlist_path.to_string_lossy())
            .unwrap();
        let citations = engine.citations_for_stage(&stage_id).unwrap();
        (
            html_report,
            occurrences_report,
            shortlist_report,
            fs::read(&html_path).unwrap(),
            fs::read(&occurrences_path).unwrap(),
            fs::read(&shortlist_path).unwrap(),
            citations,
        )
    };
    let (
        left_html_report,
        left_occ_report,
        left_short_report,
        left_html_bytes,
        left_occ_bytes,
        left_short_bytes,
        left_citations,
    ) = export_all(&left_engine, "left");
    let (
        right_html_report,
        right_occ_report,
        right_short_report,
        right_html_bytes,
        right_occ_bytes,
        right_short_bytes,
        right_citations,
    ) = export_all(&right_engine, "right");

    assert_eq!(left_html_report.rows, None);
    assert_eq!(right_html_report.rows, None);
    assert_eq!(left_html_report.bytes as usize, left_html_bytes.len());
    assert_eq!(right_html_report.bytes as usize, right_html_bytes.len());
    assert_eq!(left_occ_report.rows, Some(1));
    assert_eq!(right_occ_report.rows, Some(1));
    assert_eq!(left_occ_report.bytes as usize, left_occ_bytes.len());
    assert_eq!(right_occ_report.bytes as usize, right_occ_bytes.len());
    assert_eq!(left_short_report.rows, Some(1));
    assert_eq!(right_short_report.rows, Some(1));
    assert_eq!(left_short_report.bytes as usize, left_short_bytes.len());
    assert_eq!(right_short_report.bytes as usize, right_short_bytes.len());

    // Both CSV exports and citation text are byte-for-byte identical because
    // the clones share the saved branch's IDs, names, stage times and files.
    assert_eq!(left_occ_bytes, right_occ_bytes);
    assert_eq!(left_short_bytes, right_short_bytes);
    assert_eq!(left_citations, right_citations);
    assert_eq!(
        left_citations,
        "Export Clone Lab/beta.md — Line 3",
        "the final branch stage contains only beta.md's body line"
    );
    assert_eq!(String::from_utf8(left_occ_bytes.clone()).unwrap().lines().count(), 2);
    assert_eq!(String::from_utf8(left_short_bytes.clone()).unwrap().lines().count(), 2);

    // HTML has two generated Local::now() strings. Mask only those fields,
    // after proving they agree inside each export, then compare every byte.
    let left_html = String::from_utf8(left_html_bytes).unwrap();
    let right_html = String::from_utf8(right_html_bytes).unwrap();
    let (left_masked, left_generated) = p0b_mask_html_generated_time(&left_html);
    let (right_masked, right_generated) = p0b_mask_html_generated_time(&right_html);
    assert!(!left_generated.is_empty() && !right_generated.is_empty());
    assert_eq!(left_masked, right_masked);
    assert_eq!(left_html, right_html.replace(&right_generated, &left_generated));
    assert!(left_html.contains("Audit &lt;alpha&gt; &amp; &quot;quotes&quot;"));
    assert!(left_html.contains("Section: Alpha heading &amp; &lt;tag&gt;"));
    assert!(left_html.contains("<mark>Body alpha</mark>"));
    for timestamp in &saved_stage_timestamps {
        assert!(left_html.contains(timestamp), "recorded stage timestamp missing: {timestamp}");
    }
    assert!(left_html.contains("body alpha"));
    assert!(!left_html.contains("<script"));

    // Copy into separate destinations with pre-existing collisions. Neither
    // original nor pre-existing destination bytes may change.
    let copy_root = outputs.path().join("copies");
    let left_copy_dir = copy_root.join("left");
    let right_copy_dir = copy_root.join("right");
    fs::create_dir_all(&left_copy_dir).unwrap();
    fs::create_dir_all(&right_copy_dir).unwrap();
    write_file(&left_copy_dir.join("beta.md"), "do-not-overwrite-left");
    write_file(&right_copy_dir.join("beta.md"), "do-not-overwrite-right");
    let left_copy = left_engine
        .copy_stage_documents(&stage_id, &left_copy_dir.to_string_lossy())
        .unwrap();
    let right_copy = right_engine
        .copy_stage_documents(&stage_id, &right_copy_dir.to_string_lossy())
        .unwrap();
    for (report, directory, collision) in [
        (&left_copy, &left_copy_dir, "do-not-overwrite-left"),
        (&right_copy, &right_copy_dir, "do-not-overwrite-right"),
    ] {
        assert!(report.errors.is_empty());
        assert_eq!(report.copied.len(), 1);
        assert_eq!(report.copied[0].source_name, "beta.md");
        assert!(report.copied[0].verified);
        assert_eq!(report.copied[0].bytes as usize, original_beta.len());
        assert!(report.copied[0].dest_path.ends_with("beta (1).md"));
        assert_eq!(fs::read(directory.join("beta.md")).unwrap(), collision.as_bytes());
        assert_eq!(fs::read(directory.join("beta (1).md")).unwrap(), original_beta);
    }
    assert_eq!(left_copy.copied[0].sha256, right_copy.copied[0].sha256);
    assert_eq!(fs::read(fixture.folder.join("alpha.txt")).unwrap(), original_alpha);
    assert_eq!(fs::read(fixture.folder.join("beta.md")).unwrap(), original_beta);
    assert_eq!(modified_ns(&fs::metadata(fixture.folder.join("alpha.txt")).unwrap()), alpha_mtime);
    assert_eq!(modified_ns(&fs::metadata(fixture.folder.join("beta.md")).unwrap()), beta_mtime);
}

#[test]
fn pinned_recency_ties_resolve_active_saved_search_fallback_by_id_descending() {
    let _guard = PDFIUM_TEST_LOCK.lock().unwrap_or_else(|poison| poison.into_inner());
    let fixture = p0b_add_and_index_with_pdfium(
        "Tie Lab",
        |folder| {
            write_file(&folder.join("only.txt"), "alpha tie evidence\n");
        },
        false,
    );
    let lib = fixture.library_id.clone();
    let run_a = search(&fixture.engine, None, &lib, "alpha", SearchMode::Exact, false, SearchTarget::Global);
    let run_b = search(&fixture.engine, None, &lib, "alpha", SearchMode::Exact, false, SearchTarget::Global);
    let run_c = search(&fixture.engine, None, &lib, "alpha", SearchMode::Exact, false, SearchTarget::Global);
    let id_a = run_a.investigation.id.clone();
    let id_b = run_b.investigation.id.clone();
    let id_c = run_c.investigation.id.clone();
    let staged_a = run_a.active_stage_id.clone();
    let staged_b = run_b.active_stage_id.clone();
    let staged_c = run_c.active_stage_id.clone();
    let pinned = "2026-12-27T12:00:00.000Z";
    for id in [&id_a, &id_b, &id_c] {
        set_updated_at(&fixture.engine, id, pinned);
    }
    let mut expected_order = vec![id_a.clone(), id_b.clone(), id_c.clone()];
    expected_order.sort_by(|left, right| right.cmp(left));
    let listed = fixture.engine.list_investigations().unwrap();
    assert_eq!(
        listed.iter().map(|item| item.id.clone()).collect::<Vec<_>>(),
        expected_order
    );
    assert!(listed.iter().all(|item| item.updated_at == pinned));
    let stage_by_id = HashMap::from([
        (id_a.clone(), staged_a.clone()),
        (id_b.clone(), staged_b.clone()),
        (id_c.clone(), staged_c.clone()),
    ]);

    // Select the middle investigation in id-descending pinned order. Deleting
    // it must choose the preceding tied entry, not fall back to insertion
    // order or recency written by the deletion/setup calls.
    let active_id = expected_order[1].clone();
    let expected_replacement = expected_order[0].clone();
    let expected_stage_id = stage_by_id[&expected_replacement].clone();
    fixture
        .engine
        .set_active_investigation(Some(&active_id))
        .unwrap();
    let rows_a = p0b_stage_rows(&fixture.engine, &id_a);
    let rows_b = p0b_stage_rows(&fixture.engine, &id_b);
    let rows_c = p0b_stage_rows(&fixture.engine, &id_c);
    let response = fixture.engine.delete_investigation(&active_id).unwrap();
    assert!(response.active_changed);
    assert_eq!(response.active_stage_id.as_deref(), Some(expected_stage_id.as_str()));
    let replacement = response.active_investigation.expect("tied fallback investigation");
    assert_eq!(replacement.id, expected_replacement);
    assert_eq!(replacement.active_stage_id.as_deref(), Some(expected_stage_id.as_str()));
    let result = response.stage_result.expect("fallback stage result");
    assert_eq!(result.stage_id, expected_stage_id);
    assert_eq!(result.query, "alpha");
    assert_eq!(result.matched_document_count, 1);
    assert_eq!(investigation_row_count(&fixture.engine, &active_id), 0);
    assert!(fixture.engine.get_investigation(&active_id).is_err());
    for (id, rows) in [(&id_a, rows_a), (&id_b, rows_b), (&id_c, rows_c)] {
        if id != &active_id {
            assert_eq!(p0b_stage_rows(&fixture.engine, id), rows);
        }
    }
    let bootstrap = fixture.engine.bootstrap().unwrap();
    let active = bootstrap.active_investigation.expect("active fallback after delete");
    assert_eq!(active.id, expected_replacement);
    assert_eq!(active.active_stage_id.as_deref(), Some(expected_stage_id.as_str()));
    assert_eq!(
        bootstrap.investigations.iter().map(|item| item.id.clone()).collect::<Vec<_>>(),
        expected_order
            .iter()
            .filter(|id| **id != active_id)
            .cloned()
            .collect::<Vec<_>>()
    );
}

// ---------------------------------------------------------------------------
// P1 — scope-first narrowed query: exact scan order, numeric keys, persisted
// scope vectors and indexed seeks.
// ---------------------------------------------------------------------------

fn p1_group_keys(result: &StageResult) -> Vec<(String, Vec<u32>)> {
    result
        .groups
        .iter()
        .map(|group| {
            (
                group.document.display_name.clone(),
                group
                    .locations
                    .iter()
                    .flat_map(|location| location.occurrences.iter().map(|hit| hit.excerpt_key))
                    .collect(),
            )
        })
        .collect()
}

fn p1_stage_row(engine: &Engine, investigation_id: &str, stage_id: &str) -> P0bStageRow {
    p0b_stage_rows(engine, investigation_id)
        .into_iter()
        .find(|row| row.id == stage_id)
        .expect("persisted stage row exists")
}

#[test]
fn p1_scope_first_query_preserves_keys_order_and_persisted_scope_vectors() {
    let data = TempDir::new().unwrap();
    let corpus = TempDir::new().unwrap();
    let raw = corpus.path().join("P1 Fixed");
    write_file(
        &raw.join("a.txt"),
        "Anchor alpha one.\n\nShared alpha passage.\n\nTail alpha a.\n",
    );
    write_file(
        &raw.join("b.txt"),
        "Beacon branchmarker alpha two.\n\nShared alpha passage.\n\nShared alpha passage.\n",
    );
    write_file(
        &raw.join("c.txt"),
        "Cobalt branchmarker alpha three.\n\nShared alpha passage.\n",
    );
    write_file(
        &raw.join("d.txt"),
        "Delta alpha four.\n\nShared alpha passage.\n\nDelta alpha final.\n",
    );
    let folder = dunce::canonicalize(&raw).unwrap();
    let engine = p0b_open_text_engine(data.path());
    let added = engine
        .add_sources(None, None, &[folder.to_string_lossy().to_string()], true)
        .unwrap();
    let library_id = added.library.id.clone();
    let summary = refresh(&engine, &library_id);
    assert_eq!(summary.indexed, 4);
    assert_eq!(engine.get_library_detail(&library_id).unwrap().coverage.searchable, 4);

    // Display order is a,b,c,d by path; ID order is deliberately the opposite
    // (d,c,b,a) so global scope insert order (path order) is not ID order.
    p0b_assign_fixed_document_ids(
        &engine,
        &library_id,
        &[
            ("a.txt", "03-doc-a"),
            ("b.txt", "02-doc-b"),
            ("c.txt", "01-doc-c"),
            ("d.txt", "00-doc-d"),
        ],
        Some("2026-01-02T03:04:05.000Z"),
    );
    {
        let conn = Connection::open(engine.database_path()).unwrap();
        let block_count: i64 = conn
            .query_row("SELECT COUNT(*) FROM blocks", [], |row| row.get(0))
            .unwrap();
        assert_eq!(block_count, 11, "4 documents with 3+3+2+3 blocks");
        assert_eq!(
            conn.query_row("PRAGMA integrity_check", [], |row| row.get::<_, String>(0)).unwrap(),
            "ok"
        );
        let violations: i64 = conn
            .query_row("SELECT COUNT(*) FROM pragma_foreign_key_check", [], |row| row.get(0))
            .unwrap();
        assert_eq!(violations, 0);
    }

    // Whole-library scope: display order a,b,c,d; keys assigned in scan order
    // 00-doc-d -> 01-doc-c -> 02-doc-b -> 03-doc-a as each distinct excerpt is
    // first seen. The shared excerpt repeats across documents and ordinals.
    let global = search(
        &engine,
        None,
        &library_id,
        "alpha",
        SearchMode::Exact,
        false,
        SearchTarget::Global,
    );
    let investigation_id = global.investigation.id.clone();
    let global_stage_id = global.active_stage_id.clone();
    assert_eq!(global.stage_result.scope_document_count, 4);
    assert_eq!(global.stage_result.matched_document_count, 4);
    assert_eq!(global.stage_result.matched_location_count, 11);
    assert_eq!(global.stage_result.total_occurrences, 11);
    assert_eq!(
        p1_group_keys(&global.stage_result),
        vec![
            ("a.txt".to_string(), vec![5, 1, 6]),
            ("b.txt".to_string(), vec![4, 1, 1]),
            ("c.txt".to_string(), vec![3, 1]),
            ("d.txt".to_string(), vec![0, 1, 2]),
        ]
    );
    let global_row = p1_stage_row(&engine, &investigation_id, &global_stage_id);
    assert_eq!(
        global_row.scope_document_ids,
        vec!["03-doc-a", "02-doc-b", "01-doc-c", "00-doc-d"],
        "persisted scope vector stays in parent/path order, not sorted by id"
    );
    assert_eq!(global_row.scope_document_count, 4);
    assert_eq!(
        global_row.matched_document_ids,
        vec!["03-doc-a", "02-doc-b", "01-doc-c", "00-doc-d"]
    );

    // Medium scope (two documents): parent matches b,c in display order, so
    // the child's scope vector is [02-doc-b, 01-doc-c] while the scan visits
    // 01-doc-c before 02-doc-b.
    let medium_parent = search(
        &engine,
        Some(&investigation_id),
        &library_id,
        "branchmarker",
        SearchMode::Exact,
        false,
        SearchTarget::Global,
    );
    assert_eq!(
        medium_parent
            .stage_result
            .groups
            .iter()
            .map(|group| group.document.display_name.as_str())
            .collect::<Vec<_>>(),
        vec!["b.txt", "c.txt"]
    );
    let medium = search(
        &engine,
        Some(&investigation_id),
        &library_id,
        "alpha",
        SearchMode::Exact,
        false,
        SearchTarget::Narrow {
            after_stage_id: medium_parent.active_stage_id.clone(),
        },
    );
    assert_eq!(medium.stage_result.scope_document_count, 2);
    assert_eq!(medium.stage_result.matched_document_count, 2);
    assert_eq!(medium.stage_result.matched_location_count, 5);
    assert_eq!(medium.stage_result.total_occurrences, 5);
    assert_eq!(
        p1_group_keys(&medium.stage_result),
        vec![
            ("b.txt".to_string(), vec![2, 1, 1]),
            ("c.txt".to_string(), vec![0, 1]),
        ]
    );
    let medium_row = p1_stage_row(&engine, &investigation_id, &medium.active_stage_id);
    assert_eq!(medium_row.scope_document_ids, vec!["02-doc-b", "01-doc-c"]);
    assert_eq!(medium_row.scope_document_count, 2);
    assert_eq!(medium_row.matched_document_ids, vec!["02-doc-b", "01-doc-c"]);

    // One-document scope: keys restart at 0 in ordinal order.
    let onedoc_parent = search(
        &engine,
        Some(&investigation_id),
        &library_id,
        "anchor",
        SearchMode::Exact,
        false,
        SearchTarget::Global,
    );
    let onedoc = search(
        &engine,
        Some(&investigation_id),
        &library_id,
        "alpha",
        SearchMode::Exact,
        false,
        SearchTarget::Narrow {
            after_stage_id: onedoc_parent.active_stage_id.clone(),
        },
    );
    assert_eq!(onedoc.stage_result.scope_document_count, 1);
    assert_eq!(onedoc.stage_result.matched_document_count, 1);
    assert_eq!(onedoc.stage_result.matched_location_count, 3);
    assert_eq!(onedoc.stage_result.total_occurrences, 3);
    assert_eq!(
        p1_group_keys(&onedoc.stage_result),
        vec![("a.txt".to_string(), vec![0, 1, 2])]
    );
    let onedoc_row = p1_stage_row(&engine, &investigation_id, &onedoc.active_stage_id);
    assert_eq!(onedoc_row.scope_document_ids, vec!["03-doc-a"]);
    assert_eq!(onedoc_row.scope_document_count, 1);
    assert_eq!(onedoc_row.matched_document_ids, vec!["03-doc-a"]);

    // Persisted whole trails match all four searches in parent-before-child order.
    let rows = p0b_stage_rows(&engine, &investigation_id);
    assert_eq!(rows.len(), 5);
    assert_eq!(
        rows.iter().map(|row| row.scope_document_ids.clone()).collect::<Vec<_>>(),
        vec![
            vec!["03-doc-a", "02-doc-b", "01-doc-c", "00-doc-d"],
            vec!["03-doc-a", "02-doc-b", "01-doc-c", "00-doc-d"],
            vec!["02-doc-b", "01-doc-c"],
            vec!["03-doc-a", "02-doc-b", "01-doc-c", "00-doc-d"],
            vec!["03-doc-a"],
        ]
    );

    // Insertion order is not a SQL result order: rewrite the stored global
    // scope vector into a different permutation of the same four IDs. The
    // recomputed keys must be unchanged (scan remains id BINARY ascending)
    // and the persisted vector must preserve the stored permutation.
    let shuffled_scope = vec!["01-doc-c", "03-doc-a", "00-doc-d", "02-doc-b"];
    {
        let conn = Connection::open(engine.database_path()).unwrap();
        conn.execute(
            "UPDATE stages SET scope_document_ids_json = ?1 WHERE id = ?2",
            params![serde_json::to_string(&shuffled_scope).unwrap(), &global_stage_id],
        )
        .unwrap();
    }
    let shuffled_view = engine.get_stage_view(&global_stage_id).unwrap();
    assert_eq!(shuffled_view.stage_result.scope_document_count, 4);
    assert_eq!(shuffled_view.stage_result.matched_document_count, 4);
    assert_eq!(
        p1_group_keys(&shuffled_view.stage_result),
        vec![
            ("a.txt".to_string(), vec![5, 1, 6]),
            ("b.txt".to_string(), vec![4, 1, 1]),
            ("c.txt".to_string(), vec![3, 1]),
            ("d.txt".to_string(), vec![0, 1, 2]),
        ]
    );
    let shuffled_row = p1_stage_row(&engine, &investigation_id, &global_stage_id);
    assert_eq!(shuffled_row.scope_document_ids, shuffled_scope);
    assert_eq!(shuffled_row.scope_document_count, 4);
}

#[test]
fn p1_scope_first_query_plan_uses_without_rowid_scope_scan_and_indexed_block_seeks() {
    // The candidate SQL must drive from the WITHOUT ROWID scope primary-key
    // B-tree in id BINARY order and seek blocks by document_id/ordinal through
    // an index, with no temp B-tree sort for either ORDER BY term.
    let conn = Connection::open_in_memory().unwrap();
    conn.execute_batch(
        "CREATE TABLE blocks (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            document_id TEXT NOT NULL,
            ordinal INTEGER NOT NULL,
            locator_json TEXT NOT NULL,
            locator_label TEXT NOT NULL,
            heading TEXT,
            raw_text TEXT NOT NULL,
            normalized_text TEXT NOT NULL,
            UNIQUE(document_id, ordinal)
         );
         CREATE INDEX idx_blocks_document ON blocks(document_id, ordinal);
         CREATE TEMP TABLE scope_ids (id TEXT PRIMARY KEY) WITHOUT ROWID;",
    )
    .unwrap();
    for id in ["02-doc-b", "01-doc-c"] {
        conn.execute("INSERT INTO scope_ids(id) VALUES (?1)", [id]).unwrap();
    }
    let details: Vec<String> = conn
        .prepare(
            "EXPLAIN QUERY PLAN
             SELECT b.id, b.document_id, b.ordinal, b.locator_json, b.locator_label,
                    b.heading, b.raw_text, b.normalized_text
             FROM scope_ids s
             CROSS JOIN blocks b ON b.document_id = s.id
             ORDER BY s.id COLLATE BINARY ASC, b.ordinal ASC",
        )
        .unwrap()
        .query_map([], |row| row.get::<_, String>(3))
        .unwrap()
        .map(|row| row.unwrap())
        .collect();
    assert!(
        details.iter().any(|line| line == "SCAN s"),
        "scope table must be scanned in PRIMARY KEY order: {details:?}"
    );
    assert!(
        details.iter().any(|line| line.starts_with("SEARCH b USING INDEX")
            && line.contains("document_id=?")),
        "blocks must be sought by document_id through an index: {details:?}"
    );
    assert!(
        !details.iter().any(|line| line.contains("TEMP B-TREE")),
        "no temp sort may be needed for the explicit ORDER BY: {details:?}"
    );
    assert!(
        !details.iter().any(|line| line.starts_with("SCAN b")),
        "the blocks table must not be the outer full scan: {details:?}"
    );
    // A rowidTable scope table would require a temp B-tree sort for ordinal.
    let rowid_conn = Connection::open_in_memory().unwrap();
    rowid_conn
        .execute_batch(
            "CREATE TABLE blocks (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                document_id TEXT NOT NULL,
                ordinal INTEGER NOT NULL,
                locator_json TEXT NOT NULL,
                locator_label TEXT NOT NULL,
                heading TEXT,
                raw_text TEXT NOT NULL,
                normalized_text TEXT NOT NULL,
                UNIQUE(document_id, ordinal)
             );
             CREATE INDEX idx_blocks_document ON blocks(document_id, ordinal);
             CREATE TEMP TABLE scope_ids (id TEXT PRIMARY KEY);",
        )
        .unwrap();
    let rowid_details: Vec<String> = rowid_conn
        .prepare(
            "EXPLAIN QUERY PLAN
             SELECT b.id, b.document_id, b.ordinal, b.locator_json, b.locator_label,
                    b.heading, b.raw_text, b.normalized_text
             FROM scope_ids s
             CROSS JOIN blocks b ON b.document_id = s.id
             ORDER BY s.id COLLATE BINARY ASC, b.ordinal ASC",
        )
        .unwrap()
        .query_map([], |row| row.get::<_, String>(3))
        .unwrap()
        .map(|row| row.unwrap())
        .collect();
    assert!(
        rowid_details.iter().any(|line| line.contains("TEMP B-TREE")),
        "documenting why WITHOUT ROWID is required for no-sort order: {rowid_details:?}"
    );
}

fn p2_assert_view_matches_fresh(
    engine: &Engine,
    fresh: &Engine,
    stage_id: &str,
) -> StageViewResponse {
    let warm = engine.get_stage_view(stage_id).expect("warmed view succeeds");
    let control = fresh.get_stage_view(stage_id).expect("fresh view succeeds");
    assert_eq!(
        serde_json::to_value(&warm.stage_result).unwrap(),
        serde_json::to_value(&control.stage_result).unwrap(),
        "warmed stage result must match a fresh engine on the same DB"
    );
    assert_eq!(
        serde_json::to_value(&warm.investigation).unwrap(),
        serde_json::to_value(&control.investigation).unwrap(),
        "fresh investigation/selection/undo metadata must match"
    );
    for group in &warm.stage_result.groups {
        for location in &group.locations {
            let warmed_preview = engine.get_block_preview(location.block_id).unwrap();
            let fresh_preview = fresh.get_block_preview(location.block_id).unwrap();
            assert_eq!(
                serde_json::to_value(warmed_preview).unwrap(),
                serde_json::to_value(fresh_preview).unwrap(),
                "block preview must resolve identically through warmed and fresh paths"
            );
        }
    }
    warm
}

fn p2_add_index_fixture(files: &[(&str, &str)]) -> P0bFixture {
    p0b_add_and_index_with_pdfium(
        "P2 Stage View Fixture",
        |folder| {
            for (name, content) in files {
                write_file(&folder.join(name), content);
            }
        },
        false,
    )
}

#[test]
fn p2_warm_views_match_fresh_across_edits_undo_selection_deletion_and_restart() {
    let fixture = p2_add_index_fixture(&[
        ("a.txt", "alpha beta gamma\n\nalpha again\n"),
        ("b.txt", "alpha gamma\n"),
        ("c.txt", "alpha beta\n\nbeta repeated\n\ndelta\n"),
    ]);
    let engine = &fixture.engine;
    let library_id = fixture.library_id.as_str();
    let request = |investigation: Option<&str>, query: &str, target: SearchTarget| SearchRequest {
        investigation_id: investigation.map(str::to_string),
        library_id: library_id.to_string(),
        query: query.to_string(),
        mode: SearchMode::Exact,
        match_case: false,
        target,
    };
    let root = engine
        .run_search(&request(None, "alpha", SearchTarget::Global))
        .unwrap();
    let investigation_id = root.investigation.id.clone();
    let root_stage = root.active_stage_id.clone();
    let child = engine
        .run_search(&request(
            Some(&investigation_id),
            "beta",
            SearchTarget::Narrow {
                after_stage_id: root_stage.clone(),
            },
        ))
        .unwrap();
    let child_stage = child.active_stage_id.clone();
    let grandchild = engine
        .run_search(&request(
            Some(&investigation_id),
            "gamma",
            SearchTarget::Narrow {
                after_stage_id: child_stage.clone(),
            },
        ))
        .unwrap();
    let grandchild_stage = grandchild.active_stage_id.clone();
    assert_eq!(root.stage_result.matched_document_count, 3);
    assert_eq!(child.stage_result.matched_document_count, 2);
    assert_eq!(grandchild.stage_result.matched_document_count, 1);

    let fresh = p0b_open_text_engine(fixture.data.path());
    p2_assert_view_matches_fresh(engine, &fresh, &root_stage);
    p2_assert_view_matches_fresh(engine, &fresh, &child_stage);
    p2_assert_view_matches_fresh(engine, &fresh, &grandchild_stage);

    // Warm the child cache, then edit that node in place (same ID, no index revision bump).
    p2_assert_view_matches_fresh(engine, &fresh, &child_stage);
    engine
        .run_search(&request(
            Some(&investigation_id),
            "delta",
            SearchTarget::Edit {
                stage_id: child_stage.clone(),
            },
        ))
        .unwrap();
    let edited_child = p2_assert_view_matches_fresh(engine, &fresh, &child_stage);
    assert_eq!(edited_child.stage_result.query, "delta");
    assert_eq!(edited_child.stage_result.matched_document_count, 1);

    // Edit the ancestor: descendants are recomputed and old cached views must not survive.
    engine
        .run_search(&request(
            Some(&investigation_id),
            "beta",
            SearchTarget::Edit {
                stage_id: root_stage.clone(),
            },
        ))
        .unwrap();
    p2_assert_view_matches_fresh(engine, &fresh, &child_stage);
    p2_assert_view_matches_fresh(engine, &fresh, &grandchild_stage);

    // Undo restores prior node queries/results; warmed view must invalidate again.
    engine.undo_last_action(&investigation_id).unwrap();
    p2_assert_view_matches_fresh(engine, &fresh, &child_stage);
    p2_assert_view_matches_fresh(engine, &fresh, &grandchild_stage);

    // Root selection is a local view write; viewing a node selects it without bumping updated_at.
    engine.set_active_stage(&investigation_id, None).unwrap();
    let selected = p2_assert_view_matches_fresh(engine, &fresh, &grandchild_stage);
    assert_eq!(
        selected.investigation.active_stage_id.as_deref(),
        Some(grandchild_stage.as_str())
    );
    let updated_before = selected.investigation.updated_at.clone();
    let repeat = engine.get_stage_view(&grandchild_stage).unwrap();
    assert_eq!(repeat.investigation.updated_at, updated_before);

    // Active deletion falls back to the parent; deleted node must not come from cache.
    engine
        .set_active_stage(&investigation_id, Some(&grandchild_stage))
        .unwrap();
    engine.delete_stage(&grandchild_stage).unwrap();
    let fallback = p2_assert_view_matches_fresh(engine, &fresh, &child_stage);
    assert_eq!(
        fallback.investigation.active_stage_id.as_deref(),
        Some(child_stage.as_str())
    );
    assert!(engine.get_stage_view(&grandchild_stage).is_err());
    engine.delete_stage(&child_stage).unwrap();
    let root_fallback = p2_assert_view_matches_fresh(engine, &fresh, &root_stage);
    assert_eq!(
        root_fallback.investigation.active_stage_id.as_deref(),
        Some(root_stage.as_str())
    );

    // Restart: a reopened engine sees persisted state and still matches a fresh peer.
    drop(fresh);
    drop(fixture.engine);
    let reopened = p0b_open_text_engine(fixture.data.path());
    let peer = p0b_open_text_engine(fixture.data.path());
    p2_assert_view_matches_fresh(&reopened, &peer, &root_stage);
    p2_assert_view_matches_fresh(&reopened, &peer, &root_stage);
}

#[test]
fn p2_warm_views_match_fresh_across_refresh_commits_cancellation_relink_and_removal() {
    let fixture = p2_add_index_fixture(&[
        ("a.txt", "alpha one\n"),
        ("b.txt", "alpha two\n"),
    ]);
    let engine = &fixture.engine;
    let library_id = fixture.library_id.as_str();
    let root = search(
        engine,
        None,
        library_id,
        "alpha",
        SearchMode::Exact,
        false,
        SearchTarget::Global,
    );
    let investigation_id = root.investigation.id.clone();
    let stage_id = root.active_stage_id.clone();
    let fresh = p0b_open_text_engine(fixture.data.path());
    p2_assert_view_matches_fresh(engine, &fresh, &stage_id);

    // Unchanged refresh still commits source/document metadata updates; revision stays equal.
    let unchanged = refresh(engine, library_id);
    assert_eq!(unchanged.unchanged, 2);
    assert_eq!(unchanged.indexed, 0);
    p2_assert_view_matches_fresh(engine, &fresh, &stage_id);

    // Changed refresh: read between planning commit and extraction commit, then after finalize.
    write_file(&fixture.folder.join("a.txt"), "alpha omega\n");
    let cancel = AtomicBool::new(false);
    let pause = AtomicBool::new(false);
    let mut planning_view: Option<StageViewResponse> = None;
    let mut job_view: Option<StageViewResponse> = None;
    let changed = engine
        .refresh_library(library_id, &cancel, &pause, |event| {
            if event.phase == "indexing"
                && event.current_name.is_none()
                && event
                    .message
                    .as_deref()
                    .is_some_and(|message| message.starts_with("Preparing to read"))
            {
                planning_view = Some(engine.get_stage_view(&stage_id).unwrap());
            }
            if event.phase == "indexing" && event.current_name.as_deref() == Some("a.txt") {
                job_view = Some(engine.get_stage_view(&stage_id).unwrap());
            }
        })
        .unwrap();
    assert_eq!(changed.phase, "complete");
    assert_eq!(changed.indexed, 1);
    let planning_view = planning_view.expect("planning commit progress was observed");
    let job_view = job_view.expect("extraction commit progress was observed");
    // Planning commit demoted a.txt before revision finalization: only b.txt is searchable.
    assert_eq!(planning_view.stage_result.matched_document_count, 1);
    assert_eq!(
        planning_view.stage_result.groups[0].document.display_name,
        "b.txt"
    );
    // Extraction commit re-indexed a.txt before finalize: both documents match again.
    assert_eq!(job_view.stage_result.matched_document_count, 2);
    let after_changed = p2_assert_view_matches_fresh(engine, &fresh, &stage_id);
    assert_eq!(after_changed.stage_result.matched_document_count, 2);

    // Cancellation after planning commit leaves committed state visible and invalidates cache.
    write_file(&fixture.folder.join("b.txt"), "alpha revised b\n");
    let cancel = AtomicBool::new(false);
    let pause = AtomicBool::new(false);
    let mut cancelled_capture: Option<StageViewResponse> = None;
    let cancelled = engine
        .refresh_library(library_id, &cancel, &pause, |event| {
            if cancelled_capture.is_none()
                && event.phase == "indexing"
                && event
                    .message
                    .as_deref()
                    .is_some_and(|message| message.starts_with("Preparing to read"))
            {
                cancelled_capture = Some(engine.get_stage_view(&stage_id).unwrap());
                cancel.store(true, std::sync::atomic::Ordering::SeqCst);
            }
        })
        .unwrap();
    assert_eq!(cancelled.phase, "cancelled");
    assert!(cancelled.cancelled);
    let cancelled_capture = cancelled_capture.expect("preparation-time view was captured");
    // b.txt was demoted by the committed planning transaction and is excluded immediately.
    assert_eq!(cancelled_capture.stage_result.matched_document_count, 1);
    assert_eq!(
        cancelled_capture.stage_result.groups[0].document.display_name,
        "a.txt"
    );
    p2_assert_view_matches_fresh(engine, &fresh, &stage_id);

    // Relink replaces discovered documents and bumps revision; cache must bypass old identity.
    p2_assert_view_matches_fresh(engine, &fresh, &stage_id);
    let relinked_folder = fixture.corpus.path().join("relinked");
    write_file(&relinked_folder.join("x.txt"), "alpha relinked x\n");
    write_file(&relinked_folder.join("y.txt"), "alpha relinked y\n\nsecond alpha\n");
    engine
        .relink_source(
            &fixture.source_id,
            &relinked_folder.to_string_lossy(),
            Some(true),
        )
        .unwrap();
    let before_reindex = p2_assert_view_matches_fresh(engine, &fresh, &stage_id);
    assert_eq!(before_reindex.stage_result.matched_document_count, 0);
    refresh(engine, library_id);
    let relinked = p2_assert_view_matches_fresh(engine, &fresh, &stage_id);
    assert_eq!(relinked.stage_result.matched_document_count, 2);

    // Source removal cascades document/block deletion and revision bump.
    engine.remove_source(&fixture.source_id).unwrap();
    let removed = p2_assert_view_matches_fresh(engine, &fresh, &stage_id);
    assert_eq!(removed.stage_result.matched_document_count, 0);
    assert!(engine.get_investigation(&investigation_id).is_ok());
}

#[test]
fn p2_warm_view_sees_direct_sql_block_and_document_metadata_writes_without_revision_bump() {
    let fixture = p2_add_index_fixture(&[
        ("a.txt", "alpha one\n"),
        ("b.txt", "alpha two\n"),
    ]);
    let engine = &fixture.engine;
    let library_id = fixture.library_id.as_str();
    let root = search(
        engine,
        None,
        library_id,
        "alpha",
        SearchMode::Exact,
        false,
        SearchTarget::Global,
    );
    let stage_id = root.active_stage_id.clone();
    let fresh = p0b_open_text_engine(fixture.data.path());
    p2_assert_view_matches_fresh(engine, &fresh, &stage_id);

    let conn = Connection::open(engine.database_path()).unwrap();
    let revision_before: i64 = conn
        .query_row(
            "SELECT index_revision FROM libraries WHERE id = ?1",
            [library_id],
            |row| row.get(0),
        )
        .unwrap();
    conn.execute(
        "UPDATE blocks SET raw_text = 'omega one', normalized_text = 'omega one'
         WHERE document_id = (SELECT id FROM documents WHERE display_name = 'a.txt')",
        [],
    )
    .unwrap();
    conn.execute(
        "UPDATE documents SET display_name = 'renamed-b.txt' WHERE display_name = 'b.txt'",
        [],
    )
    .unwrap();
    let revision_after: i64 = conn
        .query_row(
            "SELECT index_revision FROM libraries WHERE id = ?1",
            [library_id],
            |row| row.get(0),
        )
        .unwrap();
    assert_eq!(revision_before, revision_after);
    drop(conn);

    let view = p2_assert_view_matches_fresh(engine, &fresh, &stage_id);
    assert_eq!(view.stage_result.matched_document_count, 1);
    assert_eq!(
        view.stage_result.groups[0].document.display_name,
        "renamed-b.txt"
    );
}
