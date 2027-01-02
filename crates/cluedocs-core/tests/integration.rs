use std::collections::{BTreeMap, BTreeSet, HashMap, HashSet};
use std::fs;
use std::io::Write;
use std::path::{Path, PathBuf};
use std::sync::atomic::AtomicBool;
use std::sync::Mutex;

use cluedocs_core::normalize::{
    build_context, collapse_ws, normalize_cased, normalize_for_search, normalize_with_map,
};
use cluedocs_core::pathing::{modified_iso, modified_ns, physical_file_key_for_path};
use cluedocs_core::scope;
use cluedocs_core::search::CompiledQuery;
use cluedocs_core::store::{self, StageRow};
use cluedocs_core::{
    ActiveScope, DocumentStatus, DocumentSummary, Engine, ExportKind, Format, Locator, OwnerKind,
    ScopeKind, SearchMode, SearchRequest, SearchTarget, StageResult, StageViewResponse,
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
            owner_kind: None,
            library_id: Some(library_id.to_string()),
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
        owner_kind: None,
        library_id: Some(lib.clone()),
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
            owner_kind: None,
            library_id: Some(lib.clone()),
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
        owner_kind: None,
        library_id: Some(lib.clone()),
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
            owner_kind: None,
            library_id: Some(lib.clone()),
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
            owner_kind: None,
            library_id: Some(lib.clone()),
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
fn root_selection_deleting_one_of_multiple_branches_preserves_root_and_survivors() {
    let _guard = PDFIUM_TEST_LOCK.lock().unwrap_or_else(|poison| poison.into_inner());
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
    fixture
        .engine
        .set_active_investigation(Some(&fixture.investigation_id))
        .unwrap();
    let selected_root = fixture
        .engine
        .set_active_stage(&fixture.investigation_id, None)
        .unwrap();
    assert!(selected_root.active_stage_id.is_none());
    assert!(selected_root.undo_available);
    let folder = fixture.corpus.path().join("Context Menu Lab");
    let originals: Vec<(PathBuf, String)> = ["a.txt", "b.txt", "c.txt"]
        .into_iter()
        .map(|name| {
            let path = folder.join(name);
            let content = fs::read_to_string(&path).unwrap();
            (path, content)
        })
        .collect();
    let rows_before = p0b_stage_rows(&fixture.engine, &fixture.investigation_id);
    let documents_before = p0b_document_ids_by_relative_path(&fixture.engine, &fixture.library_id);
    let raw_before = p0b_raw_investigation_state(&fixture.engine, &fixture.investigation_id);
    let counts_before = immutable_counts(&fixture.engine);
    assert_eq!(raw_before.0, None);
    assert_eq!(rows_before.len(), 7);

    let response = fixture.engine.delete_stage(&fixture.appendix).unwrap();
    assert_eq!(response.deleted_stage_count, 1);
    assert!(!response.active_changed);
    assert_eq!(response.active_stage_id, None);
    assert!(response.stage_result.is_none());
    let updated = response.investigation.expect("surviving investigation");
    assert_eq!(updated.id, fixture.investigation_id);
    assert_eq!(updated.active_stage_id, None);
    assert!(!updated.undo_available);
    assert_eq!(updated.stages.len(), 6);
    assert!(updated
        .stages
        .iter()
        .all(|stage| stage.id != fixture.appendix));

    let rows_after = p0b_stage_rows(&fixture.engine, &fixture.investigation_id);
    assert_eq!(rows_after.len(), 6);
    for row in &rows_after {
        assert_eq!(*row, *p0b_row(&rows_before, &row.id));
    }
    assert!(rows_after.iter().all(|row| row.id != fixture.appendix));
    let raw_after = p0b_raw_investigation_state(&fixture.engine, &fixture.investigation_id);
    assert_eq!(raw_after.0, None);
    assert_eq!(raw_after.2, None);
    assert_eq!(
        undo_row_count(&fixture.engine, &fixture.investigation_id),
        0
    );
    assert!(fixture
        .engine
        .undo_last_action(&fixture.investigation_id)
        .is_err());
    assert_eq!(immutable_counts(&fixture.engine), counts_before);
    assert_eq!(
        p0b_document_ids_by_relative_path(&fixture.engine, &fixture.library_id),
        documents_before
    );
    for (path, original) in &originals {
        assert_eq!(fs::read_to_string(path).unwrap(), *original);
    }

    let data_path = fixture._data.path().to_path_buf();
    drop(fixture.engine);
    let reopened = open_engine(&data_path);
    let stored = reopened
        .get_investigation(&fixture.investigation_id)
        .unwrap();
    assert_eq!(stored.active_stage_id, None);
    assert_eq!(stored.stages.len(), 6);
    assert!(!stored.undo_available);
    assert_eq!(
        p0b_stage_rows(&reopened, &fixture.investigation_id),
        rows_after
    );
    assert_eq!(
        p0b_raw_investigation_state(&reopened, &fixture.investigation_id).0,
        None
    );
    assert_eq!(immutable_counts(&reopened), counts_before);
    assert_eq!(
        p0b_document_ids_by_relative_path(&reopened, &fixture.library_id),
        documents_before
    );
    for (path, original) in &originals {
        assert_eq!(fs::read_to_string(path).unwrap(), *original);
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
                owner_kind: None,
                library_id: Some(lib.clone()),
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
        owner_kind: None,
        library_id: Some(library_id.to_string()),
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

// ---------------------------------------------------------------------------
// Phase C: explicit destination preview and independent library creation.
// All fixtures below are synthetic TempDir data created by the test itself.
// ---------------------------------------------------------------------------

fn pc_add_library(engine: &Engine, name: &str, paths: &[String], include_subfolders: bool) -> String {
    let added = engine
        .add_sources(None, Some(name), paths, include_subfolders)
        .unwrap();
    assert_eq!(added.library.name, name);
    added.library.id
}

fn pc_setting(engine: &Engine, key: &str) -> Option<String> {
    let conn = Connection::open(engine.database_path()).unwrap();
    store::setting_get(&conn, key).unwrap()
}

/// Returns `(document_id, path_key, status)` for a document by display name.
fn pc_document(engine: &Engine, library_id: &str, display_name: &str) -> (String, String, String) {
    let conn = Connection::open(engine.database_path()).unwrap();
    conn.query_row(
        "SELECT id, path_key, status FROM documents WHERE library_id = ?1 AND display_name = ?2",
        params![library_id, display_name],
        |row| {
            Ok((
                row.get::<_, String>(0)?,
                row.get::<_, String>(1)?,
                row.get::<_, String>(2)?,
            ))
        },
    )
    .unwrap()
}

#[derive(Debug, PartialEq, Eq)]
struct PcLibrarySnapshot {
    updated_at: String,
    revision: i64,
    sources: Vec<(String, String, String)>,
    documents: Vec<(String, String, String, String, String, String, i64)>,
    blocks: Vec<(i64, String, i64, String, String, String)>,
}

fn pc_library_snapshot(engine: &Engine, library_id: &str) -> PcLibrarySnapshot {
    let conn = Connection::open(engine.database_path()).unwrap();
    let (updated_at, revision) = conn
        .query_row(
            "SELECT updated_at, index_revision FROM libraries WHERE id = ?1",
            [library_id],
            |row| Ok((row.get::<_, String>(0)?, row.get::<_, i64>(1)?)),
        )
        .unwrap();
    let sources = {
        let mut statement = conn
            .prepare("SELECT id, kind, path FROM sources WHERE library_id = ?1 ORDER BY id")
            .unwrap();
        statement
            .query_map([library_id], |row| {
                Ok((
                    row.get::<_, String>(0)?,
                    row.get::<_, String>(1)?,
                    row.get::<_, String>(2)?,
                ))
            })
            .unwrap()
            .map(|row| row.unwrap())
            .collect()
    };
    let documents = {
        let mut statement = conn
            .prepare(
                "SELECT id, source_id, path_key, relative_path, display_name, status, block_count
                 FROM documents WHERE library_id = ?1 ORDER BY id",
            )
            .unwrap();
        statement
            .query_map([library_id], |row| {
                Ok((
                    row.get::<_, String>(0)?,
                    row.get::<_, String>(1)?,
                    row.get::<_, String>(2)?,
                    row.get::<_, String>(3)?,
                    row.get::<_, String>(4)?,
                    row.get::<_, String>(5)?,
                    row.get::<_, i64>(6)?,
                ))
            })
            .unwrap()
            .map(|row| row.unwrap())
            .collect()
    };
    let blocks = {
        let mut statement = conn
            .prepare(
                "SELECT b.id, b.document_id, b.ordinal, b.locator_label, b.raw_text, b.normalized_text
                 FROM blocks b JOIN documents d ON d.id = b.document_id
                 WHERE d.library_id = ?1 ORDER BY b.id",
            )
            .unwrap();
        statement
            .query_map([library_id], |row| {
                Ok((
                    row.get::<_, i64>(0)?,
                    row.get::<_, String>(1)?,
                    row.get::<_, i64>(2)?,
                    row.get::<_, String>(3)?,
                    row.get::<_, String>(4)?,
                    row.get::<_, String>(5)?,
                ))
            })
            .unwrap()
            .map(|row| row.unwrap())
            .collect()
    };
    PcLibrarySnapshot {
        updated_at,
        revision,
        sources,
        documents,
        blocks,
    }
}

#[test]
fn preview_for_destination_counts_addable_new_existing_and_zero_supported_states() {
    let data = TempDir::new().unwrap();
    let corpus = TempDir::new().unwrap();
    let alpha = corpus.path().join("Alpha Folder");
    write_file(&alpha.join("a.txt"), "signal alpha\n");
    write_file(&alpha.join("b.txt"), "signal beta\n");
    write_file(&alpha.join("notes.xyz"), "unsupported file type\n");
    let empty = corpus.path().join("Empty Folder");
    fs::create_dir_all(&empty).unwrap();
    let missing = corpus
        .path()
        .join("Missing Folder")
        .to_string_lossy()
        .to_string();
    let alpha_arg = alpha.to_string_lossy().to_string();
    let empty_arg = empty.to_string_lossy().to_string();
    let engine = p0b_open_text_engine(data.path());

    let inputs = vec![alpha_arg.clone(), empty_arg.clone(), missing.clone()];
    let preview = engine
        .preview_sources_for_destination(&inputs, true, None)
        .unwrap();

    // Old preview fields keep their meaning: three inputs, two valid.
    assert_eq!(preview.items.len(), 3);
    assert_eq!(preview.valid_count, 2);
    assert_eq!(preview.total_supported, 2);
    assert_eq!(preview.total_unsupported, 1);
    assert_eq!(preview.items[0].supported_count, 2);
    assert_eq!(preview.items[0].unsupported_count, 1);

    // A valid folder with zero supported documents is valid and would add a
    // source, but contributes no discoverable documents.
    assert_eq!(preview.items[1].supported_count, 0);
    assert_eq!(preview.items[1].unsupported_count, 0);
    assert!(preview.items[1].error.is_none());

    // An invalid path is an error item and never a valid/addable source.
    assert!(preview.items[2].error.is_some());

    assert_eq!(preview.addable_count, 2, "alpha folder + empty folder");
    assert_eq!(
        preview.new_document_count, 3,
        "a.txt, b.txt and the unsupported file add_sources would insert"
    );
    assert_eq!(preview.existing_document_count, 0);
    assert_eq!(preview.overlap_document_count, 0);
    assert!(preview.overlaps.is_empty());

    assert_eq!(preview.skipped.len(), 1);
    assert_eq!(preview.skipped[0].input, missing);
    assert_eq!(
        preview.skipped[0].reason,
        preview.items[2].error.clone().unwrap()
    );

    // The legacy wrapper previews a new-library destination and returns the
    // identical response for the same inputs.
    let legacy = engine.preview_sources(&inputs, true);
    assert_eq!(
        serde_json::to_value(&legacy).unwrap(),
        serde_json::to_value(&preview).unwrap()
    );

    // Preview is read-only: nothing was created by either call.
    assert!(engine.list_libraries().unwrap().is_empty());
    assert_eq!(immutable_counts(&engine).documents, 0);
}

#[test]
fn preview_for_existing_destination_counts_registered_duplicates_and_existing_documents() {
    let data = TempDir::new().unwrap();
    let corpus = TempDir::new().unwrap();
    let raw_dest_folder = corpus.path().join("Dest Folder");
    write_file(&raw_dest_folder.join("a.txt"), "alpha content\n");
    write_file(&raw_dest_folder.join("b.txt"), "beta content\n");
    let raw_other_folder = corpus.path().join("Other Folder");
    write_file(&raw_other_folder.join("c.txt"), "gamma content\n");
    let dest_folder = dunce::canonicalize(&raw_dest_folder).unwrap();
    let other_folder = dunce::canonicalize(&raw_other_folder).unwrap();
    let dest_arg = dest_folder.to_string_lossy().to_string();
    let a_arg = dest_folder.join("a.txt").to_string_lossy().to_string();
    let c_arg = other_folder.join("c.txt").to_string_lossy().to_string();
    let missing = corpus
        .path()
        .join("Missing Folder")
        .to_string_lossy()
        .to_string();

    let engine = p0b_open_text_engine(data.path());
    // Library A is created from the direct a.txt file only, so the folder is
    // not a registered source but a.txt is already a known document.
    let a_id = pc_add_library(&engine, "Destination A", &[a_arg.clone()], false);

    let inputs = vec![
        dest_arg.clone(),
        dest_arg.clone(), // duplicate resolved source within the selection
        a_arg.clone(),    // already a registered source in the destination
        c_arg.clone(),
        c_arg.clone(), // duplicate resolved source within the selection
        missing.clone(),
    ];
    let preview = engine
        .preview_sources_for_destination(&inputs, true, Some(&a_id))
        .unwrap();

    assert_eq!(preview.valid_count, 5);
    assert_eq!(preview.addable_count, 2, "Dest Folder + first c.txt source");
    assert_eq!(preview.new_document_count, 2, "b.txt + c.txt would be added");
    assert_eq!(
        preview.existing_document_count, 1,
        "a.txt is already known in the destination"
    );
    assert_eq!(preview.overlap_document_count, 0);
    assert!(preview.overlaps.is_empty());

    assert_eq!(preview.skipped.len(), 4);
    assert_eq!(preview.skipped[0].input, dest_arg);
    assert!(preview.skipped[0].reason.contains("duplicates another path"));
    assert_eq!(preview.skipped[1].input, a_arg);
    assert!(preview.skipped[1].reason.contains("already in the library"));
    assert_eq!(preview.skipped[2].input, c_arg);
    assert!(preview.skipped[2].reason.contains("duplicates another path"));
    assert_eq!(preview.skipped[3].input, missing);
    assert_eq!(
        preview.skipped[3].reason,
        preview.items[5].error.clone().unwrap()
    );

    // Previewing the same selection for a NEW library compares against every
    // existing library: nothing is "already registered" or "existing in the
    // destination", and a.txt is reported as an overlap with library A.
    let new_preview = engine
        .preview_sources_for_destination(&inputs, true, None)
        .unwrap();
    assert_eq!(new_preview.addable_count, 3, "folder + direct a.txt + c.txt");
    assert_eq!(new_preview.new_document_count, 3, "a.txt, b.txt, c.txt once");
    assert_eq!(new_preview.existing_document_count, 0);
    let (a_doc_id, _, _) = pc_document(&engine, &a_id, "a.txt");
    assert_eq!(new_preview.overlap_document_count, 1);
    let overlap = &new_preview.overlaps[0];
    assert_eq!(overlap.input, dest_arg);
    assert_eq!(overlap.resolved_path, dest_arg);
    assert_eq!(overlap.display_name, "a.txt");
    assert_eq!(overlap.library_id, a_id);
    assert_eq!(overlap.document_id, a_doc_id);
    assert_eq!(overlap.status, DocumentStatus::Pending);
}

#[test]
fn preview_counts_overlapping_sources_once_and_excludes_destination_documents() {
    let data = TempDir::new().unwrap();
    let corpus = TempDir::new().unwrap();
    let pair = corpus.path().join("Pair Folder");
    write_file(&pair.join("a.txt"), "pair alpha\n");
    write_file(&pair.join("b.txt"), "pair beta\n");
    let pair_arg = pair.to_string_lossy().to_string();
    let b_arg = pair.join("b.txt").to_string_lossy().to_string();
    let a_arg = pair.join("a.txt").to_string_lossy().to_string();
    let engine = p0b_open_text_engine(data.path());
    let library_id = pc_add_library(&engine, "Pair Library", &[b_arg.clone()], false);
    let (b_doc_id, _, _) = pc_document(&engine, &library_id, "b.txt");

    // The folder and the direct a.txt are two distinct addable sources whose
    // scans both contain a.txt; the document is counted once. b.txt is already
    // known in the destination, so it is existing rather than new.
    let preview = engine
        .preview_sources_for_destination(&[pair_arg.clone(), a_arg.clone()], true, Some(&library_id))
        .unwrap();
    assert_eq!(preview.addable_count, 2);
    assert_eq!(preview.new_document_count, 1, "only a.txt is new");
    assert_eq!(preview.existing_document_count, 1, "b.txt exists in the destination");
    assert_eq!(preview.overlap_document_count, 0);
    assert!(preview.overlaps.is_empty());
    assert!(preview.skipped.is_empty());

    // For a NEW library both sources are still addable, both distinct
    // documents are new (a.txt once), and the existing b.txt in the other
    // library is a single overlap even though a.txt appears in both sources.
    let new_preview = engine
        .preview_sources_for_destination(&[pair_arg, a_arg], true, None)
        .unwrap();
    assert_eq!(new_preview.addable_count, 2);
    assert_eq!(new_preview.new_document_count, 2);
    assert_eq!(new_preview.existing_document_count, 0);
    assert_eq!(new_preview.overlap_document_count, 1);
    assert_eq!(new_preview.overlaps[0].library_id, library_id);
    assert_eq!(new_preview.overlaps[0].document_id, b_doc_id);
    assert_eq!(new_preview.overlaps[0].display_name, "b.txt");
}

#[test]
fn preview_overlaps_detect_folder_and_direct_file_ownership_without_mutating_libraries() {
    let data = TempDir::new().unwrap();
    let corpus = TempDir::new().unwrap();
    let raw_mix = corpus.path().join("Mix Folder");
    let shared_contents = "signal shared one\n\nsignal shared two\n";
    let local_contents = "signal local one\n";
    let unrelated_contents = "nothing shared here\n";
    write_file(&raw_mix.join("shared.txt"), shared_contents);
    write_file(&raw_mix.join("local.txt"), local_contents);
    write_file(&raw_mix.join("unrelated.txt"), unrelated_contents);
    let raw_other = corpus.path().join("Other Folder");
    write_file(&raw_other.join("c.txt"), "other library content\n");
    let mix = dunce::canonicalize(&raw_mix).unwrap();
    let other = dunce::canonicalize(&raw_other).unwrap();

    let mix_arg = mix.to_string_lossy().to_string();
    let shared_arg = mix.join("shared.txt").to_string_lossy().to_string();
    let other_arg = other.to_string_lossy().to_string();
    let engine = p0b_open_text_engine(data.path());

    // A owns shared.txt directly (file source); B owns it through a folder
    // source; C is an unrelated destination library.
    let a_id = pc_add_library(&engine, "Library A", &[shared_arg.clone()], false);
    refresh(&engine, &a_id);
    let b_id = pc_add_library(&engine, "Library B", &[mix_arg.clone()], true);
    refresh(&engine, &b_id);
    let c_id = pc_add_library(&engine, "Library C", &[other_arg], true);
    refresh(&engine, &c_id);

    let (a_shared_id, a_shared_key, a_status) = pc_document(&engine, &a_id, "shared.txt");
    let (b_shared_id, b_shared_key, _) = pc_document(&engine, &b_id, "shared.txt");
    let (b_local_id, _, _) = pc_document(&engine, &b_id, "local.txt");
    let (b_unrelated_id, _, _) = pc_document(&engine, &b_id, "unrelated.txt");
    assert_eq!(a_shared_key, b_shared_key, "same resolved document path key");
    assert_eq!(a_status, "indexed");

    let a_before = pc_library_snapshot(&engine, &a_id);
    let b_before = pc_library_snapshot(&engine, &b_id);
    let c_before = pc_library_snapshot(&engine, &c_id);
    let contents_before = (
        fs::read_to_string(mix.join("shared.txt")).unwrap(),
        fs::read_to_string(mix.join("local.txt")).unwrap(),
        fs::read_to_string(mix.join("unrelated.txt")).unwrap(),
    );

    // Direct-file preview for unrelated destination C detects the file already
    // owned by A as a direct source and by B through the folder source.
    let preview = engine
        .preview_sources_for_destination(&[shared_arg.clone()], false, Some(&c_id))
        .unwrap();
    assert_eq!(preview.addable_count, 1);
    assert_eq!(preview.new_document_count, 1);
    assert_eq!(preview.existing_document_count, 0);
    assert_eq!(preview.overlap_document_count, 2);
    assert_eq!(preview.overlaps.len(), 2);
    let mut found: Vec<(String, String)> = preview
        .overlaps
        .iter()
        .map(|overlap| (overlap.library_id.clone(), overlap.document_id.clone()))
        .collect();
    found.sort();
    let mut expected = vec![
        (a_id.clone(), a_shared_id.clone()),
        (b_id.clone(), b_shared_id.clone()),
    ];
    expected.sort();
    assert_eq!(found, expected);
    for overlap in &preview.overlaps {
        assert_eq!(overlap.input, shared_arg);
        assert_eq!(overlap.resolved_path, shared_arg);
        assert_eq!(overlap.display_name, "shared.txt");
        assert_eq!(overlap.status, DocumentStatus::Indexed);
    }

    // Folder preview for destination A: shared.txt is already known there
    // (existing, excluded from overlaps); local.txt and unrelated.txt would be
    // added and both are already owned by B through its folder.
    let folder_preview = engine
        .preview_sources_for_destination(&[mix_arg.clone()], true, Some(&a_id))
        .unwrap();
    assert_eq!(folder_preview.addable_count, 1);
    assert_eq!(folder_preview.new_document_count, 2);
    assert_eq!(folder_preview.existing_document_count, 1);
    assert_eq!(folder_preview.overlap_document_count, 2);
    let mut found: Vec<(String, String)> = folder_preview
        .overlaps
        .iter()
        .map(|overlap| (overlap.library_id.clone(), overlap.document_id.clone()))
        .collect();
    found.sort();
    let mut expected = vec![
        (b_id.clone(), b_local_id.clone()),
        (b_id.clone(), b_unrelated_id.clone()),
    ];
    expected.sort();
    assert_eq!(found, expected);
    for overlap in &folder_preview.overlaps {
        assert_eq!(overlap.input, mix_arg);
        assert_eq!(overlap.resolved_path, mix_arg);
        assert_eq!(overlap.library_id, b_id);
        assert_eq!(overlap.status, DocumentStatus::Indexed);
        assert!(overlap.display_name == "local.txt" || overlap.display_name == "unrelated.txt");
        assert_ne!(overlap.display_name, "shared.txt");
    }
    assert!(folder_preview.overlaps.iter().all(|overlap| overlap.library_id != a_id));

    // Reverse direction: direct shared.txt preview for destination B. The
    // file source is not registered there (only the folder source is), but the
    // document is already known in B, so nothing would be added and A's copy
    // is excluded from overlap warnings.
    let reverse = engine
        .preview_sources_for_destination(&[shared_arg.clone()], false, Some(&b_id))
        .unwrap();
    assert_eq!(reverse.addable_count, 1);
    assert_eq!(reverse.new_document_count, 0);
    assert_eq!(reverse.existing_document_count, 1);
    assert_eq!(reverse.overlap_document_count, 0);
    assert!(reverse.overlaps.is_empty());

    // No preview mutated any library or opened/rewrote any source file.
    assert_eq!(pc_library_snapshot(&engine, &a_id), a_before);
    assert_eq!(pc_library_snapshot(&engine, &b_id), b_before);
    assert_eq!(pc_library_snapshot(&engine, &c_id), c_before);
    assert_eq!(
        (
            fs::read_to_string(mix.join("shared.txt")).unwrap(),
            fs::read_to_string(mix.join("local.txt")).unwrap(),
            fs::read_to_string(mix.join("unrelated.txt")).unwrap(),
        ),
        contents_before
    );
}

#[test]
fn preview_for_missing_destination_is_not_found_and_writes_nothing() {
    let data = TempDir::new().unwrap();
    let corpus = TempDir::new().unwrap();
    let folder = corpus.path().join("Folder");
    write_file(&folder.join("a.txt"), "alpha\n");
    let engine = p0b_open_text_engine(data.path());
    let a_id = pc_add_library(&engine, "Library A", &[folder.to_string_lossy().to_string()], true);
    refresh(&engine, &a_id);
    let before = pc_library_snapshot(&engine, &a_id);
    let counts_before = immutable_counts(&engine);

    let error = engine
        .preview_sources_for_destination(
            &[folder.to_string_lossy().to_string()],
            true,
            Some("00000000-0000-0000-0000-000000000000"),
        )
        .unwrap_err();
    assert!(matches!(error, cluedocs_core::ClueDocsError::NotFound));

    // The supplied destination is never substituted with an existing library.
    assert_eq!(pc_library_snapshot(&engine, &a_id), before);
    assert_eq!(immutable_counts(&engine), counts_before);
    assert_eq!(pc_setting(&engine, "last_active_library_id").as_deref(), Some(a_id.as_str()));
}

#[test]
fn creating_library_preserves_other_library_and_existing_destination_add_keeps_active_workspace() {
    let data = TempDir::new().unwrap();
    let corpus = TempDir::new().unwrap();
    let folder_a = corpus.path().join("Source A");
    write_file(&folder_a.join("a1.txt"), "signal from a one\n\nshared line\n");
    write_file(&folder_a.join("a2.txt"), "signal from a two\n");
    let folder_b = corpus.path().join("Source B");
    write_file(&folder_b.join("b1.txt"), "signal from b one\n");
    write_file(&folder_b.join("b2.txt"), "quiet b two\n");
    let extra_a = corpus.path().join("A Extra");
    write_file(&extra_a.join("extra.txt"), "signal extra a\n");
    let folder_a_arg = folder_a.to_string_lossy().to_string();
    let folder_b_arg = folder_b.to_string_lossy().to_string();
    let extra_file_arg = extra_a.join("extra.txt").to_string_lossy().to_string();
    let engine = p0b_open_text_engine(data.path());

    // Existing library A with an indexed saved search, active.
    let a_id = pc_add_library(&engine, "Library A", &[folder_a_arg.clone()], true);
    let a_summary = refresh(&engine, &a_id);
    assert_eq!(a_summary.indexed, 2);
    let run_a = search(
        &engine,
        None,
        &a_id,
        "signal",
        SearchMode::Exact,
        false,
        SearchTarget::Global,
    );
    let inv_a = run_a.investigation.id.clone();
    engine.set_active_investigation(Some(&inv_a)).unwrap();
    assert_eq!(pc_setting(&engine, "last_active_library_id").as_deref(), Some(a_id.as_str()));
    assert_eq!(pc_setting(&engine, "last_active_investigation_id").as_deref(), Some(inv_a.as_str()));

    let a_before = pc_library_snapshot(&engine, &a_id);
    let a_ids_before = p0b_document_ids_by_relative_path(&engine, &a_id);
    let inv_a_before = serde_json::to_value(engine.get_investigation(&inv_a).unwrap()).unwrap();
    let inv_a_rows_before = p0b_stage_rows(&engine, &inv_a);

    // Previewing B as a new library: two new documents, no overlaps with A.
    let b_preview = engine
        .preview_sources_for_destination(&[folder_b_arg.clone()], true, None)
        .unwrap();
    assert_eq!(b_preview.addable_count, 1);
    assert_eq!(b_preview.new_document_count, 2);
    assert_eq!(b_preview.existing_document_count, 0);
    assert_eq!(b_preview.overlap_document_count, 0);
    assert!(b_preview.overlaps.is_empty());
    let counts_before_b = immutable_counts(&engine);

    // Creating B selects B, clears the previous active-investigation pointer,
    // and leaves A's sources/documents/IDs/revision/blocks and saved search
    // byte-for-byte unchanged.
    let added_b = engine
        .add_sources(None, Some("Library B"), &[folder_b_arg.clone()], true)
        .unwrap();
    let b_id = added_b.library.id.clone();
    assert_ne!(b_id, a_id);
    assert_eq!(added_b.library.name, "Library B");
    assert_eq!(added_b.added_sources.len(), 1);
    assert_eq!(added_b.total_added_documents, 2);
    assert_eq!(pc_library_snapshot(&engine, &a_id), a_before);
    assert_eq!(p0b_document_ids_by_relative_path(&engine, &a_id), a_ids_before);
    assert_eq!(
        serde_json::to_value(engine.get_investigation(&inv_a).unwrap()).unwrap(),
        inv_a_before
    );
    assert_eq!(p0b_stage_rows(&engine, &inv_a), inv_a_rows_before);

    let bootstrap = engine.bootstrap().unwrap();
    assert_eq!(bootstrap.active_library.as_ref().unwrap().library.id, b_id);
    assert!(bootstrap.active_investigation.is_none());
    assert_eq!(pc_setting(&engine, "last_active_library_id").as_deref(), Some(b_id.as_str()));
    assert_eq!(pc_setting(&engine, "last_active_investigation_id"), None);
    assert_eq!(immutable_counts(&engine).blocks, counts_before_b.blocks);
    assert_eq!(
        immutable_counts(&engine).documents,
        counts_before_b.documents + 2
    );

    // Previewing the now-existing destination B reports the registered source
    // as skipped and its two documents as existing, not new.
    let b_again = engine
        .preview_sources_for_destination(&[folder_b_arg.clone()], true, Some(&b_id))
        .unwrap();
    assert_eq!(b_again.addable_count, 0);
    assert_eq!(b_again.new_document_count, 0);
    assert_eq!(b_again.existing_document_count, 2);
    assert_eq!(b_again.overlap_document_count, 0);
    assert_eq!(b_again.skipped.len(), 1);
    assert!(b_again.skipped[0].reason.contains("already in the library"));

    // Make B the active workspace with its own active investigation.
    let b_summary = refresh(&engine, &b_id);
    assert_eq!(b_summary.indexed, 2);
    let run_b = search(
        &engine,
        None,
        &b_id,
        "signal",
        SearchMode::Exact,
        false,
        SearchTarget::Global,
    );
    assert_eq!(run_b.stage_result.matched_document_count, 1);
    let inv_b = run_b.investigation.id.clone();
    engine.set_active_investigation(Some(&inv_b)).unwrap();
    assert_eq!(pc_setting(&engine, "last_active_library_id").as_deref(), Some(b_id.as_str()));
    assert_eq!(pc_setting(&engine, "last_active_investigation_id").as_deref(), Some(inv_b.as_str()));
    let b_before_add = pc_library_snapshot(&engine, &b_id);
    let inv_b_before = serde_json::to_value(engine.get_investigation(&inv_b).unwrap()).unwrap();

    // Adding to an EXISTING library A must not switch the selected library or
    // clear the active investigation, and must not touch B's saved workspace.
    let added_to_a = engine
        .add_sources(Some(&a_id), None, &[extra_file_arg], false)
        .unwrap();
    assert_eq!(added_to_a.library.id, a_id);
    assert_eq!(added_to_a.added_sources.len(), 1);
    assert_eq!(added_to_a.total_added_documents, 1);
    assert_eq!(pc_setting(&engine, "last_active_library_id").as_deref(), Some(b_id.as_str()));
    assert_eq!(pc_setting(&engine, "last_active_investigation_id").as_deref(), Some(inv_b.as_str()));
    let bootstrap = engine.bootstrap().unwrap();
    assert_eq!(bootstrap.active_library.as_ref().unwrap().library.id, b_id);
    assert_eq!(
        bootstrap.active_investigation.as_ref().unwrap().id,
        inv_b
    );
    assert_eq!(pc_library_snapshot(&engine, &b_id), b_before_add);
    assert_eq!(
        serde_json::to_value(engine.get_investigation(&inv_b).unwrap()).unwrap(),
        inv_b_before
    );

    // A kept all of its earlier sources/documents/IDs/revision/blocks and its
    // saved search; only the new source and document were appended to A.
    let a_after = pc_library_snapshot(&engine, &a_id);
    for source in &a_before.sources {
        assert!(a_after.sources.contains(source));
    }
    for document in &a_before.documents {
        assert!(a_after.documents.contains(document));
    }
    assert_eq!(a_after.revision, a_before.revision);
    assert_eq!(a_after.blocks, a_before.blocks);
    assert_eq!(
        serde_json::to_value(engine.get_investigation(&inv_a).unwrap()).unwrap(),
        inv_a_before
    );
    assert_eq!(p0b_stage_rows(&engine, &inv_a), inv_a_rows_before);
    assert_eq!(a_after.sources.len(), a_before.sources.len() + 1);
    assert_eq!(a_after.documents.len(), a_before.documents.len() + 1);
    for (relative_path, document_id) in &a_ids_before {
        assert_eq!(
            p0b_document_ids_by_relative_path(&engine, &a_id).get(relative_path),
            Some(document_id)
        );
    }
}

// ---------------------------------------------------------------------------
// Phase D1 (W1): schema v3, ownership migration, physical file identity.
// All fixtures below are synthetic TempDir data created by the test itself.
// ---------------------------------------------------------------------------

const PD_LEGACY_V1_SCHEMA: &str = r#"
CREATE TABLE settings (
    key TEXT PRIMARY KEY,
    value TEXT NOT NULL
);
CREATE TABLE libraries (
    id TEXT PRIMARY KEY,
    name TEXT NOT NULL,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    index_revision INTEGER NOT NULL DEFAULT 0
);
CREATE TABLE sources (
    id TEXT PRIMARY KEY,
    library_id TEXT NOT NULL REFERENCES libraries(id) ON DELETE CASCADE,
    kind TEXT NOT NULL,
    path TEXT NOT NULL,
    path_key TEXT NOT NULL,
    display_name TEXT NOT NULL,
    include_subfolders INTEGER NOT NULL DEFAULT 1,
    is_network INTEGER NOT NULL DEFAULT 0,
    last_status TEXT NOT NULL DEFAULT 'available',
    last_checked_at TEXT,
    last_error TEXT,
    created_at TEXT NOT NULL,
    UNIQUE(library_id, path_key)
);
CREATE TABLE documents (
    id TEXT PRIMARY KEY,
    library_id TEXT NOT NULL REFERENCES libraries(id) ON DELETE CASCADE,
    source_id TEXT NOT NULL REFERENCES sources(id) ON DELETE CASCADE,
    path TEXT NOT NULL,
    path_key TEXT NOT NULL,
    relative_path TEXT NOT NULL,
    display_name TEXT NOT NULL,
    format TEXT,
    extension TEXT NOT NULL DEFAULT '',
    size_bytes INTEGER NOT NULL DEFAULT 0,
    modified_ns INTEGER NOT NULL DEFAULT 0,
    status TEXT NOT NULL,
    status_detail TEXT,
    page_count INTEGER,
    block_count INTEGER NOT NULL DEFAULT 0,
    text_chars INTEGER NOT NULL DEFAULT 0,
    extractor_version INTEGER NOT NULL DEFAULT 0,
    extracted_at TEXT,
    indexed_at TEXT,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    UNIQUE(library_id, path_key)
);
CREATE INDEX idx_documents_library_status ON documents(library_id, status);
CREATE INDEX idx_documents_source ON documents(source_id);
CREATE TABLE blocks (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    document_id TEXT NOT NULL REFERENCES documents(id) ON DELETE CASCADE,
    ordinal INTEGER NOT NULL,
    locator_kind TEXT NOT NULL,
    locator_json TEXT NOT NULL,
    locator_label TEXT NOT NULL,
    page_number INTEGER,
    paragraph_number INTEGER,
    table_number INTEGER,
    row_number INTEGER,
    cell_number INTEGER,
    start_line INTEGER,
    end_line INTEGER,
    heading TEXT,
    raw_text TEXT NOT NULL,
    normalized_text TEXT NOT NULL,
    char_count INTEGER NOT NULL,
    UNIQUE(document_id, ordinal)
);
CREATE INDEX idx_blocks_document ON blocks(document_id, ordinal);
CREATE TABLE investigations (
    id TEXT PRIMARY KEY,
    library_id TEXT NOT NULL REFERENCES libraries(id) ON DELETE CASCADE,
    name TEXT NOT NULL,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    refresh_note TEXT
);
CREATE TABLE stages (
    id TEXT PRIMARY KEY,
    investigation_id TEXT NOT NULL REFERENCES investigations(id) ON DELETE CASCADE,
    position INTEGER NOT NULL,
    query TEXT NOT NULL,
    mode TEXT NOT NULL,
    match_case INTEGER NOT NULL,
    scope_kind TEXT NOT NULL,
    scope_previous_stage_id TEXT,
    scope_document_ids_json TEXT NOT NULL,
    scope_document_count INTEGER NOT NULL,
    timestamp TEXT NOT NULL,
    matched_document_ids_json TEXT NOT NULL,
    matched_document_count INTEGER NOT NULL,
    matched_location_count INTEGER NOT NULL,
    total_occurrences INTEGER NOT NULL,
    removed_document_count INTEGER NOT NULL,
    format_breakdown_json TEXT NOT NULL,
    library_index_revision INTEGER NOT NULL,
    UNIQUE(investigation_id, position)
);
CREATE INDEX idx_stages_investigation ON stages(investigation_id, position);
CREATE TABLE undo_stack (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    investigation_id TEXT NOT NULL REFERENCES investigations(id) ON DELETE CASCADE,
    before_json TEXT NOT NULL,
    created_at TEXT NOT NULL
);
CREATE INDEX idx_undo_investigation ON undo_stack(investigation_id, id);
"#;

#[derive(Debug, Clone)]
struct PdColumn {
    name: String,
    notnull: i64,
    dflt_value: Option<String>,
}

fn pd_table_info(conn: &Connection, table: &str) -> Vec<PdColumn> {
    let mut statement = conn
        .prepare(&format!("PRAGMA table_info({table})"))
        .unwrap();
    statement
        .query_map([], |row| {
            Ok(PdColumn {
                name: row.get(1)?,
                notnull: row.get(3)?,
                dflt_value: row.get(4)?,
            })
        })
        .unwrap()
        .map(|row| row.unwrap())
        .collect()
}

/// Opens a fresh raw connection with enforcement on, for direct assertions.
fn pd_open(db_path: &Path) -> Connection {
    let conn = Connection::open(db_path).unwrap();
    conn.execute_batch("PRAGMA foreign_keys = ON;").unwrap();
    conn
}

fn pd_legacy_database_path(data_dir: &Path) -> PathBuf {
    data_dir.join("cluedocs.sqlite3")
}

fn pd_create_legacy_database(data_dir: &Path, version: i64) {
    fs::create_dir_all(data_dir).unwrap();
    let conn = Connection::open(pd_legacy_database_path(data_dir)).unwrap();
    conn.execute_batch("PRAGMA journal_mode = WAL; PRAGMA foreign_keys = OFF;")
        .unwrap();
    conn.execute_batch(PD_LEGACY_V1_SCHEMA).unwrap();
    if version >= 2 {
        conn.execute_batch("ALTER TABLE investigations ADD COLUMN active_stage_id TEXT;")
            .unwrap();
    }
    conn.execute_batch(&format!("PRAGMA user_version = {version};"))
        .unwrap();
}

/// Rebuilds an exact v1 or v2 database (old table shapes, old columns only)
/// from a current engine index. Rows are copied verbatim; nothing is re-extracted.
fn pd_copy_v3_index_to_legacy(source: &Engine, dest_dir: &Path, version: i64) {
    let source_path = source.database_path().to_path_buf();
    {
        let conn = Connection::open(&source_path).unwrap();
        let _: (i64, i64, i64) = conn
            .query_row("PRAGMA wal_checkpoint(TRUNCATE)", [], |row| {
                Ok((row.get(0)?, row.get(1)?, row.get(2)?))
            })
            .unwrap();
    }
    pd_create_legacy_database(dest_dir, version);
    let conn = Connection::open(pd_legacy_database_path(dest_dir)).unwrap();
    conn.execute_batch("PRAGMA foreign_keys = OFF;").unwrap();
    conn.execute(
        "ATTACH DATABASE ?1 AS src",
        params![source_path.to_string_lossy().to_string()],
    )
    .unwrap();
    conn.execute_batch(
        r#"
        INSERT INTO settings(key, value) SELECT key, value FROM src.settings;
        INSERT INTO libraries(id, name, created_at, updated_at, index_revision)
            SELECT id, name, created_at, updated_at, index_revision FROM src.libraries;
        INSERT INTO sources(id, library_id, kind, path, path_key, display_name,
                include_subfolders, is_network, last_status, last_checked_at, last_error, created_at)
            SELECT id, library_id, kind, path, path_key, display_name,
                   include_subfolders, is_network, last_status, last_checked_at, last_error, created_at
            FROM src.sources;
        INSERT INTO documents(id, library_id, source_id, path, path_key, relative_path, display_name,
                format, extension, size_bytes, modified_ns, status, status_detail, page_count,
                block_count, text_chars, extractor_version, extracted_at, indexed_at, created_at, updated_at)
            SELECT id, library_id, source_id, path, path_key, relative_path, display_name,
                   format, extension, size_bytes, modified_ns, status, status_detail, page_count,
                   block_count, text_chars, extractor_version, extracted_at, indexed_at, created_at, updated_at
            FROM src.documents;
        INSERT INTO blocks(id, document_id, ordinal, locator_kind, locator_json, locator_label,
                page_number, paragraph_number, table_number, row_number, cell_number,
                start_line, end_line, heading, raw_text, normalized_text, char_count)
            SELECT id, document_id, ordinal, locator_kind, locator_json, locator_label,
                   page_number, paragraph_number, table_number, row_number, cell_number,
                   start_line, end_line, heading, raw_text, normalized_text, char_count
            FROM src.blocks;
        "#,
    )
    .unwrap();
    if version >= 2 {
        conn.execute_batch(
            "INSERT INTO investigations(id, library_id, name, created_at, updated_at, refresh_note, active_stage_id)
             SELECT id, library_id, name, created_at, updated_at, refresh_note, active_stage_id
             FROM src.investigations;",
        )
        .unwrap();
    } else {
        conn.execute_batch(
            "INSERT INTO investigations(id, library_id, name, created_at, updated_at, refresh_note)
             SELECT id, library_id, name, created_at, updated_at, refresh_note
             FROM src.investigations;",
        )
        .unwrap();
    }
    conn.execute_batch(
        r#"
        INSERT INTO stages(id, investigation_id, position, query, mode, match_case, scope_kind,
                scope_previous_stage_id, scope_document_ids_json, scope_document_count, timestamp,
                matched_document_ids_json, matched_document_count, matched_location_count,
                total_occurrences, removed_document_count, format_breakdown_json, library_index_revision)
            SELECT id, investigation_id, position, query, mode, match_case, scope_kind,
                   scope_previous_stage_id, scope_document_ids_json, scope_document_count, timestamp,
                   matched_document_ids_json, matched_document_count, matched_location_count,
                   total_occurrences, removed_document_count, format_breakdown_json, library_index_revision
            FROM src.stages;
        INSERT INTO undo_stack(id, investigation_id, before_json, created_at)
            SELECT id, investigation_id, before_json, created_at FROM src.undo_stack;
        "#,
    )
    .unwrap();
    conn.execute_batch("DETACH DATABASE src;").unwrap();
}

fn pd_rows(conn: &Connection, sql: &str) -> Vec<Vec<String>> {
    let mut statement = conn.prepare(sql).unwrap();
    let count = statement.column_count();
    statement
        .query_map([], move |row| {
            let mut values = Vec::with_capacity(count);
            for index in 0..count {
                let value: rusqlite::types::Value = row.get(index)?;
                values.push(format!("{value:?}"));
            }
            Ok(values)
        })
        .unwrap()
        .map(|row| row.unwrap())
        .collect()
}

/// Projection of every pre-v3 column and row. Two equal snapshots mean the
/// migration preserved IDs, vectors, parent links, undo JSON, active selection,
/// timestamps, statuses, blocks, settings, and library revisions.
#[derive(Debug, Clone, PartialEq, Eq)]
struct PdDbSnapshot {
    settings: Vec<Vec<String>>,
    libraries: Vec<Vec<String>>,
    sources: Vec<Vec<String>>,
    investigations: Vec<Vec<String>>,
    stages: Vec<Vec<String>>,
    documents: Vec<Vec<String>>,
    blocks: Vec<Vec<String>>,
    undo: Vec<Vec<String>>,
}

fn pd_snapshot(conn: &Connection) -> PdDbSnapshot {
    PdDbSnapshot {
        settings: pd_rows(conn, "SELECT key, value FROM settings ORDER BY key"),
        libraries: pd_rows(
            conn,
            "SELECT id, name, created_at, updated_at, index_revision FROM libraries ORDER BY id",
        ),
        sources: pd_rows(
            conn,
            "SELECT id, library_id, kind, path, path_key, display_name, include_subfolders,
                    is_network, last_status, last_checked_at, last_error, created_at
             FROM sources ORDER BY id",
        ),
        investigations: pd_rows(
            conn,
            "SELECT id, library_id, name, created_at, updated_at, refresh_note, active_stage_id
             FROM investigations ORDER BY id",
        ),
        stages: pd_rows(
            conn,
            "SELECT id, investigation_id, position, query, mode, match_case, scope_kind,
                    scope_previous_stage_id, scope_document_ids_json, scope_document_count,
                    timestamp, matched_document_ids_json, matched_document_count,
                    matched_location_count, total_occurrences, removed_document_count,
                    format_breakdown_json, library_index_revision
             FROM stages ORDER BY id",
        ),
        documents: pd_rows(
            conn,
            "SELECT id, library_id, source_id, path, path_key, relative_path, display_name,
                    format, extension, size_bytes, modified_ns, status, status_detail,
                    page_count, block_count, text_chars, extractor_version, extracted_at,
                    indexed_at, created_at, updated_at
             FROM documents ORDER BY id",
        ),
        blocks: pd_rows(
            conn,
            "SELECT id, document_id, ordinal, locator_kind, locator_json, locator_label,
                    page_number, paragraph_number, table_number, row_number, cell_number,
                    start_line, end_line, heading, raw_text, normalized_text, char_count
             FROM blocks ORDER BY id",
        ),
        undo: pd_rows(
            conn,
            "SELECT id, investigation_id, before_json, created_at FROM undo_stack ORDER BY id",
        ),
    }
}

fn pd_library_revision(conn: &Connection, library_id: &str) -> i64 {
    conn.query_row(
        "SELECT index_revision FROM libraries WHERE id = ?1",
        [library_id],
        |row| row.get(0),
    )
    .unwrap()
}

fn pd_stage_snapshot(conn: &Connection, stage_id: &str) -> (String, String, String) {
    conn.query_row(
        "SELECT scope_member_ids_json, scope_member_revisions_json, scope_document_state_digest
         FROM stages WHERE id = ?1",
        [stage_id],
        |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?)),
    )
    .unwrap()
}

/// Stage result without the newly generated investigation/stage IDs, for
/// comparing two fresh searches of the same fixture.
fn pd_stage_result_body(result: &StageResult) -> serde_json::Value {
    let mut value = serde_json::to_value(result).unwrap();
    if let Some(object) = value.as_object_mut() {
        object.remove("stageId");
        object.remove("investigationId");
    }
    value
}

fn pd_keys_by_name(engine: &Engine) -> BTreeMap<String, Option<String>> {
    let conn = Connection::open(engine.database_path()).unwrap();
    let mut statement = conn
        .prepare("SELECT display_name, physical_file_key FROM documents ORDER BY display_name")
        .unwrap();
    statement
        .query_map([], |row| {
            Ok((row.get::<_, String>(0)?, row.get::<_, Option<String>>(1)?))
        })
        .unwrap()
        .map(|row| row.unwrap())
        .collect()
}

/// `(status, extracted_at, indexed_at, block_count, text_chars, extractor_version)`.
fn pd_document_state(
    engine: &Engine,
    display_name: &str,
) -> (String, Option<String>, Option<String>, i64, i64, i64) {
    let conn = Connection::open(engine.database_path()).unwrap();
    conn.query_row(
        "SELECT status, extracted_at, indexed_at, block_count, text_chars, extractor_version
         FROM documents WHERE display_name = ?1",
        [display_name],
        |row| {
            Ok((
                row.get(0)?,
                row.get(1)?,
                row.get(2)?,
                row.get(3)?,
                row.get(4)?,
                row.get(5)?,
            ))
        },
    )
    .unwrap()
}

fn pd_block_rows(engine: &Engine, display_name: &str) -> Vec<Vec<String>> {
    let conn = Connection::open(engine.database_path()).unwrap();
    let mut statement = conn
        .prepare(
            "SELECT b.id, b.ordinal, b.raw_text FROM blocks b
             JOIN documents d ON d.id = b.document_id
             WHERE d.display_name = ?1 ORDER BY b.id",
        )
        .unwrap();
    statement
        .query_map([display_name], |row| {
            Ok(vec![
                format!("{:?}", row.get::<_, i64>(0)?),
                format!("{:?}", row.get::<_, i64>(1)?),
                format!("{:?}", row.get::<_, String>(2)?),
            ])
        })
        .unwrap()
        .map(|row| row.unwrap())
        .collect()
}

struct PdTreeFixture {
    data: TempDir,
    _corpus: TempDir,
    engine: Engine,
    library_id: String,
    investigation_id: String,
    root_stage_id: String,
    child_stage_id: String,
}

/// One library with an indexed root search, a narrowed child, and one undo
/// snapshot produced by editing the child.
fn pd_build_tree_fixture() -> PdTreeFixture {
    let data = TempDir::new().unwrap();
    let corpus = TempDir::new().unwrap();
    let folder = corpus.path().join("Migration Lab");
    write_file(&folder.join("a.txt"), "signal alpha one\n\ninvitation alpha two\n");
    write_file(&folder.join("b.txt"), "signal beta one\n\nsignal beta two\n");
    write_file(&folder.join("c.txt"), "invitation gamma only\n");
    let engine = p0b_open_text_engine(data.path());
    let added = engine
        .add_sources(
            None,
            Some("Migration Library"),
            &[folder.to_string_lossy().to_string()],
            true,
        )
        .unwrap();
    let library_id = added.library.id.clone();
    let summary = refresh(&engine, &library_id);
    assert_eq!(summary.indexed, 3);

    let root = search(
        &engine,
        None,
        &library_id,
        "signal",
        SearchMode::Exact,
        false,
        SearchTarget::Global,
    );
    let investigation_id = root.investigation.id.clone();
    let root_stage_id = root.active_stage_id.clone();
    assert_eq!(root.stage_result.matched_document_count, 2);
    let child = search(
        &engine,
        Some(&investigation_id),
        &library_id,
        "invitation",
        SearchMode::Exact,
        false,
        SearchTarget::Narrow {
            after_stage_id: root_stage_id.clone(),
        },
    );
    let child_stage_id = child.active_stage_id.clone();
    assert_eq!(child.stage_result.matched_document_count, 1);
    assert_eq!(child.stage_result.scope_document_count, 2);
    // Editing the child stores a legacy undo snapshot of the previous stages.
    let edited = search(
        &engine,
        Some(&investigation_id),
        &library_id,
        "signal",
        SearchMode::Exact,
        false,
        SearchTarget::Edit {
            stage_id: child_stage_id.clone(),
        },
    );
    assert!(edited.undo_available, "editing stores undo history");
    assert_eq!(edited.active_stage_id, child_stage_id);
    assert_eq!(undo_row_count(&engine, &investigation_id), 1);

    PdTreeFixture {
        data,
        _corpus: corpus,
        engine,
        library_id,
        investigation_id,
        root_stage_id,
        child_stage_id,
    }
}

#[test]
fn fresh_install_creates_v3_schema_and_starts_empty() {
    let data = TempDir::new().unwrap();
    let engine = p0b_open_text_engine(data.path());
    let bootstrap = engine.bootstrap().unwrap();
    assert_eq!(bootstrap.libraries.len(), 0);
    assert_eq!(bootstrap.investigations.len(), 0);
    assert!(bootstrap.active_library.is_none());
    assert!(bootstrap.active_investigation.is_none());

    let conn = pd_open(engine.database_path());
    let version: i64 = conn
        .query_row("PRAGMA user_version", [], |row| row.get(0))
        .unwrap();
    assert_eq!(version, 3);

    let investigations = pd_table_info(&conn, "investigations");
    let library_id = investigations
        .iter()
        .find(|column| column.name == "library_id")
        .expect("investigations.library_id");
    assert_eq!(library_id.notnull, 0, "single-library owner becomes optional");
    let owner_kind = investigations
        .iter()
        .find(|column| column.name == "owner_kind")
        .expect("investigations.owner_kind");
    assert_eq!(owner_kind.notnull, 1);
    assert!(owner_kind.dflt_value.is_none(), "owner_kind has no default");

    let stages = pd_table_info(&conn, "stages");
    for (name, default) in [
        ("scope_member_ids_json", "'[]'"),
        ("scope_member_revisions_json", "'[]'"),
        ("scope_document_state_digest", "''"),
    ] {
        let column = stages
            .iter()
            .find(|column| column.name == name)
            .unwrap_or_else(|| panic!("missing stages.{name}"));
        assert_eq!(column.notnull, 1, "{name} must be NOT NULL");
        assert_eq!(column.dflt_value.as_deref(), Some(default));
    }
    let documents = pd_table_info(&conn, "documents");
    let physical = documents
        .iter()
        .find(|column| column.name == "physical_file_key")
        .expect("documents.physical_file_key");
    assert_eq!(physical.notnull, 0);
    assert!(physical.dflt_value.is_none());

    let table_sql: String = conn
        .query_row(
            "SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'investigations'",
            [],
            |row| row.get(0),
        )
        .unwrap();
    assert!(table_sql.contains("owner_kind IN ('library', 'all_libraries')"));
    assert!(table_sql.contains("investigations_owner_check"));
    assert!(table_sql.contains("(owner_kind = 'library' AND library_id IS NOT NULL)"));
    assert!(table_sql.contains("(owner_kind = 'all_libraries' AND library_id IS NULL)"));
    assert!(table_sql.contains("REFERENCES libraries(id) ON DELETE CASCADE"));

    let index_names: Vec<String> = {
        let mut statement = conn
            .prepare(
                "SELECT name FROM sqlite_master
                 WHERE type = 'index' AND tbl_name IN ('investigations', 'documents')
                 ORDER BY name",
            )
            .unwrap();
        statement
            .query_map([], |row| row.get::<_, String>(0))
            .unwrap()
            .map(|row| row.unwrap())
            .collect()
    };
    for expected in [
        "idx_investigations_library",
        "idx_investigations_owner",
        "idx_documents_physical_key",
    ] {
        assert!(
            index_names.contains(&expected.to_string()),
            "missing index {expected} in {index_names:?}"
        );
    }
    let partial_sql: String = conn
        .query_row(
            "SELECT sql FROM sqlite_master WHERE type = 'index' AND name = 'idx_documents_physical_key'",
            [],
            |row| row.get(0),
        )
        .unwrap();
    assert!(
        partial_sql.to_lowercase().contains("where physical_file_key is not null"),
        "physical key index must be partial: {partial_sql}"
    );
    let indexes: Vec<(String, i64, i64)> = {
        let mut statement = conn.prepare("PRAGMA index_list(documents)").unwrap();
        statement
            .query_map([], |row| {
                Ok((
                    row.get::<_, String>(1)?,
                    row.get::<_, i64>(2)?,
                    row.get::<_, i64>(4)?,
                ))
            })
            .unwrap()
            .map(|row| row.unwrap())
            .collect()
    };
    let (_, unique, partial) = indexes
        .iter()
        .find(|(name, _, _)| name == "idx_documents_physical_key")
        .expect("physical key index exists");
    assert_eq!(*unique, 0, "physical keys are intentionally non-unique");
    assert_eq!(*partial, 1);

    let fks: Vec<(String, String, String)> = {
        let mut statement = conn.prepare("PRAGMA foreign_key_list(investigations)").unwrap();
        statement
            .query_map([], |row| {
                Ok((
                    row.get::<_, String>(2)?,
                    row.get::<_, String>(3)?,
                    row.get::<_, String>(6)?,
                ))
            })
            .unwrap()
            .map(|row| row.unwrap())
            .collect()
    };
    assert!(fks.iter().any(|(table, from, on_delete)| {
        table == "libraries" && from == "library_id" && on_delete == "CASCADE"
    }));
    for child in ["stages", "undo_stack"] {
        let mut statement = conn
            .prepare(&format!("PRAGMA foreign_key_list({child})"))
            .unwrap();
        let child_fks: Vec<(String, String)> = statement
            .query_map([], |row| {
                Ok((row.get::<_, String>(2)?, row.get::<_, String>(6)?))
            })
            .unwrap()
            .map(|row| row.unwrap())
            .collect();
        assert!(
            child_fks
                .iter()
                .any(|(table, on_delete)| table == "investigations" && on_delete == "CASCADE"),
            "{child} must still reference investigations with cascade"
        );
    }

    let integrity: String = conn
        .query_row("PRAGMA integrity_check", [], |row| row.get(0))
        .unwrap();
    assert_eq!(integrity, "ok");
    let violations: i64 = conn
        .query_row("SELECT COUNT(*) FROM pragma_foreign_key_check", [], |row| row.get(0))
        .unwrap();
    assert_eq!(violations, 0);
}

#[test]
fn v3_investigation_check_rejects_mismatched_owner_and_null_owner_fields() {
    let data = TempDir::new().unwrap();
    let corpus = TempDir::new().unwrap();
    let folder = corpus.path().join("Owner Lab");
    write_file(&folder.join("a.txt"), "signal owner\n");
    let engine = p0b_open_text_engine(data.path());
    let added = engine
        .add_sources(
            None,
            Some("Owner Library"),
            &[folder.to_string_lossy().to_string()],
            true,
        )
        .unwrap();
    let library_id = added.library.id.clone();
    let conn = pd_open(engine.database_path());

    let insert = |id: &str, library: Option<&str>, owner: Option<&str>| -> rusqlite::Result<usize> {
        match owner {
            Some(owner_kind) => conn.execute(
                "INSERT INTO investigations(id, library_id, owner_kind, name, created_at, updated_at)
                 VALUES (?1, ?2, ?3, 'probe', '2026-01-02T03:04:05.000Z', '2026-01-02T03:04:05.000Z')",
                params![id, library, owner_kind],
            ),
            None => conn.execute(
                "INSERT INTO investigations(id, library_id, name, created_at, updated_at)
                 VALUES (?1, ?2, 'probe', '2026-01-02T03:04:05.000Z', '2026-01-02T03:04:05.000Z')",
                params![id, library],
            ),
        }
    };
    assert!(insert("ok-library", Some(&library_id), Some("library")).is_ok());
    assert!(insert("ok-combined", None, Some("all_libraries")).is_ok());

    // owner_kind='library' requires a real library id.
    assert!(insert("bad-library-null", None, Some("library")).is_err());
    assert!(insert("bad-library-missing", Some("no-such-library"), Some("library")).is_err());
    // owner_kind='all_libraries' must not carry any individual owner.
    assert!(insert("bad-combined-owner", Some(&library_id), Some("all_libraries")).is_err());
    // Unknown and missing owner kinds are rejected.
    assert!(insert("bad-kind", Some(&library_id), Some("workspace")).is_err());
    assert!(insert("bad-kind-null", None, Some("all-libraries")).is_err());
    assert!(insert("bad-missing-kind-library", Some(&library_id), None).is_err());
    assert!(insert("bad-missing-kind-null", None, None).is_err());
    // NULL library_id is rejected for a single-library owner even with enforcement off.
    assert!(insert("bad-library-empty", Some(""), Some("library")).is_err());

    let stored: Vec<(String, Option<String>, String)> = {
        let mut statement = conn
            .prepare("SELECT id, library_id, owner_kind FROM investigations ORDER BY id")
            .unwrap();
        statement
            .query_map([], |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?)))
            .unwrap()
            .map(|row| row.unwrap())
            .collect()
    };
    assert_eq!(
        stored,
        vec![
            ("ok-combined".to_string(), None, "all_libraries".to_string()),
            (
                "ok-library".to_string(),
                Some(library_id.clone()),
                "library".to_string()
            ),
        ]
    );

    // The current single-library insert path writes owner_kind='library'.
    store::insert_investigation(
        &conn,
        "app-created",
        cluedocs_core::OwnerKind::Library,
        Some(&library_id),
        "Created by current code",
        "2026-01-02T03:04:05.000Z",
    )
    .unwrap();
    let (owner_kind, stored_library): (String, Option<String>) = conn
        .query_row(
            "SELECT owner_kind, library_id FROM investigations WHERE id = 'app-created'",
            [],
            |row| Ok((row.get(0)?, row.get(1)?)),
        )
        .unwrap();
    assert_eq!(owner_kind, "library");
    assert_eq!(stored_library.as_deref(), Some(library_id.as_str()));
}

#[test]
fn v3_library_delete_cascades_only_single_library_investigations() {
    let data = TempDir::new().unwrap();
    let corpus = TempDir::new().unwrap();
    let folder_a = corpus.path().join("Library A");
    write_file(&folder_a.join("a.txt"), "signal alpha\n");
    let folder_b = corpus.path().join("Library B");
    write_file(&folder_b.join("b.txt"), "signal beta\n");
    let engine = p0b_open_text_engine(data.path());
    let a_id = pc_add_library(
        &engine,
        "Library A",
        &[folder_a.to_string_lossy().to_string()],
        true,
    );
    refresh(&engine, &a_id);
    let b_id = pc_add_library(
        &engine,
        "Library B",
        &[folder_b.to_string_lossy().to_string()],
        true,
    );
    refresh(&engine, &b_id);
    let run_a = search(
        &engine,
        None,
        &a_id,
        "signal",
        SearchMode::Exact,
        false,
        SearchTarget::Global,
    );
    let inv_a = run_a.investigation.id.clone();
    let stage_a = run_a.active_stage_id.clone();
    let run_b = search(
        &engine,
        None,
        &b_id,
        "signal",
        SearchMode::Exact,
        false,
        SearchTarget::Global,
    );
    let inv_b = run_b.investigation.id.clone();
    let stage_b = run_b.active_stage_id.clone();

    // A combined (null-owner) investigation with a stage and undo JSON, inserted
    // directly because the current public model is still single-library.
    {
        let conn = pd_open(engine.database_path());
        conn.execute(
            "INSERT INTO investigations(id, library_id, owner_kind, name, created_at, updated_at, active_stage_id)
             VALUES ('combined-1', NULL, 'all_libraries', 'All libraries search',
                     '2026-01-02T03:04:05.000Z', '2026-01-02T03:04:05.000Z', 'combined-stage-1')",
            [],
        )
        .unwrap();
        conn.execute(
            "INSERT INTO stages(id, investigation_id, position, query, mode, match_case, scope_kind,
                scope_document_ids_json, scope_document_count, timestamp, matched_document_ids_json,
                matched_document_count, matched_location_count, total_occurrences, removed_document_count,
                format_breakdown_json, library_index_revision, scope_member_ids_json,
                scope_member_revisions_json, scope_document_state_digest)
             VALUES ('combined-stage-1', 'combined-1', 1, 'signal', 'exact', 0, 'library',
                     '[]', 0, '2026-01-02T03:04:05.000Z', '[]', 0, 0, 0, 0, '[]', 0, ?1, ?2, ?3)",
            params![
                r#"["library-a","library-b"]"#,
                "[1,1]",
                "combined-digest"
            ],
        )
        .unwrap();
        conn.execute(
            "INSERT INTO undo_stack(investigation_id, before_json, created_at)
             VALUES ('combined-1', ?1, '2026-01-02T03:04:05.000Z')",
            params![r#"[{"combined":true}]"#],
        )
        .unwrap();
        conn.execute(
            "INSERT INTO undo_stack(investigation_id, before_json, created_at)
             VALUES (?1, '[{\"single\":true}]', '2026-01-02T03:04:05.000Z')",
            params![inv_a],
        )
        .unwrap();
    }

    engine.delete_library(&a_id).unwrap();
    let conn = pd_open(engine.database_path());
    let investigations: Vec<(String, Option<String>, String)> = {
        let mut statement = conn
            .prepare("SELECT id, library_id, owner_kind FROM investigations ORDER BY owner_kind, id")
            .unwrap();
        statement
            .query_map([], |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?)))
            .unwrap()
            .map(|row| row.unwrap())
            .collect()
    };
    assert_eq!(
        investigations,
        vec![
            (
                "combined-1".to_string(),
                None,
                "all_libraries".to_string()
            ),
            (
                inv_b.clone(),
                Some(b_id.clone()),
                "library".to_string()
            ),
        ],
        "only the deleted library's single-library investigation cascades"
    );
    let a_documents: i64 = conn
        .query_row(
            "SELECT COUNT(*) FROM documents WHERE library_id = ?1",
            [&a_id],
            |row| row.get(0),
        )
        .unwrap();
    let a_sources: i64 = conn
        .query_row(
            "SELECT COUNT(*) FROM sources WHERE library_id = ?1",
            [&a_id],
            |row| row.get(0),
        )
        .unwrap();
    assert_eq!(a_documents, 0);
    assert_eq!(a_sources, 0);
    let inv_a_rows: i64 = conn
        .query_row(
            "SELECT COUNT(*) FROM investigations WHERE id = ?1",
            [&inv_a],
            |row| row.get(0),
        )
        .unwrap();
    let inv_a_stages: i64 = conn
        .query_row(
            "SELECT COUNT(*) FROM stages WHERE investigation_id = ?1",
            [&inv_a],
            |row| row.get(0),
        )
        .unwrap();
    let inv_a_undo: i64 = conn
        .query_row(
            "SELECT COUNT(*) FROM undo_stack WHERE investigation_id = ?1",
            [&inv_a],
            |row| row.get(0),
        )
        .unwrap();
    assert_eq!(inv_a_rows, 0);
    assert_eq!(inv_a_stages, 0, "stages cascade through the removed single owner");
    assert_eq!(inv_a_undo, 0, "undo cascades through the removed single owner");

    // The untouched library keeps its documents, saved search and stage.
    let b_documents: i64 = conn
        .query_row(
            "SELECT COUNT(*) FROM documents WHERE library_id = ?1",
            [&b_id],
            |row| row.get(0),
        )
        .unwrap();
    assert!(b_documents > 0);
    let stage_b_row: i64 = conn
        .query_row(
            "SELECT COUNT(*) FROM stages WHERE id = ?1 AND investigation_id = ?2",
            params![stage_b, inv_b],
            |row| row.get(0),
        )
        .unwrap();
    assert_eq!(stage_b_row, 1);

    // The combined tree is not deleted, retargeted, or stripped of stage/undo.
    let (combined_owner, combined_active): (String, Option<String>) = conn
        .query_row(
            "SELECT owner_kind, active_stage_id FROM investigations WHERE id = 'combined-1'",
            [],
            |row| Ok((row.get(0)?, row.get(1)?)),
        )
        .unwrap();
    assert_eq!(combined_owner, "all_libraries");
    assert_eq!(combined_active.as_deref(), Some("combined-stage-1"));
    let combined_stage: (String, String, String, String) = conn
        .query_row(
            "SELECT investigation_id, scope_member_ids_json, scope_member_revisions_json,
                    scope_document_state_digest
             FROM stages WHERE id = 'combined-stage-1'",
            [],
            |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?, row.get(3)?)),
        )
        .unwrap();
    assert_eq!(combined_stage.0, "combined-1");
    assert_eq!(combined_stage.1, r#"["library-a","library-b"]"#);
    assert_eq!(combined_stage.2, "[1,1]");
    assert_eq!(combined_stage.3, "combined-digest");
    let combined_undo: Vec<String> = {
        let mut statement = conn
            .prepare("SELECT before_json FROM undo_stack WHERE investigation_id = 'combined-1'")
            .unwrap();
        statement
            .query_map([], |row| row.get::<_, String>(0))
            .unwrap()
            .map(|row| row.unwrap())
            .collect()
    };
    // Deleting a member changes All-libraries membership, so combined undo is
    // invalidated while the combined tree, stages and selection stay intact
    // (design sections 3.4 and 6.1).
    assert!(combined_undo.is_empty());
    let violations: i64 = conn
        .query_row("SELECT COUNT(*) FROM pragma_foreign_key_check", [], |row| row.get(0))
        .unwrap();
    assert_eq!(violations, 0);
    let _ = stage_a;
}

#[test]
fn v1_database_upgrades_through_v2_to_v3_without_changing_searches() {
    let fixture = pd_build_tree_fixture();
    let legacy_dir = TempDir::new().unwrap();
    pd_copy_v3_index_to_legacy(&fixture.engine, legacy_dir.path(), 1);
    {
        let conn = Connection::open(pd_legacy_database_path(legacy_dir.path())).unwrap();
        let version: i64 = conn
            .query_row("PRAGMA user_version", [], |row| row.get(0))
            .unwrap();
        assert_eq!(version, 1, "fixture really is a v1 database");
        assert!(!pd_table_info(&conn, "investigations")
            .iter()
            .any(|column| column.name == "active_stage_id"));
        assert!(!pd_table_info(&conn, "stages")
            .iter()
            .any(|column| column.name == "scope_member_ids_json"));
        assert!(!pd_table_info(&conn, "documents")
            .iter()
            .any(|column| column.name == "physical_file_key"));
    }

    let migrated = p0b_open_text_engine(legacy_dir.path());
    let migrated_conn = pd_open(migrated.database_path());
    let version: i64 = migrated_conn
        .query_row("PRAGMA user_version", [], |row| row.get(0))
        .unwrap();
    assert_eq!(version, 3, "v1 -> v2 -> v3 runs both older blocks and then v3");

    // v1 had no stored selection, so the v2 block selected the latest stage by
    // position; v3 copied that value verbatim instead of recomputing it.
    let (active, owner_kind, library_id): (Option<String>, String, Option<String>) = migrated_conn
        .query_row(
            "SELECT active_stage_id, owner_kind, library_id FROM investigations WHERE id = ?1",
            [&fixture.investigation_id],
            |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?)),
        )
        .unwrap();
    assert_eq!(active.as_deref(), Some(fixture.child_stage_id.as_str()));
    assert_eq!(owner_kind, "library");
    assert_eq!(library_id.as_deref(), Some(fixture.library_id.as_str()));

    // Every pre-existing row and column survives the two upgrades unchanged.
    {
        let source_conn = pd_open(fixture.engine.database_path());
        assert_eq!(pd_snapshot(&source_conn), pd_snapshot(&migrated_conn));
    }
    assert_eq!(
        serde_json::to_value(fixture.engine.get_investigation(&fixture.investigation_id).unwrap())
            .unwrap(),
        serde_json::to_value(migrated.get_investigation(&fixture.investigation_id).unwrap())
            .unwrap(),
        "saved search detail is unchanged"
    );
    for stage_id in [&fixture.root_stage_id, &fixture.child_stage_id] {
        let before = fixture.engine.get_stage_view(stage_id).unwrap();
        let after = migrated.get_stage_view(stage_id).unwrap();
        assert_eq!(
            serde_json::to_value(&before).unwrap(),
            serde_json::to_value(&after).unwrap(),
            "saved stage view {stage_id} is unchanged"
        );
    }
    for query in ["signal", "invitation", "alpha"] {
        let before = search(
            &fixture.engine,
            None,
            &fixture.library_id,
            query,
            SearchMode::Exact,
            false,
            SearchTarget::Global,
        );
        let after = search(
            &migrated,
            None,
            &fixture.library_id,
            query,
            SearchMode::Exact,
            false,
            SearchTarget::Global,
        );
        assert_eq!(
            pd_stage_result_body(&before.stage_result),
            pd_stage_result_body(&after.stage_result),
            "fresh search for {query:?} is unchanged after the upgrade"
        );
    }

    // Snapshot backfill gives each migrated single-library stage its member
    // vector and a digest matching the current owner revision.
    let revision = pd_library_revision(&migrated_conn, &fixture.library_id);
    let expected_members = serde_json::to_string(&vec![fixture.library_id.clone()]).unwrap();
    let expected_digest = scope::document_state_digest(
        &migrated_conn,
        std::slice::from_ref(&fixture.library_id),
    )
    .unwrap();
    assert_eq!(expected_digest.len(), 64);
    for stage_id in [&fixture.root_stage_id, &fixture.child_stage_id] {
        let (member_ids, member_revisions, digest) = pd_stage_snapshot(&migrated_conn, stage_id);
        assert_eq!(member_ids, expected_members);
        assert_eq!(member_revisions, format!("[{revision}]"));
        assert_eq!(digest, expected_digest);
    }
    let _ = fixture.data;
}

#[test]
fn v2_database_upgrades_preserving_ids_blocks_vectors_undo_and_active_selection() {
    let fixture = pd_build_tree_fixture();
    // Select the root explicitly: it is not the newest stage, so a migration
    // that recomputed selection from position order would get this wrong.
    fixture
        .engine
        .set_active_stage(&fixture.investigation_id, Some(&fixture.root_stage_id))
        .unwrap();
    let legacy_dir = TempDir::new().unwrap();
    pd_copy_v3_index_to_legacy(&fixture.engine, legacy_dir.path(), 2);
    let before = {
        let conn = Connection::open(pd_legacy_database_path(legacy_dir.path())).unwrap();
        let version: i64 = conn
            .query_row("PRAGMA user_version", [], |row| row.get(0))
            .unwrap();
        assert_eq!(version, 2, "fixture really is a v2 database");
        assert!(pd_table_info(&conn, "investigations")
            .iter()
            .any(|column| column.name == "active_stage_id"));
        assert!(!pd_table_info(&conn, "investigations")
            .iter()
            .any(|column| column.name == "owner_kind"));
        assert!(!pd_table_info(&conn, "stages")
            .iter()
            .any(|column| column.name == "scope_member_ids_json"));
        pd_snapshot(&conn)
    };
    assert_eq!(before.undo.len(), 1, "fixture stores one legacy undo snapshot");
    let undo_json_before = pd_rows(
        &Connection::open(pd_legacy_database_path(legacy_dir.path())).unwrap(),
        "SELECT id, investigation_id, before_json, created_at FROM undo_stack ORDER BY id",
    );

    let migrated = p0b_open_text_engine(legacy_dir.path());
    let conn = pd_open(migrated.database_path());
    let version: i64 = conn
        .query_row("PRAGMA user_version", [], |row| row.get(0))
        .unwrap();
    assert_eq!(version, 3);
    assert_eq!(
        before,
        pd_snapshot(&conn),
        "all IDs, stages, parent links, stored vectors, undo JSON, selections, timestamps, blocks, documents, sources, libraries and settings are preserved"
    );
    assert_eq!(
        undo_json_before,
        pd_rows(
            &conn,
            "SELECT id, investigation_id, before_json, created_at FROM undo_stack ORDER BY id"
        ),
        "undo JSON must not be rewritten by migration"
    );

    let (active, owner_kind, stored_library): (Option<String>, String, Option<String>) = conn
        .query_row(
            "SELECT active_stage_id, owner_kind, library_id FROM investigations WHERE id = ?1",
            [&fixture.investigation_id],
            |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?)),
        )
        .unwrap();
    assert_eq!(
        active.as_deref(),
        Some(fixture.root_stage_id.as_str()),
        "the explicitly selected root stays selected"
    );
    assert_eq!(owner_kind, "library");
    assert_eq!(stored_library.as_deref(), Some(fixture.library_id.as_str()));

    // Stage snapshot columns are backfilled for every existing single-library stage.
    let revision = pd_library_revision(&conn, &fixture.library_id);
    let expected_members = serde_json::to_string(&vec![fixture.library_id.clone()]).unwrap();
    let expected_digest =
        scope::document_state_digest(&conn, std::slice::from_ref(&fixture.library_id)).unwrap();
    for stage_id in [&fixture.root_stage_id, &fixture.child_stage_id] {
        let (member_ids, member_revisions, digest) = pd_stage_snapshot(&conn, stage_id);
        assert_eq!(member_ids, expected_members);
        assert_eq!(member_revisions, format!("[{revision}]"));
        assert_eq!(digest, expected_digest);
    }

    // Saved detail and stage views are identical to the original engine.
    assert_eq!(
        serde_json::to_value(fixture.engine.get_investigation(&fixture.investigation_id).unwrap())
            .unwrap(),
        serde_json::to_value(migrated.get_investigation(&fixture.investigation_id).unwrap())
            .unwrap()
    );
    for stage_id in [&fixture.root_stage_id, &fixture.child_stage_id] {
        let source_view = fixture.engine.get_stage_view(stage_id).unwrap();
        let migrated_view = migrated.get_stage_view(stage_id).unwrap();
        assert_eq!(
            serde_json::to_value(&source_view).unwrap(),
            serde_json::to_value(&migrated_view).unwrap(),
            "stage view {stage_id} is unchanged"
        );
    }

    // The untouched legacy undo JSON is still usable with the current restore path.
    let source_undo = fixture.engine.undo_last_action(&fixture.investigation_id).unwrap();
    let migrated_undo = migrated.undo_last_action(&fixture.investigation_id).unwrap();
    assert_eq!(source_undo.undo_available, migrated_undo.undo_available);
    assert_eq!(source_undo.active_stage_id, migrated_undo.active_stage_id);
    assert_eq!(source_undo.notice, migrated_undo.notice);
    assert_eq!(
        pd_stage_result_body(&source_undo.stage_result),
        pd_stage_result_body(&migrated_undo.stage_result)
    );
    assert_eq!(
        p0b_stage_rows(&fixture.engine, &fixture.investigation_id),
        p0b_stage_rows(&migrated, &fixture.investigation_id)
    );
    let restored = migrated.get_investigation(&fixture.investigation_id).unwrap();
    let restored_child = restored
        .stages
        .iter()
        .find(|stage| stage.id == fixture.child_stage_id)
        .expect("child stage restored");
    assert_eq!(restored_child.query, "invitation", "undo restores the pre-edit query");
    assert_eq!(restored_child.matched_document_count, 1);
    let _ = fixture.data;
}

#[test]
fn v3_migration_backfills_physical_keys_and_stage_snapshots_without_reindexing_or_timestamp_changes() {
    let data = TempDir::new().unwrap();
    let corpus = TempDir::new().unwrap();
    let folder = corpus.path().join("Backfill Lab");
    let a_path = folder.join("a.txt");
    let b_path = folder.join("b.txt");
    let notes_path = folder.join("notes.bin");
    write_file(&a_path, "signal alpha one\n\nsignal alpha two\n");
    write_file(&b_path, "signal beta one\n");
    fs::write(&notes_path, b"\x00\x01not a document").unwrap();
    let engine = p0b_open_text_engine(data.path());
    let added = engine
        .add_sources(
            None,
            Some("Backfill Library"),
            &[folder.to_string_lossy().to_string()],
            true,
        )
        .unwrap();
    let library_id = added.library.id.clone();
    let summary = refresh(&engine, &library_id);
    assert_eq!(summary.indexed, 2);
    let root = search(
        &engine,
        None,
        &library_id,
        "signal",
        SearchMode::Exact,
        false,
        SearchTarget::Global,
    );
    let investigation_id = root.investigation.id.clone();
    let root_stage_id = root.active_stage_id.clone();
    let child = search(
        &engine,
        Some(&investigation_id),
        &library_id,
        "alpha",
        SearchMode::Exact,
        false,
        SearchTarget::Narrow {
            after_stage_id: root_stage_id.clone(),
        },
    );
    let child_stage_id = child.active_stage_id.clone();

    let legacy_dir = TempDir::new().unwrap();
    pd_copy_v3_index_to_legacy(&engine, legacy_dir.path(), 2);
    let legacy_path = pd_legacy_database_path(legacy_dir.path());
    let revision = {
        let conn = Connection::open(&legacy_path).unwrap();
        pd_library_revision(&conn, &library_id)
    };
    let stale_revision = revision - 1;
    let document_id = |name: &str| -> String {
        let conn = Connection::open(&legacy_path).unwrap();
        conn.query_row(
            "SELECT id FROM documents WHERE library_id = ?1 AND display_name = ?2",
            params![library_id, name],
            |row| row.get(0),
        )
        .unwrap()
    };
    let a_document_id = document_id("a.txt");
    let b_document_id = document_id("b.txt");
    let notes_document_id = document_id("notes.bin");

    // Simulate a stage saved at an older revision, and a file that is no
    // longer available when the migration probes metadata.
    {
        let conn = Connection::open(&legacy_path).unwrap();
        conn.execute(
            "UPDATE stages SET library_index_revision = ?1 WHERE id = ?2",
            params![stale_revision, child_stage_id],
        )
        .unwrap();
    }
    fs::remove_file(&b_path).unwrap();
    let before = {
        let conn = Connection::open(&legacy_path).unwrap();
        pd_snapshot(&conn)
    };

    let migrated = p0b_open_text_engine(legacy_dir.path());
    let conn = pd_open(migrated.database_path());
    let version: i64 = conn
        .query_row("PRAGMA user_version", [], |row| row.get(0))
        .unwrap();
    assert_eq!(version, 3);
    // Only the new columns may change: blocks, statuses, timestamps, vectors,
    // undo JSON, and library revisions are identical before and after.
    assert_eq!(
        before,
        pd_snapshot(&conn),
        "backfill must not touch timestamps, statuses, blocks, vectors, undo, or revisions"
    );
    assert_eq!(pd_library_revision(&conn, &library_id), revision);

    let expected_a = physical_file_key_for_path(&a_path).expect("a.txt key");
    let expected_notes = physical_file_key_for_path(&notes_path).expect("notes.bin key");
    assert!(expected_a.starts_with(if cfg!(windows) { "winvol1:" } else { "unix1:" }));
    let key_of = |document_id: &str| -> Option<String> {
        conn.query_row(
            "SELECT physical_file_key FROM documents WHERE id = ?1",
            [document_id],
            |row| row.get(0),
        )
        .unwrap()
    };
    assert_eq!(key_of(&a_document_id).as_deref(), Some(expected_a.as_str()));
    assert_eq!(key_of(&notes_document_id).as_deref(), Some(expected_notes.as_str()));
    assert_eq!(
        key_of(&b_document_id),
        None,
        "a missing file's key backfills as NULL instead of failing the upgrade"
    );
    let b_fields: (String, Option<String>, Option<String>, i64) = conn
        .query_row(
            "SELECT status, extracted_at, indexed_at, block_count FROM documents WHERE id = ?1",
            [&b_document_id],
            |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?, row.get(3)?)),
        )
        .unwrap();
    assert_eq!(b_fields.0, "indexed", "existing index status is untouched");
    assert!(b_fields.1.is_some(), "extracted_at is untouched");
    assert!(b_fields.2.is_some(), "indexed_at is untouched");
    assert!(b_fields.3 > 0, "blocks are untouched");

    let expected_members = serde_json::to_string(&vec![library_id.clone()]).unwrap();
    let expected_digest =
        scope::document_state_digest(&conn, std::slice::from_ref(&library_id)).unwrap();
    let (root_members, root_revisions, root_digest) = pd_stage_snapshot(&conn, &root_stage_id);
    assert_eq!(root_members, expected_members);
    assert_eq!(root_revisions, format!("[{revision}]"), "vectors are backfilled even for a stale stage");
    assert_eq!(root_digest, expected_digest, "a matching-revision stage gets the document-state digest");
    let (child_members, child_revisions, child_digest) = pd_stage_snapshot(&conn, &child_stage_id);
    assert_eq!(child_members, expected_members);
    assert_eq!(child_revisions, format!("[{stale_revision}]"));
    assert_eq!(
        child_digest, "",
        "a stage saved at another revision stays visibly non-matching"
    );
    let stored_child_revision: i64 = conn
        .query_row(
            "SELECT library_index_revision FROM stages WHERE id = ?1",
            [&child_stage_id],
            |row| row.get(0),
        )
        .unwrap();
    assert_eq!(stored_child_revision, stale_revision, "the saved revision was not rewritten");
    let _ = (data, investigation_id);
}

#[test]
fn refresh_writes_current_physical_keys_without_reindexing_unchanged_documents() {
    let data = TempDir::new().unwrap();
    let corpus = TempDir::new().unwrap();
    let folder = corpus.path().join("Key Lab");
    let a_path = folder.join("a.txt");
    let b_path = folder.join("b.txt");
    let notes_path = folder.join("notes.bin");
    write_file(&a_path, "signal alpha first\n");
    write_file(&b_path, "signal beta first\n");
    fs::write(&notes_path, b"\x00\x01binary notes").unwrap();
    let engine = p0b_open_text_engine(data.path());
    let added = engine
        .add_sources(
            None,
            Some("Key Library"),
            &[folder.to_string_lossy().to_string()],
            true,
        )
        .unwrap();
    let library_id = added.library.id.clone();

    // add_sources inserts every scanned row (pending or non-eligible) with the
    // key probed from the scan metadata.
    let pending = pd_keys_by_name(&engine);
    assert_eq!(pending.len(), 3);
    for name in ["a.txt", "b.txt", "notes.bin"] {
        let expected = physical_file_key_for_path(&folder.join(name));
        assert!(expected.is_some(), "local temp file {name} must have a physical key");
        assert_eq!(pending.get(name).cloned().flatten(), expected, "add_sources key for {name}");
    }

    let first = refresh(&engine, &library_id);
    assert_eq!(first.indexed, 2);
    assert_eq!(first.skipped_other, 1);
    let keys_initial = pd_keys_by_name(&engine);
    let a_initial_key = keys_initial["a.txt"].clone().expect("a key");
    let b_initial_key = keys_initial["b.txt"].clone().expect("b key");
    let notes_initial_key = keys_initial["notes.bin"].clone().expect("notes key");
    assert!(a_initial_key != b_initial_key);

    // 1. Stale/NULL stored keys are replaced with the current probe even when
    //    the document is unchanged and not reindexed.
    {
        let conn = pd_open(engine.database_path());
        conn.execute(
            "UPDATE documents SET physical_file_key = NULL WHERE display_name = 'a.txt'",
            [],
        )
        .unwrap();
        conn.execute(
            "UPDATE documents SET physical_file_key = 'stale-key' WHERE display_name = 'b.txt'",
            [],
        )
        .unwrap();
        conn.execute(
            "UPDATE documents SET physical_file_key = NULL WHERE display_name = 'notes.bin'",
            [],
        )
        .unwrap();
    }
    let a_state_before = pd_document_state(&engine, "a.txt");
    let a_blocks_before = pd_block_rows(&engine, "a.txt");
    let b_state_before = pd_document_state(&engine, "b.txt");
    let b_blocks_before = pd_block_rows(&engine, "b.txt");
    let revision_before = pd_library_revision(
        &Connection::open(engine.database_path()).unwrap(),
        &library_id,
    );
    let second = refresh(&engine, &library_id);
    assert_eq!(second.indexed, 0, "nothing changed, so nothing is re-extracted");
    assert_eq!(second.unchanged, 2);
    assert_eq!(second.skipped_other, 1);
    let refreshed = pd_keys_by_name(&engine);
    assert_eq!(
        refreshed["a.txt"], keys_initial["a.txt"],
        "a NULL key is refilled for an unchanged document"
    );
    assert_eq!(
        refreshed["b.txt"], keys_initial["b.txt"],
        "a stale key is replaced by the current probe"
    );
    assert_eq!(
        refreshed["notes.bin"], keys_initial["notes.bin"],
        "the non-eligible branch writes the current probe too"
    );
    assert_eq!(pd_document_state(&engine, "a.txt"), a_state_before);
    assert_eq!(pd_block_rows(&engine, "a.txt"), a_blocks_before);
    assert_eq!(pd_document_state(&engine, "b.txt"), b_state_before);
    assert_eq!(pd_block_rows(&engine, "b.txt"), b_blocks_before);
    assert_eq!(
        pd_library_revision(&Connection::open(engine.database_path()).unwrap(), &library_id),
        revision_before,
        "an unchanged refresh does not bump the library revision"
    );

    // 2. Replacing a.txt with a different physical file at the same path gives
    //    it a new key; the unchanged b.txt keeps its blocks and timestamps.
    write_file(&folder.join("a.next.txt"), "signal alpha replaced passage\n");
    fs::rename(folder.join("a.next.txt"), &a_path).unwrap();
    let b_state_before_replace = pd_document_state(&engine, "b.txt");
    let b_blocks_before_replace = pd_block_rows(&engine, "b.txt");
    let third = refresh(&engine, &library_id);
    assert_eq!(third.indexed, 1, "only the replaced a.txt is re-extracted");
    assert_eq!(third.unchanged, 1);
    assert_eq!(third.skipped_other, 1);
    let a_expected_after_replace = physical_file_key_for_path(&a_path).expect("replaced a key");
    assert_ne!(
        a_expected_after_replace, a_initial_key,
        "a replaced file gets a new physical identity"
    );
    let after_replace = pd_keys_by_name(&engine);
    assert_eq!(
        after_replace["a.txt"].as_deref(),
        Some(a_expected_after_replace.as_str())
    );
    assert_eq!(after_replace["b.txt"].as_deref(), Some(b_initial_key.as_str()));
    assert_eq!(pd_document_state(&engine, "b.txt"), b_state_before_replace);
    assert_eq!(pd_block_rows(&engine, "b.txt"), b_blocks_before_replace);
    assert!(
        pd_block_rows(&engine, "a.txt")
            .iter()
            .any(|row| row.iter().any(|value| value.contains("replaced passage"))),
        "changed branch re-extracted the new content"
    );

    // 3. A new file in an already-registered folder uses the refresh insert
    //    branch and stores its key immediately.
    let c_path = folder.join("c.txt");
    write_file(&c_path, "signal gamma new\n");
    let fourth = refresh(&engine, &library_id);
    assert_eq!(fourth.indexed, 1);
    assert_eq!(fourth.unchanged, 2);
    let c_expected = physical_file_key_for_path(&c_path).expect("c key");
    let with_c = pd_keys_by_name(&engine);
    assert_eq!(
        with_c["c.txt"].as_deref(),
        Some(c_expected.as_str()),
        "the refresh insert branch writes the key"
    );
    assert_eq!(pd_document_state(&engine, "c.txt").0, "indexed");

    // 4. Replacing a non-eligible file also refreshes its stored key.
    fs::write(folder.join("notes.next.bin"), b"\x00\x01different binary").unwrap();
    fs::rename(folder.join("notes.next.bin"), &notes_path).unwrap();
    let notes_expected_after_replace = physical_file_key_for_path(&notes_path).expect("replaced notes key");
    assert_ne!(notes_expected_after_replace, notes_initial_key);
    let fifth = refresh(&engine, &library_id);
    assert_eq!(fifth.unchanged, 3);
    let after_notes = pd_keys_by_name(&engine);
    assert_eq!(
        after_notes["notes.bin"].as_deref(),
        Some(notes_expected_after_replace.as_str())
    );
    assert_eq!(pd_document_state(&engine, "notes.bin").0, "unsupported");
}

#[test]
fn refresh_clears_physical_keys_for_missing_documents_and_relink_stores_new_keys() {
    let data = TempDir::new().unwrap();
    let corpus = TempDir::new().unwrap();
    let folder = corpus.path().join("Key Lab");
    let a_path = folder.join("a.txt");
    let b_path = folder.join("b.txt");
    write_file(&a_path, "signal alpha one\n");
    write_file(&b_path, "signal beta one\n");
    let folder_arg = folder.to_string_lossy().to_string();
    let engine = p0b_open_text_engine(data.path());
    let added = engine
        .add_sources(None, Some("Key Library"), &[folder_arg], true)
        .unwrap();
    let library_id = added.library.id.clone();
    assert_eq!(refresh(&engine, &library_id).indexed, 2);
    let keys_before = pd_keys_by_name(&engine);
    assert!(keys_before["a.txt"].is_some());
    assert!(keys_before["b.txt"].is_some());
    let b_state = pd_document_state(&engine, "b.txt");
    let b_blocks = pd_block_rows(&engine, "b.txt");

    // Removing a discovered file makes it missing and clears its key with its blocks.
    fs::remove_file(&a_path).unwrap();
    let missing_run = refresh(&engine, &library_id);
    assert_eq!(missing_run.removed, 1);
    assert_eq!(missing_run.unchanged, 1);
    let after_missing = pd_keys_by_name(&engine);
    assert_eq!(
        after_missing["a.txt"], None,
        "a missing document never keeps a stale key"
    );
    let a_state = pd_document_state(&engine, "a.txt");
    assert_eq!(a_state.0, "missing");
    assert_eq!(a_state.2, None, "missing document has no indexed_at");
    assert_eq!(a_state.3, 0, "missing document blocks are removed");
    assert!(pd_block_rows(&engine, "a.txt").is_empty());
    assert_eq!(pd_document_state(&engine, "b.txt"), b_state);
    assert_eq!(pd_block_rows(&engine, "b.txt"), b_blocks);

    // An already-missing row that somehow still carries a key is cleared too,
    // without counting as another removal.
    {
        let conn = pd_open(engine.database_path());
        conn.execute(
            "UPDATE documents SET physical_file_key = 'stale-missing-key' WHERE display_name = 'a.txt'",
            [],
        )
        .unwrap();
    }
    let still_missing = refresh(&engine, &library_id);
    assert_eq!(still_missing.removed, 0);
    assert_eq!(
        pd_keys_by_name(&engine)["a.txt"], None,
        "a stale key on an already-missing row is cleared"
    );

    // Relink deletes the source's old documents and inserts the new folder's
    // documents as pending rows that already carry their physical keys.
    let other = corpus.path().join("Relinked Lab");
    write_file(&other.join("r1.txt"), "signal relink one\n");
    write_file(&other.join("r2.txt"), "signal relink two\n");
    let source_id = engine.get_library_detail(&library_id).unwrap().sources[0]
        .id
        .clone();
    engine
        .relink_source(&source_id, &other.to_string_lossy(), Some(true))
        .unwrap();
    let relinked = pd_keys_by_name(&engine);
    assert_eq!(relinked.len(), 2);
    for name in ["r1.txt", "r2.txt"] {
        let expected = physical_file_key_for_path(&other.join(name));
        assert!(expected.is_some());
        assert_eq!(
            relinked.get(name).cloned().flatten(),
            expected,
            "relink insert key for {name}"
        );
        assert_eq!(pd_document_state(&engine, name).0, "pending");
    }
    let relink_run = refresh(&engine, &library_id);
    assert_eq!(relink_run.indexed, 2);
    let indexed = pd_keys_by_name(&engine);
    for name in ["r1.txt", "r2.txt"] {
        let expected = physical_file_key_for_path(&other.join(name));
        assert_eq!(
            indexed.get(name).cloned().flatten(),
            expected,
            "extraction completion must not overwrite the planning key for {name}"
        );
    }
}

#[test]
fn document_physical_keys_match_hardlink_aliases_and_differ_for_copies() {
    let data = TempDir::new().unwrap();
    let corpus = TempDir::new().unwrap();
    let folder = corpus.path().join("Identity Lab");
    let original = folder.join("original.txt");
    write_file(&original, "signal same bytes for every copy\n");
    let alias = folder.join("alias.txt");
    let hard_link_supported = fs::hard_link(&original, &alias).is_ok();
    if !hard_link_supported {
        eprintln!("hard links unavailable on this test volume; alias assertion skipped");
    }
    let elsewhere = corpus.path().join("Other Folder");
    let copy = elsewhere.join("copy.txt");
    write_file(&copy, "signal same bytes for every copy\n");

    let engine = p0b_open_text_engine(data.path());
    let added = engine
        .add_sources(
            None,
            Some("Identity Library"),
            &[
                folder.to_string_lossy().to_string(),
                copy.to_string_lossy().to_string(),
            ],
            true,
        )
        .unwrap();
    let library_id = added.library.id.clone();
    let expected_indexed = if hard_link_supported { 3 } else { 2 };
    assert_eq!(refresh(&engine, &library_id).indexed, expected_indexed);

    let keys = pd_keys_by_name(&engine);
    let original_key = keys["original.txt"].clone().expect("original key");
    let copy_key = keys["copy.txt"].clone().expect("copy key");
    assert_ne!(
        original_key, copy_key,
        "identical content at another path is a different physical file"
    );
    if hard_link_supported {
        assert_eq!(
            keys["alias.txt"].as_deref(),
            Some(original_key.as_str()),
            "hard-link aliases share one physical key"
        );
    }
    assert!(!original_key.is_empty());
    assert!(original_key.starts_with("winvol1:") || original_key.starts_with("unix1:"));
}

#[test]
fn v3_migration_rolls_back_on_foreign_key_violation_and_reopens_as_v2() {
    let fixture = pd_build_tree_fixture();
    let legacy_dir = TempDir::new().unwrap();
    pd_copy_v3_index_to_legacy(&fixture.engine, legacy_dir.path(), 2);
    let db_path = pd_legacy_database_path(legacy_dir.path());
    // Introduce a real FK violation while enforcement is off, the same way a
    // damaged legacy file could contain one.
    {
        let conn = Connection::open(&db_path).unwrap();
        conn.execute_batch("PRAGMA foreign_keys = OFF;").unwrap();
        conn.execute(
            "INSERT INTO stages(id, investigation_id, position, query, mode, match_case, scope_kind,
                scope_document_ids_json, scope_document_count, timestamp, matched_document_ids_json,
                matched_document_count, matched_location_count, total_occurrences, removed_document_count,
                format_breakdown_json, library_index_revision)
             VALUES ('orphan-stage', 'missing-investigation', 99, 'orphan', 'exact', 0, 'library',
                     '[]', 0, '2026-01-02T03:04:05.000Z', '[]', 0, 0, 0, 0, '[]', 0)",
            [],
        )
        .unwrap();
    }

    let error = match Engine::open(legacy_dir.path(), Some(Path::new("__pd_absent_pdfium__.dll"))) {
        Ok(_) => panic!("a foreign-key violation must abort the upgrade"),
        Err(error) => error,
    };
    assert!(
        error
            .to_string()
            .contains("rolled back because the saved data failed its integrity check"),
        "unexpected upgrade error: {error}"
    );

    // The file reopens as a complete, readable v2 database: no partial v3 DDL,
    // no version bump, and no row loss.
    {
        let conn = Connection::open(&db_path).unwrap();
        let version: i64 = conn
            .query_row("PRAGMA user_version", [], |row| row.get(0))
            .unwrap();
        assert_eq!(version, 2);
        assert!(!pd_table_info(&conn, "investigations")
            .iter()
            .any(|column| column.name == "owner_kind"));
        assert!(!pd_table_info(&conn, "stages")
            .iter()
            .any(|column| column.name == "scope_member_ids_json"));
        assert!(!pd_table_info(&conn, "documents")
            .iter()
            .any(|column| column.name == "physical_file_key"));
        let investigations: i64 = conn
            .query_row("SELECT COUNT(*) FROM investigations", [], |row| row.get(0))
            .unwrap();
        assert_eq!(investigations, 1);
        let stages: i64 = conn
            .query_row("SELECT COUNT(*) FROM stages", [], |row| row.get(0))
            .unwrap();
        assert_eq!(stages, 3, "the two saved stages and the orphan row are still readable");
        let orphan: i64 = conn
            .query_row(
                "SELECT COUNT(*) FROM stages WHERE id = 'orphan-stage'",
                [],
                |row| row.get(0),
            )
            .unwrap();
        assert_eq!(orphan, 1);
        let undo: i64 = conn
            .query_row("SELECT COUNT(*) FROM undo_stack", [], |row| row.get(0))
            .unwrap();
        assert_eq!(undo, 1, "undo rows survive the rollback");
    }

    // Once the bad row is repaired the same file upgrades, and all saved data
    // (including the legacy undo snapshot and both stages) remains usable.
    {
        let conn = Connection::open(&db_path).unwrap();
        conn.execute("DELETE FROM stages WHERE id = 'orphan-stage'", [])
            .unwrap();
    }
    let reopened = p0b_open_text_engine(legacy_dir.path());
    let conn = pd_open(reopened.database_path());
    let version: i64 = conn
        .query_row("PRAGMA user_version", [], |row| row.get(0))
        .unwrap();
    assert_eq!(version, 3);
    let stages: i64 = conn
        .query_row("SELECT COUNT(*) FROM stages", [], |row| row.get(0))
        .unwrap();
    assert_eq!(stages, 2);
    let detail = reopened.get_investigation(&fixture.investigation_id).unwrap();
    assert_eq!(detail.stages.len(), 2);
    assert!(detail.undo_available);
    let violations: i64 = conn
        .query_row("SELECT COUNT(*) FROM pragma_foreign_key_check", [], |row| row.get(0))
        .unwrap();
    assert_eq!(violations, 0);
    let _ = fixture.data;
}

#[test]
fn database_newer_than_schema_v3_is_rejected_without_modification() {
    let data = TempDir::new().unwrap();
    {
        let engine = p0b_open_text_engine(data.path());
        let _ = engine.bootstrap().unwrap();
    }
    let db_path = pd_legacy_database_path(data.path());
    let before = {
        let conn = pd_open(&db_path);
        conn.execute_batch("PRAGMA user_version = 4;").unwrap();
        let version: i64 = conn
            .query_row("PRAGMA user_version", [], |row| row.get(0))
            .unwrap();
        assert_eq!(version, 4);
        pd_snapshot(&conn)
    };
    let error = match Engine::open(data.path(), Some(Path::new("__pd_absent_pdfium__.dll"))) {
        Ok(_) => panic!("a database newer than schema v3 must be rejected, not treated as a no-op"),
        Err(error) => error,
    };
    assert!(
        error.to_string().contains("newer database format"),
        "unexpected unsupported-schema error: {error}"
    );
    let conn = pd_open(&db_path);
    let version: i64 = conn
        .query_row("PRAGMA user_version", [], |row| row.get(0))
        .unwrap();
    assert_eq!(version, 4, "a rejected open must not rewrite the version");
    assert_eq!(before, pd_snapshot(&conn), "a rejected open must not modify data");
    // The v3 ownership shape was already present and stays intact.
    assert!(pd_table_info(&conn, "investigations")
        .iter()
        .any(|column| column.name == "owner_kind"));
}

// ---------------------------------------------------------------------------
// D combined-scope fixtures and helpers
// ---------------------------------------------------------------------------

struct CombinedFixture {
    _data: TempDir,
    corpus: TempDir,
    engine: Engine,
    library_a: String,
    library_b: String,
    shared_path: PathBuf,
}

fn write_overlap_files(root: &Path) -> (PathBuf, PathBuf, PathBuf) {
    let a_root = root.join("overlap-a");
    let b_root = root.join("overlap-b");
    write_file(&a_root.join("a.txt"), "signal\n\ninvited\n");
    write_file(&a_root.join("b.txt"), "signal signal\n");
    write_file(&a_root.join("c.txt"), "invitation\n");
    write_file(&a_root.join("shared.txt"), "signal\n\nsignal\n\ninvitation\n");
    write_file(&b_root.join("d.txt"), "signal\n");
    write_file(&b_root.join("e.txt"), "invitation\n");
    let shared_path = a_root.join("shared.txt");
    (a_root, b_root, shared_path)
}

/// Plan section 6 overlap fixture: A owns a,b,c,shared (shared via a folder);
/// B owns shared (as a direct file), d, e. Both libraries are indexed.
fn build_overlap_fixture() -> CombinedFixture {
    let data = TempDir::new().unwrap();
    let corpus = TempDir::new().unwrap();
    let (a_root, b_root, shared_path) = write_overlap_files(corpus.path());
    let engine = p0b_open_text_engine(data.path());
    let library_a = pc_add_library(
        &engine,
        "Library A",
        &[a_root.to_string_lossy().to_string()],
        true,
    );
    assert_eq!(refresh(&engine, &library_a).indexed, 4);
    let library_b = pc_add_library(
        &engine,
        "Library B",
        &[b_root.to_string_lossy().to_string()],
        true,
    );
    let added_shared = engine
        .add_sources(
            Some(&library_b),
            None,
            &[shared_path.to_string_lossy().to_string()],
            false,
        )
        .unwrap();
    assert_eq!(added_shared.total_added_documents, 1);
    assert_eq!(refresh(&engine, &library_b).indexed, 3);
    CombinedFixture {
        _data: data,
        corpus,
        engine,
        library_a,
        library_b,
        shared_path,
    }
}

fn combined_request(
    investigation_id: Option<&str>,
    query: &str,
    mode: SearchMode,
    match_case: bool,
    target: SearchTarget,
) -> SearchRequest {
    SearchRequest {
        investigation_id: investigation_id.map(str::to_string),
        owner_kind: Some(OwnerKind::AllLibraries),
        library_id: None,
        query: query.to_string(),
        mode,
        match_case,
        target,
    }
}

fn combined_search(
    engine: &Engine,
    investigation_id: Option<&str>,
    query: &str,
    mode: SearchMode,
    match_case: bool,
    target: SearchTarget,
) -> cluedocs_core::SearchRunResponse {
    engine
        .run_search(&combined_request(
            investigation_id,
            query,
            mode,
            match_case,
            target,
        ))
        .expect("combined search succeeds")
}

fn combined_projection(result: &StageResult) -> serde_json::Value {
    let mut value = serde_json::to_value(result).unwrap();
    if let Some(object) = value.as_object_mut() {
        object.remove("stageId");
        object.remove("investigationId");
    }
    value
}

fn assert_stage_counts(
    result: &StageResult,
    scope: u32,
    matched: u32,
    locations: u32,
    occurrences: u32,
    removed: u32,
) {
    assert_eq!(
        (
            result.scope_document_count,
            result.matched_document_count,
            result.matched_location_count,
            result.total_occurrences,
            result.removed_document_count,
        ),
        (scope, matched, locations, occurrences, removed),
        "scope/matched/locations/occurrences/removed mismatch for query {:?} ({:?})",
        result.query,
        result.mode,
    );
}

fn stage_snapshot_columns(engine: &Engine, stage_id: &str) -> (String, String, String) {
    let conn = pd_open(engine.database_path());
    conn.query_row(
        "SELECT scope_member_ids_json, scope_member_revisions_json, scope_document_state_digest
         FROM stages WHERE id = ?1",
        [stage_id],
        |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?)),
    )
    .unwrap()
}

fn document_id_by_name(engine: &Engine, library_id: &str, display_name: &str) -> String {
    let conn = pd_open(engine.database_path());
    conn.query_row(
        "SELECT id FROM documents WHERE library_id = ?1 AND display_name = ?2",
        params![library_id, display_name],
        |row| row.get(0),
    )
    .unwrap()
}

#[test]
fn combined_overlap_fixture_matches_exact_signal_and_narrow_invit_counts() {
    let fixture = build_overlap_fixture();
    let engine = &fixture.engine;

    let a = engine
        .run_search(&SearchRequest {
            investigation_id: None,
            owner_kind: None,
            library_id: Some(fixture.library_a.clone()),
            query: "signal".into(),
            mode: SearchMode::Exact,
            match_case: false,
            target: SearchTarget::Global,
        })
        .unwrap();
    assert_stage_counts(&a.stage_result, 4, 3, 4, 5, 1);
    assert_eq!(a.investigation.owner_kind, OwnerKind::Library);
    assert_eq!(
        a.investigation.library_id.as_deref(),
        Some(fixture.library_a.as_str())
    );
    assert_eq!(a.investigation.library_name, "Library A");
    assert!(a
        .stage_result
        .groups
        .iter()
        .all(|group| group.owner_library_ids.is_none() && group.version_mismatch.is_none()));
    let single_json = serde_json::to_value(&a.stage_result).unwrap();
    assert!(
        single_json["groups"][0].get("ownerLibraryIds").is_none()
            && single_json["groups"][0].get("versionMismatch").is_none(),
        "single-library hit groups omit combined-only fields"
    );

    let b = engine
        .run_search(&SearchRequest {
            investigation_id: None,
            owner_kind: Some(OwnerKind::Library),
            library_id: Some(fixture.library_b.clone()),
            query: "signal".into(),
            mode: SearchMode::Exact,
            match_case: false,
            target: SearchTarget::Global,
        })
        .unwrap();
    assert_stage_counts(&b.stage_result, 3, 2, 3, 3, 1);
    assert_eq!(b.investigation.library_name, "Library B");
    assert!(b
        .stage_result
        .groups
        .iter()
        .all(|group| group.owner_library_ids.is_none() && group.version_mismatch.is_none()));

    let all = combined_search(engine, None, "signal", SearchMode::Exact, false, SearchTarget::Global);
    assert_stage_counts(&all.stage_result, 6, 4, 5, 6, 2);
    assert_eq!(all.investigation.owner_kind, OwnerKind::AllLibraries);
    assert_eq!(all.investigation.library_id, None);
    assert_eq!(all.investigation.library_name, "All libraries");
    let combined_json = serde_json::to_value(&all.stage_result).unwrap();
    assert!(combined_json["groups"][0]["ownerLibraryIds"].is_array());
    assert!(combined_json["groups"][0]["versionMismatch"].is_boolean());
    let groups = &all.stage_result.groups;
    assert_eq!(groups.len(), 4);
    assert!(groups
        .iter()
        .all(|group| group.owner_library_ids.is_some() && group.version_mismatch == Some(false)));

    // shared: one group, two badges, two locations, one identity
    let shared = groups
        .iter()
        .find(|group| group.document.display_name == "shared.txt")
        .expect("shared group");
    let mut expected_owners = vec![fixture.library_a.clone(), fixture.library_b.clone()];
    expected_owners.sort();
    assert_eq!(
        shared.owner_library_ids.as_ref().unwrap(),
        &expected_owners,
        "both owners are retained, sorted and distinct"
    );
    assert_eq!(shared.location_count, 2);
    assert_eq!(shared.occurrence_count, 2);
    assert_eq!(shared.locations.len(), 2);

    // child narrow: the parent's complete matched documents, one snapshot
    let inv = all.investigation.id.clone();
    let root_stage = all.active_stage_id.clone();
    let child = combined_search(
        engine,
        Some(&inv),
        "invit",
        SearchMode::Prefix,
        false,
        SearchTarget::Narrow {
            after_stage_id: root_stage.clone(),
        },
    );
    assert_stage_counts(&child.stage_result, 4, 2, 2, 2, 2);
    assert_eq!(child.stage_result.scope_kind, ScopeKind::Documents);
    let child_names: Vec<String> = child
        .stage_result
        .groups
        .iter()
        .map(|group| group.document.display_name.clone())
        .collect();
    assert_eq!(child_names.len(), 2);
    assert!(child_names.contains(&"a.txt".to_string()));
    assert!(child_names.contains(&"shared.txt".to_string()));
    assert!(!child_names.contains(&"c.txt".to_string()));
    assert!(!child_names.contains(&"e.txt".to_string()));

    let saved = engine.get_investigation(&inv).unwrap();
    assert_eq!(saved.owner_kind, OwnerKind::AllLibraries);
    assert_eq!(saved.library_id, None);
    assert_eq!(saved.library_name, "All libraries");
    assert_eq!(saved.stages.len(), 2);
    let child_record = saved
        .stages
        .iter()
        .find(|stage| stage.id == child.active_stage_id)
        .unwrap();
    assert_eq!(child_record.parent_stage_id.as_deref(), Some(root_stage.as_str()));
    assert_eq!(child_record.library_index_revision, 0, "combined scalar revision is 0");

    let summaries = engine.list_investigations().unwrap();
    let summary = summaries.iter().find(|summary| summary.id == inv).unwrap();
    assert_eq!(summary.owner_kind, OwnerKind::AllLibraries);
    assert_eq!(summary.library_id, None);
    assert_eq!(summary.library_name, "All libraries");

    // snapshot columns: sorted member IDs, parallel revisions, 64-hex digest
    let (members_json, revisions_json, digest) = stage_snapshot_columns(engine, &root_stage);
    let mut members = vec![fixture.library_a.clone(), fixture.library_b.clone()];
    members.sort();
    assert_eq!(
        serde_json::from_str::<Vec<String>>(&members_json).unwrap(),
        members
    );
    let revisions: Vec<i64> = serde_json::from_str(&revisions_json).unwrap();
    assert_eq!(revisions.len(), 2);
    assert_eq!(digest.len(), 64);
    assert!(digest.chars().all(|c| c.is_ascii_hexdigit() && !c.is_ascii_uppercase()));
}

#[test]
fn combined_shared_owner_has_two_badges_one_group_and_one_copy() {
    let fixture = build_overlap_fixture();
    let engine = &fixture.engine;
    let all = combined_search(engine, None, "signal", SearchMode::Exact, false, SearchTarget::Global);
    let shared_groups: Vec<_> = all
        .stage_result
        .groups
        .iter()
        .filter(|group| group.document.display_name == "shared.txt")
        .collect();
    assert_eq!(shared_groups.len(), 1, "one group for one physical identity");
    let shared = shared_groups[0];
    assert_eq!(shared.owner_library_ids.as_ref().unwrap().len(), 2);

    let dest = TempDir::new().unwrap();
    let report = engine
        .copy_stage_documents(&all.active_stage_id, &dest.path().to_string_lossy())
        .unwrap();
    assert_eq!(report.copied.len(), 4, "one copy per matched representative");
    assert!(report.skipped.is_empty());
    assert!(report.errors.is_empty());
    let shared_copies: Vec<_> = report
        .copied
        .iter()
        .filter(|file| file.document_id == shared.document.id)
        .collect();
    assert_eq!(shared_copies.len(), 1, "the shared identity is copied once");
    let names: Vec<&str> = report
        .copied
        .iter()
        .map(|file| file.source_name.as_str())
        .collect();
    assert_eq!(names.iter().filter(|name| **name == "shared.txt").count(), 1);
    let entries: Vec<String> = fs::read_dir(dest.path())
        .unwrap()
        .map(|entry| entry.unwrap().file_name().to_string_lossy().to_string())
        .collect();
    assert_eq!(entries.len(), 4);
}

#[test]
fn combined_parent_narrowing_uses_complete_parent_matched_documents() {
    let fixture = build_overlap_fixture();
    let all = combined_search(&fixture.engine, None, "signal", SearchMode::Exact, false, SearchTarget::Global);
    let inv = all.investigation.id.clone();
    let root = all.active_stage_id.clone();
    // "invitation" is in shared's full content but not on a parent-matched
    // signal block; the child still searches the whole matched document.
    let child = combined_search(
        &fixture.engine,
        Some(&inv),
        "invitation",
        SearchMode::Exact,
        false,
        SearchTarget::Narrow {
            after_stage_id: root,
        },
    );
    assert_stage_counts(&child.stage_result, 4, 1, 1, 1, 3);
    assert_eq!(child.stage_result.groups.len(), 1);
    let group = &child.stage_result.groups[0];
    assert_eq!(group.document.display_name, "shared.txt");
    assert_eq!(group.document.block_count, 3);
    assert_eq!(group.locations.len(), 1);
    assert_eq!(group.locations[0].ordinal, 3, "the third block (invitation) is searched");
    assert_eq!(group.locations[0].occurrences[0].matched_text, "invitation");
}

#[test]
fn combined_same_name_and_duplicate_content_files_are_not_merged() {
    let data = TempDir::new().unwrap();
    let corpus = TempDir::new().unwrap();
    let a_root = corpus.path().join("A");
    let b_root = corpus.path().join("B");
    write_file(&a_root.join("sub1").join("report.txt"), "signal unique one\n");
    write_file(&a_root.join("dup1.txt"), "signal duplicate\n");
    write_file(&b_root.join("sub2").join("report.txt"), "signal unique two\n");
    write_file(&b_root.join("dup2.txt"), "signal duplicate\n");
    let engine = p0b_open_text_engine(data.path());
    let a = pc_add_library(&engine, "A", &[a_root.to_string_lossy().to_string()], true);
    refresh(&engine, &a);
    let b = pc_add_library(&engine, "B", &[b_root.to_string_lossy().to_string()], true);
    refresh(&engine, &b);

    let all = combined_search(&engine, None, "signal", SearchMode::Exact, false, SearchTarget::Global);
    // Different paths with the same name and copies with identical bytes are
    // distinct files and remain distinct groups.
    assert_stage_counts(&all.stage_result, 4, 4, 4, 4, 0);
    assert_eq!(all.stage_result.groups.len(), 4);
    assert!(all
        .stage_result
        .groups
        .iter()
        .all(|group| group.owner_library_ids.as_ref().unwrap().len() == 1));
    assert_eq!(
        all.stage_result
            .groups
            .iter()
            .filter(|group| group.document.display_name == "report.txt")
            .count(),
        2
    );
    assert_eq!(
        all.stage_result
            .groups
            .iter()
            .filter(|group| group.document.display_name == "dup1.txt"
                || group.document.display_name == "dup2.txt")
            .count(),
        2
    );
}

#[test]
fn combined_hardlink_aliases_are_one_document_with_latest_indexed_representative() {
    let data = TempDir::new().unwrap();
    let corpus = TempDir::new().unwrap();
    let a_root = corpus.path().join("A");
    let b_root = corpus.path().join("B");
    write_file(&a_root.join("orig.txt"), "signal alias\n");
    fs::create_dir_all(&b_root).unwrap();
    let orig = a_root.join("orig.txt");
    let alias = b_root.join("alias.txt");
    if fs::hard_link(&orig, &alias).is_err() {
        eprintln!("hard links are not supported on this test volume; skipping alias case");
        return;
    }
    let engine = p0b_open_text_engine(data.path());
    let a = pc_add_library(&engine, "A", &[a_root.to_string_lossy().to_string()], true);
    refresh(&engine, &a);
    let b = pc_add_library(&engine, "B", &[b_root.to_string_lossy().to_string()], true);
    refresh(&engine, &b);

    let all = combined_search(&engine, None, "signal", SearchMode::Exact, false, SearchTarget::Global);
    assert_stage_counts(&all.stage_result, 1, 1, 1, 1, 0);
    assert_eq!(all.stage_result.groups.len(), 1);
    let group = &all.stage_result.groups[0];
    let mut owners = vec![a.clone(), b.clone()];
    owners.sort();
    assert_eq!(group.owner_library_ids.as_ref().unwrap(), &owners);
    assert_eq!(group.version_mismatch, Some(false));

    // Expected representative: indexed_at desc (missing last), library_id asc, id asc.
    let conn = pd_open(engine.database_path());
    let mut rows: Vec<(Option<String>, String, String)> = {
        let mut statement = conn
            .prepare("SELECT indexed_at, library_id, id FROM documents WHERE status = 'indexed'")
            .unwrap();
        let rows = statement
            .query_map([], |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?)))
            .unwrap();
        rows.map(|row| row.unwrap()).collect()
    };
    rows.sort_by(|left, right| {
        let left_at = left.0.as_deref().filter(|value| !value.is_empty());
        let right_at = right.0.as_deref().filter(|value| !value.is_empty());
        let time = match (left_at, right_at) {
            (Some(x), Some(y)) => y.cmp(x),
            (Some(_), None) => std::cmp::Ordering::Less,
            (None, Some(_)) => std::cmp::Ordering::Greater,
            (None, None) => std::cmp::Ordering::Equal,
        };
        time.then_with(|| left.1.cmp(&right.1))
            .then_with(|| left.2.cmp(&right.2))
    });
    assert_eq!(rows.len(), 2);
    assert_eq!(
        group.document.id, rows[0].2,
        "the latest indexed hard-link alias is the single representative"
    );

    let dest = TempDir::new().unwrap();
    let report = engine
        .copy_stage_documents(&all.active_stage_id, &dest.path().to_string_lossy())
        .unwrap();
    assert_eq!(report.copied.len(), 1, "one physical identity copies once");
}

#[test]
fn combined_physical_and_path_fallback_identities_never_cross_merge() {
    let fixture = build_overlap_fixture();
    let engine = &fixture.engine;
    let all = combined_search(engine, None, "signal", SearchMode::Exact, false, SearchTarget::Global);
    assert_stage_counts(&all.stage_result, 6, 4, 5, 6, 2);

    // Clear the stored physical key on B's shared owner row (test-only raw
    // write, no revision bump). A's shared row keeps its physical key.
    let shared_b = document_id_by_name(engine, &fixture.library_b, "shared.txt");
    {
        let conn = pd_open(engine.database_path());
        conn.execute(
            "UPDATE documents SET physical_file_key = NULL WHERE id = ?1",
            [&shared_b],
        )
        .unwrap();
    }
    let detail = engine.get_investigation(&all.investigation.id).unwrap();
    assert!(detail
        .refresh_note
        .as_deref()
        .unwrap_or("")
        .contains("All libraries scope was rechecked"));
    let view = engine.get_stage_view(&all.active_stage_id).unwrap();
    // The fallback row is a separate identity: shared appears twice and all
    // of its signal blocks are counted for the two distinct groups.
    assert_stage_counts(&view.stage_result, 7, 5, 7, 8, 2);
    let shared_groups: Vec<_> = view
        .stage_result
        .groups
        .iter()
        .filter(|group| group.document.display_name == "shared.txt")
        .collect();
    assert_eq!(shared_groups.len(), 2);
    let owner_sets: Vec<Vec<String>> = shared_groups
        .iter()
        .map(|group| group.owner_library_ids.clone().unwrap())
        .collect();
    assert!(owner_sets.contains(&vec![fixture.library_a.clone()]));
    assert!(owner_sets.contains(&vec![fixture.library_b.clone()]));

    let overview = engine.get_combined_overview().unwrap();
    assert_eq!(overview.path_fallback_documents, 1, "fallback identity is visibly counted");
    assert_eq!(overview.coverage.total_documents, 7);
    assert_eq!(overview.coverage.searchable, 7);
    assert_eq!(overview.searchable_documents, 7);
}

#[test]
fn combined_pending_owner_of_indexed_path_is_indexed_in_coverage_not_waiting() {
    let fixture = build_overlap_fixture();
    let engine = &fixture.engine;
    let all = combined_search(engine, None, "signal", SearchMode::Exact, false, SearchTarget::Global);
    let overview_before = engine.get_combined_overview().unwrap();
    assert_eq!(overview_before.coverage.total_documents, 6);
    assert_eq!(overview_before.coverage.pending, 0);

    // Add the same physical shared file as a pending owner in a new library C.
    let added = engine
        .add_sources(
            None,
            Some("Library C"),
            &[fixture.shared_path.to_string_lossy().to_string()],
            false,
        )
        .unwrap();
    let library_c = added.library.id.clone();
    assert_eq!(added.total_added_documents, 1);
    assert!(added.needs_indexing);

    let overview = engine.get_combined_overview().unwrap();
    assert_eq!(overview.library_count, 3);
    assert_eq!(
        overview.coverage.total_documents, 6,
        "pending owner of an indexed path does not add a document"
    );
    assert_eq!(
        overview.coverage.pending, 0,
        "indexed wins over pending in the selected coverage status"
    );
    assert_eq!(overview.coverage.changed, 0);
    assert_eq!(overview.searchable_documents, 6);
    let shared_mixed = overview
        .mixed_statuses
        .iter()
        .find(|mixed| mixed.display_name == "shared.txt")
        .expect("pending owner is kept in mixed detail");
    assert_eq!(shared_mixed.status, DocumentStatus::Indexed);
    assert_eq!(shared_mixed.owners.len(), 3);
    let owner_ids: Vec<String> = shared_mixed
        .owners
        .iter()
        .map(|owner| owner.library_id.clone())
        .collect();
    let mut sorted_ids = owner_ids.clone();
    sorted_ids.sort();
    assert_eq!(owner_ids, sorted_ids, "owners are sorted by library then document id");
    let c_owner = shared_mixed
        .owners
        .iter()
        .find(|owner| owner.library_id == library_c)
        .unwrap();
    assert_eq!(c_owner.status, DocumentStatus::Pending);

    // The combined view reconciles to the changed snapshot; counts unchanged.
    let view = engine.get_stage_view(&all.active_stage_id).unwrap();
    assert_stage_counts(&view.stage_result, 6, 4, 5, 6, 2);
    let shared = view
        .stage_result
        .groups
        .iter()
        .find(|group| group.document.display_name == "shared.txt")
        .unwrap();
    let mut owners = vec![fixture.library_a.clone(), fixture.library_b.clone(), library_c.clone()];
    owners.sort();
    assert_eq!(shared.owner_library_ids.as_ref().unwrap(), &owners);
    assert_eq!(
        shared.version_mismatch,
        Some(false),
        "a pending owner does not create an indexed version mismatch"
    );

    // Creating C selected C and cleared the active pointer; no auto-open.
    let bootstrap = engine.bootstrap().unwrap();
    assert_eq!(
        bootstrap.active_scope,
        ActiveScope::Library {
            library_id: library_c
        }
    );
    assert!(bootstrap.active_investigation.is_none());
}

#[test]
fn combined_version_mismatch_compares_only_indexed_versions() {
    let fixture = build_overlap_fixture();
    let engine = &fixture.engine;
    let shared_b = document_id_by_name(engine, &fixture.library_b, "shared.txt");
    // indexed_at alone is not part of the indexed version tuple.
    {
        let conn = pd_open(engine.database_path());
        conn.execute(
            "UPDATE documents SET indexed_at = '2099-01-01T00:00:00.000Z' WHERE id = ?1",
            [&shared_b],
        )
        .unwrap();
    }
    let first = combined_search(engine, None, "signal", SearchMode::Exact, false, SearchTarget::Global);
    let shared = first
        .stage_result
        .groups
        .iter()
        .find(|group| group.document.display_name == "shared.txt")
        .unwrap();
    assert_eq!(shared.version_mismatch, Some(false));
    assert_eq!(
        shared.document.id, shared_b,
        "newest indexed_at selects the representative, not the first library"
    );

    // A differing indexed version tuple (text shape) is a mismatch.
    {
        let conn = pd_open(engine.database_path());
        conn.execute(
            "UPDATE documents SET text_chars = text_chars + 1 WHERE id = ?1",
            [&shared_b],
        )
        .unwrap();
    }
    let view = engine.get_stage_view(&first.active_stage_id).unwrap();
    let shared = view
        .stage_result
        .groups
        .iter()
        .find(|group| group.document.display_name == "shared.txt")
        .unwrap();
    assert_eq!(shared.version_mismatch, Some(true));
    assert_eq!(shared.document.id, shared_b);
    let overview = engine.get_combined_overview().unwrap();
    let mixed = overview
        .mixed_statuses
        .iter()
        .find(|mixed| mixed.display_name == "shared.txt")
        .expect("version mismatch is reported in mixed statuses");
    assert!(mixed.version_mismatch);
    let other_groups_clean = view
        .stage_result
        .groups
        .iter()
        .filter(|group| group.document.display_name != "shared.txt")
        .all(|group| group.version_mismatch == Some(false));
    assert!(other_groups_clean);

    // Pending owner is a coverage discrepancy, not a version mismatch.
    {
        let conn = pd_open(engine.database_path());
        conn.execute(
            "UPDATE documents SET text_chars = text_chars - 1 WHERE id = ?1",
            [&shared_b],
        )
        .unwrap();
    }
    let added = engine
        .add_sources(
            None,
            Some("Library C"),
            &[fixture.shared_path.to_string_lossy().to_string()],
            false,
        )
        .unwrap();
    assert_eq!(added.total_added_documents, 1);
    let with_pending =
        combined_search(engine, None, "signal", SearchMode::Exact, false, SearchTarget::Global);
    let shared = with_pending
        .stage_result
        .groups
        .iter()
        .find(|group| group.document.display_name == "shared.txt")
        .unwrap();
    assert_eq!(shared.version_mismatch, Some(false));
}

#[test]
fn combined_pending_source_without_revision_bump_invalidates_stage_snapshot() {
    let fixture = build_overlap_fixture();
    let engine = &fixture.engine;
    let all = combined_search(engine, None, "signal", SearchMode::Exact, false, SearchTarget::Global);
    let inv = all.investigation.id.clone();
    let stage = all.active_stage_id.clone();
    let (_, revisions_before, digest_before) = stage_snapshot_columns(engine, &stage);
    let revision_before = pd_library_revision(&pd_open(engine.database_path()), &fixture.library_b);

    // Add a pending source to existing B; do not refresh.
    let pending = fixture.corpus.path().join("pending-extra.txt");
    write_file(&pending, "signal pending\n");
    let added = engine
        .add_sources(
            Some(&fixture.library_b),
            None,
            &[pending.to_string_lossy().to_string()],
            false,
        )
        .unwrap();
    assert_eq!(added.total_added_documents, 1);
    assert!(added.needs_indexing);
    let revision_after = pd_library_revision(&pd_open(engine.database_path()), &fixture.library_b);
    assert_eq!(revision_before, revision_after, "pending addition does not bump the revision");

    let detail = engine.get_investigation(&inv).unwrap();
    let note = detail.refresh_note.clone().unwrap_or_default();
    assert!(
        note.contains("All libraries scope was rechecked"),
        "unexpected reconcile note: {note}"
    );
    let (_, revisions_after, digest_after) = stage_snapshot_columns(engine, &stage);
    assert_eq!(revisions_before, revisions_after, "member revisions did not change");
    assert_ne!(
        digest_before, digest_after,
        "document-state digest must change for the pending row"
    );

    let view = engine.get_stage_view(&stage).unwrap();
    assert_stage_counts(&view.stage_result, 6, 4, 5, 6, 2);
    assert!(!view
        .stage_result
        .groups
        .iter()
        .any(|group| group.document.display_name == "pending-extra.txt"));
    let overview = engine.get_combined_overview().unwrap();
    assert_eq!(overview.coverage.pending, 1);
    assert_eq!(overview.coverage.total_documents, 7);
}

#[test]
fn combined_direct_status_change_without_revision_bump_invalidates_stage_snapshot() {
    let fixture = build_overlap_fixture();
    let engine = &fixture.engine;
    let all = combined_search(engine, None, "signal", SearchMode::Exact, false, SearchTarget::Global);
    let inv = all.investigation.id.clone();
    let stage = all.active_stage_id.clone();
    let b_doc = document_id_by_name(engine, &fixture.library_a, "b.txt");
    let revision_before = pd_library_revision(&pd_open(engine.database_path()), &fixture.library_a);
    {
        let conn = pd_open(engine.database_path());
        conn.execute("UPDATE documents SET status = 'changed' WHERE id = ?1", [&b_doc])
            .unwrap();
    }
    let revision_after = pd_library_revision(&pd_open(engine.database_path()), &fixture.library_a);
    assert_eq!(revision_before, revision_after);

    let detail = engine.get_investigation(&inv).unwrap();
    assert!(detail
        .refresh_note
        .as_deref()
        .unwrap_or("")
        .contains("All libraries scope was rechecked"));
    let view = engine.get_stage_view(&stage).unwrap();
    // b.txt is no longer searchable; its identity remains as a changed group.
    assert_stage_counts(&view.stage_result, 5, 3, 4, 4, 2);
    let overview = engine.get_combined_overview().unwrap();
    assert_eq!(overview.coverage.changed, 1);
    assert_eq!(overview.coverage.searchable, 5);

    // Restoring the status reconciles back to the original counts.
    {
        let conn = pd_open(engine.database_path());
        conn.execute("UPDATE documents SET status = 'indexed' WHERE id = ?1", [&b_doc])
            .unwrap();
    }
    let view = engine.get_stage_view(&stage).unwrap();
    assert_stage_counts(&view.stage_result, 6, 4, 5, 6, 2);
}

#[test]
fn combined_representative_deletion_promotes_remaining_owner_and_reconciles() {
    let fixture = build_overlap_fixture();
    let engine = &fixture.engine;
    let shared_b = document_id_by_name(engine, &fixture.library_b, "shared.txt");
    let shared_a = document_id_by_name(engine, &fixture.library_a, "shared.txt");
    // Make B's shared row the latest indexed representative.
    {
        let conn = pd_open(engine.database_path());
        conn.execute(
            "UPDATE documents SET indexed_at = '2099-01-01T00:00:00.000Z' WHERE id = ?1",
            [&shared_b],
        )
        .unwrap();
    }
    let all = combined_search(engine, None, "signal", SearchMode::Exact, false, SearchTarget::Global);
    let shared = all
        .stage_result
        .groups
        .iter()
        .find(|group| group.document.display_name == "shared.txt")
        .unwrap();
    assert_eq!(shared.document.id, shared_b);
    assert_eq!(shared.version_mismatch, Some(false));
    let inv = all.investigation.id.clone();
    let stage = all.active_stage_id.clone();

    // Remove B's direct shared source: its shared document row is deleted and
    // B's revision bumps. A's shared owner remains indexed.
    let shared_source_b = {
        let conn = pd_open(engine.database_path());
        conn.query_row(
            "SELECT id FROM sources WHERE library_id = ?1 AND kind = 'file'",
            [&fixture.library_b],
            |row| row.get::<_, String>(0),
        )
        .unwrap()
    };
    engine.remove_source(&shared_source_b).unwrap();

    let detail = engine.get_investigation(&inv).unwrap();
    let note = detail.refresh_note.clone().unwrap_or_default();
    assert!(
        note.contains("All libraries scope was rechecked"),
        "unexpected reconcile note: {note}"
    );
    assert!(
        note.contains("nodes changed"),
        "same totals with different matched IDs must report changed nodes: {note}"
    );
    let view = engine.get_stage_view(&stage).unwrap();
    assert_stage_counts(&view.stage_result, 6, 4, 5, 6, 2);
    let shared = view
        .stage_result
        .groups
        .iter()
        .find(|group| group.document.display_name == "shared.txt")
        .unwrap();
    assert_eq!(shared.document.id, shared_a, "remaining indexed owner is promoted");
    assert_eq!(
        shared.owner_library_ids.as_ref().unwrap(),
        &vec![fixture.library_a.clone()]
    );
    let matched_ids: Vec<String> = view
        .stage_result
        .groups
        .iter()
        .map(|group| group.document.id.clone())
        .collect();
    assert!(matched_ids.contains(&shared_a));
    assert!(!matched_ids.contains(&shared_b));
}

#[test]
fn combined_investigation_survives_member_deletion() {
    let fixture = build_overlap_fixture();
    let engine = &fixture.engine;
    let d_root = fixture.corpus.path().join("D");
    write_file(&d_root.join("f.txt"), "signal gamma\n");
    let d = pc_add_library(engine, "Library D", &[d_root.to_string_lossy().to_string()], true);
    refresh(engine, &d);

    let all = combined_search(engine, None, "signal", SearchMode::Exact, false, SearchTarget::Global);
    assert_stage_counts(&all.stage_result, 7, 5, 6, 7, 2);
    let inv = all.investigation.id.clone();
    let stage = all.active_stage_id.clone();
    // Create a combined undo snapshot through an edit.
    let edited = combined_search(
        engine,
        Some(&inv),
        "signal",
        SearchMode::Exact,
        false,
        SearchTarget::Edit {
            stage_id: stage.clone(),
        },
    );
    assert!(edited.undo_available);
    assert_eq!(undo_row_count(engine, &inv), 1);

    engine.delete_library(&d).unwrap();
    {
        let conn = pd_open(engine.database_path());
        let owner_kind: String = conn
            .query_row(
                "SELECT owner_kind FROM investigations WHERE id = ?1",
                [&inv],
                |row| row.get(0),
            )
            .unwrap();
        assert_eq!(owner_kind, "all_libraries");
        let stage_count: i64 = conn
            .query_row(
                "SELECT COUNT(*) FROM stages WHERE investigation_id = ?1",
                [&inv],
                |row| row.get(0),
            )
            .unwrap();
        assert_eq!(stage_count, 1, "combined stages are never cascade-deleted by a member");
    }
    assert_eq!(undo_row_count(engine, &inv), 0, "membership change clears combined undo");
    assert_eq!(pc_setting(engine, "last_active_scope_kind").as_deref(), Some("all_libraries"));
    assert_eq!(
        pc_setting(engine, "last_active_investigation_id").as_deref(),
        Some(inv.as_str())
    );
    assert_eq!(pc_setting(engine, "last_active_library_id"), None);

    // Reconciliation against the current members drops D's documents.
    let view = engine.get_stage_view(&stage).unwrap();
    assert_stage_counts(&view.stage_result, 6, 4, 5, 6, 2);
    assert_eq!(view.investigation.owner_kind, OwnerKind::AllLibraries);
    let (members, revisions, digest) = stage_snapshot_columns(engine, &stage);
    let mut expected = vec![fixture.library_a.clone(), fixture.library_b.clone()];
    expected.sort();
    assert_eq!(
        serde_json::from_str::<Vec<String>>(&members).unwrap(),
        expected
    );
    assert_eq!(serde_json::from_str::<Vec<i64>>(&revisions).unwrap().len(), 2);
    assert_eq!(digest.len(), 64);
    // Surviving member libraries' own investigations are untouched.
    let a_single = search(engine, None, &fixture.library_a, "signal", SearchMode::Exact, false, SearchTarget::Global);
    assert_stage_counts(&a_single.stage_result, 4, 3, 4, 5, 1);
}

#[test]
fn deleting_combined_member_below_two_falls_back_and_preserves_dormant_trees() {
    let fixture = build_overlap_fixture();
    let engine = &fixture.engine;
    let all = combined_search(engine, None, "signal", SearchMode::Exact, false, SearchTarget::Global);
    let inv = all.investigation.id.clone();
    let stage = all.active_stage_id.clone();
    let before_detail = serde_json::to_value(engine.get_investigation(&inv).unwrap()).unwrap();
    let before_rows = p0b_stage_rows(engine, &inv);
    let before_digest = stage_snapshot_columns(engine, &stage);

    engine.delete_library(&fixture.library_b).unwrap();
    assert_eq!(pc_setting(engine, "last_active_scope_kind").as_deref(), Some("library"));
    assert_eq!(
        pc_setting(engine, "last_active_library_id").as_deref(),
        Some(fixture.library_a.as_str())
    );
    assert_eq!(pc_setting(engine, "last_active_investigation_id"), None);
    let bootstrap = engine.bootstrap().unwrap();
    assert_eq!(
        bootstrap.active_scope,
        ActiveScope::Library {
            library_id: fixture.library_a.clone()
        }
    );
    assert!(bootstrap.active_library.is_some());
    assert!(bootstrap.active_investigation.is_none());
    assert!(
        bootstrap.investigations.iter().all(|summary| summary.id != inv),
        "combined summaries are hidden below two members"
    );
    {
        let conn = pd_open(engine.database_path());
        let exists: i64 = conn
            .query_row(
                "SELECT COUNT(*) FROM investigations
                 WHERE id = ?1 AND owner_kind = 'all_libraries' AND library_id IS NULL",
                [&inv],
                |row| row.get(0),
            )
            .unwrap();
        assert_eq!(exists, 1, "the combined row is preserved, not deleted or retargeted");
    }

    // Dormant read is read-only: no reconcile and no mutation.
    let dormant_detail = engine.get_investigation(&inv).unwrap();
    assert_eq!(dormant_detail.owner_kind, OwnerKind::AllLibraries);
    assert_eq!(dormant_detail.library_id, None);
    assert_eq!(dormant_detail.library_name, "All libraries");
    assert_eq!(
        serde_json::to_value(&dormant_detail).unwrap(),
        before_detail,
        "dormant read must not mutate the tree, timestamps, note or selection"
    );
    assert_eq!(p0b_stage_rows(engine, &inv), before_rows);
    assert_eq!(stage_snapshot_columns(engine, &stage), before_digest);

    // Mutation entry points reject the dormant scope clearly.
    let set_active_error = engine.set_active_investigation(Some(&inv)).unwrap_err();
    let activate_error = engine.activate_all_libraries().unwrap_err();
    let search_error = engine
        .run_search(&SearchRequest {
            investigation_id: Some(inv.clone()),
            owner_kind: Some(OwnerKind::AllLibraries),
            library_id: None,
            query: "signal".into(),
            mode: SearchMode::Exact,
            match_case: false,
            target: SearchTarget::Global,
        })
        .unwrap_err();
    for error in [set_active_error, activate_error, search_error] {
        let message = error.to_string();
        assert!(
            message.contains("at least two libraries") || message.contains("fewer than two libraries"),
            "unexpected dormant rejection message: {message}"
        );
    }
    assert!(engine.list_investigations().unwrap().iter().all(|summary| summary.id != inv));

    // Restore a second real member: the old search becomes visible but is not
    // auto-opened; opening it later reconciles against current membership.
    let c_root = fixture.corpus.path().join("C-restored");
    write_file(&c_root.join("z.txt"), "signal zeta\n");
    let c = pc_add_library(engine, "Library C", &[c_root.to_string_lossy().to_string()], true);
    refresh(engine, &c);
    let bootstrap = engine.bootstrap().unwrap();
    assert_eq!(
        bootstrap.active_scope,
        ActiveScope::Library {
            library_id: c.clone()
        }
    );
    assert!(bootstrap.active_investigation.is_none());
    let summaries = engine.list_investigations().unwrap();
    assert!(summaries
        .iter()
        .any(|summary| summary.id == inv && summary.owner_kind == OwnerKind::AllLibraries));

    engine.set_active_investigation(Some(&inv)).unwrap();
    let view = engine.get_stage_view(&stage).unwrap();
    // Members are A and C (C has z.txt): 5 identities, 4 matched.
    assert_stage_counts(&view.stage_result, 5, 4, 5, 6, 1);
    let (members, revisions, _) = stage_snapshot_columns(engine, &stage);
    let mut expected = vec![fixture.library_a.clone(), c.clone()];
    expected.sort();
    assert_eq!(
        serde_json::from_str::<Vec<String>>(&members).unwrap(),
        expected
    );
    assert_eq!(serde_json::from_str::<Vec<i64>>(&revisions).unwrap().len(), 2);
}

#[test]
fn bootstrap_active_scope_is_explicit_for_empty_library_and_all_libraries() {
    let data = TempDir::new().unwrap();
    let corpus = TempDir::new().unwrap();
    let engine = p0b_open_text_engine(data.path());
    let bootstrap = engine.bootstrap().unwrap();
    assert_eq!(bootstrap.active_scope, ActiveScope::Empty);
    assert!(bootstrap.active_library.is_none());
    assert!(bootstrap.active_investigation.is_none());
    assert_eq!(
        serde_json::to_value(&bootstrap).unwrap()["activeScope"],
        serde_json::json!({"kind": "empty"})
    );
    assert_eq!(pc_setting(&engine, "last_active_scope_kind").as_deref(), Some("empty"));
    assert_eq!(pc_setting(&engine, "last_active_library_id"), None);

    let a_root = corpus.path().join("A");
    write_file(&a_root.join("a.txt"), "signal a\n");
    let a = pc_add_library(&engine, "Library A", &[a_root.to_string_lossy().to_string()], true);
    refresh(&engine, &a);
    let bootstrap = engine.bootstrap().unwrap();
    assert_eq!(
        bootstrap.active_scope,
        ActiveScope::Library {
            library_id: a.clone()
        }
    );
    assert_eq!(bootstrap.active_library.as_ref().unwrap().library.id, a);
    assert_eq!(pc_setting(&engine, "last_active_scope_kind").as_deref(), Some("library"));

    // All libraries requires two real members.
    let error = engine.activate_all_libraries().unwrap_err();
    assert!(error.to_string().contains("at least two libraries"));

    let b_root = corpus.path().join("B");
    write_file(&b_root.join("b.txt"), "signal b\n");
    let b = pc_add_library(&engine, "Library B", &[b_root.to_string_lossy().to_string()], true);
    refresh(&engine, &b);
    let overview = engine.activate_all_libraries().unwrap();
    assert_eq!(overview.library_count, 2);
    assert_eq!(overview.searchable_documents, 2);
    assert_eq!(overview.coverage.total_documents, 2);
    assert_eq!(overview.member_library_ids.len(), 2);
    assert_eq!(pc_setting(&engine, "last_active_scope_kind").as_deref(), Some("all_libraries"));
    assert_eq!(pc_setting(&engine, "last_active_library_id"), None);
    assert_eq!(pc_setting(&engine, "last_active_investigation_id"), None);

    let bootstrap = engine.bootstrap().unwrap();
    assert_eq!(bootstrap.active_scope, ActiveScope::AllLibraries);
    assert!(bootstrap.active_library.is_none());
    assert!(bootstrap.active_investigation.is_none());
    assert_eq!(
        serde_json::to_value(&bootstrap).unwrap()["activeScope"],
        serde_json::json!({"kind": "all_libraries"})
    );

    // set_active_investigation(None) preserves the combined draft scope.
    engine.set_active_investigation(None).unwrap();
    let bootstrap = engine.bootstrap().unwrap();
    assert_eq!(bootstrap.active_scope, ActiveScope::AllLibraries);
    assert!(bootstrap.active_library.is_none());

    // Activating one library returns to explicit library scope.
    engine.activate_library(&a).unwrap();
    let bootstrap = engine.bootstrap().unwrap();
    assert_eq!(
        bootstrap.active_scope,
        ActiveScope::Library {
            library_id: a.clone()
        }
    );
    assert_eq!(
        serde_json::to_value(&bootstrap).unwrap()["activeScope"],
        serde_json::json!({"kind": "library", "library_id": a.clone()})
    );
    assert_eq!(bootstrap.active_library.as_ref().unwrap().library.id, a);
    assert_eq!(pc_setting(&engine, "last_active_scope_kind").as_deref(), Some("library"));
}

#[test]
fn bootstrap_never_infers_all_libraries_from_missing_library_id() {
    let fixture = build_overlap_fixture();
    let engine = &fixture.engine;
    {
        let conn = pd_open(engine.database_path());
        conn.execute(
            "DELETE FROM settings WHERE key IN
                ('last_active_scope_kind','last_active_library_id','last_active_investigation_id')",
            [],
        )
        .unwrap();
    }
    let bootstrap = engine.bootstrap().unwrap();
    assert!(
        matches!(bootstrap.active_scope, ActiveScope::Library { .. }),
        "missing library id must never mean All libraries: {:?}",
        bootstrap.active_scope
    );
    assert!(bootstrap.active_library.is_some());
    assert_eq!(pc_setting(engine, "last_active_scope_kind").as_deref(), Some("library"));

    // Unknown kind, a missing library pointer and a missing investigation
    // pointer still choose a valid library, never All libraries.
    {
        let conn = pd_open(engine.database_path());
        conn.execute(
            "INSERT INTO settings(key, value) VALUES ('last_active_scope_kind','garbage')
             ON CONFLICT(key) DO UPDATE SET value = excluded.value",
            [],
        )
        .unwrap();
        conn.execute(
            "INSERT INTO settings(key, value) VALUES ('last_active_library_id','missing-library')
             ON CONFLICT(key) DO UPDATE SET value = excluded.value",
            [],
        )
        .unwrap();
        conn.execute(
            "INSERT INTO settings(key, value) VALUES ('last_active_investigation_id','missing-investigation')
             ON CONFLICT(key) DO UPDATE SET value = excluded.value",
            [],
        )
        .unwrap();
    }
    let bootstrap = engine.bootstrap().unwrap();
    assert!(matches!(bootstrap.active_scope, ActiveScope::Library { .. }));
    assert!(bootstrap.active_investigation.is_none());

    // An explicit all_libraries kind with only one library falls back too.
    let data = TempDir::new().unwrap();
    let corpus = TempDir::new().unwrap();
    let single = p0b_open_text_engine(data.path());
    let a_root = corpus.path().join("A");
    write_file(&a_root.join("a.txt"), "signal a\n");
    let a = pc_add_library(&single, "Only", &[a_root.to_string_lossy().to_string()], true);
    refresh(&single, &a);
    {
        let conn = pd_open(single.database_path());
        conn.execute(
            "UPDATE settings SET value = 'all_libraries' WHERE key = 'last_active_scope_kind'",
            [],
        )
        .unwrap();
        conn.execute("DELETE FROM settings WHERE key = 'last_active_library_id'", [])
            .unwrap();
    }
    let bootstrap = single.bootstrap().unwrap();
    assert_eq!(
        bootstrap.active_scope,
        ActiveScope::Library {
            library_id: a.clone()
        }
    );
    assert!(bootstrap.active_library.is_some());
    assert!(bootstrap.active_investigation.is_none());
}

#[test]
fn combined_search_requires_explicit_owner_kind_and_rejects_library_id() {
    let fixture = build_overlap_fixture();
    let engine = &fixture.engine;
    let run = |owner_kind: Option<OwnerKind>, library_id: Option<String>| {
        engine.run_search(&SearchRequest {
            investigation_id: None,
            owner_kind,
            library_id,
            query: "signal".into(),
            mode: SearchMode::Exact,
            match_case: false,
            target: SearchTarget::Global,
        })
    };
    assert!(matches!(
        run(None, None).unwrap_err(),
        cluedocs_core::ClueDocsError::InvalidQuery(_)
    ));
    assert!(matches!(
        run(Some(OwnerKind::Library), None).unwrap_err(),
        cluedocs_core::ClueDocsError::InvalidQuery(_)
    ));
    assert!(matches!(
        run(Some(OwnerKind::AllLibraries), Some(fixture.library_a.clone())).unwrap_err(),
        cluedocs_core::ClueDocsError::InvalidQuery(_)
    ));

    // Legacy single-library request without owner kind still works.
    let legacy = run(None, Some(fixture.library_a.clone())).unwrap();
    assert_eq!(legacy.investigation.owner_kind, OwnerKind::Library);
    assert_stage_counts(&legacy.stage_result, 4, 3, 4, 5, 1);
    let explicit = run(Some(OwnerKind::Library), Some(fixture.library_a.clone())).unwrap();
    assert_stage_counts(&explicit.stage_result, 4, 3, 4, 5, 1);

    let combined = run(Some(OwnerKind::AllLibraries), None).unwrap();
    assert_stage_counts(&combined.stage_result, 6, 4, 5, 6, 2);
    assert_eq!(combined.investigation.owner_kind, OwnerKind::AllLibraries);

    // AllLibraries with fewer than two members is rejected clearly.
    let data = TempDir::new().unwrap();
    let corpus = TempDir::new().unwrap();
    let single_engine = p0b_open_text_engine(data.path());
    let root = corpus.path().join("A");
    write_file(&root.join("a.txt"), "signal\n");
    let a = pc_add_library(&single_engine, "A", &[root.to_string_lossy().to_string()], true);
    refresh(&single_engine, &a);
    let error = single_engine
        .run_search(&SearchRequest {
            investigation_id: None,
            owner_kind: Some(OwnerKind::AllLibraries),
            library_id: None,
            query: "signal".into(),
            mode: SearchMode::Exact,
            match_case: false,
            target: SearchTarget::Global,
        })
        .unwrap_err();
    assert!(error.to_string().contains("at least two libraries"));
}

#[test]
fn search_resolves_existing_scope_from_stored_ownership_and_rejects_mismatch() {
    let fixture = build_overlap_fixture();
    let engine = &fixture.engine;
    let combined = combined_search(engine, None, "signal", SearchMode::Exact, false, SearchTarget::Global);
    let combined_inv = combined.investigation.id.clone();

    // Omitted request scope uses the stored All-libraries owner.
    let added = engine
        .run_search(&SearchRequest {
            investigation_id: Some(combined_inv.clone()),
            owner_kind: None,
            library_id: None,
            query: "invit".into(),
            mode: SearchMode::Prefix,
            match_case: false,
            target: SearchTarget::Global,
        })
        .unwrap();
    assert_eq!(added.investigation.owner_kind, OwnerKind::AllLibraries);
    assert_eq!(added.investigation.library_id, None);
    assert_eq!(added.investigation.stages.len(), 2);

    // Any supplied scope that differs is rejected.
    let mismatches = [
        SearchRequest {
            investigation_id: Some(combined_inv.clone()),
            owner_kind: None,
            library_id: Some(fixture.library_a.clone()),
            query: "signal".into(),
            mode: SearchMode::Exact,
            match_case: false,
            target: SearchTarget::Global,
        },
        SearchRequest {
            investigation_id: Some(combined_inv.clone()),
            owner_kind: Some(OwnerKind::Library),
            library_id: Some(fixture.library_a.clone()),
            query: "signal".into(),
            mode: SearchMode::Exact,
            match_case: false,
            target: SearchTarget::Global,
        },
        SearchRequest {
            investigation_id: Some(combined_inv.clone()),
            owner_kind: Some(OwnerKind::AllLibraries),
            library_id: Some(fixture.library_a.clone()),
            query: "signal".into(),
            mode: SearchMode::Exact,
            match_case: false,
            target: SearchTarget::Global,
        },
        SearchRequest {
            investigation_id: Some(combined_inv.clone()),
            owner_kind: Some(OwnerKind::Library),
            library_id: None,
            query: "signal".into(),
            mode: SearchMode::Exact,
            match_case: false,
            target: SearchTarget::Global,
        },
    ];
    for request in mismatches {
        assert!(
            engine.run_search(&request).is_err(),
            "mismatched request scope must be rejected: {request:?}"
        );
    }
    let matching = engine
        .run_search(&SearchRequest {
            investigation_id: Some(combined_inv.clone()),
            owner_kind: Some(OwnerKind::AllLibraries),
            library_id: None,
            query: "signal".into(),
            mode: SearchMode::Exact,
            match_case: false,
            target: SearchTarget::Global,
        })
        .unwrap();
    assert_eq!(matching.investigation.stages.len(), 3);

    // Single-library existing investigation: omitted scope uses stored owner;
    // another library or All libraries is rejected.
    let single = search(engine, None, &fixture.library_a, "signal", SearchMode::Exact, false, SearchTarget::Global);
    let single_inv = single.investigation.id.clone();
    let resolved = engine
        .run_search(&SearchRequest {
            investigation_id: Some(single_inv.clone()),
            owner_kind: None,
            library_id: None,
            query: "signal".into(),
            mode: SearchMode::Exact,
            match_case: false,
            target: SearchTarget::Global,
        })
        .unwrap();
    assert_eq!(resolved.investigation.owner_kind, OwnerKind::Library);
    assert_eq!(
        resolved.investigation.library_id.as_deref(),
        Some(fixture.library_a.as_str())
    );
    assert_eq!(resolved.investigation.stages.len(), 2);
    let mismatch = engine
        .run_search(&SearchRequest {
            investigation_id: Some(single_inv.clone()),
            owner_kind: None,
            library_id: Some(fixture.library_b.clone()),
            query: "signal".into(),
            mode: SearchMode::Exact,
            match_case: false,
            target: SearchTarget::Global,
        })
        .unwrap_err();
    assert!(mismatch.to_string().contains("different library"));
    let kind_mismatch = engine
        .run_search(&SearchRequest {
            investigation_id: Some(single_inv),
            owner_kind: Some(OwnerKind::AllLibraries),
            library_id: None,
            query: "signal".into(),
            mode: SearchMode::Exact,
            match_case: false,
            target: SearchTarget::Global,
        })
        .unwrap_err();
    assert!(kind_mismatch.to_string().contains("different scope"));
}

#[test]
fn combined_undo_restores_snapshot_and_reconciles_if_members_changed() {
    let fixture = build_overlap_fixture();
    let engine = &fixture.engine;
    let first = combined_search(engine, None, "signal", SearchMode::Exact, false, SearchTarget::Global);
    let inv = first.investigation.id.clone();
    let stage = first.active_stage_id.clone();
    let baseline = combined_projection(&first.stage_result);

    let edited = combined_search(
        engine,
        Some(&inv),
        "invit",
        SearchMode::Prefix,
        false,
        SearchTarget::Edit {
            stage_id: stage.clone(),
        },
    );
    // Root edit re-scans all six indexed documents: a (invited), c, shared, e
    // all match prefix "invit"; b and d do not.
    assert_stage_counts(&edited.stage_result, 6, 4, 4, 4, 2);
    assert!(edited.undo_available);
    let undone = engine.undo_last_action(&inv).unwrap();
    assert_eq!(undone.investigation.stages.len(), 1);
    let restored = engine.get_stage_view(&stage).unwrap().stage_result;
    assert_eq!(combined_projection(&restored), baseline);
    assert!(undone.notice.as_deref().unwrap_or("").contains("Undid"));

    // Create an undo snapshot, then change membership without the API undo
    // invalidation (raw library insert); undo must restore and reconcile.
    let edited_again = combined_search(
        engine,
        Some(&inv),
        "invit",
        SearchMode::Prefix,
        false,
        SearchTarget::Edit {
            stage_id: stage.clone(),
        },
    );
    assert!(edited_again.undo_available);
    {
        let conn = pd_open(engine.database_path());
        conn.execute(
            "INSERT INTO libraries(id, name, created_at, updated_at, index_revision)
             VALUES ('library-third', 'Third', '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z', 0)",
            [],
        )
        .unwrap();
    }
    let undone_after_membership = engine.undo_last_action(&inv).unwrap();
    let note = undone_after_membership.notice.clone().unwrap_or_default();
    assert!(
        note.contains("All libraries scope was rechecked"),
        "undo with changed membership must reconcile: {note}"
    );
    let view = engine.get_stage_view(&stage).unwrap();
    assert_eq!(view.stage_result.query, "signal");
    assert_stage_counts(&view.stage_result, 6, 4, 5, 6, 2);
    let (members, revisions, _) = stage_snapshot_columns(engine, &stage);
    let mut expected = vec![
        fixture.library_a.clone(),
        fixture.library_b.clone(),
        "library-third".to_string(),
    ];
    expected.sort();
    assert_eq!(
        serde_json::from_str::<Vec<String>>(&members).unwrap(),
        expected
    );
    assert_eq!(serde_json::from_str::<Vec<i64>>(&revisions).unwrap().len(), 3);
}

#[test]
fn deleting_active_combined_investigation_falls_back_within_all_scope_and_last_branch_leaves_all_home() {
    let fixture = build_overlap_fixture();
    let engine = &fixture.engine;
    let first = combined_search(engine, None, "signal", SearchMode::Exact, false, SearchTarget::Global);
    let first_inv = first.investigation.id.clone();
    let second = combined_search(engine, None, "invit", SearchMode::Prefix, false, SearchTarget::Global);
    let second_inv = second.investigation.id.clone();
    engine.set_active_investigation(Some(&second_inv)).unwrap();
    assert_eq!(pc_setting(engine, "last_active_scope_kind").as_deref(), Some("all_libraries"));

    // Deleting the active combined search picks the remaining combined sibling.
    let response = engine.delete_investigation(&second_inv).unwrap();
    assert!(response.active_changed);
    assert_eq!(response.active_investigation.as_ref().unwrap().id, first_inv);
    assert_eq!(response.active_investigation.as_ref().unwrap().owner_kind, OwnerKind::AllLibraries);
    assert_eq!(pc_setting(engine, "last_active_scope_kind").as_deref(), Some("all_libraries"));
    assert_eq!(pc_setting(engine, "last_active_library_id"), None);
    assert_eq!(
        pc_setting(engine, "last_active_investigation_id").as_deref(),
        Some(first_inv.as_str())
    );

    // Deleting the last combined search leaves the All libraries home, not a member.
    let response = engine.delete_investigation(&first_inv).unwrap();
    assert!(response.active_investigation.is_none());
    assert!(response.active_changed);
    assert_eq!(pc_setting(engine, "last_active_scope_kind").as_deref(), Some("all_libraries"));
    assert_eq!(pc_setting(engine, "last_active_library_id"), None);
    assert_eq!(pc_setting(engine, "last_active_investigation_id"), None);
    let bootstrap = engine.bootstrap().unwrap();
    assert_eq!(bootstrap.active_scope, ActiveScope::AllLibraries);
    assert!(bootstrap.active_library.is_none());
    assert!(bootstrap.active_investigation.is_none());

    // Deleting the last branch of a combined investigation removes it but
    // keeps the All-libraries home scope.
    let third = combined_search(engine, None, "signal", SearchMode::Exact, false, SearchTarget::Global);
    let third_inv = third.investigation.id.clone();
    let third_stage = third.active_stage_id.clone();
    let response = engine.delete_stage(&third_stage).unwrap();
    assert!(response.investigation.is_none());
    assert!(response.active_changed);
    assert_eq!(pc_setting(engine, "last_active_scope_kind").as_deref(), Some("all_libraries"));
    assert_eq!(pc_setting(engine, "last_active_library_id"), None);
    assert_eq!(pc_setting(engine, "last_active_investigation_id"), None);
    assert!(engine.get_investigation(&third_inv).is_err());
    let bootstrap = engine.bootstrap().unwrap();
    assert_eq!(bootstrap.active_scope, ActiveScope::AllLibraries);
    assert!(bootstrap.active_library.is_none());
}

#[test]
fn combined_library_rename_does_not_reconcile_clear_undo_or_rerun_search() {
    let fixture = build_overlap_fixture();
    let engine = &fixture.engine;
    let all = combined_search(engine, None, "signal", SearchMode::Exact, false, SearchTarget::Global);
    let inv = all.investigation.id.clone();
    let stage = all.active_stage_id.clone();
    let edited = combined_search(
        engine,
        Some(&inv),
        "signal",
        SearchMode::Exact,
        false,
        SearchTarget::Edit {
            stage_id: stage.clone(),
        },
    );
    assert!(edited.undo_available);
    let before_rows = p0b_stage_rows(engine, &inv);
    let before_detail = serde_json::to_value(engine.get_investigation(&inv).unwrap()).unwrap();
    let before_undo = undo_row_count(engine, &inv);
    let before_snapshot = stage_snapshot_columns(engine, &stage);

    engine.rename_library(&fixture.library_a, "Renamed A").unwrap();
    assert_eq!(undo_row_count(engine, &inv), before_undo, "rename keeps combined undo");
    assert_eq!(p0b_stage_rows(engine, &inv), before_rows);
    assert_eq!(stage_snapshot_columns(engine, &stage), before_snapshot);
    let after = engine.get_investigation(&inv).unwrap();
    assert!(after.refresh_note.is_none(), "library rename alone must not reconcile");
    assert_eq!(serde_json::to_value(&after).unwrap(), before_detail);
    assert_eq!(after.owner_kind, OwnerKind::AllLibraries);
    assert_eq!(after.library_name, "All libraries");

    // A single-library search in A reports the new library label; the
    // combined summary keeps the derived All-libraries label.
    let single = search(engine, None, &fixture.library_a, "signal", SearchMode::Exact, false, SearchTarget::Global);
    let summaries = engine.list_investigations().unwrap();
    let combined_summary = summaries.iter().find(|summary| summary.id == inv).unwrap();
    assert_eq!(combined_summary.library_name, "All libraries");
    let single_summary = summaries
        .iter()
        .find(|summary| summary.id == single.investigation.id)
        .unwrap();
    assert_eq!(single_summary.library_name, "Renamed A");
    assert_eq!(single_summary.library_id.as_deref(), Some(fixture.library_a.as_str()));
    assert_eq!(single_summary.owner_kind, OwnerKind::Library);
}

#[test]
fn single_library_search_matches_frozen_baseline_with_and_without_second_library() {
    let data = TempDir::new().unwrap();
    let corpus = TempDir::new().unwrap();
    let (a_root, b_root, shared_path) = write_overlap_files(corpus.path());
    let engine = p0b_open_text_engine(data.path());
    let a = pc_add_library(&engine, "Library A", &[a_root.to_string_lossy().to_string()], true);
    refresh(&engine, &a);
    let before = search(&engine, None, &a, "signal", SearchMode::Exact, false, SearchTarget::Global);
    assert_stage_counts(&before.stage_result, 4, 3, 4, 5, 1);
    let before_projection = combined_projection(&before.stage_result);
    let a_revision_before = pd_library_revision(&pd_open(engine.database_path()), &a);

    let b = pc_add_library(&engine, "Library B", &[b_root.to_string_lossy().to_string()], true);
    refresh(&engine, &b);
    let added = engine
        .add_sources(Some(&b), None, &[shared_path.to_string_lossy().to_string()], false)
        .unwrap();
    assert_eq!(added.total_added_documents, 1);
    refresh(&engine, &b);

    let after = search(&engine, None, &a, "signal", SearchMode::Exact, false, SearchTarget::Global);
    assert_eq!(
        combined_projection(&after.stage_result),
        before_projection,
        "single-library results must not change when a second library exists"
    );
    assert_eq!(pd_library_revision(&pd_open(engine.database_path()), &a), a_revision_before);
    assert_stage_counts(&after.stage_result, 4, 3, 4, 5, 1);
    let view = engine.get_stage_view(&after.active_stage_id).unwrap();
    assert_eq!(combined_projection(&view.stage_result), before_projection);

    // All libraries sees the union once.
    let all = combined_search(&engine, None, "signal", SearchMode::Exact, false, SearchTarget::Global);
    assert_stage_counts(&all.stage_result, 6, 4, 5, 6, 2);
}

#[test]
fn combined_overview_counts_one_document_bytes_and_locations_per_identity() {
    let fixture = build_overlap_fixture();
    let overview = fixture.engine.get_combined_overview().unwrap();
    assert_eq!(overview.library_count, 2);
    assert_eq!(overview.member_library_ids.len(), 2);
    assert_eq!(overview.source_registrations, 3);
    assert_eq!(overview.distinct_source_paths, 3);
    assert_eq!(overview.coverage.total_documents, 6);
    assert_eq!(overview.coverage.searchable, 6);
    assert_eq!(overview.searchable_documents, 6);
    assert_eq!(overview.coverage.pending, 0);
    assert_eq!(overview.coverage.changed, 0);
    assert_eq!(overview.path_fallback_documents, 0);

    let conn = pd_open(fixture.engine.database_path());
    let resolved = scope::resolve_scope(&conn, OwnerKind::AllLibraries, None).unwrap();
    let expected_bytes: i64 = resolved
        .groups
        .iter()
        .map(|group| group.representative.size_bytes)
        .sum();
    let expected_locations: u32 = resolved
        .groups
        .iter()
        .filter(|group| group.status == DocumentStatus::Indexed)
        .map(|group| group.representative.block_count)
        .sum();
    assert_eq!(overview.coverage.total_bytes, expected_bytes);
    assert_eq!(overview.coverage.total_locations, expected_locations);
    let status_sum = overview.coverage.searchable
        + overview.coverage.no_text
        + overview.coverage.encrypted
        + overview.coverage.corrupt
        + overview.coverage.unsupported
        + overview.coverage.excluded
        + overview.coverage.unavailable
        + overview.coverage.pending
        + overview.coverage.changed
        + overview.coverage.missing;
    assert_eq!(status_sum, overview.coverage.total_documents);
    assert!(overview.mixed_statuses.is_empty());
}

#[test]
fn combined_cache_does_not_leak_when_switching_scope_or_membership() {
    let fixture = build_overlap_fixture();
    let engine = &fixture.engine;
    let single = search(engine, None, &fixture.library_a, "signal", SearchMode::Exact, false, SearchTarget::Global);
    let single_view = engine.get_stage_view(&single.active_stage_id).unwrap();
    assert_stage_counts(&single_view.stage_result, 4, 3, 4, 5, 1);
    let single_projection = combined_projection(&single_view.stage_result);

    let all = combined_search(engine, None, "signal", SearchMode::Exact, false, SearchTarget::Global);
    let combined_stage = all.active_stage_id.clone();
    let view1 = engine.get_stage_view(&combined_stage).unwrap();
    assert_stage_counts(&view1.stage_result, 6, 4, 5, 6, 2);

    // Add a third indexed member; the same combined stage must not return a
    // stale result and must reconcile against the new membership.
    let c_root = fixture.corpus.path().join("C-extra");
    write_file(&c_root.join("z.txt"), "signal zeta\n");
    let c = pc_add_library(engine, "Library C", &[c_root.to_string_lossy().to_string()], true);
    refresh(engine, &c);
    let view2 = engine.get_stage_view(&combined_stage).unwrap();
    assert_stage_counts(&view2.stage_result, 7, 5, 6, 7, 2);
    assert!(view2
        .stage_result
        .groups
        .iter()
        .any(|group| group.document.display_name == "z.txt"));

    // The single-library view of A is unchanged by combined/membership changes.
    let single_after = engine.get_stage_view(&single.active_stage_id).unwrap();
    assert_eq!(combined_projection(&single_after.stage_result), single_projection);
}

#[test]
fn legacy_search_request_json_and_scope_shapes_are_additive() {
    // Old JSON shape: libraryId only, no owner kind.
    let legacy_json = r#"{
        "investigationId": null,
        "libraryId": "lib-a",
        "query": "signal",
        "mode": "exact",
        "matchCase": false,
        "target": {"type": "global"}
    }"#;
    let legacy: SearchRequest = serde_json::from_str(legacy_json).expect("legacy request deserializes");
    assert_eq!(legacy.owner_kind, None);
    assert_eq!(legacy.library_id.as_deref(), Some("lib-a"));
    let legacy_value = serde_json::to_value(&legacy).unwrap();
    assert!(
        legacy_value.get("ownerKind").is_none(),
        "omitted owner kind stays omitted when serializing a legacy request"
    );
    assert_eq!(legacy_value["libraryId"], "lib-a");

    let combined = combined_request(None, "signal", SearchMode::Exact, false, SearchTarget::Global);
    let combined_value = serde_json::to_value(&combined).unwrap();
    assert_eq!(combined_value["ownerKind"], "all_libraries");
    assert!(
        combined_value.get("libraryId").is_none(),
        "combined request omits libraryId instead of sending an empty string"
    );

    // Existing investigation requests without any scope fields still parse and
    // rely on the stored owner.
    let no_scope_json = r#"{
        "investigationId": "inv-1",
        "query": "signal",
        "mode": "prefix",
        "matchCase": true,
        "target": {"type": "narrow", "after_stage_id": "stage-1"}
    }"#;
    let no_scope: SearchRequest = serde_json::from_str(no_scope_json).unwrap();
    assert!(no_scope.investigation_id.is_some());
    assert!(no_scope.owner_kind.is_none());
    assert!(no_scope.library_id.is_none());
    let no_scope_value = serde_json::to_value(&no_scope).unwrap();
    assert!(no_scope_value.get("ownerKind").is_none());
    assert!(no_scope_value.get("libraryId").is_none());
}

// ---------------------------------------------------------------------------
// W4 combined/single output contracts: copy, citations, HTML, CSV
// ---------------------------------------------------------------------------

const OCCURRENCE_HEADER: [&str; 27] = [
    "investigation_id",
    "investigation_name",
    "stage_id",
    "stage_position",
    "stage_query",
    "mode",
    "match_case",
    "scope_type",
    "scope_document_count",
    "document_id",
    "relative_path",
    "format",
    "filename",
    "size_bytes",
    "modified_utc",
    "locator_type",
    "locator_label",
    "locator_index",
    "locator_json",
    "occurrence_number_at_location",
    "occurrence_number_in_document",
    "matched_wording",
    "context_before",
    "context_after",
    "context",
    "matched_start_in_block",
    "matched_end_in_block",
];

const SHORTLIST_BASE_HEADER: [&str; 14] = [
    "document_id",
    "filename",
    "relative_path",
    "format",
    "size_bytes",
    "modified_utc",
    "document_status",
    "final_stage_position",
    "final_stage_query",
    "final_stage_mode",
    "final_stage_occurrences",
    "final_stage_locations",
    "final_stage_locator_type",
    "final_stage_locators",
];

fn expected_occurrence_header(combined: bool) -> Vec<String> {
    let mut header: Vec<String> = OCCURRENCE_HEADER.iter().map(|s| s.to_string()).collect();
    if combined {
        header.push("owner_library_ids".into());
        header.push("owner_libraries".into());
    }
    header
}

fn expected_shortlist_header(stages: usize, combined: bool) -> Vec<String> {
    let mut header: Vec<String> = SHORTLIST_BASE_HEADER.iter().map(|s| s.to_string()).collect();
    for offset in 0..stages {
        let column = offset + 1;
        header.push(format!("stage_{column}_query"));
        header.push(format!("stage_{column}_mode"));
        header.push(format!("stage_{column}_matched"));
        header.push(format!("stage_{column}_occurrences"));
        header.push(format!("stage_{column}_locations"));
        header.push(format!("stage_{column}_locator_type"));
        header.push(format!("stage_{column}_locators"));
    }
    if combined {
        header.push("owner_library_ids".into());
        header.push("owner_libraries".into());
    }
    header
}

/// Owner IDs in the sorted order the backend uses, with the labels of the
/// overlap fixture's two libraries in that same order.
fn ordered_overlap_owners(fixture: &CombinedFixture) -> (Vec<String>, Vec<String>) {
    let mut ids = vec![fixture.library_a.clone(), fixture.library_b.clone()];
    ids.sort();
    let labels: Vec<String> = ids
        .iter()
        .map(|id| {
            if id == &fixture.library_a {
                "Library A".to_string()
            } else {
                "Library B".to_string()
            }
        })
        .collect();
    (ids, labels)
}

#[test]
fn combined_copy_copies_each_representative_once_and_records_owner_ids() {
    let fixture = build_overlap_fixture();
    let engine = &fixture.engine;
    let all = combined_search(engine, None, "signal", SearchMode::Exact, false, SearchTarget::Global);
    let (ids, _) = ordered_overlap_owners(&fixture);
    let dest = TempDir::new().unwrap();
    let report = engine
        .copy_stage_documents(&all.active_stage_id, &dest.path().to_string_lossy())
        .unwrap();
    assert_eq!(report.copied.len(), 4);
    assert!(report.skipped.is_empty());
    assert!(report.errors.is_empty());

    let shared = all
        .stage_result
        .groups
        .iter()
        .find(|group| group.document.display_name == "shared.txt")
        .unwrap();
    for file in &report.copied {
        let owners = file
            .owner_library_ids
            .as_ref()
            .expect("combined copies record owner metadata");
        assert!(!owners.is_empty());
        assert!(owners.windows(2).all(|pair| pair[0] <= pair[1]), "owners are sorted");
        if file.document_id == shared.document.id {
            assert_eq!(owners, &ids, "the shared representative records both owners");
        } else {
            assert_eq!(owners.len(), 1, "a single-owner representative records its one owner");
        }
    }
    // Copied document IDs are exactly the stage's matched representatives and
    // the shared identity is copied once.
    let result_ids: BTreeSet<&str> = all
        .stage_result
        .groups
        .iter()
        .map(|group| group.document.id.as_str())
        .collect();
    let copy_ids: BTreeSet<&str> = report
        .copied
        .iter()
        .map(|file| file.document_id.as_str())
        .collect();
    assert_eq!(copy_ids, result_ids);
    assert_eq!(
        report
            .copied
            .iter()
            .filter(|file| file.document_id == shared.document.id)
            .count(),
        1
    );
    let combined_json = serde_json::to_value(&report).unwrap();
    assert!(combined_json["copied"][0].get("ownerLibraryIds").is_some());

    // Single-library copy: the owner field is absent from the serialized report.
    let single = engine
        .run_search(&SearchRequest {
            investigation_id: None,
            owner_kind: None,
            library_id: Some(fixture.library_a.clone()),
            query: "signal".into(),
            mode: SearchMode::Exact,
            match_case: false,
            target: SearchTarget::Global,
        })
        .unwrap();
    let single_dest = TempDir::new().unwrap();
    let single_report = engine
        .copy_stage_documents(&single.active_stage_id, &single_dest.path().to_string_lossy())
        .unwrap();
    assert_eq!(single_report.copied.len(), 3);
    assert!(single_report
        .copied
        .iter()
        .all(|file| file.owner_library_ids.is_none()));
    let single_json = serde_json::to_value(&single_report).unwrap();
    assert!(single_json["copied"][0].get("ownerLibraryIds").is_none());
}

#[test]
fn combined_copy_never_overwrites_same_names_and_skips_missing_representatives() {
    let data = TempDir::new().unwrap();
    let corpus = TempDir::new().unwrap();
    let a_root = corpus.path().join("A");
    let b_root = corpus.path().join("B");
    // Two distinct physical files with the same display name in different
    // libraries must remain two representatives and never overwrite.
    write_file(&a_root.join("sub").join("report.txt"), "signal a\n");
    write_file(&b_root.join("other").join("report.txt"), "signal b\n");
    let engine = p0b_open_text_engine(data.path());
    let a = pc_add_library(&engine, "A", &[a_root.to_string_lossy().to_string()], true);
    refresh(&engine, &a);
    let b = pc_add_library(&engine, "B", &[b_root.to_string_lossy().to_string()], true);
    refresh(&engine, &b);

    let all = combined_search(&engine, None, "signal", SearchMode::Exact, false, SearchTarget::Global);
    assert_eq!(all.stage_result.groups.len(), 2);
    assert!(all
        .stage_result
        .groups
        .iter()
        .all(|group| group.document.display_name == "report.txt"));
    let b_group = all
        .stage_result
        .groups
        .iter()
        .find(|group| group.document.library_id == b)
        .unwrap();
    let b_document_id = b_group.document.id.clone();

    let dest = TempDir::new().unwrap();
    write_file(&dest.path().join("report.txt"), "do not overwrite");
    let report = engine
        .copy_stage_documents(&all.active_stage_id, &dest.path().to_string_lossy())
        .unwrap();
    assert_eq!(report.copied.len(), 2);
    assert!(report.errors.is_empty());
    assert!(report.skipped.is_empty());
    assert_eq!(
        fs::read_to_string(dest.path().join("report.txt")).unwrap(),
        "do not overwrite",
        "an existing destination file is never overwritten"
    );
    let mut names: Vec<String> = report
        .copied
        .iter()
        .map(|file| {
            Path::new(&file.dest_path)
                .file_name()
                .unwrap()
                .to_string_lossy()
                .to_string()
        })
        .collect();
    names.sort();
    assert_eq!(
        names,
        vec!["report (1).txt".to_string(), "report (2).txt".to_string()],
        "same display names are numbered in order"
    );
    let mut contents: Vec<String> = ["report (1).txt", "report (2).txt"]
        .iter()
        .map(|name| fs::read_to_string(dest.path().join(name)).unwrap())
        .collect();
    contents.sort();
    assert_eq!(
        contents,
        vec!["signal a\n".to_string(), "signal b\n".to_string()]
    );
    for file in &report.copied {
        let owners = file.owner_library_ids.as_ref().expect("combined owners");
        assert_eq!(owners.len(), 1);
        assert!(owners[0] == a || owners[0] == b, "owner is a real member ID");
    }

    // A representative whose original disappeared is skipped with its owner
    // metadata; no other owner row is copied in its place.
    fs::remove_file(b_root.join("other").join("report.txt")).unwrap();
    let dest2 = TempDir::new().unwrap();
    let report2 = engine
        .copy_stage_documents(&all.active_stage_id, &dest2.path().to_string_lossy())
        .unwrap();
    assert_eq!(report2.copied.len(), 1);
    assert!(report2.errors.is_empty());
    assert_eq!(report2.skipped.len(), 1);
    let issue = &report2.skipped[0];
    assert_eq!(issue.document_id.as_deref(), Some(b_document_id.as_str()));
    assert_eq!(issue.owner_library_ids, Some(vec![b.clone()]));
    assert!(issue.reason.contains("missing or was moved"), "{}", issue.reason);
}

#[test]
fn combined_citations_disambiguate_duplicate_library_names() {
    let data = TempDir::new().unwrap();
    let corpus = TempDir::new().unwrap();
    let shared = corpus.path().join("shared.txt");
    write_file(&shared, "signal here\n");
    let engine = p0b_open_text_engine(data.path());
    let a = pc_add_library(&engine, "Research", &[shared.to_string_lossy().to_string()], true);
    refresh(&engine, &a);
    let b = pc_add_library(&engine, "Research", &[shared.to_string_lossy().to_string()], true);
    refresh(&engine, &b);

    let all = combined_search(&engine, None, "signal", SearchMode::Exact, false, SearchTarget::Global);
    assert_eq!(all.stage_result.groups.len(), 1, "same physical file is one identity");
    let rel = all.stage_result.groups[0].document.relative_path.clone();
    let mut ids = vec![a.clone(), b.clone()];
    ids.sort();
    let short = |id: &String| id[..8].to_string();
    let expected = format!(
        "Research ({}); Research ({}) — {rel} — Line 1",
        short(&ids[0]),
        short(&ids[1])
    );
    let citations = engine.citations_for_stage(&all.active_stage_id).unwrap();
    assert_eq!(citations, expected, "duplicate labels are disambiguated by short stable IDs");
    assert!(citations.contains("; "), "combined labels are listed in sorted owner order");

    // Labels are resolved by ID at citation time: a rename changes only the
    // label, not the owner order.
    engine.rename_library(&b, "Archive").unwrap();
    let renamed = engine.citations_for_stage(&all.active_stage_id).unwrap();
    let names: Vec<&str> = ids
        .iter()
        .map(|id| if id == &b { "Archive" } else { "Research" })
        .collect();
    assert_eq!(
        renamed,
        format!("{} — {rel} — Line 1", names.join("; ")),
        "current library names resolved by sorted owner ID"
    );

    // Single-library citations keep the legacy two-part format with no prefix.
    let single = engine
        .run_search(&SearchRequest {
            investigation_id: None,
            owner_kind: None,
            library_id: Some(a.clone()),
            query: "signal".into(),
            mode: SearchMode::Exact,
            match_case: false,
            target: SearchTarget::Global,
        })
        .unwrap();
    let single_citations = engine.citations_for_stage(&single.active_stage_id).unwrap();
    let single_rel = single.stage_result.groups[0].document.relative_path.clone();
    assert_eq!(single_citations, format!("{single_rel} — Line 1"));
    assert!(!single_citations.contains("Research"));
    assert!(!single_citations.contains("Archive"));
}

#[test]
fn combined_exports_use_representative_documents_and_owner_labels() {
    let fixture = build_overlap_fixture();
    let engine = &fixture.engine;
    let all = combined_search(engine, None, "signal", SearchMode::Exact, false, SearchTarget::Global);
    let (_, labels) = ordered_overlap_owners(&fixture);
    let out = TempDir::new().unwrap();
    let html_path = out.path().join("combined.html");
    let report = engine
        .export_stage(&all.active_stage_id, ExportKind::Html, &html_path.to_string_lossy())
        .unwrap();
    assert!(report.bytes > 5000);
    let html = fs::read_to_string(&html_path).unwrap();

    // Scope wording: never a member library.
    assert!(html.contains("Scope: <strong>All libraries</strong>"));
    assert!(!html.contains("Library: <strong>"), "combined report uses Scope, not Library");
    assert!(!html.contains("Library: <strong>Library A</strong>"));
    assert!(!html.contains("Library: <strong>Library B</strong>"));
    assert!(html.contains("All 6 searchable</span>"), "combined trail counts groups, not owner rows");
    assert!(html.contains(">signal</span>"));
    assert!(html.contains("4 documents · 6 matches on 5 locations"));

    // Every matched representative document appears with all of its current
    // owner labels; a shared identity lists both owners once.
    assert_eq!(html.matches("Owners: ").count(), 4, "one owners line per matched representative");
    let both_line = format!("Owners: {} · {}</div>", labels[0], labels[1]);
    assert_eq!(html.matches(&both_line).count(), 1, "shared identity lists both owners");
    assert_eq!(html.matches("Owners: Library A</div>").count(), 2);
    assert_eq!(html.matches("Owners: Library B</div>").count(), 1);
    for group in &all.stage_result.groups {
        assert!(
            html.contains(&format!("<span class=\"doc-name\">{}</span>", group.document.display_name)),
            "representative document {} is listed",
            group.document.display_name
        );
        assert!(html.contains(group.document.relative_path.as_str()));
        for location in &group.locations {
            assert!(
                html.contains(location.locator_label.as_str()),
                "representative locator {} is listed",
                location.locator_label
            );
        }
    }
    assert!(html.contains("shared.txt"));
    assert!(html.contains("d.txt"));
    assert!(!html.contains("c.txt"));
    assert!(!html.contains("e.txt"));

    // Selected ancestor branch: a child export shows the whole branch trail
    // from the same accepted snapshot, with only the child's representatives.
    let inv = all.investigation.id.clone();
    let root_stage = all.active_stage_id.clone();
    let child = combined_search(
        engine,
        Some(&inv),
        "invit*",
        SearchMode::Prefix,
        false,
        SearchTarget::Narrow {
            after_stage_id: root_stage.clone(),
        },
    );
    assert_eq!(child.stage_result.matched_document_count, 2);
    let child_html_path = out.path().join("combined-child.html");
    engine
        .export_stage(
            &child.active_stage_id,
            ExportKind::Html,
            &child_html_path.to_string_lossy(),
        )
        .unwrap();
    let child_html = fs::read_to_string(&child_html_path).unwrap();
    assert!(child_html.contains("Scope: <strong>All libraries</strong>"));
    assert!(child_html.contains("All 6 searchable</span>"));
    assert!(child_html.contains("2 documents · 2 matches on 2 locations"));
    let trail_start = child_html.find("aria-label=\"Search path\"").unwrap();
    let trail = &child_html[trail_start..];
    let signal_at = trail.find(">signal</span>").expect("root stage in trail");
    let invit_at = trail.find(">invit*</span>").expect("child stage in trail");
    assert!(signal_at < invit_at, "branch trail is root first");
    assert!(trail.contains("<span class=\"count\">4 docs</span>"));
    assert!(trail.contains("<span class=\"count\">2 docs</span>"));
    assert_eq!(child_html.matches("Owners: ").count(), 2);
    assert_eq!(child_html.matches(&both_line).count(), 1);
    assert!(child_html.contains(">a.txt<"));
    assert!(child_html.contains(">shared.txt<"));
    assert!(!child_html.contains(">b.txt<"));
    assert!(!child_html.contains(">c.txt<"));
    assert!(!child_html.contains(">d.txt<"));
    assert!(!child_html.contains(">e.txt<"));
}

#[test]
fn combined_occurrence_and_shortlist_csv_add_only_owner_columns() {
    let fixture = build_overlap_fixture();
    let engine = &fixture.engine;
    let all = combined_search(engine, None, "signal", SearchMode::Exact, false, SearchTarget::Global);
    let (ids, labels) = ordered_overlap_owners(&fixture);
    let shared_ids = ids.join(";");
    let shared_labels = labels.join(";");
    let out = TempDir::new().unwrap();
    let group = |name: &str| {
        all.stage_result
            .groups
            .iter()
            .find(|group| group.document.display_name == name)
            .unwrap()
    };
    let shared = group("shared.txt");

    let occ_path = out.path().join("combined-occurrences.csv");
    let occ = engine
        .export_stage(&all.active_stage_id, ExportKind::OccurrencesCsv, &occ_path.to_string_lossy())
        .unwrap();
    assert_eq!(occ.rows, Some(6));
    let mut reader = csv::Reader::from_path(&occ_path).unwrap();
    let headers: Vec<String> = reader.headers().unwrap().iter().map(str::to_string).collect();
    assert_eq!(headers, expected_occurrence_header(true));
    let records: Vec<csv::StringRecord> = reader.records().map(|row| row.unwrap()).collect();
    assert_eq!(records.len(), 6);
    let col = |name: &str| headers.iter().position(|h| h == name).unwrap();
    let mut seen_docs: BTreeSet<String> = BTreeSet::new();
    for record in &records {
        let doc_id = record[col("document_id")].to_string();
        seen_docs.insert(doc_id.clone());
        let result_group = all
            .stage_result
            .groups
            .iter()
            .find(|group| group.document.id == doc_id)
            .expect("every occurrence row names a result representative");
        assert_eq!(
            record[col("relative_path")].to_string(),
            result_group.document.relative_path
        );
        assert!(
            result_group
                .locations
                .iter()
                .any(|location| location.locator_label == record[col("locator_label")]),
            "locator belongs to the representative's own locations"
        );
        let owner_ids_col = record[col("owner_library_ids")].to_string();
        let owner_labels_col = record[col("owner_libraries")].to_string();
        if doc_id == shared.document.id {
            assert_eq!(owner_ids_col, shared_ids);
            assert_eq!(owner_labels_col, shared_labels);
        } else if doc_id == group("d.txt").document.id {
            assert_eq!(owner_ids_col, fixture.library_b);
            assert_eq!(owner_labels_col, "Library B");
        } else {
            assert_eq!(owner_ids_col, fixture.library_a);
            assert_eq!(owner_labels_col, "Library A");
        }
    }
    assert_eq!(seen_docs.len(), 4, "one row set per representative; shared is not exported twice");
    assert_eq!(
        records
            .iter()
            .filter(|record| record[col("document_id")].to_string() == shared.document.id)
            .count(),
        2,
        "shared has two occurrences at two locations and one identity"
    );

    let short_path = out.path().join("combined-shortlist.csv");
    let short = engine
        .export_stage(&all.active_stage_id, ExportKind::ShortlistCsv, &short_path.to_string_lossy())
        .unwrap();
    assert_eq!(short.rows, Some(4));
    let mut reader = csv::Reader::from_path(&short_path).unwrap();
    let headers: Vec<String> = reader.headers().unwrap().iter().map(str::to_string).collect();
    assert_eq!(headers, expected_shortlist_header(1, true));
    let records: Vec<csv::StringRecord> = reader.records().map(|row| row.unwrap()).collect();
    assert_eq!(records.len(), 4);
    let col = |name: &str| headers.iter().position(|h| h == name).unwrap();
    let ids_set: BTreeSet<String> = records
        .iter()
        .map(|record| record[col("document_id")].to_string())
        .collect();
    assert_eq!(ids_set.len(), 4, "one shortlist row per representative");
    let shared_row = records
        .iter()
        .find(|record| record[col("document_id")].to_string() == shared.document.id)
        .unwrap();
    assert_eq!(shared_row[col("owner_library_ids")].to_string(), shared_ids);
    assert_eq!(shared_row[col("owner_libraries")].to_string(), shared_labels);
    assert_eq!(shared_row[col("final_stage_occurrences")].to_string(), "2");
    assert_eq!(shared_row[col("stage_1_matched")].to_string(), "yes");
    let d_row = records
        .iter()
        .find(|record| record[col("document_id")].to_string() == group("d.txt").document.id)
        .unwrap();
    assert_eq!(d_row[col("owner_library_ids")].to_string(), fixture.library_b);
    assert_eq!(d_row[col("owner_libraries")].to_string(), "Library B");
    assert_eq!(d_row[col("stage_1_matched")].to_string(), "yes");
}

#[test]
fn single_library_export_csv_html_and_citations_keep_existing_shapes() {
    let fixture = build_overlap_fixture();
    let engine = &fixture.engine;
    let single = engine
        .run_search(&SearchRequest {
            investigation_id: None,
            owner_kind: None,
            library_id: Some(fixture.library_a.clone()),
            query: "signal".into(),
            mode: SearchMode::Exact,
            match_case: false,
            target: SearchTarget::Global,
        })
        .unwrap();
    let stage_id = single.active_stage_id.clone();
    let out = TempDir::new().unwrap();

    let html_path = out.path().join("single.html");
    engine
        .export_stage(&stage_id, ExportKind::Html, &html_path.to_string_lossy())
        .unwrap();
    let html = fs::read_to_string(&html_path).unwrap();
    assert!(html.contains("Library: <strong>Library A</strong>"));
    assert!(!html.contains("Scope: <strong>"));
    assert!(html.contains("All 4 searchable</span>"));
    assert!(html.contains("Entire library"));
    assert!(!html.contains("Owners: "), "single reports add no owner lines");
    for name in ["a.txt", "b.txt", "shared.txt"] {
        assert!(html.contains(&format!("<span class=\"doc-name\">{name}</span>")));
    }
    assert!(!html.contains(">d.txt<"));
    assert!(!html.contains(">c.txt<"));

    let occ_path = out.path().join("single-occurrences.csv");
    let occ = engine
        .export_stage(&stage_id, ExportKind::OccurrencesCsv, &occ_path.to_string_lossy())
        .unwrap();
    assert_eq!(occ.rows, Some(5));
    let mut reader = csv::Reader::from_path(&occ_path).unwrap();
    let headers: Vec<String> = reader.headers().unwrap().iter().map(str::to_string).collect();
    assert_eq!(headers, expected_occurrence_header(false));
    assert!(!headers.iter().any(|header| header.starts_with("owner_")));
    let records: Vec<csv::StringRecord> = reader.records().map(|row| row.unwrap()).collect();
    assert_eq!(records.len(), 5);
    let col = |name: &str| headers.iter().position(|h| h == name).unwrap();
    let ids: BTreeSet<String> = records
        .iter()
        .map(|record| record[col("document_id")].to_string())
        .collect();
    assert_eq!(ids.len(), 3, "single occurrence rows name only A's representatives");
    for record in &records {
        assert_eq!(record[col("stage_id")].to_string(), stage_id);
        assert_eq!(record[col("scope_type")].to_string(), "library");
    }

    let short_path = out.path().join("single-shortlist.csv");
    let short = engine
        .export_stage(&stage_id, ExportKind::ShortlistCsv, &short_path.to_string_lossy())
        .unwrap();
    assert_eq!(short.rows, Some(3));
    let mut reader = csv::Reader::from_path(&short_path).unwrap();
    let headers: Vec<String> = reader.headers().unwrap().iter().map(str::to_string).collect();
    assert_eq!(headers, expected_shortlist_header(1, false));
    assert!(!headers.iter().any(|header| header.starts_with("owner_")));
    let records: Vec<csv::StringRecord> = reader.records().map(|row| row.unwrap()).collect();
    assert_eq!(records.len(), 3);

    let citations = engine.citations_for_stage(&stage_id).unwrap();
    let mut lines: Vec<&str> = citations.lines().collect();
    lines.sort();
    let mut expected: Vec<String> = Vec::new();
    for group in &single.stage_result.groups {
        for location in &group.locations {
            expected.push(format!(
                "{} — {}",
                group.document.relative_path, location.locator_label
            ));
        }
    }
    expected.sort();
    let lines: Vec<String> = lines.into_iter().map(str::to_string).collect();
    assert_eq!(expected.len(), 4);
    assert_eq!(lines, expected, "single citations stay <relative_path> — <locator>");
    assert!(!citations.contains("Library A"));
}

// ---------------------------------------------------------------------------
// D7 audit-repair additions (F3, F4). Added tests only; no existing test was
// modified. The frozen single-library golden test pins the legacy output
// surface independently of the combined branches.
// ---------------------------------------------------------------------------

#[test]
fn combined_copy_fails_closed_when_a_matched_id_has_no_representative_mapping() {
    let fixture = build_overlap_fixture();
    let engine = &fixture.engine;

    // A pending owner row (added, not yet indexed) is never a search
    // representative, but it is part of the current scope snapshot.
    let extra_root = fixture.corpus.path().join("pending-extra");
    write_file(&extra_root.join("pending.txt"), "signal pending\n");
    let added = engine
        .add_sources(
            Some(&fixture.library_a),
            None,
            &[extra_root.to_string_lossy().to_string()],
            false,
        )
        .unwrap();
    assert_eq!(added.total_added_documents, 1);
    let pending_id = document_id_by_name(engine, &fixture.library_a, "pending.txt");

    let all = combined_search(engine, None, "signal", SearchMode::Exact, false, SearchTarget::Global);
    let stage_id = all.active_stage_id.clone();
    assert!(all
        .stage_result
        .groups
        .iter()
        .all(|group| group.document.id != pending_id));

    // Tamper with the persisted matched IDs only. The stage's snapshot columns
    // (member vectors + document-state digest) still match the current scope,
    // so reconciliation has no reason to rewrite it; the matched ID simply has
    // no representative mapping in the resolved scope.
    let conn = pd_open(engine.database_path());
    let tampered = serde_json::to_string(&vec![pending_id.clone()]).unwrap();
    let updated = conn
        .execute(
            "UPDATE stages SET matched_document_ids_json = ?1, matched_document_count = 1 WHERE id = ?2",
            params![tampered, stage_id],
        )
        .unwrap();
    assert_eq!(updated, 1);
    let before_digest = if let Ok(row) = conn.query_row(
        "SELECT scope_member_ids_json || scope_member_revisions_json || scope_document_state_digest
         FROM stages WHERE id = ?1",
        [&stage_id],
        |row| row.get::<_, String>(0),
    ) {
        row
    } else {
        panic!("stage row must exist");
    };
    drop(conn);

    let out = TempDir::new().unwrap();
    let error = engine
        .copy_stage_documents(&stage_id, &out.path().to_string_lossy())
        .expect_err("a matched ID without a representative must fail the copy");
    let message = error.to_string();
    assert!(
        message.contains("lost a selected document representative"),
        "unexpected copy error: {message}"
    );
    let entries: Vec<String> = fs::read_dir(out.path())
        .unwrap()
        .map(|entry| entry.unwrap().file_name().to_string_lossy().to_string())
        .collect();
    assert!(
        entries.is_empty(),
        "the failed copy must not leave a partial-success report or files: {entries:?}"
    );
    // The error came from the missing mapping, not from staleness: the stage
    // snapshot was not reconciled or rewritten by the failed copy.
    let conn = pd_open(engine.database_path());
    let after_digest: String = conn
        .query_row(
            "SELECT scope_member_ids_json || scope_member_revisions_json || scope_document_state_digest
             FROM stages WHERE id = ?1",
            [&stage_id],
            |row| row.get(0),
        )
        .unwrap();
    assert_eq!(after_digest, before_digest);
}

#[test]
fn dormant_combined_stage_view_is_read_only_for_tree_snapshot_settings_and_blocks() {
    let fixture = build_overlap_fixture();
    let engine = &fixture.engine;
    let all = combined_search(engine, None, "signal", SearchMode::Exact, false, SearchTarget::Global);
    let inv = all.investigation.id.clone();
    let stage_id = all.active_stage_id.clone();

    engine.delete_library(&fixture.library_b).unwrap();
    let before_detail = serde_json::to_value(engine.get_investigation(&inv).unwrap()).unwrap();
    let before_bootstrap = engine.bootstrap().unwrap();
    assert!(before_bootstrap.active_investigation.is_none());
    assert_eq!(
        before_bootstrap.active_scope,
        ActiveScope::Library {
            library_id: fixture.library_a.clone()
        }
    );
    let before_rows = {
        let conn = pd_open(engine.database_path());
        pd_snapshot(&conn)
    };

    // A deep link can still reach the dormant combined stage. The view is
    // computed read-only against the surviving member.
    let view = engine.get_stage_view(&stage_id).unwrap();
    assert_eq!(view.investigation.id, inv);
    assert_eq!(view.investigation.owner_kind, OwnerKind::AllLibraries);
    assert_eq!(view.investigation.library_id, None);
    assert!(
        view.notice.is_none(),
        "a dormant view never reconciles and never posts a refresh note"
    );
    // The dormant view is a read-only diagnostic against the surviving member:
    // the stored scope IDs that still name a current representative are A's
    // a.txt, b.txt and c.txt (the old shared.txt representative belonged to the
    // deleted library and is simply not eligible now); "signal" matches a and b.
    assert_stage_counts(&view.stage_result, 3, 2, 2, 3, 1);
    assert!(view
        .stage_result
        .groups
        .iter()
        .all(|group| group.owner_library_ids.as_deref() == Some(&[fixture.library_a.clone()][..])));

    // Every persisted table is byte-identical: no reconcile, no selection
    // write, no cache fill persisted, no timestamp/note/undo change.
    let after_rows = {
        let conn = pd_open(engine.database_path());
        pd_snapshot(&conn)
    };
    assert_eq!(
        after_rows, before_rows,
        "dormant get_stage_view must not write settings, libraries, sources, investigations, stages, documents, blocks or undo"
    );
    let after_detail = serde_json::to_value(engine.get_investigation(&inv).unwrap()).unwrap();
    assert_eq!(
        after_detail, before_detail,
        "dormant stage view must not mutate the tree, timestamps, note or selection"
    );
    let after_bootstrap = engine.bootstrap().unwrap();
    assert_eq!(
        after_bootstrap.active_scope,
        ActiveScope::Library {
            library_id: fixture.library_a.clone()
        }
    );
    assert!(after_bootstrap.active_investigation.is_none());
    // A second dormant view returns the same computed counts and writes nothing.
    let second = engine.get_stage_view(&stage_id).unwrap();
    assert_stage_counts(&second.stage_result, 3, 2, 2, 3, 1);
    let conn = pd_open(engine.database_path());
    assert_eq!(pd_snapshot(&conn), before_rows);
}

struct FrozenSingleOutputs {
    html: String,
    occurrence_csv: String,
    shortlist_csv: String,
    citations: String,
}

/// Exports the single-library HTML / occurrence CSV / shortlist CSV / citations
/// for the overlap fixture's "signal" search in Library A, then replaces only
/// the run-dependent values (UUIDs, generated wall-clock time, stage recorded
/// time, document modified times) with fixed tokens. Everything else is the
/// literal output produced by the exporter.
fn frozen_single_library_outputs(engine: &Engine, library_id: &str) -> FrozenSingleOutputs {
    let single = engine
        .run_search(&SearchRequest {
            investigation_id: None,
            owner_kind: None,
            library_id: Some(library_id.to_string()),
            query: "signal".into(),
            mode: SearchMode::Exact,
            match_case: false,
            target: SearchTarget::Global,
        })
        .unwrap();
    let stage_id = single.active_stage_id.clone();
    let investigation = &single.investigation;
    let out = TempDir::new().unwrap();

    let html_path = out.path().join("frozen.html");
    engine
        .export_stage(&stage_id, ExportKind::Html, &html_path.to_string_lossy())
        .unwrap();
    let html_raw = fs::read_to_string(&html_path).unwrap();
    let (masked_html, _) = p0b_mask_html_generated_time(&html_raw);
    let stage_timestamp = investigation
        .stages
        .iter()
        .find(|stage| stage.id == stage_id)
        .unwrap()
        .timestamp
        .clone();
    let mut html = masked_html.replace(&stage_timestamp, "<STAGE_TIMESTAMP>");
    html = html.replace(investigation.name.as_str(), "<INV_NAME>");
    for group in &single.stage_result.groups {
        if let Some(modified) = &group.document.modified_iso {
            html = html.replace(modified.as_str(), "<MODIFIED>");
        }
    }

    let occ_path = out.path().join("frozen-occurrences.csv");
    engine
        .export_stage(&stage_id, ExportKind::OccurrencesCsv, &occ_path.to_string_lossy())
        .unwrap();
    let occ_raw = fs::read_to_string(&occ_path).unwrap();

    let short_path = out.path().join("frozen-shortlist.csv");
    engine
        .export_stage(&stage_id, ExportKind::ShortlistCsv, &short_path.to_string_lossy())
        .unwrap();
    let short_raw = fs::read_to_string(&short_path).unwrap();

    let mut docs: Vec<(String, String)> = single
        .stage_result
        .groups
        .iter()
        .map(|group| (group.document.id.clone(), group.document.display_name.clone()))
        .collect();
    docs.sort();
    let tokenize = |text: String| -> String {
        let mut text = text.replace(&investigation.id, "<INV>");
        text = text.replace(&stage_id, "<STAGE>");
        text = text.replace(investigation.name.as_str(), "<INV_NAME>");
        for (id, name) in &docs {
            text = text.replace(id.as_str(), &format!("<DOC:{name}>"));
        }
        for group in &single.stage_result.groups {
            if let Some(modified) = &group.document.modified_iso {
                text = text.replace(modified.as_str(), "<MODIFIED>");
            }
        }
        text
    };

    let mut lines: Vec<String> = engine
        .citations_for_stage(&stage_id)
        .unwrap()
        .lines()
        .map(str::to_string)
        .collect();
    lines.sort();
    FrozenSingleOutputs {
        html: tokenize(html),
        occurrence_csv: tokenize(occ_raw),
        shortlist_csv: tokenize(short_raw),
        citations: lines.join("\n"),
    }
}

#[test]
fn single_library_outputs_match_frozen_legacy_goldens() {
    let fixture = build_overlap_fixture();
    let frozen = frozen_single_library_outputs(&fixture.engine, &fixture.library_a);

    // Frozen single-library HTML: template, headings, trail, cards, contexts and
    // footer are byte-for-byte the legacy output (only generated wall-clock time,
    // stage recorded time, investigation name, UUIDs and file mtimes are tokenized).
    assert_eq!(frozen.html, r##"<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title><INV_NAME> — ClueDocs evidence report</title><style>:root{color-scheme:light}*{box-sizing:border-box}body{margin:0;background:#f4f0e8;color:#1e2622;font-family:'Segoe UI Variable Text','Segoe UI',sans-serif;line-height:1.55;font-size:15px}main{max-width:980px;margin:0 auto;padding:44px 42px 64px}.top{display:flex;justify-content:space-between;gap:24px;border-bottom:2px solid #1e2622;padding-bottom:18px;margin-bottom:30px}.brand{font-family:Georgia,'Times New Roman',serif;font-size:23px;font-weight:700;letter-spacing:-.02em}.eyebrow{font-size:11px;text-transform:uppercase;letter-spacing:.14em;color:#5b625d;font-weight:700}h1{font-family:Georgia,'Times New Roman',serif;font-size:36px;line-height:1.14;letter-spacing:-.02em;margin:8px 0 12px;font-weight:600}.meta{color:#555e58;font-size:13px}.rule{color:#555e58}.trail{display:flex;flex-wrap:wrap;gap:8px;align-items:center;margin:22px 0 10px}.trail .start,.trail .step{border:1px solid #cfc6b5;background:#fffdf8;border-radius:10px;padding:9px 12px;font-size:13px}.trail .step{border-top:3px solid #a33e25}.trail .count{font-weight:700;margin-left:6px}.trail .arrow{color:#7a817b}.query{font-weight:650}.mode{font-size:12px;color:#59615c;margin-left:6px}.headline{font-size:22px;font-weight:650;letter-spacing:-.01em;margin:28px 0 4px}.sub{color:#555e58;margin:0 0 22px}.summary{display:grid;grid-template-columns:repeat(4,minmax(0,1fr));gap:10px;margin:18px 0 28px}.stat{border:1px solid #d9d0c1;background:#fffdf8;border-radius:10px;padding:12px 14px}.stat strong{display:block;font-size:21px}.stat span{font-size:12px;color:#5c645e}.stages{width:100%;border-collapse:collapse;margin:10px 0 34px;font-size:13px;background:#fffdf8;border:1px solid #d9d0c1}.stages th{text-align:left;background:#ede7db;font-size:11px;letter-spacing:.06em;text-transform:uppercase;color:#4e5651}.stages th,.stages td{padding:9px 10px;border-bottom:1px solid #e4dccf;vertical-align:top}.doc{background:#fffdf8;border:1px solid #d9d0c1;border-radius:12px;margin:16px 0;overflow:hidden;break-inside:avoid-page}.doc-head{padding:15px 18px;border-bottom:1px solid #e5ddd0;display:flex;gap:12px;justify-content:space-between;align-items:flex-start}.doc-title{display:flex;flex-wrap:wrap;gap:8px;align-items:center}.doc-name{font-size:17px;font-weight:650;overflow-wrap:anywhere}.badge{display:inline-block;border:1px solid #b9afa0;border-radius:5px;padding:2px 7px;font-size:10px;font-weight:750;letter-spacing:.06em;color:#3c443f;background:#f1ece2}.rel{color:#58615b;font-size:12px;overflow-wrap:anywhere;margin-top:3px}.doc-counts{font-size:12px;color:#4e5651;text-align:right;white-space:nowrap}.loc{border-top:1px solid #ece5da;padding:15px 18px}.loc:first-of-type{border-top:0}.loc-head{display:flex;justify-content:space-between;gap:12px;font-size:12px;margin-bottom:8px}.loc-label{font-weight:700;color:#2d3530}.loc-count{color:#5c645e}.heading{font-size:12px;color:#5c645e;margin:-3px 0 8px}.occ{margin:7px 0 0;padding:0 0 0 26px;position:relative;color:#3c433e;font-size:13.5px;line-height:1.65}.occ .num{position:absolute;left:0;top:1px;color:#7a817b;font-size:11px;font-variant-numeric:tabular-nums}mark{background:#f7dfa5;color:#1e2622;padding:1px 2px;border-radius:2px;box-decoration-break:clone;-webkit-box-decoration-break:clone}.note{font-size:12px;color:#5b625d;border-top:1px solid #cfc6b5;margin-top:34px;padding-top:14px}.empty{background:#fffdf8;border:1px dashed #cfc6b5;padding:24px;border-radius:10px;margin:20px 0}.footer{margin-top:24px;font-size:11.5px;color:#666e68}@media(max-width:720px){main{padding:24px 18px 48px}.summary{grid-template-columns:repeat(2,1fr)}h1{font-size:28px}.doc-head{flex-direction:column}.doc-counts{text-align:left}}@media print{body{background:#fff}main{padding:0;max-width:none}.doc{break-inside:avoid}.badge{border-color:#888}}</style></head><body><main><header class="top"><div><div class="brand">ClueDocs</div><div class="meta">Search. Narrow. Find the evidence.</div></div><div class="meta" style="text-align:right">Evidence report<br><GENERATED_TIME></div></header><div class="eyebrow">Saved search report</div><h1><INV_NAME></h1><p class="meta">Library: <strong>Library A</strong> <span class="rule">·</span> Report generated <GENERATED_TIME></p><div class="trail" aria-label="Search path"><span class="start">All 4 searchable</span><span class="arrow" aria-hidden="true">→</span><span class="step"><span class="query">signal</span><span class="mode">Exact phrase</span><span class="count">3 docs</span></span></div><div class="headline">3 documents · 5 matches on 4 locations</div><p class="sub">This search narrowed 4 candidate documents to 3, removing 1.</p><div class="summary"><div class="stat"><strong>3</strong><span>documents matched</span></div><div class="stat"><strong>5</strong><span>literal occurrences</span></div><div class="stat"><strong>4</strong><span>matched locations</span></div><div class="stat"><strong>1</strong><span>documents removed by this search</span></div></div><h2 style="font-size:13px;text-transform:uppercase;letter-spacing:.1em;color:#535c56">Search path</h2><table class="stages"><thead><tr><th>#</th><th>Query &amp; mode</th><th>Scope</th><th>Documents</th><th>Locations</th><th>Occurrences</th><th>Removed</th><th>Recorded (UTC)</th></tr></thead><tbody><tr><td>1</td><td><strong>signal</strong><br><span class="meta">Exact phrase · Ignore case</span></td><td>Entire library<br><span class="meta">4 candidates</span></td><td>3</td><td>4</td><td>5</td><td>1</td><td class="meta"><STAGE_TIMESTAMP></td></tr></tbody></table><h2 style="font-size:13px;text-transform:uppercase;letter-spacing:.1em;color:#535c56">Matched documents</h2><article class="doc"><div class="doc-head"><div><div class="doc-title"><span class="badge">TXT</span><span class="doc-name">a.txt</span></div><div class="rel">overlap-a/a.txt</div><div class="rel">16 B · Modified <MODIFIED></div></div><div class="doc-counts">1 match · 1 location</div></div><div class="loc"><div class="loc-head"><span class="loc-label">Line 1</span><span class="loc-count">1 match at this location</span></div><p class="occ"><span class="num">1</span><mark>signal</mark></p></div></article><article class="doc"><div class="doc-head"><div><div class="doc-title"><span class="badge">TXT</span><span class="doc-name">b.txt</span></div><div class="rel">overlap-a/b.txt</div><div class="rel">14 B · Modified <MODIFIED></div></div><div class="doc-counts">2 matches · 1 location</div></div><div class="loc"><div class="loc-head"><span class="loc-label">Line 1</span><span class="loc-count">2 matches at this location</span></div><p class="occ"><span class="num">1</span><mark>signal</mark> signal</p><p class="occ"><span class="num">2</span>signal <mark>signal</mark></p></div></article><article class="doc"><div class="doc-head"><div><div class="doc-title"><span class="badge">TXT</span><span class="doc-name">shared.txt</span></div><div class="rel">overlap-a/shared.txt</div><div class="rel">27 B · Modified <MODIFIED></div></div><div class="doc-counts">2 matches · 2 locations</div></div><div class="loc"><div class="loc-head"><span class="loc-label">Line 1</span><span class="loc-count">1 match at this location</span></div><p class="occ"><span class="num">1</span><mark>signal</mark></p></div><div class="loc"><div class="loc-head"><span class="loc-label">Line 3</span><span class="loc-count">1 match at this location</span></div><p class="occ"><span class="num">1</span><mark>signal</mark></p></div></article><div class="note"><strong>Locator note.</strong> PDF locations are physical 1-based page numbers. DOCX locations are sequential paragraph numbers or table/row/cell positions; DOCX has no fixed pages. Text locations are extracted line ranges. Matches ignore whitespace differences and, unless Match case was on, letter case. Word family is prefix matching, not semantic search.</div><div class="footer">Generated locally by ClueDocs. This report can contain confidential extracted text. ClueDocs never modifies the original documents.</div></main></body></html>"##, "single-library HTML drifted from the frozen legacy output");

    // Frozen occurrence CSV: the legacy header, row order and every field value;
    // no owner columns exist on the single-library route.
    assert_eq!(frozen.occurrence_csv, r##"investigation_id,investigation_name,stage_id,stage_position,stage_query,mode,match_case,scope_type,scope_document_count,document_id,relative_path,format,filename,size_bytes,modified_utc,locator_type,locator_label,locator_index,locator_json,occurrence_number_at_location,occurrence_number_in_document,matched_wording,context_before,context_after,context,matched_start_in_block,matched_end_in_block
<INV>,<INV_NAME>,<STAGE>,1,signal,exact_phrase,false,library,4,<DOC:a.txt>,overlap-a/a.txt,txt,a.txt,16,<MODIFIED>,text_lines,Line 1,lines:1-1,"{""kind"":""text_lines"",""start_line"":1,""end_line"":1}",1,1,signal,,,signal,0,6
<INV>,<INV_NAME>,<STAGE>,1,signal,exact_phrase,false,library,4,<DOC:b.txt>,overlap-a/b.txt,txt,b.txt,14,<MODIFIED>,text_lines,Line 1,lines:1-1,"{""kind"":""text_lines"",""start_line"":1,""end_line"":1}",1,1,signal,, signal,signal signal,0,6
<INV>,<INV_NAME>,<STAGE>,1,signal,exact_phrase,false,library,4,<DOC:b.txt>,overlap-a/b.txt,txt,b.txt,14,<MODIFIED>,text_lines,Line 1,lines:1-1,"{""kind"":""text_lines"",""start_line"":1,""end_line"":1}",2,2,signal,signal ,,signal signal,7,13
<INV>,<INV_NAME>,<STAGE>,1,signal,exact_phrase,false,library,4,<DOC:shared.txt>,overlap-a/shared.txt,txt,shared.txt,27,<MODIFIED>,text_lines,Line 1,lines:1-1,"{""kind"":""text_lines"",""start_line"":1,""end_line"":1}",1,1,signal,,,signal,0,6
<INV>,<INV_NAME>,<STAGE>,1,signal,exact_phrase,false,library,4,<DOC:shared.txt>,overlap-a/shared.txt,txt,shared.txt,27,<MODIFIED>,text_lines,Line 3,lines:3-3,"{""kind"":""text_lines"",""start_line"":3,""end_line"":3}",1,2,signal,,,signal,0,6
"##, "single-library occurrence CSV drifted from the frozen legacy output");

    // Frozen shortlist CSV: one row per representative with the legacy columns only.
    assert_eq!(frozen.shortlist_csv, r##"document_id,filename,relative_path,format,size_bytes,modified_utc,document_status,final_stage_position,final_stage_query,final_stage_mode,final_stage_occurrences,final_stage_locations,final_stage_locator_type,final_stage_locators,stage_1_query,stage_1_mode,stage_1_matched,stage_1_occurrences,stage_1_locations,stage_1_locator_type,stage_1_locators
<DOC:a.txt>,a.txt,overlap-a/a.txt,txt,16,<MODIFIED>,indexed,1,signal,exact_phrase,1,1,text_lines,Line 1,signal,exact_phrase,yes,1,1,text_lines,Line 1
<DOC:b.txt>,b.txt,overlap-a/b.txt,txt,14,<MODIFIED>,indexed,1,signal,exact_phrase,2,1,text_lines,Line 1,signal,exact_phrase,yes,2,1,text_lines,Line 1
<DOC:shared.txt>,shared.txt,overlap-a/shared.txt,txt,27,<MODIFIED>,indexed,1,signal,exact_phrase,2,2,text_lines,Line 1; Line 3,signal,exact_phrase,yes,2,2,text_lines,Line 1; Line 3
"##, "single-library shortlist CSV drifted from the frozen legacy output");

    // Frozen citation lines: exact legacy <relative_path> — <locator> strings.
    assert_eq!(frozen.citations, r##"overlap-a/a.txt — Line 1
overlap-a/b.txt — Line 1
overlap-a/shared.txt — Line 1
overlap-a/shared.txt — Line 3"##, "single-library citations drifted from the frozen legacy format");

    assert!(!frozen.html.contains("Owners: "), "single HTML adds no owner lines");
    assert!(!frozen.html.contains("Scope: <strong>"), "single HTML never prints the combined scope label");
    assert!(!frozen.occurrence_csv.contains("owner_"), "single occurrence CSV has no owner columns");
    assert!(!frozen.shortlist_csv.contains("owner_"), "single shortlist CSV has no owner columns");
}

// ---------------------------------------------------------------------------
// v0.4.1 preview-only narrowing: identical preview answers across chunk
// boundaries, skipped inputs and overlapping libraries. Synthetic TempDir data.
// ---------------------------------------------------------------------------

#[test]
fn v041_preview_narrowed_reads_match_full_reference_across_chunk_boundaries() {
    let data = TempDir::new().unwrap();
    let corpus = TempDir::new().unwrap();

    // Destination library: 3 documents in its own folder.
    let dest_folder = corpus.path().join("Dest");
    write_file(&dest_folder.join("d1.txt"), "dest one\n");
    write_file(&dest_folder.join("d2.md"), "# dest two\n");
    write_file(&dest_folder.join("d3.txt"), "dest three\n");

    // 950 documents: more than one 900-key chunk for the narrowed membership
    // and overlap lookups.
    let bulk_folder = corpus.path().join("Shared Bulk");
    for i in 0..950 {
        write_file(
            &bulk_folder.join(format!("f{i:03}.txt")),
            &format!("bulk {i}\n"),
        );
    }

    // A small fresh folder with one supported and one unsupported file.
    let fresh_folder = corpus.path().join("Fresh");
    write_file(&fresh_folder.join("n1.txt"), "fresh one\n");
    write_file(&fresh_folder.join("n2.xyz"), "fresh unsupported\n");

    let engine = p0b_open_text_engine(data.path());
    let dest_arg = dunce::canonicalize(&dest_folder)
        .unwrap()
        .to_string_lossy()
        .to_string();
    let bulk_arg = dunce::canonicalize(&bulk_folder)
        .unwrap()
        .to_string_lossy()
        .to_string();
    let dest_file_arg = dunce::canonicalize(dest_folder.join("d1.txt"))
        .unwrap()
        .to_string_lossy()
        .to_string();
    let fresh_arg = dunce::canonicalize(&fresh_folder)
        .unwrap()
        .to_string_lossy()
        .to_string();

    let dest_id = pc_add_library(&engine, "Destination", &[dest_arg.clone()], true);
    let other_a_id = pc_add_library(&engine, "Other A", &[bulk_arg.clone()], true);
    let other_b_id = pc_add_library(&engine, "Other B", &[bulk_arg.clone()], true);

    // Independent full-set reference: every existing document outside the
    // destination that shares a path_key with an addable source's documents,
    // in the order the original full read returned (library_id, id).
    let expected_overlaps: Vec<(String, String)> = {
        let conn = Connection::open(engine.database_path()).unwrap();
        let mut statement = conn
            .prepare(
                "SELECT library_id, id FROM documents WHERE library_id <> ?1
                 ORDER BY library_id ASC, id ASC",
            )
            .unwrap();
        statement
            .query_map([&dest_id], |row| {
                Ok((row.get::<_, String>(0)?, row.get::<_, String>(1)?))
            })
            .unwrap()
            .map(|row| row.unwrap())
            .collect()
    };
    assert_eq!(
        expected_overlaps.len(),
        1900,
        "950 documents in each of the two other libraries"
    );
    for (library_id, _) in &expected_overlaps {
        assert!(library_id == &other_a_id || library_id == &other_b_id);
    }

    let before_counts = immutable_counts(&engine);

    // 1) Shared Bulk vs the destination: addable, all new to dest, overlapping
    //    both other libraries in (library_id, id) order.
    let bulk_preview = engine
        .preview_sources_for_destination(&[bulk_arg.clone()], true, Some(&dest_id))
        .unwrap();
    assert_eq!(bulk_preview.valid_count, 1);
    assert_eq!(bulk_preview.addable_count, 1);
    assert_eq!(bulk_preview.new_document_count, 950);
    assert_eq!(bulk_preview.existing_document_count, 0);
    assert_eq!(bulk_preview.overlap_document_count, 1900);
    assert_eq!(bulk_preview.overlaps.len(), 1900);
    let actual_overlaps: Vec<(String, String)> = bulk_preview
        .overlaps
        .iter()
        .map(|overlap| (overlap.library_id.clone(), overlap.document_id.clone()))
        .collect();
    assert_eq!(
        actual_overlaps, expected_overlaps,
        "overlap rows keep the full read's (library_id, id) order across chunks"
    );
    for overlap in &bulk_preview.overlaps {
        assert_eq!(overlap.input, bulk_arg);
        assert_eq!(overlap.resolved_path, bulk_arg);
        assert_eq!(overlap.status, DocumentStatus::Pending);
        assert!(overlap.library_id == other_a_id || overlap.library_id == other_b_id);
    }

    // 2) Mixed selection: addable bulk folder, an already-known destination
    //    document addressed directly, a fresh folder, a duplicate bulk input
    //    (skipped as duplicate) and a missing path.
    let missing = corpus
        .path()
        .join("Missing")
        .to_string_lossy()
        .to_string();
    let mixed_inputs = vec![
        bulk_arg.clone(),
        dest_file_arg.clone(),
        fresh_arg.clone(),
        bulk_arg.clone(),
        missing.clone(),
    ];
    let mixed = engine
        .preview_sources_for_destination(&mixed_inputs, true, Some(&dest_id))
        .unwrap();
    assert_eq!(mixed.valid_count, 4);
    assert_eq!(mixed.items.len(), 5);
    assert!(mixed.items[4].error.is_some());
    assert_eq!(
        mixed.addable_count, 3,
        "bulk + direct destination file + fresh folder"
    );
    assert_eq!(
        mixed.new_document_count, 952,
        "950 bulk + 2 fresh (one unsupported still inserted as a document)"
    );
    assert_eq!(
        mixed.existing_document_count, 1,
        "d1.txt is already known in the destination"
    );
    assert_eq!(mixed.overlap_document_count, 1900);
    assert_eq!(mixed.overlaps.len(), 1900);
    assert_eq!(mixed.skipped.len(), 2);
    assert_eq!(mixed.skipped[0].input, bulk_arg);
    assert!(
        mixed.skipped[0].reason.contains("duplicates another path"),
        "{}",
        mixed.skipped[0].reason
    );
    assert_eq!(mixed.skipped[1].input, missing);
    assert_eq!(mixed.skipped[1].reason, mixed.items[4].error.clone().unwrap());
    let mixed_overlaps: Vec<(String, String)> = mixed
        .overlaps
        .iter()
        .map(|overlap| (overlap.library_id.clone(), overlap.document_id.clone()))
        .collect();
    assert_eq!(mixed_overlaps, expected_overlaps);
    assert!(
        mixed.overlaps.iter().all(|overlap| overlap.input == bulk_arg),
        "every overlap resolves to the first addable source contributing the key"
    );

    // 3) Already-registered source: skipped, yet its documents still count as
    //    existing in the destination (candidate keys of skipped inputs count).
    let dest_preview = engine
        .preview_sources_for_destination(&[dest_arg.clone()], true, Some(&dest_id))
        .unwrap();
    assert_eq!(dest_preview.addable_count, 0);
    assert_eq!(dest_preview.new_document_count, 0);
    assert_eq!(dest_preview.existing_document_count, 3);
    assert_eq!(dest_preview.overlap_document_count, 0);
    assert!(dest_preview.overlaps.is_empty());
    assert_eq!(dest_preview.skipped.len(), 1);
    assert!(
        dest_preview.skipped[0].reason.contains("already in the library"),
        "{}",
        dest_preview.skipped[0].reason
    );

    // 4) New-library destination: the legacy wrapper and the explicit None
    //    destination return identical responses; every existing copy overlaps.
    let legacy = engine.preview_sources(&mixed_inputs, true);
    let new_dest = engine
        .preview_sources_for_destination(&mixed_inputs, true, None)
        .unwrap();
    assert_eq!(
        serde_json::to_value(&legacy).unwrap(),
        serde_json::to_value(&new_dest).unwrap()
    );
    assert_eq!(new_dest.addable_count, 3);
    assert_eq!(new_dest.new_document_count, 953);
    assert_eq!(new_dest.existing_document_count, 0);
    assert_eq!(
        new_dest.overlap_document_count, 1901,
        "1900 copies in Other A/B plus d1.txt in Destination"
    );
    let new_overlap_ids: HashSet<(String, String)> = new_dest
        .overlaps
        .iter()
        .map(|overlap| (overlap.library_id.clone(), overlap.document_id.clone()))
        .collect();
    assert_eq!(new_overlap_ids.len(), 1901);

    // 5) Missing destination stays NotFound, and preview stays read-only.
    let missing_dest = engine.preview_sources_for_destination(
        &[bulk_arg.clone()],
        true,
        Some("no-such-library-id"),
    );
    assert!(matches!(
        missing_dest,
        Err(cluedocs_core::ClueDocsError::NotFound)
    ));
    assert_eq!(
        immutable_counts(&engine),
        before_counts,
        "preview never mutates libraries, sources, documents or blocks"
    );

    // 6) The add path still records physical file identity for the very same
    //    files (the preview-only scan skipped the probe, add_sources did not).
    let added = engine
        .add_sources(None, Some("Identity Check"), &[fresh_arg.clone()], true)
        .unwrap();
    let conn = Connection::open(engine.database_path()).unwrap();
    let identities: i64 = conn
        .query_row(
            "SELECT COUNT(*) FROM documents WHERE library_id = ?1 AND physical_file_key IS NOT NULL",
            [&added.library.id],
            |row| row.get(0),
        )
        .unwrap();
    assert_eq!(
        identities, 2,
        "add_sources still probes physical identity for every inserted document"
    );

    // 7) After the fresh folder is added, previewing it against the new
    //    library reports it as already registered with its two rows existing.
    let added_preview = engine
        .preview_sources_for_destination(&[fresh_arg], true, Some(&added.library.id))
        .unwrap();
    assert_eq!(added_preview.addable_count, 0);
    assert_eq!(added_preview.new_document_count, 0);
    assert_eq!(added_preview.existing_document_count, 2);
    assert_eq!(added_preview.skipped.len(), 1);
}
