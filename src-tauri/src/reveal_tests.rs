//! Tests for the "Show in folder" reveal path.
//!
//! These tests exercise the same `reveal_document_with` function the Tauri
//! command calls, with a recording launcher in place of File Explorer. The one
//! native test (`native_explorer_selects_synthetic_file`) is `#[ignore]` so
//! ordinary `cargo test` runs never open desktop windows; run it explicitly
//! with `--ignored` to verify real Explorer selection.

use std::cell::{Cell, RefCell};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, AtomicU32, Ordering};

use cluedocs_core::{OwnerKind, SearchMode, SearchRequest, SearchTarget};

use super::*;

static NEXT_FIXTURE: AtomicU32 = AtomicU32::new(0);

struct Fixture {
    root: PathBuf,
    engine: Option<Engine>,
}

impl Fixture {
    fn new(label: &str) -> Self {
        let id = NEXT_FIXTURE.fetch_add(1, Ordering::SeqCst);
        let root = std::env::temp_dir().join(format!(
            "cluedocs-reveal-{label}-{}-{id}",
            std::process::id()
        ));
        let _ = std::fs::remove_dir_all(&root);
        std::fs::create_dir_all(root.join("data")).unwrap();
        std::fs::create_dir_all(root.join("corpus")).unwrap();
        let engine = Engine::open(root.join("data"), None).expect("open isolated test engine");
        Self {
            root,
            engine: Some(engine),
        }
    }

    fn engine(&self) -> &Engine {
        self.engine.as_ref().expect("engine alive")
    }

    fn corpus(&self) -> PathBuf {
        self.root.join("corpus")
    }
}

impl Drop for Fixture {
    fn drop(&mut self) {
        // Close the SQLite handles before deleting the isolated fixture folder.
        self.engine.take();
        let _ = std::fs::remove_dir_all(&self.root);
    }
}

fn write_file(path: &Path, text: &str) -> PathBuf {
    std::fs::create_dir_all(path.parent().unwrap()).unwrap();
    std::fs::write(path, text).unwrap();
    path.to_path_buf()
}

fn add_library(engine: &Engine, name: &str, files: &[PathBuf]) -> String {
    let inputs: Vec<String> = files
        .iter()
        .map(|path| path.to_string_lossy().to_string())
        .collect();
    let added = engine
        .add_sources(None, Some(name), &inputs, false)
        .expect("add synthetic sources");
    added.library.id
}

fn only_document_id(engine: &Engine, library_id: &str) -> String {
    let mut docs = engine
        .list_non_searchable(library_id)
        .expect("list library documents");
    assert_eq!(docs.len(), 1, "expected exactly one synthetic document");
    docs.remove(0).id
}

fn index(engine: &Engine, library_id: &str) {
    let cancel = AtomicBool::new(false);
    let pause = AtomicBool::new(false);
    engine
        .refresh_library(library_id, &cancel, &pause, |_| {})
        .expect("index synthetic library");
}

fn same_file(left: &Path, right: &Path) -> bool {
    match (std::fs::canonicalize(left), std::fs::canonicalize(right)) {
        (Ok(left), Ok(right)) => left == right,
        _ => false,
    }
}

#[test]
fn reveal_resolves_unicode_space_comma_path_from_document_id() {
    let fixture = Fixture::new("unicode");
    let file = write_file(
        &fixture
            .corpus()
            .join("证据 第一季, 复核")
            .join("判决书 2026, 副本 (final).txt"),
        "alpha\n",
    );
    let engine = fixture.engine();
    let library_id = add_library(engine, "Reveal Unicode", &[file.clone()]);
    let document_id = only_document_id(engine, &library_id);

    let launched: RefCell<Option<PathBuf>> = RefCell::new(None);
    let outcome = reveal_document_with(engine, &document_id, |path| {
        *launched.borrow_mut() = Some(path.to_path_buf());
        Ok(())
    })
    .expect("reveal succeeds with a recording launcher");

    let launched = launched.into_inner().expect("launcher was called");
    assert!(
        same_file(&launched, &file),
        "the launcher must receive the indexed file: {}",
        launched.display()
    );
    assert_eq!(outcome.method, "explorer-select");
    let summary = engine.get_document_summary(&document_id).unwrap();
    assert_eq!(outcome.path, summary.path);
    assert!(same_file(Path::new(&outcome.path), &file));

    let text = launched.to_string_lossy().to_string();
    assert!(text.contains("证据 第一季, 复核"), "Unicode path changed: {text}");
    assert!(
        text.contains("判决书 2026, 副本 (final).txt"),
        "spaces/commas in the file name changed: {text}"
    );
    assert!(
        !text.contains('"'),
        "no quoting or escaping may be added around the path: {text}"
    );
}

#[test]
fn reveal_reports_missing_file_and_never_launches() {
    let fixture = Fixture::new("missing");
    let file = write_file(&fixture.corpus().join("gone.txt"), "alpha\n");
    let engine = fixture.engine();
    let library_id = add_library(engine, "Reveal Missing", &[file.clone()]);
    let document_id = only_document_id(engine, &library_id);
    std::fs::remove_file(&file).unwrap();

    let called = Cell::new(false);
    let error = reveal_document_with(engine, &document_id, |_| {
        called.set(true);
        Ok(())
    })
    .err()
    .expect("a missing original must not launch Explorer");
    assert!(
        !called.get(),
        "Explorer must not be launched for a missing original"
    );
    assert!(
        error.contains("no longer at its indexed location"),
        "unexpected error: {error}"
    );
    assert!(
        error.contains("Refresh the index or relink its source."),
        "unexpected error: {error}"
    );
}

#[test]
fn reveal_rejects_unknown_ids_and_arbitrary_paths_before_launching() {
    let fixture = Fixture::new("unknown");
    let file = write_file(&fixture.corpus().join("present.txt"), "alpha\n");
    let engine = fixture.engine();
    add_library(engine, "Reveal Unknown", &[file.clone()]);

    // A real existing path passed in the ID slot is still only an ID: the
    // command never treats webview text as a path.
    for probe in [
        file.to_string_lossy().to_string(),
        "missing-document-id".to_string(),
        String::new(),
    ] {
        let called = Cell::new(false);
        let error = reveal_document_with(engine, &probe, |_| {
            called.set(true);
            Ok(())
        })
        .err()
        .expect("only indexed document IDs can be revealed");
        assert!(!called.get(), "nothing may launch for probe {probe:?}");
        assert!(
            error.contains("could not be found"),
            "probe {probe:?}: {error}"
        );
    }
}

#[test]
fn reveal_surfaces_launch_failure_with_context() {
    let fixture = Fixture::new("launchfail");
    let file = write_file(&fixture.corpus().join("alpha.txt"), "alpha\n");
    let engine = fixture.engine();
    let library_id = add_library(engine, "Reveal Launch Failure", &[file.clone()]);
    let document_id = only_document_id(engine, &library_id);

    let error = reveal_document_with(engine, &document_id, |path| {
        assert!(
            path.is_file(),
            "the launcher receives the existing indexed file"
        );
        Err("Windows Explorer couldn't select this file (HRESULT 0x80004005).".into())
    })
    .err()
    .expect("launch failure must be reported");
    assert!(
        error.starts_with("Couldn't show this file in its folder: "),
        "unexpected error: {error}"
    );
    assert!(
        error.contains("HRESULT 0x80004005"),
        "the launch failure must reach the UI: {error}"
    );
}

#[test]
fn reveal_resolves_the_combined_representative_not_a_reconstructed_path() {
    let fixture = Fixture::new("combined");
    let file = write_file(
        &fixture.corpus().join("共享 报告, final.txt"),
        "alpha shared evidence\n",
    );
    let engine = fixture.engine();

    let first_library = add_library(engine, "Alpha Library", &[file.clone()]);
    let first_document = only_document_id(engine, &first_library);
    index(engine, &first_library);

    let second_library = add_library(engine, "Beta Library", &[file.clone()]);
    let second_document = only_document_id(engine, &second_library);
    index(engine, &second_library);

    let response = engine
        .run_search(&SearchRequest {
            investigation_id: None,
            owner_kind: Some(OwnerKind::AllLibraries),
            library_id: None,
            query: "alpha".into(),
            mode: SearchMode::Exact,
            match_case: false,
            target: SearchTarget::Global,
        })
        .expect("combined search over two indexed owners");
    let group = response
        .stage_result
        .groups
        .iter()
        .find(|group| group.document.display_name == "共享 报告, final.txt")
        .expect("the shared file is one combined group");
    let owner_ids = group
        .owner_library_ids
        .as_ref()
        .expect("combined group lists owners");
    assert_eq!(owner_ids.len(), 2, "both libraries own the shared file");
    let representative_id = group.document.id.clone();
    assert!(
        representative_id == first_document || representative_id == second_document,
        "the combined result must use an indexed owner row as representative"
    );

    let summary = engine.get_document_summary(&representative_id).unwrap();
    assert_eq!(summary.id, representative_id);
    assert!(same_file(Path::new(&summary.path), &file));

    let launched: RefCell<Option<PathBuf>> = RefCell::new(None);
    let outcome = reveal_document_with(engine, &representative_id, |path| {
        *launched.borrow_mut() = Some(path.to_path_buf());
        Ok(())
    })
    .expect("reveal the combined representative");
    assert_eq!(outcome.path, group.document.path);
    let launched = launched.into_inner().expect("launcher was called");
    assert!(
        same_file(&launched, &file),
        "the representative resolves to the shared original: {}",
        launched.display()
    );

    // The other owner's row also points at the same original; the UI passes
    // only the representative ID, and both resolve identically.
    let other = if representative_id == first_document {
        &second_document
    } else {
        &first_document
    };
    assert_ne!(other, &representative_id);
    let other_summary = engine.get_document_summary(other).unwrap();
    assert!(same_file(Path::new(&other_summary.path), &file));
}

/// Native verification with a real File Explorer window.
///
/// Run explicitly:
///   cargo test -p cluedocs native_explorer_selects_synthetic_file -- --ignored --nocapture
///
/// The test prints `CLUEDOCS_REVEAL_NATIVE_FILE=<path>` and leaves the folder in
/// `%TEMP%\cluedocs-reveal-native-verify` so an external shell check can confirm
/// the file is the selected item in the opened Explorer window. Remove that
/// folder (and close the window) after verifying.
#[cfg(windows)]
#[test]
#[ignore = "opens a real File Explorer window on the desktop"]
fn native_explorer_selects_synthetic_file() {
    let root = std::env::temp_dir().join("cluedocs-reveal-native-verify");
    let folder = root.join("证据 原生验证, 2026");
    let _ = std::fs::remove_dir_all(&root);
    std::fs::create_dir_all(&folder).unwrap();
    let file = folder.join("ClueDocs report, v2 (final).txt");
    std::fs::write(&file, "ClueDocs synthetic reveal verification\n").unwrap();

    let result = reveal::reveal_platform(&file);
    println!("CLUEDOCS_REVEAL_NATIVE_FILE={}", file.display());
    println!("CLUEDOCS_REVEAL_NATIVE_DIR={}", folder.display());
    assert!(result.is_ok(), "native Explorer selection failed: {result:?}");
}
