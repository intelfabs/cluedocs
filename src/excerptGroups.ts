import type {
  DocumentHitGroup,
  DocumentSummary,
  LocationHitGroup,
  Occurrence,
} from "./types";

/**
 * One independently selectable source row inside an excerpt group.
 * `occurrences` retains every same-group occurrence contributed by this
 * document location; `occurrence` is always the first one and the click target.
 * Owner metadata is carried through untouched from its DocumentHitGroup.
 */
export interface ExcerptSource {
  document: DocumentSummary;
  location: LocationHitGroup;
  occurrence: Occurrence;
  occurrences: Occurrence[];
  ownerLibraryIds?: string[];
  versionMismatch?: boolean;
}

/**
 * One distinct document inside an excerpt card, in first-appearance order.
 * `sources` are that document's locations for this excerpt; every location
 * and every repeated occurrence stays addressable.
 */
export interface ExcerptFileGroup {
  document: DocumentSummary;
  sources: ExcerptSource[];
  occurrenceCount: number;
  ownerLibraryIds?: string[];
  versionMismatch?: boolean;
}

/**
 * A distinct visible excerpt and every document location that rendered it.
 */
export interface ExcerptGroup {
  key: number;
  document: DocumentSummary;
  location: LocationHitGroup;
  occurrence: Occurrence;
  sources: ExcerptSource[];
  /** One entry per distinct document in first-appearance order. */
  files: ExcerptFileGroup[];
  documentCount: number;
  ownerLibraryIds?: string[];
  versionMismatch?: boolean;
}

interface ExcerptGroupDraft {
  group: ExcerptGroup;
  sourcesByLocation: Map<string, ExcerptSource>;
  filesByDocument: Map<string, ExcerptFileGroup>;
  documentIds: Set<string>;
}

function sourceLocationKey(document: DocumentSummary, location: LocationHitGroup): string {
  // Block ids are already unique, and including the document id keeps the
  // projection correct even for synthetic fixtures that reuse a block id.
  return `${document.id}\u0000${location.blockId}`;
}

/**
 * Groups a flat, first-appearance-ordered source list into one card section per
 * distinct document. Pure projection: the input is not mutated and repeated
 * occurrences stay inside the one source they belong to.
 */
export function groupExcerptFiles(sources: readonly ExcerptSource[]): ExcerptFileGroup[] {
  const files: ExcerptFileGroup[] = [];
  const byDocument = new Map<string, ExcerptFileGroup>();
  for (const source of sources) {
    let file = byDocument.get(source.document.id);
    if (!file) {
      file = {
        document: source.document,
        sources: [],
        occurrenceCount: 0,
        ...(source.ownerLibraryIds !== undefined
          ? { ownerLibraryIds: source.ownerLibraryIds }
          : {}),
        ...(source.versionMismatch ? { versionMismatch: true } : {}),
      };
      byDocument.set(source.document.id, file);
      files.push(file);
    }
    file.sources.push(source);
    file.occurrenceCount += source.occurrences.length;
  }
  return files;
}

/**
 * Projects raw document -> location -> occurrence groups into cards ordered by
 * each excerpt's first appearance. The input is never mutated and every raw
 * occurrence is retained exactly once in one source's `occurrences` array.
 */
export function projectExcerptGroups(
  documentGroups: readonly DocumentHitGroup[],
): ExcerptGroup[] {
  const drafts: ExcerptGroupDraft[] = [];
  const byExcerptKey = new Map<number, ExcerptGroupDraft>();

  for (const documentGroup of documentGroups) {
    const { document } = documentGroup;
    for (const location of documentGroup.locations) {
      for (const occurrence of location.occurrences) {
        let draft = byExcerptKey.get(occurrence.excerptKey);
        if (!draft) {
          const group: ExcerptGroup = {
            key: occurrence.excerptKey,
            document,
            location,
            occurrence,
            sources: [],
            files: [],
            documentCount: 0,
            ...(documentGroup.ownerLibraryIds !== undefined
              ? { ownerLibraryIds: documentGroup.ownerLibraryIds }
              : {}),
            ...(documentGroup.versionMismatch ? { versionMismatch: true } : {}),
          };
          draft = {
            group,
            sourcesByLocation: new Map<string, ExcerptSource>(),
            filesByDocument: new Map<string, ExcerptFileGroup>(),
            documentIds: new Set<string>(),
          };
          byExcerptKey.set(occurrence.excerptKey, draft);
          drafts.push(draft);
        }

        const locationKey = sourceLocationKey(document, location);
        let source = draft.sourcesByLocation.get(locationKey);
        if (!source) {
          source = {
            document,
            location,
            occurrence,
            occurrences: [],
            ...(documentGroup.ownerLibraryIds !== undefined
              ? { ownerLibraryIds: documentGroup.ownerLibraryIds }
              : {}),
            ...(documentGroup.versionMismatch ? { versionMismatch: true } : {}),
          };
          draft.sourcesByLocation.set(locationKey, source);
          draft.group.sources.push(source);

          let file = draft.filesByDocument.get(document.id);
          if (!file) {
            file = {
              document,
              sources: [],
              occurrenceCount: 0,
              ...(documentGroup.ownerLibraryIds !== undefined
                ? { ownerLibraryIds: documentGroup.ownerLibraryIds }
                : {}),
              ...(documentGroup.versionMismatch ? { versionMismatch: true } : {}),
            };
            draft.filesByDocument.set(document.id, file);
            draft.group.files.push(file);
          }
          file.sources.push(source);

          if (!draft.documentIds.has(document.id)) {
            draft.documentIds.add(document.id);
            draft.group.documentCount += 1;
          }
        }
        // Coalesce repeated same-key hits at one location into the existing
        // source row while keeping every occurrence accounted for. The owning
        // file section counts each occurrence because each stays selectable.
        source.occurrences.push(occurrence);
        const file = draft.filesByDocument.get(document.id);
        if (file) file.occurrenceCount += 1;
      }
    }
  }

  return drafts.map((draft) => draft.group);
}

/**
 * Initial virtual-row height estimate for a grouped card. It follows the card
 * structure (wrapped excerpt lines, one file row with its locator controls per
 * distinct document, multi-document heading and the trailing row gap); the
 * virtualizer replaces it with the measured height after render.
 */
export function estimateExcerptRowHeight(
  group: Pick<ExcerptGroup, "occurrence" | "sources">,
): number {
  const { contextBefore, matchedText, contextAfter } = group.occurrence;
  const visibleCharacters = contextBefore.length + matchedText.length + contextAfter.length;
  const estimatedLines = Math.max(1, Math.ceil(visibleCharacters / 84));
  const files = groupExcerptFiles(group.sources);

  const cardPaddingAndBorder = 10 + 10 + 2;
  const trailingRowGap = 10;
  const excerptLine = 23.2;
  const passagePadding = 10;
  const multiDocumentHeading = files.length > 1 ? 22 : 0;
  const fileRow = 44;
  const fileRowGap = 4;
  const locatorControl = 26;
  const locatorRowPadding = 4;

  let fileSections = 0;
  for (const file of files) {
    // One control per occurrence: the locator opens the first occurrence at a
    // location and each repeated occurrence gets its own selectable control.
    fileSections += fileRow + fileRowGap + file.occurrenceCount * locatorControl + locatorRowPadding;
  }

  return (
    cardPaddingAndBorder +
    trailingRowGap +
    multiDocumentHeading +
    estimatedLines * excerptLine +
    passagePadding +
    fileSections
  );
}
