use std::path::{Path, PathBuf};
use std::process::Command;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};

use cluedocs_core::engine::IndexRunSummary;
use cluedocs_core::{
    AddSourcesResponse, BlockPreview, Bootstrap, CopyReport, DeleteInvestigationResponse,
    CombinedOverview, DeleteStageResponse, DocumentSummary, Engine, ExportKind, ExportReport,
    IndexProgress, IndexStatus, InvestigationDetail, LibraryDetail, LibrarySummary,
    PreviewSourcesResponse, SearchRequest, SearchRunResponse, UndoResponse,
};
use serde::Serialize;
use tauri::{AppHandle, Emitter, Manager, State, WebviewUrl, WebviewWindowBuilder};
use url::Url;

mod reveal;
#[cfg(test)]
mod reveal_tests;

struct IndexJob {
    library_id: String,
    cancel: Arc<AtomicBool>,
    pause: Arc<AtomicBool>,
    running: Arc<AtomicBool>,
}

struct AppState {
    engine: Arc<Engine>,
    job: Arc<Mutex<Option<IndexJob>>>,
    last_progress: Arc<Mutex<Option<IndexProgress>>>,
}

#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
struct StartIndexResponse {
    library_id: String,
    started: bool,
}

#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
struct OpenOutcome {
    method: String,
    path: String,
}

fn lock_unpoisoned<T>(mutex: &Mutex<T>) -> std::sync::MutexGuard<'_, T> {
    mutex.lock().unwrap_or_else(|poison| poison.into_inner())
}

fn clear_job_slot(job_slot: &Arc<Mutex<Option<IndexJob>>>, running: &Arc<AtomicBool>) {
    let mut guard = lock_unpoisoned(job_slot);
    if guard
        .as_ref()
        .map(|job| Arc::ptr_eq(&job.running, running))
        .unwrap_or(false)
    {
        *guard = None;
    }
}

fn current_index_status(state: &AppState) -> IndexStatus {
    let job = lock_unpoisoned(&state.job);
    let (running, library_id) = match job.as_ref() {
        Some(job) => (
            job.running.load(Ordering::SeqCst),
            Some(job.library_id.clone()),
        ),
        None => (false, None),
    };
    let last_progress = lock_unpoisoned(&state.last_progress).clone();
    IndexStatus {
        running,
        library_id,
        last_progress,
    }
}

fn error_progress(library_id: &str, message: String) -> IndexProgress {
    IndexProgress {
        library_id: library_id.to_string(),
        phase: "error".into(),
        total: 0,
        completed: 0,
        unchanged: 0,
        indexed: 0,
        no_text: 0,
        skipped_other: 0,
        failed: 0,
        removed: 0,
        current_name: None,
        elapsed_ms: 0,
        message: Some(message),
    }
}

fn resolve_pdfium(app: &AppHandle) -> Option<PathBuf> {
    if let Ok(value) = std::env::var("CLUEDOCS_PDFIUM_PATH") {
        let trimmed = value.trim();
        if !trimmed.is_empty() {
            let candidate = PathBuf::from(trimmed);
            if candidate.is_file() {
                return Some(candidate);
            }
        }
    }
    let mut candidates = Vec::new();
    if let Ok(resource_dir) = app.path().resource_dir() {
        candidates.push(resource_dir.join("resources").join("pdfium").join("pdfium.dll"));
        candidates.push(resource_dir.join("pdfium").join("pdfium.dll"));
        candidates.push(resource_dir.join("pdfium.dll"));
    }
    if let Ok(exe) = std::env::current_exe() {
        if let Some(dir) = exe.parent() {
            candidates.push(dir.join("resources").join("pdfium").join("pdfium.dll"));
            candidates.push(dir.join("pdfium.dll"));
            if let Some(parent) = dir.parent() {
                candidates.push(parent.join("resources").join("pdfium").join("pdfium.dll"));
            }
        }
    }
    candidates.into_iter().find(|path| path.is_file())
}

fn data_directory(app: &AppHandle) -> PathBuf {
    if let Ok(value) = std::env::var("CLUEDOCS_DATA_DIR") {
        let trimmed = value.trim();
        if !trimmed.is_empty() {
            return PathBuf::from(trimmed);
        }
    }
    // Portable builds ship a marker file beside the executable and keep their
    // SQLite data, logs, and WebView2 profile in a sibling folder.
    if let Ok(exe) = std::env::current_exe() {
        if let Some(dir) = exe.parent() {
            if dir.join("ClueDocs.portable").is_file() {
                return dir.join("ClueDocsData");
            }
        }
    }
    if let Ok(local) = app.path().local_data_dir() {
        return local.join("ClueDocs");
    }
    if let Ok(local) = std::env::var("LOCALAPPDATA") {
        return PathBuf::from(local).join("ClueDocs");
    }
    app.path()
        .app_data_dir()
        .unwrap_or_else(|_| PathBuf::from("ClueDocsData"))
}

async fn run_blocking<T, F>(operation: F) -> Result<T, String>
where
    T: Send + 'static,
    F: FnOnce() -> cluedocs_core::Result<T> + Send + 'static,
{
    tauri::async_runtime::spawn_blocking(operation)
        .await
        .map_err(|error| format!("The operation couldn't finish: {error}"))?
        .map_err(|error| error.to_string())
}

#[tauri::command]
async fn bootstrap(state: State<'_, AppState>) -> Result<Bootstrap, String> {
    let engine = state.engine.clone();
    let status = current_index_status(&state);
    let mut data = run_blocking(move || engine.bootstrap()).await?;
    data.index_status = status;
    Ok(data)
}

#[tauri::command]
async fn preview_sources(
    state: State<'_, AppState>,
    paths: Vec<String>,
    include_subfolders: bool,
    destination_library_id: Option<String>,
) -> Result<PreviewSourcesResponse, String> {
    let engine = state.engine.clone();
    run_blocking(move || {
        engine.preview_sources_for_destination(
            &paths,
            include_subfolders,
            destination_library_id.as_deref(),
        )
    })
    .await
}

#[tauri::command]
async fn add_sources(
    state: State<'_, AppState>,
    library_id: Option<String>,
    library_name: Option<String>,
    paths: Vec<String>,
    include_subfolders: bool,
) -> Result<AddSourcesResponse, String> {
    let engine = state.engine.clone();
    run_blocking(move || {
        engine.add_sources(
            library_id.as_deref(),
            library_name.as_deref(),
            &paths,
            include_subfolders,
        )
    })
    .await
}

#[tauri::command]
async fn rename_library(
    state: State<'_, AppState>,
    library_id: String,
    name: String,
) -> Result<LibrarySummary, String> {
    let engine = state.engine.clone();
    run_blocking(move || engine.rename_library(&library_id, &name)).await
}

#[tauri::command]
async fn delete_library(state: State<'_, AppState>, library_id: String) -> Result<(), String> {
    let engine = state.engine.clone();
    run_blocking(move || engine.delete_library(&library_id)).await
}

#[tauri::command]
async fn activate_library(
    state: State<'_, AppState>,
    library_id: String,
) -> Result<LibraryDetail, String> {
    let engine = state.engine.clone();
    run_blocking(move || engine.activate_library(&library_id)).await
}

/// Select the All-libraries home scope (requires at least two real libraries)
/// and return a fresh combined overview.
#[tauri::command]
async fn activate_all_libraries(state: State<'_, AppState>) -> Result<CombinedOverview, String> {
    let engine = state.engine.clone();
    run_blocking(move || engine.activate_all_libraries()).await
}

/// Read the combined overview for the current real member libraries. It is a
/// pure read: it never changes the active scope or saved searches.
#[tauri::command]
async fn get_combined_overview(state: State<'_, AppState>) -> Result<CombinedOverview, String> {
    let engine = state.engine.clone();
    run_blocking(move || engine.get_combined_overview()).await
}

#[tauri::command]
async fn remove_source(
    state: State<'_, AppState>,
    source_id: String,
) -> Result<LibraryDetail, String> {
    let engine = state.engine.clone();
    run_blocking(move || engine.remove_source(&source_id)).await
}

#[tauri::command]
async fn relink_source(
    state: State<'_, AppState>,
    source_id: String,
    raw_path: String,
    include_subfolders: Option<bool>,
) -> Result<LibraryDetail, String> {
    let engine = state.engine.clone();
    run_blocking(move || engine.relink_source(&source_id, &raw_path, include_subfolders)).await
}

#[tauri::command]
async fn list_non_searchable(
    state: State<'_, AppState>,
    library_id: String,
) -> Result<Vec<DocumentSummary>, String> {
    let engine = state.engine.clone();
    run_blocking(move || engine.list_non_searchable(&library_id)).await
}

/// Starts the single native indexing job slot. While a job's `running` flag is
/// set, every further `start_index` call is rejected regardless of library, so
/// at most one member can be indexing at a time. An All-libraries refresh is
/// scheduled by the frontend as a sequential queue of per-member `start_index`
/// calls after each `index-finished`; the backend deliberately keeps no
/// combined job state in SQLite. Search stays gated on the frontend as before
/// (there is no server-side search lock to extend).
#[tauri::command]
fn start_index(
    app: AppHandle,
    state: State<'_, AppState>,
    library_id: String,
) -> Result<StartIndexResponse, String> {
    {
        let mut guard = lock_unpoisoned(&state.job);
        if let Some(job) = guard.as_ref() {
            if job.running.load(Ordering::SeqCst) {
                return Err(
                    "Indexing is already running. Wait for it to finish or cancel it first.".into(),
                );
            }
        }
        let cancel = Arc::new(AtomicBool::new(false));
        let pause = Arc::new(AtomicBool::new(false));
        let running = Arc::new(AtomicBool::new(true));
        *guard = Some(IndexJob {
            library_id: library_id.clone(),
            cancel: cancel.clone(),
            pause: pause.clone(),
            running: running.clone(),
        });

        let engine = state.engine.clone();
        let job_slot = state.job.clone();
        let last_slot = state.last_progress.clone();
        let thread_library = library_id.clone();
        std::thread::Builder::new()
            .name("cluedocs-index".into())
            .spawn(move || {
                let emit_progress = |progress: IndexProgress| {
                    let terminal = matches!(
                        progress.phase.as_str(),
                        "complete" | "cancelled" | "error"
                    );
                    *lock_unpoisoned(&last_slot) = Some(progress.clone());
                    if terminal {
                        running.store(false, Ordering::SeqCst);
                        clear_job_slot(&job_slot, &running);
                    }
                    let _ = app.emit("index-progress", &progress);
                };
                let result: cluedocs_core::Result<IndexRunSummary> = engine.refresh_library(
                    &thread_library,
                    &cancel,
                    &pause,
                    emit_progress,
                );
                if let Err(error) = result {
                    let progress = error_progress(&thread_library, error.to_string());
                    *lock_unpoisoned(&last_slot) = Some(progress.clone());
                    running.store(false, Ordering::SeqCst);
                    clear_job_slot(&job_slot, &running);
                    let _ = app.emit("index-progress", &progress);
                }
                let _ = app.emit("index-finished", &thread_library);
            })
            .map_err(|error| format!("Couldn't start the indexing worker: {error}"))?;
    }
    Ok(StartIndexResponse {
        library_id,
        started: true,
    })
}

#[tauri::command]
fn pause_index(state: State<'_, AppState>, paused: bool) -> Result<(), String> {
    let guard = lock_unpoisoned(&state.job);
    let Some(job) = guard.as_ref() else {
        return Err("There isn't an indexing job to pause.".into());
    };
    if !job.running.load(Ordering::SeqCst) {
        return Err("There isn't an indexing job to pause.".into());
    }
    job.pause.store(paused, Ordering::SeqCst);
    Ok(())
}

#[tauri::command]
fn cancel_index(state: State<'_, AppState>) -> Result<(), String> {
    let guard = lock_unpoisoned(&state.job);
    let Some(job) = guard.as_ref() else {
        return Err("There isn't an indexing job to cancel.".into());
    };
    job.cancel.store(true, Ordering::SeqCst);
    job.pause.store(false, Ordering::SeqCst);
    Ok(())
}

#[tauri::command]
fn get_index_status(state: State<'_, AppState>) -> IndexStatus {
    current_index_status(&state)
}

#[tauri::command]
async fn run_search(
    state: State<'_, AppState>,
    request: SearchRequest,
) -> Result<SearchRunResponse, String> {
    let engine = state.engine.clone();
    run_blocking(move || engine.run_search(&request)).await
}

#[tauri::command]
async fn open_investigation(
    state: State<'_, AppState>,
    investigation_id: String,
) -> Result<InvestigationDetail, String> {
    let engine = state.engine.clone();
    run_blocking(move || {
        engine.set_active_investigation(Some(&investigation_id))?;
        engine.get_investigation(&investigation_id)
    })
    .await
}

#[tauri::command]
async fn new_investigation_draft(state: State<'_, AppState>) -> Result<(), String> {
    let engine = state.engine.clone();
    run_blocking(move || engine.set_active_investigation(None)).await
}

#[tauri::command]
async fn get_investigation(
    state: State<'_, AppState>,
    investigation_id: String,
) -> Result<InvestigationDetail, String> {
    let engine = state.engine.clone();
    run_blocking(move || engine.get_investigation(&investigation_id)).await
}

#[tauri::command]
async fn get_stage_view(
    state: State<'_, AppState>,
    stage_id: String,
) -> Result<cluedocs_core::StageViewResponse, String> {
    let engine = state.engine.clone();
    run_blocking(move || engine.get_stage_view(&stage_id)).await
}

#[tauri::command]
async fn set_active_stage(
    state: State<'_, AppState>,
    investigation_id: String,
    stage_id: Option<String>,
) -> Result<cluedocs_core::InvestigationDetail, String> {
    let engine = state.engine.clone();
    run_blocking(move || engine.set_active_stage(&investigation_id, stage_id.as_deref())).await
}

#[tauri::command]
async fn rename_investigation(
    state: State<'_, AppState>,
    investigation_id: String,
    name: String,
) -> Result<InvestigationDetail, String> {
    let engine = state.engine.clone();
    run_blocking(move || engine.rename_investigation(&investigation_id, &name)).await
}

#[tauri::command]
async fn delete_investigation(
    state: State<'_, AppState>,
    investigation_id: String,
) -> Result<DeleteInvestigationResponse, String> {
    let engine = state.engine.clone();
    run_blocking(move || engine.delete_investigation(&investigation_id)).await
}

#[tauri::command]
async fn delete_stage(
    state: State<'_, AppState>,
    stage_id: String,
) -> Result<DeleteStageResponse, String> {
    let engine = state.engine.clone();
    run_blocking(move || engine.delete_stage(&stage_id)).await
}

#[tauri::command]
async fn undo_last_action(
    state: State<'_, AppState>,
    investigation_id: String,
) -> Result<UndoResponse, String> {
    let engine = state.engine.clone();
    run_blocking(move || engine.undo_last_action(&investigation_id)).await
}

#[tauri::command]
async fn get_block_preview(
    state: State<'_, AppState>,
    block_id: i64,
) -> Result<BlockPreview, String> {
    let engine = state.engine.clone();
    run_blocking(move || engine.get_block_preview(block_id)).await
}

fn document_file(engine: &Engine, document_id: &str) -> Result<(DocumentSummary, PathBuf), String> {
    let document = engine
        .get_document_summary(document_id)
        .map_err(|error| error.to_string())?;
    let path = PathBuf::from(&document.path);
    if !path.is_file() {
        return Err(
            "The original file is no longer at its indexed location. Refresh the index or relink its source."
                .into(),
        );
    }
    Ok((document, path))
}

#[tauri::command]
fn open_original(state: State<'_, AppState>, document_id: String) -> Result<OpenOutcome, String> {
    let (document, path) = document_file(&state.engine, &document_id)?;
    open::that(&path)
        .map_err(|error| format!("Windows couldn't open this document: {error}"))?;
    Ok(OpenOutcome {
        method: "default".into(),
        path: document.path,
    })
}

fn edge_candidates() -> Vec<PathBuf> {
    let mut candidates = Vec::new();
    for variable in ["ProgramFiles(x86)", "ProgramFiles", "LOCALAPPDATA"] {
        if let Ok(base) = std::env::var(variable) {
            candidates.push(
                Path::new(&base)
                    .join("Microsoft")
                    .join("Edge")
                    .join("Application")
                    .join("msedge.exe"),
            );
        }
    }
    candidates
}

#[tauri::command]
fn open_pdf_page(
    state: State<'_, AppState>,
    document_id: String,
    page: u32,
) -> Result<OpenOutcome, String> {
    if page == 0 {
        return Err("PDF page numbers start at 1.".into());
    }
    let (document, path) = document_file(&state.engine, &document_id)?;
    if document.format != Some(cluedocs_core::Format::Pdf) {
        return Err("Page opening is only available for PDF documents.".into());
    }
    if let Ok(mut url) = Url::from_file_path(&path) {
        url.set_fragment(Some(&format!("page={page}")));
        if let Some(edge) = edge_candidates().into_iter().find(|candidate| candidate.is_file()) {
            match Command::new(edge)
                .arg("--new-window")
                .arg(url.as_str())
                .spawn()
            {
                Ok(_) => {
                    return Ok(OpenOutcome {
                        method: "edge".into(),
                        path: document.path,
                    })
                }
                Err(_) => {
                    // Fall through to the registered Windows PDF application.
                }
            }
        }
    }
    open::that(&path).map_err(|error| format!("Windows couldn't open this PDF: {error}"))?;
    Ok(OpenOutcome {
        method: "default".into(),
        path: document.path,
    })
}

/// Resolves an indexed document ID with the same lookup and existence checks
/// as `open_original`, then asks the Windows Shell to select the resolved file
/// in its folder. The launcher is injected so tests can assert the resolved
/// target and simulate launch failures without opening File Explorer.
fn reveal_document_with<F>(engine: &Engine, document_id: &str, launch: F) -> Result<OpenOutcome, String>
where
    F: FnOnce(&Path) -> Result<(), String>,
{
    let (document, path) = document_file(engine, document_id)?;
    launch(&path).map_err(|error| format!("Couldn't show this file in its folder: {error}"))?;
    Ok(OpenOutcome {
        method: reveal::REVEAL_METHOD.into(),
        path: document.path,
    })
}

/// Reveals the indexed original in File Explorer with the file selected.
/// Takes only the indexed document ID: the webview never supplies a path.
#[tauri::command]
async fn reveal_in_folder(
    state: State<'_, AppState>,
    document_id: String,
) -> Result<OpenOutcome, String> {
    let engine = state.engine.clone();
    tauri::async_runtime::spawn_blocking(move || {
        reveal_document_with(&engine, &document_id, reveal::reveal_platform)
    })
    .await
    .map_err(|error| format!("The operation couldn't finish: {error}"))?
}

#[tauri::command]
async fn copy_stage_documents(
    state: State<'_, AppState>,
    stage_id: String,
    destination: String,
) -> Result<CopyReport, String> {
    let engine = state.engine.clone();
    run_blocking(move || engine.copy_stage_documents(&stage_id, &destination)).await
}

#[tauri::command]
async fn export_stage(
    state: State<'_, AppState>,
    stage_id: String,
    kind: ExportKind,
    destination: String,
) -> Result<ExportReport, String> {
    let engine = state.engine.clone();
    run_blocking(move || engine.export_stage(&stage_id, kind, &destination)).await
}

#[tauri::command]
async fn citations_for_stage(
    state: State<'_, AppState>,
    stage_id: String,
) -> Result<String, String> {
    let engine = state.engine.clone();
    run_blocking(move || engine.citations_for_stage(&stage_id)).await
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    tauri::Builder::default()
        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_clipboard_manager::init())
        .setup(|app| {
            let handle = app.handle().clone();
            let data_dir = data_directory(&handle);
            let pdfium = resolve_pdfium(&handle);
            let engine = Engine::open(&data_dir, pdfium.as_deref())
                .map_err(|error| -> Box<dyn std::error::Error> { Box::new(error) })?;
            // Keep the WebView2 profile inside ClueDocs' own data directory. This
            // also lets tests use a fully isolated app-data directory.
            let webview_data = data_dir.join("webview");
            std::fs::create_dir_all(&webview_data)?;
            WebviewWindowBuilder::new(app, "main", WebviewUrl::App("index.html".into()))
                .title("ClueDocs")
                .inner_size(1360.0, 860.0)
                .min_inner_size(960.0, 640.0)
                .resizable(true)
                .center()
                .zoom_hotkeys_enabled(false)
                .data_directory(webview_data)
                .build()?;
            app.manage(AppState {
                engine: Arc::new(engine),
                job: Arc::new(Mutex::new(None)),
                last_progress: Arc::new(Mutex::new(None)),
            });
            Ok(())
        })
        .invoke_handler(tauri::generate_handler![
            bootstrap,
            preview_sources,
            add_sources,
            rename_library,
            delete_library,
            activate_library,
            activate_all_libraries,
            get_combined_overview,
            remove_source,
            relink_source,
            list_non_searchable,
            start_index,
            pause_index,
            cancel_index,
            get_index_status,
            run_search,
            open_investigation,
            new_investigation_draft,
    get_investigation,
    get_stage_view,
    set_active_stage,
    rename_investigation,
            delete_investigation,
            delete_stage,
            undo_last_action,
            get_block_preview,
            open_original,
            open_pdf_page,
            reveal_in_folder,
            copy_stage_documents,
            export_stage,
            citations_for_stage
        ])
        .run(tauri::generate_context!())
        .expect("error while running ClueDocs");
}

#[cfg(test)]
mod tests {
    use super::*;

    fn job(library_id: &str, running: Arc<AtomicBool>) -> IndexJob {
        IndexJob {
            library_id: library_id.to_string(),
            cancel: Arc::new(AtomicBool::new(false)),
            pause: Arc::new(AtomicBool::new(false)),
            running,
        }
    }

    #[test]
    fn old_worker_does_not_clear_new_same_library_slot() {
        let old_running = Arc::new(AtomicBool::new(false));
        let new_running = Arc::new(AtomicBool::new(true));
        let slot = Arc::new(Mutex::new(Some(job("lib-1", new_running.clone()))));

        clear_job_slot(&slot, &old_running);

        let guard = lock_unpoisoned(&slot);
        assert!(guard.is_some(), "the old worker cleared the new job slot");
        assert!(Arc::ptr_eq(
            &guard.as_ref().unwrap().running,
            &new_running
        ));
    }

    #[test]
    fn matching_worker_clears_its_own_slot() {
        let running = Arc::new(AtomicBool::new(false));
        let slot = Arc::new(Mutex::new(Some(job("lib-1", running.clone()))));

        clear_job_slot(&slot, &running);

        assert!(lock_unpoisoned(&slot).is_none());
    }
}
