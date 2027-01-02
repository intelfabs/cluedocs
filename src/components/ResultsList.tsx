import {
  useEffect,
  useId,
  useLayoutEffect,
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
  projectExcerptGroups,
  type ExcerptFileGroup,
  type ExcerptGroup,
} from "../excerptGroups";
import {
  readResultsViewPreference,
  writeResultsViewPreference,
  type ResultsListSnapshot,
  type ResultsView,
} from "../resultsView";
import {
  compactFileName,
  folderPathLabel,
  formatTileLabel,
  libraryOwnerLabels,
} from "../resultCards";
import {
  buildResultRows,
  cloneExpansion,
  emptyExpansion,
  estimateRowHeight,
  excerptSourceKey,
  locationCountLabel,
  matchCountLabel,
  resultRowKey,
  resultSignature,
  restoreExpansion,
  type FoldedExcerptEntry,
  type ResultRow,
  type ResultsExpansion,
} from "../resultsRowModel";
import {
  FORMAT_LABEL,
  modeLabel,
  parentStageIdOf,
  plural,
  resultHeadline,
} from "../utils";
import type { SelectedHit } from "./EvidencePane";
import "./ResultsList.css";

// The row model lives in a pure helper module; these re-exports keep the
// public surface of ResultsList stable for existing importers and tests.
export { buildResultRows, resultRowKey };
export type { ResultRow };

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
  /**
   * Optional snapshot from an earlier visit to this same stage/result.
   * Applied only on mount or when entering a different stage/result
   * signature; later echoes of our own onResultsSnapshotChange are ignored.
   */
  resultsSnapshot?: ResultsListSnapshot | null;
  /** Reports disclosure and scroll state so Back/Escape or a remount can restore it. */
  onResultsSnapshotChange?: (snapshot: ResultsListSnapshot) => void;
}

/** Extra owner metadata carried from a hit group into the evidence pane. */
type HitOwners = { ownerLibraryIds?: string[]; versionMismatch?: boolean };

type OccurrencePicker = (
  document: DocumentSummary,
  location: LocationHitGroup,
  occurrence: Occurrence,
  owners?: HitOwners,
) => void;

interface VirtualResultsProps {
  rows: ResultRow[];
  scrollRef: RefObject<HTMLDivElement>;
  initialScrollTop: number;
  onScrollTop?: (scrollTop: number) => void;
  children: (virtualizer: ReactVirtualizer<HTMLDivElement, HTMLDivElement>) => ReactNode;
}

/**
 * Owns one virtualizer instance for one row model. ResultsList keys this
 * component by view + stage signature + visible document ids, so a view
 * switch, a new search, a filter change or a new excerpt projection mounts
 * fresh rows with a fresh measurement cache instead of reusing heights from
 * the previous model. Toggling a disclosure keeps the same instance so scroll
 * position is untouched.
 *
 * Row heights include the trailing card gap: gap rows carry it as bottom
 * padding on the measured `.result-virtual-row`, joined card segments carry
 * none, so measured heights always match the rendered geometry.
 */
function VirtualResults({
  rows,
  scrollRef,
  initialScrollTop,
  onScrollTop,
  children,
}: VirtualResultsProps) {
  const initialScrollTopRef = useRef(initialScrollTop);
  const virtualizer = useVirtualizer<HTMLDivElement, HTMLDivElement>({
    count: rows.length,
    getScrollElement: () => scrollRef.current,
    estimateSize: (index) => estimateRowHeight(rows[index]),
    // Rows shift index whenever a disclosure toggles. Key the measurement
    // cache by the row's stable identity (matching its React key) so cached
    // heights move with their rows instead of overlapping them.
    getItemKey: (index) => {
      const row = rows[index];
      return row ? resultRowKey(row) : index;
    },
    overscan: 6,
    initialOffset: initialScrollTopRef.current,
    // Scroll/measurement updates go through React's normal scheduler; the
    // synchronous flushSync path warns when the virtualizer reacts during a
    // layout effect (e.g. restoring a snapshot on mount).
    useFlushSync: false,
  });

  // Restore the scroll offset when this row model mounts (stage, filter or
  // view change). A fresh model with no matching snapshot starts at the top.
  // `initialOffset` already seeded the virtualizer at the same offset; writing
  // scrollTop keeps the DOM in step and the resulting scroll event updates the
  // virtualizer without calling flushSync from inside this layout effect.
  useLayoutEffect(() => {
    const host = scrollRef.current;
    if (!host) return;
    host.scrollTop = initialScrollTopRef.current;
    // Mount only: the parent remounts this component for every new row model.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // Expansion/collapse keeps the same row identity but can change a row's
  // height (a joined header loses its trailing gap, a peek line disappears or
  // appears). Re-read every mounted row's real height whenever the row model
  // changes so gaps stay correct even when no ResizeObserver notification
  // arrives (the library's manual measureElement returns the cached size, so
  // push the measured height through resizeItem instead of relying on it).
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
    <div
      className="results-scroll"
      ref={scrollRef}
      onScroll={(event) => onScrollTop?.(Math.max(0, event.currentTarget.scrollTop))}
    >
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
 * Shared file identity for grouped excerpt cards: fixed neutral format tile,
 * full semibold filename including its extension, quieter folder path,
 * separate owner badges (combined scope only) and the version mismatch flag
 * when the backend supplies one.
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
  const fullPath = document.path || document.relativePath || displayName;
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
          title={fullPath}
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
              <span
                className="result-file-folder"
                data-testid="result-file-folder"
                title={fullPath}
              >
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

interface CompactRowContentProps {
  document: DocumentSummary;
  ownerLibraryIds?: string[];
  versionMismatch?: boolean;
  libraryNames?: Record<string, string>;
  occurrenceCount: number;
  locationCount: number;
  /** Disclosure state drives the chevron and the aria-expanded on the button. */
  expanded: boolean;
  /** One highlighted, match-centred line shown only while collapsed. */
  previewOccurrence: Occurrence | null;
  selected: boolean;
}

/**
 * Compact document row content shared by By document headers and folded
 * Grouped-excerpts file entries:
 *   line 1: chevron, format, full filename + extension, match/location counts
 *   line 2: folder path (and owner badges / version flag when present)
 *   line 3: one highlighted, match-centred excerpt line (collapsed only)
 * No information is title-only: full names, folders and the preview text are
 * ordinary DOM text, and the full absolute path is exposed as a tooltip.
 */
function CompactRowContent({
  document,
  ownerLibraryIds,
  versionMismatch,
  libraryNames,
  occurrenceCount,
  locationCount,
  expanded,
  previewOccurrence,
  selected,
}: CompactRowContentProps) {
  const displayName = document.displayName;
  const compact = compactFileName(displayName);
  const extreme = compact !== displayName;
  const folder = folderPathLabel(document.relativePath, displayName);
  const owners = libraryOwnerLabels(ownerLibraryIds, libraryNames);
  const formatLabel = formatTileLabel(document.format);
  const fullPath = document.path || document.relativePath || displayName;
  return (
    <>
      <span className="doc-expand-icon" aria-hidden="true">
        {expanded ? <ChevronDown size={16} /> : <ChevronRight size={16} />}
      </span>
      <span
        className="result-format-tile result-format-tag"
        data-format={document.format ?? "unknown"}
        aria-hidden="true"
      >
        {formatLabel}
      </span>
      <span className="result-file-text">
        <span className="result-file-topline">
          <span className="sr-only">{formatLabel} file: </span>
          <span
            className={`result-file-name${extreme ? " is-extreme" : ""}`}
            data-testid="result-file-name"
            data-full-name={displayName}
            title={fullPath}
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
          <span
            className="doc-group-counts"
            data-testid="result-counts"
            data-count-matches={occurrenceCount}
            data-count-locations={locationCount}
          >
            <strong>{matchCountLabel(occurrenceCount)}</strong>
            <span className="doc-group-counts-sep" aria-hidden="true">
              {" · "}
            </span>
            <span data-testid="result-location-count">
              {locationCountLabel(document.format, locationCount)}
            </span>
          </span>
        </span>
        {(folder || owners.length > 0 || versionMismatch) && (
          <span className="result-file-subline">
            {folder && (
              <span
                className="result-file-folder"
                data-testid="result-file-folder"
                title={fullPath}
              >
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
        {previewOccurrence && (
          <span className="doc-group-peek" data-testid="result-match-line">
            {previewOccurrence.contextBefore}
            <mark>{previewOccurrence.matchedText}</mark>
            {previewOccurrence.contextAfter}
          </span>
        )}
      </span>
      {selected && (
        <span className="result-row-cue" aria-hidden="true">
          <Check size={13} />
          <span>Selected</span>
        </span>
      )}
    </>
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

/** Full-width file row inside a multi-file excerpt card: opens its first hit. */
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
      data-document-id={file.document.id}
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

interface ExcerptFileItemProps extends LocatorControlsProps {
  excerptKey: number;
  file: ExcerptFileGroup;
  open: boolean;
  libraryNames?: Record<string, string>;
  onToggleSource: (excerptKey: number, documentId: string) => void;
}

/**
 * One source file inside a genuine multi-file excerpt card. The file appears
 * exactly once: its navigation row opens the first hit, and its matching
 * locations/pages sit behind a disclosure so neighboring files stay compact.
 */
function ExcerptFileItem({
  excerptKey,
  file,
  open,
  selectedHit,
  libraryNames,
  onSelectOccurrence,
  onToggleSource,
}: ExcerptFileItemProps) {
  const controlsId = useId();
  const focused = fileIsFocused(selectedHit, file);
  const disclosureLabel = `${
    open ? "Hide" : "Show"
  } matching locations in ${file.document.displayName}`;
  return (
    <div
      className={`excerpt-file-item${focused ? " is-selected" : ""}`}
      data-testid="result-file-item"
      data-document-id={file.document.id}
      data-document-name={file.document.displayName}
    >
      <div className="excerpt-file-line">
        <button
          type="button"
          className="excerpt-file-disclosure"
          data-testid="result-excerpt-source-disclosure"
          aria-expanded={open}
          aria-controls={controlsId}
          aria-label={disclosureLabel}
          onClick={() => onToggleSource(excerptKey, file.document.id)}
        >
          {open ? (
            <ChevronDown size={15} aria-hidden="true" />
          ) : (
            <ChevronRight size={15} aria-hidden="true" />
          )}
        </button>
        <GroupedFileRow
          file={file}
          selectedHit={selectedHit}
          libraryNames={libraryNames}
          onSelectOccurrence={onSelectOccurrence}
        />
        <span className="excerpt-file-counts" data-testid="result-file-counts">
          <strong>{matchCountLabel(file.occurrenceCount)}</strong>
          <span aria-hidden="true">{" · "}</span>
          <span>{locationCountLabel(file.document.format, file.sources.length)}</span>
        </span>
      </div>
      {open && (
        <div
          className="excerpt-file-locations"
          id={controlsId}
          data-testid="result-file-locations"
        >
          <LocatorControls
            file={file}
            selectedHit={selectedHit}
            onSelectOccurrence={onSelectOccurrence}
          />
        </div>
      )}
    </div>
  );
}

interface MultiFileExcerptCardProps {
  excerpt: ExcerptGroup;
  selectedHit: SelectedHit | null;
  libraryNames?: Record<string, string>;
  expansion: ResultsExpansion;
  onToggleSource: (excerptKey: number, documentId: string) => void;
  onSelectOccurrence: OccurrencePicker;
}

/**
 * One genuine multi-file excerpt group, kept intact: heading with the group
 * count, the representative passage, then each distinct source file once.
 * Files stay visible; each file's matching locations are disclosed on demand.
 */
function MultiFileExcerptCard({
  excerpt,
  selectedHit,
  libraryNames,
  expansion,
  onToggleSource,
  onSelectOccurrence,
}: MultiFileExcerptCardProps) {
  const files = excerpt.files;
  const passageFocused = occurrenceIsFocused(
    selectedHit,
    excerpt.location.blockId,
    excerpt.occurrence,
  );
  const excerptFocused = excerpt.sources.some((source) => sourceIsFocused(selectedHit, source));
  return (
    <div
      className={`excerpt-card excerpt-multi${excerptFocused ? " is-selected" : ""}`}
      data-testid="result-excerpt"
      data-excerpt-key={excerpt.key}
      data-excerpt-placement="group"
      data-document-count={files.length}
      data-card-layout="many-documents"
    >
      <div className="excerpt-heading" data-testid="result-excerpt-heading">
        <span>Same passage in {plural(files.length, "document")}</span>
        {excerptFocused && (
          <span className="result-selected-cue" aria-hidden="true">
            <Check size={13} />
            <span>Selected</span>
          </span>
        )}
      </div>
      <button
        type="button"
        className={`excerpt-passage${passageFocused ? " is-focused" : ""}`}
        data-testid="result-excerpt-passage"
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
      <div className="excerpt-files">
        {files.map((file) => (
          <ExcerptFileItem
            key={file.document.id}
            excerptKey={excerpt.key}
            file={file}
            open={expansion.excerptSources.has(
              excerptSourceKey(excerpt.key, file.document.id),
            )}
            selectedHit={selectedHit}
            libraryNames={libraryNames}
            onSelectOccurrence={onSelectOccurrence}
            onToggleSource={onToggleSource}
          />
        ))}
      </div>
    </div>
  );
}

interface InlineExcerptCardProps {
  excerpt: ExcerptGroup;
  selectedHit: SelectedHit | null;
  /** "end" closes the joined file card with its bottom radius and gap. */
  part: "body" | "end";
  onSelectOccurrence: OccurrencePicker;
}

/**
 * A single-file-only excerpt disclosed under its folded file entry. The file
 * identity is the entry header above, so the card carries the passage and
 * every selectable location/occurrence for that excerpt (its excerpt key is
 * preserved on the card, hits stay individually selectable).
 */
function InlineExcerptCard({
  excerpt,
  selectedHit,
  part,
  onSelectOccurrence,
}: InlineExcerptCardProps) {
  const file = excerpt.files[0];
  if (!file) return null;
  const passageFocused = occurrenceIsFocused(
    selectedHit,
    excerpt.location.blockId,
    excerpt.occurrence,
  );
  const excerptFocused = excerpt.sources.some((source) => sourceIsFocused(selectedHit, source));
  const owners: HitOwners = {
    ownerLibraryIds: file.ownerLibraryIds,
    versionMismatch: file.versionMismatch,
  };
  return (
    <div
      className={`excerpt-card excerpt-inline${excerptFocused ? " is-selected" : ""}${
        part === "end" ? " is-card-end" : " is-card-body"
      }`}
      data-testid="result-excerpt"
      data-excerpt-key={excerpt.key}
      data-excerpt-placement="inline"
      data-document-count="1"
      data-card-layout="one-document"
    >
      <button
        type="button"
        className={`excerpt-passage${passageFocused ? " is-focused" : ""}`}
        data-testid="result-excerpt-passage"
        aria-current={passageFocused ? "true" : undefined}
        aria-label={`Preview match in ${file.document.displayName}: ${excerpt.occurrence.matchedText}`}
        onClick={() =>
          onSelectOccurrence(file.document, excerpt.location, excerpt.occurrence, owners)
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
      <LocatorControls
        file={file}
        selectedHit={selectedHit}
        onSelectOccurrence={onSelectOccurrence}
      />
    </div>
  );
}

interface ExcerptFileHeaderButtonProps {
  entry: FoldedExcerptEntry;
  expanded: boolean;
  selected: boolean;
  libraryNames?: Record<string, string>;
  onToggle: (documentId: string) => void;
}

/**
 * Collapsed file entry for single-file-only excerpt cards in Grouped
 * excerpts. Click, Enter or Space discloses every collected excerpt card
 * (each with its own locations and repeated hits) beneath the file.
 */
function ExcerptFileHeaderButton({
  entry,
  expanded,
  selected,
  libraryNames,
  onToggle,
}: ExcerptFileHeaderButtonProps) {
  const document = entry.document;
  return (
    <button
      type="button"
      className={`doc-group-header result-file-row compact-doc-row${
        selected ? " is-selected" : ""
      }`}
      aria-expanded={expanded}
      aria-current={selected ? "true" : undefined}
      onClick={() => onToggle(document.id)}
      data-testid="result-excerpt-file"
      data-document-id={document.id}
      data-document-name={document.displayName}
      data-excerpt-count={entry.excerpts.length}
      data-count-matches={entry.occurrenceCount}
      data-count-locations={entry.locationCount}
      title={document.path || document.relativePath || document.displayName}
    >
      <CompactRowContent
        document={document}
        ownerLibraryIds={entry.ownerLibraryIds}
        versionMismatch={entry.versionMismatch}
        libraryNames={libraryNames}
        occurrenceCount={entry.occurrenceCount}
        locationCount={entry.locationCount}
        expanded={expanded}
        previewOccurrence={expanded ? null : (entry.excerpts[0]?.occurrence ?? null)}
        selected={selected}
      />
    </button>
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
  resultsSnapshot,
  onResultsSnapshotChange,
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
  const scrollRef = useRef<HTMLDivElement>(null);
  const excerptGroups = useMemo(() => projectExcerptGroups(visibleGroups), [visibleGroups]);

  /**
   * Presentation identity of the current search content. A stage edit changes
   * it and resets disclosure/scroll; filter changes, view toggles, evidence
   * open/close and snapshot echoes do not.
   */
  const signature = useMemo(() => resultSignature(result), [result]);
  const visibleIdsKey = visibleGroups.map((group) => group.document.id).join("\u0000");
  const visibleKey = `${view}:${signature}\u0000${visibleIdsKey}`;

  // Initial state (mount): restore a snapshot only when it belongs to this
  // stage and this exact result content; otherwise start collapsed at top.
  const initialExpansionRef = useRef<ResultsExpansion | null>(null);
  if (initialExpansionRef.current === null) {
    initialExpansionRef.current =
      restoreExpansion(resultsSnapshot, result.stageId, signature)?.expansion ?? emptyExpansion();
  }
  const initialScrollRef = useRef(
    restoreExpansion(resultsSnapshot, result.stageId, signature)?.scrollTop ?? 0,
  );
  const [stateSignature, setStateSignature] = useState(signature);
  const [expansion, setExpansion] = useState<ResultsExpansion>(initialExpansionRef.current);
  const expansionRef = useRef<ResultsExpansion>(expansion);
  expansionRef.current = expansion;
  const scrollTopRef = useRef(0);
  const pendingScrollRef = useRef(initialScrollRef.current);
  const onSnapshotChangeRef = useRef(onResultsSnapshotChange);
  onSnapshotChangeRef.current = onResultsSnapshotChange;
  const stageIdRef = useRef(result.stageId);
  stageIdRef.current = result.stageId;
  const signatureRef = useRef(signature);
  signatureRef.current = signature;
  const previousVisibleKeyRef = useRef(visibleKey);

  if (previousVisibleKeyRef.current !== visibleKey) {
    previousVisibleKeyRef.current = visibleKey;
    // A new row model (new stage/result, filter or view) starts at the top;
    // only a new search content may restore a matching snapshot's scroll.
    pendingScrollRef.current = 0;
    if (stateSignature !== signature) {
      setStateSignature(signature);
      const restored = restoreExpansion(resultsSnapshot, stageIdRef.current, signature);
      const next = restored?.expansion ?? emptyExpansion();
      expansionRef.current = next;
      setExpansion(next);
      pendingScrollRef.current = restored?.scrollTop ?? 0;
    }
  }

  const notifySnapshot = () => {
    const callback = onSnapshotChangeRef.current;
    if (!callback) return;
    callback({
      stageId: stageIdRef.current,
      signature: signatureRef.current,
      expandedDocumentIds: [...expansionRef.current.documents].sort(),
      expandedExcerptFileIds: [...expansionRef.current.excerptFiles].sort(),
      expandedExcerptSourceKeys: [...expansionRef.current.excerptSources].sort(),
      scrollTop: scrollTopRef.current,
    });
  };

  const applyExpansion = (next: ResultsExpansion) => {
    expansionRef.current = next;
    setExpansion(next);
    notifySnapshot();
  };

  const rows = useMemo(() => {
    return buildResultRows(view, visibleGroups, excerptGroups, expansion);
  }, [view, excerptGroups, visibleGroups, expansion]);

  /**
   * Explicit mode choice only: this is the only place that writes the saved
   * preference. Mount, result refreshes, filtering and disclosure never write.
   * Choosing the already-active mode is a no-op.
   */
  const selectView = (next: ResultsView) => {
    if (next === view) return;
    if (scrollRef.current) scrollRef.current.scrollTop = 0;
    scrollTopRef.current = 0;
    pendingScrollRef.current = 0;
    setView(next);
    writeResultsViewPreference(next);
    notifySnapshot();
  };

  const toggleDocument = (documentId: string) => {
    const next = cloneExpansion(expansionRef.current);
    if (next.documents.has(documentId)) next.documents.delete(documentId);
    else next.documents.add(documentId);
    applyExpansion(next);
  };

  const toggleExcerptFile = (documentId: string) => {
    const next = cloneExpansion(expansionRef.current);
    if (next.excerptFiles.has(documentId)) next.excerptFiles.delete(documentId);
    else next.excerptFiles.add(documentId);
    applyExpansion(next);
  };

  const toggleExcerptSource = (excerptKey: number, documentId: string) => {
    const key = excerptSourceKey(excerptKey, documentId);
    const next = cloneExpansion(expansionRef.current);
    if (next.excerptSources.has(key)) next.excerptSources.delete(key);
    else next.excerptSources.add(key);
    applyExpansion(next);
  };

  const expandAllDocuments = () => {
    const next = cloneExpansion(expansionRef.current);
    next.documents = new Set(visibleGroups.map((group) => group.document.id));
    applyExpansion(next);
  };

  const collapseAllDocuments = () => {
    const next = cloneExpansion(expansionRef.current);
    next.documents = new Set();
    applyExpansion(next);
  };

  const handleScrollTop = (scrollTop: number) => {
    scrollTopRef.current = scrollTop;
    notifySnapshot();
  };

  const selectOccurrence: OccurrencePicker = (
    document: DocumentSummary,
    location: LocationHitGroup,
    occurrence: Occurrence,
    owners,
  ) => {
    // Capture the scroll offset at the moment a hit is chosen so Back/Escape
    // can return the reader to exactly where they opened the evidence.
    const liveScrollTop = scrollRef.current?.scrollTop;
    if (typeof liveScrollTop === "number" && Number.isFinite(liveScrollTop)) {
      scrollTopRef.current = Math.max(0, liveScrollTop);
    }
    notifySnapshot();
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
                  <button type="button" className="text-button" onClick={expandAllDocuments}>
                    Expand all
                  </button>
                  <span aria-hidden="true">·</span>
                  <button type="button" className="text-button" onClick={collapseAllDocuments}>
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
            key={visibleKey}
            rows={rows}
            scrollRef={scrollRef}
            initialScrollTop={pendingScrollRef.current}
            onScrollTop={handleScrollTop}
          >
            {(virtualizer) =>
              virtualizer.getVirtualItems().map((virtualRow) => {
                const row = rows[virtualRow.index];
                if (!row) return null;
                const nextRow = rows[virtualRow.index + 1];

                if (row.type === "group") {
                  const doc = row.group.document;
                  const isExpanded = expansion.documents.has(doc.id);
                  const joinedToLocations =
                    isExpanded &&
                    nextRow?.type === "location" &&
                    nextRow.groupIndex === row.groupIndex;
                  const groupFocused = Boolean(
                    selectedHit &&
                      row.group.locations.some(
                        (location) => location.blockId === selectedHit.blockId,
                      ),
                  );
                  const previewOccurrence =
                    row.group.locations[0]?.occurrences[0] ?? null;
                  const fullPath = doc.path || doc.relativePath || doc.displayName;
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
                          className={`doc-group-header result-file-row compact-doc-row${
                            groupFocused ? " is-selected" : ""
                          }`}
                          aria-expanded={isExpanded}
                          aria-current={groupFocused ? "true" : undefined}
                          onClick={() => toggleDocument(doc.id)}
                          data-testid="result-document"
                          data-document-id={doc.id}
                          data-document-name={doc.displayName}
                          title={fullPath}
                        >
                          <CompactRowContent
                            document={doc}
                            ownerLibraryIds={row.group.ownerLibraryIds}
                            versionMismatch={row.group.versionMismatch}
                            libraryNames={libraryNames}
                            occurrenceCount={row.group.occurrenceCount}
                            locationCount={row.group.locationCount}
                            expanded={isExpanded}
                            previewOccurrence={isExpanded ? null : previewOccurrence}
                            selected={groupFocused}
                          />
                        </button>
                      </div>
                    </div>
                  );
                }

                if (row.type === "excerpt-file") {
                  const { entry } = row;
                  const doc = entry.document;
                  const isExpanded = expansion.excerptFiles.has(doc.id);
                  const joinedToExcerpts =
                    isExpanded &&
                    nextRow?.type === "excerpt-card" &&
                    nextRow.entryIndex === row.entryIndex;
                  const entryFocused = Boolean(
                    selectedHit &&
                      entry.excerpts.some((item) =>
                        item.sources.some((source) => sourceIsFocused(selectedHit, source)),
                      ),
                  );
                  return (
                    <div
                      key={`excerptfile-${doc.id}`}
                      data-index={virtualRow.index}
                      data-row-key={resultRowKey(row)}
                      ref={virtualizer.measureElement}
                      className={`result-virtual-row is-excerpt-file-row${
                        joinedToExcerpts ? " is-joined" : ""
                      }`}
                      style={{ transform: `translateY(${virtualRow.start}px)` }}
                    >
                      <div
                        className={`doc-group result-file-card excerpt-file-card ${
                          isExpanded ? "is-expanded" : "is-collapsed"
                        }${joinedToExcerpts ? " is-card-start" : " is-card-single"}`}
                        data-card-part={joinedToExcerpts ? "start" : "single"}
                        data-card-document={doc.id}
                      >
                        <ExcerptFileHeaderButton
                          entry={entry}
                          expanded={isExpanded}
                          selected={entryFocused}
                          libraryNames={libraryNames}
                          onToggle={toggleExcerptFile}
                        />
                      </div>
                    </div>
                  );
                }

                if (row.type === "excerpt-card") {
                  const isLast =
                    !(
                      nextRow?.type === "excerpt-card" &&
                      nextRow.entryIndex === row.entryIndex
                    );
                  return (
                    <div
                      key={`excerpt-${row.excerpt.key}`}
                      data-index={virtualRow.index}
                      data-row-key={resultRowKey(row)}
                      ref={virtualizer.measureElement}
                      className={`result-virtual-row is-excerpt-card-row${
                        isLast ? "" : " is-joined"
                      }`}
                      style={{ transform: `translateY(${virtualRow.start}px)` }}
                    >
                      <div className="excerpt-inline-indent">
                        <InlineExcerptCard
                          excerpt={row.excerpt}
                          selectedHit={selectedHit}
                          part={isLast ? "end" : "body"}
                          onSelectOccurrence={selectOccurrence}
                        />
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
                      <MultiFileExcerptCard
                        excerpt={row.excerpt}
                        selectedHit={selectedHit}
                        libraryNames={libraryNames}
                        expansion={expansion}
                        onToggleSource={toggleExcerptSource}
                        onSelectOccurrence={selectOccurrence}
                      />
                    </div>
                  );
                }

                const { location, group } = row;
                const locationSelected = selectedHit?.blockId === location.blockId;
                const previousRow = rows[virtualRow.index - 1];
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
                          <strong title={location.locatorLabel}>{location.locatorLabel}</strong>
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
