export type Format = "pdf" | "docx" | "txt" | "md";
export type SourceKind = "folder" | "file";
export type SourceStatus = "available" | "missing" | "inaccessible";
export type SearchMode = "exact" | "prefix";
export type ScopeKind = "library" | "documents";
export type DocumentStatus =
  | "pending"
  | "indexed"
  | "no_text"
  | "encrypted"
  | "corrupt"
  | "unsupported"
  | "excluded"
  | "unavailable"
  | "changed"
  | "missing";

export type Locator =
  | { kind: "pdf_page"; page: number }
  | { kind: "docx_paragraph"; paragraph: number }
  | { kind: "docx_table_cell"; table: number; row: number; cell: number }
  | { kind: "text_lines"; start_line: number; end_line: number };

export interface CoverageSummary {
  searchable: number;
  noText: number;
  encrypted: number;
  corrupt: number;
  unsupported: number;
  excluded: number;
  unavailable: number;
  pending: number;
  changed: number;
  missing: number;
  totalDocuments: number;
  totalLocations: number;
  totalBytes: number;
}

export interface LibrarySummary {
  id: string;
  name: string;
  createdAt: string;
  updatedAt: string;
  indexRevision: number;
  sourceCount: number;
  lastIndexedAt: string | null;
  coverage: CoverageSummary;
}

export interface Source {
  id: string;
  libraryId: string;
  kind: SourceKind;
  path: string;
  displayName: string;
  includeSubfolders: boolean;
  isNetwork: boolean;
  lastStatus: SourceStatus;
  lastCheckedAt: string | null;
  lastError: string | null;
  createdAt: string;
}

export interface LibraryDetail {
  library: LibrarySummary;
  sources: Source[];
  coverage: CoverageSummary;
}

export interface DocumentSummary {
  id: string;
  libraryId: string;
  sourceId: string;
  path: string;
  relativePath: string;
  displayName: string;
  format: Format | null;
  extension: string;
  sizeBytes: number;
  modifiedNs: number;
  modifiedIso: string | null;
  status: DocumentStatus;
  statusDetail: string | null;
  pageCount: number | null;
  blockCount: number;
  textChars: number;
  extractedAt: string | null;
  indexedAt: string | null;
}

export interface FormatCount {
  format: Format;
  documents: number;
  locations: number;
  occurrences: number;
}

export interface StageRecord {
  id: string;
  investigationId: string;
  position: number;
  query: string;
  mode: SearchMode;
  matchCase: boolean;
  scopeKind: ScopeKind;
  parentStageId?: string | null;
  /** Backwards-compatible alias for the same durable parent link. */
  scopePreviousStageId?: string | null;
  scopeDocumentCount: number;
  timestamp: string;
  matchedDocumentCount: number;
  matchedLocationCount: number;
  totalOccurrences: number;
  removedDocumentCount: number;
  formatBreakdown: FormatCount[];
  libraryIndexRevision: number;
}

export interface InvestigationSummary {
  id: string;
  libraryId: string;
  libraryName: string;
  name: string;
  searchCount: number;
  createdAt: string;
  updatedAt: string;
}

export interface InvestigationDetail {
  id: string;
  libraryId: string;
  libraryName: string;
  name: string;
  stages: StageRecord[];
  activeStageId: string | null;
  undoAvailable: boolean;
  refreshNote: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface Occurrence {
  indexAtLocation: number;
  indexInDocument: number;
  normalizedStart: number;
  normalizedEnd: number;
  rawStart: number;
  rawEnd: number;
  matchedText: string;
  contextBefore: string;
  contextAfter: string;
  /** Stage-local identity of the normalized visible excerpt and its highlight. */
  excerptKey: number;
}

export interface LocationHitGroup {
  blockId: number;
  ordinal: number;
  locator: Locator;
  locatorLabel: string;
  heading: string | null;
  occurrenceCount: number;
  occurrences: Occurrence[];
}

export interface DocumentHitGroup {
  document: DocumentSummary;
  occurrenceCount: number;
  locationCount: number;
  locations: LocationHitGroup[];
}

export interface StageResult {
  stageId: string;
  investigationId: string;
  query: string;
  mode: SearchMode;
  matchCase: boolean;
  scopeKind: ScopeKind;
  scopeDocumentCount: number;
  matchedDocumentCount: number;
  matchedLocationCount: number;
  totalOccurrences: number;
  removedDocumentCount: number;
  formatBreakdown: FormatCount[];
  groups: DocumentHitGroup[];
}

export interface SearchRunResponse {
  investigation: InvestigationDetail;
  stageResult: StageResult;
  activeStageId: string;
  undoAvailable: boolean;
  notice: string | null;
}

export interface StageViewResponse {
  investigation: InvestigationDetail;
  stageResult: StageResult;
  notice: string | null;
}

export interface UndoResponse {
  investigation: InvestigationDetail;
  stageResult: StageResult;
  activeStageId: string;
  undoAvailable: boolean;
  notice: string | null;
}

export interface DeleteStageResponse {
  investigation: InvestigationDetail | null;
  stageResult: StageResult | null;
  activeStageId: string | null;
  activeChanged: boolean;
  deletedStageCount: number;
}

export interface DeleteInvestigationResponse {
  activeInvestigation: InvestigationDetail | null;
  stageResult: StageResult | null;
  activeStageId: string | null;
  activeChanged: boolean;
}

export interface BlockPreview {
  blockId: number;
  documentId: string;
  ordinal: number;
  locator: Locator;
  locatorLabel: string;
  heading: string | null;
  rawText: string;
  document: DocumentSummary;
}

export interface PathPreview {
  input: string;
  resolvedPath: string | null;
  kind: SourceKind | null;
  displayName: string | null;
  isNetwork: boolean;
  format: Format | null;
  supportedCount: number;
  unsupportedCount: number;
  totalBytes: number;
  warning: string | null;
  error: string | null;
}

export interface PreviewSourcesResponse {
  items: PathPreview[];
  totalSupported: number;
  totalUnsupported: number;
  validCount: number;
}

export interface AddSourcesResponse {
  library: LibrarySummary;
  addedSources: Source[];
  skipped: { input: string; reason: string }[];
  totalAddedDocuments: number;
  needsIndexing: boolean;
}

export interface IndexProgress {
  libraryId: string;
  phase:
    | "preparing"
    | "scanning"
    | "indexing"
    | "paused"
    | "finishing"
    | "complete"
    | "cancelled"
    | "error";
  total: number;
  completed: number;
  unchanged: number;
  indexed: number;
  noText: number;
  skippedOther: number;
  failed: number;
  removed: number;
  currentName: string | null;
  elapsedMs: number;
  message: string | null;
}

export interface IndexStatus {
  running: boolean;
  libraryId: string | null;
  lastProgress: IndexProgress | null;
}

export interface Bootstrap {
  appVersion: string;
  dataDir: string;
  pdfiumAvailable: boolean;
  pdfiumMessage: string;
  libraries: LibrarySummary[];
  investigations: InvestigationSummary[];
  activeLibrary: LibraryDetail | null;
  activeInvestigation: InvestigationDetail | null;
  indexStatus: IndexStatus;
}

export interface CopiedFile {
  documentId: string;
  sourceName: string;
  destPath: string;
  bytes: number;
  sha256: string;
  verified: boolean;
}

export interface CopyIssue {
  documentId: string | null;
  name: string;
  reason: string;
}

export interface CopyReport {
  destDir: string;
  copied: CopiedFile[];
  skipped: CopyIssue[];
  errors: CopyIssue[];
  totalBytes: number;
}

export type ExportKind = "html" | "occurrences_csv" | "shortlist_csv";

export interface ExportReport {
  path: string;
  bytes: number;
  rows: number | null;
}

export type SearchTarget =
  | { type: "global" }
  | { type: "narrow"; after_stage_id: string }
  | { type: "edit"; stage_id: string };

export interface SearchRequest {
  investigationId: string | null;
  libraryId: string;
  query: string;
  mode: SearchMode;
  matchCase: boolean;
  target: SearchTarget;
}
