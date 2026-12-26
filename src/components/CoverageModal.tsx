import { useEffect, useMemo, useState } from "react";
import {
  CheckCircle2,
  File,
  FileText,
  Folder,
  FolderOpen,
  LoaderCircle,
  Pencil,
  RefreshCw,
  Trash2,
  TriangleAlert,
} from "lucide-react";
import type {
  CoverageSummary,
  DocumentStatus,
  DocumentSummary,
  LibraryDetail,
  Source,
} from "../types";
import {
  FORMAT_LABEL,
  STATUS_LABEL,
  formatBytes,
  formatDateTime,
  plural,
} from "../utils";
import { Modal } from "./Modal";

interface CoverageModalProps {
  library: LibraryDetail;
  items: DocumentSummary[];
  loadingItems: boolean;
  busy: boolean;
  onClose: () => void;
  onRelink: (source: Source) => void;
  onRemoveSource: (source: Source) => void;
  onRenameLibrary: () => void;
  onDeleteLibrary: () => void;
  onRefresh: () => void;
}

type Filter = "all" | DocumentStatus;

interface Tile {
  key: Filter;
  label: string;
  detail: string;
  count: number;
}

function tilesFor(coverage: CoverageSummary): Tile[] {
  return [
    {
      key: "no_text",
      label: "No extractable text",
      detail: "Scanned or empty PDFs. OCR is not performed.",
      count: coverage.noText,
    },
    {
      key: "encrypted",
      label: "Password-protected",
      detail: "ClueDocs never guesses or bypasses passwords.",
      count: coverage.encrypted,
    },
    {
      key: "corrupt",
      label: "Damaged or unreadable",
      detail: "The file could not be parsed safely.",
      count: coverage.corrupt,
    },
    {
      key: "unsupported",
      label: "Unsupported format",
      detail: "Listed here, never searched or implied as searched.",
      count: coverage.unsupported,
    },
    {
      key: "excluded",
      label: "Excluded",
      detail: "Temporary, hidden, system, or over the safety limit.",
      count: coverage.excluded,
    },
    {
      key: "unavailable",
      label: "Unavailable",
      detail: "Online-only, offline, or not accessible when checked.",
      count: coverage.unavailable,
    },
    {
      key: "pending",
      label: "Waiting to index",
      detail: "Chosen or changed files not yet indexed.",
      count: coverage.pending,
    },
    {
      key: "changed",
      label: "Changed — refresh",
      detail: "Changed on disk and waiting for a refresh.",
      count: coverage.changed,
    },
    {
      key: "missing",
      label: "Missing",
      detail: "Previously discovered files no longer at their source path.",
      count: coverage.missing,
    },
  ];
}

export function CoverageModal({
  library,
  items,
  loadingItems,
  busy,
  onClose,
  onRelink,
  onRemoveSource,
  onRenameLibrary,
  onDeleteLibrary,
  onRefresh,
}: CoverageModalProps) {
  const [filter, setFilter] = useState<Filter>("all");
  const coverage = library.coverage;
  const tiles = useMemo(() => tilesFor(coverage), [coverage]);
  const visibleTiles = tiles.filter((tile) => tile.count > 0);
  const visibleItems = useMemo(
    () => (filter === "all" ? items : items.filter((item) => item.status === filter)),
    [items, filter],
  );

  useEffect(() => {
    setFilter("all");
  }, [library.library.id]);

  const waiting = coverage.pending + coverage.changed;

  return (
    <Modal
      title="Sources & coverage"
      eyebrow={library.library.name}
      onClose={onClose}
      width="lg"
      footer={
        <div className="coverage-footer">
          <div className="coverage-footer-left">
            <button className="button button-quiet button-small" onClick={onRenameLibrary} disabled={busy}>
              <Pencil size={14} /> Rename library
            </button>
            <button
              className="button button-quiet button-small danger-text"
              onClick={onDeleteLibrary}
              disabled={busy}
            >
              <Trash2 size={14} /> Delete library
            </button>
          </div>
          <div className="coverage-footer-right">
            {library.sources.length > 0 && (
              <button
                className="button button-secondary button-small"
                onClick={onRefresh}
                disabled={busy}
              >
                <RefreshCw size={14} className={busy ? "spin" : undefined} />
                {waiting > 0 ? "Refresh index" : "Check sources"}
              </button>
            )}
            <button className="button button-primary button-small" onClick={onClose}>
              Done
            </button>
          </div>
        </div>
      }
    >
      <div className="coverage-modal">
        <section aria-labelledby="coverage-sources-heading">
          <div className="coverage-section-head">
            <div>
              <span className="eyebrow">Chosen by you</span>
              <h3 id="coverage-sources-heading">Sources</h3>
            </div>
            <span className="section-meta">{plural(library.sources.length, "source")}</span>
          </div>
          {library.sources.length === 0 ? (
            <p className="coverage-empty">No sources are attached to this library.</p>
          ) : (
            <ul className="source-list">
              {library.sources.map((source) => {
                const statusTone =
                  source.lastStatus === "available"
                    ? "success"
                    : source.lastStatus === "inaccessible"
                      ? "warning"
                      : "danger";
                return (
                  <li key={source.id} className="source-row">
                    <span className="source-kind-icon" aria-hidden="true">
                      {source.kind === "folder" ? <FolderOpen size={19} /> : <FileText size={19} />}
                    </span>
                    <div className="source-row-main">
                      <div className="source-row-title">
                        <strong>{source.displayName}</strong>
                        <span className={`status-pill status-${statusTone}`}>
                          {source.lastStatus === "available"
                            ? source.kind === "folder"
                              ? source.includeSubfolders
                                ? "Folder · subfolders included"
                                : "Folder · top level only"
                              : "Individual document"
                            : source.lastStatus === "missing"
                              ? "Missing"
                              : "Inaccessible"}
                        </span>
                        {source.isNetwork && <span className="status-pill status-neutral">Network</span>}
                      </div>
                      <code className="source-row-path" title={source.path}>
                        {source.path}
                      </code>
                      {source.lastError && (
                        <p className="source-row-error">
                          <TriangleAlert size={13} /> {source.lastError}
                        </p>
                      )}
                      {source.lastCheckedAt && (
                        <span className="source-row-date">
                          Last checked {formatDateTime(source.lastCheckedAt)}
                        </span>
                      )}
                    </div>
                    <div className="source-row-actions">
                      <button
                        className="button button-secondary button-small"
                        onClick={() => onRelink(source)}
                        disabled={busy}
                      >
                        Relink…
                      </button>
                      <button
                        className="button button-quiet button-small danger-text"
                        onClick={() => onRemoveSource(source)}
                        disabled={busy}
                      >
                        Remove
                      </button>
                    </div>
                  </li>
                );
              })}
            </ul>
          )}
          <p className="coverage-helper">
            Originals are read-only. Relink a source when a folder or drive is renamed; removing a
            source only changes this library, never the files.
          </p>
        </section>

        <section aria-labelledby="coverage-files-heading">
          <div className="coverage-section-head">
            <div>
              <span className="eyebrow">Plain accounting</span>
              <h3 id="coverage-files-heading">What was searched</h3>
            </div>
            <span className="section-meta">
              {plural(coverage.totalDocuments, "discovered file")}
            </span>
          </div>

          <div className="coverage-summary-line">
            <div className="coverage-searchable-card">
              <span className="coverage-icon success">
                <CheckCircle2 size={20} />
              </span>
              <div>
                <strong>{plural(coverage.searchable, "searchable document")}</strong>
                <span>{plural(coverage.totalLocations, "location")} in the local index</span>
              </div>
            </div>
            <div className="coverage-unsuccessful-card">
              <strong>{plural(coverage.totalDocuments - coverage.searchable, "file")} not searched</strong>
              <span>
                {coverage.totalDocuments === coverage.searchable
                  ? "Every discovered file has searchable text."
                  : "Grouped below with an honest reason for each."}
              </span>
            </div>
          </div>

          {visibleTiles.length > 0 && (
            <div className="coverage-tiles" aria-label="Filter not-searchable files by reason">
              {filter !== "all" && (
                <button
                  className="coverage-tile coverage-tile-all"
                  onClick={() => setFilter("all")}
                  aria-pressed={false}
                >
                  <span className="coverage-tile-count">{items.length}</span>
                  <span className="coverage-tile-label">All not searched</span>
                </button>
              )}
              {visibleTiles.map((tile) => (
                <button
                  key={tile.key}
                  className={`coverage-tile ${filter === tile.key ? "is-active" : ""}`}
                  onClick={() => setFilter(tile.key)}
                  aria-pressed={filter === tile.key}
                  title={tile.detail}
                >
                  <span className="coverage-tile-count">{tile.count}</span>
                  <span className="coverage-tile-label">{tile.label}</span>
                </button>
              ))}
            </div>
          )}
          {visibleTiles.length > 0 && filter !== "all" && (
            <p className="coverage-filter-note">
              {tiles.find((tile) => tile.key === filter)?.detail}
            </p>
          )}

          {loadingItems ? (
            <div className="coverage-loading" role="status">
              <LoaderCircle size={17} className="spin" /> Loading file details…
            </div>
          ) : items.length === 0 ? (
            <div className="coverage-success">
              <CheckCircle2 size={19} />
              <div>
                <strong>Everything discovered here is searchable.</strong>
                <span>There are no skipped, waiting, or missing files to inspect.</span>
              </div>
            </div>
          ) : (
            <div className="coverage-file-list">
              <div className="coverage-list-head">
                <strong>{filter === "all" ? "Files not searched" : tiles.find((tile) => tile.key === filter)?.label}</strong>
                <span>{plural(visibleItems.length, "file")}</span>
              </div>
              {visibleItems.length === 0 ? (
                <p className="coverage-empty">No files in this group.</p>
              ) : (
                <ul>
                  {visibleItems.map((doc) => (
                    <li key={doc.id} className="coverage-file-row">
                      <span className={`format-badge format-${doc.format ?? "unknown"}`}>
                        {doc.format ? FORMAT_LABEL[doc.format] : (doc.extension || "file").toUpperCase().slice(0, 5)}
                      </span>
                      <div className="coverage-file-main">
                        <div className="coverage-file-title">
                          <strong title={doc.displayName}>{doc.displayName}</strong>
                          <span className={`doc-status doc-status-${doc.status}`}>
                            {STATUS_LABEL[doc.status]}
                          </span>
                        </div>
                        <span className="coverage-file-path" title={doc.relativePath}>
                          {doc.relativePath}
                        </span>
                        {doc.statusDetail && <p>{doc.statusDetail}</p>}
                      </div>
                      <span className="coverage-file-size">{formatBytes(doc.sizeBytes)}</span>
                    </li>
                  ))}
                </ul>
              )}
            </div>
          )}
          <p className="coverage-helper">
            OCR is intentionally absent in v1. Scanned PDFs and images inside DOCX files are never
            searched. Unsupported formats are listed above and never indexed.
          </p>
        </section>
      </div>
    </Modal>
  );
}
