use std::collections::{BTreeMap, HashMap, HashSet};
use std::fs::{self, OpenOptions};
use std::io::Write;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
use std::sync::mpsc;
use std::sync::Mutex;
use std::time::{Duration, Instant};

use chrono::Datelike;
use rusqlite::{params, Connection, OptionalExtension, Transaction, TransactionBehavior};

use crate::error::{ClueDocsError, Result};
use crate::export::{export_stage, CombinedExportScope, ExportInput};
use crate::extract::ExtractorRegistry;
use crate::model::*;
use crate::normalize::{canonical_excerpt, normalize_for_search, CanonicalExcerpt};
use crate::pathing::{
    path_key, resolve_existing, scan_file, scan_folder, scan_folder_for_preview,
    source_looks_available, validate_destination_directory, validate_export_path, ScannedFile,
};
use crate::scope::{self, ResolvedScope, ScopeSnapshot};
use crate::search::CompiledQuery;
use crate::store::{
    self, clear_undo_for_library, coverage_for_library, delete_blocks, get_block_preview,
    get_document, get_document_by_path, get_investigation_detail, get_library_detail,
    get_library_summary, get_source, get_stage, insert_blocks_tx,
    list_indexed_document_ids,
    list_investigation_summaries, list_libraries, list_non_searchable_documents, list_sources,
    list_stages, now_iso, pop_undo_snapshot, push_undo_snapshot, replace_stages_tx,
    setting_delete, setting_get, setting_set, Db, DocumentDbRow, HitBlockRow, StoredBlock,
    StageRow,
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

/// Metadata from the read-only preview scan for one valid input. Used to
/// classify the input against a destination library without rescanning.
struct PreviewSourceCandidate {
    input: String,
    resolved_path: String,
    source_key: String,
    /// Document `path_key`s the source's scan reports (every scanned file,
    /// mirroring what `add_sources` would consider inserting).
    document_keys: Vec<String>,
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
        let tx = Transaction::new_unchecked(&conn, TransactionBehavior::Immediate)?;
        let detail = get_library_detail(&tx, library_id)?;
        store::write_active_scope(
            &tx,
            &ActiveScope::Library {
                library_id: library_id.to_string(),
            },
        )?;
        setting_delete(&tx, store::SETTING_LAST_ACTIVE_INVESTIGATION_ID)?;
        tx.commit()?;
        Ok(detail)
    }

    /// Select the All-libraries home scope. Requires at least two real member
    /// libraries, clears the library pointer and the active investigation
    /// pointer, and returns a fresh combined overview.
    pub fn activate_all_libraries(&self) -> Result<CombinedOverview> {
        let conn = self.db.conn()?;
        let tx = Transaction::new_unchecked(&conn, TransactionBehavior::Immediate)?;
        let members = scope::load_scope_members(&tx, OwnerKind::AllLibraries, None)?;
        if members.len() < 2 {
            return Err(ClueDocsError::InvalidQuery(
                "All libraries needs at least two libraries. Add another library first.".into(),
            ));
        }
        let member_ids: Vec<String> = members
            .iter()
            .map(|member| member.library_id.clone())
            .collect();
        store::write_active_scope(&tx, &ActiveScope::AllLibraries)?;
        setting_delete(&tx, store::SETTING_LAST_ACTIVE_INVESTIGATION_ID)?;
        let overview = scope::combined_overview(&tx, &member_ids)?;
        tx.commit()?;
        Ok(overview)
    }

    /// Fresh overview for the current real member libraries. The All-libraries
    /// entry is unavailable below two members. Members, documents, coverage and
    /// source counts are read from one deferred SQLite read transaction, so a
    /// concurrent writer can never produce a torn overview.
    pub fn get_combined_overview(&self) -> Result<CombinedOverview> {
        let conn = self.db.conn()?;
        read_combined_overview(&conn)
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
        // Legacy entry point: previews against a new-library destination and
        // keeps its infallible signature. Database enrichment is additive, so
        // a legacy caller still gets the original items/counts even if the
        // optional destination metadata cannot be read.
        match self.preview_sources_for_destination(paths, include_subfolders, None) {
            Ok(preview) => preview,
            Err(_) => self.scan_preview_sources(paths, include_subfolders).0,
        }
    }

    /// Previews source inputs for a specific destination.
    ///
    /// `destination_library_id = Some(id)` requires that library to exist
    /// (otherwise `NotFound`, never a substitute destination) and classifies
    /// inputs against its existing sources and documents. `None` previews a
    /// new-library destination and compares overlaps against every existing
    /// library. Only read-only preview scan data and existing local database
    /// metadata are used; no library is mutated and no file content is read.
    pub fn preview_sources_for_destination(
        &self,
        paths: &[String],
        include_subfolders: bool,
        destination_library_id: Option<&str>,
    ) -> Result<PreviewSourcesResponse> {
        let conn = self.db.conn()?;
        // Resolve the destination before scanning so a vanished target is
        // reported as NotFound rather than silently treated as a new library.
        // The preview only needs its existence here and its id below, so this
        // is a primary-key lookup instead of a full library summary.
        if let Some(id) = destination_library_id {
            store::require_library_exists(&conn, id)?;
        }

        let (mut response, candidates) = self.scan_preview_sources(paths, include_subfolders);

        // Preview-only ID list: the summary fields list_libraries computes
        // (coverage, counts, last index) are never read here.
        let existing_library_ids: HashSet<String> =
            store::list_library_ids(&conn)?.into_iter().collect();

        let mut destination_source_keys: HashSet<String> = HashSet::new();
        if let Some(id) = destination_library_id {
            destination_source_keys.extend(store::list_source_path_keys(&conn, id)?);
        }

        let items = std::mem::take(&mut response.items);
        let mut skipped: Vec<PathSkip> = Vec::new();
        let mut addable: Vec<PreviewSourceCandidate> = Vec::new();
        let mut selected_source_keys: HashSet<String> = HashSet::new();
        let mut preview_document_keys: HashSet<String> = HashSet::new();
        // Same set the classification loop below builds, gathered first so the
        // destination membership probe can be narrowed to these candidates.
        for candidate in candidates.iter().flatten() {
            preview_document_keys.extend(candidate.document_keys.iter().cloned());
        }
        let destination_document_keys: HashSet<String> = match destination_library_id {
            Some(id) => {
                let keys: Vec<String> = preview_document_keys.iter().cloned().collect();
                store::list_document_path_keys_among(&conn, id, &keys)?
                    .into_iter()
                    .collect()
            }
            None => HashSet::new(),
        };

        for (item, candidate) in items.iter().zip(candidates.into_iter()) {
            match candidate {
                Some(candidate) => {
                    if destination_source_keys.contains(&candidate.source_key) {
                        skipped.push(PathSkip {
                            input: candidate.input.clone(),
                            reason: "This source is already in the library.".into(),
                        });
                        continue;
                    }
                    if !selected_source_keys.insert(candidate.source_key.clone()) {
                        skipped.push(PathSkip {
                            input: candidate.input.clone(),
                            reason: "This source duplicates another path in this selection.".into(),
                        });
                        continue;
                    }
                    addable.push(candidate);
                }
                None => skipped.push(PathSkip {
                    input: item.input.clone(),
                    reason: item
                        .error
                        .clone()
                        .unwrap_or_else(|| "This path is not a valid source.".into()),
                }),
            }
        }

        response.addable_count = addable.len() as u32;
        response.existing_document_count = preview_document_keys
            .iter()
            .filter(|key| destination_document_keys.contains(*key))
            .count() as u32;

        // Would-be-added documents: unique resolved document path_keys from
        // addable sources that the destination does not know yet. Map each to
        // the first addable source (input order) that contributes it.
        let mut would_add_source: HashMap<String, usize> = HashMap::new();
        for (index, candidate) in addable.iter().enumerate() {
            for key in &candidate.document_keys {
                if destination_document_keys.contains(key) {
                    continue;
                }
                would_add_source.entry(key.clone()).or_insert(index);
            }
        }
        response.new_document_count = would_add_source.len() as u32;

        if !would_add_source.is_empty() {
            // Preview-only narrowed lookup: only the candidate keys that would
            // be added, only existing libraries; same rows and order as the
            // full read for those keys (see list_document_overlap_rows_among).
            let overlap_keys: Vec<String> = would_add_source.keys().cloned().collect();
            let library_ids: Vec<String> = existing_library_ids.iter().cloned().collect();
            let rows = store::list_document_overlap_rows_among(
                &conn,
                destination_library_id,
                &library_ids,
                &overlap_keys,
            )?;
            let mut seen_overlaps: HashSet<(String, String)> = HashSet::new();
            for row in rows {
                if !existing_library_ids.contains(&row.library_id) {
                    continue;
                }
                if destination_library_id.is_some_and(|id| id == row.library_id) {
                    continue;
                }
                let Some(&source_index) = would_add_source.get(&row.path_key) else {
                    continue;
                };
                if !seen_overlaps.insert((row.library_id.clone(), row.id.clone())) {
                    continue;
                }
                let candidate = &addable[source_index];
                response.overlaps.push(PreviewOverlap {
                    input: candidate.input.clone(),
                    resolved_path: candidate.resolved_path.clone(),
                    display_name: row.display_name,
                    library_id: row.library_id,
                    document_id: row.id,
                    status: row.status,
                });
            }
        }
        response.overlap_document_count = response.overlaps.len() as u32;
        response.skipped = skipped;
        response.items = items;
        Ok(response)
    }

    /// Read-only path preview preserving the original item, supported,
    /// unsupported and valid-count semantics. Also returns one optional
    /// candidate (aligned with `items`) for each valid input so destination
    /// classification uses only the data this preview already scanned.
    fn scan_preview_sources(
        &self,
        paths: &[String],
        include_subfolders: bool,
    ) -> (PreviewSourcesResponse, Vec<Option<PreviewSourceCandidate>>) {
        let mut items = Vec::new();
        let mut candidates: Vec<Option<PreviewSourceCandidate>> = Vec::new();
        let mut total_supported = 0u32;
        let mut total_unsupported = 0u32;
        let mut valid_count = 0u32;
        for input in paths {
            let mut candidate: Option<PreviewSourceCandidate> = None;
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
                    let mut document_keys: Vec<String> = Vec::new();
                    match resolved.kind {
                        SourceKind::File => {
                            item.supported_count = 1;
                            item.total_bytes = resolved.size_bytes;
                            document_keys.push(path_key(&resolved.resolved));
                        }
                        SourceKind::Folder => {
                            match scan_folder_for_preview(
                                &resolved.path,
                                &resolved.display_name,
                                include_subfolders,
                            ) {
                                Ok(scan) => {
                                    for file in &scan.files {
                                        document_keys.push(file.path_key.clone());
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
                        candidate = Some(PreviewSourceCandidate {
                            input: input.clone(),
                            resolved_path: resolved.resolved.clone(),
                            source_key: path_key(&resolved.resolved),
                            document_keys,
                        });
                    }
                }
                Err(error) => {
                    item.error = Some(error.to_string());
                }
            }
            items.push(item);
            candidates.push(candidate);
        }
        let response = PreviewSourcesResponse {
            items,
            total_supported,
            total_unsupported,
            valid_count,
            addable_count: 0,
            new_document_count: 0,
            existing_document_count: 0,
            overlap_document_count: 0,
            overlaps: Vec::new(),
            skipped: Vec::new(),
        };
        (response, candidates)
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
                        indexed_at, created_at, updated_at, physical_file_key
                     ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13,
                               NULL, 0, 0, 0, NULL, NULL, ?14, ?14, ?15)",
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
                        file.physical_file_key,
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
        // Creating a library selects it and clears the previous active
        // investigation pointer (its saved state is untouched). Adding sources
        // to an existing library never retargets the workspace or clears the
        // active investigation; the caller reports the committed destination.
        if creating_library {
            store::write_active_scope(
                &tx,
                &ActiveScope::Library {
                    library_id: lib_id.clone(),
                },
            )?;
            setting_delete(&tx, store::SETTING_LAST_ACTIVE_INVESTIGATION_ID)?;
            // Membership changed: every combined scope now has a new member.
            store::clear_undo_for_combined(&tx)?;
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
        let tx = Transaction::new_unchecked(&conn, TransactionBehavior::Immediate)?;
        let stored_active_investigation =
            setting_get(&tx, store::SETTING_LAST_ACTIVE_INVESTIGATION_ID)?
                .filter(|id| !id.is_empty());
        let stored_scope_kind = store::active_scope_kind(&tx)?;
        let stored_library_pointer = setting_get(&tx, store::SETTING_LAST_ACTIVE_LIBRARY_ID)?;

        // Deleting the library cascades only its own single-owned
        // investigations; combined rows have a NULL owner and survive.
        tx.execute("DELETE FROM libraries WHERE id = ?1", [library_id])?;
        // Membership changed: clear combined undo and the deleted library's
        // single undo (cascaded rows are already gone). Unrelated single
        // investigations in surviving libraries keep their undo.
        store::clear_undo_for_library(&tx, library_id)?;

        let remaining = list_libraries(&tx)?;
        let remaining_ids: HashSet<&str> = remaining.iter().map(|library| library.id.as_str()).collect();
        let surviving_library_pointer = stored_library_pointer
            .as_deref()
            .filter(|id| remaining_ids.contains(id))
            .map(str::to_string)
            .or_else(|| remaining.first().map(|library| library.id.clone()));

        let active_owner: Option<(OwnerKind, Option<String>)> = match stored_active_investigation.as_deref() {
            Some(id) => {
                let kind: Option<String> = tx
                    .query_row(
                        "SELECT owner_kind FROM investigations WHERE id = ?1",
                        [id],
                        |row| row.get(0),
                    )
                    .optional()?;
                match kind {
                    Some(kind) => {
                        let owner_library: Option<String> = tx
                            .query_row(
                                "SELECT library_id FROM investigations WHERE id = ?1",
                                [id],
                                |row| row.get(0),
                            )
                            .optional()?
                            .flatten();
                        Some((OwnerKind::from_db(&kind), owner_library))
                    }
                    None => None,
                }
            }
            None => None,
        };

        let mut next_active_investigation: Option<String> = None;
        let next_scope: ActiveScope;
        match (stored_active_investigation.as_deref(), active_owner) {
            // An unaffected active single investigation in a surviving library
            // is kept, and the scope mirror follows its stored owner.
            (Some(id), Some((OwnerKind::Library, owner_library))) => {
                match owner_library {
                    Some(owner) if remaining_ids.contains(owner.as_str()) => {
                        next_active_investigation = Some(id.to_string());
                        next_scope = ActiveScope::Library { library_id: owner };
                    }
                    _ => {
                        // Single investigation removed by the cascade.
                        next_scope = match surviving_library_pointer {
                            Some(library_id) => ActiveScope::Library { library_id },
                            None => ActiveScope::Empty,
                        };
                    }
                }
            }
            // A combined active investigation stays active only while at least
            // two real members remain.
            (Some(id), Some((OwnerKind::AllLibraries, _))) if remaining.len() >= 2 => {
                next_active_investigation = Some(id.to_string());
                next_scope = ActiveScope::AllLibraries;
            }
            (Some(_), Some((OwnerKind::AllLibraries, _))) => {
                next_scope = match surviving_library_pointer {
                    Some(library_id) => ActiveScope::Library { library_id },
                    None => ActiveScope::Empty,
                };
            }
            // The stored active pointer no longer names a row (for example a
            // single investigation removed by this cascade).
            (Some(_), None) => {
                next_scope = match surviving_library_pointer {
                    Some(library_id) => ActiveScope::Library { library_id },
                    None => ActiveScope::Empty,
                };
            }
            // No active investigation: keep the All-libraries home while at
            // least two members remain; otherwise fall back to a product home.
            (None, _) => {
                if stored_scope_kind.as_deref() == Some(store::SCOPE_KIND_ALL_LIBRARIES)
                    && remaining.len() >= 2
                {
                    next_scope = ActiveScope::AllLibraries;
                } else {
                    next_scope = match surviving_library_pointer {
                        Some(library_id) => ActiveScope::Library { library_id },
                        None => ActiveScope::Empty,
                    };
                }
            }
        }

        store::write_active_scope(&tx, &next_scope)?;
        match &next_active_investigation {
            Some(id) => setting_set(&tx, store::SETTING_LAST_ACTIVE_INVESTIGATION_ID, id)?,
            None => setting_delete(&tx, store::SETTING_LAST_ACTIVE_INVESTIGATION_ID)?,
        }
        tx.commit()?;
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
                    indexed_at, created_at, updated_at, physical_file_key
                 ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13,
                           NULL, 0, 0, 0, NULL, NULL, ?14, ?14, ?15)",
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
                    file.physical_file_key,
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
                                block_count = 0, text_chars = 0, indexed_at = NULL,
                                physical_file_key = NULL, updated_at = ?2
                             WHERE id = ?3",
                            params![
                                "No longer found in its source. Refresh again if it was reconnected; relink a moved source.",
                                now,
                                existing.id
                            ],
                        )?;
                        counters.removed = counters.removed.saturating_add(1);
                    } else if existing.physical_file_key.is_some() {
                        // Already missing with no blocks: keep its timestamps but
                        // never retain a stale identity for a file not found now.
                        tx.execute(
                            "UPDATE documents SET physical_file_key = NULL WHERE id = ?1",
                            params![existing.id],
                        )?;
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
                                "UPDATE documents SET source_id = ?1, relative_path = ?2, display_name = ?3,
                                    physical_file_key = ?4 WHERE id = ?5",
                                params![
                                    source_id,
                                    file.relative_path,
                                    file.display_name,
                                    file.physical_file_key,
                                    existing.id
                                ],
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
                                indexed_at = NULL, updated_at = ?10, physical_file_key = ?11
                             WHERE id = ?12",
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
                                file.physical_file_key,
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
                                indexed_at, created_at, updated_at, physical_file_key
                             ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, 'pending',
                                       NULL, NULL, 0, 0, 0, NULL, NULL, ?12, ?12, ?13)",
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
                                file.physical_file_key,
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
                                indexed_at = NULL, updated_at = ?10, physical_file_key = ?11
                             WHERE id = ?12",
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
                                file.physical_file_key,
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
                                indexed_at, created_at, updated_at, physical_file_key
                             ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13,
                                       NULL, 0, 0, 0, NULL, NULL, ?14, ?14, ?15)",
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
                                file.physical_file_key,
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

/// Which source supplies the currently indexed document IDs for a stage scan.
/// Everything after that source is shared by both routes.
enum StageEligibility<'a> {
    Library { library_id: &'a str },
    Combined { resolved: &'a ResolvedScope },
}

fn apply_snapshot_to_stage(
    stage: &mut StageRow,
    snapshot: &ScopeSnapshot,
    library_index_revision: i64,
) {
    stage.library_index_revision = library_index_revision;
    stage.scope_member_ids_json =
        serde_json::to_string(&snapshot.member_library_ids).unwrap_or_default();
    stage.scope_member_revisions_json =
        serde_json::to_string(&snapshot.member_index_revisions).unwrap_or_default();
    stage.scope_document_state_digest = snapshot.document_state_digest.clone();
}

/// Ordered-vector comparison for change reporting. Equal counts are not proof
/// that the same documents matched.
fn stage_changed(old: &StageRow, new: &StageRow) -> bool {
    old.scope_document_ids != new.scope_document_ids
        || old.matched_document_ids != new.matched_document_ids
        || old.scope_document_count != new.scope_document_count
        || old.matched_document_count != new.matched_document_count
        || old.matched_location_count != new.matched_location_count
        || old.total_occurrences != new.total_occurrences
        || old.removed_document_count != new.removed_document_count
        || old.format_breakdown != new.format_breakdown
}

/// Everything the shared plan builder needs about the current scope route.
struct ScopeCompute<'a> {
    library_id: Option<&'a str>,
    resolved: Option<&'a ResolvedScope>,
    candidate_ids: Vec<String>,
    candidate_set: HashSet<String>,
    snapshot: ScopeSnapshot,
    library_index_revision: i64,
}

impl<'a> ScopeCompute<'a> {
    fn library(
        library_id: &'a str,
        candidate_ids: Vec<String>,
        snapshot: ScopeSnapshot,
        library_index_revision: i64,
    ) -> Self {
        let candidate_set = candidate_ids.iter().cloned().collect();
        Self {
            library_id: Some(library_id),
            resolved: None,
            candidate_ids,
            candidate_set,
            snapshot,
            library_index_revision,
        }
    }

    fn combined(resolved: &'a ResolvedScope) -> Self {
        let candidate_ids: Vec<String> = resolved
            .search_representatives
            .iter()
            .map(|representative| representative.document.id.clone())
            .collect();
        let candidate_set = candidate_ids.iter().cloned().collect();
        Self {
            library_id: None,
            resolved: Some(resolved),
            candidate_ids,
            candidate_set,
            snapshot: resolved.snapshot.clone(),
            library_index_revision: 0,
        }
    }

    fn eligibility(&self) -> StageEligibility<'_> {
        match self.resolved {
            Some(resolved) => StageEligibility::Combined { resolved },
            None => StageEligibility::Library {
                library_id: self.library_id.unwrap_or(""),
            },
        }
    }

    fn finalize(&self, mut stage: StageRow) -> StageRow {
        apply_snapshot_to_stage(&mut stage, &self.snapshot, self.library_index_revision);
        stage
    }
}

struct SearchPlan {
    new_stages: Vec<StageRow>,
    selected_result: StageResult,
    active_stage_id: String,
    notice: Option<String>,
    before_snapshot: Vec<StageRow>,
    editing: bool,
}

/// Request-supplied scope fields must match an existing investigation's stored
/// owner. Omitted fields use the stored owner; never infer from active state.
fn validate_request_scope(
    request: &SearchRequest,
    stored_kind: OwnerKind,
    stored_library_id: Option<&str>,
) -> Result<()> {
    if let Some(requested_kind) = request.owner_kind {
        if requested_kind != stored_kind {
            return Err(ClueDocsError::InvalidQuery(
                "That saved search belongs to a different scope.".into(),
            ));
        }
    }
    if let Some(requested_library_id) = request.library_id.as_deref() {
        match stored_kind {
            OwnerKind::Library => {
                if Some(requested_library_id) != stored_library_id {
                    return Err(ClueDocsError::InvalidQuery(
                        "That saved search belongs to a different library.".into(),
                    ));
                }
            }
            OwnerKind::AllLibraries => {
                return Err(ClueDocsError::InvalidQuery(
                    "That saved search covers All libraries, not a single library.".into(),
                ));
            }
        }
    }
    Ok(())
}

/// Resolve the owner for a request that does not target an existing
/// investigation. Never selects a first member or guesses from active state.
fn resolve_new_request_owner(
    conn: &rusqlite::Connection,
    request: &SearchRequest,
) -> Result<(OwnerKind, Option<String>)> {
    match (request.owner_kind, request.library_id.as_deref()) {
        (None, None) => Err(ClueDocsError::InvalidQuery(
            "Choose a library or All libraries before searching.".into(),
        )),
        (Some(OwnerKind::Library), None) => Err(ClueDocsError::InvalidQuery(
            "A single-library search needs a library ID.".into(),
        )),
        (Some(OwnerKind::AllLibraries), Some(_)) => Err(ClueDocsError::InvalidQuery(
            "An All libraries search must not specify a library ID.".into(),
        )),
        (Some(OwnerKind::AllLibraries), None) => {
            let members = scope::load_scope_members(conn, OwnerKind::AllLibraries, None)?;
            if members.len() < 2 {
                return Err(ClueDocsError::InvalidQuery(
                    "All libraries needs at least two libraries. Add another library first."
                        .into(),
                ));
            }
            Ok((OwnerKind::AllLibraries, None))
        }
        (Some(OwnerKind::Library), Some(library_id)) | (None, Some(library_id)) => {
            get_library_summary(conn, library_id)?;
            Ok((OwnerKind::Library, Some(library_id.to_string())))
        }
    }
}

impl Engine {
    // ---------------------------------------------------------------------
    // Scoped search and investigations
    // ---------------------------------------------------------------------

    pub fn bootstrap(&self) -> Result<Bootstrap> {
        let conn = self.db.conn()?;
        // One immediate transaction covers the consistent read and any
        // repaired scope pointers.
        let tx = Transaction::new_unchecked(&conn, TransactionBehavior::Immediate)?;
        let libraries = list_libraries(&tx)?;
        let investigations = list_investigation_summaries(&tx)?;
        let stored_active_library = setting_get(&tx, store::SETTING_LAST_ACTIVE_LIBRARY_ID)?;
        let stored_active_investigation =
            setting_get(&tx, store::SETTING_LAST_ACTIVE_INVESTIGATION_ID)?
                .filter(|id| !id.is_empty());
        let stored_scope_kind = store::active_scope_kind(&tx)?;

        // Step 3: examine the stored active investigation's owner. Combined is
        // valid only with at least two real members; a dormant combined tree
        // clears only the active pointer and stays saved.
        let mut active_investigation_id: Option<String> = None;
        let mut active_owner: Option<(OwnerKind, Option<String>)> = None;
        let mut pointer_cleared = false;
        if let Some(id) = stored_active_investigation.as_deref() {
            match store::investigation_owner(&tx, id) {
                Ok((OwnerKind::Library, library_id)) => {
                    let owner_exists = library_id
                        .as_deref()
                        .is_some_and(|owner| libraries.iter().any(|library| library.id == owner));
                    if owner_exists {
                        active_investigation_id = Some(id.to_string());
                        active_owner = Some((OwnerKind::Library, library_id));
                    } else {
                        pointer_cleared = true;
                    }
                }
                Ok((OwnerKind::AllLibraries, _)) => {
                    if libraries.len() >= 2 {
                        active_investigation_id = Some(id.to_string());
                        active_owner = Some((OwnerKind::AllLibraries, None));
                    } else {
                        pointer_cleared = true;
                    }
                }
                Err(ClueDocsError::NotFound) => pointer_cleared = true,
                Err(error) => return Err(error),
            }
        }

        // Resolve the home scope and repair settings atomically.
        let active_scope = if libraries.is_empty() {
            // Zero libraries: empty state. Never trust a stored All-libraries
            // scope, and clear stale pointers.
            setting_delete(&tx, store::SETTING_LAST_ACTIVE_LIBRARY_ID)?;
            setting_delete(&tx, store::SETTING_LAST_ACTIVE_INVESTIGATION_ID)?;
            store::write_active_scope(&tx, &ActiveScope::Empty)?;
            ActiveScope::Empty
        } else if let Some((owner_kind, owner_library_id)) = &active_owner {
            // The investigation's stored owner wins over any stored home scope.
            let scope = match owner_kind {
                OwnerKind::Library => ActiveScope::Library {
                    library_id: owner_library_id.clone().unwrap_or_default(),
                },
                OwnerKind::AllLibraries => ActiveScope::AllLibraries,
            };
            if let Some(id) = active_investigation_id.as_deref() {
                setting_set(&tx, store::SETTING_LAST_ACTIVE_INVESTIGATION_ID, id)?;
            }
            store::write_active_scope(&tx, &scope)?;
            scope
        } else {
            if pointer_cleared {
                setting_delete(&tx, store::SETTING_LAST_ACTIVE_INVESTIGATION_ID)?;
            }
            let keep_all = stored_scope_kind.as_deref() == Some(store::SCOPE_KIND_ALL_LIBRARIES)
                && libraries.len() >= 2;
            if keep_all {
                // Explicit All-libraries home (no active investigation).
                store::write_active_scope(&tx, &ActiveScope::AllLibraries)?;
                ActiveScope::AllLibraries
            } else {
                // Library scope only: valid stored pointer, else the first
                // library in the existing deterministic list order. A missing
                // library ID is never read as All libraries.
                let pointer = stored_active_library
                    .as_deref()
                    .filter(|id| libraries.iter().any(|library| library.id == *id))
                    .map(str::to_string)
                    .or_else(|| libraries.first().map(|library| library.id.clone()));
                match pointer {
                    Some(library_id) => {
                        store::write_active_scope(
                            &tx,
                            &ActiveScope::Library {
                                library_id: library_id.clone(),
                            },
                        )?;
                        ActiveScope::Library { library_id }
                    }
                    None => {
                        store::write_active_scope(&tx, &ActiveScope::Empty)?;
                        ActiveScope::Empty
                    }
                }
            }
        };
        // Additive output only: the combined home overview is read from the
        // same consistent snapshot that resolved the active scope. Library and
        // empty scopes leave the field absent, so their bootstrap JSON is
        // unchanged.
        let combined_overview = if active_scope == ActiveScope::AllLibraries {
            let member_ids: Vec<String> =
                scope::load_scope_members(&tx, OwnerKind::AllLibraries, None)?
                    .into_iter()
                    .map(|member| member.library_id)
                    .collect();
            Some(scope::combined_overview(&tx, &member_ids)?)
        } else {
            None
        };
        tx.commit()?;

        let active_investigation = match active_investigation_id.as_deref() {
            Some(id) => Some(self.get_investigation(id)?),
            None => None,
        };
        let active_library = match &active_scope {
            ActiveScope::Library { library_id } => get_library_detail(&conn, library_id).ok(),
            _ => None,
        };

        Ok(Bootstrap {
            app_version: APP_VERSION.to_string(),
            data_dir: self.data_dir.to_string_lossy().to_string(),
            pdfium_available: self.pdfium_available(),
            pdfium_message: self.pdfium_message(),
            libraries,
            investigations,
            active_scope,
            combined_overview,
            active_library,
            active_investigation,
            index_status: IndexStatus::default(),
        })
    }

    pub fn get_investigation(&self, investigation_id: &str) -> Result<InvestigationDetail> {
        let mut conn = self.db.conn()?;
        let (owner_kind, _) = store::investigation_owner(&conn, investigation_id)?;
        if owner_kind == OwnerKind::AllLibraries
            && !scope::scope_supports_search(&conn, OwnerKind::AllLibraries, None)?
        {
            // Dormant combined tree: readable for diagnostics, never
            // reconciled or mutated.
            return get_investigation_detail(&conn, investigation_id);
        }
        let (detail, _) = self.reconcile_investigation_conn(&mut conn, investigation_id)?;
        Ok(detail)
    }

    pub fn set_active_investigation(&self, investigation_id: Option<&str>) -> Result<()> {
        let conn = self.db.conn()?;
        match investigation_id {
            Some(id) if !id.is_empty() => {
                let tx = Transaction::new_unchecked(&conn, TransactionBehavior::Immediate)?;
                let (owner_kind, library_id) = store::investigation_owner(&tx, id)?;
                match owner_kind {
                    OwnerKind::Library => {
                        let library_id = library_id.ok_or_else(|| {
                            ClueDocsError::InvalidQuery(
                                "A single-library saved search needs a library ID.".into(),
                            )
                        })?;
                        store::write_active_scope(
                            &tx,
                            &ActiveScope::Library { library_id },
                        )?;
                    }
                    OwnerKind::AllLibraries => {
                        let members =
                            scope::load_scope_members(&tx, OwnerKind::AllLibraries, None)?;
                        if members.len() < 2 {
                            return Err(ClueDocsError::InvalidQuery(
                                "All libraries needs at least two libraries. Restore or add a library to open this saved search."
                                    .into(),
                            ));
                        }
                        store::write_active_scope(&tx, &ActiveScope::AllLibraries)?;
                    }
                }
                setting_set(&tx, store::SETTING_LAST_ACTIVE_INVESTIGATION_ID, id)?;
                tx.commit()?;
            }
            // Clearing the active investigation preserves the current home
            // scope and its library pointer.
            _ => setting_delete(&conn, store::SETTING_LAST_ACTIVE_INVESTIGATION_ID)?,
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
        let (owner_kind, owner_library_id) = store::investigation_owner(&conn, investigation_id)?;
        let active_id = setting_get(&conn, store::SETTING_LAST_ACTIVE_INVESTIGATION_ID)?;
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
        // restricted to this owner/scope, before removing the active search.
        // Single siblings stay in their library; combined siblings stay
        // combined (and are only reachable while at least two members exist).
        let library_count = list_libraries(&conn)?.len();
        let summaries = store::list_investigation_summaries_for_owner(
            &conn,
            owner_kind,
            owner_library_id.as_deref(),
        )?;
        let siblings: Vec<&InvestigationSummary> = summaries
            .iter()
            .filter(|summary| summary.owner_kind == owner_kind)
            .filter(|summary| summary.library_id == owner_library_id)
            .filter(|_| owner_kind == OwnerKind::Library || library_count >= 2)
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
        match owner_kind {
            OwnerKind::Library => {
                let library_id = owner_library_id.clone().ok_or_else(|| {
                    ClueDocsError::InvalidQuery(
                        "A single-library saved search needs a library ID.".into(),
                    )
                })?;
                // Stay on the deleted saved search's library home; activate
                // the replacement (also in that library) when one exists.
                store::write_active_scope(
                    &tx,
                    &ActiveScope::Library {
                        library_id,
                    },
                )?;
                match replacement_id.as_deref() {
                    Some(replacement_id) => {
                        setting_set(
                            &tx,
                            store::SETTING_LAST_ACTIVE_INVESTIGATION_ID,
                            replacement_id,
                        )?;
                    }
                    None => {
                        setting_delete(&tx, store::SETTING_LAST_ACTIVE_INVESTIGATION_ID)?;
                    }
                }
            }
            OwnerKind::AllLibraries => {
                if replacement_id.is_some() && library_count >= 2 {
                    store::write_active_scope(&tx, &ActiveScope::AllLibraries)?;
                    if let Some(replacement_id) = replacement_id.as_deref() {
                        setting_set(
                            &tx,
                            store::SETTING_LAST_ACTIVE_INVESTIGATION_ID,
                            replacement_id,
                        )?;
                    }
                } else {
                    setting_delete(&tx, store::SETTING_LAST_ACTIVE_INVESTIGATION_ID)?;
                    if library_count >= 2 {
                        // No combined sibling: stay on the All libraries home,
                        // never jump to a single member.
                        store::write_active_scope(&tx, &ActiveScope::AllLibraries)?;
                    } else {
                        let libraries = list_libraries(&tx)?;
                        let pointer = setting_get(&tx, store::SETTING_LAST_ACTIVE_LIBRARY_ID)?
                            .filter(|id| libraries.iter().any(|library| &library.id == id))
                            .or_else(|| libraries.first().map(|library| library.id.clone()));
                        match pointer {
                            Some(library_id) => store::write_active_scope(
                                &tx,
                                &ActiveScope::Library { library_id },
                            )?,
                            None => store::write_active_scope(&tx, &ActiveScope::Empty)?,
                        }
                    }
                }
            }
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
        let owner_kind = investigation.owner_kind;
        let owner_library_id = investigation.library_id.clone();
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
        let remaining_ids: HashSet<&str> = stages
            .iter()
            .filter(|stage| !removed.contains(&stage.id))
            .map(|stage| stage.id.as_str())
            .collect();
        let remaining = remaining_ids.len();
        // Root selection is valid. Any surviving selection must stay selected,
        // and a removed selection needs a surviving replacement while branches remain.
        debug_assert!(next_active_id
            .as_deref()
            .map_or(true, |id| remaining_ids.contains(id)));
        match investigation.active_stage_id.as_deref() {
            Some(selected_id) if !removed.contains(selected_id) => {
                debug_assert!(remaining_ids.contains(selected_id));
                debug_assert_eq!(next_active_id.as_deref(), Some(selected_id));
            }
            Some(_) if remaining > 0 => {
                debug_assert!(next_active_id
                    .as_deref()
                    .is_some_and(|id| remaining_ids.contains(id)));
            }
            _ => debug_assert!(next_active_id.is_none()),
        }
        let is_active_investigation = setting_get(&conn, store::SETTING_LAST_ACTIVE_INVESTIGATION_ID)?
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
                    setting_set(
                        &tx,
                        store::SETTING_LAST_ACTIVE_INVESTIGATION_ID,
                        &investigation_id,
                    )?;
                    match owner_kind {
                        OwnerKind::Library => {
                            if let Some(library_id) = owner_library_id.clone() {
                                store::write_active_scope(
                                    &tx,
                                    &ActiveScope::Library { library_id },
                                )?;
                            }
                        }
                        OwnerKind::AllLibraries => {
                            // A combined investigation has no individual owner;
                            // never write a member library as its owner.
                            store::write_active_scope(&tx, &ActiveScope::AllLibraries)?;
                        }
                    }
                }
            } else {
                tx.execute(
                    "DELETE FROM investigations WHERE id = ?1",
                    [&investigation_id],
                )?;
                if is_active_investigation {
                    setting_delete(&tx, store::SETTING_LAST_ACTIVE_INVESTIGATION_ID)?;
                    match owner_kind {
                        OwnerKind::Library => {
                            if let Some(library_id) = owner_library_id.clone() {
                                store::write_active_scope(
                                    &tx,
                                    &ActiveScope::Library { library_id },
                                )?;
                            }
                        }
                        OwnerKind::AllLibraries => {
                            let libraries = list_libraries(&tx)?;
                            if libraries.len() >= 2 {
                                // Remain on the All libraries home; do not jump
                                // to the first member.
                                store::write_active_scope(
                                    &tx,
                                    &ActiveScope::AllLibraries,
                                )?;
                            } else {
                                let pointer =
                                    setting_get(&tx, store::SETTING_LAST_ACTIVE_LIBRARY_ID)?
                                        .filter(|id| {
                                            libraries.iter().any(|library| &library.id == id)
                                        })
                                        .or_else(|| {
                                            libraries.first().map(|library| library.id.clone())
                                        });
                                match pointer {
                                    Some(library_id) => store::write_active_scope(
                                        &tx,
                                        &ActiveScope::Library { library_id },
                                    )?,
                                    None => {
                                        store::write_active_scope(&tx, &ActiveScope::Empty)?
                                    }
                                }
                            }
                        }
                    }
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

    /// Searches every indexed block in the candidate scope. Only the source of
    /// currently indexed documents depends on the scope owner; the ordered
    /// block query, matcher, excerpt key allocator, result sort, format
    /// breakdown, and counts are shared by the single-library and combined
    /// routes. The temp scope table is connection-private and is rebuilt on
    /// every call directly on the supplied connection (no nested transaction).
    fn compute_stage(
        &self,
        conn: &rusqlite::Connection,
        eligibility: StageEligibility<'_>,
        mut stage: StageRow,
    ) -> Result<(StageRow, StageResult)> {
        let compiled = CompiledQuery::compile(&stage.query, stage.mode, stage.match_case)?;
        // Deduplicate and keep only currently searchable documents.
        let indexed_list: Vec<String> = match &eligibility {
            StageEligibility::Library { library_id } => {
                list_indexed_document_ids(conn, library_id)?
            }
            StageEligibility::Combined { resolved } => resolved
                .search_representatives
                .iter()
                .map(|representative| representative.document.id.clone())
                .collect(),
        };
        let indexed: HashSet<String> = indexed_list.into_iter().collect();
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
            let mut insert = conn.prepare("INSERT OR IGNORE INTO scope_ids(id) VALUES (?1)")?;
            for id in &scope_ids {
                insert.execute([id])?;
            }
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
                owner_library_ids: None,
                version_mismatch: None,
                occurrence_count: accumulator.occurrence_count,
                location_count: accumulator.locations.len() as u32,
                locations: accumulator.locations,
            });
        }
        if let StageEligibility::Combined { resolved } = &eligibility {
            // Only the post-assembly owner mapping changes for combined
            // results. Blocks come from the single indexed representative.
            for group in &mut groups {
                let info = resolved
                    .representative_info
                    .get(&group.document.id)
                    .ok_or_else(|| {
                        ClueDocsError::message(
                            "The combined scope lost the selected document representative.",
                        )
                    })?;
                group.owner_library_ids = Some(info.owner_library_ids.clone());
                group.version_mismatch = Some(info.version_mismatch);
            }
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
        let (owner_kind, owner_library_id) = store::investigation_owner(conn, investigation_id)?;
        match owner_kind {
            OwnerKind::Library => {
                let library_id = owner_library_id.ok_or_else(|| {
                    ClueDocsError::InvalidQuery(
                        "A single-library saved search needs a library ID.".into(),
                    )
                })?;
                self.reconcile_library_investigation(conn, investigation_id, &library_id)
            }
            OwnerKind::AllLibraries => self.reconcile_combined_investigation(conn, investigation_id),
        }
    }

    /// Single-library reconciliation keeps the legacy trigger and legacy
    /// changed-node reporting. Snapshot columns are populated and maintained
    /// but the freshness decision remains the scalar owner revision.
    fn reconcile_library_investigation(
        &self,
        conn: &mut rusqlite::Connection,
        investigation_id: &str,
        library_id: &str,
    ) -> Result<(InvestigationDetail, Option<String>)> {
        let library = get_library_summary(conn, library_id)?;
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

        let indexed_ids = list_indexed_document_ids(conn, library_id)?;
        let indexed_set: HashSet<String> = indexed_ids.iter().cloned().collect();
        let snapshot = scope::resolve_scope(conn, OwnerKind::Library, Some(library_id))?.snapshot;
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
            let mut skeleton = StageRow {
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
                scope_member_ids_json: String::new(),
                scope_member_revisions_json: String::new(),
                scope_document_state_digest: String::new(),
            };
            apply_snapshot_to_stage(&mut skeleton, &snapshot, library.index_revision);
            let (mut new_stage, _) =
                self.compute_stage(conn, StageEligibility::Library { library_id }, skeleton)?;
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

    /// Recompute every stage of a combined investigation from one resolved
    /// snapshot, parent before child, keeping ids, positions, parent links,
    /// branches and timestamps. Empty matched branches are preserved.
    fn recompute_combined_stages(
        &self,
        conn: &rusqlite::Connection,
        resolved: &ResolvedScope,
        stages: &[StageRow],
    ) -> Result<Vec<StageRow>> {
        let candidate_ids: Vec<String> = resolved
            .search_representatives
            .iter()
            .map(|representative| representative.document.id.clone())
            .collect();
        let candidate_set: HashSet<String> = candidate_ids.iter().cloned().collect();
        let mut recomputed_by_id: HashMap<String, StageRow> = HashMap::new();
        let mut slots: Vec<Option<StageRow>> = vec![None; stages.len()];
        for index in tree_order(stages) {
            let old = &stages[index];
            let parent_matched = old.parent_stage_id.as_ref().and_then(|parent_id| {
                recomputed_by_id
                    .get(parent_id)
                    .map(|parent| parent.matched_document_ids.as_slice())
            });
            let scope_ids = scope_ids_for_node(old, parent_matched, &candidate_ids, &candidate_set);
            let mut skeleton = StageRow {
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
                library_index_revision: 0,
                scope_member_ids_json: String::new(),
                scope_member_revisions_json: String::new(),
                scope_document_state_digest: String::new(),
            };
            apply_snapshot_to_stage(&mut skeleton, &resolved.snapshot, 0);
            let (mut new_stage, _) = self.compute_stage(
                conn,
                StageEligibility::Combined { resolved },
                skeleton,
            )?;
            // Parent/child recomputation preserves each stored timestamp.
            new_stage.timestamp = old.timestamp.clone();
            recomputed_by_id.insert(new_stage.id.clone(), new_stage.clone());
            slots[index] = Some(new_stage);
        }
        slots
            .into_iter()
            .enumerate()
            .map(|(index, slot)| {
                slot.ok_or_else(|| {
                    ClueDocsError::message(format!(
                        "The saved search could not be recomputed (search {index} was missing)."
                    ))
                })
            })
            .collect()
    }

    /// All-libraries reconciliation. Trigger: any stage's sorted member IDs,
    /// parallel revisions, or document-state digest differs from the current
    /// snapshot. Dormant combined trees (<2 members) are never reconciled or
    /// mutated. This is a read-only check unless changes are persisted.
    fn reconcile_combined_investigation(
        &self,
        conn: &mut rusqlite::Connection,
        investigation_id: &str,
    ) -> Result<(InvestigationDetail, Option<String>)> {
        if !scope::scope_supports_search(conn, OwnerKind::AllLibraries, None)? {
            // Dormant: read-only diagnostics, no reconcile and no mutation.
            return Ok((get_investigation_detail(conn, investigation_id)?, None));
        }
        let stages = list_stages(conn, investigation_id)?;
        if stages.is_empty() {
            return Ok((get_investigation_detail(conn, investigation_id)?, None));
        }
        let resolved_read = scope::resolve_scope(conn, OwnerKind::AllLibraries, None)?;
        if stages
            .iter()
            .all(|stage| scope::scope_snapshot_matches(stage, &resolved_read.snapshot))
        {
            return Ok((get_investigation_detail(conn, investigation_id)?, None));
        }

        // One immediate transaction covers resolution, every stage scan, and
        // persistence, so no stage can mix membership revisions.
        let tx = Transaction::new_unchecked(&*conn, TransactionBehavior::Immediate)?;
        let resolved = scope::resolve_scope(&tx, OwnerKind::AllLibraries, None)?;
        let stages = list_stages(&tx, investigation_id)?;
        if stages.is_empty()
            || stages
                .iter()
                .all(|stage| scope::scope_snapshot_matches(stage, &resolved.snapshot))
        {
            drop(tx);
            return Ok((get_investigation_detail(conn, investigation_id)?, None));
        }
        let recomputed = self.recompute_combined_stages(&tx, &resolved, &stages)?;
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
            if stage_changed(old, new) {
                changed_nodes += 1;
            }
        }
        let note = if changed_nodes == 0 {
            "The All libraries scope was rechecked and this saved search was reconciled. Its results did not change."
                .to_string()
        } else {
            format!(
                "The All libraries scope was rechecked. Results now reflect the current scope: {changed_nodes} of {} search{} changed (nodes changed). Matched documents across the tree went from {old_total_docs} to {new_total_docs}, and matches from {old_total_occ} to {new_total_occ}.",
                recomputed.len(),
                if recomputed.len() == 1 { "" } else { "es" }
            )
        };
        replace_stages_tx(&tx, investigation_id, &recomputed)?;
        tx.execute(
            "UPDATE investigations SET updated_at = ?1, refresh_note = ?2 WHERE id = ?3",
            params![now_iso(), note, investigation_id],
        )?;
        // Undo is invalidated only for the reconciled investigation.
        tx.execute(
            "DELETE FROM undo_stack WHERE investigation_id = ?1",
            [investigation_id],
        )?;
        tx.commit()?;
        Ok((get_investigation_detail(conn, investigation_id)?, Some(note)))
    }

    /// Compute and validate a Global/Narrow/Edit target against the current
    /// stage tree and scope, without persisting. The single-library and
    /// combined routes share this whole plan builder; only the candidate
    /// source and snapshot fields differ.
    fn build_search_plan(
        &self,
        conn: &rusqlite::Connection,
        request: &SearchRequest,
        query_display: &str,
        investigation_id: Option<&str>,
        current_stages: &[StageRow],
        now: &str,
        scope_ctx: &ScopeCompute<'_>,
    ) -> Result<SearchPlan> {
        let candidate_ids = &scope_ctx.candidate_ids;
        let candidate_set = &scope_ctx.candidate_set;
        let before_snapshot = current_stages.to_vec();
        let mut new_stages: Vec<StageRow>;
        let mut notice: Option<String> = None;
        let selected_result: Option<StageResult>;
        let active_stage_id: String;

        match &request.target {
            SearchTarget::Global => {
                let stage_id = store::new_id();
                let skeleton = StageRow {
                    id: stage_id.clone(),
                    investigation_id: investigation_id.unwrap_or("").to_string(),
                    position: next_position(current_stages),
                    query: query_display.to_string(),
                    mode: request.mode,
                    match_case: request.match_case,
                    scope_kind: ScopeKind::Library,
                    parent_stage_id: None,
                    scope_document_ids: candidate_ids.clone(),
                    scope_document_count: candidate_ids.len() as u32,
                    timestamp: now.to_string(),
                    matched_document_ids: Vec::new(),
                    matched_document_count: 0,
                    matched_location_count: 0,
                    total_occurrences: 0,
                    removed_document_count: 0,
                    format_breakdown: Vec::new(),
                    library_index_revision: 0,
                    scope_member_ids_json: String::new(),
                    scope_member_revisions_json: String::new(),
                    scope_document_state_digest: String::new(),
                };
                let skeleton = scope_ctx.finalize(skeleton);
                let (stage, result) =
                    self.compute_stage(conn, scope_ctx.eligibility(), skeleton)?;
                // A root search is always a new root branch beside the
                // existing tree; it never replaces or truncates existing nodes.
                new_stages = current_stages.to_vec();
                new_stages.push(stage);
                selected_result = Some(result);
                active_stage_id = stage_id;
            }
            SearchTarget::Narrow { after_stage_id } => {
                let Some(inv_id) = investigation_id else {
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
                    .filter(|id| candidate_set.contains(*id))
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
                    investigation_id: inv_id.to_string(),
                    position: next_position(current_stages),
                    query: query_display.to_string(),
                    mode: request.mode,
                    match_case: request.match_case,
                    scope_kind: ScopeKind::Documents,
                    parent_stage_id: Some(selected.id.clone()),
                    scope_document_ids: scope_ids.clone(),
                    scope_document_count: scope_ids.len() as u32,
                    timestamp: now.to_string(),
                    matched_document_ids: Vec::new(),
                    matched_document_count: 0,
                    matched_location_count: 0,
                    total_occurrences: 0,
                    removed_document_count: 0,
                    format_breakdown: Vec::new(),
                    library_index_revision: 0,
                    scope_member_ids_json: String::new(),
                    scope_member_revisions_json: String::new(),
                    scope_document_state_digest: String::new(),
                };
                let skeleton = scope_ctx.finalize(skeleton);
                let (stage, result) =
                    self.compute_stage(conn, scope_ctx.eligibility(), skeleton)?;
                // Adding a child keeps every existing child and sibling.
                new_stages = current_stages.to_vec();
                new_stages.push(stage);
                selected_result = Some(result);
                active_stage_id = stage_id;
            }
            SearchTarget::Edit { stage_id } => {
                let Some(inv_id) = investigation_id else {
                    return Err(ClueDocsError::InvalidQuery(
                        "There is no saved search to update.".into(),
                    ));
                };
                let index = current_stages
                    .iter()
                    .position(|stage| &stage.id == stage_id)
                    .ok_or(ClueDocsError::NotFound)?;
                let original = current_stages[index].clone();
                let mut updated = current_stages.to_vec();
                let parent_matched = original
                    .parent_stage_id
                    .as_ref()
                    .and_then(|parent_id| updated.iter().find(|stage| &stage.id == parent_id))
                    .map(|parent| parent.matched_document_ids.clone());
                let scope_ids = scope_ids_for_node(
                    &original,
                    parent_matched.as_deref(),
                    candidate_ids,
                    candidate_set,
                );
                let skeleton = StageRow {
                    id: original.id.clone(),
                    investigation_id: inv_id.to_string(),
                    position: original.position,
                    query: query_display.to_string(),
                    mode: request.mode,
                    match_case: request.match_case,
                    scope_kind: original.scope_kind,
                    parent_stage_id: original.parent_stage_id.clone(),
                    scope_document_ids: scope_ids.clone(),
                    scope_document_count: scope_ids.len() as u32,
                    timestamp: now.to_string(),
                    matched_document_ids: Vec::new(),
                    matched_document_count: 0,
                    matched_location_count: 0,
                    total_occurrences: 0,
                    removed_document_count: 0,
                    format_breakdown: Vec::new(),
                    library_index_revision: 0,
                    scope_member_ids_json: String::new(),
                    scope_member_revisions_json: String::new(),
                    scope_document_state_digest: String::new(),
                };
                let skeleton = scope_ctx.finalize(skeleton);
                let (mut new_node, result) =
                    self.compute_stage(conn, scope_ctx.eligibility(), skeleton)?;
                new_node.timestamp = now.to_string();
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
                        candidate_ids,
                        candidate_set,
                    );
                    let skeleton = StageRow {
                        id: old.id.clone(),
                        investigation_id: inv_id.to_string(),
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
                        library_index_revision: 0,
                        scope_member_ids_json: String::new(),
                        scope_member_revisions_json: String::new(),
                        scope_document_state_digest: String::new(),
                    };
                    let skeleton = scope_ctx.finalize(skeleton);
                    let (mut recomputed, _) =
                        self.compute_stage(conn, scope_ctx.eligibility(), skeleton)?;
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

        let stage_result = selected_result.ok_or_else(|| {
            ClueDocsError::message("The search didn't produce a result.")
        })?;
        Ok(SearchPlan {
            new_stages,
            selected_result: stage_result,
            active_stage_id,
            notice,
            before_snapshot,
            editing: matches!(request.target, SearchTarget::Edit { .. }),
        })
    }

    pub fn run_search(&self, request: &SearchRequest) -> Result<SearchRunResponse> {
        // Compile up front for clear validation messages before touching data.
        let _compiled = CompiledQuery::compile(&request.query, request.mode, request.match_case)?;
        let query_display = request.query.trim().to_string();
        let mut conn = self.db.conn()?;

        let (owner_kind, owner_library_id) = if let Some(id) = request.investigation_id.as_deref() {
            // Existing investigation: the stored owner wins. Supplied scope
            // fields must match it; omitted fields use the stored owner.
            let (kind, library_id) = store::investigation_owner(&conn, id)?;
            validate_request_scope(request, kind, library_id.as_deref())?;
            if kind == OwnerKind::AllLibraries
                && !scope::scope_supports_search(&conn, kind, None)?
            {
                return Err(ClueDocsError::InvalidQuery(
                    "This All libraries search is unavailable while fewer than two libraries exist. Restore or add a library to open it again."
                        .into(),
                ));
            }
            (kind, library_id)
        } else {
            resolve_new_request_owner(&conn, request)?
        };

        match owner_kind {
            OwnerKind::Library => {
                let library_id = owner_library_id.ok_or_else(|| {
                    ClueDocsError::InvalidQuery(
                        "A single-library search needs a library ID.".into(),
                    )
                })?;
                self.run_search_library(&mut conn, request, &query_display, &library_id)
            }
            OwnerKind::AllLibraries => {
                self.run_search_combined(&conn, request, &query_display)
            }
        }
    }

    /// Legacy single-library route. Its candidate order, cache, freshness,
    /// and transaction boundaries are unchanged.
    fn run_search_library(
        &self,
        conn: &mut rusqlite::Connection,
        request: &SearchRequest,
        query_display: &str,
        library_id: &str,
    ) -> Result<SearchRunResponse> {
        let library = get_library_summary(conn, library_id)?;
        let mut investigation_id = request.investigation_id.clone();
        if let Some(id) = &investigation_id {
            let _ = self.reconcile_investigation_conn(conn, id)?;
        }
        let current_stages = match &investigation_id {
            Some(id) => list_stages(conn, id)?,
            None => Vec::new(),
        };
        let indexed_ids = list_indexed_document_ids(conn, library_id)?;
        if indexed_ids.is_empty() {
            return Err(ClueDocsError::InvalidQuery(
                "There are no searchable documents yet. Add sources and build the index first."
                    .into(),
            ));
        }
        let now = now_iso();
        let snapshot = scope::resolve_scope(conn, OwnerKind::Library, Some(library_id))?.snapshot;
        let scope_ctx =
            ScopeCompute::library(library_id, indexed_ids, snapshot, library.index_revision);
        let SearchPlan {
            mut new_stages,
            mut selected_result,
            active_stage_id,
            notice,
            before_snapshot,
            editing,
        } = self.build_search_plan(
            conn,
            request,
            query_display,
            investigation_id.as_deref(),
            &current_stages,
            &now,
            &scope_ctx,
        )?;

        let creating = investigation_id.is_none();
        let inv_id = match investigation_id.take() {
            Some(id) => id,
            None => {
                let id = store::new_id();
                for stage in &mut new_stages {
                    stage.investigation_id = id.clone();
                }
                store::insert_investigation(
                    conn,
                    &id,
                    OwnerKind::Library,
                    Some(library_id),
                    &default_investigation_name(query_display),
                    &now,
                )?;
                id
            }
        };
        // Compute result's investigation id matches the new investigation.
        selected_result.investigation_id = inv_id.clone();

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
        setting_set(&tx, store::SETTING_LAST_ACTIVE_INVESTIGATION_ID, &inv_id)?;
        store::write_active_scope(
            &tx,
            &ActiveScope::Library {
                library_id: library_id.to_string(),
            },
        )?;
        tx.commit()?;

        let investigation = get_investigation_detail(conn, &inv_id)?;
        Ok(SearchRunResponse {
            undo_available: investigation.undo_available,
            investigation,
            stage_result: selected_result,
            active_stage_id,
            notice,
        })
    }

    /// Combined route: one immediate transaction owns resolution, every stage
    /// scan, and persistence, so stages cannot mix membership revisions.
    fn run_search_combined(
        &self,
        conn: &rusqlite::Connection,
        request: &SearchRequest,
        query_display: &str,
    ) -> Result<SearchRunResponse> {
        let now = now_iso();
        let tx = Transaction::new_unchecked(conn, TransactionBehavior::Immediate)?;
        let resolved = scope::resolve_scope(&tx, OwnerKind::AllLibraries, None)?;
        if resolved.members.len() < 2 {
            return Err(ClueDocsError::InvalidQuery(
                "All libraries needs at least two libraries. Add another library first.".into(),
            ));
        }
        let mut investigation_id = request.investigation_id.clone();
        let mut reconciled = false;
        let current_stages = match &investigation_id {
            Some(id) => {
                let (kind, _) = store::investigation_owner(&tx, id)?;
                if kind != OwnerKind::AllLibraries {
                    return Err(ClueDocsError::InvalidQuery(
                        "That saved search belongs to a different scope.".into(),
                    ));
                }
                let stages = list_stages(&tx, id)?;
                if stages.is_empty()
                    || stages
                        .iter()
                        .all(|stage| scope::scope_snapshot_matches(stage, &resolved.snapshot))
                {
                    stages
                } else {
                    // Reconcile the existing tree first, inside the same
                    // snapshot, before applying the requested target.
                    reconciled = true;
                    self.recompute_combined_stages(&tx, &resolved, &stages)?
                }
            }
            None => Vec::new(),
        };
        if resolved.search_representatives.is_empty() {
            return Err(ClueDocsError::InvalidQuery(
                "There are no searchable documents yet. Add sources and build the index first."
                    .into(),
            ));
        }
        let scope_ctx = ScopeCompute::combined(&resolved);
        let SearchPlan {
            mut new_stages,
            mut selected_result,
            active_stage_id,
            notice,
            before_snapshot,
            editing,
        } = self.build_search_plan(
            &tx,
            request,
            query_display,
            investigation_id.as_deref(),
            &current_stages,
            &now,
            &scope_ctx,
        )?;

        let creating = investigation_id.is_none();
        let inv_id = match investigation_id.take() {
            Some(id) => id,
            None => {
                let id = store::new_id();
                for stage in &mut new_stages {
                    stage.investigation_id = id.clone();
                }
                store::insert_investigation(
                    &tx,
                    &id,
                    OwnerKind::AllLibraries,
                    None,
                    &default_investigation_name(query_display),
                    &now,
                )?;
                id
            }
        };
        selected_result.investigation_id = inv_id.clone();

        if editing && !creating && !before_snapshot.is_empty() {
            if reconciled {
                // A stale tree was reconciled just now; snapshots from before
                // the reconciliation are no longer a valid undo target.
                tx.execute("DELETE FROM undo_stack WHERE investigation_id = ?1", [&inv_id])?;
            }
            push_undo_snapshot(&tx, &inv_id, &before_snapshot)?;
        } else {
            tx.execute("DELETE FROM undo_stack WHERE investigation_id = ?1", [&inv_id])?;
        }
        replace_stages_tx(&tx, &inv_id, &new_stages)?;
        tx.execute(
            "UPDATE investigations
                SET updated_at = ?1, refresh_note = NULL, active_stage_id = ?2
              WHERE id = ?3",
            params![now, active_stage_id, inv_id],
        )?;
        setting_set(&tx, store::SETTING_LAST_ACTIVE_INVESTIGATION_ID, &inv_id)?;
        store::write_active_scope(&tx, &ActiveScope::AllLibraries)?;
        tx.commit()?;

        let investigation = get_investigation_detail(conn, &inv_id)?;
        Ok(SearchRunResponse {
            undo_available: investigation.undo_available,
            investigation,
            stage_result: selected_result,
            active_stage_id,
            notice,
        })
    }

    pub fn undo_last_action(&self, investigation_id: &str) -> Result<UndoResponse> {
        let mut conn = self.db.conn()?;
        let (owner_kind, owner_library_id) = store::investigation_owner(&conn, investigation_id)?;
        if owner_kind == OwnerKind::AllLibraries
            && !scope::scope_supports_search(&conn, OwnerKind::AllLibraries, None)?
        {
            return Err(ClueDocsError::InvalidQuery(
                "This All libraries search is unavailable while fewer than two libraries exist. Restore or add a library to open it again."
                    .into(),
            ));
        }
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
        let stage_result = match owner_kind {
            OwnerKind::Library => {
                let library_id = owner_library_id.ok_or_else(|| {
                    ClueDocsError::InvalidQuery(
                        "A single-library search needs a library ID.".into(),
                    )
                })?;
                let active = get_stage(&conn, &active_stage_id)?;
                self.compute_stage(
                    &conn,
                    StageEligibility::Library {
                        library_id: &library_id,
                    },
                    active,
                )?
                .1
            }
            OwnerKind::AllLibraries => {
                let mut outcome: Option<StageResult> = None;
                for attempt in 0..16 {
                    if let Some(result) = self.combined_stage_result_if_current(
                        &conn,
                        &active_stage_id,
                        investigation_id,
                    )? {
                        outcome = Some(result);
                        break;
                    }
                    if attempt == 15 {
                        break;
                    }
                    // A writer changed the scope snapshot between reconcile
                    // and the read; reconcile again rather than mixing.
                    let _ = self.reconcile_investigation_conn(&mut conn, investigation_id)?;
                }
                outcome.ok_or_else(|| {
                    ClueDocsError::message(
                        "The All libraries scope changed while this search was loading. Try again.",
                    )
                })?
            }
        };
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

    /// Compute one combined stage from a deferred read snapshot, only if the
    /// stage's stored snapshot still equals the resolved snapshot. `None`
    /// means a writer landed; callers re-reconcile or retry. Read-only.
    fn combined_stage_result_if_current(
        &self,
        conn: &rusqlite::Connection,
        stage_id: &str,
        investigation_id: &str,
    ) -> Result<Option<StageResult>> {
        let tx = Transaction::new_unchecked(conn, TransactionBehavior::Deferred)?;
        let resolved = scope::resolve_scope(&tx, OwnerKind::AllLibraries, None)?;
        let stage = match get_stage(&tx, stage_id) {
            Ok(stage) => stage,
            Err(ClueDocsError::NotFound) => return Ok(None),
            Err(error) => return Err(error),
        };
        if stage.investigation_id != investigation_id
            || !scope::scope_snapshot_matches(&stage, &resolved.snapshot)
        {
            return Ok(None);
        }
        let (_, result) =
            self.compute_stage(&tx, StageEligibility::Combined { resolved: &resolved }, stage)?;
        Ok(Some(result))
    }

    pub fn get_stage_view(&self, stage_id: &str) -> Result<StageViewResponse> {
        // Determine the stored owner before touching the single-library cache.
        let (owner_kind, owner_library_id) = {
            let probe = self.db.conn()?;
            let original = get_stage(&probe, stage_id)?;
            let (kind, library_id) =
                store::investigation_owner(&probe, &original.investigation_id)?;
            (kind, library_id)
        };
        if owner_kind == OwnerKind::AllLibraries {
            // Combined views bypass the single-library cache entirely: no
            // lookup, no fill, and no clearing of entries owned by single
            // stages. Correctness comes from the snapshot, not cache state.
            return self.get_combined_stage_view(stage_id);
        }
        let library_id = owner_library_id.ok_or_else(|| {
            ClueDocsError::InvalidQuery("A single-library search needs a library ID.".into())
        })?;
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
            let (_, stage_result) = self.compute_stage(
                conn,
                StageEligibility::Library {
                    library_id: &library_id,
                },
                stage,
            )?;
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

    /// Combined stage view: reconcile in an immediate transaction when needed,
    /// then compute from one deferred read snapshot after verifying the
    /// stage's stored snapshot still matches. Never touches the cache.
    fn get_combined_stage_view(&self, stage_id: &str) -> Result<StageViewResponse> {
        let mut conn = self.db.conn()?;
        let mut pending_note: Option<String> = None;
        for _attempt in 0..16 {
            let original = get_stage(&conn, stage_id)?;
            let investigation_id = original.investigation_id.clone();
            let (owner_kind, _) = store::investigation_owner(&conn, &investigation_id)?;
            if owner_kind != OwnerKind::AllLibraries {
                return Err(ClueDocsError::InvalidQuery(
                    "That search is not an All libraries search.".into(),
                ));
            }
            if !scope::scope_supports_search(&conn, OwnerKind::AllLibraries, None)? {
                // Dormant: read-only diagnostics. No reconcile, no selection
                // write, no cache mutation.
                let tx = Transaction::new_unchecked(&conn, TransactionBehavior::Deferred)?;
                let resolved = scope::resolve_scope(&tx, OwnerKind::AllLibraries, None)?;
                let stage = get_stage(&tx, stage_id)?;
                let (_, stage_result) = self.compute_stage(
                    &tx,
                    StageEligibility::Combined {
                        resolved: &resolved,
                    },
                    stage,
                )?;
                let investigation = get_investigation_detail(&tx, &investigation_id)?;
                drop(tx);
                return Ok(StageViewResponse {
                    investigation,
                    stage_result,
                    notice: None,
                });
            }
            let (_, note) = self.reconcile_investigation_conn(&mut conn, &investigation_id)?;
            if note.is_some() {
                pending_note = note;
            }
            let tx = Transaction::new_unchecked(&conn, TransactionBehavior::Deferred)?;
            let resolved = scope::resolve_scope(&tx, OwnerKind::AllLibraries, None)?;
            let stage = get_stage(&tx, stage_id)?;
            if stage.investigation_id != investigation_id
                || !scope::scope_snapshot_matches(&stage, &resolved.snapshot)
            {
                // A writer landed between reconciliation and this read.
                drop(tx);
                continue;
            }
            let (_, stage_result) = self.compute_stage(
                &tx,
                StageEligibility::Combined {
                    resolved: &resolved,
                },
                stage,
            )?;
            drop(tx);
            // Selection is view state; persist it after the consistent read.
            store::set_investigation_active_stage(&conn, &investigation_id, Some(stage_id))?;
            let investigation = get_investigation_detail(&conn, &investigation_id)?;
            return Ok(StageViewResponse {
                investigation,
                stage_result,
                notice: pending_note,
            });
        }
        Err(ClueDocsError::message(
            "The All libraries scope changed while this search was loading. Try again.",
        ))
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

    /// Ancestor chain from the selected stage up to its root, root first.
    fn branch_stage_rows(
        &self,
        conn: &rusqlite::Connection,
        investigation_id: &str,
        stage_id: &str,
    ) -> Result<Vec<StageRow>> {
        let all_rows = list_stages(conn, investigation_id)?;
        let by_id: HashMap<&str, &StageRow> = all_rows
            .iter()
            .map(|row| (row.id.as_str(), row))
            .collect();
        let mut stages: Vec<StageRow> = Vec::new();
        let mut seen: HashSet<String> = HashSet::new();
        let mut cursor = Some(stage_id.to_string());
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
        Ok(stages)
    }

    /// All stage results for a combined export branch from one accepted
    /// resolved snapshot. Retries reconciliation if a writer lands between
    /// the reconcile and the read.
    fn combined_branch_results(
        &self,
        conn: &mut rusqlite::Connection,
        investigation_id: &str,
        stage_id: &str,
    ) -> Result<(
        Vec<StageRow>,
        Vec<StageResult>,
        CombinedOverview,
        BTreeMap<String, String>,
    )> {
        for _attempt in 0..16 {
            let (stage, _) = self.reconcile_for_stage(conn, stage_id)?;
            let stages = self.branch_stage_rows(conn, investigation_id, &stage.id)?;
            if stages.is_empty() {
                return Err(ClueDocsError::NotFound);
            }
            let tx = Transaction::new_unchecked(&*conn, TransactionBehavior::Deferred)?;
            let resolved = scope::resolve_scope(&tx, OwnerKind::AllLibraries, None)?;
            if !stages
                .iter()
                .all(|item| scope::scope_snapshot_matches(item, &resolved.snapshot))
            {
                drop(tx);
                continue;
            }
            let mut results = Vec::with_capacity(stages.len());
            for item in &stages {
                let (_, result) = self.compute_stage(
                    &tx,
                    StageEligibility::Combined {
                        resolved: &resolved,
                    },
                    item.clone(),
                )?;
                results.push(result);
            }
            let overview =
                scope::combined_overview(&tx, &resolved.snapshot.member_library_ids)?;
            // Current owner labels resolved by ID inside the same accepted
            // snapshot transaction as every stage result.
            let owner_labels = crate::export::load_owner_labels(
                &tx,
                &resolved.snapshot.member_library_ids,
            )?;
            drop(tx);
            return Ok((stages, results, overview, owner_labels));
        }
        Err(ClueDocsError::message(
            "The All libraries scope changed while this report was loading. Try again.",
        ))
    }

    pub fn copy_stage_documents(&self, stage_id: &str, destination: &str) -> Result<CopyReport> {
        let mut conn = self.db.conn()?;
        let (stage, investigation) = self.reconcile_for_stage(&mut conn, stage_id)?;
        if investigation.owner_kind == OwnerKind::AllLibraries
            && !scope::scope_supports_search(&conn, OwnerKind::AllLibraries, None)?
        {
            return Err(ClueDocsError::InvalidQuery(
                "This All libraries search is unavailable while fewer than two libraries exist. Restore or add a library first."
                    .into(),
            ));
        }
        let dest = validate_destination_directory(destination)?;
        let mut owners_by_doc: HashMap<String, Vec<String>> = HashMap::new();
        let mut documents: Vec<DocumentSummary> =
            Vec::with_capacity(stage.matched_document_ids.len());
        if investigation.owner_kind == OwnerKind::AllLibraries {
            // One accepted snapshot: every copied document is the actual
            // search representative of the stage's ordered matched IDs, and
            // its owner list comes from the same resolved scope. If a writer
            // changes the scope between reconcile and read, reconcile again.
            let mut selected: Option<Vec<(DocumentSummary, Vec<String>)>> = None;
            let mut current_stage = stage;
            for attempt in 0..16 {
                if attempt > 0 {
                    let (next_stage, next_investigation) =
                        self.reconcile_for_stage(&mut conn, stage_id)?;
                    if next_investigation.owner_kind != OwnerKind::AllLibraries {
                        return Err(ClueDocsError::message(
                            "The search changed scope while its documents were being copied. Try again.",
                        ));
                    }
                    current_stage = next_stage;
                }
                let tx = Transaction::new_unchecked(&conn, TransactionBehavior::Deferred)?;
                let resolved = scope::resolve_scope(&tx, OwnerKind::AllLibraries, None)?;
                if !scope::scope_snapshot_matches(&current_stage, &resolved.snapshot) {
                    drop(tx);
                    continue;
                }
                let mut seen: HashSet<String> = HashSet::new();
                let mut list: Vec<(DocumentSummary, Vec<String>)> = Vec::new();
                // Matched IDs are unique representatives: one identity is
                // copied at most once, never every owner row.
                for id in &current_stage.matched_document_ids {
                    if !seen.insert(id.clone()) {
                        continue;
                    }
                    // Fail closed: a matched ID without a representative mapping
                    // means the raw stage and the resolved scope disagree. Never
                    // publish a partial-success copy report that silently omits it.
                    let info = resolved.representative_info.get(id).ok_or_else(|| {
                        ClueDocsError::message(
                            "The All libraries scope lost a selected document representative while its documents were being copied.",
                        )
                    })?;
                    list.push((info.document.to_summary(), info.owner_library_ids.clone()));
                }
                drop(tx);
                selected = Some(list);
                break;
            }
            let selected = selected.ok_or_else(|| {
                ClueDocsError::message(
                    "The All libraries scope changed while these documents were being copied. Try again.",
                )
            })?;
            for (doc, owners) in selected {
                owners_by_doc.insert(doc.id.clone(), owners);
                documents.push(doc);
            }
        } else {
            let mut seen: HashSet<String> = HashSet::new();
            // Matched IDs are unique representatives: one identity is copied at
            // most once, never every owner row.
            for id in &stage.matched_document_ids {
                if !seen.insert(id.clone()) {
                    continue;
                }
                if let Ok(doc) = get_document(&conn, id) {
                    documents.push(doc.to_summary());
                }
            }
        }
        let mut report = crate::copy::copy_documents(&documents, &dest)?;
        if investigation.owner_kind == OwnerKind::AllLibraries {
            // Additive owner metadata for display; single-library reports omit
            // the field entirely.
            for file in &mut report.copied {
                file.owner_library_ids = owners_by_doc.get(&file.document_id).cloned();
            }
            for issue in report
                .skipped
                .iter_mut()
                .chain(report.errors.iter_mut())
            {
                if let Some(id) = issue.document_id.as_deref() {
                    issue.owner_library_ids = owners_by_doc.get(id).cloned();
                }
            }
        }
        Ok(report)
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
        if investigation.owner_kind == OwnerKind::AllLibraries {
            if !scope::scope_supports_search(&conn, OwnerKind::AllLibraries, None)? {
                return Err(ClueDocsError::InvalidQuery(
                    "This All libraries report is unavailable while fewer than two libraries exist. Restore or add a library first."
                        .into(),
                ));
            }
            let (stages, results, overview, owner_labels) =
                self.combined_branch_results(&mut conn, &investigation.id, &stage.id)?;
            // The report names the All-libraries scope explicitly. The
            // LibrarySummary below is only the legacy container for coverage
            // totals; the combined branch of the exporter never prints a
            // single member as the report's library.
            let library = LibrarySummary {
                id: String::new(),
                name: ALL_LIBRARIES_LABEL.to_string(),
                created_at: investigation.created_at.clone(),
                updated_at: investigation.updated_at.clone(),
                index_revision: 0,
                source_count: overview.source_registrations,
                last_indexed_at: None,
                coverage: overview.coverage,
            };
            let combined_scope = CombinedExportScope {
                searchable: overview.searchable_documents,
                owner_labels,
            };
            return export_stage(ExportInput {
                kind,
                destination: &dest,
                library: &library,
                investigation: &investigation,
                stages: &stages,
                results: &results,
                combined: Some(&combined_scope),
            });
        }
        let library_id = investigation.library_id.clone().ok_or_else(|| {
            ClueDocsError::InvalidQuery("A single-library report needs a library ID.".into())
        })?;
        let library = get_library_summary(&conn, &library_id)?;
        let stages = self.branch_stage_rows(&conn, &investigation.id, &stage.id)?;
        if stages.is_empty() {
            return Err(ClueDocsError::NotFound);
        }
        let mut results = Vec::with_capacity(stages.len());
        for item in &stages {
            let (_, result) = self.compute_stage(
                &conn,
                StageEligibility::Library {
                    library_id: &library_id,
                },
                item.clone(),
            )?;
            results.push(result);
        }
        export_stage(ExportInput {
            kind,
            destination: &dest,
            library: &library,
            investigation: &investigation,
            stages: &stages,
            results: &results,
            combined: None,
        })
    }

    /// Current combined stage result plus the owner labels resolved by ID
    /// inside the same deferred transaction/snapshot. Returns None when the
    /// stored stage no longer matches the committed scope (the caller
    /// reconciles and retries).
    fn combined_stage_result_with_owner_labels(
        &self,
        conn: &rusqlite::Connection,
        stage_id: &str,
        investigation_id: &str,
    ) -> Result<Option<(StageResult, BTreeMap<String, String>)>> {
        let tx = Transaction::new_unchecked(conn, TransactionBehavior::Deferred)?;
        let resolved = scope::resolve_scope(&tx, OwnerKind::AllLibraries, None)?;
        let stage = match get_stage(&tx, stage_id) {
            Ok(stage) => stage,
            Err(ClueDocsError::NotFound) => return Ok(None),
            Err(error) => return Err(error),
        };
        if stage.investigation_id != investigation_id
            || !scope::scope_snapshot_matches(&stage, &resolved.snapshot)
        {
            return Ok(None);
        }
        let (_, result) = self.compute_stage(
            &tx,
            StageEligibility::Combined { resolved: &resolved },
            stage,
        )?;
        let labels =
            crate::export::load_owner_labels(&tx, &resolved.snapshot.member_library_ids)?;
        drop(tx);
        Ok(Some((result, labels)))
    }

    pub fn citations_for_stage(&self, stage_id: &str) -> Result<String> {
        let mut conn = self.db.conn()?;
        let (stage, investigation) = self.reconcile_for_stage(&mut conn, stage_id)?;
        // `None` means single-library: the legacy line format is unchanged.
        let (result, owner_labels) = match investigation.owner_kind {
            OwnerKind::Library => {
                let library_id = investigation.library_id.clone().ok_or_else(|| {
                    ClueDocsError::InvalidQuery(
                        "A single-library search needs a library ID.".into(),
                    )
                })?;
                let (_, result) = self.compute_stage(
                    &conn,
                    StageEligibility::Library {
                        library_id: &library_id,
                    },
                    stage,
                )?;
                (result, None)
            }
            OwnerKind::AllLibraries => {
                if !scope::scope_supports_search(&conn, OwnerKind::AllLibraries, None)? {
                    return Err(ClueDocsError::InvalidQuery(
                        "This All libraries search is unavailable while fewer than two libraries exist. Restore or add a library first."
                            .into(),
                    ));
                }
                let mut outcome: Option<(StageResult, BTreeMap<String, String>)> = None;
                for attempt in 0..16 {
                    if let Some(found) = self.combined_stage_result_with_owner_labels(
                        &conn,
                        stage_id,
                        &investigation.id,
                    )? {
                        outcome = Some(found);
                        break;
                    }
                    if attempt == 15 {
                        break;
                    }
                    let _ = self.reconcile_investigation_conn(&mut conn, &investigation.id)?;
                }
                let (result, labels) = outcome.ok_or_else(|| {
                    ClueDocsError::message(
                        "The All libraries scope changed while this search was loading. Try again.",
                    )
                })?;
                (result, Some(labels))
            }
        };
        let mut lines = Vec::new();
        match owner_labels {
            // Combined: every cited block belongs to the group's representative;
            // the prefix is the representative identity's current owner labels
            // in sorted owner order, disambiguated when two labels collide.
            Some(labels) => {
                for group in &result.groups {
                    let owner_ids = group
                        .owner_library_ids
                        .clone()
                        .unwrap_or_else(|| vec![group.document.library_id.clone()]);
                    let prefix = crate::export::owner_labels_for(&owner_ids, &labels).join("; ");
                    for location in &group.locations {
                        lines.push(format!(
                            "{prefix} — {} — {}",
                            group.document.relative_path, location.locator_label
                        ));
                    }
                }
            }
            // Single-library: `<relative_path> — <locator>` exactly as before.
            None => {
                for group in &result.groups {
                    for location in &group.locations {
                        lines.push(format!(
                            "{} — {}",
                            group.document.relative_path, location.locator_label
                        ));
                    }
                }
            }
        }
        Ok(lines.join("\n"))
    }
}

// Keep the explicit column list in one place for refresh planning.
const DOC_SELECT_COLUMNS: &str = "id, library_id, source_id, path, path_key, relative_path, display_name, \
    format, extension, size_bytes, modified_ns, status, status_detail, page_count, block_count, \
    text_chars, extractor_version, extracted_at, indexed_at, created_at, updated_at, physical_file_key";

/// Reads the All-libraries overview from one deferred SQLite read transaction:
/// the member list, document coverage and mixed statuses, source counts and
/// distinct source paths all come from the same committed snapshot. The
/// transaction is read-only, so it is simply released on return.
fn read_combined_overview_observed(
    conn: &Connection,
    after_members: impl FnOnce(),
) -> Result<CombinedOverview> {
    let tx = Transaction::new_unchecked(conn, TransactionBehavior::Deferred)?;
    let members = scope::load_scope_members(&tx, OwnerKind::AllLibraries, None)?;
    if members.len() < 2 {
        return Err(ClueDocsError::InvalidQuery(
            "All libraries needs at least two libraries. Add another library first.".into(),
        ));
    }
    let member_ids: Vec<String> = members
        .iter()
        .map(|member| member.library_id.clone())
        .collect();
    after_members();
    let overview = scope::combined_overview(&tx, &member_ids)?;
    drop(tx);
    Ok(overview)
}

fn read_combined_overview(conn: &Connection) -> Result<CombinedOverview> {
    read_combined_overview_observed(conn, || {})
}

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
            scope_member_ids_json: String::new(),
            scope_member_revisions_json: String::new(),
            scope_document_state_digest: String::new(),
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
                owner_kind: None,
                library_id: Some(library_id.to_string()),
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
                owner_kind: None,
                library_id: Some(library_id.clone()),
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
                owner_kind: None,
                library_id: Some(library_id),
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

    #[test]
    fn preview_for_missing_destination_is_not_found() {
        let data = tempfile::TempDir::new().unwrap();
        let engine = Engine::open(
            data.path(),
            Some(Path::new("__preview_unit_intentionally_absent_pdfium__.dll")),
        )
        .unwrap();
        let missing_source = "Z:\\cluedocs-no-such-source".to_string();
        let error = engine
            .preview_sources_for_destination(&[missing_source.clone()], true, Some("missing-library-id"))
            .unwrap_err();
        assert!(matches!(error, ClueDocsError::NotFound));

        // The legacy wrapper keeps its infallible shape and its original
        // item/valid semantics for a new-library preview.
        let legacy = engine.preview_sources(&[missing_source], true);
        assert_eq!(legacy.valid_count, 0);
        assert_eq!(legacy.addable_count, 0);
        assert_eq!(legacy.skipped.len(), 1);
        assert_eq!(legacy.skipped[0].input, "Z:\\cluedocs-no-such-source");
        assert!(!legacy.skipped[0].reason.is_empty());
    }

    #[test]
    fn preview_response_additive_fields_are_optional_for_old_payloads() {
        let legacy: PreviewSourcesResponse = serde_json::from_str(
            r#"{"items":[],"totalSupported":0,"totalUnsupported":0,"validCount":0}"#,
        )
        .unwrap();
        assert_eq!(legacy.addable_count, 0);
        assert_eq!(legacy.new_document_count, 0);
        assert_eq!(legacy.existing_document_count, 0);
        assert_eq!(legacy.overlap_document_count, 0);
        assert!(legacy.overlaps.is_empty());
        assert!(legacy.skipped.is_empty());

        let value = serde_json::to_value(&legacy).unwrap();
        for key in [
            "addableCount",
            "newDocumentCount",
            "existingDocumentCount",
            "overlapDocumentCount",
            "overlaps",
            "skipped",
        ] {
            assert!(value.get(key).is_some(), "missing additive field {key}");
        }

        let overlap = PreviewOverlap {
            input: "C:\\Docs".into(),
            resolved_path: "C:\\Docs".into(),
            display_name: "shared.txt".into(),
            library_id: "library-a".into(),
            document_id: "doc-1".into(),
            status: DocumentStatus::Indexed,
        };
        let value = serde_json::to_value(&overlap).unwrap();
        assert_eq!(value["resolvedPath"], "C:\\Docs");
        assert_eq!(value["displayName"], "shared.txt");
        assert_eq!(value["libraryId"], "library-a");
        assert_eq!(value["documentId"], "doc-1");
        assert_eq!(value["status"], "indexed");
    }

    #[test]
    fn stage_changed_fingerprint_detects_ids_not_just_counts() {
        let base = stage("a", 1, None);
        let mut same = base.clone();
        assert!(!stage_changed(&base, &same));

        same.matched_document_ids = vec!["doc-1".to_string()];
        same.matched_document_count = 1;
        let mut swapped = same.clone();
        swapped.matched_document_ids = vec!["doc-2".to_string()];
        assert_eq!(same.matched_document_count, swapped.matched_document_count);
        assert!(
            stage_changed(&same, &swapped),
            "same count, different matched IDs must be reported as changed"
        );

        let mut scope_swapped = base.clone();
        scope_swapped.scope_document_ids = vec!["doc-9".to_string()];
        assert!(stage_changed(&base, &scope_swapped));

        let mut occurrences = same.clone();
        occurrences.total_occurrences += 1;
        assert!(stage_changed(&same, &occurrences));

        let mut locations = same.clone();
        locations.matched_location_count += 1;
        assert!(stage_changed(&same, &locations));

        let mut format = same.clone();
        format.format_breakdown = vec![FormatCount {
            format: Format::Txt,
            documents: 1,
            locations: 1,
            occurrences: 1,
        }];
        assert!(stage_changed(&same, &format));
    }

    #[test]
    fn single_stage_cache_stays_compatible_while_combined_bypasses_entries() {
        let (_data, corpus, engine, library_a) = p2_unit_fixture();
        let first = p2_search_stage(&engine, &library_a, None, "alpha");
        let single_stage = first.active_stage_id.clone();
        let _ = engine.get_stage_view(&single_stage).unwrap();
        let single_keys_before: Vec<String> = {
            let cache = engine
                .stage_view_cache
                .lock()
                .unwrap_or_else(|poisoned| poisoned.into_inner());
            cache
                .entries
                .iter()
                .map(|entry| entry.key.stage_id.clone())
                .collect()
        };
        assert!(single_keys_before.contains(&single_stage));

        let other_docs = corpus.path().join("other");
        std::fs::create_dir_all(&other_docs).unwrap();
        std::fs::write(other_docs.join("z.txt"), "alpha delta\n").unwrap();
        let added = engine
            .add_sources(
                None,
                Some("Second Library"),
                &[other_docs.to_string_lossy().to_string()],
                true,
            )
            .unwrap();
        let library_b = added.library.id.clone();
        let cancel = AtomicBool::new(false);
        let pause = AtomicBool::new(false);
        engine
            .refresh_library(&library_b, &cancel, &pause, |_| {})
            .unwrap();

        let combined = engine
            .run_search(&SearchRequest {
                investigation_id: None,
                owner_kind: Some(OwnerKind::AllLibraries),
                library_id: None,
                query: "alpha".to_string(),
                mode: SearchMode::Exact,
                match_case: false,
                target: SearchTarget::Global,
            })
            .unwrap();
        let combined_stage = combined.active_stage_id.clone();
        let view = engine.get_stage_view(&combined_stage).unwrap();
        assert_eq!(view.stage_result.matched_document_count, 3);
        assert!(view
            .stage_result
            .groups
            .iter()
            .all(|group| group.owner_library_ids.is_some() && group.version_mismatch.is_some()));

        {
            let cache = engine
                .stage_view_cache
                .lock()
                .unwrap_or_else(|poisoned| poisoned.into_inner());
            let keys: Vec<String> = cache
                .entries
                .iter()
                .map(|entry| entry.key.stage_id.clone())
                .collect();
            assert_eq!(
                keys, single_keys_before,
                "combined view must neither clear nor populate single-library cache entries"
            );
            assert!(keys.iter().all(|key| key != &combined_stage));
        }

        // The single-library path still works with its existing cache key.
        let again = engine.get_stage_view(&single_stage).unwrap();
        assert_eq!(again.stage_result.matched_document_count, 2);
        assert!(again
            .stage_result
            .groups
            .iter()
            .all(|group| group.owner_library_ids.is_none() && group.version_mismatch.is_none()));
    }

    #[test]
    fn combined_overview_reads_members_coverage_and_sources_from_one_snapshot() {
        let data = tempfile::TempDir::new().unwrap();
        let db = Db::new(data.path()).unwrap();
        let conn = db.conn().unwrap();
        for id in ["lib-a", "lib-b"] {
            conn.execute(
                "INSERT INTO libraries (id, name, created_at, updated_at, index_revision)
                 VALUES (?1, ?1, '2027-01-02T00:00:00.000Z', '2027-01-02T00:00:00.000Z', 0)",
                [id],
            )
            .unwrap();
        }
        let writer_path = db.path().to_path_buf();
        // Runs after the member rows were read and before coverage/source reads.
        let overview = read_combined_overview_observed(&conn, || {
            // WAL: another connection commits a source and a pending document for
            // an existing member while this read transaction is still open.
            let writer = rusqlite::Connection::open(&writer_path).unwrap();
            writer
                .execute_batch(
                    "INSERT INTO sources (id, library_id, kind, path, path_key, display_name,
                         include_subfolders, is_network, last_status, created_at)
                     VALUES ('src-later', 'lib-a', 'folder', 'C:\\later', 'c:\\later', 'later',
                         1, 0, 'available', '2027-01-02T00:00:00.000Z');
                     INSERT INTO documents (id, library_id, source_id, path, path_key,
                         relative_path, display_name, format, extension, status, created_at, updated_at)
                     VALUES ('doc-later', 'lib-a', 'src-later', 'C:\\later\\later.txt',
                         'c:\\later\\later.txt', 'later/later.txt', 'later.txt', 'txt', 'txt',
                         'pending', '2027-01-02T00:00:00.000Z', '2027-01-02T00:00:00.000Z');",
                )
                .unwrap();
        })
        .unwrap();
        assert_eq!(
            overview.member_library_ids,
            vec!["lib-a".to_string(), "lib-b".to_string()]
        );
        assert_eq!(overview.library_count, 2);
        assert_eq!(
            overview.source_registrations, 0,
            "a source committed after the member read must not leak into this snapshot"
        );
        assert_eq!(overview.distinct_source_paths, 0);
        assert_eq!(
            overview.coverage.total_documents, 0,
            "a document committed after the member read must not leak into this snapshot"
        );
        assert_eq!(overview.coverage.pending, 0);

        // A fresh read observes the committed change as one coherent state.
        let fresh = read_combined_overview(&conn).unwrap();
        assert_eq!(fresh.member_library_ids.len(), 2);
        assert_eq!(fresh.source_registrations, 1);
        assert_eq!(fresh.distinct_source_paths, 1);
        assert_eq!(fresh.coverage.total_documents, 1);
        assert_eq!(fresh.coverage.pending, 1);
        assert_eq!(fresh.path_fallback_documents, 1);

        // Membership validation still happens inside the same transaction.
        conn.execute("DELETE FROM libraries WHERE id = 'lib-b'", [])
            .unwrap();
        let error = read_combined_overview(&conn).unwrap_err();
        assert!(
            error.to_string().contains("at least two libraries"),
            "unexpected membership error: {error}"
        );
    }
}
