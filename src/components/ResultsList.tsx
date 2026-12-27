import { useEffect, useMemo, useRef, useState, type ReactNode, type RefObject } from "react";
import { useVirtualizer, type ReactVirtualizer } from "@tanstack/react-virtual";
import {
  ChevronDown,
  ChevronRight,
  FileSearch,
  Filter,
  LoaderCircle,
  Pencil,
  SearchX,
} from "lucide-react";
import type {
  DocumentHitGroup,
  DocumentSummary,
  LocationHitGroup,
  Occurrence,
  StageRecord,
  StageResult,
} from "../types";
import {
  estimateExcerptRowHeight,
  projectExcerptGroups,
  type ExcerptGroup,
  type ExcerptSource,
} from "../excerptGroups";
import {
  readResultsViewPreference,
  writeResultsViewPreference,
  type ResultsView,
} from "../resultsView";
import {
  FORMAT_LABEL,
  formatBytes,
  formatDate,
  fileStem,
  modeLabel,
  parentStageIdOf,
  plural,
  resultHeadline,
} from "../utils";
import type { SelectedHit } from "./EvidencePane";

interface ResultsListProps {
  result: StageResult;
  stages: StageRecord[];
  selectedHit: SelectedHit | null;
  onSelectHit: (hit: SelectedHit) => void;
  onEditStep: () => void;
  onSearchEntireLibrary: () => void;
  globalSearchBusy: boolean;
  controlsDisabled: boolean;
  documentFilter?: DocumentHitGroup | null;
  onClearDocumentFilter?: () => void;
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
  | { type: "excerpt"; excerpt: ExcerptGroup };

/** Builds the flat virtual rows for exactly one result-view mode. */
export function buildResultRows(
  view: ResultsView,
  visibleGroups: readonly DocumentHitGroup[],
  excerptGroups: readonly ExcerptGroup[],
  expanded: ReadonlySet<number>,
): ResultRow[] {
  if (view === "grouped") {
    return excerptGroups.map((excerpt) => ({ type: "excerpt", excerpt }));
  }
  const built: ResultRow[] = [];
  visibleGroups.forEach((group, groupIndex) => {
    built.push({ type: "group", groupIndex, group });
    if (expanded.has(groupIndex)) {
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
 * excerpt keys are prefixed so the two row models can never collide.
 */
export function resultRowKey(row: ResultRow): string {
  if (row.type === "group") return `group-${row.group.document.id}`;
  if (row.type === "location") return `location-${row.location.blockId}`;
  return `excerpt-${row.excerpt.key}`;
}

const excerptModelIds = new WeakMap<readonly ExcerptGroup[], number>();
let nextExcerptModelId = 1;

function excerptModelId(excerptGroups: readonly ExcerptGroup[]): number {
  const existing = excerptModelIds.get(excerptGroups);
  if (existing !== undefined) return existing;
  const id = nextExcerptModelId;
  nextExcerptModelId += 1;
  excerptModelIds.set(excerptGroups, id);
  return id;
}

interface VirtualResultsProps {
  rows: ResultRow[];
  scrollRef: RefObject<HTMLDivElement>;
  children: (virtualizer: ReactVirtualizer<HTMLDivElement, HTMLDivElement>) => ReactNode;
}

/**
 * Owns one virtualizer instance for one row model. ResultsList keys this
 * component by view + projected excerpt set, so a view switch or a changed
 * result/filter mounts fresh rows with a fresh measurement cache instead of
 * reusing heights from the previous model.
 */
function VirtualResults({ rows, scrollRef, children }: VirtualResultsProps) {
  const virtualizer = useVirtualizer<HTMLDivElement, HTMLDivElement>({
    count: rows.length,
    getScrollElement: () => scrollRef.current,
    estimateSize: (index) => {
      const row = rows[index];
      if (!row) return 88;
      if (row.type === "group") return 48;
      if (row.type === "location") return 88;
      return estimateExcerptRowHeight(row.excerpt);
    },
    // Rows shift index whenever a document expands or collapses. Key the
    // measurement cache by the row's stable identity (matching its React key)
    // so cached heights move with their rows instead of overlapping them.
    getItemKey: (index) => {
      const row = rows[index];
      return row ? resultRowKey(row) : index;
    },
    overscan: 6,
  });

  return (
    <div className="results-scroll" ref={scrollRef}>
      <div className="results-virtual" style={{ height: `${virtualizer.getTotalSize()}px` }}>
        {children(virtualizer)}
      </div>
    </div>
  );
}

export function ResultsList({
  result,
  stages,
  selectedHit,
  onSelectHit,
  onEditStep,
  onSearchEntireLibrary,
  globalSearchBusy,
  controlsDisabled,
  documentFilter = null,
  onClearDocumentFilter,
}: ResultsListProps) {
  const stage = stages.find((item) => item.id === result.stageId) ?? null;
  const parentStageId = parentStageIdOf(stage);
  const parentStage =
    parentStageId != null
      ? (stages.find((item) => item.id === parentStageId) ?? null)
      : null;
  const filteredGroup = documentFilter
    ? (result.groups.find((group) => group.document.id === documentFilter.document.id) ?? null)
    : null;
  const visibleGroups = useMemo(
    () => (filteredGroup ? [filteredGroup] : result.groups),
    [filteredGroup, result.groups],
  );
  const isFiltered = Boolean(filteredGroup);

  const [view, setView] = useState<ResultsView>(readResultsViewPreference);
  const [expanded, setExpanded] = useState<Set<number>>(new Set());
  const scrollRef = useRef<HTMLDivElement>(null);
  const excerptGroups = useMemo(() => projectExcerptGroups(visibleGroups), [visibleGroups]);
  const resetKey = `${result.stageId}:${result.matchedDocumentCount}:${result.totalOccurrences}:${visibleGroups
    .map((group) => group.document.id)
    .join(",")}`;

  useEffect(() => {
    const initial = new Set<number>();
    const count = Math.min(visibleGroups.length, visibleGroups.length <= 6 ? 6 : 4);
    for (let index = 0; index < count; index += 1) initial.add(index);
    setExpanded(initial);
    if (scrollRef.current) scrollRef.current.scrollTop = 0;
    // resetKey is the identity of this visible result set (stage + tree filter).
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [resetKey]);

  const rows = useMemo(() => {
    return buildResultRows(view, visibleGroups, excerptGroups, expanded);
  }, [view, excerptGroups, visibleGroups, expanded]);

  const toggleView = () => {
    const next: ResultsView = view === "grouped" ? "by-document" : "grouped";
    if (scrollRef.current) scrollRef.current.scrollTop = 0;
    setView(next);
    writeResultsViewPreference(next);
  };

  const toggleGroup = (index: number) => {
    setExpanded((previous) => {
      const next = new Set(previous);
      if (next.has(index)) next.delete(index);
      else next.add(index);
      return next;
    });
  };

  const isSelectedOccurrence = (blockId: number, occurrence: Occurrence) =>
    selectedHit?.blockId === blockId &&
    selectedHit.focusStart === occurrence.rawStart &&
    selectedHit.focusEnd === occurrence.rawEnd;

  const selectOccurrence = (
    document: DocumentSummary,
    location: LocationHitGroup,
    occurrence: Occurrence,
  ) => {
    onSelectHit({
      blockId: location.blockId,
      document,
      locator: location.locator,
      locatorLabel: location.locatorLabel,
      heading: location.heading,
      occurrences: location.occurrences,
      focusStart: occurrence.rawStart,
      focusEnd: occurrence.rawEnd,
      stageId: result.stageId,
      query: result.query,
      mode: result.mode,
      matchCase: result.matchCase,
    });
  };

  const scopeIsLibrary = result.scopeKind === "library";
  const scopeCount = result.scopeDocumentCount;
  const reductionPercent =
    scopeCount > 0 ? Math.round((result.removedDocumentCount / scopeCount) * 100) : 0;
  const remainingPercent = scopeCount > 0 ? (result.matchedDocumentCount / scopeCount) * 100 : 0;
  return (
    <section
      className={`results-shell ${result.groups.length > 0 ? "has-results" : "no-results-shell"}`}
      aria-label="Search results"
    >
      <div className="stage-summary">
        <div className="stage-summary-main">
          <div className="stage-summary-head">
            <div className="stage-kicker">
              Search result <span className="dot-separator">·</span>{" "}
              {modeLabel(result.mode, result.matchCase)}
            </div>
            <div className="stage-summary-actions">
              <button
                type="button"
                className="button button-secondary button-small"
                onClick={onEditStep}
                disabled={controlsDisabled}
              >
                <Pencil size={14} /> Edit this search
              </button>
            </div>
          </div>
          <div className="stage-summary-title">
            <div className="stage-query" title={result.query}>
              {result.query}
            </div>
            <h2 className="result-headline">{resultHeadline(result)}</h2>
          </div>
          <div className="stage-summary-scope">
            <p className="result-subline">
              {scopeIsLibrary ? (
                <>
                  Searched all <strong>{plural(scopeCount, "searchable document")}</strong> in this
                  library
                </>
              ) : (
                <>
                  Searched every indexed location in the{" "}
                  <strong>{plural(scopeCount, "document")}</strong>{" "}
                  {parentStage ? (
                    <>
                      matched by <strong>“{parentStage.query}”</strong>
                    </>
                  ) : (
                    "inside the parent search"
                  )}
                </>
              )}
              <span className="dot-separator"> · </span>
              <strong>{result.removedDocumentCount} removed</strong>
              {scopeCount > 0 && ` (${reductionPercent}% narrower)`}
            </p>
            <div className="stage-meter-row">
              <div className="narrow-meter" aria-hidden="true">
                <div className="narrow-meter-fill" style={{ width: `${remainingPercent}%` }} />
              </div>
              <div className="narrow-meter-labels sr-only">
                <span>{scopeCount} candidate documents in scope</span>
                <span>{result.matchedDocumentCount} matched this search</span>
              </div>
            </div>
            {result.formatBreakdown.length > 0 && (
              <div className="format-breakdown" aria-label="Format breakdown">
                {result.formatBreakdown.map((item) => (
                  <span key={item.format} className={`format-chip format-chip-${item.format}`}>
                    <span className={`format-badge format-${item.format}`}>
                      {FORMAT_LABEL[item.format]}
                    </span>
                    {plural(item.documents, "document")} ·{" "}
                    {plural(item.occurrences, "match", "matches")} on{" "}
                    {plural(item.locations, "location")}
                  </span>
                ))}
              </div>
            )}
          </div>
        </div>
      </div>

      {filteredGroup && (
        <div className="document-filter-bar" role="status">
          <span className="document-filter-copy">
            <Filter size={14} aria-hidden="true" />
            <span>
              Viewing matches in{" "}
              <strong title={filteredGroup.document.relativePath}>
                {filteredGroup.document.displayName}
              </strong>
            </span>
            <span className="document-filter-facts">
              {plural(filteredGroup.occurrenceCount, "match", "matches")} ·{" "}
              {plural(filteredGroup.locationCount, "location")} · Copy and export still cover the
              whole search
            </span>
          </span>
          <button
            type="button"
            className="button button-secondary button-small"
            onClick={() => onClearDocumentFilter?.()}
          >
            Show all results for this search
          </button>
        </div>
      )}

      {result.groups.length === 0 ? (
        <div className="no-results" role="status">
          <span className="no-results-icon" aria-hidden="true">
            <SearchX size={26} />
          </span>
          <h2>
            {scopeIsLibrary
              ? "No matches in the entire library"
              : `No matches in these ${plural(scopeCount, "document")}`}
          </h2>
          <p>
            <strong>“{result.query}”</strong> was searched as{" "}
            {result.mode === "exact" ? "an exact, whole-word phrase" : "a word-family prefix"}
            {result.matchCase ? " with Match case on" : ""} across the full extracted text of{" "}
            {plural(scopeCount, "document")}. No document matched.
          </p>
          <ul className="no-results-tips">
            <li>Check the spelling, or turn off Match case.</li>
            <li>
              {result.mode === "exact"
                ? "For word endings, try Word family with a prefix."
                : "Word family matches the start of a word only."}
            </li>
            {!scopeIsLibrary && (
              <li>The wording may exist elsewhere in the library, outside this narrowed set.</li>
            )}
          </ul>
          <div className="no-results-actions">
            {!scopeIsLibrary ? (
              <button
                type="button"
                className="button button-primary"
                onClick={onSearchEntireLibrary}
                disabled={globalSearchBusy}
              >
                {globalSearchBusy ? <LoaderCircle size={16} className="spin" /> : null}
                Search entire library
              </button>
            ) : null}
            <button
              type="button"
              className={`button ${scopeIsLibrary ? "button-primary" : "button-secondary"}`}
              onClick={onEditStep}
              disabled={controlsDisabled}
            >
              <Pencil size={15} /> Edit this search
            </button>
          </div>
          {!scopeIsLibrary && (
            <p className="no-results-footnote">
              Searching the entire library adds a new branch from All documents. This branch stays
              in the tree.
            </p>
          )}
        </div>
      ) : (
        <>
          <div className="results-toolbar">
            <span className="results-toolbar-label">
              <FileSearch size={15} aria-hidden="true" />
              {view === "grouped"
                ? "Grouped excerpts"
                : isFiltered
                  ? "Matches in this document"
                  : "Matches by document"}
            </span>
            <span className="results-toolbar-hint">Select a passage to preview evidence</span>
            <div className="results-toolbar-actions">
              {view === "by-document" && (
                <>
                  <button
                    type="button"
                    className="text-button"
                    onClick={() =>
                      setExpanded(new Set(visibleGroups.map((_, index) => index)))
                    }
                  >
                    Expand all
                  </button>
                  <span aria-hidden="true">·</span>
                  <button
                    type="button"
                    className="text-button"
                    onClick={() => setExpanded(new Set())}
                  >
                    Collapse all
                  </button>
                  <span aria-hidden="true">·</span>
                </>
              )}
              <button
                type="button"
                className="text-button results-view-toggle"
                aria-pressed={view === "by-document"}
                onClick={toggleView}
              >
                By document
              </button>
            </div>
          </div>
          <VirtualResults
            key={`${view}:${excerptModelId(excerptGroups)}`}
            rows={rows}
            scrollRef={scrollRef}
          >
            {(virtualizer) =>
              virtualizer.getVirtualItems().map((virtualRow) => {
                const row = rows[virtualRow.index];
                if (!row) return null;
                if (row.type === "group") {
                  const isExpanded = expanded.has(row.groupIndex);
                  const doc = row.group.document;
                  return (
                    <div
                      key={`group-${doc.id}`}
                      data-index={virtualRow.index}
                      ref={virtualizer.measureElement}
                      className="result-virtual-row"
                      style={{ transform: `translateY(${virtualRow.start}px)` }}
                    >
                      <div className={`doc-group ${isExpanded ? "is-expanded" : ""}`}>
                        <button
                          type="button"
                          className="doc-group-header"
                          aria-expanded={isExpanded}
                          onClick={() => toggleGroup(row.groupIndex)}
                          data-testid="result-document"
                          data-document-name={doc.displayName}
                        >
                          <span className="doc-expand-icon" aria-hidden="true">
                            {isExpanded ? <ChevronDown size={18} /> : <ChevronRight size={18} />}
                          </span>
                          <span className={`format-badge format-${doc.format ?? "unknown"}`}>
                            {doc.format ? FORMAT_LABEL[doc.format] : "FILE"}
                          </span>
                          <span className="doc-group-text">
                            <span className="doc-group-name" title={doc.displayName}>
                              {doc.displayName}
                            </span>
                            <span className="doc-group-path" title={doc.relativePath}>
                              {doc.relativePath}
                            </span>
                          </span>
                          <span className="doc-group-meta">
                            <span className="doc-group-facts">
                              {formatBytes(doc.sizeBytes)} · Modified {formatDate(doc.modifiedIso)}
                            </span>
                            <span className="doc-group-status">Searchable</span>
                          </span>
                          <span className="doc-group-counts">
                            <strong>{plural(row.group.occurrenceCount, "match", "matches")}</strong>
                            <span>{plural(row.group.locationCount, "location")}</span>
                          </span>
                        </button>
                        {!isExpanded && (
                          <div className="doc-group-peek" aria-hidden="true">
                            {row.group.locations[0]?.locatorLabel}
                            {row.group.locationCount > 1 &&
                              ` + ${row.group.locationCount - 1} more`}{" "}
                            · {row.group.locations[0]?.occurrences[0]?.matchedText}
                          </div>
                        )}
                      </div>
                    </div>
                  );
                }
                if (row.type === "excerpt") {
                  const excerpt = row.excerpt;
                  const representativeSelected = isSelectedOccurrence(
                    excerpt.location.blockId,
                    excerpt.occurrence,
                  );
                  const excerptSelected = excerpt.sources.some((source) =>
                    isSelectedOccurrence(source.location.blockId, source.occurrence),
                  );
                  const sourceIsSelected = (source: ExcerptSource) =>
                    isSelectedOccurrence(source.location.blockId, source.occurrence);
                  return (
                    <div
                      key={`excerpt-${excerpt.key}`}
                      data-index={virtualRow.index}
                      ref={virtualizer.measureElement}
                      className="result-virtual-row"
                      style={{ transform: `translateY(${virtualRow.start}px)` }}
                    >
                      <div
                        className={`excerpt-card ${excerptSelected ? "is-selected" : ""}`}
                        data-testid="result-excerpt"
                        data-excerpt-key={excerpt.key}
                      >
                        <button
                          type="button"
                          className={`excerpt-passage ${
                            representativeSelected ? "is-focused" : ""
                          }`}
                          onClick={() =>
                            selectOccurrence(
                              excerpt.document,
                              excerpt.location,
                              excerpt.occurrence,
                            )
                          }
                        >
                          <span className="snippet-text excerpt-text">
                            {excerpt.occurrence.contextBefore}
                            <mark>{excerpt.occurrence.matchedText}</mark>
                            {excerpt.occurrence.contextAfter}
                          </span>
                        </button>
                        <div className="excerpt-support">
                          <div className="excerpt-meta">
                            Found in {plural(excerpt.documentCount, "document")}
                          </div>
                          <div className="excerpt-meta">
                            Sources ({excerpt.sources.length})
                          </div>
                          <div className="excerpt-sources">
                            {excerpt.sources.map((source) => {
                              const sourceSelected = sourceIsSelected(source);
                              return (
                                <button
                                  type="button"
                                  key={`${source.document.id}-${source.location.blockId}`}
                                  className={`excerpt-source ${
                                    sourceSelected ? "is-selected" : ""
                                  }`}
                                  onClick={() =>
                                    selectOccurrence(
                                      source.document,
                                      source.location,
                                      source.occurrence,
                                    )
                                  }
                                  data-testid="result-excerpt-source"
                                  data-document-name={source.document.displayName}
                                  data-locator-label={source.location.locatorLabel}
                                >
                                  <span
                                    className={`tree-doc-format excerpt-source-format format-${
                                      source.document.format ?? "unknown"
                                    }`}
                                  >
                                    {source.document.format
                                      ? FORMAT_LABEL[source.document.format]
                                      : "FILE"}
                                  </span>
                                  {" "}
                                  <span
                                    className="excerpt-source-name"
                                    title={source.document.displayName}
                                  >
                                    {fileStem(source.document.displayName)}
                                  </span>
                                  <span className="excerpt-source-separator" aria-hidden="true">
                                    {" · "}
                                  </span>
                                  <span className="excerpt-source-locator">
                                    {source.location.locatorLabel}
                                  </span>
                                </button>
                              );
                            })}
                          </div>
                        </div>
                      </div>
                    </div>
                  );
                }
                const { location, group } = row;
                const locationSelected = selectedHit?.blockId === location.blockId;
                const nextRow = rows[virtualRow.index + 1];
                const isLastInGroup =
                  !nextRow || nextRow.type !== "location" || nextRow.groupIndex !== row.groupIndex;
                return (
                  <div
                    key={`location-${location.blockId}`}
                    data-index={virtualRow.index}
                    ref={virtualizer.measureElement}
                    className="result-virtual-row"
                    style={{ transform: `translateY(${virtualRow.start}px)` }}
                  >
                    <div
                      className={`location-card ${locationSelected ? "is-selected" : ""} ${
                        isLastInGroup ? "is-last" : ""
                      }`}
                      data-testid="result-location"
                      data-locator-label={location.locatorLabel}
                    >
                      <button
                        type="button"
                        className="location-header"
                        onClick={() =>
                          selectOccurrence(group.document, location, location.occurrences[0])
                        }
                        aria-label={`${location.locatorLabel}, ${plural(
                          location.occurrenceCount,
                          "match",
                          "matches",
                        )}. Preview evidence.`}
                      >
                        <span className="location-spine" aria-hidden="true" />
                        <span className="location-title">
                          <strong>{location.locatorLabel}</strong>
                          {location.heading && (
                            <span className="location-section">Section: {location.heading}</span>
                          )}
                        </span>
                        <span className="location-count">
                          {plural(location.occurrenceCount, "match", "matches")} here
                        </span>
                      </button>
                      <div className="snippet-list">
                        {location.occurrences.map((occurrence) => {
                          const focused =
                            locationSelected &&
                            selectedHit?.focusStart === occurrence.rawStart &&
                            selectedHit?.focusEnd === occurrence.rawEnd;
                          return (
                            <button
                              type="button"
                              key={`${location.blockId}-${occurrence.indexAtLocation}`}
                              className={`snippet-line ${focused ? "is-focused" : ""}`}
                              onClick={() =>
                                selectOccurrence(group.document, location, occurrence)
                              }
                            >
                              <span className="snippet-number" aria-hidden="true">
                                {occurrence.indexAtLocation}
                              </span>
                              <span className="snippet-text">
                                {occurrence.contextBefore}
                                <mark>{occurrence.matchedText}</mark>
                                {occurrence.contextAfter}
                              </span>
                            </button>
                          );
                        })}
                      </div>
                    </div>
                  </div>
                );
              })
            }
          </VirtualResults>
        </>
      )}
    </section>
  );
}
