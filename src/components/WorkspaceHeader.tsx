import {
  BadgeCheck,
  Database,
  FilePlus2,
  LoaderCircle,
  Pencil,
  RefreshCw,
  Trash2,
} from "lucide-react";
import type { LibraryDetail } from "../types";
import { plural } from "../utils";

interface WorkspaceHeaderProps {
  library: LibraryDetail;
  busy: boolean;
  indexingThisLibrary: boolean;
  onAddSources: () => void;
  onRefresh: () => void;
  onOpenDetails: () => void;
  onRename: () => void;
  onDelete: () => void;
}

export function WorkspaceHeader({
  library,
  busy,
  indexingThisLibrary,
  onAddSources,
  onRefresh,
  onOpenDetails,
  onRename,
  onDelete,
}: WorkspaceHeaderProps) {
  const { library: summary, coverage } = library;
  const notSearchable = coverage.totalDocuments - coverage.searchable;
  const waiting = coverage.pending + coverage.changed;
  const refreshLabel =
    waiting > 0 ? (coverage.searchable === 0 ? "Build index" : "Refresh index") : "Refresh index";

  return (
    <header className="workspace-header">
      <div className="workspace-library">
        <span className="eyebrow">Library</span>
        <div className="library-title-row">
          <h1 title={summary.name}>{summary.name}</h1>
          <button
            className="icon-button subtle"
            aria-label="Rename library"
            title="Rename library"
            onClick={onRename}
            disabled={busy}
          >
            <Pencil size={15} />
          </button>
          <button
            className="icon-button subtle danger-hover"
            aria-label="Delete library"
            title="Delete library"
            onClick={onDelete}
            disabled={busy}
          >
            <Trash2 size={15} />
          </button>
        </div>
        <button className="coverage-link" onClick={onOpenDetails}>
          <BadgeCheck size={15} aria-hidden="true" />
          {coverage.searchable > 0 ? (
            <>
              <strong>{coverage.searchable} searchable</strong>
              {notSearchable > 0 ? ` · ${notSearchable} not searchable` : " · all discovered files searchable"}
            </>
          ) : coverage.totalDocuments > 0 ? (
            <>
              <strong>Nothing searchable yet</strong> · {plural(coverage.totalDocuments, "discovered file")}
            </>
          ) : (
            <>No documents discovered yet</>
          )}
          <span className="coverage-link-action">Sources &amp; coverage</span>
        </button>
      </div>
      <div className="workspace-actions">
        <button className="button button-secondary" onClick={onAddSources} disabled={busy}>
          <FilePlus2 size={16} /> Add sources
        </button>
        <button
          className={`button ${waiting > 0 ? "button-primary" : "button-secondary"}`}
          onClick={onRefresh}
          disabled={busy || summary.sourceCount === 0}
          title={
            waiting > 0
              ? `${waiting} file${waiting === 1 ? "" : "s"} waiting to be indexed`
              : "Check sources for new, changed, or missing files"
          }
        >
          {indexingThisLibrary ? (
            <LoaderCircle size={16} className="spin" />
          ) : (
            <RefreshCw size={16} />
          )}
          {indexingThisLibrary ? "Indexing…" : refreshLabel}
          {waiting > 0 && !indexingThisLibrary && (
            <span className="button-count">{waiting}</span>
          )}
        </button>
        <button
          className="icon-button bordered"
          aria-label="Open sources and coverage"
          title="Sources & coverage"
          onClick={onOpenDetails}
        >
          <Database size={17} />
        </button>
      </div>
    </header>
  );
}
