import type { ReactNode } from "react";
import {
  ArrowRight,
  Clock3,
  FileText,
  FolderClock,
  Layers3,
  RefreshCw,
  TriangleAlert,
} from "lucide-react";
import type {
  CombinedOverview,
  InvestigationSummary,
  LibrarySummary,
} from "../types";
import { combinedInvestigations } from "../combinedScope";
import { STATUS_LABEL, formatBytes, formatDateTime, plural } from "../utils";
import "../styles/combined.css";

interface CombinedHomeProps {
  overview: CombinedOverview;
  libraries: LibrarySummary[];
  /** Display labels for owner badges; duplicate names carry a short id suffix. */
  libraryNames: Record<string, string>;
  investigations: InvestigationSummary[];
  composer: ReactNode;
  /** True while any indexing job or refresh queue is active. */
  busy: boolean;
  /** True while the All-libraries refresh queue is running or paused. */
  refreshing: boolean;
  onRefreshAll: () => void;
  onAddSources: () => void;
  onOpenInvestigation: (id: string) => void;
}

export function CombinedHome({
  overview,
  libraries,
  libraryNames,
  investigations,
  composer,
  busy,
  refreshing,
  onRefreshAll,
  onAddSources,
  onOpenInvestigation,
}: CombinedHomeProps) {
  const { coverage } = overview;
  const waiting = coverage.pending + coverage.changed;
  const searchable = coverage.searchable;
  const notSearchable = Math.max(0, coverage.totalDocuments - searchable);
  // Recent searches stay inside the same combined scope, never a member's tree.
  const recent = combinedInvestigations(investigations).slice(0, 3);
  const ownerLabel = (libraryId: string) =>
    libraryNames[libraryId] ?? libraryId.slice(0, 8);

  return (
    <div className="library-home combined-home" data-testid="combined-home">
      <div className="library-home-intro combined-home-intro">
        <span className="eyebrow">All libraries</span>
        <h2>Search across every library.</h2>
        <p>
          Search the full extracted text of every indexed document in all{" "}
          {plural(overview.libraryCount, "library", "libraries")}. A file owned by more than one
          library is searched once, and every owning library is shown on the result.
        </p>
      </div>

      {composer}

      {searchable === 0 && (
        <div className="callout callout-action">
          <span className="callout-icon" aria-hidden="true">
            {waiting > 0 ? <Clock3 size={20} /> : <FileText size={20} />}
          </span>
          <div>
            <strong>
              {waiting > 0
                ? `${plural(waiting, "file")} ${waiting === 1 ? "is" : "are"} waiting to be indexed in All libraries`
                : "All libraries has no searchable documents yet"}
            </strong>
            <p>
              {waiting > 0
                ? "Refresh All libraries to build the local index for their text. Nothing leaves this computer."
                : "Add sources to a library, then refresh. Each library stays separate and searchable on its own."}
            </p>
          </div>
          {waiting > 0 ? (
            <button
              type="button"
              className="button button-primary"
              onClick={onRefreshAll}
              disabled={busy || refreshing}
            >
              <RefreshCw size={16} className={refreshing ? "spin" : undefined} />
              {refreshing ? "Refreshing…" : "Refresh All libraries"}
            </button>
          ) : (
            <button
              type="button"
              className="button button-secondary"
              onClick={onAddSources}
              disabled={busy}
            >
              Add sources
            </button>
          )}
        </div>
      )}

      {waiting > 0 && searchable > 0 && (
        <div className="callout callout-soft">
          <span className="callout-icon" aria-hidden="true">
            <Clock3 size={19} />
          </span>
          <div>
            <strong>
              {plural(waiting, "new or changed file")} waiting across All libraries
            </strong>
            <p>
              {coverage.pending > 0 && coverage.changed > 0
                ? `${coverage.pending} waiting to be indexed · ${coverage.changed} changed since indexing.`
                : coverage.pending > 0
                  ? `${coverage.pending} waiting to be indexed.`
                  : `${coverage.changed} changed since indexing.`}{" "}
              Refresh All libraries updates each library in turn.
            </p>
          </div>
          <button
            type="button"
            className="button button-secondary button-small"
            onClick={onRefreshAll}
            disabled={busy || refreshing}
          >
            Refresh All libraries
          </button>
        </div>
      )}

      <div className="combined-glance-head">
        <div>
          <span className="eyebrow">At a glance</span>
          <h3>{plural(searchable, "document")} ready to search</h3>
        </div>
        <button
          type="button"
          className="button button-secondary button-small"
          onClick={onRefreshAll}
          disabled={busy || refreshing}
        >
          <RefreshCw size={14} className={refreshing ? "spin" : undefined} aria-hidden="true" />
          {refreshing ? "Refreshing…" : "Refresh All libraries"}
        </button>
      </div>

      <div className="combined-glance-grid">
        <div className="combined-glance-stat">
          <span>Searchable documents</span>
          <strong>{plural(searchable, "document")}</strong>
          <small>{plural(coverage.totalLocations, "location")} indexed once per file</small>
        </div>
        <div className="combined-glance-stat">
          <span>Waiting to index</span>
          <strong>{plural(waiting, "file")}</strong>
          <small>
            {waiting === 0
              ? "Nothing waiting in any library"
              : `${coverage.pending} pending · ${coverage.changed} changed`}
          </small>
        </div>
        <div className="combined-glance-stat">
          <span>Not searched</span>
          <strong>{plural(notSearchable, "file")}</strong>
          <small>
            {notSearchable === 0
              ? "Everything discovered is searchable"
              : "Listed by status below or in member coverage"}
          </small>
        </div>
        <div className="combined-glance-stat">
          <span>Discovered documents</span>
          <strong>{plural(coverage.totalDocuments, "document")}</strong>
          <small>{formatBytes(coverage.totalBytes)} of file bytes, counted once per document</small>
        </div>
        <div className="combined-glance-stat">
          <span>Libraries</span>
          <strong>{plural(overview.libraryCount, "library", "libraries")}</strong>
          <small title={libraries.map((library) => library.name).join(" · ")}>
            {libraries.map((library) => library.name).join(" · ")}
          </small>
        </div>
        <div className="combined-glance-stat">
          <span>Sources</span>
          <strong>{plural(overview.sourceRegistrations, "source registration")}</strong>
          <small>
            {overview.distinctSourcePaths === overview.sourceRegistrations
              ? `${plural(overview.distinctSourcePaths, "distinct source path")} · one per registration`
              : `${plural(overview.distinctSourcePaths, "distinct source path")} · registrations are counted separately`}
          </small>
        </div>
      </div>

      {overview.pathFallbackDocuments > 0 && (
        <p className="combined-path-fallback" data-testid="combined-path-fallback">
          <TriangleAlert size={14} aria-hidden="true" />{" "}
          {plural(overview.pathFallbackDocuments, "document")} matched by resolved path only because
          a reliable file identity was unavailable. A hard link or filesystem alias may therefore
          appear as more than one document.
        </p>
      )}

      {overview.mixedStatuses.length > 0 && (
        <div className="combined-mixed" data-testid="combined-mixed-statuses">
          <span className="eyebrow">Needs attention</span>
          <h3>
            {plural(overview.mixedStatuses.length, "document")} with differing library statuses
          </h3>
          <p>
            One resolved file can be owned by several libraries. It is counted once, using one
            refreshed copy; every owner is listed with its own status so a waiting or older copy is
            never hidden.
          </p>
          <ul className="combined-mixed-list">
            {overview.mixedStatuses.map((documentStatus) => (
              <li
                key={documentStatus.representativeDocumentId}
                className="combined-mixed-item"
                data-testid="combined-mixed-document"
                data-document-id={documentStatus.representativeDocumentId}
              >
                <div className="combined-mixed-file">
                  <strong>{documentStatus.displayName}</strong>
                  <span>{documentStatus.relativePath}</span>
                </div>
                <div className="combined-mixed-owners">
                  {documentStatus.owners.map((owner) => (
                    <span
                      key={`${owner.libraryId}:${owner.documentId}`}
                      className="combined-owner-chip"
                      data-testid="combined-owner-chip"
                      data-library-id={owner.libraryId}
                      data-status={owner.status}
                    >
                      {ownerLabel(owner.libraryId)} · {STATUS_LABEL[owner.status]}
                    </span>
                  ))}
                </div>
                <div className="combined-mixed-flags">
                  <span>Counted as: {STATUS_LABEL[documentStatus.status]}</span>
                  {documentStatus.versionMismatch && (
                    <span className="result-version-flag" data-testid="combined-mixed-version-flag">
                      Owner versions differ
                    </span>
                  )}
                </div>
              </li>
            ))}
          </ul>
        </div>
      )}

      {recent.length > 0 ? (
        <div className="recent-block">
          <div className="section-heading-row">
            <div>
              <span className="eyebrow">Saved under All libraries</span>
              <h3>Continue a recent search</h3>
            </div>
            <FolderClock size={18} aria-hidden="true" />
          </div>
          <div className="recent-grid">
            {recent.map((item) => (
              <button
                key={item.id}
                type="button"
                className="recent-card"
                onClick={() => onOpenInvestigation(item.id)}
              >
                <span className="recent-card-top">
                  <strong>{item.name}</strong>
                  <ArrowRight size={16} aria-hidden="true" />
                </span>
                <span className="recent-card-meta">
                  {plural(item.searchCount, "search", "searches")} · All libraries
                </span>
                <span className="recent-card-date">{formatDateTime(item.updatedAt)}</span>
              </button>
            ))}
          </div>
        </div>
      ) : (
        searchable > 0 && (
          <div className="how-it-works">
            <div className="how-step">
              <span>01</span>
              <div>
                <strong>Search every library at once</strong>
                <p>
                  A search from All libraries reads the full extracted text of every indexed
                  document across all {plural(overview.libraryCount, "library", "libraries")}.
                </p>
              </div>
            </div>
            <div className="how-step">
              <span>02</span>
              <div>
                <strong>Narrow inside the matches</strong>
                <p>Your next search reads every page, paragraph, and line of just those documents.</p>
              </div>
            </div>
            <div className="how-step">
              <span>03</span>
              <div>
                <strong>See every owner</strong>
                <p>
                  A file in more than one library is one result, with all owning libraries shown
                  on the file row and in the evidence pane.
                </p>
              </div>
            </div>
          </div>
        )
      )}

      <p className="combined-home-note">
        <Layers3 size={14} aria-hidden="true" /> All libraries is a live scope over the current
        libraries, not a library of its own. Manage sources in each library; the combined scope
        follows membership, renames and removals automatically.
      </p>
    </div>
  );
}
