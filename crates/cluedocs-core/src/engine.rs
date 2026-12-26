use std::collections::{BTreeMap, HashMap, HashSet};
use std::fs::{self, OpenOptions};
use std::io::Write;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
use std::sync::mpsc;
use std::time::{Duration, Instant};

use chrono::Datelike;
use rusqlite::{params, OptionalExtension};

use crate::error::{ClueDocsError, Result};
use crate::export::{export_stage, ExportInput};
use crate::extract::ExtractorRegistry;
use crate::model::*;
use crate::normalize::normalize_for_search;
use crate::pathing::{
    path_key, resolve_existing, scan_file, scan_folder, source_looks_available,
    validate_destination_directory, validate_export_path, ScannedFile,
};
use crate::search::CompiledQuery;
use crate::store::{
    self, clear_undo_for_library, coverage_for_library, delete_blocks, get_block_preview,
    get_document, get_document_by_path, get_investigation_detail, get_library_detail,
    get_library_summary, get_source, get_stage, insert_blocks_tx,
    list_indexed_document_ids, list_investigation_summaries, list_libraries,
    list_non_searchable_documents, list_sources, list_stages, now_iso, pop_undo_snapshot,
    push_undo_snapshot, replace_stages_tx, setting_delete, setting_get,
    setting_set, Db, DocumentDbRow, HitBlockRow, StoredBlock, StageRow,
};

const LOG_LIMIT_BYTES: u64 = 512 * 1024;

fn default_pdfium_path() -> Option<PathBuf> {
    if let Ok(value) = std::env::var("CLUEDOCS_PDFIUM_PATH") {
        let trimmed = value.trim();
        if !trimmed.is_empty() {
            return Some(PathBuf::from(trimmed));
        }
    }
    let mut candidates = Vec::new();
    if let Ok(exe) = std::env::current_exe() {
        if let Some(dir) = exe.parent() {
            candidates.push(dir.join("resources").join("pdfium").join("pdfium.dll"));
            candidates.push(dir.join("pdfium.dll"));
            if let Some(parent) = dir.parent() {
                candidates.push(parent.join("resources").join("pdfium").join("pdfium.dll"));
            }
        }
    }
    if let Ok(cwd) = std::env::current_dir() {
        candidates.push(cwd.join("resources").join("pdfium").join("pdfium.dll"));
        candidates.push(
            cwd.join("src-tauri")
                .join("resources")
                .join("pdfium")
                .join("pdfium.dll"),
        );
    }
    candidates.into_iter().find(|candidate| candidate.is_file())
}

#[derive(Debug, Clone)]
pub struct IndexRunSummary {
    pub library_id: String,
    pub phase: String,
    pub total: u32,
    pub completed: u32,
    pub unchanged: u32,
    pub indexed: u32,
    pub no_text: u32,
    pub skipped_other: u32,
    pub failed: u32,
    pub removed: u32,
    pub elapsed_ms: u64,
    pub cancelled: bool,
    pub coverage: CoverageSummary,
    pub message: Option<String>,
}

struct PreparedSource {
    resolved: crate::pathing::ResolvedInput,
    files: Vec<ScannedFile>,
    warnings: Vec<String>,
}

struct ScannedSource {
    source: Source,
    status: crate::model::SourceStatus,
    files: Vec<ScannedFile>,
    warnings: Vec<String>,
}

#[derive(Clone)]
struct WorkItem {
    doc_id: String,
    path: PathBuf,
    format: Format,
    display_name: String,
}

struct ExtractionJobResult {
    item: WorkItem,
    result: std::result::Result<ExtractionOutput, ExtractionFailure>,
}

pub struct Engine {
    data_dir: PathBuf,
    db: Db,
    extractors: ExtractorRegistry,
}

impl Engine {
    pub fn open(data_dir: impl AsRef<Path>, pdfium_library: Option<&Path>) -> Result<Self> {
        let data_dir = data_dir.as_ref().to_path_buf();
        fs::create_dir_all(&data_dir)?;
        fs::create_dir_all(data_dir.join("logs"))?;
        let db = Db::new(&data_dir)?;
        let pdfium = pdfium_library
            .map(PathBuf::from)
            .or_else(default_pdfium_path);
        let extractors = ExtractorRegistry::new(pdfium.as_deref());
        Ok(Self {
            data_dir,
            db,
            extractors,
        })
    }

    pub fn data_dir(&self) -> &Path {
        &self.data_dir
    }

    pub fn database_path(&self) -> &Path {
        self.db.path()
    }

    pub fn pdfium_available(&self) -> bool {
        self.extractors.pdf_available()
    }

    pub fn pdfium_message(&self) -> String {
        self.extractors.pdf_message()
    }

    fn log_event(&self, scope: &str, message: &str) {
        let logs_dir = self.data_dir.join("logs");
        if fs::create_dir_all(&logs_dir).is_err() {
            return;
        }
        let log_path = logs_dir.join("cluedocs.log");
        if let Ok(metadata) = fs::metadata(&log_path) {
            if metadata.len() > LOG_LIMIT_BYTES {
                let old_path = logs_dir.join("cluedocs.log.old");
                let _ = fs::remove_file(&old_path);
                let _ = fs::rename(&log_path, &old_path);
            }
        }
        if let Ok(mut file) = OpenOptions::new().create(true).append(true).open(&log_path) {
            let _ = writeln!(file, "{} [{scope}] {message}", now_iso());
        }
    }

    // ---------------------------------------------------------------------
    // Sources and libraries
    // ---------------------------------------------------------------------

    pub fn list_libraries(&self) -> Result<Vec<LibrarySummary>> {
        let conn = self.db.conn()?;
        list_libraries(&conn)
    }

    pub fn get_library_detail(&self, library_id: &str) -> Result<LibraryDetail> {
        let conn = self.db.conn()?;
        get_library_detail(&conn, library_id)
    }

    pub fn list_investigations(&self) -> Result<Vec<InvestigationSummary>> {
        let conn = self.db.conn()?;
        list_investigation_summaries(&conn)
    }

    pub fn list_non_searchable(&self, library_id: &str) -> Result<Vec<DocumentSummary>> {
        let conn = self.db.conn()?;
        // Verify the library exists so an empty response never masks a bad id.
        get_library_summary(&conn, library_id)?;
        list_non_searchable_documents(&conn, library_id)
    }

    pub fn activate_library(&self, library_id: &str) -> Result<LibraryDetail> {
        let conn = self.db.conn()?;
        let detail = get_library_detail(&conn, library_id)?;
        setting_set(&conn, "last_active_library_id", library_id)?;
        setting_delete(&conn, "last_active_investigation_id")?;
        Ok(detail)
    }

    pub fn get_document_summary(&self, document_id: &str) -> Result<DocumentSummary> {
        let conn = self.db.conn()?;
        Ok(get_document(&conn, document_id)?.to_summary())
    }

    pub fn preview_sources(
        &self,
        paths: &[String],
        include_subfolders: bool,
    ) -> PreviewSourcesResponse {
        let mut items = Vec::new();
        let mut total_supported = 0u32;
        let mut total_unsupported = 0u32;
        let mut valid_count = 0u32;
        for input in paths {
            let mut item = PathPreview {
                input: input.clone(),
                resolved_path: None,
                kind: None,
                display_name: None,
                is_network: false,
                format: None,
                supported_count: 0,
                unsupported_count: 0,
                total_bytes: 0,
                warning: None,
                error: None,
            };
            match resolve_existing(input) {
                Ok(resolved) => {
                    item.resolved_path = Some(resolved.resolved.clone());
                    item.kind = Some(resolved.kind);
                    item.display_name = Some(resolved.display_name.clone());
                    item.is_network = resolved.is_network;
                    item.format = resolved.format;
                    let mut warnings: Vec<String> = Vec::new();
                    if resolved.is_network {
                        warnings.push(
                            "Network locations may be slower or temporarily unavailable.".into(),
                        );
                    }
                    match resolved.kind {
                        SourceKind::File => {
                            item.supported_count = 1;
                            item.total_bytes = resolved.size_bytes;
                        }
                        SourceKind::Folder => {
                            match scan_folder(
                                &resolved.path,
                                &resolved.display_name,
                                include_subfolders,
                            ) {
                                Ok(scan) => {
                                    for file in &scan.files {
                                        match file.pre_status {
                                            None if file.format.is_some() => {
                                                item.supported_count += 1;
                                                item.total_bytes = item
                                                    .total_bytes
                                                    .saturating_add(file.size_bytes);
                                            }
                                            Some(DocumentStatus::Unsupported) => {
                                                item.unsupported_count += 1;
                                            }
                                            Some(DocumentStatus::Unavailable) => {}
                                            _ => {}
                                        }
                                    }
                                    let online_only = scan
                                        .files
                                        .iter()
                                        .filter(|file| {
                                            file.pre_status == Some(DocumentStatus::Unavailable)
                                        })
                                        .count();
                                    if online_only > 0 {
                                        warnings.push(format!(
                                            "{online_only} online-only file{} won't be opened to avoid downloading {}.",
                                            if online_only == 1 { "" } else { "s" },
                                            if online_only == 1 { "it" } else { "them" }
                                        ));
                                    }
                                    if !scan.warnings.is_empty() {
                                        warnings.push(format!(
                                            "{} folder item{} couldn't be read and will be skipped.",
                                            scan.warnings.len(),
                                            if scan.warnings.len() == 1 { "" } else { "s" }
                                        ));
                                    }
                                }
                                Err(error) => {
                                    item.error = Some(error.to_string());
                                }
                            }
                        }
                    }
                    if item.error.is_none() {
                        valid_count += 1;
                        total_supported =
                            total_supported.saturating_add(item.supported_count);
                        total_unsupported =
                            total_unsupported.saturating_add(item.unsupported_count);
                        if !warnings.is_empty() {
                            item.warning = Some(warnings.join(" "));
                        }
                    }
                }
                Err(error) => {
                    item.error = Some(error.to_string());
                }
            }
            items.push(item);
        }
        PreviewSourcesResponse {
            items,
            total_supported,
            total_unsupported,
            valid_count,
        }
    }

    fn prepare_source(
        &self,
        input: &str,
        include_subfolders: bool,
    ) -> std::result::Result<PreparedSource, String> {
        let resolved = resolve_existing(input).map_err(|error| error.to_string())?;
        let (files, warnings) = match resolved.kind {
            SourceKind::File => {
                let scanned = scan_file(&resolved.path, &resolved.display_name)
                    .map_err(|error| error.to_string())?;
                (vec![scanned], Vec::new())
            }
            SourceKind::Folder => {
                let scan = scan_folder(
                    &resolved.path,
                    &resolved.display_name,
                    include_subfolders,
                )
                .map_err(|error| error.to_string())?;
                (scan.files, scan.warnings)
            }
        };
        Ok(PreparedSource {
            resolved,
            files,
            warnings,
        })
    }

    fn default_library_name(prepared: &PreparedSource) -> String {
        match prepared.resolved.kind {
            SourceKind::Folder => prepared.resolved.display_name.clone(),
            SourceKind::File => Path::new(&prepared.resolved.display_name)
                .file_stem()
                .map(|stem| stem.to_string_lossy().to_string())
                .filter(|name| !name.trim().is_empty())
                .unwrap_or_else(|| prepared.resolved.display_name.clone()),
        }
    }

    pub fn add_sources(
        &self,
        library_id: Option<&str>,
        library_name: Option<&str>,
        paths: &[String],
        include_subfolders: bool,
    ) -> Result<AddSourcesResponse> {
        let requests: Vec<String> = paths
            .iter()
            .map(|path| path.trim().to_string())
            .filter(|path| !path.is_empty())
            .collect();
        if requests.is_empty() {
            return Err(ClueDocsError::InvalidPath(
                "Enter a folder or document path, or choose one below.".into(),
            ));
        }
        let mut conn = self.db.conn()?;
        let existing_library = match library_id {
            Some(id) => Some(get_library_summary(&conn, id)?),
            None => None,
        };
        let mut existing_source_keys: HashSet<String> = HashSet::new();
        if let Some(library) = &existing_library {
            for source in list_sources(&conn, &library.id)? {
                existing_source_keys.insert(path_key(&source.path));
            }
        }

        let mut skipped: Vec<PathSkip> = Vec::new();
        let mut prepared: Vec<PreparedSource> = Vec::new();
        for input in &requests {
            match self.prepare_source(input, include_subfolders) {
                Ok(source) => {
                    let key = path_key(&source.resolved.resolved);
                    if existing_source_keys.contains(&key)
                        || prepared
                            .iter()
                            .any(|item| path_key(&item.resolved.resolved) == key)
                    {
                        skipped.push(PathSkip {
                            input: input.clone(),
                            reason: "This source is already in the library.".into(),
                        });
                    } else {
                        prepared.push(source);
                    }
                }
                Err(reason) => skipped.push(PathSkip {
                    input: input.clone(),
                    reason,
                }),
            }
        }

        if prepared.is_empty() {
            let reason = skipped
                .first()
                .map(|item| item.reason.clone())
                .unwrap_or_else(|| "No valid sources were selected.".into());
            return Err(ClueDocsError::InvalidPath(reason));
        }

        let now = now_iso();
        let tx = conn.transaction()?;
        let (lib_id, creating_library) = match &existing_library {
            Some(library) => (library.id.clone(), false),
            None => {
                let new_id = store::new_id();
                let name = match library_name.map(str::trim).filter(|name| !name.is_empty()) {
                    Some(name) => clean_display_name(name, "Library name")?,
                    None => Self::default_library_name(&prepared[0]),
                };
                tx.execute(
                    "INSERT INTO libraries(id, name, created_at, updated_at, index_revision)
                     VALUES (?1, ?2, ?3, ?3, 0)",
                    params![new_id, name, now],
                )?;
                (new_id, true)
            }
        };

        let mut added_sources = Vec::new();
        let mut total_added_documents = 0u32;
        let mut needs_indexing = false;

        for source in prepared {
            let source_id = store::new_id();
            let warning_text = if source.warnings.is_empty() {
                None
            } else {
                Some(format!(
                    "{} unreadable item{} skipped while scanning.",
                    source.warnings.len(),
                    if source.warnings.len() == 1 { "" } else { "s" }
                ))
            };
            tx.execute(
                "INSERT INTO sources(
                    id, library_id, kind, path, path_key, display_name,
                    include_subfolders, is_network, last_status, last_checked_at, last_error, created_at
                 ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, 'available', ?9, ?10, ?9)",
                params![
                    source_id,
                    lib_id,
                    source.resolved.kind.as_str(),
                    source.resolved.resolved,
                    path_key(&source.resolved.resolved),
                    source.resolved.display_name,
                    if source.resolved.kind == SourceKind::Folder && include_subfolders {
                        1
                    } else {
                        0
                    },
                    if source.resolved.is_network { 1 } else { 0 },
                    now,
                    warning_text,
                ],
            )?;

            for file in source.files {
                if get_document_by_path(&tx, &lib_id, &file.path_key)?.is_some() {
                    continue;
                }
                let (status, detail) = match file.pre_status {
                    Some(status) => (status, file.pre_detail.clone()),
                    None => (DocumentStatus::Pending, None),
                };
                if status == DocumentStatus::Pending {
                    needs_indexing = true;
                }
                let doc_id = store::new_id();
                tx.execute(
                    "INSERT INTO documents(
                        id, library_id, source_id, path, path_key, relative_path, display_name,
                        format, extension, size_bytes, modified_ns, status, status_detail,
                        page_count, block_count, text_chars, extractor_version, extracted_at,
                        indexed_at, created_at, updated_at
                     ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13,
                               NULL, 0, 0, 0, NULL, NULL, ?14, ?14)",
                    params![
                        doc_id,
                        lib_id,
                        source_id,
                        file.path,
                        file.path_key,
                        file.relative_path,
                        file.display_name,
                        file.format.map(Format::as_str),
                        file.extension,
                        file.size_bytes,
                        file.modified_ns,
                        status.as_str(),
                        detail,
                        now,
                    ],
                )?;
                total_added_documents = total_added_documents.saturating_add(1);
            }
            added_sources.push(get_source(&tx, &source_id)?);
        }

        tx.execute(
            "UPDATE libraries SET updated_at = ?1 WHERE id = ?2",
            params![now, lib_id],
        )?;
        setting_set(&tx, "last_active_library_id", &lib_id)?;
        if creating_library {
            setting_delete(&tx, "last_active_investigation_id")?;
        }
        tx.commit()?;

        let library = get_library_summary(&conn, &lib_id)?;
        Ok(AddSourcesResponse {
            library,
            added_sources,
            skipped,
            total_added_documents,
            needs_indexing,
        })
    }

    pub fn rename_library(&self, library_id: &str, name: &str) -> Result<LibrarySummary> {
        let name = clean_display_name(name, "Library name")?;
        let conn = self.db.conn()?;
        let now = now_iso();
        let changed = conn.execute(
            "UPDATE libraries SET name = ?1, updated_at = ?2 WHERE id = ?3",
            params![name, now, library_id],
        )?;
        if changed == 0 {
            return Err(ClueDocsError::NotFound);
        }
        get_library_summary(&conn, library_id)
    }

    pub fn delete_library(&self, library_id: &str) -> Result<()> {
        let conn = self.db.conn()?;
        get_library_summary(&conn, library_id)?;
        conn.execute("DELETE FROM libraries WHERE id = ?1", [library_id])?;
        if setting_get(&conn, "last_active_library_id")?.as_deref() == Some(library_id) {
            let remaining = list_libraries(&conn)?;
            match remaining.first() {
                Some(library) => setting_set(&conn, "last_active_library_id", &library.id)?,
                None => setting_delete(&conn, "last_active_library_id")?,
            }
            setting_delete(&conn, "last_active_investigation_id")?;
        }
        Ok(())
    }

    pub fn remove_source(&self, source_id: &str) -> Result<LibraryDetail> {
        let conn = self.db.conn()?;
        let source = get_source(&conn, source_id)?;
        conn.execute("DELETE FROM sources WHERE id = ?1", [source_id])?;
        let now = now_iso();
        conn.execute(
            "UPDATE libraries SET updated_at = ?1, index_revision = index_revision + 1 WHERE id = ?2",
            params![now, source.library_id],
        )?;
        clear_undo_for_library(&conn, &source.library_id)?;
        get_library_detail(&conn, &source.library_id)
    }

    pub fn relink_source(
        &self,
        source_id: &str,
        raw_path: &str,
        include_subfolders: Option<bool>,
    ) -> Result<LibraryDetail> {
        let mut conn = self.db.conn()?;
        let existing = get_source(&conn, source_id)?;
        let resolved = resolve_existing(raw_path)?;
        if resolved.kind != existing.kind {
            return Err(ClueDocsError::InvalidPath(match existing.kind {
                SourceKind::Folder => {
                    "This source is a folder. Choose the folder's new location.".into()
                }
                SourceKind::File => {
                    "This source is an individual document. Choose the document's new location."
                        .into()
                }
            }));
        }
        let new_key = path_key(&resolved.resolved);
        let duplicate: Option<String> = conn
            .query_row(
                "SELECT id FROM sources WHERE library_id = ?1 AND path_key = ?2 AND id <> ?3",
                params![existing.library_id, new_key, source_id],
                |row| row.get(0),
            )
            .optional()?;
        if duplicate.is_some() {
            return Err(ClueDocsError::InvalidPath(
                "That location is already another source in this library.".into(),
            ));
        }

        let subfolders = include_subfolders.unwrap_or(existing.include_subfolders);
        let prepared = self
            .prepare_source(&resolved.resolved, subfolders)
            .map_err(ClueDocsError::InvalidPath)?;
        let now = now_iso();
        let tx = conn.transaction()?;
        // Relinking replaces the source's discovered documents. Old index rows are
        // removed immediately so stale passages can never be searched before the
        // requested refresh completes.
        tx.execute("DELETE FROM documents WHERE source_id = ?1", [source_id])?;
        tx.execute(
            "UPDATE sources SET path = ?1, path_key = ?2, display_name = ?3, include_subfolders = ?4,
                    is_network = ?5, last_status = 'available', last_checked_at = ?6, last_error = ?7
             WHERE id = ?8",
            params![
                resolved.resolved,
                new_key,
                resolved.display_name,
                if existing.kind == SourceKind::Folder && subfolders { 1 } else { 0 },
                if resolved.is_network { 1 } else { 0 },
                now,
                if prepared.warnings.is_empty() {
                    None
                } else {
                    Some(format!("{} unreadable folder items were skipped.", prepared.warnings.len()))
                },
                source_id,
            ],
        )?;
        for file in prepared.files {
            if get_document_by_path(&tx, &existing.library_id, &file.path_key)?.is_some() {
                continue;
            }
            let (status, detail) = match file.pre_status {
                Some(status) => (status, file.pre_detail.clone()),
                None => (DocumentStatus::Pending, None),
            };
            let doc_id = store::new_id();
            tx.execute(
                "INSERT INTO documents(
                    id, library_id, source_id, path, path_key, relative_path, display_name,
                    format, extension, size_bytes, modified_ns, status, status_detail,
                    page_count, block_count, text_chars, extractor_version, extracted_at,
                    indexed_at, created_at, updated_at
                 ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13,
                           NULL, 0, 0, 0, NULL, NULL, ?14, ?14)",
                params![
                    doc_id,
                    existing.library_id,
                    source_id,
                    file.path,
                    file.path_key,
                    file.relative_path,
                    file.display_name,
                    file.format.map(Format::as_str),
                    file.extension,
                    file.size_bytes,
                    file.modified_ns,
                    status.as_str(),
                    detail,
                    now,
                ],
            )?;
        }
        tx.execute(
            "UPDATE libraries SET updated_at = ?1, index_revision = index_revision + 1 WHERE id = ?2",
            params![now, existing.library_id],
        )?;
        tx.commit()?;
        clear_undo_for_library(&conn, &existing.library_id)?;
        get_library_detail(&conn, &existing.library_id)
    }

    // ---------------------------------------------------------------------
    // Indexing
    // ---------------------------------------------------------------------

    fn emit_progress(
        progress: &mut dyn FnMut(IndexProgress),
        library_id: &str,
        phase: &str,
        counters: &Counters,
        total: u32,
        current_name: Option<String>,
        elapsed: Instant,
        message: Option<String>,
    ) {
        progress(IndexProgress {
            library_id: library_id.to_string(),
            phase: phase.to_string(),
            total,
            completed: counters.completed(),
            unchanged: counters.unchanged,
            indexed: counters.indexed,
            no_text: counters.no_text,
            skipped_other: counters.skipped_other,
            failed: counters.failed,
            removed: counters.removed,
            current_name,
            elapsed_ms: elapsed.elapsed().as_millis() as u64,
            message,
        });
    }

    fn finalize_index_run(
        &self,
        conn: &rusqlite::Connection,
        library_id: &str,
        counters: &Counters,
        total: u32,
        elapsed: Instant,
        library_changed: bool,
        phase: &str,
        message: Option<String>,
    ) -> Result<IndexRunSummary> {
        let now = now_iso();
        if library_changed {
            conn.execute(
                "UPDATE libraries SET updated_at = ?1, index_revision = index_revision + 1 WHERE id = ?2",
                params![now, library_id],
            )?;
            clear_undo_for_library(conn, library_id)?;
        } else {
            conn.execute(
                "UPDATE libraries SET updated_at = ?1 WHERE id = ?2",
                params![now, library_id],
            )?;
        }
        let coverage = coverage_for_library(conn, library_id)?;
        Ok(IndexRunSummary {
            library_id: library_id.to_string(),
            phase: phase.to_string(),
            total,
            completed: counters.completed(),
            unchanged: counters.unchanged,
            indexed: counters.indexed,
            no_text: counters.no_text,
            skipped_other: counters.skipped_other,
            failed: counters.failed,
            removed: counters.removed,
            elapsed_ms: elapsed.elapsed().as_millis() as u64,
            cancelled: phase == "cancelled",
            coverage,
            message,
        })
    }

    /// Refreshes one library using bounded background worker threads. The
    /// progress callback is always invoked on the calling thread.
    pub fn refresh_library<F>(
        &self,
        library_id: &str,
        cancel: &AtomicBool,
        pause: &AtomicBool,
        mut progress: F,
    ) -> Result<IndexRunSummary>
    where
        F: FnMut(IndexProgress),
    {
        let started = Instant::now();
        let conn = self.db.conn()?;
        get_library_summary(&conn, library_id)?;
        let mut counters = Counters::default();
        Self::emit_progress(
            &mut progress,
            library_id,
            "preparing",
            &counters,
            0,
            None,
            started,
            Some("Checking your sources…".into()),
        );

        let sources = list_sources(&conn, library_id)?;
        let mut scanned_sources: Vec<ScannedSource> = Vec::new();
        for source in &sources {
            if cancel.load(Ordering::Relaxed) {
                let summary = self.finalize_index_run(
                    &conn,
                    library_id,
                    &counters,
                    0,
                    started,
                    false,
                    "cancelled",
                    Some("Indexing was cancelled before anything changed.".into()),
                )?;
                Self::emit_progress(
                    &mut progress,
                    library_id,
                    "cancelled",
                    &counters,
                    0,
                    None,
                    started,
                    summary.message.clone(),
                );
                return Ok(summary);
            }
            let status = source_looks_available(Path::new(&source.path), source.kind);
            if status != crate::model::SourceStatus::Available {
                let detail = match status {
                    crate::model::SourceStatus::Missing => {
                        "This source location is missing or was moved. Relink it or remove it."
                    }
                    _ => "This source can't be accessed right now. Check permissions or the connection.",
                };
                scanned_sources.push(ScannedSource {
                    source: source.clone(),
                    status,
                    files: Vec::new(),
                    warnings: vec![detail.to_string()],
                });
                continue;
            }
            let scan_result = match source.kind {
                SourceKind::Folder => scan_folder(
                    Path::new(&source.path),
                    &source.display_name,
                    source.include_subfolders,
                ),
                SourceKind::File => scan_file(Path::new(&source.path), &source.display_name)
                    .map(|file| crate::pathing::ScanResult {
                        files: vec![file],
                        warnings: Vec::new(),
                    }),
            };
            match scan_result {
                Ok(scan) => scanned_sources.push(ScannedSource {
                    source: source.clone(),
                    status: crate::model::SourceStatus::Available,
                    files: scan.files,
                    warnings: scan.warnings,
                }),
                Err(error) => {
                    let io_kind = fs::metadata(&source.path)
                        .err()
                        .and_then(|err| Some(err.kind()));
                    let status = if io_kind == Some(std::io::ErrorKind::PermissionDenied) {
                        crate::model::SourceStatus::Inaccessible
                    } else {
                        crate::model::SourceStatus::Missing
                    };
                    scanned_sources.push(ScannedSource {
                        source: source.clone(),
                        status,
                        files: Vec::new(),
                        warnings: vec![error.to_string()],
                    });
                }
            }
        }

        if cancel.load(Ordering::Relaxed) {
            let summary = self.finalize_index_run(
                &conn,
                library_id,
                &counters,
                0,
                started,
                false,
                "cancelled",
                Some("Indexing was cancelled before anything changed.".into()),
            )?;
            Self::emit_progress(
                &mut progress,
                library_id,
                "cancelled",
                &counters,
                0,
                None,
                started,
                summary.message.clone(),
            );
            return Ok(summary);
        }

        let now = now_iso();
        let mut found_keys: HashSet<String> = HashSet::new();
        let mut unique_files: Vec<(String, ScannedFile)> = Vec::new();
        for scanned in &scanned_sources {
            for file in &scanned.files {
                if found_keys.insert(file.path_key.clone()) {
                    unique_files.push((scanned.source.id.clone(), file.clone()));
                }
            }
        }
        let total = unique_files.len() as u32;

        // Persist source checks and plan document changes atomically.
        let mut library_changed = false;
        let mut work_items: Vec<WorkItem> = Vec::new();
        {
            let tx = conn.unchecked_transaction()?;
            for scanned in &scanned_sources {
                let warning = if scanned.warnings.is_empty() {
                    None
                } else {
                    Some(format!(
                        "{} item{} skipped. {}",
                        scanned.warnings.len(),
                        if scanned.warnings.len() == 1 { "" } else { "s" },
                        scanned.warnings.first().cloned().unwrap_or_default()
                    ))
                };
                tx.execute(
                    "UPDATE sources SET last_status = ?1, last_checked_at = ?2, last_error = ?3 WHERE id = ?4",
                    params![
                        scanned.status.as_str(),
                        now,
                        if scanned.status == crate::model::SourceStatus::Available {
                            warning
                        } else {
                            scanned.warnings.first().cloned()
                        },
                        scanned.source.id
                    ],
                )?;
            }
            let mut existing_map: HashMap<String, DocumentDbRow> = HashMap::new();
            {
                let mut statement = tx.prepare(&format!(
                    "SELECT {} FROM documents WHERE library_id = ?1",
                    DOC_SELECT_COLUMNS
                ))?;
                let rows = statement.query_map([library_id], store::doc_row_from_db)?;
                for row in rows {
                    let row = row?;
                    existing_map.insert(row.path_key.clone(), row);
                }
            }

            // Anything no longer discovered becomes Missing immediately; its
            // blocks are removed so it can never produce stale hits.
            for (key, existing) in &existing_map {
                if !found_keys.contains(key) {
                    if existing.status != DocumentStatus::Missing || existing.block_count > 0 {
                        delete_blocks(&tx, &existing.id)?;
                        tx.execute(
                            "UPDATE documents SET status = 'missing', status_detail = ?1,
                                block_count = 0, text_chars = 0, indexed_at = NULL, updated_at = ?2
                             WHERE id = ?3",
                            params![
                                "No longer found in its source. Refresh again if it was reconnected; relink a moved source.",
                                now,
                                existing.id
                            ],
                        )?;
                        counters.removed = counters.removed.saturating_add(1);
                    }
                    library_changed = true;
                }
            }

            for (source_id, file) in &unique_files {
                let existing = existing_map.get(&file.path_key);
                let eligible = file.format.is_some() && file.pre_status.is_none();
                if eligible {
                    let format = file.format.expect("eligible file has a format");
                    if let Some(existing) = existing {
                        let terminal = matches!(
                            existing.status,
                            DocumentStatus::Indexed
                                | DocumentStatus::NoText
                                | DocumentStatus::Encrypted
                                | DocumentStatus::Corrupt
                        );
                        let consistent = existing.status != DocumentStatus::Indexed
                            || existing.block_count > 0;
                        let unchanged = terminal
                            && consistent
                            && existing.size_bytes == file.size_bytes
                            && existing.modified_ns == file.modified_ns
                            && existing.extractor_version == EXTRACTOR_VERSION
                            && existing.format == Some(format);
                        if unchanged {
                            tx.execute(
                                "UPDATE documents SET source_id = ?1, relative_path = ?2, display_name = ?3 WHERE id = ?4",
                                params![source_id, file.relative_path, file.display_name, existing.id],
                            )?;
                            counters.unchanged = counters.unchanged.saturating_add(1);
                            continue;
                        }
                        delete_blocks(&tx, &existing.id)?;
                        let pending_status = if existing.status == DocumentStatus::Pending
                            && existing.block_count == 0
                            && existing.extracted_at.is_none()
                        {
                            DocumentStatus::Pending
                        } else {
                            DocumentStatus::Changed
                        };
                        tx.execute(
                            "UPDATE documents SET source_id = ?1, relative_path = ?2, display_name = ?3,
                                format = ?4, extension = ?5, size_bytes = ?6, modified_ns = ?7,
                                status = ?8, status_detail = ?9, page_count = NULL, block_count = 0,
                                text_chars = 0, extractor_version = 0, extracted_at = NULL,
                                indexed_at = NULL, updated_at = ?10
                             WHERE id = ?11",
                            params![
                                source_id,
                                file.relative_path,
                                file.display_name,
                                format.as_str(),
                                file.extension,
                                file.size_bytes,
                                file.modified_ns,
                                pending_status.as_str(),
                                if pending_status == DocumentStatus::Changed {
                                    Some("File changed. Waiting to be indexed again.")
                                } else {
                                    None
                                },
                                now,
                                existing.id,
                            ],
                        )?;
                        work_items.push(WorkItem {
                            doc_id: existing.id.clone(),
                            path: PathBuf::from(&file.path),
                            format,
                            display_name: file.display_name.clone(),
                        });
                    } else {
                        let doc_id = store::new_id();
                        tx.execute(
                            "INSERT INTO documents(
                                id, library_id, source_id, path, path_key, relative_path, display_name,
                                format, extension, size_bytes, modified_ns, status, status_detail,
                                page_count, block_count, text_chars, extractor_version, extracted_at,
                                indexed_at, created_at, updated_at
                             ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, 'pending',
                                       NULL, NULL, 0, 0, 0, NULL, NULL, ?12, ?12)",
                            params![
                                doc_id,
                                library_id,
                                source_id,
                                file.path,
                                file.path_key,
                                file.relative_path,
                                file.display_name,
                                format.as_str(),
                                file.extension,
                                file.size_bytes,
                                file.modified_ns,
                                now,
                            ],
                        )?;
                        work_items.push(WorkItem {
                            doc_id,
                            path: PathBuf::from(&file.path),
                            format,
                            display_name: file.display_name.clone(),
                        });
                    }
                    library_changed = true;
                } else {
                    let status = file.pre_status.unwrap_or(DocumentStatus::Unsupported);
                    let detail = file
                        .pre_detail
                        .clone()
                        .or_else(|| Some("This file can't be searched.".into()));
                    if let Some(existing) = existing {
                        let changed = existing.status != status
                            || existing.status_detail != detail
                            || existing.format != file.format
                            || existing.size_bytes != file.size_bytes
                            || existing.modified_ns != file.modified_ns;
                        if existing.block_count > 0 || existing.text_chars > 0 {
                            delete_blocks(&tx, &existing.id)?;
                        }
                        tx.execute(
                            "UPDATE documents SET source_id = ?1, relative_path = ?2, display_name = ?3,
                                format = ?4, extension = ?5, size_bytes = ?6, modified_ns = ?7,
                                status = ?8, status_detail = ?9, page_count = NULL, block_count = 0,
                                text_chars = 0, extractor_version = 0, extracted_at = NULL,
                                indexed_at = NULL, updated_at = ?10
                             WHERE id = ?11",
                            params![
                                source_id,
                                file.relative_path,
                                file.display_name,
                                file.format.map(Format::as_str),
                                file.extension,
                                file.size_bytes,
                                file.modified_ns,
                                status.as_str(),
                                detail,
                                now,
                                existing.id,
                            ],
                        )?;
                        if changed {
                            library_changed = true;
                        }
                    } else {
                        let doc_id = store::new_id();
                        tx.execute(
                            "INSERT INTO documents(
                                id, library_id, source_id, path, path_key, relative_path, display_name,
                                format, extension, size_bytes, modified_ns, status, status_detail,
                                page_count, block_count, text_chars, extractor_version, extracted_at,
                                indexed_at, created_at, updated_at
                             ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13,
                                       NULL, 0, 0, 0, NULL, NULL, ?14, ?14)",
                            params![
                                doc_id,
                                library_id,
                                source_id,
                                file.path,
                                file.path_key,
                                file.relative_path,
                                file.display_name,
                                file.format.map(Format::as_str),
                                file.extension,
                                file.size_bytes,
                                file.modified_ns,
                                status.as_str(),
                                detail,
                                now,
                            ],
                        )?;
                        library_changed = true;
                    }
                    counters.skipped_other = counters.skipped_other.saturating_add(1);
                }
            }
            tx.commit()?;
        }

        Self::emit_progress(
            &mut progress,
            library_id,
            "indexing",
            &counters,
            total,
            None,
            started,
            if work_items.is_empty() {
                Some("No new text to extract.".into())
            } else {
                Some(format!(
                    "Preparing to read {} changed or new document{}.",
                    work_items.len(),
                    if work_items.len() == 1 { "" } else { "s" }
                ))
            },
        );

        let mut cancelled = false;
        if !work_items.is_empty() {
            let total_jobs = work_items.len();
            let (pdf_items, other_items): (Vec<WorkItem>, Vec<WorkItem>) = work_items
                .into_iter()
                .partition(|item| item.format == Format::Pdf);
            let worker_count = if other_items.is_empty() {
                0
            } else {
                std::env::var("CLUEDOCS_INDEX_THREADS")
                    .ok()
                    .and_then(|value| value.parse::<usize>().ok())
                    .unwrap_or_else(|| {
                        std::thread::available_parallelism()
                            .map(|value| value.get())
                            .unwrap_or(2)
                    })
                    .clamp(1, 8)
                    .min(other_items.len())
            };

            let next = AtomicUsize::new(0);
            let (sender, receiver) = mpsc::channel::<ExtractionJobResult>();
            let extraction_result: Result<()> = std::thread::scope(|scope| -> Result<()> {
                for _ in 0..worker_count {
                    let sender = sender.clone();
                    let next = &next;
                    let work = &other_items;
                    let extractors = &self.extractors;
                    scope.spawn(move || loop {
                        if cancel.load(Ordering::Relaxed) {
                            break;
                        }
                        while pause.load(Ordering::Relaxed) && !cancel.load(Ordering::Relaxed) {
                            std::thread::sleep(Duration::from_millis(35));
                        }
                        if cancel.load(Ordering::Relaxed) {
                            break;
                        }
                        let index = next.fetch_add(1, Ordering::SeqCst);
                        if index >= work.len() {
                            break;
                        }
                        let item = work[index].clone();
                        // Worker threads never touch PDFium. Only DOCX/TXT/MD
                        // extraction runs in this bounded pool.
                        let result = extractors.extract_non_pdf(item.format, &item.path);
                        if sender
                            .send(ExtractionJobResult { item, result })
                            .is_err()
                        {
                            break;
                        }
                    });
                }
                drop(sender);

                let mut received = 0usize;
                let mut was_paused = false;

                // PDF extraction is serialized on the coordinator thread while
                // the bounded pool extracts DOCX and text documents in parallel.
                for item in pdf_items {
                    if cancel.load(Ordering::Relaxed) {
                        cancelled = true;
                        break;
                    }
                    if pause.load(Ordering::Relaxed) {
                        if !was_paused {
                            was_paused = true;
                            Engine::emit_progress(
                                &mut progress,
                                library_id,
                                "paused",
                                &counters,
                                total,
                                None,
                                started,
                                Some("Paused. Documents already indexed stay searchable.".into()),
                            );
                        }
                        while pause.load(Ordering::Relaxed) && !cancel.load(Ordering::Relaxed) {
                            std::thread::sleep(Duration::from_millis(40));
                        }
                        if cancel.load(Ordering::Relaxed) {
                            cancelled = true;
                            break;
                        }
                        was_paused = false;
                        Engine::emit_progress(
                            &mut progress,
                            library_id,
                            "indexing",
                            &counters,
                            total,
                            None,
                            started,
                            Some("Resumed indexing.".into()),
                        );
                    }
                    let result = self.extractors.extract(item.format, &item.path);
                    persist_extraction_job(
                        &conn,
                        library_id,
                        ExtractionJobResult { item, result },
                        &mut counters,
                        &mut progress,
                        total,
                        started,
                        &mut library_changed,
                    )?;
                    received += 1;
                }

                // A pause that was requested as the last job finished still needs an
                // honest acknowledgement, and cancellation stays distinct from success.
                while !cancelled && received < total_jobs {
                    if cancel.load(Ordering::Relaxed) {
                        cancelled = true;
                        break;
                    }
                    match receiver.recv_timeout(Duration::from_millis(70)) {
                        Ok(job) => {
                            was_paused = false;
                            received += 1;
                            if cancel.load(Ordering::Relaxed) {
                                cancelled = true;
                                break;
                            }
                            persist_extraction_job(
                                &conn,
                                library_id,
                                job,
                                &mut counters,
                                &mut progress,
                                total,
                                started,
                                &mut library_changed,
                            )?;
                        }
                        Err(mpsc::RecvTimeoutError::Timeout) => {
                            if cancel.load(Ordering::Relaxed) {
                                cancelled = true;
                                break;
                            }
                            let paused_now = pause.load(Ordering::Relaxed);
                            if paused_now != was_paused {
                                was_paused = paused_now;
                                Engine::emit_progress(
                                    &mut progress,
                                    library_id,
                                    if paused_now { "paused" } else { "indexing" },
                                    &counters,
                                    total,
                                    None,
                                    started,
                                    Some(if paused_now {
                                        "Paused. Documents already indexed stay searchable.".into()
                                    } else {
                                        "Resumed indexing.".into()
                                    }),
                                );
                            }
                        }
                        Err(mpsc::RecvTimeoutError::Disconnected) => break,
                    }
                }
                Ok(())
            });
            extraction_result?;
        }

        // A pause that was requested as the last job finished still needs an
        // honest acknowledgement, and cancellation stays distinct from success.
        if cancel.load(Ordering::Relaxed) {
            cancelled = true;
        }
        let phase = if cancelled { "cancelled" } else { "complete" };
        let message = if cancelled {
            Some(
                "Indexing was cancelled. Completed documents are searchable; anything still waiting is marked as not indexed."
                    .into(),
            )
        } else {
            Some(format!(
                "Index refreshed: {} searched, {} unchanged, {} without text, {} skipped, {} failed.",
                counters.indexed + counters.unchanged,
                counters.unchanged,
                counters.no_text,
                counters.skipped_other,
                counters.failed
            ))
        };
        let summary = self.finalize_index_run(
            &conn,
            library_id,
            &counters,
            total,
            started,
            library_changed,
            phase,
            message.clone(),
        )?;
        Self::emit_progress(
            &mut progress,
            library_id,
            phase,
            &counters,
            total,
            None,
            started,
            message,
        );
        self.log_event(
            "index",
            &format!(
                "phase={} total={} completed={} indexed={} unchanged={} no_text={} skipped={} failed={} removed={} elapsed_ms={}",
                phase,
                summary.total,
                summary.completed,
                summary.indexed,
                summary.unchanged,
                summary.no_text,
                summary.skipped_other,
                summary.failed,
                summary.removed,
                summary.elapsed_ms
            ),
        );
        Ok(summary)
    }
}

fn persist_extraction_job(
    conn: &rusqlite::Connection,
    library_id: &str,
    job: ExtractionJobResult,
    counters: &mut Counters,
    progress: &mut dyn FnMut(IndexProgress),
    total: u32,
    started: Instant,
    library_changed: &mut bool,
) -> Result<()> {
    let now = now_iso();
    let update = conn.unchecked_transaction()?;
    match job.result {
        Ok(output) => {
            let output = ExtractorRegistry::normalize_output(output);
            if output.blocks.is_empty() {
                update.execute(
                    "UPDATE documents SET status = 'no_text', status_detail = ?1,
                        page_count = ?2, block_count = 0, text_chars = 0,
                        extractor_version = ?3, extracted_at = ?4,
                        indexed_at = NULL, updated_at = ?4
                     WHERE id = ?5",
                    params![
                        if output.page_count.is_some() {
                            "No extractable text layer was found. This PDF was not OCR'd."
                        } else {
                            "No readable text was found in this document."
                        },
                        output.page_count,
                        EXTRACTOR_VERSION,
                        now,
                        job.item.doc_id
                    ],
                )?;
                counters.no_text = counters.no_text.saturating_add(1);
            } else {
                let mut stored = Vec::with_capacity(output.blocks.len());
                let mut total_chars = 0u64;
                for block in output.blocks {
                    let normalized = normalize_for_search(&block.raw_text);
                    let chars = block.raw_text.chars().count() as u64;
                    total_chars = total_chars.saturating_add(chars);
                    stored.push(StoredBlock {
                        locator_label: block.locator.label(),
                        locator: block.locator,
                        heading: block.heading,
                        normalized_text: normalized,
                        char_count: chars.min(u32::MAX as u64) as u32,
                        raw_text: block.raw_text,
                    });
                }
                delete_blocks(&update, &job.item.doc_id)?;
                insert_blocks_tx(&update, &job.item.doc_id, &stored)?;
                update.execute(
                    "UPDATE documents SET status = 'indexed', status_detail = NULL,
                        page_count = ?1, block_count = ?2, text_chars = ?3,
                        extractor_version = ?4, extracted_at = ?5,
                        indexed_at = ?5, updated_at = ?5
                     WHERE id = ?6",
                    params![
                        output.page_count,
                        stored.len() as u32,
                        total_chars.min(u32::MAX as u64) as u32,
                        EXTRACTOR_VERSION,
                        now,
                        job.item.doc_id
                    ],
                )?;
                counters.indexed = counters.indexed.saturating_add(1);
            }
        }
        Err(failure) => {
            let (status, bucket) = match failure.kind {
                FailureKind::Encrypted => (DocumentStatus::Encrypted, "failed"),
                FailureKind::Corrupt => (DocumentStatus::Corrupt, "failed"),
                FailureKind::Excluded => (DocumentStatus::Excluded, "skipped"),
                FailureKind::Unavailable => (DocumentStatus::Unavailable, "skipped"),
            };
            delete_blocks(&update, &job.item.doc_id)?;
            update.execute(
                "UPDATE documents SET status = ?1, status_detail = ?2,
                    page_count = NULL, block_count = 0, text_chars = 0,
                    extractor_version = 0, extracted_at = ?3, indexed_at = NULL,
                    updated_at = ?3
                 WHERE id = ?4",
                params![status.as_str(), failure.detail, now, job.item.doc_id],
            )?;
            if bucket == "failed" {
                counters.failed = counters.failed.saturating_add(1);
            } else {
                counters.skipped_other = counters.skipped_other.saturating_add(1);
            }
        }
    }
    update.commit()?;
    *library_changed = true;
    Engine::emit_progress(
        progress,
        library_id,
        "indexing",
        counters,
        total,
        Some(job.item.display_name),
        started,
        None,
    );
    Ok(())
}

#[derive(Default)]
struct Counters {
    unchanged: u32,
    indexed: u32,
    no_text: u32,
    skipped_other: u32,
    failed: u32,
    removed: u32,
}

impl Counters {
    fn completed(&self) -> u32 {
        self.unchanged
            .saturating_add(self.indexed)
            .saturating_add(self.no_text)
            .saturating_add(self.skipped_other)
            .saturating_add(self.failed)
    }
}

fn clean_display_name(raw: &str, label: &str) -> Result<String> {
    let value = raw.split_whitespace().collect::<Vec<_>>().join(" ");
    if value.is_empty() {
        return Err(ClueDocsError::InvalidQuery(format!("{label} can't be empty.")));
    }
    if value.chars().count() > 120 {
        return Err(ClueDocsError::InvalidQuery(format!(
            "{label} must be 120 characters or fewer."
        )));
    }
    Ok(value)
}

fn format_rank(format: Format) -> u8 {
    match format {
        Format::Pdf => 0,
        Format::Docx => 1,
        Format::Txt => 2,
        Format::Markdown => 3,
    }
}

fn default_investigation_name(query: &str) -> String {
    let compact = query.split_whitespace().collect::<Vec<_>>().join(" ");
    let shortened: String = compact.chars().take(52).collect();
    let suffix = if compact.chars().count() > 52 { "…" } else { "" };
    let now = chrono::Local::now();
    format!(
        "{}{} · {} {}",
        shortened,
        suffix,
        now.format("%b"),
        now.day()
    )
}

impl Engine {
    // ---------------------------------------------------------------------
    // Scoped search and investigations
    // ---------------------------------------------------------------------

    pub fn bootstrap(&self) -> Result<Bootstrap> {
        let conn = self.db.conn()?;
        let libraries = list_libraries(&conn)?;
        let investigations = list_investigation_summaries(&conn)?;
        let stored_active_library = setting_get(&conn, "last_active_library_id")?;
        let stored_active_investigation = setting_get(&conn, "last_active_investigation_id")?;

        let active_investigation = match stored_active_investigation {
            Some(id) if !id.is_empty() => match self.get_investigation(&id) {
                Ok(detail) => Some(detail),
                Err(ClueDocsError::NotFound) => {
                    setting_delete(&conn, "last_active_investigation_id")?;
                    None
                }
                Err(error) => return Err(error),
            },
            _ => None,
        };

        let active_library_id = active_investigation
            .as_ref()
            .map(|detail| detail.library_id.clone())
            .or_else(|| {
                stored_active_library
                    .filter(|id| libraries.iter().any(|library| &library.id == id))
            })
            .or_else(|| libraries.first().map(|library| library.id.clone()));
        let active_library = match active_library_id {
            Some(id) => get_library_detail(&conn, &id).ok(),
            None => None,
        };

        Ok(Bootstrap {
            app_version: APP_VERSION.to_string(),
            data_dir: self.data_dir.to_string_lossy().to_string(),
            pdfium_available: self.pdfium_available(),
            pdfium_message: self.pdfium_message(),
            libraries,
            investigations,
            active_library,
            active_investigation,
            index_status: IndexStatus::default(),
        })
    }

    pub fn get_investigation(&self, investigation_id: &str) -> Result<InvestigationDetail> {
        let mut conn = self.db.conn()?;
        let (detail, _) = self.reconcile_investigation_conn(&mut conn, investigation_id)?;
        Ok(detail)
    }

    pub fn set_active_investigation(&self, investigation_id: Option<&str>) -> Result<()> {
        let conn = self.db.conn()?;
        match investigation_id {
            Some(id) if !id.is_empty() => {
                let library_id = store::investigation_library_id(&conn, id)?;
                setting_set(&conn, "last_active_investigation_id", id)?;
                setting_set(&conn, "last_active_library_id", &library_id)?;
            }
            _ => setting_delete(&conn, "last_active_investigation_id")?,
        }
        Ok(())
    }

    pub fn rename_investigation(&self, investigation_id: &str, name: &str) -> Result<InvestigationDetail> {
        let name = clean_display_name(name, "Investigation name")?;
        let conn = self.db.conn()?;
        store::rename_investigation(&conn, investigation_id, &name)?;
        get_investigation_detail(&conn, investigation_id)
    }

    pub fn delete_investigation(&self, investigation_id: &str) -> Result<()> {
        let conn = self.db.conn()?;
        let existing: Option<String> = conn
            .query_row(
                "SELECT id FROM investigations WHERE id = ?1",
                [investigation_id],
                |row| row.get(0),
            )
            .optional()?;
        if existing.is_none() {
            return Err(ClueDocsError::NotFound);
        }
        conn.execute("DELETE FROM investigations WHERE id = ?1", [investigation_id])?;
        if setting_get(&conn, "last_active_investigation_id")?.as_deref() == Some(investigation_id) {
            setting_delete(&conn, "last_active_investigation_id")?;
        }
        Ok(())
    }

    /// Searches every indexed block in the candidate scope. Returns a persisted
    /// stage row and the full grouped result set.
    fn compute_stage(
        &self,
        conn: &mut rusqlite::Connection,
        library_id: &str,
        mut stage: StageRow,
    ) -> Result<(StageRow, StageResult)> {
        let compiled = CompiledQuery::compile(&stage.query, stage.mode, stage.match_case)?;
        // Deduplicate and keep only currently searchable documents.
        let indexed: HashSet<String> = list_indexed_document_ids(conn, library_id)?
            .into_iter()
            .collect();
        let mut seen = HashSet::new();
        let scope_ids: Vec<String> = stage
            .scope_document_ids
            .iter()
            .filter(|id| indexed.contains(*id) && seen.insert((*id).clone()))
            .cloned()
            .collect();
        stage.scope_document_ids = scope_ids.clone();
        stage.scope_document_count = scope_ids.len() as u32;

        conn.execute_batch(
            "CREATE TEMP TABLE IF NOT EXISTS scope_ids (id TEXT PRIMARY KEY);
             DELETE FROM scope_ids;",
        )?;
        {
            let tx = conn.transaction()?;
            {
                let mut insert = tx.prepare("INSERT OR IGNORE INTO scope_ids(id) VALUES (?1)")?;
                for id in &scope_ids {
                    insert.execute([id])?;
                }
            }
            tx.commit()?;
        }

        struct DocAccumulator {
            document: DocumentSummary,
            locations: Vec<LocationHitGroup>,
            occurrence_count: u32,
        }

        let mut docs: HashMap<String, DocAccumulator> = HashMap::new();
        let mut total_occurrences = 0u32;
        let mut matched_location_count = 0u32;
        {
            let mut statement = conn.prepare(
                "SELECT b.id, b.document_id, b.ordinal, b.locator_json, b.locator_label,
                        b.heading, b.raw_text, b.normalized_text
                 FROM blocks b
                 INNER JOIN scope_ids s ON s.id = b.document_id
                 ORDER BY b.document_id ASC, b.ordinal ASC",
            )?;
            let mut rows = statement.query([])?;
            while let Some(row) = rows.next()? {
                let block = HitBlockRow {
                    block_id: row.get(0)?,
                    document_id: row.get(1)?,
                    ordinal: row.get(2)?,
                    locator: serde_json::from_str(&row.get::<_, String>(3)?)?,
                    locator_label: row.get(4)?,
                    heading: row.get(5)?,
                    raw_text: row.get(6)?,
                    normalized_text: row.get(7)?,
                };
                let matches = compiled.find_in_block(&block.raw_text, &block.normalized_text);
                if matches.is_empty() {
                    continue;
                }
                if !docs.contains_key(&block.document_id) {
                    let document = get_document(conn, &block.document_id)?.to_summary();
                    docs.insert(
                        block.document_id.clone(),
                        DocAccumulator {
                            document,
                            locations: Vec::new(),
                            occurrence_count: 0,
                        },
                    );
                }
                let accumulator = docs
                    .get_mut(&block.document_id)
                    .ok_or(ClueDocsError::NotFound)?;
                let base_index = accumulator.occurrence_count;
                let mut occurrences = Vec::with_capacity(matches.len());
                for (offset, matched) in matches.iter().enumerate() {
                    occurrences.push(Occurrence {
                        index_at_location: (offset + 1) as u32,
                        index_in_document: base_index + (offset + 1) as u32,
                        normalized_start: matched.normalized_start,
                        normalized_end: matched.normalized_end,
                        raw_start: matched.raw_start,
                        raw_end: matched.raw_end,
                        matched_text: matched.matched_text.clone(),
                        context_before: matched.context_before.clone(),
                        context_after: matched.context_after.clone(),
                    });
                }
                let count = occurrences.len() as u32;
                accumulator.occurrence_count = accumulator.occurrence_count.saturating_add(count);
                total_occurrences = total_occurrences.saturating_add(count);
                matched_location_count = matched_location_count.saturating_add(1);
                accumulator.locations.push(LocationHitGroup {
                    block_id: block.block_id,
                    ordinal: block.ordinal,
                    locator: block.locator,
                    locator_label: block.locator_label,
                    heading: block.heading,
                    occurrence_count: count,
                    occurrences,
                });
            }
        }

        let mut doc_ids: Vec<String> = docs.keys().cloned().collect();
        doc_ids.sort_by(|a, b| {
            let left = &docs[a].document;
            let right = &docs[b].document;
            left.relative_path
                .to_lowercase()
                .cmp(&right.relative_path.to_lowercase())
                .then_with(|| left.relative_path.cmp(&right.relative_path))
                .then_with(|| left.id.cmp(&right.id))
        });

        let mut groups = Vec::with_capacity(doc_ids.len());
        let mut format_map: BTreeMap<u8, FormatCount> = BTreeMap::new();
        for doc_id in &doc_ids {
            let accumulator = docs.remove(doc_id).ok_or(ClueDocsError::NotFound)?;
            if let Some(format) = accumulator.document.format {
                let entry = format_map.entry(format_rank(format)).or_insert(FormatCount {
                    format,
                    documents: 0,
                    locations: 0,
                    occurrences: 0,
                });
                entry.documents = entry.documents.saturating_add(1);
                entry.locations = entry
                    .locations
                    .saturating_add(accumulator.locations.len() as u32);
                entry.occurrences = entry.occurrences.saturating_add(accumulator.occurrence_count);
            }
            groups.push(DocumentHitGroup {
                document: accumulator.document,
                occurrence_count: accumulator.occurrence_count,
                location_count: accumulator.locations.len() as u32,
                locations: accumulator.locations,
            });
        }
        let format_breakdown: Vec<FormatCount> = format_map.into_values().collect();
        let matched_document_ids: Vec<String> = groups
            .iter()
            .map(|group| group.document.id.clone())
            .collect();
        let matched_document_count = matched_document_ids.len() as u32;
        let removed_document_count = stage
            .scope_document_count
            .saturating_sub(matched_document_count);

        stage.matched_document_ids = matched_document_ids;
        stage.matched_document_count = matched_document_count;
        stage.matched_location_count = matched_location_count;
        stage.total_occurrences = total_occurrences;
        stage.removed_document_count = removed_document_count;
        stage.format_breakdown = format_breakdown.clone();

        let result = StageResult {
            stage_id: stage.id.clone(),
            investigation_id: stage.investigation_id.clone(),
            query: stage.query.clone(),
            mode: stage.mode,
            match_case: stage.match_case,
            scope_kind: stage.scope_kind,
            scope_document_count: stage.scope_document_count,
            matched_document_count,
            matched_location_count,
            total_occurrences,
            removed_document_count,
            format_breakdown,
            groups,
        };
        Ok((stage, result))
    }

    fn reconcile_investigation_conn(
        &self,
        conn: &mut rusqlite::Connection,
        investigation_id: &str,
    ) -> Result<(InvestigationDetail, Option<String>)> {
        let library_id = store::investigation_library_id(conn, investigation_id)?;
        let library = get_library_summary(conn, &library_id)?;
        let stages = list_stages(conn, investigation_id)?;
        if stages.is_empty() {
            return Ok((get_investigation_detail(conn, investigation_id)?, None));
        }
        let needs_reconcile = stages
            .iter()
            .any(|stage| stage.library_index_revision != library.index_revision);
        if !needs_reconcile {
            return Ok((get_investigation_detail(conn, investigation_id)?, None));
        }

        let old_final = stages.last().cloned();
        let old_final_ids: HashSet<String> = old_final
            .as_ref()
            .map(|stage| stage.matched_document_ids.iter().cloned().collect())
            .unwrap_or_default();
        let indexed_ids = list_indexed_document_ids(conn, &library_id)?;
        let indexed_set: HashSet<String> = indexed_ids.iter().cloned().collect();
        let mut previous_matched: Option<Vec<String>> = None;
        let mut recomputed: Vec<StageRow> = Vec::with_capacity(stages.len());
        for old in &stages {
            let scope_ids: Vec<String> = if old.scope_kind == ScopeKind::Library {
                indexed_ids.clone()
            } else if let Some(previous) = &previous_matched {
                previous
                    .iter()
                    .filter(|id| indexed_set.contains(*id))
                    .cloned()
                    .collect()
            } else {
                old.scope_document_ids
                    .iter()
                    .filter(|id| indexed_set.contains(*id))
                    .cloned()
                    .collect()
            };
            let skeleton = StageRow {
                id: old.id.clone(),
                investigation_id: old.investigation_id.clone(),
                position: old.position,
                query: old.query.clone(),
                mode: old.mode,
                match_case: old.match_case,
                scope_kind: old.scope_kind,
                scope_previous_stage_id: old.scope_previous_stage_id.clone(),
                scope_document_ids: scope_ids,
                scope_document_count: 0,
                timestamp: old.timestamp.clone(),
                matched_document_ids: Vec::new(),
                matched_document_count: 0,
                matched_location_count: 0,
                total_occurrences: 0,
                removed_document_count: 0,
                format_breakdown: Vec::new(),
                library_index_revision: library.index_revision,
            };
            let (mut new_stage, _) = self.compute_stage(conn, &library_id, skeleton)?;
            new_stage.timestamp = old.timestamp.clone();
            previous_matched = Some(new_stage.matched_document_ids.clone());
            recomputed.push(new_stage);
        }

        let new_final = recomputed.last();
        let new_final_ids: HashSet<String> = new_final
            .map(|stage| stage.matched_document_ids.iter().cloned().collect())
            .unwrap_or_default();
        let removed_from_final = old_final_ids.difference(&new_final_ids).count();
        let added_to_final = new_final_ids.difference(&old_final_ids).count();
        let old_docs = old_final
            .as_ref()
            .map(|stage| stage.matched_document_count)
            .unwrap_or(0);
        let new_docs = new_final.map(|stage| stage.matched_document_count).unwrap_or(0);
        let old_occ = old_final.as_ref().map(|stage| stage.total_occurrences).unwrap_or(0);
        let new_occ = new_final.map(|stage| stage.total_occurrences).unwrap_or(0);
        let note = if removed_from_final == 0
            && added_to_final == 0
            && old_docs == new_docs
            && old_occ == new_occ
        {
            "The index was refreshed and this trail was rechecked. Its results did not change."
                .to_string()
        } else {
            let mut message = format!(
                "The index changed since this trail was saved. Results now reflect the current index: the final step moved from {old_docs} to {new_docs} documents and from {old_occ} to {new_occ} matches."
            );
            if removed_from_final > 0 {
                message.push_str(&format!(
                    " {removed_from_final} previously matched document{} {} no longer searchable (changed, missing, or removed).",
                    if removed_from_final == 1 { "" } else { "s" },
                    if removed_from_final == 1 { "is" } else { "are" }
                ));
            }
            if added_to_final > 0 {
                message.push_str(&format!(
                    " {added_to_final} document{} now match as well.",
                    if added_to_final == 1 { " also" } else { "s also" }
                ));
            }
            message
        };
        let tx = conn.transaction()?;
        replace_stages_tx(&tx, investigation_id, &recomputed)?;
        tx.execute(
            "UPDATE investigations SET updated_at = ?1, refresh_note = ?2 WHERE id = ?3",
            params![now_iso(), note, investigation_id],
        )?;
        tx.execute("DELETE FROM undo_stack WHERE investigation_id = ?1", [investigation_id])?;
        tx.commit()?;
        Ok((get_investigation_detail(conn, investigation_id)?, Some(note)))
    }

    pub fn run_search(&self, request: &SearchRequest) -> Result<SearchRunResponse> {
        // Compile up front for clear validation messages before touching data.
        let _compiled = CompiledQuery::compile(&request.query, request.mode, request.match_case)?;
        let query_display = request.query.trim().to_string();
        let mut conn = self.db.conn()?;
        let library = get_library_summary(&conn, &request.library_id)?;
        let mut investigation_id = request.investigation_id.clone();
        if let Some(id) = &investigation_id {
            let belongs = store::investigation_library_id(&conn, id)?;
            if belongs != request.library_id {
                return Err(ClueDocsError::InvalidQuery(
                    "That investigation belongs to a different library.".into(),
                ));
            }
            let _ = self.reconcile_investigation_conn(&mut conn, id)?;
        }
        let current_stages = match &investigation_id {
            Some(id) => list_stages(&conn, id)?,
            None => Vec::new(),
        };
        let indexed_ids = list_indexed_document_ids(&conn, &library.id)?;
        if indexed_ids.is_empty() {
            return Err(ClueDocsError::InvalidQuery(
                "There are no searchable documents yet. Add sources and build the index first."
                    .into(),
            ));
        }
        let indexed_set: HashSet<String> = indexed_ids.iter().cloned().collect();
        let now = now_iso();
        let before_snapshot = current_stages.clone();
        let mut new_stages: Vec<StageRow>;
        let mut notice: Option<String> = None;
        let mut selected_result: Option<StageResult> = None;

        match &request.target {
            SearchTarget::Global => {
                let stage_id = store::new_id();
                let skeleton = StageRow {
                    id: stage_id,
                    investigation_id: investigation_id.clone().unwrap_or_default(),
                    position: 1,
                    query: query_display.clone(),
                    mode: request.mode,
                    match_case: request.match_case,
                    scope_kind: ScopeKind::Library,
                    scope_previous_stage_id: None,
                    scope_document_ids: indexed_ids.clone(),
                    scope_document_count: indexed_ids.len() as u32,
                    timestamp: now.clone(),
                    matched_document_ids: Vec::new(),
                    matched_document_count: 0,
                    matched_location_count: 0,
                    total_occurrences: 0,
                    removed_document_count: 0,
                    format_breakdown: Vec::new(),
                    library_index_revision: library.index_revision,
                };
                let (stage, result) = self.compute_stage(&mut conn, &library.id, skeleton)?;
                if !before_snapshot.is_empty() {
                    notice = Some(format!(
                        "Searched the entire library and replaced {} earlier step{}. Use Undo to restore the previous trail.",
                        before_snapshot.len(),
                        if before_snapshot.len() == 1 { "" } else { "s" }
                    ));
                }
                new_stages = vec![stage];
                selected_result = Some(result);
            }
            SearchTarget::Narrow { after_stage_id } => {
                let Some(inv_id) = investigation_id.clone() else {
                    return Err(ClueDocsError::InvalidQuery(
                        "Start an investigation before narrowing its results.".into(),
                    ));
                };
                let index = current_stages
                    .iter()
                    .position(|stage| &stage.id == after_stage_id)
                    .ok_or(ClueDocsError::NotFound)?;
                let selected = current_stages[index].clone();
                let scope_ids: Vec<String> = selected
                    .matched_document_ids
                    .iter()
                    .filter(|id| indexed_set.contains(*id))
                    .cloned()
                    .collect();
                if scope_ids.is_empty() {
                    return Err(ClueDocsError::InvalidQuery(
                        "The previous step matched no documents to narrow inside. Search the entire library or edit an earlier step."
                            .into(),
                    ));
                }
                let dropped = current_stages.len().saturating_sub(index + 1);
                let skeleton = StageRow {
                    id: store::new_id(),
                    investigation_id: inv_id,
                    position: selected.position + 1,
                    query: query_display.clone(),
                    mode: request.mode,
                    match_case: request.match_case,
                    scope_kind: ScopeKind::Documents,
                    scope_previous_stage_id: Some(selected.id.clone()),
                    scope_document_ids: scope_ids.clone(),
                    scope_document_count: scope_ids.len() as u32,
                    timestamp: now.clone(),
                    matched_document_ids: Vec::new(),
                    matched_document_count: 0,
                    matched_location_count: 0,
                    total_occurrences: 0,
                    removed_document_count: 0,
                    format_breakdown: Vec::new(),
                    library_index_revision: library.index_revision,
                };
                let (stage, result) = self.compute_stage(&mut conn, &library.id, skeleton)?;
                if dropped > 0 {
                    notice = Some(format!(
                        "Replaced {dropped} later step{} after this point. Use Undo to restore {}.",
                        if dropped == 1 { "" } else { "s" },
                        if dropped == 1 { "it" } else { "them" }
                    ));
                }
                new_stages = current_stages[..=index].to_vec();
                new_stages.push(stage);
                selected_result = Some(result);
            }
            SearchTarget::Edit { stage_id } => {
                let Some(inv_id) = investigation_id.clone() else {
                    return Err(ClueDocsError::InvalidQuery(
                        "There is no saved step to update.".into(),
                    ));
                };
                let index = current_stages
                    .iter()
                    .position(|stage| &stage.id == stage_id)
                    .ok_or(ClueDocsError::NotFound)?;
                let original = current_stages[index].clone();
                let scope_ids: Vec<String> = if original.scope_kind == ScopeKind::Library {
                    indexed_ids.clone()
                } else {
                    original
                        .scope_document_ids
                        .iter()
                        .filter(|id| indexed_set.contains(*id))
                        .cloned()
                        .collect()
                };
                if scope_ids.is_empty() {
                    return Err(ClueDocsError::InvalidQuery(
                        "This step's original scope has no searchable documents. Search the entire library instead."
                            .into(),
                    ));
                }
                let dropped = current_stages.len().saturating_sub(index + 1);
                let skeleton = StageRow {
                    id: original.id.clone(),
                    investigation_id: inv_id,
                    position: original.position,
                    query: query_display.clone(),
                    mode: request.mode,
                    match_case: request.match_case,
                    scope_kind: original.scope_kind,
                    scope_previous_stage_id: original.scope_previous_stage_id.clone(),
                    scope_document_ids: scope_ids.clone(),
                    scope_document_count: scope_ids.len() as u32,
                    timestamp: now.clone(),
                    matched_document_ids: Vec::new(),
                    matched_document_count: 0,
                    matched_location_count: 0,
                    total_occurrences: 0,
                    removed_document_count: 0,
                    format_breakdown: Vec::new(),
                    library_index_revision: library.index_revision,
                };
                let (stage, result) = self.compute_stage(&mut conn, &library.id, skeleton)?;
                notice = Some(if dropped > 0 {
                    format!(
                        "Updated this step in its original scope and replaced {dropped} later step{}. Use Undo to restore {}.",
                        if dropped == 1 { "" } else { "s" },
                        if dropped == 1 { "it" } else { "them" }
                    )
                } else {
                    "Updated this step in its original scope.".into()
                });
                new_stages = current_stages[..index].to_vec();
                new_stages.push(stage);
                selected_result = Some(result);
            }
        }

        let creating = investigation_id.is_none();
        let inv_id = match investigation_id.take() {
            Some(id) => id,
            None => {
                let id = store::new_id();
                for stage in &mut new_stages {
                    stage.investigation_id = id.clone();
                }
                store::insert_investigation(
                    &conn,
                    &id,
                    &library.id,
                    &default_investigation_name(&query_display),
                    &now,
                )?;
                id
            }
        };
        // Compute result's investigation id matches the new investigation.
        let mut stage_result = selected_result.ok_or_else(|| {
            ClueDocsError::message("The search didn't produce a result.")
        })?;
        stage_result.investigation_id = inv_id.clone();
        let active_stage_id = new_stages
            .last()
            .map(|stage| stage.id.clone())
            .ok_or(ClueDocsError::NotFound)?;

        let tx = conn.transaction()?;
        if !creating && !before_snapshot.is_empty() {
            push_undo_snapshot(&tx, &inv_id, &before_snapshot)?;
        }
        replace_stages_tx(&tx, &inv_id, &new_stages)?;
        tx.execute(
            "UPDATE investigations SET updated_at = ?1, refresh_note = NULL WHERE id = ?2",
            params![now, inv_id],
        )?;
        setting_set(&tx, "last_active_investigation_id", &inv_id)?;
        setting_set(&tx, "last_active_library_id", &library.id)?;
        tx.commit()?;

        let investigation = get_investigation_detail(&conn, &inv_id)?;
        Ok(SearchRunResponse {
            undo_available: investigation.undo_available,
            investigation,
            stage_result,
            active_stage_id,
            notice,
        })
    }

    pub fn undo_last_action(&self, investigation_id: &str) -> Result<UndoResponse> {
        let mut conn = self.db.conn()?;
        let library_id = store::investigation_library_id(&conn, investigation_id)?;
        let restored = pop_undo_snapshot(&mut conn, investigation_id)?;
        if restored.is_empty() {
            return Err(ClueDocsError::message("There's no earlier search to undo."));
        }
        // Library refreshes clear undo history, so revisions normally match.
        // If anything did change, reconcile immediately rather than showing
        // stale restored counts.
        let (_, reconcile_note) = self.reconcile_investigation_conn(&mut conn, investigation_id)?;
        let stages = list_stages(&conn, investigation_id)?;
        let latest = stages.last().cloned().ok_or(ClueDocsError::NotFound)?;
        let detail = get_investigation_detail(&conn, investigation_id)?;
        let (_, stage_result) = self.compute_stage(&mut conn, &library_id, latest.clone())?;
        let notice = reconcile_note.unwrap_or_else(|| "Undid the last search change.".into());
        Ok(UndoResponse {
            undo_available: detail.undo_available,
            investigation: detail,
            stage_result,
            active_stage_id: latest.id,
            notice: Some(notice),
        })
    }

    pub fn get_stage_view(&self, stage_id: &str) -> Result<StageViewResponse> {
        let mut conn = self.db.conn()?;
        let original = get_stage(&conn, stage_id)?;
        let library_id = store::investigation_library_id(&conn, &original.investigation_id)?;
        let reconcile_note = {
            let (_, note) = self.reconcile_investigation_conn(&mut conn, &original.investigation_id)?;
            note
        };
        let stage = get_stage(&conn, stage_id)?;
        let investigation = get_investigation_detail(&conn, &original.investigation_id)?;
        let (_, stage_result) = self.compute_stage(&mut conn, &library_id, stage.clone())?;
        Ok(StageViewResponse {
            investigation,
            stage_result,
            notice: reconcile_note,
        })
    }

    pub fn get_block_preview(&self, block_id: i64) -> Result<BlockPreview> {
        let conn = self.db.conn()?;
        get_block_preview(&conn, block_id)
    }

    fn reconcile_for_stage(
        &self,
        conn: &mut rusqlite::Connection,
        stage_id: &str,
    ) -> Result<(StageRow, InvestigationDetail)> {
        let original = get_stage(conn, stage_id)?;
        let _ = self.reconcile_investigation_conn(conn, &original.investigation_id)?;
        let stage = get_stage(conn, stage_id)?;
        let detail = get_investigation_detail(conn, &original.investigation_id)?;
        Ok((stage, detail))
    }

    pub fn copy_stage_documents(&self, stage_id: &str, destination: &str) -> Result<CopyReport> {
        let mut conn = self.db.conn()?;
        let (stage, _) = self.reconcile_for_stage(&mut conn, stage_id)?;
        let dest = validate_destination_directory(destination)?;
        let mut documents = Vec::with_capacity(stage.matched_document_ids.len());
        for id in &stage.matched_document_ids {
            if let Ok(doc) = get_document(&conn, id) {
                documents.push(doc.to_summary());
            }
        }
        crate::copy::copy_documents(&documents, &dest)
    }

    pub fn export_stage(
        &self,
        stage_id: &str,
        kind: ExportKind,
        destination: &str,
    ) -> Result<ExportReport> {
        let mut conn = self.db.conn()?;
        let (stage, investigation) = self.reconcile_for_stage(&mut conn, stage_id)?;
        let dest = validate_export_path(destination)?;
        let library_id = investigation.library_id.clone();
        let library = get_library_summary(&conn, &library_id)?;
        let all_stages = list_stages(&conn, &investigation.id)?;
        let upto = all_stages
            .iter()
            .position(|item| item.id == stage.id)
            .ok_or(ClueDocsError::NotFound)?;
        let stages = all_stages[..=upto].to_vec();
        let mut results = Vec::with_capacity(stages.len());
        for item in &stages {
            let (_, result) = self.compute_stage(&mut conn, &library_id, item.clone())?;
            results.push(result);
        }
        export_stage(ExportInput {
            kind,
            destination: &dest,
            library: &library,
            investigation: &investigation,
            stages: &stages,
            results: &results,
        })
    }

    pub fn citations_for_stage(&self, stage_id: &str) -> Result<String> {
        let mut conn = self.db.conn()?;
        let (stage, _) = self.reconcile_for_stage(&mut conn, stage_id)?;
        let library_id = store::investigation_library_id(&conn, &stage.investigation_id)?;
        let (_, result) = self.compute_stage(&mut conn, &library_id, stage)?;
        let mut lines = Vec::new();
        for group in result.groups {
            for location in group.locations {
                lines.push(format!("{} — {}", group.document.relative_path, location.locator_label));
            }
        }
        Ok(lines.join("\n"))
    }
}

// Keep the explicit column list in one place for refresh planning.
const DOC_SELECT_COLUMNS: &str = "id, library_id, source_id, path, path_key, relative_path, display_name, \
    format, extension, size_bytes, modified_ns, status, status_detail, page_count, block_count, \
    text_chars, extractor_version, extracted_at, indexed_at, created_at, updated_at";
