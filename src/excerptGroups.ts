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
 */
export interface ExcerptSource {
  document: DocumentSummary;
  location: LocationHitGroup;
  occurrence: Occurrence;
  occurrences: Occurrence[];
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
  documentCount: number;
}

interface ExcerptGroupDraft {
  group: ExcerptGroup;
  sourcesByLocation: Map<string, ExcerptSource>;
  documentIds: Set<string>;
}

function sourceLocationKey(document: DocumentSummary, location: LocationHitGroup): string {
  // Block ids are already unique, and including the document id keeps the
  // projection correct even for synthetic fixtures that reuse a block id.
  return `${document.id}\u0000${location.blockId}`;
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
            documentCount: 0,
          };
          draft = {
            group,
            sourcesByLocation: new Map<string, ExcerptSource>(),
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
          };
          draft.sourcesByLocation.set(locationKey, source);
          draft.group.sources.push(source);
          if (!draft.documentIds.has(document.id)) {
            draft.documentIds.add(document.id);
            draft.group.documentCount += 1;
          }
        }
        // Coalesce repeated same-key hits at one location into the existing
        // source row while keeping every occurrence accounted for.
        source.occurrences.push(occurrence);
      }
    }
  }

  return drafts.map((draft) => draft.group);
}

/**
 * Initial virtual-row height estimate for a grouped card. It follows the card
 * structure (wrapped excerpt lines plus fixed supporting rows and one line per
 * source); the virtualizer replaces it with the measured height after render.
 */
export function estimateExcerptRowHeight(
  group: Pick<ExcerptGroup, "occurrence" | "sources">,
): number {
  const { contextBefore, matchedText, contextAfter } = group.occurrence;
  const visibleCharacters = contextBefore.length + matchedText.length + contextAfter.length;
  const estimatedLines = Math.max(1, Math.ceil(visibleCharacters / 84));
  const cardChrome = 7 + 4 + 7 + 8 + 1;
  const excerptLine = 23.2;
  const metadataLines = 2 * (11.5 * 1.45);
  const sourcesHeadingGap = 4;
  const sourceRow = 2 * 12.5 * 1.5 + 4;
  return (
    cardChrome +
    estimatedLines * excerptLine +
    metadataLines +
    sourcesHeadingGap +
    group.sources.length * sourceRow
  );
}
