use std::collections::HashMap;
use std::path::{Path, PathBuf};

use chrono::{SecondsFormat, Utc};
use rusqlite::{params, Connection, OptionalExtension, Transaction};
use serde::{Deserialize, Serialize};
use uuid::Uuid;

use crate::error::{ClueDocsError, Result};
use crate::model::*;
use crate::pathing::modified_iso;

pub fn now_iso() -> String {
    Utc::now().to_rfc3339_opts(SecondsFormat::Millis, true)
}

pub fn new_id() -> String {
    Uuid::new_v4().to_string()
}

pub struct Db {
    path: PathBuf,
}

impl Db {
    pub fn new(data_dir: &Path) -> Result<Self> {
        std::fs::create_dir_all(data_dir)?;
        let path = data_dir.join("cluedocs.sqlite3");
        let db = Self { path };
        let conn = db.conn()?;
        migrate(&conn)?;
        Ok(db)
    }

    pub fn path(&self) -> &Path {
        &self.path
    }

    pub fn conn(&self) -> Result<Connection> {
        let conn = Connection::open(&self.path)?;
        conn.busy_timeout(std::time::Duration::from_secs(8))?;
        conn.execute_batch(
            "PRAGMA journal_mode = WAL;
             PRAGMA synchronous = NORMAL;
             PRAGMA foreign_keys = ON;
             PRAGMA temp_store = MEMORY;",
        )?;
        Ok(conn)
    }
}

fn migrate(conn: &Connection) -> Result<()> {
    let version: i64 = conn.query_row("PRAGMA user_version", [], |row| row.get(0))?;
    if version < 1 {
        conn.execute_batch(
            r#"
            BEGIN IMMEDIATE;
            CREATE TABLE IF NOT EXISTS settings (
                key TEXT PRIMARY KEY,
                value TEXT NOT NULL
            );
            CREATE TABLE IF NOT EXISTS libraries (
                id TEXT PRIMARY KEY,
                name TEXT NOT NULL,
                created_at TEXT NOT NULL,
                updated_at TEXT NOT NULL,
                index_revision INTEGER NOT NULL DEFAULT 0
            );
            CREATE TABLE IF NOT EXISTS sources (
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
            CREATE TABLE IF NOT EXISTS documents (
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
            CREATE INDEX IF NOT EXISTS idx_documents_library_status
                ON documents(library_id, status);
            CREATE INDEX IF NOT EXISTS idx_documents_source ON documents(source_id);
            CREATE TABLE IF NOT EXISTS blocks (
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
            CREATE INDEX IF NOT EXISTS idx_blocks_document ON blocks(document_id, ordinal);
            CREATE TABLE IF NOT EXISTS investigations (
                id TEXT PRIMARY KEY,
                library_id TEXT NOT NULL REFERENCES libraries(id) ON DELETE CASCADE,
                name TEXT NOT NULL,
                created_at TEXT NOT NULL,
                updated_at TEXT NOT NULL,
                refresh_note TEXT
            );
            CREATE TABLE IF NOT EXISTS stages (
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
            CREATE INDEX IF NOT EXISTS idx_stages_investigation
                ON stages(investigation_id, position);
            CREATE TABLE IF NOT EXISTS undo_stack (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                investigation_id TEXT NOT NULL REFERENCES investigations(id) ON DELETE CASCADE,
                before_json TEXT NOT NULL,
                created_at TEXT NOT NULL
            );
            CREATE INDEX IF NOT EXISTS idx_undo_investigation
                ON undo_stack(investigation_id, id);
            PRAGMA user_version = 1;
            COMMIT;
            "#,
        )?;
    }
    if version < 2 {
        // The saved-search tree is stored through durable parent links, and the
        // selected node is remembered explicitly by id. Existing linear searches
        // already have parent links, so only the active selection needs a column.
        conn.execute_batch(
            r#"
            BEGIN IMMEDIATE;
            ALTER TABLE investigations ADD COLUMN active_stage_id TEXT;
            UPDATE investigations
               SET active_stage_id = (
                   SELECT s.id FROM stages s
                    WHERE s.investigation_id = investigations.id
                    ORDER BY s.position DESC LIMIT 1
               )
             WHERE active_stage_id IS NULL;
            PRAGMA user_version = 2;
            COMMIT;
            "#,
        )?;
    }
    Ok(())
}

pub fn setting_get(conn: &Connection, key: &str) -> Result<Option<String>> {
    Ok(conn
        .query_row("SELECT value FROM settings WHERE key = ?1", [key], |row| {
            row.get(0)
        })
        .optional()?)
}

pub fn setting_set(conn: &Connection, key: &str, value: &str) -> Result<()> {
    conn.execute(
        "INSERT INTO settings(key, value) VALUES (?1, ?2)
         ON CONFLICT(key) DO UPDATE SET value = excluded.value",
        params![key, value],
    )?;
    Ok(())
}

pub fn setting_delete(conn: &Connection, key: &str) -> Result<()> {
    conn.execute("DELETE FROM settings WHERE key = ?1", [key])?;
    Ok(())
}

#[derive(Debug, Clone)]
pub struct StageRow {
    pub id: String,
    pub investigation_id: String,
    pub position: u32,
    pub query: String,
    pub mode: SearchMode,
    pub match_case: bool,
    pub scope_kind: ScopeKind,
    pub parent_stage_id: Option<String>,
    pub scope_document_ids: Vec<String>,
    pub scope_document_count: u32,
    pub timestamp: String,
    pub matched_document_ids: Vec<String>,
    pub matched_document_count: u32,
    pub matched_location_count: u32,
    pub total_occurrences: u32,
    pub removed_document_count: u32,
    pub format_breakdown: Vec<FormatCount>,
    pub library_index_revision: i64,
}

impl StageRow {
    pub fn record(&self) -> StageRecord {
        StageRecord {
            id: self.id.clone(),
            investigation_id: self.investigation_id.clone(),
            position: self.position,
            query: self.query.clone(),
            mode: self.mode,
            match_case: self.match_case,
            scope_kind: self.scope_kind,
            parent_stage_id: self.parent_stage_id.clone(),
            scope_previous_stage_id: self.parent_stage_id.clone(),
            scope_document_count: self.scope_document_count,
            timestamp: self.timestamp.clone(),
            matched_document_count: self.matched_document_count,
            matched_location_count: self.matched_location_count,
            total_occurrences: self.total_occurrences,
            removed_document_count: self.removed_document_count,
            format_breakdown: self.format_breakdown.clone(),
            library_index_revision: self.library_index_revision,
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct StageUndoSnapshot {
    pub id: String,
    pub investigation_id: String,
    pub position: u32,
    pub query: String,
    pub mode: SearchMode,
    pub match_case: bool,
    pub scope_kind: ScopeKind,
    #[serde(alias = "scope_previous_stage_id")]
    pub parent_stage_id: Option<String>,
    pub scope_document_ids_json: String,
    pub scope_document_count: u32,
    pub timestamp: String,
    pub matched_document_ids_json: String,
    pub matched_document_count: u32,
    pub matched_location_count: u32,
    pub total_occurrences: u32,
    pub removed_document_count: u32,
    pub format_breakdown_json: String,
    pub library_index_revision: i64,
}

fn stage_row_from_db(row: &rusqlite::Row<'_>) -> rusqlite::Result<StageRow> {
    let scope_json: String = row.get(6)?;
    let matched_json: String = row.get(9)?;
    let breakdown_json: String = row.get(14)?;
    let mode: String = row.get(4)?;
    let scope_kind: String = row.get(5)?;
    Ok(StageRow {
        id: row.get(0)?,
        investigation_id: row.get(1)?,
        position: row.get(2)?,
        query: row.get(3)?,
        mode: SearchMode::from_db(&mode),
        match_case: row.get::<_, i64>(7)? != 0,
        scope_kind: ScopeKind::from_db(&scope_kind),
        parent_stage_id: row.get(8)?,
        scope_document_ids: serde_json::from_str(&scope_json).unwrap_or_default(),
        scope_document_count: row.get(10)?,
        timestamp: row.get(11)?,
        matched_document_ids: serde_json::from_str(&matched_json).unwrap_or_default(),
        matched_document_count: row.get(12)?,
        matched_location_count: row.get(13)?,
        total_occurrences: row.get(15)?,
        removed_document_count: row.get(16)?,
        format_breakdown: serde_json::from_str(&breakdown_json).unwrap_or_default(),
        library_index_revision: row.get(17)?,
    })
}

const STAGE_COLUMNS: &str = "id, investigation_id, position, query, mode, scope_kind, \
    scope_document_ids_json, match_case, scope_previous_stage_id, matched_document_ids_json, \
    scope_document_count, timestamp, matched_document_count, matched_location_count, \
    format_breakdown_json, total_occurrences, removed_document_count, library_index_revision";

pub fn list_stages(conn: &Connection, investigation_id: &str) -> Result<Vec<StageRow>> {
    let mut statement = conn.prepare(&format!(
        "SELECT {STAGE_COLUMNS} FROM stages WHERE investigation_id = ?1 ORDER BY position ASC"
    ))?;
    let rows = statement
        .query_map([investigation_id], stage_row_from_db)?
        .collect::<rusqlite::Result<Vec<_>>>()?;
    Ok(rows)
}

pub fn get_stage(conn: &Connection, stage_id: &str) -> Result<StageRow> {
    conn.query_row(
        &format!("SELECT {STAGE_COLUMNS} FROM stages WHERE id = ?1"),
        [stage_id],
        stage_row_from_db,
    )
    .optional()?
    .ok_or(ClueDocsError::NotFound)
}

pub fn insert_stage(conn: &Connection, stage: &StageRow) -> Result<()> {
    conn.execute(
        "INSERT INTO stages (
            id, investigation_id, position, query, mode, match_case, scope_kind,
            scope_previous_stage_id, scope_document_ids_json, scope_document_count,
            timestamp, matched_document_ids_json, matched_document_count,
            matched_location_count, total_occurrences, removed_document_count,
            format_breakdown_json, library_index_revision
         ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13, ?14, ?15, ?16, ?17, ?18)",
        params![
            stage.id,
            stage.investigation_id,
            stage.position,
            stage.query,
            stage.mode.as_str(),
            if stage.match_case { 1 } else { 0 },
            stage.scope_kind.as_str(),
            stage.parent_stage_id,
            serde_json::to_string(&stage.scope_document_ids)?,
            stage.scope_document_count,
            stage.timestamp,
            serde_json::to_string(&stage.matched_document_ids)?,
            stage.matched_document_count,
            stage.matched_location_count,
            stage.total_occurrences,
            stage.removed_document_count,
            serde_json::to_string(&stage.format_breakdown)?,
            stage.library_index_revision,
        ],
    )?;
    Ok(())
}

fn snapshot_to_row(snapshot: &StageUndoSnapshot) -> Result<StageRow> {
    Ok(StageRow {
        id: snapshot.id.clone(),
        investigation_id: snapshot.investigation_id.clone(),
        position: snapshot.position,
        query: snapshot.query.clone(),
        mode: snapshot.mode,
        match_case: snapshot.match_case,
        scope_kind: snapshot.scope_kind,
        parent_stage_id: snapshot.parent_stage_id.clone(),
        scope_document_ids: serde_json::from_str(&snapshot.scope_document_ids_json)?,
        scope_document_count: snapshot.scope_document_count,
        timestamp: snapshot.timestamp.clone(),
        matched_document_ids: serde_json::from_str(&snapshot.matched_document_ids_json)?,
        matched_document_count: snapshot.matched_document_count,
        matched_location_count: snapshot.matched_location_count,
        total_occurrences: snapshot.total_occurrences,
        removed_document_count: snapshot.removed_document_count,
        format_breakdown: serde_json::from_str(&snapshot.format_breakdown_json)?,
        library_index_revision: snapshot.library_index_revision,
    })
}

fn row_to_snapshot(stage: &StageRow) -> Result<StageUndoSnapshot> {
    Ok(StageUndoSnapshot {
        id: stage.id.clone(),
        investigation_id: stage.investigation_id.clone(),
        position: stage.position,
        query: stage.query.clone(),
        mode: stage.mode,
        match_case: stage.match_case,
        scope_kind: stage.scope_kind,
        parent_stage_id: stage.parent_stage_id.clone(),
        scope_document_ids_json: serde_json::to_string(&stage.scope_document_ids)?,
        scope_document_count: stage.scope_document_count,
        timestamp: stage.timestamp.clone(),
        matched_document_ids_json: serde_json::to_string(&stage.matched_document_ids)?,
        matched_document_count: stage.matched_document_count,
        matched_location_count: stage.matched_location_count,
        total_occurrences: stage.total_occurrences,
        removed_document_count: stage.removed_document_count,
        format_breakdown_json: serde_json::to_string(&stage.format_breakdown)?,
        library_index_revision: stage.library_index_revision,
    })
}

pub fn push_undo_snapshot(conn: &Connection, investigation_id: &str, stages: &[StageRow]) -> Result<()> {
    if stages.is_empty() {
        return Ok(());
    }
    let snapshots: Vec<StageUndoSnapshot> =
        stages.iter().map(row_to_snapshot).collect::<Result<Vec<_>>>()?;
    conn.execute(
        "INSERT INTO undo_stack(investigation_id, before_json, created_at) VALUES (?1, ?2, ?3)",
        params![
            investigation_id,
            serde_json::to_string(&snapshots)?,
            now_iso()
        ],
    )?;
    // Keep the undo history bounded per investigation.
    conn.execute(
        "DELETE FROM undo_stack WHERE investigation_id = ?1 AND id NOT IN (
             SELECT id FROM undo_stack WHERE investigation_id = ?1 ORDER BY id DESC LIMIT 20
         )",
        [investigation_id],
    )?;
    Ok(())
}

pub fn undo_available(conn: &Connection, investigation_id: &str) -> Result<bool> {
    let count: i64 = conn.query_row(
        "SELECT COUNT(*) FROM undo_stack WHERE investigation_id = ?1",
        [investigation_id],
        |row| row.get(0),
    )?;
    Ok(count > 0)
}

pub fn pop_undo_snapshot(
    conn: &mut Connection,
    investigation_id: &str,
) -> Result<Vec<StageRow>> {
    let tx = conn.transaction()?;
    let row: Option<(i64, String)> = tx
        .query_row(
            "SELECT id, before_json FROM undo_stack WHERE investigation_id = ?1 ORDER BY id DESC LIMIT 1",
            [investigation_id],
            |row| Ok((row.get(0)?, row.get(1)?)),
        )
        .optional()?;
    let Some((undo_id, json)) = row else {
        return Err(ClueDocsError::message(
            "There's no earlier search edit to undo in this saved search.",
        ));
    };
    let snapshots: Vec<StageUndoSnapshot> = serde_json::from_str(&json)?;
    let rows: Vec<StageRow> = snapshots
        .iter()
        .map(snapshot_to_row)
        .collect::<Result<Vec<_>>>()?;
    tx.execute("DELETE FROM stages WHERE investigation_id = ?1", [investigation_id])?;
    for stage in &rows {
        insert_stage(&tx, stage)?;
    }
    tx.execute("DELETE FROM undo_stack WHERE id = ?1", [undo_id])?;
    tx.execute(
        "UPDATE investigations SET updated_at = ?1, refresh_note = NULL WHERE id = ?2",
        params![now_iso(), investigation_id],
    )?;
    tx.commit()?;
    Ok(rows)
}

pub fn clear_undo_history(conn: &Connection) -> Result<()> {
    conn.execute("DELETE FROM undo_stack", [])?;
    Ok(())
}

pub fn clear_undo_for_library(conn: &Connection, library_id: &str) -> Result<()> {
    conn.execute(
        "DELETE FROM undo_stack WHERE investigation_id IN (
             SELECT id FROM investigations WHERE library_id = ?1
         )",
        [library_id],
    )?;
    Ok(())
}

pub fn count_undo_rows(conn: &Connection) -> Result<i64> {
    Ok(conn.query_row("SELECT COUNT(*) FROM undo_stack", [], |row| row.get(0))?)
}

pub fn replace_stages(conn: &mut Connection, investigation_id: &str, stages: &[StageRow]) -> Result<()> {
    let tx = conn.transaction()?;
    replace_stages_tx(&tx, investigation_id, stages)?;
    tx.commit()?;
    Ok(())
}

pub fn replace_stages_tx(tx: &Transaction<'_>, investigation_id: &str, stages: &[StageRow]) -> Result<()> {
    tx.execute("DELETE FROM stages WHERE investigation_id = ?1", [investigation_id])?;
    for stage in stages {
        insert_stage(tx, stage)?;
    }
    Ok(())
}

pub fn clear_stages(conn: &mut Connection, investigation_id: &str) -> Result<()> {
    let tx = conn.transaction()?;
    tx.execute("DELETE FROM stages WHERE investigation_id = ?1", [investigation_id])?;
    tx.commit()?;
    Ok(())
}

pub fn insert_investigation(
    conn: &Connection,
    id: &str,
    library_id: &str,
    name: &str,
    timestamp: &str,
) -> Result<()> {
    conn.execute(
        "INSERT INTO investigations(id, library_id, name, created_at, updated_at) VALUES (?1, ?2, ?3, ?4, ?4)",
        params![id, library_id, name, timestamp],
    )?;
    Ok(())
}

pub fn rename_investigation(conn: &Connection, id: &str, name: &str) -> Result<()> {
    let changed = conn.execute(
        "UPDATE investigations SET name = ?1, updated_at = ?2 WHERE id = ?3",
        params![name, now_iso(), id],
    )?;
    if changed == 0 {
        return Err(ClueDocsError::NotFound);
    }
    Ok(())
}

pub fn delete_investigation(conn: &Connection, id: &str) -> Result<()> {
    conn.execute("DELETE FROM investigations WHERE id = ?1", [id])?;
    Ok(())
}

pub fn list_investigation_summaries(conn: &Connection) -> Result<Vec<InvestigationSummary>> {
    let mut statement = conn.prepare(
        "SELECT i.id, i.library_id, COALESCE(l.name, 'Deleted library'), i.name,
                (SELECT COUNT(*) FROM stages s WHERE s.investigation_id = i.id),
                i.created_at, i.updated_at
         FROM investigations i
         LEFT JOIN libraries l ON l.id = i.library_id
         WHERE EXISTS (SELECT 1 FROM stages s WHERE s.investigation_id = i.id)
         ORDER BY i.updated_at DESC, i.id DESC",
    )?;
    let rows = statement
        .query_map([], |row| {
            Ok(InvestigationSummary {
                id: row.get(0)?,
                library_id: row.get(1)?,
                library_name: row.get(2)?,
                name: row.get(3)?,
                search_count: row.get(4)?,
                created_at: row.get(5)?,
                updated_at: row.get(6)?,
            })
        })?
        .collect::<rusqlite::Result<Vec<_>>>()?;
    Ok(rows)
}

pub fn investigation_library_id(conn: &Connection, id: &str) -> Result<String> {
    conn.query_row(
        "SELECT library_id FROM investigations WHERE id = ?1",
        [id],
        |row| row.get(0),
    )
    .optional()?
    .ok_or(ClueDocsError::NotFound)
}

pub fn investigation_name(conn: &Connection, id: &str) -> Result<String> {
    conn.query_row("SELECT name FROM investigations WHERE id = ?1", [id], |row| {
        row.get(0)
    })
    .optional()?
    .ok_or(ClueDocsError::NotFound)
}

pub fn get_investigation_detail(conn: &Connection, id: &str) -> Result<InvestigationDetail> {
    let row = conn
        .query_row(
            "SELECT i.id, i.library_id, COALESCE(l.name, 'Deleted library'), i.name,
                    i.created_at, i.updated_at, i.refresh_note, i.active_stage_id
             FROM investigations i LEFT JOIN libraries l ON l.id = i.library_id
             WHERE i.id = ?1",
            [id],
            |row| {
                Ok((
                    row.get::<_, String>(0)?,
                    row.get::<_, String>(1)?,
                    row.get::<_, String>(2)?,
                    row.get::<_, String>(3)?,
                    row.get::<_, String>(4)?,
                    row.get::<_, String>(5)?,
                    row.get::<_, Option<String>>(6)?,
                    row.get::<_, Option<String>>(7)?,
                ))
            },
        )
        .optional()?
        .ok_or(ClueDocsError::NotFound)?;
    let stages = list_stages(conn, id)?;
    let records: Vec<StageRecord> = stages.iter().map(StageRow::record).collect();
    let active_stage_id = row
        .7
        .filter(|active| records.iter().any(|stage| &stage.id == active));
    Ok(InvestigationDetail {
        id: row.0,
        library_id: row.1,
        library_name: row.2,
        name: row.3,
        stages: records,
        active_stage_id,
        undo_available: undo_available(conn, id)?,
        refresh_note: row.6,
        created_at: row.4,
        updated_at: row.5,
    })
}

/// Remember which search node (or the root, when `stage_id` is None) is selected.
/// Selection is view state and deliberately does not reorder saved searches by
/// bumping `updated_at`.
pub fn set_investigation_active_stage(
    conn: &Connection,
    investigation_id: &str,
    stage_id: Option<&str>,
) -> Result<()> {
    if let Some(stage_id) = stage_id {
        let stage = get_stage(conn, stage_id)?;
        if stage.investigation_id != investigation_id {
            return Err(ClueDocsError::NotFound);
        }
    }
    let changed = conn.execute(
        "UPDATE investigations SET active_stage_id = ?1 WHERE id = ?2",
        params![stage_id, investigation_id],
    )?;
    if changed == 0 {
        return Err(ClueDocsError::NotFound);
    }
    Ok(())
}

#[derive(Debug, Clone)]
pub struct DocumentDbRow {
    pub id: String,
    pub library_id: String,
    pub source_id: String,
    pub path: String,
    pub path_key: String,
    pub relative_path: String,
    pub display_name: String,
    pub format: Option<Format>,
    pub extension: String,
    pub size_bytes: i64,
    pub modified_ns: i64,
    pub status: DocumentStatus,
    pub status_detail: Option<String>,
    pub page_count: Option<u32>,
    pub block_count: u32,
    pub text_chars: u32,
    pub extractor_version: i64,
    pub extracted_at: Option<String>,
    pub indexed_at: Option<String>,
    pub created_at: String,
    pub updated_at: String,
}

impl DocumentDbRow {
    pub fn to_summary(&self) -> DocumentSummary {
        DocumentSummary {
            id: self.id.clone(),
            library_id: self.library_id.clone(),
            source_id: self.source_id.clone(),
            path: self.path.clone(),
            relative_path: self.relative_path.clone(),
            display_name: self.display_name.clone(),
            format: self.format,
            extension: self.extension.clone(),
            size_bytes: self.size_bytes,
            modified_ns: self.modified_ns,
            modified_iso: modified_iso(self.modified_ns),
            status: self.status,
            status_detail: self.status_detail.clone(),
            page_count: self.page_count,
            block_count: self.block_count,
            text_chars: self.text_chars,
            extracted_at: self.extracted_at.clone(),
            indexed_at: self.indexed_at.clone(),
        }
    }
}

const DOC_COLUMNS: &str = "id, library_id, source_id, path, path_key, relative_path, display_name, \
    format, extension, size_bytes, modified_ns, status, status_detail, page_count, block_count, \
    text_chars, extractor_version, extracted_at, indexed_at, created_at, updated_at";

fn format_from_db(value: Option<String>) -> Option<Format> {
    match value.as_deref() {
        Some("pdf") => Some(Format::Pdf),
        Some("docx") => Some(Format::Docx),
        Some("txt") => Some(Format::Txt),
        Some("md") => Some(Format::Markdown),
        _ => None,
    }
}

pub fn doc_row_from_db(row: &rusqlite::Row<'_>) -> rusqlite::Result<DocumentDbRow> {
    let format: Option<String> = row.get(7)?;
    let status: String = row.get(11)?;
    Ok(DocumentDbRow {
        id: row.get(0)?,
        library_id: row.get(1)?,
        source_id: row.get(2)?,
        path: row.get(3)?,
        path_key: row.get(4)?,
        relative_path: row.get(5)?,
        display_name: row.get(6)?,
        format: format_from_db(format),
        extension: row.get(8)?,
        size_bytes: row.get(9)?,
        modified_ns: row.get(10)?,
        status: DocumentStatus::from_db(&status),
        status_detail: row.get(12)?,
        page_count: row.get(13)?,
        block_count: row.get(14)?,
        text_chars: row.get(15)?,
        extractor_version: row.get(16)?,
        extracted_at: row.get(17)?,
        indexed_at: row.get(18)?,
        created_at: row.get(19)?,
        updated_at: row.get(20)?,
    })
}

pub fn get_document(conn: &Connection, id: &str) -> Result<DocumentDbRow> {
    conn.query_row(
        &format!("SELECT {DOC_COLUMNS} FROM documents WHERE id = ?1"),
        [id],
        doc_row_from_db,
    )
    .optional()?
    .ok_or(ClueDocsError::NotFound)
}

pub fn get_document_by_path(conn: &Connection, library_id: &str, key: &str) -> Result<Option<DocumentDbRow>> {
    Ok(conn
        .query_row(
            &format!("SELECT {DOC_COLUMNS} FROM documents WHERE library_id = ?1 AND path_key = ?2"),
            params![library_id, key],
            doc_row_from_db,
        )
        .optional()?)
}

pub fn list_documents_for_source(conn: &Connection, source_id: &str) -> Result<Vec<DocumentDbRow>> {
    let mut statement = conn.prepare(&format!(
        "SELECT {DOC_COLUMNS} FROM documents WHERE source_id = ?1 ORDER BY relative_path COLLATE NOCASE"
    ))?;
    let rows = statement
        .query_map([source_id], doc_row_from_db)?
        .collect::<rusqlite::Result<Vec<_>>>()?;
    Ok(rows)
}

pub fn list_document_ids_by_status(conn: &Connection, library_id: &str, status: DocumentStatus) -> Result<Vec<String>> {
    let mut statement = conn.prepare(
        "SELECT id FROM documents WHERE library_id = ?1 AND status = ?2 ORDER BY relative_path COLLATE NOCASE",
    )?;
    let rows = statement
        .query_map(params![library_id, status.as_str()], |row| row.get(0))?
        .collect::<rusqlite::Result<Vec<_>>>()?;
    Ok(rows)
}

pub fn list_indexed_document_ids(conn: &Connection, library_id: &str) -> Result<Vec<String>> {
    list_document_ids_by_status(conn, library_id, DocumentStatus::Indexed)
}

pub fn list_non_searchable_documents(conn: &Connection, library_id: &str) -> Result<Vec<DocumentSummary>> {
    let mut statement = conn.prepare(&format!(
        "SELECT {DOC_COLUMNS} FROM documents
         WHERE library_id = ?1 AND status <> 'indexed'
         ORDER BY CASE status
             WHEN 'pending' THEN 0 WHEN 'changed' THEN 1 WHEN 'missing' THEN 2
             WHEN 'unavailable' THEN 3 WHEN 'no_text' THEN 4 WHEN 'encrypted' THEN 5
             WHEN 'corrupt' THEN 6 WHEN 'excluded' THEN 7 ELSE 8 END,
             relative_path COLLATE NOCASE"
    ))?;
    let rows = statement
        .query_map([library_id], doc_row_from_db)?
        .collect::<rusqlite::Result<Vec<_>>>()?;
    Ok(rows.iter().map(DocumentDbRow::to_summary).collect())
}

pub fn coverage_for_library(conn: &Connection, library_id: &str) -> Result<CoverageSummary> {
    let mut coverage = CoverageSummary::default();
    let mut statement = conn.prepare(
        "SELECT status, COUNT(*), COALESCE(SUM(block_count), 0), COALESCE(SUM(size_bytes), 0)
         FROM documents WHERE library_id = ?1 GROUP BY status",
    )?;
    let rows = statement.query_map([library_id], |row| {
        Ok((
            row.get::<_, String>(0)?,
            row.get::<_, u32>(1)?,
            row.get::<_, u32>(2)?,
            row.get::<_, i64>(3)?,
        ))
    })?;
    for row in rows {
        let (status, count, blocks, bytes) = row?;
        coverage.total_documents = coverage.total_documents.saturating_add(count);
        coverage.total_bytes = coverage.total_bytes.saturating_add(bytes);
        match DocumentStatus::from_db(&status) {
            DocumentStatus::Indexed => {
                coverage.searchable = coverage.searchable.saturating_add(count);
                coverage.total_locations = coverage.total_locations.saturating_add(blocks);
            }
            DocumentStatus::NoText => coverage.no_text = coverage.no_text.saturating_add(count),
            DocumentStatus::Encrypted => coverage.encrypted = coverage.encrypted.saturating_add(count),
            DocumentStatus::Corrupt => coverage.corrupt = coverage.corrupt.saturating_add(count),
            DocumentStatus::Unsupported => coverage.unsupported = coverage.unsupported.saturating_add(count),
            DocumentStatus::Excluded => coverage.excluded = coverage.excluded.saturating_add(count),
            DocumentStatus::Unavailable => coverage.unavailable = coverage.unavailable.saturating_add(count),
            DocumentStatus::Pending => coverage.pending = coverage.pending.saturating_add(count),
            DocumentStatus::Changed => coverage.changed = coverage.changed.saturating_add(count),
            DocumentStatus::Missing => coverage.missing = coverage.missing.saturating_add(count),
        }
    }
    Ok(coverage)
}

pub fn get_library_summary(conn: &Connection, library_id: &str) -> Result<LibrarySummary> {
    let base = conn
        .query_row(
            "SELECT id, name, created_at, updated_at, index_revision FROM libraries WHERE id = ?1",
            [library_id],
            |row| {
                Ok((
                    row.get::<_, String>(0)?,
                    row.get::<_, String>(1)?,
                    row.get::<_, String>(2)?,
                    row.get::<_, String>(3)?,
                    row.get::<_, i64>(4)?,
                ))
            },
        )
        .optional()?
        .ok_or(ClueDocsError::NotFound)?;
    let source_count: u32 = conn.query_row(
        "SELECT COUNT(*) FROM sources WHERE library_id = ?1",
        [library_id],
        |row| row.get(0),
    )?;
    let last_indexed_at: Option<String> = conn.query_row(
        "SELECT MAX(indexed_at) FROM documents WHERE library_id = ?1 AND status = 'indexed'",
        [library_id],
        |row| row.get(0),
    )?;
    let coverage = coverage_for_library(conn, library_id)?;
    Ok(LibrarySummary {
        id: base.0,
        name: base.1,
        created_at: base.2,
        updated_at: base.3,
        index_revision: base.4,
        source_count,
        last_indexed_at,
        coverage,
    })
}

pub fn list_libraries(conn: &Connection) -> Result<Vec<LibrarySummary>> {
    let mut statement = conn.prepare("SELECT id FROM libraries ORDER BY updated_at DESC, name COLLATE NOCASE")?;
    let ids: Vec<String> = statement
        .query_map([], |row| row.get(0))?
        .collect::<rusqlite::Result<Vec<_>>>()?;
    ids.into_iter().map(|id| get_library_summary(conn, &id)).collect()
}

pub fn source_from_row(row: &rusqlite::Row<'_>) -> rusqlite::Result<Source> {
    let kind: String = row.get(2)?;
    let status: String = row.get(8)?;
    Ok(Source {
        id: row.get(0)?,
        library_id: row.get(1)?,
        kind: SourceKind::from_db(&kind),
        path: row.get(3)?,
        display_name: row.get(4)?,
        include_subfolders: row.get::<_, i64>(5)? != 0,
        is_network: row.get::<_, i64>(6)? != 0,
        last_status: SourceStatus::from_db(&status),
        last_checked_at: row.get(7)?,
        last_error: row.get(9)?,
        created_at: row.get(10)?,
    })
}

const SOURCE_COLUMNS: &str = "id, library_id, kind, path, display_name, include_subfolders, \
    is_network, last_checked_at, last_status, last_error, created_at";

pub fn list_sources(conn: &Connection, library_id: &str) -> Result<Vec<Source>> {
    let mut statement = conn.prepare(&format!(
        "SELECT {SOURCE_COLUMNS} FROM sources WHERE library_id = ?1 ORDER BY created_at ASC, display_name COLLATE NOCASE"
    ))?;
    let rows = statement
        .query_map([library_id], source_from_row)?
        .collect::<rusqlite::Result<Vec<_>>>()?;
    Ok(rows)
}

pub fn get_source(conn: &Connection, source_id: &str) -> Result<Source> {
    conn.query_row(
        &format!("SELECT {SOURCE_COLUMNS} FROM sources WHERE id = ?1"),
        [source_id],
        source_from_row,
    )
    .optional()?
    .ok_or(ClueDocsError::NotFound)
}

pub fn get_library_detail(conn: &Connection, library_id: &str) -> Result<LibraryDetail> {
    let library = get_library_summary(conn, library_id)?;
    let sources = list_sources(conn, library_id)?;
    let coverage = library.coverage.clone();
    Ok(LibraryDetail {
        library,
        sources,
        coverage,
    })
}

pub struct StoredBlock {
    pub locator: Locator,
    pub locator_label: String,
    pub heading: Option<String>,
    pub raw_text: String,
    pub normalized_text: String,
    pub char_count: u32,
}

pub fn insert_blocks_tx(tx: &Transaction<'_>, document_id: &str, blocks: &[StoredBlock]) -> Result<()> {
    let mut statement = tx.prepare(
        "INSERT INTO blocks(
            document_id, ordinal, locator_kind, locator_json, locator_label,
            page_number, paragraph_number, table_number, row_number, cell_number,
            start_line, end_line, heading, raw_text, normalized_text, char_count
         ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13, ?14, ?15, ?16)",
    )?;
    for (index, block) in blocks.iter().enumerate() {
        let (page, paragraph, table, row, cell, start_line, end_line) = match block.locator {
            Locator::PdfPage { page } => (Some(page), None, None, None, None, None, None),
            Locator::DocxParagraph { paragraph } => (None, Some(paragraph), None, None, None, None, None),
            Locator::DocxTableCell { table, row, cell } => {
                (None, None, Some(table), Some(row), Some(cell), None, None)
            }
            Locator::TextLines {
                start_line,
                end_line,
            } => (None, None, None, None, None, Some(start_line), Some(end_line)),
        };
        statement.execute(params![
            document_id,
            (index + 1) as u32,
            block.locator.kind_name(),
            serde_json::to_string(&block.locator)?,
            block.locator_label,
            page,
            paragraph,
            table,
            row,
            cell,
            start_line,
            end_line,
            block.heading,
            block.raw_text,
            block.normalized_text,
            block.char_count,
        ])?;
    }
    Ok(())
}

pub fn replace_document_blocks(
    conn: &mut Connection,
    document_id: &str,
    blocks: &[StoredBlock],
) -> Result<()> {
    let tx = conn.transaction()?;
    tx.execute("DELETE FROM blocks WHERE document_id = ?1", [document_id])?;
    insert_blocks_tx(&tx, document_id, blocks)?;
    tx.commit()?;
    Ok(())
}

pub fn delete_blocks(conn: &Connection, document_id: &str) -> Result<()> {
    conn.execute("DELETE FROM blocks WHERE document_id = ?1", [document_id])?;
    Ok(())
}

#[derive(Debug, Clone)]
pub struct HitBlockRow {
    pub block_id: i64,
    pub document_id: String,
    pub ordinal: u32,
    pub locator: Locator,
    pub locator_label: String,
    pub heading: Option<String>,
    pub raw_text: String,
    pub normalized_text: String,
}

pub fn get_block_preview(conn: &Connection, block_id: i64) -> Result<BlockPreview> {
    let row = conn
        .query_row(
            "SELECT b.id, b.document_id, b.ordinal, b.locator_json, b.locator_label,
                    b.heading, b.raw_text
             FROM blocks b WHERE b.id = ?1",
            [block_id],
            |row| {
                Ok((
                    row.get::<_, i64>(0)?,
                    row.get::<_, String>(1)?,
                    row.get::<_, u32>(2)?,
                    row.get::<_, String>(3)?,
                    row.get::<_, String>(4)?,
                    row.get::<_, Option<String>>(5)?,
                    row.get::<_, String>(6)?,
                ))
            },
        )
        .optional()?
        .ok_or(ClueDocsError::NotFound)?;
    let locator: Locator = serde_json::from_str(&row.3)?;
    let document = get_document(conn, &row.1)?;
    Ok(BlockPreview {
        block_id: row.0,
        document_id: row.1,
        ordinal: row.2,
        locator,
        locator_label: row.4,
        heading: row.5,
        raw_text: row.6,
        document: document.to_summary(),
    })
}

pub fn get_document_summary(conn: &Connection, id: &str) -> Result<DocumentSummary> {
    Ok(get_document(conn, id)?.to_summary())
}

pub fn load_document_summaries(conn: &Connection, ids: &[String]) -> Result<HashMap<String, DocumentSummary>> {
    let mut out = HashMap::new();
    for id in ids {
        if let Ok(doc) = get_document(conn, id) {
            out.insert(id.clone(), doc.to_summary());
        }
    }
    Ok(out)
}
