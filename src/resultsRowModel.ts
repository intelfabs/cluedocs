import type {
  DocumentHitGroup,
  DocumentSummary,
  Format,
  LocationHitGroup,
  StageResult,
} from "./types";
import type { ExcerptGroup } from "./excerptGroups";
import {
  isResultsListSnapshot,
  type ResultsListSnapshot,
  type ResultsView,
} from "./resultsView";

/**
 * Pure presentation helpers for the v0.4.1 result rows. Nothing here reads
 * evidence, calls the backend, mutates a StageResult or changes the search
 * output: rows are built from the backend's ordered groups and excerpt
 * projection exactly as returned.
 */

/* ------------------------------------------------------------------ *
 * Counts
 * ------------------------------------------------------------------ */

export function matchCountLabel(count: number): string {
  return count === 1 ? "1 match" : `${count} matches`;
}

/**
 * PDF locations are pages; DOCX locations are paragraphs / table cells and
 * TXT/Markdown locations are lines, for which the neutral "location" noun is
 * used (a DOCX location may be either a paragraph or a table cell).
 */
export function locationCountLabel(format: Format | null | undefined, count: number): string {
  if (format === "pdf") return count === 1 ? "1 page" : `${count} pages`;
  return count === 1 ? "1 location" : `${count} locations`;
}

/* ------------------------------------------------------------------ *
 * Disclosure state
 * ------------------------------------------------------------------ */

export interface ResultsExpansion {
  /** By document: expanded document IDs. */
  documents: ReadonlySet<string>;
  /** Grouped excerpts: expanded folded file entries (document IDs). */
  excerptFiles: ReadonlySet<string>;
  /** Grouped excerpts: expanded source-file disclosures in multi-file cards. */
  excerptSources: ReadonlySet<string>;
}

export interface MutableResultsExpansion {
  documents: Set<string>;
  excerptFiles: Set<string>;
  excerptSources: Set<string>;
}

export function emptyExpansion(): ResultsExpansion {
  return {
    documents: new Set<string>(),
    excerptFiles: new Set<string>(),
    excerptSources: new Set<string>(),
  };
}

export function cloneExpansion(expansion: ResultsExpansion): MutableResultsExpansion {
  return {
    documents: new Set(expansion.documents),
    excerptFiles: new Set(expansion.excerptFiles),
    excerptSources: new Set(expansion.excerptSources),
  };
}

/** Identity of one source file's disclosure inside a multi-file excerpt card. */
export function excerptSourceKey(excerptKey: number, documentId: string): string {
  return `${excerptKey}\u0000${documentId}`;
}

export interface RestoredResultsExpansion {
  expansion: MutableResultsExpansion;
  scrollTop: number;
}

/**
 * Reads a snapshot only when it belongs to this stage and this exact result
 * content. A snapshot from another stage, or from before an in-place edit of
 * the same stage, is ignored so disclosure/scroll never leak across searches.
 */
export function restoreExpansion(
  snapshot: ResultsListSnapshot | null | undefined,
  stageId: string,
  signature: string,
): RestoredResultsExpansion | null {
  if (!isResultsListSnapshot(snapshot)) return null;
  if (snapshot.stageId !== stageId || snapshot.signature !== signature) return null;
  return {
    expansion: {
      documents: new Set(snapshot.expandedDocumentIds),
      excerptFiles: new Set(snapshot.expandedExcerptFileIds),
      excerptSources: new Set(snapshot.expandedExcerptSourceKeys),
    },
    scrollTop:
      Number.isFinite(snapshot.scrollTop) && snapshot.scrollTop > 0 ? snapshot.scrollTop : 0,
  };
}

/**
 * Content signature of one search result for presentation reset decisions.
 * The stage ID alone is not enough: editing a search updates the stage in
 * place, while filters, tree selection and evidence open/close do not change
 * this signature. Backend order and IDs are used verbatim.
 */
export function resultSignature(result: StageResult): string {
  return [
    result.stageId,
    result.query,
    result.mode,
    result.matchCase ? "case" : "ignore-case",
    result.scopeKind,
    String(result.scopeDocumentCount),
    String(result.matchedDocumentCount),
    String(result.matchedLocationCount),
    String(result.totalOccurrences),
    result.groups
      .map(
        (group) =>
          `${group.document.id}:${group.occurrenceCount}:${group.locationCount}:${group.locations
            .map((location) => `${location.blockId}.${location.occurrenceCount}`)
            .join("+")}`,
      )
      .join(","),
  ].join("\u0000");
}

/* ------------------------------------------------------------------ *
 * Row model
 * ------------------------------------------------------------------ */

/**
 * A folded Grouped-excerpts entry: every single-file-only excerpt card that
 * belongs to one returned document ID, in first-appearance order. Multi-file
 * excerpt groups are never folded in here.
 */
export interface FoldedExcerptEntry {
  document: DocumentSummary;
  excerpts: ExcerptGroup[];
  /** Total occurrences across the collected single-file excerpts. */
  occurrenceCount: number;
  /** Distinct matching locations across the collected single-file excerpts. */
  locationCount: number;
  ownerLibraryIds?: string[];
  versionMismatch?: boolean;
}

export type ResultRow =
  | { type: "group"; groupIndex: number; group: DocumentHitGroup }
  | {
      type: "location";
      groupIndex: number;
      group: DocumentHitGroup;
      locationIndex: number;
      location: LocationHitGroup;
    }
  | { type: "excerpt-file"; entryIndex: number; entry: FoldedExcerptEntry }
  | {
      type: "excerpt-card";
      entryIndex: number;
      entry: FoldedExcerptEntry;
      excerptIndex: number;
      excerpt: ExcerptGroup;
    }
  | { type: "excerpt"; excerpt: ExcerptGroup };

/**
 * One folded file entry per document ID for all single-file-only excerpt
 * groups, in first-appearance order. A document that only takes part in
 * multi-file excerpt groups has no entry here.
 */
export function buildFoldedExcerptEntries(
  excerptGroups: readonly ExcerptGroup[],
): FoldedExcerptEntry[] {
  const entries: FoldedExcerptEntry[] = [];
  const byDocument = new Map<string, FoldedExcerptEntry>();
  const locationsByDocument = new Map<string, Set<number>>();
  for (const excerpt of excerptGroups) {
    if (excerpt.files.length !== 1) continue;
    const file = excerpt.files[0];
    const documentId = file.document.id;
    let entry = byDocument.get(documentId);
    if (!entry) {
      entry = {
        document: file.document,
        excerpts: [],
        occurrenceCount: 0,
        locationCount: 0,
        ...(file.ownerLibraryIds !== undefined
          ? { ownerLibraryIds: file.ownerLibraryIds }
          : {}),
        ...(file.versionMismatch ? { versionMismatch: true } : {}),
      };
      byDocument.set(documentId, entry);
      locationsByDocument.set(documentId, new Set<number>());
      entries.push(entry);
    }
    entry.excerpts.push(excerpt);
    entry.occurrenceCount += file.occurrenceCount;
    const locations = locationsByDocument.get(documentId);
    if (locations) {
      for (const source of file.sources) locations.add(source.location.blockId);
    }
  }
  for (const entry of entries) {
    entry.locationCount = locationsByDocument.get(entry.document.id)?.size ?? 0;
  }
  return entries;
}

function buildGroupedRows(
  excerptGroups: readonly ExcerptGroup[],
  expansion: ResultsExpansion,
): ResultRow[] {
  const entriesByDocument = new Map<string, FoldedExcerptEntry>();
  for (const entry of buildFoldedExcerptEntries(excerptGroups)) {
    entriesByDocument.set(entry.document.id, entry);
  }
  const rows: ResultRow[] = [];
  let nextEntryIndex = 0;
  const entryIndices = new Map<string, number>();
  for (const excerpt of excerptGroups) {
    if (excerpt.files.length !== 1) {
      // Genuine multi-file excerpt groups stay intact at their own position.
      rows.push({ type: "excerpt", excerpt });
      continue;
    }
    const documentId = excerpt.files[0].document.id;
    if (entryIndices.has(documentId)) {
      // Later single-file excerpts for an already emitted document are already
      // present behind that entry's disclosure (collected above), so nothing
      // is emitted at their original position.
      continue;
    }
    const entry = entriesByDocument.get(documentId);
    if (!entry) continue;
    const entryIndex = nextEntryIndex;
    nextEntryIndex += 1;
    entryIndices.set(documentId, entryIndex);
    rows.push({ type: "excerpt-file", entryIndex, entry });
    if (expansion.excerptFiles.has(documentId)) {
      entry.excerpts.forEach((collected, excerptIndex) => {
        rows.push({ type: "excerpt-card", entryIndex, entry, excerptIndex, excerpt: collected });
      });
    }
  }
  return rows;
}

/** Builds the flat virtual rows for exactly one result-view mode. */
export function buildResultRows(
  view: ResultsView,
  visibleGroups: readonly DocumentHitGroup[],
  excerptGroups: readonly ExcerptGroup[],
  expansion: ResultsExpansion,
): ResultRow[] {
  if (view === "grouped") return buildGroupedRows(excerptGroups, expansion);
  const built: ResultRow[] = [];
  visibleGroups.forEach((group, groupIndex) => {
    built.push({ type: "group", groupIndex, group });
    if (expansion.documents.has(group.document.id)) {
      group.locations.forEach((location, locationIndex) => {
        built.push({
          type: "location",
          groupIndex,
          group,
          locationIndex,
          location,
        });
      });
    }
  });
  return built;
}

/**
 * Stable virtualizer/React key for a row. Document-view keys are unchanged;
 * excerpt keys are prefixed so the row models can never collide, and the
 * folded file-entry prefix cannot collide with either.
 */
export function resultRowKey(row: ResultRow): string {
  switch (row.type) {
    case "group":
      return `group-${row.group.document.id}`;
    case "location":
      return `location-${row.location.blockId}`;
    case "excerpt-file":
      return `excerptfile-${row.entry.document.id}`;
    case "excerpt-card":
      return `excerpt-${row.excerpt.key}`;
    case "excerpt":
      return `excerpt-${row.excerpt.key}`;
  }
}

/* ------------------------------------------------------------------ *
 * Virtual-row height estimates (replaced by measured heights on render)
 * ------------------------------------------------------------------ */

/** Matches the trailing virtual-row gap in ResultsList.css. */
export const ESTIMATED_ROW_GAP = 8;

/** Collapsed compact document row: filename/counts, folder + match line. */
export const ESTIMATED_DOCUMENT_ROW_HEIGHT = 72;
/** Folded grouped file entry header. */
export const ESTIMATED_EXCERPT_FILE_ROW_HEIGHT = 72;

function estimatePassageLines(excerpt: ExcerptGroup): number {
  const { contextBefore, matchedText, contextAfter } = excerpt.occurrence;
  const characters = contextBefore.length + matchedText.length + contextAfter.length;
  return Math.max(1, Math.ceil(characters / 64));
}

/** Inline single-file excerpt card shown behind a folded file entry. */
export function estimateInlineExcerptHeight(excerpt: ExcerptGroup): number {
  const file = excerpt.files[0];
  const controls = file
    ? file.sources.reduce((total, source) => total + source.occurrences.length, 0)
    : 1;
  const chipRows = Math.max(1, Math.ceil(controls / 4));
  return (
    ESTIMATED_ROW_GAP + 14 + estimatePassageLines(excerpt) * 20 + 8 + chipRows * 28 + 8
  );
}

/** Genuine multi-file excerpt card (source files visible, pages disclosed). */
export function estimateMultiFileExcerptHeight(excerpt: ExcerptGroup): number {
  const heading = excerpt.files.length > 1 ? 22 : 0;
  const fileRows = excerpt.files.length * (40 + 4);
  return (
    ESTIMATED_ROW_GAP + 20 + heading + estimatePassageLines(excerpt) * 20 + 10 + fileRows + 8
  );
}

export function estimateRowHeight(row: ResultRow | undefined): number {
  if (!row) return ESTIMATED_DOCUMENT_ROW_HEIGHT;
  switch (row.type) {
    case "group":
      return ESTIMATED_DOCUMENT_ROW_HEIGHT;
    case "location":
      return ESTIMATED_ROW_GAP + 34 + row.location.occurrences.length * 26 + 8;
    case "excerpt-file":
      return ESTIMATED_EXCERPT_FILE_ROW_HEIGHT;
    case "excerpt-card":
      return estimateInlineExcerptHeight(row.excerpt);
    case "excerpt":
      return estimateMultiFileExcerptHeight(row.excerpt);
  }
}
