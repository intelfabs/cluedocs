import {
  useEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
  type RefObject,
} from "react";
import { useVirtualizer, type ReactVirtualizer } from "@tanstack/react-virtual";
import {
  Check,
  ChevronDown,
  ChevronRight,
  FileSearch,
  Filter,
  LoaderCircle,
  MapPin,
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
  type ExcerptFileGroup,
  type ExcerptGroup,
} from "../excerptGroups";
import {
  readResultsViewPreference,
  writeResultsViewPreference,
  type ResultsView,
} from "../resultsView";
import {
  compactFileName,
  folderPathLabel,
  formatTileLabel,
  libraryOwnerLabels,
} from "../resultCards";
import {
  FORMAT_LABEL,
  modeLabel,
  parentStageIdOf,
  plural,
  resultHeadline,
} from "../utils";
import type { SelectedHit } from "./EvidencePane";
import "./ResultsList.css";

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
  /** Optional display names for combined-scope owner ids. */
  libraryNames?: Record<string, string>;
  /** Set to "All libraries" when this result belongs to the combined scope. */
  scopeLabel?: string | null;
}

/** Extra owner metadata carried from a hit group into the evidence pane. */
type HitOwners = { ownerLibraryIds?: string[]; versionMismatch?: boolean };

type OccurrencePicker = (
  document: DocumentSummary,
  location: LocationHitGroup,
  occurrence: Occurrence,
  owners?: HitOwners,
) => void;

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
 *
 * Row heights include the trailing card gap: gap rows carry it as bottom
 * padding on the measured `.result-virtual-row`, joined card segments carry
 * none, so measured heights always match the rendered geometry.
 */
function VirtualResults({ rows, scrollRef, children }: VirtualResultsProps) {
  const virtualizer = useVirtualizer<HTMLDivElement, HTMLDivElement>({
    count: rows.length,
    getScrollElement: () => scrollRef.current,
    estimateSize: (index) => {
      const row = rows[index];
      if (!row) return 98;
      if (row.type === "group") return 66;
      if (row.type === "location") return 102;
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

  // Expansion/collapse keeps the same row identity but can change a row's
  // height (a joined header loses its trailing gap, the peek row disappears).
  // Re-read every mounted row's real height whenever the row model changes so
  // gaps stay correct even when no ResizeObserver notification arrives (the
  // library's manual measureElement returns the cached size, so push the
  // measured height through resizeItem instead of relying on it).
  useEffect(() => {
    const host = scrollRef.current;
    if (!host) return;
    host
      .querySelectorAll<HTMLElement>(".result-virtual-row[data-row-key]")
      .forEach((element) => {
        const index = Number(element.getAttribute("data-index"));
        if (!Number.isInteger(index) || index < 0) return;
        const measured = element.offsetHeight;
        if (measured > 0) virtualizer.resizeItem(index, measured);
      });
  }, [rows, scrollRef, virtualizer]);

  return (
    <div className="results-scroll" ref={scrollRef}>
      <div className="results-virtual" style={{ height: `${virtualizer.getTotalSize()}px` }}>
        {children(virtualizer)}
      </div>
    </div>
  );
}

function occurrenceIsFocused(
  selectedHit: SelectedHit | null,
  blockId: number,
  occurrence: Occurrence,
): boolean {
  return (
    selectedHit?.blockId === blockId &&
    selectedHit.focusStart === occurrence.rawStart &&
    selectedHit.focusEnd === occurrence.rawEnd
  );
}

function sourceIsFocused(selectedHit: SelectedHit | null, source: ExcerptFileGroup["sources"][number]) {
  return source.occurrences.some((occurrence) =>
    occurrenceIsFocused(selectedHit, source.location.blockId, occurrence),
  );
}

function fileIsFocused(selectedHit: SelectedHit | null, file: ExcerptFileGroup): boolean {
  return file.sources.some((source) => sourceIsFocused(selectedHit, source));
}

interface FileIdentityProps {
  document: DocumentSummary;
  ownerLibraryIds?: string[];
  versionMismatch?: boolean;
  libraryNames?: Record<string, string>;
}

/**
 * Shared file identity for grouped file rows and By document headers: fixed
 * neutral format tile, full semibold filename including its extension, quieter
 * folder path, separate owner badges (combined scope only) and the version
 * mismatch flag when the backend supplies one.
 */
function FileIdentity({
  document,
  ownerLibraryIds,
  versionMismatch,
  libraryNames,
}: FileIdentityProps) {
  const displayName = document.displayName;
  const compact = compactFileName(displayName);
  const extreme = compact !== displayName;
  const folder = folderPathLabel(document.relativePath, displayName);
  const owners = libraryOwnerLabels(ownerLibraryIds, libraryNames);
  const formatLabel = formatTileLabel(document.format);
  return (
    <span className="result-file-identity" data-testid="result-file-identity">
      <span
        className="result-format-tile"
        data-format={document.format ?? "unknown"}
        aria-hidden="true"
      >
        {formatLabel}
      </span>
      <span className="result-file-text">
        <span className="sr-only">{formatLabel} file: </span>
        <span
          className={`result-file-name${extreme ? " is-extreme" : ""}`}
          data-testid="result-file-name"
          data-full-name={displayName}
        >
          {extreme ? (
            <>
              <span className="result-file-name-compact" aria-hidden="true">
                {compact}
              </span>
              <span className="result-file-name-full sr-only">{displayName}</span>
            </>
          ) : (
            displayName
          )}
        </span>
        {(folder || owners.length > 0 || versionMismatch) && (
          <span className="result-file-subline">
            {folder && (
              <span className="result-file-folder" data-testid="result-file-folder">
                {folder}
              </span>
            )}
            {owners.map((owner) => (
              <span
                className="result-owner-badge"
                data-testid="result-owner-badge"
                data-library-id={owner.id}
                key={owner.id}
              >
                {owner.label}
              </span>
            ))}
            {versionMismatch && (
              <span className="result-version-flag" data-testid="result-version-flag">
                Owner versions differ
              </span>
            )}
          </span>
        )}
      </span>
    </span>
  );
}

interface LocatorControlsProps {
  file: ExcerptFileGroup;
  selectedHit: SelectedHit | null;
  onSelectOccurrence: OccurrencePicker;
}

/**
 * Every selectable location and repeated occurrence of one excerpt inside one
 * file. The locator button opens the first occurrence at its location; each
 * additional same-key occurrence at that location gets its own control so no
 * evidence is lost. These are sibling controls of the file row, never nested
 * inside its button.
 */
function LocatorControls({ file, selectedHit, onSelectOccurrence }: LocatorControlsProps) {
  return (
    <div
      className="result-locator-list"
      role="group"
      aria-label={`Matches in ${file.document.displayName}`}
    >
      {file.sources.map((source) => {
        const { location, occurrence } = source;
        const locatorFocused = occurrenceIsFocused(selectedHit, location.blockId, occurrence);
        const owners: HitOwners = {
          ownerLibraryIds: file.ownerLibraryIds,
          versionMismatch: file.versionMismatch,
        };
        return (
          <span className="result-locator-group" key={`${file.document.id}-${location.blockId}`}>
            <button
              type="button"
              className={`result-locator${locatorFocused ? " is-selected" : ""}`}
              data-testid="result-locator"
              data-document-name={file.document.displayName}
              data-locator-label={location.locatorLabel}
              data-block-id={location.blockId}
              aria-current={locatorFocused ? "true" : undefined}
              onClick={() => onSelectOccurrence(file.document, location, occurrence, owners)}
            >
              <MapPin size={12} aria-hidden="true" />
              <span className="result-locator-label">{location.locatorLabel}</span>
              {locatorFocused && (
                <Check className="result-current-mark" size={12} aria-hidden="true" />
              )}
            </button>
            {source.occurrences.slice(1).map((extra) => {
              const extraFocused = occurrenceIsFocused(selectedHit, location.blockId, extra);
              return (
                <button
                  type="button"
                  key={`${location.blockId}-${extra.indexAtLocation}-${extra.rawStart}`}
                  className={`result-occurrence${extraFocused ? " is-focused" : ""}`}
                  data-testid="result-occurrence"
                  data-document-name={file.document.displayName}
                  data-locator-label={location.locatorLabel}
                  data-block-id={location.blockId}
                  data-occurrence-index={extra.indexAtLocation}
                  aria-label={`${location.locatorLabel}, match ${extra.indexAtLocation}`}
                  aria-current={extraFocused ? "true" : undefined}
                  onClick={() => onSelectOccurrence(file.document, location, extra, owners)}
                >
                  <span className="result-occurrence-label">
                    Match {extra.indexAtLocation}
                  </span>
                  {extraFocused && (
                    <Check className="result-current-mark" size={12} aria-hidden="true" />
                  )}
                </button>
              );
            })}
          </span>
        );
      })}
    </div>
  );
}

interface GroupedFileRowProps extends LocatorControlsProps {
  libraryNames?: Record<string, string>;
}

/** Full-width file row: opens this file's first applicable hit. */
function GroupedFileRow({
  file,
  selectedHit,
  libraryNames,
  onSelectOccurrence,
}: GroupedFileRowProps) {
  const focused = fileIsFocused(selectedHit, file);
  const first = file.sources[0];
  if (!first) return null;
  return (
    <button
      type="button"
      className={`result-file-row excerpt-source${focused ? " is-selected" : ""}`}
      data-testid="result-excerpt-source"
      data-document-name={file.document.displayName}
      data-locator-label={first.location.locatorLabel}
      data-file-row="grouped"
      aria-current={focused ? "true" : undefined}
      onClick={() =>
        onSelectOccurrence(file.document, first.location, first.occurrence, {
          ownerLibraryIds: file.ownerLibraryIds,
          versionMismatch: file.versionMismatch,
        })
      }
    >
      <FileIdentity
        document={file.document}
        ownerLibraryIds={file.ownerLibraryIds}
        versionMismatch={file.versionMismatch}
        libraryNames={libraryNames}
      />
      {focused && (
        <span className="result-row-cue" aria-hidden="true">
          <Check size={13} />
          <span>Selected</span>
        </span>
      )}
    </button>
  );
}

interface GroupedExcerptCardProps {
  excerpt: ExcerptGroup;
  selectedHit: SelectedHit | null;
  libraryNames?: Record<string, string>;
  onSelectOccurrence: OccurrencePicker;
}

/**
 * One grouped excerpt card.
 * - One document: its file row (and every selectable locator/occurrence) sits
 *   above the passage.
 * - Several documents: "Same passage in N documents", then the passage, then
 *   one full-width file row per distinct document in first-appearance order.
 * The representative passage action is always kept.
 */
function GroupedExcerptCard({
  excerpt,
  selectedHit,
  libraryNames,
  onSelectOccurrence,
}: GroupedExcerptCardProps) {
  const files = excerpt.files;
  const manyDocuments = files.length > 1;
  const passageFocused = occurrenceIsFocused(
    selectedHit,
    excerpt.location.blockId,
    excerpt.occurrence,
  );
  const excerptFocused = excerpt.sources.some((source) =>
    sourceIsFocused(selectedHit, source),
  );
  const sharedProps = { selectedHit, libraryNames, onSelectOccurrence };

  const passage = (
    <button
      type="button"
      className={`excerpt-passage${passageFocused ? " is-focused" : ""}`}
      aria-current={passageFocused ? "true" : undefined}
      onClick={() =>
        onSelectOccurrence(excerpt.document, excerpt.location, excerpt.occurrence, {
          ownerLibraryIds: excerpt.ownerLibraryIds,
          versionMismatch: excerpt.versionMismatch,
        })
      }
    >
      <span className="snippet-text excerpt-text">
        {excerpt.occurrence.contextBefore}
        <mark>{excerpt.occurrence.matchedText}</mark>
        {excerpt.occurrence.contextAfter}
      </span>
      {passageFocused && (
        <Check className="result-current-mark excerpt-passage-cue" size={15} aria-hidden="true" />
      )}
    </button>
  );

  return (
    <div
      className={`excerpt-card${excerptFocused ? " is-selected" : ""}`}
      data-testid="result-excerpt"
      data-excerpt-key={excerpt.key}
      data-document-count={files.length}
      data-card-layout={manyDocuments ? "many-documents" : "one-document"}
    >
      {manyDocuments ? (
        <>
          <div className="excerpt-heading" data-testid="result-excerpt-heading">
            <span>Same passage in {plural(files.length, "document")}</span>
            {excerptFocused && (
              <span className="result-selected-cue" aria-hidden="true">
                <Check size={13} />
                <span>Selected</span>
              </span>
            )}
          </div>
          {passage}
          <div className="excerpt-files">
            {files.map((file) => (
              <div
                className={`excerpt-file-item${fileIsFocused(selectedHit, file) ? " is-selected" : ""}`}
                key={file.document.id}
                data-testid="result-file-item"
                data-document-name={file.document.displayName}
              >
                <GroupedFileRow file={file} {...sharedProps} />
                <LocatorControls file={file} {...sharedProps} />
              </div>
            ))}
          </div>
        </>
      ) : (
        <>
          {files[0] && (
            <div
              className={`excerpt-file-item${fileIsFocused(selectedHit, files[0]) ? " is-selected" : ""}`}
              data-testid="result-file-item"
              data-document-name={files[0].document.displayName}
            >
              <GroupedFileRow file={files[0]} {...sharedProps} />
              <LocatorControls file={files[0]} {...sharedProps} />
            </div>
          )}
          {passage}
        </>
      )}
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
  libraryNames,
  scopeLabel = null,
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

  /**
   * Explicit mode choice only: this is the only place that writes the saved
   * preference. Mount, result refreshes, filtering and disclosure never write.
   * Choosing the already-active mode is a no-op.
   */
  const selectView = (next: ResultsView) => {
    if (next === view) return;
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

  const selectOccurrence: OccurrencePicker = (
    document: DocumentSummary,
    location: LocationHitGroup,
    occurrence: Occurrence,
    owners,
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
      ...(owners?.ownerLibraryIds !== undefined
        ? { ownerLibraryIds: owners.ownerLibraryIds }
        : {}),
      ...(owners?.versionMismatch ? { versionMismatch: true } : {}),
    });
  };

  const scopeIsLibrary = result.scopeKind === "library";
  const combinedScope = Boolean(scopeLabel);
  const scopeName = scopeLabel ?? "";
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
                combinedScope ? (
                  <>
                    Searched all <strong>{plural(scopeCount, "searchable document")}</strong> in{" "}
                    {scopeName}
                  </>
                ) : (
                <>
                  Searched all <strong>{plural(scopeCount, "searchable document")}</strong> in this
                  library
                </>
                )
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
              ? combinedScope
                ? `No matches in ${scopeName}`
                : "No matches in the entire library"
              : `No matches in these ${plural(scopeCount, "document")}`}
          </h2>
          <p>
            <strong>“{result.query}”</strong> was searched as{" "}
            {result.mode === "exact" ? "an exact, whole-word phrase" : "a word-family prefix"}
            {result.matchCase ? " with Match case on" : ""} across the full extracted text of{" "}
            {plural(scopeCount, "document")}
            {combinedScope ? ` in ${scopeName}` : ""}. No document matched.
          </p>
          <ul className="no-results-tips">
            <li>Check the spelling, or turn off Match case.</li>
            <li>
              {result.mode === "exact"
                ? "For word endings, try Word family with a prefix."
                : "Word family matches the start of a word only."}
            </li>
            {!scopeIsLibrary && (
              <li>
                {combinedScope
                  ? `The wording may exist elsewhere in ${scopeName}, outside this narrowed set.`
                  : "The wording may exist elsewhere in the library, outside this narrowed set."}
              </li>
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
                {combinedScope ? `Search ${scopeName}` : "Search entire library"}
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
              {combinedScope
                ? `Searching ${scopeName} adds a new branch from All documents. This branch stays in the tree.`
                : "Searching the entire library adds a new branch from All documents. This branch stays in the tree."}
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
              <div
                className="results-view-segmented"
                role="group"
                aria-label="Result view"
                data-testid="results-view-segmented"
              >
                <button
                  type="button"
                  className="results-view-segment"
                  aria-pressed={view === "grouped"}
                  onClick={() => selectView("grouped")}
                >
                  {view === "grouped" && (
                    <Check
                      className="results-view-segment-cue"
                      size={12}
                      aria-hidden="true"
                      data-testid="results-view-segment-cue"
                    />
                  )}
                  <span>Grouped excerpts</span>
                </button>
                <button
                  type="button"
                  className="results-view-segment"
                  aria-pressed={view === "by-document"}
                  onClick={() => selectView("by-document")}
                >
                  {view === "by-document" && (
                    <Check
                      className="results-view-segment-cue"
                      size={12}
                      aria-hidden="true"
                      data-testid="results-view-segment-cue"
                    />
                  )}
                  <span>By document</span>
                </button>
              </div>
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
                  const nextRow = rows[virtualRow.index + 1];
                  const joinedToLocations =
                    isExpanded &&
                    nextRow?.type === "location" &&
                    nextRow.groupIndex === row.groupIndex;
                  const doc = row.group.document;
                  const groupFocused = Boolean(
                    selectedHit &&
                      row.group.locations.some(
                        (location) => location.blockId === selectedHit.blockId,
                      ),
                  );
                  const firstLocation = row.group.locations[0];
                  return (
                    <div
                      key={`group-${doc.id}`}
                      data-index={virtualRow.index}
                      data-row-key={resultRowKey(row)}
                      ref={virtualizer.measureElement}
                      className={`result-virtual-row is-document-row${
                        joinedToLocations ? " is-joined" : ""
                      }`}
                      style={{ transform: `translateY(${virtualRow.start}px)` }}
                    >
                      <div
                        className={`doc-group result-file-card ${
                          isExpanded ? "is-expanded" : "is-collapsed"
                        }${joinedToLocations ? " is-card-start" : " is-card-single"}`}
                        data-card-part={joinedToLocations ? "start" : "single"}
                        data-card-document={doc.id}
                      >
                        <button
                          type="button"
                          className={`doc-group-header result-file-row${
                            groupFocused ? " is-selected" : ""
                          }`}
                          aria-expanded={isExpanded}
                          aria-current={groupFocused ? "true" : undefined}
                          onClick={() => toggleGroup(row.groupIndex)}
                          data-testid="result-document"
                          data-document-name={doc.displayName}
                        >
                          <span className="doc-expand-icon" aria-hidden="true">
                            {isExpanded ? <ChevronDown size={18} /> : <ChevronRight size={18} />}
                          </span>
                          <FileIdentity
                            document={doc}
                            ownerLibraryIds={row.group.ownerLibraryIds}
                            versionMismatch={row.group.versionMismatch}
                            libraryNames={libraryNames}
                          />
                          <span className="doc-group-counts">
                            <strong>
                              {plural(row.group.occurrenceCount, "match", "matches")}
                            </strong>
                            <span>{plural(row.group.locationCount, "location")}</span>
                          </span>
                          {groupFocused && (
                            <span className="result-row-cue" aria-hidden="true">
                              <Check size={13} />
                              <span>Selected</span>
                            </span>
                          )}
                        </button>
                        {!isExpanded && (
                          <div className="doc-group-peek" aria-hidden="true">
                            {firstLocation?.locatorLabel}
                            {row.group.locationCount > 1 &&
                              ` + ${row.group.locationCount - 1} more`}{" "}
                            · {firstLocation?.occurrences[0]?.matchedText}
                          </div>
                        )}
                      </div>
                    </div>
                  );
                }
                if (row.type === "excerpt") {
                  return (
                    <div
                      key={`excerpt-${row.excerpt.key}`}
                      data-index={virtualRow.index}
                      data-row-key={resultRowKey(row)}
                      ref={virtualizer.measureElement}
                      className="result-virtual-row is-excerpt-row"
                      style={{ transform: `translateY(${virtualRow.start}px)` }}
                    >
                      <GroupedExcerptCard
                        excerpt={row.excerpt}
                        selectedHit={selectedHit}
                        libraryNames={libraryNames}
                        onSelectOccurrence={selectOccurrence}
                      />
                    </div>
                  );
                }
                const { location, group } = row;
                const locationSelected = selectedHit?.blockId === location.blockId;
                const previousRow = rows[virtualRow.index - 1];
                const nextRow = rows[virtualRow.index + 1];
                const isFirstInGroup =
                  previousRow?.type === "group" &&
                  previousRow.groupIndex === row.groupIndex;
                const isLastInGroup =
                  !nextRow ||
                  nextRow.type !== "location" ||
                  nextRow.groupIndex !== row.groupIndex;
                return (
                  <div
                    key={`location-${location.blockId}`}
                    data-index={virtualRow.index}
                    data-row-key={resultRowKey(row)}
                    ref={virtualizer.measureElement}
                    className={`result-virtual-row is-location-row${
                      isLastInGroup ? "" : " is-joined"
                    }`}
                    style={{ transform: `translateY(${virtualRow.start}px)` }}
                  >
                    <div
                      className={`location-card${
                        locationSelected ? " is-selected" : ""
                      }${isFirstInGroup ? " is-joined-first" : " is-joined-middle"}${
                        isLastInGroup ? " is-joined-last" : ""
                      }`}
                      data-testid="result-location"
                      data-locator-label={location.locatorLabel}
                      data-card-part={isLastInGroup ? "end" : "body"}
                      data-card-document={group.document.id}
                    >
                      <button
                        type="button"
                        className="location-header"
                        aria-current={locationSelected ? "true" : undefined}
                        onClick={() =>
                          selectOccurrence(group.document, location, location.occurrences[0], {
                            ownerLibraryIds: group.ownerLibraryIds,
                            versionMismatch: group.versionMismatch,
                          })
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
                        {locationSelected && (
                          <Check className="result-current-mark" size={14} aria-hidden="true" />
                        )}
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
                              aria-current={focused ? "true" : undefined}
                              onClick={() =>
                                selectOccurrence(group.document, location, occurrence, {
                                  ownerLibraryIds: group.ownerLibraryIds,
                                  versionMismatch: group.versionMismatch,
                                })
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
                              {focused && (
                                <Check
                                  className="result-current-mark snippet-focus-cue"
                                  size={13}
                                  aria-hidden="true"
                                />
                              )}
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
