use std::collections::{BTreeMap, HashMap, HashSet};
use std::fs::{self, OpenOptions};
use std::io::Write;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
use std::sync::mpsc;
use std::sync::Mutex;
use std::time::{Duration, Instant};

use chrono::Datelike;
use rusqlite::{params, OptionalExtension};

use crate::error::{ClueDocsError, Result};
use crate::export::{export_stage, ExportInput};
use crate::extract::ExtractorRegistry;
use crate::model::*;
use crate::normalize::{canonical_excerpt, normalize_for_search, CanonicalExcerpt};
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
const STAGE_VIEW_CACHE_MAX_ENTRIES: usize = 2;
const STAGE_VIEW_CACHE_MAX_ENTRY_BYTES: usize = 600 * 1024;
const STAGE_VIEW_CACHE_MAX_TOTAL_BYTES: usize = 720 * 1024;

#[cfg(test)]
static P2_STALE_FILL_HOOK: Mutex<Option<(mpsc::SyncSender<()>, mpsc::Receiver<()>)>> =
    Mutex::new(None);

#[cfg(test)]
fn p2_stale_fill_checkpoint() {
    if let Some((entered, release)) = P2_STALE_FILL_HOOK
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner())
        .take()
    {
        entered.send(()).expect("stale-fill entered signal");
        release.recv().expect("stale-fill release signal");
    }
}

fn stage_view_fill_checkpoint() {
    #[cfg(test)]
    p2_stale_fill_checkpoint();
}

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
    stage_view_cache: Mutex<StageViewCache>,
}

#[derive(PartialEq, Eq)]
struct StageViewCacheKey {
    library_id: String,
    stage_id: String,
    investigation_id: String,
    query: String,
    mode: SearchMode,
    match_case: bool,
    scope_kind: ScopeKind,
    parent_stage_id: Option<String>,
    scope_document_ids: Vec<String>,
    scope_document_count: u32,
    indexed_document_ids: Vec<String>,
}

impl StageViewCacheKey {
    fn from_stage(
        library_id: &str,
        stage: &StageRow,
        indexed_document_ids: Vec<String>,
    ) -> Self {
        Self {
            library_id: library_id.to_string(),
            stage_id: stage.id.clone(),
            investigation_id: stage.investigation_id.clone(),
            query: stage.query.clone(),
            mode: stage.mode,
            match_case: stage.match_case,
            scope_kind: stage.scope_kind,
            parent_stage_id: stage.parent_stage_id.clone(),
            scope_document_ids: stage.scope_document_ids.clone(),
            scope_document_count: stage.scope_document_count,
            indexed_document_ids,
        }
    }
}

struct StageViewCacheEntry {
    key: StageViewCacheKey,
    result: StageResult,
    bytes: usize,
}

#[derive(Default)]
struct StageViewCache {
    conn: Option<rusqlite::Connection>,
    data_version: Option<i64>,
    entries: Vec<StageViewCacheEntry>,
    total_bytes: usize,
}

fn stage_view_data_version(conn: &rusqlite::Connection) -> Result<i64> {
    Ok(conn.query_row("PRAGMA data_version", [], |row| row.get(0))?)
}

fn string_vec_retained_bytes(values: &Vec<String>) -> usize {
    values.capacity() * std::mem::size_of::<String>()
        + values
            .iter()
            .map(|value| value.capacity())
            .sum::<usize>()
}

fn stage_view_cache_key_bytes(key: &StageViewCacheKey) -> usize {
    std::mem::size_of::<StageViewCacheKey>()
        + key.library_id.capacity()
        + key.stage_id.capacity()
        + key.investigation_id.capacity()
        + key.query.capacity()
        + key
            .parent_stage_id
            .as_ref()
            .map_or(0, |value| value.capacity())
        + string_vec_retained_bytes(&key.scope_document_ids)
        + string_vec_retained_bytes(&key.indexed_document_ids)
}

fn stage_result_retained_bytes(result: &StageResult) -> usize {
    let mut bytes = std::mem::size_of::<StageResult>()
        + result.stage_id.capacity()
        + result.investigation_id.capacity()
        + result.query.capacity()
        + result.format_breakdown.capacity() * std::mem::size_of::<FormatCount>()
        + result.groups.capacity() * std::mem::size_of::<DocumentHitGroup>();
    for group in &result.groups {
        let document = &group.document;
        bytes += document.id.capacity()
            + document.library_id.capacity()
            + document.source_id.capacity()
            + document.path.capacity()
            + document.relative_path.capacity()
            + document.display_name.capacity()
            + document.extension.capacity()
            + document
                .modified_iso
                .as_ref()
                .map_or(0, |value| value.capacity())
            + document
                .status_detail
                .as_ref()
                .map_or(0, |value| value.capacity())
            + document
                .extracted_at
                .as_ref()
                .map_or(0, |value| value.capacity())
            + document
                .indexed_at
                .as_ref()
                .map_or(0, |value| value.capacity());
        bytes += group.locations.capacity() * std::mem::size_of::<LocationHitGroup>();
        for location in &group.locations {
            bytes += location.locator_label.capacity();
            bytes += location
                .heading
                .as_ref()
                .map_or(0, |value| value.capacity());
            bytes += location.occurrences.capacity() * std::mem::size_of::<Occurrence>();
            for occurrence in &location.occurrences {
                bytes += occurrence.matched_text.capacity()
                    + occurrence.context_before.capacity()
                    + occurrence.context_after.capacity();
            }
        }
    }
    bytes
}

fn stage_view_cache_entry_bytes(key: &StageViewCacheKey, result: &StageResult) -> usize {
    stage_view_cache_key_bytes(key) + stage_result_retained_bytes(result)
}

fn store_stage_view_cache_entry(
    entries: &mut Vec<StageViewCacheEntry>,
    total_bytes: &mut usize,
    key: StageViewCacheKey,
    result: StageResult,
) {
    let bytes = stage_view_cache_entry_bytes(&key, &result);
    if bytes > STAGE_VIEW_CACHE_MAX_ENTRY_BYTES || bytes > STAGE_VIEW_CACHE_MAX_TOTAL_BYTES {
        return;
    }
    let mut index = 0;
    while index < entries.len() {
        if entries[index].key == key {
            let removed = entries.remove(index);
            *total_bytes = total_bytes.saturating_sub(removed.bytes);
        } else {
            index += 1;
        }
    }
    while entries.len() >= STAGE_VIEW_CACHE_MAX_ENTRIES {
        let removed = entries.remove(0);
        *total_bytes = total_bytes.saturating_sub(removed.bytes);
    }
    if total_bytes.saturating_add(bytes) > STAGE_VIEW_CACHE_MAX_TOTAL_BYTES {
        return;
    }
    *total_bytes += bytes;
    entries.push(StageViewCacheEntry {
        key,
        result,
        bytes,
    });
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
            stage_view_cache: Mutex::new(StageViewCache::default()),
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

fn next_position(stages: &[StageRow]) -> u32 {
    stages
        .iter()
        .map(|stage| stage.position)
        .max()
        .unwrap_or(0)
        .saturating_add(1)
}

/// Parent-before-child order derived from durable parent links (never from array
/// position). Sibling order follows the stable creation `position`.
fn tree_order(stages: &[StageRow]) -> Vec<usize> {
    let count = stages.len();
    let index_by_id: HashMap<&str, usize> = stages
        .iter()
        .enumerate()
        .map(|(index, stage)| (stage.id.as_str(), index))
        .collect();
    let mut emitted = vec![false; count];
    let mut order = Vec::with_capacity(count);
    while order.len() < count {
        let mut progressed = false;
        for (index, stage) in stages.iter().enumerate() {
            if emitted[index] {
                continue;
            }
            let parent_ready = match &stage.parent_stage_id {
                None => true,
                Some(parent_id) => match index_by_id.get(parent_id.as_str()) {
                    None => true,
                    Some(&parent_index) => emitted[parent_index] || parent_index == index,
                },
            };
            if parent_ready {
                emitted[index] = true;
                order.push(index);
                progressed = true;
            }
        }
        if !progressed {
            // Corrupt cyclic links must not hang the app; render order falls
            // back to stable creation order for the unreachable remainder.
            for (index, done) in emitted.iter_mut().enumerate() {
                if !*done {
                    *done = true;
                    order.push(index);
                }
            }
        }
    }
    order
}

fn descendant_ids(stages: &[StageRow], root_id: &str) -> HashSet<String> {
    let mut ids: HashSet<String> = HashSet::from([root_id.to_string()]);
    for index in tree_order(stages) {
        let stage = &stages[index];
        if let Some(parent_id) = &stage.parent_stage_id {
            if ids.contains(parent_id) {
                ids.insert(stage.id.clone());
            }
        }
    }
    ids
}

/// Whether a surviving stage is rendered at the root of the branch tree after
/// `removed` has been deleted. Missing parents and malformed cyclic ancestry
/// are treated as root-level, matching the frontend tree projection.
fn is_root_level_after_removal(
    by_id: &HashMap<&str, &StageRow>,
    removed: &HashSet<String>,
    stage: &StageRow,
) -> bool {
    let Some(mut parent_id) = stage.parent_stage_id.as_deref() else {
        return true;
    };
    if removed.contains(parent_id) {
        return true;
    }
    let mut seen = HashSet::new();
    loop {
        if !seen.insert(parent_id) {
            return true;
        }
        let Some(parent) = by_id.get(parent_id) else {
            return true;
        };
        match parent.parent_stage_id.as_deref() {
            None => return false,
            Some(next) if removed.contains(next) => return true,
            Some(next) => parent_id = next,
        }
    }
}

/// Pure replacement rule for deleting a branch when its investigation's
/// selected stage is inside the removed subtree: nearest surviving ancestor,
/// then the preceding surviving root by creation position, then the following
/// surviving root, otherwise no branch remains.
fn branch_fallback_id(
    stages: &[StageRow],
    removed: &HashSet<String>,
    target_id: &str,
) -> Option<String> {
    let by_id: HashMap<&str, &StageRow> = stages
        .iter()
        .map(|stage| (stage.id.as_str(), stage))
        .collect();
    let target = by_id.get(target_id)?;

    let mut seen = HashSet::new();
    let mut ancestor_id = target.parent_stage_id.as_deref();
    while let Some(id) = ancestor_id {
        if !seen.insert(id) {
            break;
        }
        let Some(ancestor) = by_id.get(id) else {
            break;
        };
        if !removed.contains(id) {
            return Some(ancestor.id.clone());
        }
        ancestor_id = ancestor.parent_stage_id.as_deref();
    }

    let survivors: Vec<&StageRow> = stages
        .iter()
        .filter(|stage| !removed.contains(&stage.id))
        .collect();
    if survivors.is_empty() {
        return None;
    }
    let mut roots: Vec<&StageRow> = survivors
        .iter()
        .copied()
        .filter(|stage| is_root_level_after_removal(&by_id, removed, stage))
        .collect();
    roots.sort_by(|left, right| {
        left.position
            .cmp(&right.position)
            .then_with(|| left.id.cmp(&right.id))
    });
    if let Some(previous) = roots
        .iter()
        .rev()
        .find(|stage| stage.position < target.position)
    {
        return Some(previous.id.clone());
    }
    if let Some(next) = roots.iter().find(|stage| stage.position > target.position) {
        return Some(next.id.clone());
    }
    // Defensive fallback for an otherwise unreachable malformed graph: never
    // leave a non-empty investigation without a branch when one survives.
    survivors
        .iter()
        .max_by(|left, right| {
            left.position
                .cmp(&right.position)
                .then_with(|| left.id.cmp(&right.id))
        })
        .map(|stage| stage.id.clone())
}

/// Candidate documents for a node given its parent's freshly recomputed matches.
fn scope_ids_for_node(
    stage: &StageRow,
    parent_matched: Option<&[String]>,
    indexed_ids: &[String],
    indexed_set: &HashSet<String>,
) -> Vec<String> {
    if let Some(parent_ids) = parent_matched {
        parent_ids
            .iter()
            .filter(|id| indexed_set.contains(*id))
            .cloned()
            .collect()
    } else if stage.scope_kind == ScopeKind::Library {
        indexed_ids.to_vec()
    } else {
        stage
            .scope_document_ids
            .iter()
            .filter(|id| indexed_set.contains(*id))
            .cloned()
            .collect()
    }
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
        let name = clean_display_name(name, "Search name")?;
        let conn = self.db.conn()?;
        store::rename_investigation(&conn, investigation_id, &name)?;
        get_investigation_detail(&conn, investigation_id)
    }

    pub fn delete_investigation(
        &self,
        investigation_id: &str,
    ) -> Result<DeleteInvestigationResponse> {
        let mut conn = self.db.conn()?;
        let library_id = store::investigation_library_id(&conn, investigation_id)?;
        let active_id = setting_get(&conn, "last_active_investigation_id")?;
        if active_id.as_deref() != Some(investigation_id) {
            let tx = conn.transaction()?;
            store::delete_investigation(&tx, investigation_id)?;
            tx.commit()?;
            return Ok(DeleteInvestigationResponse {
                active_investigation: None,
                stage_result: None,
                active_stage_id: None,
                active_changed: false,
            });
        }

        // Snapshot the same updated_at DESC, id DESC order the sidebar shows,
        // restricted to this library, before removing the active saved search.
        let summaries = list_investigation_summaries(&conn)?;
        let siblings: Vec<&InvestigationSummary> = summaries
            .iter()
            .filter(|summary| summary.library_id == library_id)
            .collect();
        let replacement_id = siblings
            .iter()
            .position(|summary| summary.id == investigation_id)
            .and_then(|index| {
                if index > 0 {
                    Some(siblings[index - 1].id.clone())
                } else {
                    siblings.get(index + 1).map(|summary| summary.id.clone())
                }
            });

        let tx = conn.transaction()?;
        store::delete_investigation(&tx, investigation_id)?;
        if let Some(replacement_id) = replacement_id.as_deref() {
            setting_set(&tx, "last_active_investigation_id", replacement_id)?;
            setting_set(&tx, "last_active_library_id", &library_id)?;
        } else {
            setting_delete(&tx, "last_active_investigation_id")?;
            // Keep the deleted saved search's library active so bootstrap
            // lands on that library's home rather than another library.
            setting_set(&tx, "last_active_library_id", &library_id)?;
        }
        tx.commit()?;

        let Some(replacement_id) = replacement_id else {
            return Ok(DeleteInvestigationResponse {
                active_investigation: None,
                stage_result: None,
                active_stage_id: None,
                active_changed: true,
            });
        };

        let replacement = get_investigation_detail(&conn, &replacement_id)?;
        if let Some(active_stage_id) = replacement.active_stage_id.clone() {
            let view = self.get_stage_view(&active_stage_id)?;
            return Ok(DeleteInvestigationResponse {
                active_investigation: Some(view.investigation),
                stage_result: Some(view.stage_result),
                active_stage_id: Some(active_stage_id),
                active_changed: true,
            });
        }
        Ok(DeleteInvestigationResponse {
            active_investigation: Some(replacement),
            stage_result: None,
            active_stage_id: None,
            active_changed: true,
        })
    }

    pub fn delete_stage(&self, stage_id: &str) -> Result<DeleteStageResponse> {
        let mut conn = self.db.conn()?;
        let target = get_stage(&conn, stage_id)?;
        let investigation_id = target.investigation_id.clone();
        let investigation = get_investigation_detail(&conn, &investigation_id)?;
        let library_id = investigation.library_id.clone();
        let stages = list_stages(&conn, &investigation_id)?;
        let removed = descendant_ids(&stages, stage_id);
        let deleted_stage_count = removed.len() as u32;
        let selection_removed = investigation
            .active_stage_id
            .as_ref()
            .is_some_and(|active_id| removed.contains(active_id));
        let next_active_id = if selection_removed {
            branch_fallback_id(&stages, &removed, stage_id)
        } else {
            investigation.active_stage_id.clone()
        };
        let remaining = stages
            .iter()
            .filter(|stage| !removed.contains(&stage.id))
            .count();
        debug_assert!(remaining == 0 || next_active_id.is_some());
        let is_active_investigation = setting_get(&conn, "last_active_investigation_id")?
            .as_deref()
            == Some(investigation_id.as_str());
        // Removing the last branch deletes the active saved search itself, so
        // the active view changes even when the investigation was on its root.
        let active_changed = is_active_investigation && (selection_removed || remaining == 0);
        let now = now_iso();

        {
            let tx = conn.transaction()?;
            {
                let mut delete_stage_row = tx.prepare(
                    "DELETE FROM stages WHERE investigation_id = ?1 AND id = ?2",
                )?;
                for removed_id in &removed {
                    delete_stage_row.execute(params![investigation_id, removed_id])?;
                }
            }
            // Branch deletion is not undoable. Drop every older edit snapshot
            // for this saved search so Undo cannot resurrect a removed subtree.
            tx.execute(
                "DELETE FROM undo_stack WHERE investigation_id = ?1",
                [&investigation_id],
            )?;
            if remaining > 0 {
                tx.execute(
                    "UPDATE investigations
                        SET updated_at = ?1, refresh_note = NULL, active_stage_id = ?2
                      WHERE id = ?3",
                    params![now, next_active_id, investigation_id],
                )?;
                if is_active_investigation {
                    setting_set(&tx, "last_active_investigation_id", &investigation_id)?;
                    setting_set(&tx, "last_active_library_id", &library_id)?;
                }
            } else {
                tx.execute(
                    "DELETE FROM investigations WHERE id = ?1",
                    [&investigation_id],
                )?;
                if is_active_investigation {
                    setting_delete(&tx, "last_active_investigation_id")?;
                    setting_set(&tx, "last_active_library_id", &library_id)?;
                }
            }
            tx.commit()?;
        }

        if remaining == 0 {
            return Ok(DeleteStageResponse {
                investigation: None,
                stage_result: None,
                active_stage_id: None,
                active_changed,
                deleted_stage_count,
            });
        }

        if active_changed {
            if let Some(replacement_id) = next_active_id.clone() {
                drop(conn);
                // Compute the replacement's view after the commit so the
                // response carries fresh results and reconciliation state.
                let view = self.get_stage_view(&replacement_id)?;
                return Ok(DeleteStageResponse {
                    active_stage_id: view
                        .investigation
                        .active_stage_id
                        .clone()
                        .or(Some(replacement_id)),
                    stage_result: Some(view.stage_result),
                    investigation: Some(view.investigation),
                    active_changed: true,
                    deleted_stage_count,
                });
            }
        }

        let updated = get_investigation_detail(&conn, &investigation_id)?;
        Ok(DeleteStageResponse {
            investigation: Some(updated),
            stage_result: None,
            active_stage_id: next_active_id,
            active_changed,
            deleted_stage_count,
        })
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
            "CREATE TEMP TABLE IF NOT EXISTS scope_ids (id TEXT PRIMARY KEY) WITHOUT ROWID;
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
        let mut excerpt_keys: HashMap<CanonicalExcerpt, u32> = HashMap::new();
        let mut total_occurrences = 0u32;
        let mut matched_location_count = 0u32;
        {
            let mut statement = conn.prepare(
                "SELECT b.id, b.document_id, b.ordinal, b.locator_json, b.locator_label,
                        b.heading, b.raw_text, b.normalized_text
                 FROM scope_ids s
                 CROSS JOIN blocks b ON b.document_id = s.id
                 ORDER BY s.id COLLATE BINARY ASC, b.ordinal ASC",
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
                    let canonical = canonical_excerpt(
                        &matched.context_before,
                        &matched.matched_text,
                        &matched.context_after,
                    );
                    let next_key = u32::try_from(excerpt_keys.len())
                        .map_err(|_| ClueDocsError::message("Too many distinct excerpts to display."))?;
                    let excerpt_key = *excerpt_keys.entry(canonical).or_insert(next_key);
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
                        excerpt_key,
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

        let indexed_ids = list_indexed_document_ids(conn, &library_id)?;
        let indexed_set: HashSet<String> = indexed_ids.iter().cloned().collect();
        let mut recomputed_by_id: HashMap<String, StageRow> = HashMap::new();
        let mut slots: Vec<Option<StageRow>> = vec![None; stages.len()];
        // Recompute in parent-before-child order while keeping every branch and
        // every node id. Each child is recomputed against its parent's new matches.
        for index in tree_order(&stages) {
            let old = &stages[index];
            let parent_matched = old.parent_stage_id.as_ref().and_then(|parent_id| {
                recomputed_by_id
                    .get(parent_id)
                    .map(|parent| parent.matched_document_ids.as_slice())
            });
            let scope_ids =
                scope_ids_for_node(old, parent_matched, &indexed_ids, &indexed_set);
            let skeleton = StageRow {
                id: old.id.clone(),
                investigation_id: old.investigation_id.clone(),
                position: old.position,
                query: old.query.clone(),
                mode: old.mode,
                match_case: old.match_case,
                scope_kind: old.scope_kind,
                parent_stage_id: old.parent_stage_id.clone(),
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
            recomputed_by_id.insert(new_stage.id.clone(), new_stage.clone());
            slots[index] = Some(new_stage);
        }
        let recomputed: Vec<StageRow> = slots
            .into_iter()
            .enumerate()
            .map(|(index, slot)| slot.ok_or_else(|| {
                ClueDocsError::message(format!(
                    "The saved search could not be recomputed (search {index} was missing)."
                ))
            }))
            .collect::<Result<Vec<_>>>()?;

        let mut changed_nodes = 0usize;
        let mut old_total_docs = 0u64;
        let mut new_total_docs = 0u64;
        let mut old_total_occ = 0u64;
        let mut new_total_occ = 0u64;
        for (old, new) in stages.iter().zip(recomputed.iter()) {
            old_total_docs += old.matched_document_count as u64;
            new_total_docs += new.matched_document_count as u64;
            old_total_occ += old.total_occurrences as u64;
            new_total_occ += new.total_occurrences as u64;
            if old.matched_document_count != new.matched_document_count
                || old.total_occurrences != new.total_occurrences
            {
                changed_nodes += 1;
            }
        }
        let note = if changed_nodes == 0 {
            "The index was refreshed and this saved search was rechecked. Its results did not change."
                .to_string()
        } else {
            format!(
                "The index changed since this saved search was saved. Results now reflect the current index: {changed_nodes} of {} search{} changed. Matched documents across the tree went from {old_total_docs} to {new_total_docs}, and matches from {old_total_occ} to {new_total_occ}.",
                recomputed.len(),
                if recomputed.len() == 1 { "" } else { "es" }
            )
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
                    "That saved search belongs to a different library.".into(),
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
        let editing = matches!(request.target, SearchTarget::Edit { .. });
        let mut new_stages: Vec<StageRow>;
        let mut notice: Option<String> = None;
        let selected_result: Option<StageResult>;
        let active_stage_id: String;

        match &request.target {
            SearchTarget::Global => {
                let stage_id = store::new_id();
                let skeleton = StageRow {
                    id: stage_id.clone(),
                    investigation_id: investigation_id.clone().unwrap_or_default(),
                    position: next_position(&current_stages),
                    query: query_display.clone(),
                    mode: request.mode,
                    match_case: request.match_case,
                    scope_kind: ScopeKind::Library,
                    parent_stage_id: None,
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
                // A library-wide search is always a new root branch beside the
                // existing tree; it never replaces or truncates existing nodes.
                new_stages = current_stages.clone();
                new_stages.push(stage);
                selected_result = Some(result);
                active_stage_id = stage_id;
            }
            SearchTarget::Narrow { after_stage_id } => {
                let Some(inv_id) = investigation_id.clone() else {
                    return Err(ClueDocsError::InvalidQuery(
                        "Start a saved search before searching inside its results.".into(),
                    ));
                };
                let selected = current_stages
                    .iter()
                    .find(|stage| &stage.id == after_stage_id)
                    .cloned()
                    .ok_or(ClueDocsError::NotFound)?;
                let scope_ids: Vec<String> = selected
                    .matched_document_ids
                    .iter()
                    .filter(|id| indexed_set.contains(*id))
                    .cloned()
                    .collect();
                if scope_ids.is_empty() {
                    return Err(ClueDocsError::InvalidQuery(
                        "This search matched no documents to search inside. Edit this search, return to All documents, or search the entire library."
                            .into(),
                    ));
                }
                let stage_id = store::new_id();
                let skeleton = StageRow {
                    id: stage_id.clone(),
                    investigation_id: inv_id,
                    position: next_position(&current_stages),
                    query: query_display.clone(),
                    mode: request.mode,
                    match_case: request.match_case,
                    scope_kind: ScopeKind::Documents,
                    parent_stage_id: Some(selected.id.clone()),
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
                // Adding a child keeps every existing child and sibling.
                new_stages = current_stages.clone();
                new_stages.push(stage);
                selected_result = Some(result);
                active_stage_id = stage_id;
            }
            SearchTarget::Edit { stage_id } => {
                let Some(inv_id) = investigation_id.clone() else {
                    return Err(ClueDocsError::InvalidQuery(
                        "There is no saved search to update.".into(),
                    ));
                };
                let index = current_stages
                    .iter()
                    .position(|stage| &stage.id == stage_id)
                    .ok_or(ClueDocsError::NotFound)?;
                let original = current_stages[index].clone();
                let mut updated = current_stages.clone();
                let parent_matched = original
                    .parent_stage_id
                    .as_ref()
                    .and_then(|parent_id| updated.iter().find(|stage| &stage.id == parent_id))
                    .map(|parent| parent.matched_document_ids.clone());
                let scope_ids = scope_ids_for_node(
                    &original,
                    parent_matched.as_deref(),
                    &indexed_ids,
                    &indexed_set,
                );
                let skeleton = StageRow {
                    id: original.id.clone(),
                    investigation_id: inv_id.clone(),
                    position: original.position,
                    query: query_display.clone(),
                    mode: request.mode,
                    match_case: request.match_case,
                    scope_kind: original.scope_kind,
                    parent_stage_id: original.parent_stage_id.clone(),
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
                let (mut new_node, result) = self.compute_stage(&mut conn, &library.id, skeleton)?;
                new_node.timestamp = now.clone();
                updated[index] = new_node;
                // Keep every descendant id; recompute each against its parent's
                // freshly updated matches. Sibling branches are not touched.
                let affected = descendant_ids(&updated, stage_id);
                for position in tree_order(&updated) {
                    let node_id = updated[position].id.clone();
                    if &node_id == stage_id || !affected.contains(&node_id) {
                        continue;
                    }
                    let old = updated[position].clone();
                    let parent_matched = old
                        .parent_stage_id
                        .as_ref()
                        .and_then(|parent_id| updated.iter().find(|stage| &stage.id == parent_id))
                        .map(|parent| parent.matched_document_ids.clone());
                    let scope_ids = scope_ids_for_node(
                        &old,
                        parent_matched.as_deref(),
                        &indexed_ids,
                        &indexed_set,
                    );
                    let skeleton = StageRow {
                        id: old.id.clone(),
                        investigation_id: inv_id.clone(),
                        position: old.position,
                        query: old.query.clone(),
                        mode: old.mode,
                        match_case: old.match_case,
                        scope_kind: old.scope_kind,
                        parent_stage_id: old.parent_stage_id.clone(),
                        scope_document_ids: scope_ids.clone(),
                        scope_document_count: scope_ids.len() as u32,
                        timestamp: old.timestamp.clone(),
                        matched_document_ids: Vec::new(),
                        matched_document_count: 0,
                        matched_location_count: 0,
                        total_occurrences: 0,
                        removed_document_count: 0,
                        format_breakdown: Vec::new(),
                        library_index_revision: library.index_revision,
                    };
                    let (mut recomputed, _) =
                        self.compute_stage(&mut conn, &library.id, skeleton)?;
                    recomputed.timestamp = old.timestamp.clone();
                    updated[position] = recomputed;
                }
                new_stages = updated;
                selected_result = Some(result);
                active_stage_id = stage_id.clone();
                notice = Some(
                    "Updated this search and recomputed its branch. Use Undo to restore the previous results."
                        .into(),
                );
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

        let tx = conn.transaction()?;
        if editing && !creating && !before_snapshot.is_empty() {
            push_undo_snapshot(&tx, &inv_id, &before_snapshot)?;
        } else {
            // Adding branches is non-destructive, so only an edit can be undone.
            // Clearing older edit snapshots guarantees Undo can never erase a
            // branch created afterwards.
            tx.execute("DELETE FROM undo_stack WHERE investigation_id = ?1", [&inv_id])?;
        }
        replace_stages_tx(&tx, &inv_id, &new_stages)?;
        tx.execute(
            "UPDATE investigations
                SET updated_at = ?1, refresh_note = NULL, active_stage_id = ?2
              WHERE id = ?3",
            params![now, active_stage_id, inv_id],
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
            return Err(ClueDocsError::message(
                "There's no earlier search edit to undo.",
            ));
        }
        // Library refreshes clear undo history, so revisions normally match.
        // If anything did change, reconcile immediately rather than showing
        // stale restored counts.
        let (mut detail, reconcile_note) =
            self.reconcile_investigation_conn(&mut conn, investigation_id)?;
        let active_stage_id = match detail
            .active_stage_id
            .clone()
            .filter(|id| detail.stages.iter().any(|stage| &stage.id == id))
        {
            Some(id) => id,
            None => {
                let fallback = detail
                    .stages
                    .iter()
                    .max_by_key(|stage| stage.position)
                    .map(|stage| stage.id.clone())
                    .ok_or(ClueDocsError::NotFound)?;
                store::set_investigation_active_stage(&conn, investigation_id, Some(&fallback))?;
                detail.active_stage_id = Some(fallback.clone());
                fallback
            }
        };
        let active = get_stage(&conn, &active_stage_id)?;
        let (_, stage_result) = self.compute_stage(&mut conn, &library_id, active)?;
        let notice = reconcile_note.unwrap_or_else(|| "Undid the last search edit.".into());
        Ok(UndoResponse {
            undo_available: detail.undo_available,
            investigation: detail,
            stage_result,
            active_stage_id,
            notice: Some(notice),
        })
    }

    pub fn set_active_stage(
        &self,
        investigation_id: &str,
        stage_id: Option<&str>,
    ) -> Result<InvestigationDetail> {
        let mut conn = self.db.conn()?;
        let _ = self.reconcile_investigation_conn(&mut conn, investigation_id)?;
        store::set_investigation_active_stage(&conn, investigation_id, stage_id)?;
        get_investigation_detail(&conn, investigation_id)
    }

    pub fn get_stage_view(&self, stage_id: &str) -> Result<StageViewResponse> {
        let mut guard = self
            .stage_view_cache
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        if guard.conn.is_none() {
            guard.conn = Some(self.db.conn()?);
        }
        let StageViewCache {
            conn: conn_slot,
            data_version,
            entries,
            total_bytes,
        } = &mut *guard;
        let conn = conn_slot
            .as_mut()
            .ok_or_else(|| ClueDocsError::message("Stage view cache connection is unavailable."))?;
        let mut allow_hit = true;
        loop {
            let start_version = stage_view_data_version(conn)?;
            if *data_version != Some(start_version) {
                entries.clear();
                *total_bytes = 0;
                *data_version = Some(start_version);
            }

            let original = get_stage(conn, stage_id)?;
            let library_id = store::investigation_library_id(conn, &original.investigation_id)?;
            let reconcile_note = {
                let (_, note) =
                    self.reconcile_investigation_conn(conn, &original.investigation_id)?;
                note
            };
            if reconcile_note.is_some() {
                entries.clear();
                *total_bytes = 0;
            }
            let current_version = stage_view_data_version(conn)?;
            if current_version != start_version {
                entries.clear();
                *total_bytes = 0;
                *data_version = Some(current_version);
                allow_hit = false;
            }

            let stage = get_stage(conn, stage_id)?;
            let indexed_document_ids = list_indexed_document_ids(conn, &library_id)?;
            let key = StageViewCacheKey::from_stage(&library_id, &stage, indexed_document_ids);

            if allow_hit && reconcile_note.is_none() {
                if let Some(index) = entries.iter().position(|entry| entry.key == key) {
                    store::set_investigation_active_stage(
                        conn,
                        &original.investigation_id,
                        Some(stage_id),
                    )?;
                    let investigation =
                        get_investigation_detail(conn, &original.investigation_id)?;
                    let end_version = stage_view_data_version(conn)?;
                    if end_version == current_version && *data_version == Some(current_version) {
                        let stage_result = entries[index].result.clone();
                        return Ok(StageViewResponse {
                            investigation,
                            stage_result,
                            notice: reconcile_note,
                        });
                    }
                    entries.clear();
                    *total_bytes = 0;
                    *data_version = Some(end_version);
                    allow_hit = false;
                    continue;
                }
            }

            store::set_investigation_active_stage(
                conn,
                &original.investigation_id,
                Some(stage_id),
            )?;
            let investigation = get_investigation_detail(conn, &original.investigation_id)?;
            let (_, stage_result) = self.compute_stage(conn, &library_id, stage)?;
            stage_view_fill_checkpoint();
            let end_version = stage_view_data_version(conn)?;
            if end_version != current_version {
                entries.clear();
                *total_bytes = 0;
                *data_version = Some(end_version);
                return Ok(StageViewResponse {
                    investigation,
                    stage_result,
                    notice: reconcile_note,
                });
            }
            *data_version = Some(current_version);
            if allow_hit && reconcile_note.is_none() {
                let bytes = stage_view_cache_entry_bytes(&key, &stage_result);
                if bytes <= STAGE_VIEW_CACHE_MAX_ENTRY_BYTES
                    && bytes <= STAGE_VIEW_CACHE_MAX_TOTAL_BYTES
                {
                    let cached_result = stage_result.clone();
                    store_stage_view_cache_entry(entries, total_bytes, key, cached_result);
                }
            }
            return Ok(StageViewResponse {
                investigation,
                stage_result,
                notice: reconcile_note,
            });
        }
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
        let all_rows = list_stages(&conn, &investigation.id)?;
        let by_id: HashMap<&str, &StageRow> = all_rows
            .iter()
            .map(|row| (row.id.as_str(), row))
            .collect();
        // Export the branch that leads to the selected node: its ancestors from
        // the root level down to this search. Other branches are not included.
        let mut stages: Vec<StageRow> = Vec::new();
        let mut seen: HashSet<String> = HashSet::new();
        let mut cursor = Some(stage.id.clone());
        while let Some(id) = cursor {
            if !seen.insert(id.clone()) {
                break;
            }
            let Some(row) = by_id.get(id.as_str()) else {
                break;
            };
            stages.push((*row).clone());
            cursor = row.parent_stage_id.clone();
        }
        stages.reverse();
        if stages.is_empty() {
            return Err(ClueDocsError::NotFound);
        }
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

#[cfg(test)]
mod tests {
    use super::*;

    fn stage(id: &str, position: u32, parent: Option<&str>) -> StageRow {
        StageRow {
            id: id.to_string(),
            investigation_id: "inv-1".to_string(),
            position,
            query: id.to_string(),
            mode: SearchMode::Exact,
            match_case: false,
            scope_kind: ScopeKind::Library,
            parent_stage_id: parent.map(str::to_string),
            scope_document_ids: Vec::new(),
            scope_document_count: 0,
            timestamp: "2026-12-27T00:00:00.000Z".to_string(),
            matched_document_ids: Vec::new(),
            matched_document_count: 0,
            matched_location_count: 0,
            total_occurrences: 0,
            removed_document_count: 0,
            format_breakdown: Vec::new(),
            library_index_revision: 0,
        }
    }

    fn fallback(stages: &[StageRow], target_id: &str) -> Option<String> {
        let removed = descendant_ids(stages, target_id);
        branch_fallback_id(stages, &removed, target_id)
    }

    #[test]
    fn branch_fallback_prefers_parent_and_nearest_surviving_ancestor() {
        let stages = vec![
            stage("report", 1, None),
            stage("speech", 2, Some("report")),
            stage("editor", 3, Some("speech")),
            stage("script", 4, Some("editor")),
            stage("sibling", 5, Some("speech")),
            stage("appendix", 6, None),
            stage("second", 7, None),
        ];
        assert_eq!(fallback(&stages, "script").as_deref(), Some("editor"));
        assert_eq!(fallback(&stages, "editor").as_deref(), Some("speech"));
        assert_eq!(fallback(&stages, "speech").as_deref(), Some("report"));
        assert_eq!(fallback(&stages, "sibling").as_deref(), Some("speech"));
    }

    #[test]
    fn branch_fallback_uses_preceding_then_following_surviving_root() {
        let stages = vec![
            stage("report", 1, None),
            stage("appendix", 6, None),
            stage("second", 7, None),
        ];
        assert_eq!(fallback(&stages, "appendix").as_deref(), Some("report"));
        assert_eq!(fallback(&stages, "second").as_deref(), Some("appendix"));
        assert_eq!(fallback(&stages, "report").as_deref(), Some("appendix"));
        assert_eq!(fallback(&stages[..1], "report"), None);
    }

    #[test]
    fn branch_fallback_treats_missing_parent_as_root_level() {
        let stages = vec![
            stage("first", 1, None),
            stage("orphan", 2, Some("missing-parent")),
            stage("orphan-child", 3, Some("orphan")),
            stage("last", 4, None),
        ];
        assert_eq!(fallback(&stages, "orphan").as_deref(), Some("first"));

        let leading_orphan = vec![
            stage("orphan", 1, Some("missing-parent")),
            stage("orphan-child", 2, Some("orphan")),
            stage("next-root", 3, None),
        ];
        assert_eq!(
            fallback(&leading_orphan, "orphan").as_deref(),
            Some("next-root")
        );
    }

    #[test]
    fn branch_fallback_handles_cyclic_parent_links_without_hanging() {
        let stages = vec![
            stage("a", 1, Some("b")),
            stage("b", 2, Some("a")),
            stage("root", 3, None),
        ];
        assert_eq!(fallback(&stages, "a").as_deref(), Some("root"));

        let self_parent = vec![stage("before", 1, None), stage("self", 2, Some("self"))];
        assert_eq!(fallback(&self_parent, "self").as_deref(), Some("before"));
    }

    fn p2_dummy_result(stage_id: &str, query_capacity: usize) -> StageResult {
        StageResult {
            stage_id: stage_id.to_string(),
            investigation_id: "inv-1".to_string(),
            query: String::with_capacity(query_capacity),
            mode: SearchMode::Exact,
            match_case: false,
            scope_kind: ScopeKind::Library,
            scope_document_count: 0,
            matched_document_count: 0,
            matched_location_count: 0,
            total_occurrences: 0,
            removed_document_count: 0,
            format_breakdown: Vec::new(),
            groups: Vec::new(),
        }
    }

    fn p2_dummy_key(stage_id: &str) -> StageViewCacheKey {
        StageViewCacheKey::from_stage(
            "lib-1",
            &stage(stage_id, 1, None),
            vec!["doc-1".to_string()],
        )
    }

    #[test]
    fn stage_view_cache_accounts_bytes_and_bypasses_or_evicts_by_registered_limits() {
        let mut entries = Vec::new();
        let mut total_bytes = 0usize;

        let oversized = p2_dummy_result("oversized", 700 * 1024);
        let oversized_key = p2_dummy_key("oversized");
        let oversized_bytes = stage_view_cache_entry_bytes(&oversized_key, &oversized);
        assert!(oversized_bytes > STAGE_VIEW_CACHE_MAX_ENTRY_BYTES);
        store_stage_view_cache_entry(
            &mut entries,
            &mut total_bytes,
            oversized_key,
            oversized,
        );
        assert!(entries.is_empty());
        assert_eq!(total_bytes, 0);

        let first = p2_dummy_result("first", 500 * 1024);
        let first_key = p2_dummy_key("first");
        let first_bytes = stage_view_cache_entry_bytes(&first_key, &first);
        assert!(first_bytes > 500 * 1024);
        assert!(first_bytes <= STAGE_VIEW_CACHE_MAX_ENTRY_BYTES);
        store_stage_view_cache_entry(&mut entries, &mut total_bytes, first_key, first);
        assert_eq!(entries.len(), 1);
        assert_eq!(total_bytes, first_bytes);
        assert_eq!(entries[0].bytes, first_bytes);

        let too_big_total = p2_dummy_result("too-big-total", 300 * 1024);
        let too_big_total_key = p2_dummy_key("too-big-total");
        let second_bytes = stage_view_cache_entry_bytes(&too_big_total_key, &too_big_total);
        assert!(second_bytes <= STAGE_VIEW_CACHE_MAX_ENTRY_BYTES);
        assert!(first_bytes + second_bytes > STAGE_VIEW_CACHE_MAX_TOTAL_BYTES);
        store_stage_view_cache_entry(
            &mut entries,
            &mut total_bytes,
            too_big_total_key,
            too_big_total,
        );
        assert_eq!(entries.len(), 1);
        assert_eq!(entries[0].key.stage_id, "first");
        assert_eq!(total_bytes, first_bytes);

        let second = p2_dummy_result("second", 64);
        let second_key = p2_dummy_key("second");
        let second_bytes = stage_view_cache_entry_bytes(&second_key, &second);
        store_stage_view_cache_entry(&mut entries, &mut total_bytes, second_key, second);
        assert_eq!(entries.len(), 2);
        assert_eq!(entries[0].key.stage_id, "first");
        assert_eq!(entries[1].key.stage_id, "second");
        assert_eq!(total_bytes, first_bytes + second_bytes);

        let third = p2_dummy_result("third", 64);
        let third_key = p2_dummy_key("third");
        let third_bytes = stage_view_cache_entry_bytes(&third_key, &third);
        assert!(second_bytes + third_bytes <= STAGE_VIEW_CACHE_MAX_TOTAL_BYTES);
        store_stage_view_cache_entry(&mut entries, &mut total_bytes, third_key, third);
        assert_eq!(entries.len(), 2);
        assert_eq!(entries[0].key.stage_id, "second");
        assert_eq!(entries[1].key.stage_id, "third");
        assert_eq!(total_bytes, second_bytes + third_bytes);
        assert_eq!(total_bytes, entries.iter().map(|entry| entry.bytes).sum::<usize>());
    }

    fn p2_unit_fixture() -> (tempfile::TempDir, tempfile::TempDir, Engine, String) {
        let data = tempfile::TempDir::new().unwrap();
        let corpus = tempfile::TempDir::new().unwrap();
        let docs = corpus.path().join("docs");
        std::fs::create_dir_all(&docs).unwrap();
        std::fs::write(docs.join("a.txt"), "alpha beta gamma alpha\n").unwrap();
        std::fs::write(docs.join("b.txt"), "alpha gamma\n").unwrap();
        std::fs::write(docs.join("c.txt"), "beta gamma\n").unwrap();
        let engine = Engine::open(
            data.path(),
            Some(Path::new("__p2_unit_intentionally_absent_pdfium__.dll")),
        )
        .unwrap();
        let added = engine
            .add_sources(
                None,
                Some("P2 Unit Fixture"),
                &[docs.to_string_lossy().to_string()],
                true,
            )
            .unwrap();
        let library_id = added.library.id.clone();
        let cancel = AtomicBool::new(false);
        let pause = AtomicBool::new(false);
        engine
            .refresh_library(&library_id, &cancel, &pause, |_| {})
            .unwrap();
        (data, corpus, engine, library_id)
    }

    fn p2_search_stage(
        engine: &Engine,
        library_id: &str,
        investigation_id: Option<&str>,
        query: &str,
    ) -> SearchRunResponse {
        engine
            .run_search(&SearchRequest {
                investigation_id: investigation_id.map(str::to_string),
                library_id: library_id.to_string(),
                query: query.to_string(),
                mode: SearchMode::Exact,
                match_case: false,
                target: SearchTarget::Global,
            })
            .unwrap()
    }

    #[test]
    fn stage_view_cache_hits_survive_selection_writes_and_evict_oldest_entry() {
        let (_data, _corpus, engine, library_id) = p2_unit_fixture();
        let first = p2_search_stage(&engine, &library_id, None, "alpha");
        let investigation_id = first.investigation.id.clone();
        let stage1 = first.active_stage_id.clone();
        let stage2 = p2_search_stage(&engine, &library_id, Some(&investigation_id), "beta")
            .active_stage_id;
        let stage3 = p2_search_stage(&engine, &library_id, Some(&investigation_id), "gamma")
            .active_stage_id;

        let view1 = engine.get_stage_view(&stage1).unwrap();
        let real_total = view1.stage_result.total_occurrences;
        assert_eq!(real_total, 3);
        {
            let mut cache = engine
                .stage_view_cache
                .lock()
                .unwrap_or_else(|poisoned| poisoned.into_inner());
            assert_eq!(cache.entries.len(), 1);
            assert_eq!(cache.entries[0].key.stage_id, stage1);
            assert_eq!(cache.total_bytes, cache.entries[0].bytes);
            assert!(cache.entries[0].bytes <= STAGE_VIEW_CACHE_MAX_ENTRY_BYTES);
            assert!(cache.total_bytes <= STAGE_VIEW_CACHE_MAX_TOTAL_BYTES);
            // Mutate only the test-owned cached copy to prove a later call uses the hit path.
            cache.entries[0].result.total_occurrences = 999;
        }
        let before_hit_updated_at = view1.investigation.updated_at.clone();
        let hit1 = engine.get_stage_view(&stage1).unwrap();
        assert_eq!(hit1.stage_result.total_occurrences, 999);
        assert_eq!(hit1.investigation.updated_at, before_hit_updated_at);
        assert_eq!(hit1.investigation.active_stage_id.as_deref(), Some(stage1.as_str()));

        let view2 = engine.get_stage_view(&stage2).unwrap();
        assert_eq!(view2.stage_result.total_occurrences, 2);
        assert_eq!(view2.investigation.active_stage_id.as_deref(), Some(stage2.as_str()));
        {
            let cache = engine
                .stage_view_cache
                .lock()
                .unwrap_or_else(|poisoned| poisoned.into_inner());
            assert_eq!(cache.entries.len(), 2);
            assert_eq!(cache.entries[0].key.stage_id, stage1);
            assert_eq!(cache.entries[1].key.stage_id, stage2);
        }
        // The selection write for stage2 used the cache connection and must not invalidate stage1.
        assert_eq!(engine.get_stage_view(&stage1).unwrap().stage_result.total_occurrences, 999);

        let view3 = engine.get_stage_view(&stage3).unwrap();
        assert_eq!(view3.stage_result.total_occurrences, 3);
        {
            let cache = engine
                .stage_view_cache
                .lock()
                .unwrap_or_else(|poisoned| poisoned.into_inner());
            let keys: Vec<&str> = cache.entries.iter().map(|entry| entry.key.stage_id.as_str()).collect();
            assert_eq!(keys, vec![stage2.as_str(), stage3.as_str()]);
            assert_eq!(cache.total_bytes, cache.entries.iter().map(|entry| entry.bytes).sum::<usize>());
        }
        let recomputed_stage1 = engine.get_stage_view(&stage1).unwrap();
        assert_eq!(recomputed_stage1.stage_result.total_occurrences, real_total);
    }

    #[test]
    fn stale_fill_is_not_repopulated_and_second_engine_commit_invalidates() {
        let (data, _corpus, engine, library_id) = p2_unit_fixture();
        let first = p2_search_stage(&engine, &library_id, None, "alpha");
        let investigation_id = first.investigation.id.clone();
        let stage_id = first.active_stage_id.clone();
        let data_path = data.path().to_path_buf();

        let (entered_tx, entered_rx) = mpsc::sync_channel(0);
        let (release_tx, release_rx) = mpsc::sync_channel(0);
        *P2_STALE_FILL_HOOK
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner()) = Some((entered_tx, release_rx));
        let thread_stage = stage_id.clone();
        let handle = std::thread::spawn(move || {
            let result = engine.get_stage_view(&thread_stage);
            (engine, result)
        });
        entered_rx
            .recv_timeout(Duration::from_secs(10))
            .expect("fill reached post-compute checkpoint");

        let second_engine = Engine::open(
            &data_path,
            Some(Path::new("__p2_unit_intentionally_absent_pdfium__.dll")),
        )
        .unwrap();
        second_engine
            .run_search(&SearchRequest {
                investigation_id: Some(investigation_id.clone()),
                library_id: library_id.clone(),
                query: "gamma".to_string(),
                mode: SearchMode::Exact,
                match_case: false,
                target: SearchTarget::Edit {
                    stage_id: stage_id.clone(),
                },
            })
            .unwrap();
        release_tx.send(()).unwrap();
        let (engine, stale_result) = handle.join().unwrap();
        let stale_view = stale_result.unwrap();
        assert_eq!(stale_view.stage_result.query, "alpha");
        {
            let cache = engine
                .stage_view_cache
                .lock()
                .unwrap_or_else(|poisoned| poisoned.into_inner());
            assert!(cache.entries.is_empty(), "stale fill must not repopulate after invalidation");
            assert_eq!(cache.total_bytes, 0);
        }
        let fresh_view = engine.get_stage_view(&stage_id).unwrap();
        let control_view = second_engine.get_stage_view(&stage_id).unwrap();
        assert_eq!(fresh_view.stage_result.query, "gamma");
        assert_eq!(
            serde_json::to_value(&fresh_view.stage_result).unwrap(),
            serde_json::to_value(&control_view.stage_result).unwrap()
        );
        {
            let mut cache = engine
                .stage_view_cache
                .lock()
                .unwrap_or_else(|poisoned| poisoned.into_inner());
            assert_eq!(cache.entries.len(), 1);
            cache.entries[0].result.query = "tampered".to_string();
            cache.entries[0].result.total_occurrences = 777;
        }
        second_engine
            .run_search(&SearchRequest {
                investigation_id: Some(investigation_id),
                library_id,
                query: "beta".to_string(),
                mode: SearchMode::Exact,
                match_case: false,
                target: SearchTarget::Edit {
                    stage_id: stage_id.clone(),
                },
            })
            .unwrap();
        let after_second_write = engine.get_stage_view(&stage_id).unwrap();
        assert_eq!(after_second_write.stage_result.query, "beta");
        assert_eq!(after_second_write.stage_result.total_occurrences, 2);
    }
}
