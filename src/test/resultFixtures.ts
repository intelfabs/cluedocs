import type {
  DocumentHitGroup,
  DocumentSummary,
  LocationHitGroup,
  Occurrence,
  StageResult,
} from "../types";

export function makeDocument(
  id: string,
  displayName = `${id}.docx`,
  overrides: Partial<DocumentSummary> = {},
): DocumentSummary {
  return {
    id,
    libraryId: "library-1",
    sourceId: "source-1",
    path: `C:\\Research\\${displayName}`,
    relativePath: `archive/${displayName}`,
    displayName,
    format: "docx",
    extension: "docx",
    sizeBytes: 4096,
    modifiedNs: 1,
    modifiedIso: "2026-12-26T12:00:00Z",
    status: "indexed",
    statusDetail: null,
    pageCount: null,
    blockCount: 10,
    textChars: 2000,
    extractedAt: "2026-12-26T12:00:00Z",
    indexedAt: "2026-12-26T12:00:00Z",
    ...overrides,
  };
}

export function makeOccurrence(
  options: Partial<Occurrence> & { excerptKey: number },
): Occurrence {
  const rawStart = options.rawStart ?? 0;
  const matchedText = options.matchedText ?? "invite";
  const rawEnd = options.rawEnd ?? rawStart + matchedText.length;
  return {
    indexAtLocation: 1,
    indexInDocument: 1,
    normalizedStart: options.normalizedStart ?? rawStart,
    normalizedEnd: options.normalizedEnd ?? rawEnd,
    rawStart,
    rawEnd,
    matchedText,
    contextBefore: "…we design experiments to find ",
    contextAfter: " answers. Human happiness is a major field of study…",
    ...options,
  };
}

export function makeLocation(
  blockId: number,
  occurrences: Occurrence[],
  overrides: Partial<LocationHitGroup> = {},
): LocationHitGroup {
  return {
    blockId,
    ordinal: blockId,
    locator: { kind: "docx_paragraph", paragraph: blockId },
    locatorLabel: `Paragraph ${blockId}`,
    heading: null,
    occurrenceCount: occurrences.length,
    occurrences,
    ...overrides,
  };
}

export function makeDocumentGroup(
  document: DocumentSummary,
  locations: LocationHitGroup[],
): DocumentHitGroup {
  return {
    document,
    locationCount: locations.length,
    occurrenceCount: locations.reduce(
      (total, location) => total + location.occurrences.length,
      0,
    ),
    locations,
  };
}

export function makeStageResult(
  groups: DocumentHitGroup[],
  overrides: Partial<StageResult> = {},
): StageResult {
  return {
    stageId: "stage-1",
    investigationId: "investigation-1",
    query: "invite",
    mode: "exact",
    matchCase: false,
    scopeKind: "library",
    scopeDocumentCount: 8,
    matchedDocumentCount: groups.length,
    matchedLocationCount: groups.reduce((total, group) => total + group.locations.length, 0),
    totalOccurrences: groups.reduce((total, group) => total + group.occurrenceCount, 0),
    removedDocumentCount: Math.max(0, 8 - groups.length),
    formatBreakdown: [],
    groups,
    ...overrides,
  };
}
