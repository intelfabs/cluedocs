//! Pure combined-scope resolver.
//!
//! The resolver takes a `&Connection`, never opens files, and assumes its
//! caller owns a transaction when a consistent snapshot is required. It
//! returns everything needed for a search or a coverage read from one
//! snapshot. It also owns the shared document-state digest used by the
//! migration backfill (see the bottom of this module for the canonical
//! hash encoding).

use std::cmp::Ordering;
use std::collections::{BTreeMap, HashMap};

use rusqlite::{Connection, OptionalExtension};
use sha2::{Digest, Sha256};

use crate::error::{ClueDocsError, Result};
use crate::model::*;
use crate::store::{doc_row_from_db, DocumentDbRow, StageRow, DOC_COLUMNS};

/// Domain separator so a digest can never be confused with another SHA-256 use.
pub const DOCUMENT_STATE_DIGEST_DOMAIN: &[u8] = b"cluedocs.scope-document-state.v1\0";

/// The identity used to group owner rows. A physical group and a path
/// fallback group never compare equal, even when their strings match.
#[derive(Debug, Clone, PartialEq, Eq, PartialOrd, Ord, Hash)]
pub enum DocumentIdentity {
    Physical(String),
    ResolvedPath(String),
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ScopeSnapshot {
    pub owner_kind: OwnerKind,
    pub member_library_ids: Vec<String>,
    pub member_index_revisions: Vec<i64>,
    pub document_state_digest: String,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ScopeMember {
    pub library_id: String,
    pub index_revision: i64,
}

#[derive(Debug, Clone)]
pub struct ResolvedDocumentGroup {
    pub identity: DocumentIdentity,
    /// Sorted by `(library_id, id)`.
    pub owners: Vec<DocumentDbRow>,
    /// Distinct, sorted owner library IDs.
    pub owner_library_ids: Vec<String>,
    /// Coverage representative (latest indexed row when any owner is indexed,
    /// otherwise the row with the selected combined status and the smallest
    /// `(library_id, id)`).
    pub representative: DocumentDbRow,
    pub search_representative_id: Option<String>,
    /// Selected coverage status.
    pub status: DocumentStatus,
    pub version_mismatch: bool,
}

#[derive(Debug, Clone)]
pub struct SearchRepresentative {
    pub document: DocumentDbRow,
    pub owner_library_ids: Vec<String>,
    pub version_mismatch: bool,
    pub identity_fallback: bool,
}

#[derive(Debug, Clone)]
pub struct ResolvedScope {
    pub owner_kind: OwnerKind,
    pub owner_library_id: Option<String>,
    pub members: Vec<ScopeMember>,
    pub snapshot: ScopeSnapshot,
    /// One group per document identity.
    pub groups: Vec<ResolvedDocumentGroup>,
    /// Indexed representatives in combined root candidate order.
    pub search_representatives: Vec<SearchRepresentative>,
    /// Representative info keyed by the representative document ID.
    pub representative_info: HashMap<String, SearchRepresentative>,
}

/// The indexed version tuple. `indexed_at`, library revision, source ID and
/// display metadata deliberately do not define a version.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct IndexedVersion {
    pub extractor_version: i64,
    pub format: Option<Format>,
    pub size_bytes: i64,
    pub modified_ns: i64,
    pub block_count: u32,
    pub text_chars: u32,
}

fn hash_bytes(hasher: &mut Sha256, bytes: &[u8]) {
    hasher.update((bytes.len() as u64).to_le_bytes());
    hasher.update(bytes);
}

fn hash_opt_str(hasher: &mut Sha256, value: Option<&str>) {
    match value {
        Some(text) => {
            hasher.update([1u8]);
            hash_bytes(hasher, text.as_bytes());
        }
        None => hasher.update([0u8]),
    }
}

fn hash_i64(hasher: &mut Sha256, value: i64) {
    hasher.update(value.to_le_bytes());
}

fn hash_document(hasher: &mut Sha256, doc: &DocumentDbRow) {
    hash_bytes(hasher, doc.library_id.as_bytes());
    hash_bytes(hasher, doc.id.as_bytes());
    hash_bytes(hasher, doc.path_key.as_bytes());
    hash_opt_str(hasher, doc.physical_file_key.as_deref());
    hash_bytes(hasher, doc.status.as_str().as_bytes());
    hash_opt_str(hasher, doc.format.map(Format::as_str));
    hash_bytes(hasher, doc.extension.as_bytes());
    hash_i64(hasher, doc.size_bytes);
    hash_i64(hasher, doc.modified_ns);
    hash_i64(hasher, doc.extractor_version);
    hash_i64(hasher, doc.block_count as i64);
    hash_i64(hasher, doc.text_chars as i64);
    hash_opt_str(hasher, doc.indexed_at.as_deref());
    hash_bytes(hasher, doc.relative_path.as_bytes());
    hash_bytes(hasher, doc.display_name.as_bytes());
}

fn hex_lower(bytes: &[u8]) -> String {
    use std::fmt::Write as _;
    let mut out = String::with_capacity(bytes.len() * 2);
    for byte in bytes {
        let _ = write!(&mut out, "{byte:02x}");
    }
    out
}

/// Canonical sorted, deduplicated member list.
pub fn normalized_member_ids(member_ids: &[String]) -> Vec<String> {
    let mut members = member_ids.to_vec();
    members.sort();
    members.dedup();
    members
}

/// Digest of the supplied member libraries and their document rows. Rows are
/// ordered by `(library_id, id)` regardless of the caller's input order.
pub fn document_state_digest_for_documents(
    member_ids: &[String],
    documents: &[DocumentDbRow],
) -> String {
    let members = normalized_member_ids(member_ids);
    let mut docs: Vec<&DocumentDbRow> = documents.iter().collect();
    docs.sort_by(|left, right| {
        (left.library_id.as_str(), left.id.as_str())
            .cmp(&(right.library_id.as_str(), right.id.as_str()))
    });
    let mut hasher = Sha256::new();
    hasher.update(DOCUMENT_STATE_DIGEST_DOMAIN);
    for member in &members {
        hash_bytes(&mut hasher, member.as_bytes());
    }
    for doc in docs {
        hash_document(&mut hasher, doc);
    }
    hex_lower(&hasher.finalize())
}

/// SHA-256 hex digest over the documents of `member_ids`, ordered by
/// `(library_id, id)` inside one read snapshot.
pub fn document_state_digest(conn: &Connection, member_ids: &[String]) -> Result<String> {
    let members = normalized_member_ids(member_ids);
    let mut documents: Vec<DocumentDbRow> = Vec::new();
    if !members.is_empty() {
        let placeholders = vec!["?"; members.len()].join(",");
        let sql = format!(
            "SELECT {DOC_COLUMNS} FROM documents
             WHERE library_id IN ({placeholders})
             ORDER BY library_id ASC, id ASC"
        );
        let mut statement = conn.prepare(&sql)?;
        let rows = statement.query_map(
            rusqlite::params_from_iter(members.iter().map(String::as_str)),
            doc_row_from_db,
        )?;
        for row in rows {
            documents.push(row?);
        }
    }
    Ok(document_state_digest_for_documents(&members, &documents))
}

/// Current member libraries for an owner. Member IDs always come from the
/// `libraries` table, never from the request, source rows, or documents.
pub fn load_scope_members(
    conn: &Connection,
    owner_kind: OwnerKind,
    owner_library_id: Option<&str>,
) -> Result<Vec<ScopeMember>> {
    match owner_kind {
        OwnerKind::Library => {
            let Some(library_id) = owner_library_id.filter(|id| !id.is_empty()) else {
                return Err(ClueDocsError::InvalidQuery(
                    "A single-library scope needs a library ID.".into(),
                ));
            };
            let revision: Option<i64> = conn
                .query_row(
                    "SELECT index_revision FROM libraries WHERE id = ?1",
                    [library_id],
                    |row| row.get(0),
                )
                .optional()?;
            match revision {
                Some(index_revision) => Ok(vec![ScopeMember {
                    library_id: library_id.to_string(),
                    index_revision,
                }]),
                None => Err(ClueDocsError::InvalidQuery(
                    "That library no longer exists.".into(),
                )),
            }
        }
        OwnerKind::AllLibraries => {
            if owner_library_id.is_some() {
                return Err(ClueDocsError::InvalidQuery(
                    "An All libraries scope has no single owner library.".into(),
                ));
            }
            let mut statement =
                conn.prepare("SELECT id, index_revision FROM libraries ORDER BY id ASC")?;
            let rows = statement.query_map([], |row| {
                Ok(ScopeMember {
                    library_id: row.get(0)?,
                    index_revision: row.get(1)?,
                })
            })?;
            let mut members = rows.collect::<rusqlite::Result<Vec<_>>>()?;
            members.sort_by(|left, right| left.library_id.cmp(&right.library_id));
            Ok(members)
        }
    }
}

/// Every document row (including non-indexed statuses) of the supplied member
/// libraries, ordered by `(library_id, id)`.
pub fn load_scope_documents(
    conn: &Connection,
    member_ids: &[String],
) -> Result<Vec<DocumentDbRow>> {
    let members = normalized_member_ids(member_ids);
    if members.is_empty() {
        return Ok(Vec::new());
    }
    let placeholders = vec!["?"; members.len()].join(",");
    let sql = format!(
        "SELECT {DOC_COLUMNS} FROM documents
         WHERE library_id IN ({placeholders})
         ORDER BY library_id ASC, id ASC"
    );
    let mut statement = conn.prepare(&sql)?;
    let rows = statement.query_map(
        rusqlite::params_from_iter(members.iter().map(String::as_str)),
        doc_row_from_db,
    )?;
    let mut documents: Vec<DocumentDbRow> = Vec::new();
    for row in rows {
        documents.push(row?);
    }
    documents.sort_by(|left, right| {
        (left.library_id.as_str(), left.id.as_str())
            .cmp(&(right.library_id.as_str(), right.id.as_str()))
    });
    Ok(documents)
}

/// Stored physical key when present and non-empty, otherwise the stored path
/// key. The variant is part of the identity: the two never cross-merge.
pub fn document_identity(doc: &DocumentDbRow) -> DocumentIdentity {
    match doc.physical_file_key.as_deref() {
        Some(key) if !key.is_empty() => DocumentIdentity::Physical(key.to_owned()),
        _ => DocumentIdentity::ResolvedPath(doc.path_key.clone()),
    }
}

fn group_documents(
    documents: Vec<DocumentDbRow>,
) -> BTreeMap<DocumentIdentity, Vec<DocumentDbRow>> {
    let mut grouped: BTreeMap<DocumentIdentity, Vec<DocumentDbRow>> = BTreeMap::new();
    for doc in documents {
        grouped.entry(document_identity(&doc)).or_default().push(doc);
    }
    for owners in grouped.values_mut() {
        owners.sort_by(|left, right| {
            (left.library_id.as_str(), left.id.as_str())
                .cmp(&(right.library_id.as_str(), right.id.as_str()))
        });
    }
    grouped
}

/// Search representative order: latest `indexed_at` first (a missing
/// timestamp sorts last), then library ID ascending, then document ID
/// ascending.
pub fn compare_search_representatives(left: &DocumentDbRow, right: &DocumentDbRow) -> Ordering {
    let left_at = left.indexed_at.as_deref().filter(|value| !value.is_empty());
    let right_at = right.indexed_at.as_deref().filter(|value| !value.is_empty());
    let time_order = match (left_at, right_at) {
        (Some(a), Some(b)) => b.cmp(a),
        (Some(_), None) => Ordering::Less,
        (None, Some(_)) => Ordering::Greater,
        (None, None) => Ordering::Equal,
    };
    time_order
        .then_with(|| left.library_id.cmp(&right.library_id))
        .then_with(|| left.id.cmp(&right.id))
}

/// Combined root candidate order supplied to the temp scope: lowercased
/// relative path, binary relative path, library ID, document ID. It does not
/// replace `compute_stage`'s block query or final result comparator.
pub fn compare_root_candidates(left: &SearchRepresentative, right: &SearchRepresentative) -> Ordering {
    let left_path = &left.document.relative_path;
    let right_path = &right.document.relative_path;
    left_path
        .to_lowercase()
        .cmp(&right_path.to_lowercase())
        .then_with(|| left_path.cmp(right_path))
        .then_with(|| left.document.library_id.cmp(&right.document.library_id))
        .then_with(|| left.document.id.cmp(&right.document.id))
}

/// The indexed version tuple used for mismatch detection.
pub fn indexed_version(doc: &DocumentDbRow) -> IndexedVersion {
    IndexedVersion {
        extractor_version: doc.extractor_version,
        format: doc.format,
        size_bytes: doc.size_bytes,
        modified_ns: doc.modified_ns,
        block_count: doc.block_count,
        text_chars: doc.text_chars,
    }
}

/// Selected coverage status: indexed wins; otherwise pending beats changed;
/// otherwise the first present issue in this explicit order:
/// missing, unavailable, no_text, encrypted, corrupt, excluded, unsupported.
pub fn combined_status(statuses: &[DocumentStatus]) -> Option<DocumentStatus> {
    if statuses.is_empty() {
        return None;
    }
    if statuses.contains(&DocumentStatus::Indexed) {
        return Some(DocumentStatus::Indexed);
    }
    if statuses.contains(&DocumentStatus::Pending) {
        return Some(DocumentStatus::Pending);
    }
    if statuses.contains(&DocumentStatus::Changed) {
        return Some(DocumentStatus::Changed);
    }
    for issue in [
        DocumentStatus::Missing,
        DocumentStatus::Unavailable,
        DocumentStatus::NoText,
        DocumentStatus::Encrypted,
        DocumentStatus::Corrupt,
        DocumentStatus::Excluded,
        DocumentStatus::Unsupported,
    ] {
        if statuses.contains(&issue) {
            return Some(issue);
        }
    }
    statuses.first().copied()
}

fn resolve_scope_with_members(
    conn: &Connection,
    owner_kind: OwnerKind,
    owner_library_id: Option<&str>,
    members: Vec<ScopeMember>,
) -> Result<ResolvedScope> {
    let member_ids: Vec<String> = members.iter().map(|member| member.library_id.clone()).collect();
    let documents = load_scope_documents(conn, &member_ids)?;
    let snapshot = ScopeSnapshot {
        owner_kind,
        member_library_ids: member_ids.clone(),
        member_index_revisions: members.iter().map(|member| member.index_revision).collect(),
        document_state_digest: document_state_digest_for_documents(&member_ids, &documents),
    };

    let mut groups: Vec<ResolvedDocumentGroup> = Vec::new();
    let mut search_representatives: Vec<SearchRepresentative> = Vec::new();
    let mut representative_info: HashMap<String, SearchRepresentative> = HashMap::new();

    for (identity, owners) in group_documents(documents) {
        let mut owner_library_ids: Vec<String> = Vec::new();
        for owner in &owners {
            if owner_library_ids.last().map(String::as_str) != Some(owner.library_id.as_str()) {
                owner_library_ids.push(owner.library_id.clone());
            }
        }

        let mut indexed: Vec<&DocumentDbRow> = owners
            .iter()
            .filter(|doc| doc.status == DocumentStatus::Indexed)
            .collect();
        indexed.sort_by(|left, right| compare_search_representatives(left, right));
        let search_rep = indexed.first().copied();
        let version_mismatch = match indexed.first() {
            Some(first) => {
                let first_version = indexed_version(first);
                indexed
                    .iter()
                    .skip(1)
                    .any(|doc| indexed_version(doc) != first_version)
            }
            None => false,
        };
        let statuses: Vec<DocumentStatus> = owners.iter().map(|doc| doc.status).collect();
        let status = combined_status(&statuses).unwrap_or(owners[0].status);
        let representative = match search_rep {
            Some(doc) => doc.clone(),
            None => owners
                .iter()
                .find(|doc| doc.status == status)
                .cloned()
                .unwrap_or_else(|| owners[0].clone()),
        };
        let search_representative_id = search_rep.map(|doc| doc.id.clone());
        let identity_fallback = matches!(identity, DocumentIdentity::ResolvedPath(_));
        if let Some(rep_doc) = search_rep {
            let info = SearchRepresentative {
                document: rep_doc.clone(),
                owner_library_ids: owner_library_ids.clone(),
                version_mismatch,
                identity_fallback,
            };
            representative_info.insert(rep_doc.id.clone(), info.clone());
            search_representatives.push(info);
        }

        groups.push(ResolvedDocumentGroup {
            identity,
            owners,
            owner_library_ids,
            representative,
            search_representative_id,
            status,
            version_mismatch,
        });
    }
    search_representatives.sort_by(compare_root_candidates);

    Ok(ResolvedScope {
        owner_kind,
        owner_library_id: owner_library_id.map(str::to_string),
        members,
        snapshot,
        groups,
        search_representatives,
        representative_info,
    })
}

/// Resolve the current scope. Reads only; no file opens, no writes.
pub fn resolve_scope(
    conn: &Connection,
    owner_kind: OwnerKind,
    owner_library_id: Option<&str>,
) -> Result<ResolvedScope> {
    let members = load_scope_members(conn, owner_kind, owner_library_id)?;
    resolve_scope_with_members(conn, owner_kind, owner_library_id, members)
}

/// Whether a stage's stored snapshot is exactly the supplied snapshot. All
/// three parts must match: sorted member IDs, parallel revisions, digest.
pub fn scope_snapshot_matches(stage: &StageRow, snapshot: &ScopeSnapshot) -> bool {
    let Ok(ids) = serde_json::from_str::<Vec<String>>(&stage.scope_member_ids_json) else {
        return false;
    };
    let Ok(revisions) = serde_json::from_str::<Vec<i64>>(&stage.scope_member_revisions_json)
    else {
        return false;
    };
    ids == snapshot.member_library_ids
        && revisions == snapshot.member_index_revisions
        && !stage.scope_document_state_digest.is_empty()
        && stage.scope_document_state_digest == snapshot.document_state_digest
}

/// Whether the owner can currently be searched: a library must exist; an
/// All-libraries scope needs at least two real member libraries.
pub fn scope_supports_search(
    conn: &Connection,
    owner_kind: OwnerKind,
    owner_library_id: Option<&str>,
) -> Result<bool> {
    match owner_kind {
        OwnerKind::Library => {
            let Some(library_id) = owner_library_id.filter(|id| !id.is_empty()) else {
                return Ok(false);
            };
            let exists: Option<i64> = conn
                .query_row(
                    "SELECT 1 FROM libraries WHERE id = ?1",
                    [library_id],
                    |row| row.get(0),
                )
                .optional()?;
            Ok(exists.is_some())
        }
        OwnerKind::AllLibraries => {
            if owner_library_id.is_some() {
                return Ok(false);
            }
            let count: i64 = conn.query_row("SELECT COUNT(*) FROM libraries", [], |row| row.get(0))?;
            Ok(count >= 2)
        }
    }
}

fn count_status(coverage: &mut CoverageSummary, status: DocumentStatus) {
    match status {
        DocumentStatus::Indexed => {
            coverage.searchable = coverage.searchable.saturating_add(1);
        }
        DocumentStatus::NoText => coverage.no_text = coverage.no_text.saturating_add(1),
        DocumentStatus::Encrypted => coverage.encrypted = coverage.encrypted.saturating_add(1),
        DocumentStatus::Corrupt => coverage.corrupt = coverage.corrupt.saturating_add(1),
        DocumentStatus::Unsupported => coverage.unsupported = coverage.unsupported.saturating_add(1),
        DocumentStatus::Excluded => coverage.excluded = coverage.excluded.saturating_add(1),
        DocumentStatus::Unavailable => coverage.unavailable = coverage.unavailable.saturating_add(1),
        DocumentStatus::Pending => coverage.pending = coverage.pending.saturating_add(1),
        DocumentStatus::Changed => coverage.changed = coverage.changed.saturating_add(1),
        DocumentStatus::Missing => coverage.missing = coverage.missing.saturating_add(1),
    }
}

/// Combined coverage derived from the same resolved groups as search
/// eligibility. Bytes and indexed locations are counted once per group.
pub fn combined_overview(conn: &Connection, member_ids: &[String]) -> Result<CombinedOverview> {
    let wanted = normalized_member_ids(member_ids);
    let current = load_scope_members(conn, OwnerKind::AllLibraries, None)?;
    // Members always come from current library rows.
    let members: Vec<ScopeMember> = current
        .into_iter()
        .filter(|member| wanted.binary_search(&member.library_id).is_ok())
        .collect();
    let ids: Vec<String> = members.iter().map(|member| member.library_id.clone()).collect();
    let resolved = resolve_scope_with_members(conn, OwnerKind::AllLibraries, None, members)?;

    let mut coverage = CoverageSummary::default();
    let mut path_fallback_documents = 0u32;
    let mut mixed_statuses: Vec<CombinedDocumentStatus> = Vec::new();
    for group in &resolved.groups {
        coverage.total_documents = coverage.total_documents.saturating_add(1);
        coverage.total_bytes = coverage
            .total_bytes
            .saturating_add(group.representative.size_bytes);
        count_status(&mut coverage, group.status);
        if group.status == DocumentStatus::Indexed {
            coverage.total_locations = coverage
                .total_locations
                .saturating_add(group.representative.block_count);
        }
        if matches!(group.identity, DocumentIdentity::ResolvedPath(_)) {
            path_fallback_documents = path_fallback_documents.saturating_add(1);
        }
        let distinct_statuses: Vec<DocumentStatus> = {
            let mut seen = Vec::new();
            for owner in &group.owners {
                if !seen.contains(&owner.status) {
                    seen.push(owner.status);
                }
            }
            seen
        };
        let is_mixed = distinct_statuses.len() > 1
            || (group.status == DocumentStatus::Indexed && group.version_mismatch);
        if is_mixed {
            mixed_statuses.push(CombinedDocumentStatus {
                representative_document_id: group.representative.id.clone(),
                display_name: group.representative.display_name.clone(),
                relative_path: group.representative.relative_path.clone(),
                status: group.status,
                version_mismatch: group.version_mismatch,
                owners: group
                    .owners
                    .iter()
                    .map(|owner| CombinedOwnerStatus {
                        library_id: owner.library_id.clone(),
                        document_id: owner.id.clone(),
                        status: owner.status,
                    })
                    .collect(),
            });
        }
    }
    mixed_statuses.sort_by(|left, right| {
        left.relative_path
            .to_lowercase()
            .cmp(&right.relative_path.to_lowercase())
            .then_with(|| left.relative_path.cmp(&right.relative_path))
            .then_with(|| left.representative_document_id.cmp(&right.representative_document_id))
    });

    let (source_registrations, distinct_source_paths) = if ids.is_empty() {
        (0u32, 0u32)
    } else {
        let placeholders = vec!["?"; ids.len()].join(",");
        let registrations: i64 = conn.query_row(
            &format!("SELECT COUNT(*) FROM sources WHERE library_id IN ({placeholders})"),
            rusqlite::params_from_iter(ids.iter().map(String::as_str)),
            |row| row.get(0),
        )?;
        let distinct: i64 = conn.query_row(
            &format!(
                "SELECT COUNT(DISTINCT path_key) FROM sources WHERE library_id IN ({placeholders})"
            ),
            rusqlite::params_from_iter(ids.iter().map(String::as_str)),
            |row| row.get(0),
        )?;
        (
            u32::try_from(registrations).unwrap_or(u32::MAX),
            u32::try_from(distinct).unwrap_or(u32::MAX),
        )
    };

    Ok(CombinedOverview {
        member_library_ids: ids.clone(),
        library_count: u32::try_from(ids.len()).unwrap_or(u32::MAX),
        searchable_documents: coverage.searchable,
        source_registrations,
        distinct_source_paths,
        path_fallback_documents,
        coverage,
        mixed_statuses,
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::model::DocumentStatus;

    fn doc(
        library_id: &str,
        id: &str,
        physical: Option<&str>,
        status: DocumentStatus,
    ) -> DocumentDbRow {
        DocumentDbRow {
            id: id.to_string(),
            library_id: library_id.to_string(),
            source_id: "source-1".to_string(),
            path: format!("C:\\data\\{id}.txt"),
            path_key: format!("c:\\data\\{id}.txt"),
            relative_path: format!("{id}.txt"),
            display_name: format!("{id}.txt"),
            format: Some(Format::Txt),
            extension: "txt".to_string(),
            size_bytes: 12,
            modified_ns: 1_700_000_000_000_000_000,
            status,
            status_detail: None,
            page_count: None,
            block_count: 1,
            text_chars: 10,
            extractor_version: 1,
            extracted_at: Some("2026-01-02T03:04:05.000Z".to_string()),
            indexed_at: Some("2026-01-02T03:04:05.000Z".to_string()),
            created_at: "2026-01-02T03:04:05.000Z".to_string(),
            updated_at: "2026-01-02T03:04:05.000Z".to_string(),
            physical_file_key: physical.map(str::to_string),
        }
    }

    #[test]
    fn document_state_digest_is_stable_across_member_and_row_order() {
        let members = vec!["lib-b".to_string(), "lib-a".to_string()];
        let docs = vec![
            doc("lib-b", "doc-2", Some("k2"), DocumentStatus::Indexed),
            doc("lib-a", "doc-1", Some("k1"), DocumentStatus::Indexed),
        ];
        let reversed_members = vec!["lib-a".to_string(), "lib-b".to_string()];
        let reversed_docs = vec![docs[1].clone(), docs[0].clone()];
        let first = document_state_digest_for_documents(&members, &docs);
        let second = document_state_digest_for_documents(&reversed_members, &reversed_docs);
        assert_eq!(first, second);
        assert_eq!(first.len(), 64);
        assert!(first.chars().all(|c| c.is_ascii_hexdigit() && !c.is_ascii_uppercase()));
    }

    #[test]
    fn document_state_digest_detects_membership_status_identity_and_shape_changes() {
        let members = vec!["lib-a".to_string()];
        let base = vec![doc("lib-a", "doc-1", Some("k1"), DocumentStatus::Indexed)];
        let baseline = document_state_digest_for_documents(&members, &base);

        let mut changed_status = base.clone();
        changed_status[0].status = DocumentStatus::Pending;
        assert_ne!(baseline, document_state_digest_for_documents(&members, &changed_status));

        let mut changed_key = base.clone();
        changed_key[0].physical_file_key = None;
        assert_ne!(baseline, document_state_digest_for_documents(&members, &changed_key));

        let mut changed_owner = base.clone();
        changed_owner[0].library_id = "lib-b".to_string();
        assert_ne!(baseline, document_state_digest_for_documents(&members, &changed_owner));

        let mut changed_block_count = base.clone();
        changed_block_count[0].block_count = 2;
        assert_ne!(baseline, document_state_digest_for_documents(&members, &changed_block_count));

        let more_members = vec!["lib-a".to_string(), "lib-b".to_string()];
        assert_ne!(baseline, document_state_digest_for_documents(&more_members, &base));

        // A pending document counts even though it adds no searchable blocks.
        let mut with_pending = base.clone();
        with_pending.push(doc("lib-a", "doc-2", None, DocumentStatus::Pending));
        assert_ne!(baseline, document_state_digest_for_documents(&members, &with_pending));
    }

    #[test]
    fn document_state_digest_fields_are_length_delimited() {
        let members = vec!["ab".to_string(), "c".to_string()];
        let other_members = vec!["a".to_string(), "bc".to_string()];
        let docs: Vec<DocumentDbRow> = Vec::new();
        // Member IDs are length-prefixed, so ["ab","c"] cannot collide with ["a","bc"].
        assert_ne!(
            document_state_digest_for_documents(&members, &docs),
            document_state_digest_for_documents(&other_members, &docs)
        );
    }

    #[test]
    fn search_representative_is_latest_indexed_then_library_then_document_id() {
        let mut older = doc("lib-a", "doc-1", Some("k"), DocumentStatus::Indexed);
        older.indexed_at = Some("2026-01-02T03:04:05.000Z".to_string());
        let mut newer = doc("lib-b", "doc-2", Some("k"), DocumentStatus::Indexed);
        newer.indexed_at = Some("2026-01-02T03:04:06.000Z".to_string());
        let mut missing = doc("lib-0", "doc-0", Some("k"), DocumentStatus::Indexed);
        missing.indexed_at = None;

        let mut rows = vec![older.clone(), newer.clone(), missing.clone()];
        rows.sort_by(compare_search_representatives);
        assert_eq!(rows[0].id, "doc-2", "latest indexed_at wins");
        assert_eq!(rows[1].id, "doc-1");
        assert_eq!(rows[2].id, "doc-0", "missing indexed_at sorts last");

        // Equal timestamps fall back to library ID then document ID.
        let mut same_a = doc("lib-a", "doc-b", Some("k"), DocumentStatus::Indexed);
        let mut same_b = doc("lib-a", "doc-a", Some("k"), DocumentStatus::Indexed);
        same_a.indexed_at = Some("2026-01-02T03:04:05.000Z".to_string());
        same_b.indexed_at = Some("2026-01-02T03:04:05.000Z".to_string());
        let mut tied = vec![same_a.clone(), same_b.clone()];
        tied.sort_by(compare_search_representatives);
        assert_eq!(tied[0].id, "doc-a");
        assert_eq!(tied[1].id, "doc-b");

        let mut lib_a = doc("lib-a", "doc-z", Some("k"), DocumentStatus::Indexed);
        let mut lib_b = doc("lib-b", "doc-a", Some("k"), DocumentStatus::Indexed);
        lib_a.indexed_at = Some("2026-01-02T03:04:05.000Z".to_string());
        lib_b.indexed_at = Some("2026-01-02T03:04:05.000Z".to_string());
        let mut by_library = vec![lib_b, lib_a];
        by_library.sort_by(compare_search_representatives);
        assert_eq!(by_library[0].id, "doc-z");
    }

    #[test]
    fn coverage_status_uses_indexed_pending_changed_then_issue_order() {
        use DocumentStatus::*;
        assert_eq!(combined_status(&[]), None);
        assert_eq!(combined_status(&[Indexed, Pending, Missing]), Some(Indexed));
        assert_eq!(combined_status(&[Pending, Changed, Missing]), Some(Pending));
        assert_eq!(combined_status(&[Changed, Missing, NoText]), Some(Changed));
        let issue_order = [Missing, Unavailable, NoText, Encrypted, Corrupt, Excluded, Unsupported];
        for (index, expected) in issue_order.iter().enumerate() {
            let present: Vec<DocumentStatus> = issue_order[index..].to_vec();
            assert_eq!(combined_status(&present), Some(*expected));
            let mut reversed = present.clone();
            reversed.reverse();
            assert_eq!(combined_status(&reversed), Some(*expected));
        }
        assert_eq!(combined_status(&[Excluded, Encrypted]), Some(Encrypted));
        assert_eq!(combined_status(&[Corrupt, Excluded]), Some(Corrupt));
        assert_eq!(combined_status(&[NoText, Missing]), Some(Missing));
        assert_eq!(combined_status(&[Unsupported]), Some(Unsupported));
    }

    #[test]
    fn version_fingerprint_changes_for_extractor_or_content_version_not_indexed_at() {
        let base = doc("lib-a", "doc-1", Some("k"), DocumentStatus::Indexed);
        let mut reindexed_at = base.clone();
        reindexed_at.indexed_at = Some("2027-01-01T00:00:00.000Z".to_string());
        assert_eq!(indexed_version(&base), indexed_version(&reindexed_at));

        for mutate in [
            (|d: &mut DocumentDbRow| d.extractor_version += 1) as fn(&mut DocumentDbRow),
            |d: &mut DocumentDbRow| d.format = Some(Format::Pdf),
            |d: &mut DocumentDbRow| d.size_bytes += 1,
            |d: &mut DocumentDbRow| d.modified_ns += 1,
            |d: &mut DocumentDbRow| d.block_count += 1,
            |d: &mut DocumentDbRow| d.text_chars += 1,
        ] {
            let mut changed = base.clone();
            mutate(&mut changed);
            assert_ne!(indexed_version(&base), indexed_version(&changed));
        }
    }

    #[test]
    fn physical_and_path_fallback_buckets_never_cross_merge() {
        let mut physical = doc("lib-a", "doc-1", Some("winvol1:vol|abc"), DocumentStatus::Indexed);
        let mut fallback = doc("lib-b", "doc-2", None, DocumentStatus::Indexed);
        // Same path string on both rows: the variant keeps them distinct.
        fallback.path_key = physical.path_key.clone();
        assert_ne!(document_identity(&physical), document_identity(&fallback));
        let grouped = group_documents(vec![physical.clone(), fallback.clone()]);
        assert_eq!(grouped.len(), 2);
        assert_eq!(grouped[&document_identity(&physical)].len(), 1);
        assert_eq!(grouped[&document_identity(&fallback)].len(), 1);

        // Empty stored keys are treated as absent, so they fall back to path.
        physical.physical_file_key = Some(String::new());
        assert_eq!(document_identity(&physical), DocumentIdentity::ResolvedPath(physical.path_key.clone()));

        // Two rows with the same non-empty physical key share one bucket.
        let mut alias = doc("lib-a", "doc-3", Some("winvol1:vol|abc"), DocumentStatus::Indexed);
        alias.id = "doc-3".to_string();
        let grouped = group_documents(vec![
            doc("lib-a", "doc-1", Some("winvol1:vol|abc"), DocumentStatus::Indexed),
            alias,
        ]);
        assert_eq!(grouped.len(), 1);
        assert_eq!(grouped.values().next().unwrap().len(), 2);
    }

    fn memory_conn() -> Connection {
        let conn = Connection::open_in_memory().unwrap();
        conn.execute_batch(
            r#"
            CREATE TABLE libraries (
                id TEXT PRIMARY KEY,
                name TEXT NOT NULL,
                created_at TEXT NOT NULL,
                updated_at TEXT NOT NULL,
                index_revision INTEGER NOT NULL DEFAULT 0
            );
            CREATE TABLE sources (
                id TEXT PRIMARY KEY,
                library_id TEXT NOT NULL,
                path TEXT NOT NULL,
                path_key TEXT NOT NULL,
                display_name TEXT NOT NULL
            );
            CREATE TABLE documents (
                id TEXT PRIMARY KEY,
                library_id TEXT NOT NULL,
                source_id TEXT NOT NULL,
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
                physical_file_key TEXT
            );
            "#,
        )
        .unwrap();
        conn
    }

    fn insert_library(conn: &Connection, id: &str, name: &str, revision: i64) {
        conn.execute(
            "INSERT INTO libraries(id, name, created_at, updated_at, index_revision)
             VALUES (?1, ?2, '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z', ?3)",
            rusqlite::params![id, name, revision],
        )
        .unwrap();
    }

    fn insert_doc(conn: &Connection, doc: &DocumentDbRow) {
        conn.execute(
            "INSERT INTO documents(id, library_id, source_id, path, path_key, relative_path, display_name,
                format, extension, size_bytes, modified_ns, status, status_detail, page_count, block_count,
                text_chars, extractor_version, extracted_at, indexed_at, created_at, updated_at, physical_file_key)
             VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13, ?14, ?15, ?16, ?17, ?18, ?19, ?20, ?21, ?22)",
            rusqlite::params![
                doc.id,
                doc.library_id,
                doc.source_id,
                doc.path,
                doc.path_key,
                doc.relative_path,
                doc.display_name,
                doc.format.map(Format::as_str),
                doc.extension,
                doc.size_bytes,
                doc.modified_ns,
                doc.status.as_str(),
                doc.status_detail,
                doc.page_count,
                doc.block_count,
                doc.text_chars,
                doc.extractor_version,
                doc.extracted_at,
                doc.indexed_at,
                doc.created_at,
                doc.updated_at,
                doc.physical_file_key,
            ],
        )
        .unwrap();
    }

    #[test]
    fn member_snapshot_preserves_sorted_ids_and_parallel_revisions() {
        let conn = memory_conn();
        insert_library(&conn, "lib-b", "B", 7);
        insert_library(&conn, "lib-a", "A", 3);
        let resolved = resolve_scope(&conn, OwnerKind::AllLibraries, None).unwrap();
        assert_eq!(resolved.snapshot.member_library_ids, vec!["lib-a", "lib-b"]);
        assert_eq!(resolved.snapshot.member_index_revisions, vec![3, 7]);
        assert_eq!(resolved.members[0].library_id, "lib-a");
        assert_eq!(resolved.members[1].index_revision, 7);
        assert_eq!(resolved.snapshot.member_library_ids.len(), resolved.snapshot.member_index_revisions.len());

        let single = resolve_scope(&conn, OwnerKind::Library, Some("lib-b")).unwrap();
        assert_eq!(single.snapshot.member_library_ids, vec!["lib-b"]);
        assert_eq!(single.snapshot.member_index_revisions, vec![7]);
    }

    #[test]
    fn scope_snapshot_match_requires_all_three_parts() {
        let conn = memory_conn();
        insert_library(&conn, "lib-a", "A", 1);
        insert_library(&conn, "lib-b", "B", 1);
        insert_doc(&conn, &doc("lib-a", "doc-1", Some("k1"), DocumentStatus::Indexed));
        let resolved = resolve_scope(&conn, OwnerKind::AllLibraries, None).unwrap();
        let snapshot = resolved.snapshot.clone();
        let base = StageRow {
            id: "s1".to_string(),
            investigation_id: "i1".to_string(),
            position: 1,
            query: "q".to_string(),
            mode: SearchMode::Exact,
            match_case: false,
            scope_kind: ScopeKind::Library,
            parent_stage_id: None,
            scope_document_ids: Vec::new(),
            scope_document_count: 0,
            timestamp: "2026-01-01T00:00:00.000Z".to_string(),
            matched_document_ids: Vec::new(),
            matched_document_count: 0,
            matched_location_count: 0,
            total_occurrences: 0,
            removed_document_count: 0,
            format_breakdown: Vec::new(),
            library_index_revision: 0,
            scope_member_ids_json: serde_json::to_string(&snapshot.member_library_ids).unwrap(),
            scope_member_revisions_json: serde_json::to_string(&snapshot.member_index_revisions).unwrap(),
            scope_document_state_digest: snapshot.document_state_digest.clone(),
        };
        assert!(scope_snapshot_matches(&base, &snapshot));

        let mut wrong_ids = base.clone();
        wrong_ids.scope_member_ids_json = r#"["lib-a"]"#.to_string();
        assert!(!scope_snapshot_matches(&wrong_ids, &snapshot));

        let mut wrong_revisions = base.clone();
        wrong_revisions.scope_member_revisions_json = "[1,2]".to_string();
        assert!(!scope_snapshot_matches(&wrong_revisions, &snapshot));

        let mut wrong_digest = base.clone();
        wrong_digest.scope_document_state_digest = "0".repeat(64);
        assert!(!scope_snapshot_matches(&wrong_digest, &snapshot));

        let mut empty_digest = base.clone();
        empty_digest.scope_document_state_digest.clear();
        assert!(!scope_snapshot_matches(&empty_digest, &snapshot));

        let mut invalid_json = base;
        invalid_json.scope_member_ids_json = "not-json".to_string();
        assert!(!scope_snapshot_matches(&invalid_json, &snapshot));
    }

    #[test]
    fn document_state_digest_ignores_library_name_and_library_updated_at() {
        let conn = memory_conn();
        insert_library(&conn, "lib-a", "Original", 1);
        insert_library(&conn, "lib-b", "Other", 1);
        insert_doc(&conn, &doc("lib-a", "doc-1", Some("k1"), DocumentStatus::Indexed));
        let before = resolve_scope(&conn, OwnerKind::AllLibraries, None).unwrap().snapshot;
        conn.execute(
            "UPDATE libraries SET name = 'Renamed', updated_at = '2030-01-01T00:00:00.000Z' WHERE id = 'lib-a'",
            [],
        )
        .unwrap();
        let after = resolve_scope(&conn, OwnerKind::AllLibraries, None).unwrap().snapshot;
        assert_eq!(before.document_state_digest, after.document_state_digest);
        assert_eq!(before.member_library_ids, after.member_library_ids);
        assert_eq!(before.member_index_revisions, after.member_index_revisions);
    }

    #[test]
    fn resolver_is_indexed_only_candidate_order_and_coverage_is_one_per_identity() {
        let conn = memory_conn();
        insert_library(&conn, "lib-a", "A", 1);
        insert_library(&conn, "lib-b", "B", 1);
        conn.execute_batch(
            "INSERT INTO sources VALUES ('sa', 'lib-a', 'C:\\src', 'c:\\src', 'src');
             INSERT INTO sources VALUES ('sb', 'lib-b', 'C:\\src', 'c:\\src', 'src');
             INSERT INTO sources VALUES ('sb2', 'lib-b', 'C:\\src\\extra', 'c:\\src\\extra', 'extra');",
        )
        .unwrap();
        let mut a = doc("lib-a", "doc-a", Some("phys-1"), DocumentStatus::Indexed);
        a.relative_path = "z.txt".to_string();
        a.block_count = 3;
        a.size_bytes = 100;
        let mut b = doc("lib-b", "doc-b", Some("phys-1"), DocumentStatus::Indexed);
        b.relative_path = "a.txt".to_string();
        b.block_count = 5;
        b.size_bytes = 200;
        insert_doc(&conn, &a);
        insert_doc(&conn, &b);
        let resolved = resolve_scope(&conn, OwnerKind::AllLibraries, None).unwrap();
        assert_eq!(resolved.groups.len(), 1);
        assert_eq!(resolved.search_representatives.len(), 1);
        let overview = combined_overview(&conn, &resolved.snapshot.member_library_ids).unwrap();
        assert_eq!(overview.library_count, 2);
        assert_eq!(overview.searchable_documents, 1);
        assert_eq!(overview.coverage.total_documents, 1);
        assert_eq!(overview.coverage.total_bytes, 100, "coverage representative's bytes once");
        assert_eq!(overview.coverage.total_locations, 3, "coverage representative's blocks once");
        assert_eq!(overview.source_registrations, 3);
        assert_eq!(overview.distinct_source_paths, 2);
        assert_eq!(overview.path_fallback_documents, 0);
        // The two indexed owners disagree on block count/size, so this one
        // indexed group is reported as a version mismatch.
        assert_eq!(overview.mixed_statuses.len(), 1);
        assert!(overview.mixed_statuses[0].version_mismatch);
        assert_eq!(
            overview.mixed_statuses[0].representative_document_id,
            resolved.search_representatives[0].document.id
        );
        assert_eq!(overview.mixed_statuses[0].owners.len(), 2);
    }
}
