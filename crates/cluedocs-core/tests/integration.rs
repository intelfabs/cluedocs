use std::collections::{BTreeSet, HashMap};
use std::fs;
use std::path::{Path, PathBuf};
use std::sync::atomic::AtomicBool;
use std::sync::Mutex;

use cluedocs_core::{Engine, ExportKind, Format, Locator, SearchMode, SearchRequest, SearchTarget};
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
