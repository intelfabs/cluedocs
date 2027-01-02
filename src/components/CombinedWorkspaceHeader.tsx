import { BadgeCheck, FilePlus2, LoaderCircle, RefreshCw } from "lucide-react";
import type { CombinedOverview } from "../types";
import { plural } from "../utils";
import "../styles/combined.css";

interface CombinedWorkspaceHeaderProps {
  overview: CombinedOverview;
  /** True while any indexing job or refresh queue is active. */
  busy: boolean;
  /** True while the All-libraries refresh queue is running or paused. */
  refreshing: boolean;
  onAddSources: () => void;
  onRefreshAll: () => void;
}

export function CombinedWorkspaceHeader({
  overview,
  busy,
  refreshing,
  onAddSources,
  onRefreshAll,
}: CombinedWorkspaceHeaderProps) {
  const coverage = overview.coverage;
  const waiting = coverage.pending + coverage.changed;
  const searchable = coverage.searchable;
  const notSearchable = Math.max(0, coverage.totalDocuments - searchable);
  return (
    <header className="workspace-header combined-workspace-header">
      <div className="workspace-library">
        <span className="eyebrow">Search scope</span>
        <div className="library-title-row">
          <h1 title="All libraries">All libraries</h1>
        </div>
        <div className="combined-coverage-summary" data-testid="combined-coverage-summary">
          <BadgeCheck size={16} aria-hidden="true" />
          {searchable > 0 ? (
            <>
              <strong>{searchable} searchable</strong>
              {waiting > 0 ? ` · ${waiting} waiting` : ""}
              {notSearchable > 0 ? ` · ${notSearchable} not searchable` : " · all discovered files searchable"}
            </>
          ) : coverage.totalDocuments > 0 ? (
            <>
              <strong>Nothing searchable yet</strong> ·{" "}
              {plural(coverage.totalDocuments, "discovered file")}
              {waiting > 0 ? ` · ${waiting} waiting` : ""}
            </>
          ) : (
            <>No documents discovered yet</>
          )}
          <span className="coverage-link-action">
            {plural(overview.libraryCount, "library", "libraries")} ·{" "}
            {plural(overview.sourceRegistrations, "source registration")}
          </span>
        </div>
      </div>
      <div className="workspace-actions">
        <button
          type="button"
          className="button button-secondary"
          onClick={onAddSources}
          disabled={busy}
          title="Add files or folders to a library"
        >
          <FilePlus2 size={16} aria-hidden="true" /> Add files or folders
        </button>
        <button
          type="button"
          className={`button ${waiting > 0 ? "button-primary" : "button-secondary"}`}
          onClick={onRefreshAll}
          disabled={busy || refreshing}
          title={
            refreshing
              ? "Refreshing every library in turn. Search is locked until this refresh finishes."
              : "Refresh every library in turn, one indexing job at a time"
          }
        >
          {refreshing ? (
            <LoaderCircle size={16} className="spin" aria-hidden="true" />
          ) : (
            <RefreshCw size={16} aria-hidden="true" />
          )}
          {refreshing ? "Refreshing…" : "Refresh All libraries"}
          {waiting > 0 && !refreshing && <span className="button-count">{waiting}</span>}
        </button>
      </div>
    </header>
  );
}
