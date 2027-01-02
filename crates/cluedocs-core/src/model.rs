use serde::{Deserialize, Serialize};

pub const EXTRACTOR_VERSION: i64 = 1;
pub const APP_VERSION: &str = env!("CARGO_PKG_VERSION");

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum Format {
    Pdf,
    Docx,
    Txt,
    #[serde(rename = "md")]
    Markdown,
}

impl Format {
    pub fn from_extension(ext: &str) -> Option<Self> {
        match ext.trim_start_matches('.').to_ascii_lowercase().as_str() {
            "pdf" => Some(Self::Pdf),
            "docx" => Some(Self::Docx),
            "txt" => Some(Self::Txt),
            "md" | "markdown" => Some(Self::Markdown),
            _ => None,
        }
    }

    pub fn as_str(self) -> &'static str {
        match self {
            Self::Pdf => "pdf",
            Self::Docx => "docx",
            Self::Txt => "txt",
            Self::Markdown => "md",
        }
    }

    pub fn badge(self) -> &'static str {
        match self {
            Self::Pdf => "PDF",
            Self::Docx => "DOCX",
            Self::Txt => "TXT",
            Self::Markdown => "MD",
        }
    }

    pub fn is_pdf(self) -> bool {
        matches!(self, Self::Pdf)
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum DocumentStatus {
    Pending,
    Indexed,
    NoText,
    Encrypted,
    Corrupt,
    Unsupported,
    Excluded,
    Unavailable,
    Changed,
    Missing,
}

impl DocumentStatus {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Pending => "pending",
            Self::Indexed => "indexed",
            Self::NoText => "no_text",
            Self::Encrypted => "encrypted",
            Self::Corrupt => "corrupt",
            Self::Unsupported => "unsupported",
            Self::Excluded => "excluded",
            Self::Unavailable => "unavailable",
            Self::Changed => "changed",
            Self::Missing => "missing",
        }
    }

    pub fn from_db(value: &str) -> Self {
        match value {
            "indexed" => Self::Indexed,
            "no_text" => Self::NoText,
            "encrypted" => Self::Encrypted,
            "corrupt" => Self::Corrupt,
            "unsupported" => Self::Unsupported,
            "excluded" => Self::Excluded,
            "unavailable" => Self::Unavailable,
            "changed" => Self::Changed,
            "missing" => Self::Missing,
            _ => Self::Pending,
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "kind", rename_all = "snake_case")]
pub enum Locator {
    PdfPage { page: u32 },
    DocxParagraph { paragraph: u32 },
    DocxTableCell { table: u32, row: u32, cell: u32 },
    TextLines { start_line: u32, end_line: u32 },
}

impl Locator {
    pub fn label(&self) -> String {
        match self {
            Self::PdfPage { page } => format!("PDF p.{page}"),
            Self::DocxParagraph { paragraph } => format!("DOCX paragraph {paragraph}"),
            Self::DocxTableCell { table, row, cell } => {
                format!("DOCX table {table}, row {row}, cell {cell}")
            }
            Self::TextLines {
                start_line,
                end_line,
            } if start_line == end_line => format!("Line {start_line}"),
            Self::TextLines {
                start_line,
                end_line,
            } => format!("Lines {start_line}–{end_line}"),
        }
    }

    pub fn kind_name(&self) -> &'static str {
        match self {
            Self::PdfPage { .. } => "pdf_page",
            Self::DocxParagraph { .. } => "docx_paragraph",
            Self::DocxTableCell { .. } => "docx_table_cell",
            Self::TextLines { .. } => "text_lines",
        }
    }

    pub fn pdf_page(&self) -> Option<u32> {
        match self {
            Self::PdfPage { page } => Some(*page),
            _ => None,
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum SearchMode {
    Exact,
    Prefix,
}

impl SearchMode {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Exact => "exact",
            Self::Prefix => "prefix",
        }
    }

    pub fn from_db(value: &str) -> Self {
        if value == "prefix" {
            Self::Prefix
        } else {
            Self::Exact
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum ScopeKind {
    Library,
    Documents,
}

impl ScopeKind {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Library => "library",
            Self::Documents => "documents",
        }
    }

    pub fn from_db(value: &str) -> Self {
        if value == "documents" {
            Self::Documents
        } else {
            Self::Library
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct CoverageSummary {
    pub searchable: u32,
    pub no_text: u32,
    pub encrypted: u32,
    pub corrupt: u32,
    pub unsupported: u32,
    pub excluded: u32,
    pub unavailable: u32,
    pub pending: u32,
    pub changed: u32,
    pub missing: u32,
    pub total_documents: u32,
    pub total_locations: u32,
    pub total_bytes: i64,
}

impl CoverageSummary {
    pub fn not_searchable(&self) -> u32 {
        self.total_documents.saturating_sub(self.searchable)
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LibrarySummary {
    pub id: String,
    pub name: String,
    pub created_at: String,
    pub updated_at: String,
    pub index_revision: i64,
    pub source_count: u32,
    pub last_indexed_at: Option<String>,
    pub coverage: CoverageSummary,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum SourceKind {
    Folder,
    File,
}

impl SourceKind {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Folder => "folder",
            Self::File => "file",
        }
    }
    pub fn from_db(value: &str) -> Self {
        if value == "file" {
            Self::File
        } else {
            Self::Folder
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum SourceStatus {
    Available,
    Missing,
    Inaccessible,
}

impl SourceStatus {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Available => "available",
            Self::Missing => "missing",
            Self::Inaccessible => "inaccessible",
        }
    }
    pub fn from_db(value: &str) -> Self {
        match value {
            "missing" => Self::Missing,
            "inaccessible" => Self::Inaccessible,
            _ => Self::Available,
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Source {
    pub id: String,
    pub library_id: String,
    pub kind: SourceKind,
    pub path: String,
    pub display_name: String,
    pub include_subfolders: bool,
    pub is_network: bool,
    pub last_status: SourceStatus,
    pub last_checked_at: Option<String>,
    pub last_error: Option<String>,
    pub created_at: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LibraryDetail {
    pub library: LibrarySummary,
    pub sources: Vec<Source>,
    pub coverage: CoverageSummary,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DocumentSummary {
    pub id: String,
    pub library_id: String,
    pub source_id: String,
    pub path: String,
    pub relative_path: String,
    pub display_name: String,
    pub format: Option<Format>,
    pub extension: String,
    pub size_bytes: i64,
    pub modified_ns: i64,
    pub modified_iso: Option<String>,
    pub status: DocumentStatus,
    pub status_detail: Option<String>,
    pub page_count: Option<u32>,
    pub block_count: u32,
    pub text_chars: u32,
    pub extracted_at: Option<String>,
    pub indexed_at: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct FormatCount {
    pub format: Format,
    pub documents: u32,
    pub locations: u32,
    pub occurrences: u32,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum OwnerKind {
    Library,
    AllLibraries,
}

impl OwnerKind {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Library => "library",
            Self::AllLibraries => "all_libraries",
        }
    }

    pub fn from_db(value: &str) -> Self {
        if value == "all_libraries" {
            Self::AllLibraries
        } else {
            Self::Library
        }
    }
}

/// Display label for an All-libraries investigation. The ID, never the label,
/// is the identity.
pub const ALL_LIBRARIES_LABEL: &str = "All libraries";

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct StageRecord {
    pub id: String,
    pub investigation_id: String,
    pub position: u32,
    pub query: String,
    pub mode: SearchMode,
    pub match_case: bool,
    pub scope_kind: ScopeKind,
    pub parent_stage_id: Option<String>,
    /// Backwards-compatible alias for the same durable parent link.
    #[serde(rename = "scopePreviousStageId")]
    pub scope_previous_stage_id: Option<String>,
    pub scope_document_count: u32,
    pub timestamp: String,
    pub matched_document_count: u32,
    pub matched_location_count: u32,
    pub total_occurrences: u32,
    pub removed_document_count: u32,
    pub format_breakdown: Vec<FormatCount>,
    pub library_index_revision: i64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct InvestigationSummary {
    pub id: String,
    pub library_id: Option<String>,
    pub library_name: String,
    pub owner_kind: OwnerKind,
    pub name: String,
    pub search_count: u32,
    pub created_at: String,
    pub updated_at: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct InvestigationDetail {
    pub id: String,
    pub library_id: Option<String>,
    pub library_name: String,
    pub owner_kind: OwnerKind,
    pub name: String,
    pub stages: Vec<StageRecord>,
    pub active_stage_id: Option<String>,
    pub undo_available: bool,
    pub refresh_note: Option<String>,
    pub created_at: String,
    pub updated_at: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(tag = "type", rename_all = "snake_case")]
pub enum SearchTarget {
    Global,
    Narrow { after_stage_id: String },
    Edit { stage_id: String },
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SearchRequest {
    pub investigation_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub owner_kind: Option<OwnerKind>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub library_id: Option<String>,
    pub query: String,
    pub mode: SearchMode,
    pub match_case: bool,
    pub target: SearchTarget,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Occurrence {
    pub index_at_location: u32,
    pub index_in_document: u32,
    pub normalized_start: usize,
    pub normalized_end: usize,
    pub raw_start: usize,
    pub raw_end: usize,
    pub matched_text: String,
    pub context_before: String,
    pub context_after: String,
    /// Stage-local identity of this rendered excerpt. Equal keys mean the
    /// normalized visible text and highlighted range are identical.
    pub excerpt_key: u32,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LocationHitGroup {
    pub block_id: i64,
    pub ordinal: u32,
    pub locator: Locator,
    pub locator_label: String,
    pub heading: Option<String>,
    pub occurrence_count: u32,
    pub occurrences: Vec<Occurrence>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DocumentHitGroup {
    pub document: DocumentSummary,
    /// Combined results only: every owning library ID, sorted and distinct.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub owner_library_ids: Option<Vec<String>>,
    /// Combined results only: true when indexed owners disagree on the
    /// indexed version tuple. Absent for single-library results.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub version_mismatch: Option<bool>,
    pub occurrence_count: u32,
    pub location_count: u32,
    pub locations: Vec<LocationHitGroup>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct StageResult {
    pub stage_id: String,
    pub investigation_id: String,
    pub query: String,
    pub mode: SearchMode,
    pub match_case: bool,
    pub scope_kind: ScopeKind,
    pub scope_document_count: u32,
    pub matched_document_count: u32,
    pub matched_location_count: u32,
    pub total_occurrences: u32,
    pub removed_document_count: u32,
    pub format_breakdown: Vec<FormatCount>,
    pub groups: Vec<DocumentHitGroup>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SearchRunResponse {
    pub investigation: InvestigationDetail,
    pub stage_result: StageResult,
    pub active_stage_id: String,
    pub undo_available: bool,
    pub notice: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct StageViewResponse {
    pub investigation: InvestigationDetail,
    pub stage_result: StageResult,
    pub notice: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct UndoResponse {
    pub investigation: InvestigationDetail,
    pub stage_result: StageResult,
    pub active_stage_id: String,
    pub undo_available: bool,
    pub notice: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DeleteStageResponse {
    pub investigation: Option<InvestigationDetail>,
    pub stage_result: Option<StageResult>,
    pub active_stage_id: Option<String>,
    pub active_changed: bool,
    pub deleted_stage_count: u32,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DeleteInvestigationResponse {
    pub active_investigation: Option<InvestigationDetail>,
    pub stage_result: Option<StageResult>,
    pub active_stage_id: Option<String>,
    pub active_changed: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct BlockPreview {
    pub block_id: i64,
    pub document_id: String,
    pub ordinal: u32,
    pub locator: Locator,
    pub locator_label: String,
    pub heading: Option<String>,
    pub raw_text: String,
    pub document: DocumentSummary,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PathPreview {
    pub input: String,
    pub resolved_path: Option<String>,
    pub kind: Option<SourceKind>,
    pub display_name: Option<String>,
    pub is_network: bool,
    pub format: Option<Format>,
    pub supported_count: u32,
    pub unsupported_count: u32,
    pub total_bytes: i64,
    pub warning: Option<String>,
    pub error: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PreviewSourcesResponse {
    pub items: Vec<PathPreview>,
    pub total_supported: u32,
    pub total_unsupported: u32,
    pub valid_count: u32,
    /// Distinct valid sources that `add_sources` would actually register for
    /// the previewed destination: not already a source there and not a
    /// duplicate resolved source within this selection.
    #[serde(default)]
    pub addable_count: u32,
    /// Distinct documents (by resolved `path_key`) that the addable sources
    /// would newly insert, excluding documents already known in the
    /// destination and counting folder/file aliases once.
    #[serde(default)]
    pub new_document_count: u32,
    /// Distinct documents discovered by the preview that are already known
    /// in the destination library, by `path_key`.
    #[serde(default)]
    pub existing_document_count: u32,
    /// Distinct existing documents in other libraries whose `path_key`
    /// matches a document that the addable sources would add.
    #[serde(default)]
    pub overlap_document_count: u32,
    /// Known overlaps behind `overlap_document_count`, one entry per
    /// `library_id` + `document_id`.
    #[serde(default)]
    pub overlaps: Vec<PreviewOverlap>,
    /// Every previewed input that will not register a source, with its
    /// reason (invalid path, already registered, or duplicate in selection).
    #[serde(default)]
    pub skipped: Vec<PathSkip>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PathSkip {
    pub input: String,
    pub reason: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PreviewOverlap {
    /// The previewed input whose addable source would add the matching file.
    pub input: String,
    /// The resolved source path of that addable source.
    pub resolved_path: String,
    /// Display name of the existing document in the other library.
    pub display_name: String,
    /// Library that already owns the matching document.
    pub library_id: String,
    /// Document row already present in that library.
    pub document_id: String,
    /// Current status of that existing document row.
    pub status: DocumentStatus,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AddSourcesResponse {
    pub library: LibrarySummary,
    pub added_sources: Vec<Source>,
    pub skipped: Vec<PathSkip>,
    pub total_added_documents: u32,
    pub needs_indexing: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct IndexProgress {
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
    pub current_name: Option<String>,
    pub elapsed_ms: u64,
    pub message: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct IndexStatus {
    pub running: bool,
    pub library_id: Option<String>,
    pub last_progress: Option<IndexProgress>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "kind", rename_all = "snake_case")]
pub enum ActiveScope {
    Empty,
    Library { library_id: String },
    AllLibraries,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CombinedOwnerStatus {
    pub library_id: String,
    pub document_id: String,
    pub status: DocumentStatus,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CombinedDocumentStatus {
    pub representative_document_id: String,
    pub display_name: String,
    pub relative_path: String,
    pub status: DocumentStatus,
    pub version_mismatch: bool,
    pub owners: Vec<CombinedOwnerStatus>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CombinedOverview {
    pub member_library_ids: Vec<String>,
    pub library_count: u32,
    pub searchable_documents: u32,
    pub source_registrations: u32,
    pub distinct_source_paths: u32,
    pub path_fallback_documents: u32,
    pub coverage: CoverageSummary,
    pub mixed_statuses: Vec<CombinedDocumentStatus>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Bootstrap {
    pub app_version: String,
    pub data_dir: String,
    pub pdfium_available: bool,
    pub pdfium_message: String,
    pub libraries: Vec<LibrarySummary>,
    pub investigations: Vec<InvestigationSummary>,
    pub active_scope: ActiveScope,
    /// Combined home overview, supplied only while the active scope is
    /// All libraries. Omitted for library and empty scopes.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub combined_overview: Option<CombinedOverview>,
    pub active_library: Option<LibraryDetail>,
    pub active_investigation: Option<InvestigationDetail>,
    pub index_status: IndexStatus,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CopiedFile {
    pub document_id: String,
    pub source_name: String,
    pub dest_path: String,
    pub bytes: u64,
    pub sha256: String,
    pub verified: bool,
    /// Combined scope only: every owning library ID of the copied
    /// representative, sorted and distinct. Omitted for single-library copies.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub owner_library_ids: Option<Vec<String>>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CopyIssue {
    pub document_id: Option<String>,
    pub name: String,
    pub reason: String,
    /// Combined scope only: every owning library ID of the affected
    /// representative, sorted and distinct. Omitted for single-library copies.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub owner_library_ids: Option<Vec<String>>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CopyReport {
    pub dest_dir: String,
    pub copied: Vec<CopiedFile>,
    pub skipped: Vec<CopyIssue>,
    pub errors: Vec<CopyIssue>,
    pub total_bytes: u64,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ExportKind {
    Html,
    OccurrencesCsv,
    ShortlistCsv,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ExportReport {
    pub path: String,
    pub bytes: u64,
    pub rows: Option<u64>,
}

#[derive(Debug, Clone)]
pub struct ExtractedBlock {
    pub locator: Locator,
    pub heading: Option<String>,
    pub raw_text: String,
}

#[derive(Debug, Clone)]
pub struct ExtractionOutput {
    pub blocks: Vec<ExtractedBlock>,
    pub page_count: Option<u32>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum FailureKind {
    Encrypted,
    Corrupt,
    Excluded,
    Unavailable,
}

#[derive(Debug, Clone)]
pub struct ExtractionFailure {
    pub kind: FailureKind,
    pub detail: String,
}

impl ExtractionFailure {
    pub fn new(kind: FailureKind, detail: impl Into<String>) -> Self {
        Self {
            kind,
            detail: detail.into(),
        }
    }
}
