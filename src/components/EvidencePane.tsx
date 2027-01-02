import { useEffect, useMemo, useRef } from "react";
import {
  ArrowLeft,
  ArrowUpRight,
  BookOpenText,
  Copy,
  ExternalLink,
  FileSearch,
  FolderOpen,
  LoaderCircle,
  MapPin,
} from "lucide-react";
import type { BlockPreview, DocumentSummary, Locator, Occurrence } from "../types";
import { FORMAT_LABEL, formatBytes, formatDate } from "../utils";
import { markedPartsFromUtf8Bytes } from "../evidenceMarks";
import { libraryOwnerLabels } from "../resultCards";
import "./EvidencePane.css";

export interface SelectedHit {
  blockId: number;
  document: DocumentSummary;
  locator: Locator;
  locatorLabel: string;
  heading: string | null;
  occurrences: Occurrence[];
  focusStart: number;
  focusEnd: number;
  stageId: string;
  query: string;
  mode: "exact" | "prefix";
  matchCase: boolean;
  /** All owning libraries of this document identity, supplied in combined scope only. */
  ownerLibraryIds?: string[];
  /** True when the owning libraries disagree about the indexed version. */
  versionMismatch?: boolean;
}

interface EvidencePaneProps {
  hit: SelectedHit;
  preview: BlockPreview | null;
  loading: boolean;
  error: string | null;
  onClose: () => void;
  onRetry: () => void;
  onOpenOriginal: (documentId: string) => void;
  onOpenPdfPage: (documentId: string, page: number) => void;
  /** Ask the backend to select the indexed original in File Explorer. */
  onRevealOriginal: (documentId: string) => void;
  onCopyCitation: () => void;
  /** Display names for combined-scope owner badges. */
  libraryNames?: Record<string, string>;
}

export function EvidencePane({
  hit,
  preview,
  loading,
  error,
  onClose,
  onRetry,
  onOpenOriginal,
  onOpenPdfPage,
  onRevealOriginal,
  onCopyCitation,
  libraryNames,
}: EvidencePaneProps) {
  const backRef = useRef<HTMLButtonElement>(null);
  const scrollRef = useRef<HTMLDivElement>(null);
  const parts = useMemo(() => {
    if (!preview) return [];
    // Occurrence offsets stay in UTF-8 bytes; focus is decided by original
    // byte identity before the boundaries are converted for slicing.
    return markedPartsFromUtf8Bytes(
      preview.rawText,
      hit.occurrences.map((occurrence) => ({
        start: occurrence.rawStart,
        end: occurrence.rawEnd,
        focused: occurrence.rawStart === hit.focusStart && occurrence.rawEnd === hit.focusEnd,
      })),
    );
  }, [preview, hit.occurrences, hit.focusStart, hit.focusEnd]);

  useEffect(() => {
    backRef.current?.focus({ preventScroll: true });
  }, [hit.blockId]);

  // Bring the selected occurrence into view inside the reading pane.
  useEffect(() => {
    if (!preview) return;
    const frame = window.requestAnimationFrame(() => {
      const target = scrollRef.current?.querySelector<HTMLElement>(".evidence-text .focus-mark");
      target?.scrollIntoView({ block: "center", behavior: "auto" });
    });
    return () => window.cancelAnimationFrame(frame);
  }, [preview, hit.focusStart, hit.focusEnd, hit.blockId]);

  const format = preview?.document.format ?? hit.document.format;
  const page =
    preview?.locator.kind === "pdf_page"
      ? preview.locator.page
      : hit.locator.kind === "pdf_page"
        ? hit.locator.page
        : null;
  const modeLabel =
    hit.mode === "exact"
      ? `Exact phrase${hit.matchCase ? " · Match case" : " · Ignore case"}`
      : `Words starting with “${hit.query.replace(/\*+$/, "")}”${hit.matchCase ? " · Match case" : ""}`;
  const focusedIndex = hit.occurrences.findIndex(
    (occurrence) => occurrence.rawStart === hit.focusStart && occurrence.rawEnd === hit.focusEnd,
  );
  const owners = libraryOwnerLabels(hit.ownerLibraryIds, libraryNames);

  return (
    <aside className="evidence-pane" aria-label="Evidence preview">
      <header className="evidence-header">
        <button
          ref={backRef}
          type="button"
          className="button button-secondary button-small evidence-back"
          onClick={onClose}
        >
          <ArrowLeft size={15} aria-hidden="true" /> Back to results
        </button>
        <div className="evidence-heading">
          <h2>Read in context</h2>
        </div>
      </header>

      <div className="evidence-meta">
        <div className="evidence-doc-line">
          <span className={`format-badge format-${format ?? "unknown"}`}>
            {format ? FORMAT_LABEL[format] : "FILE"}
          </span>
          <span className="evidence-filename" title={hit.document.displayName}>
            {hit.document.displayName}
          </span>
        </div>
        <div className="evidence-path-row">
          <div className="evidence-relpath" title={hit.document.relativePath}>
            {hit.document.relativePath}
          </div>
          <button
            type="button"
            className="evidence-show-in-folder"
            title="Show the original file selected in File Explorer"
            onClick={() => onRevealOriginal(hit.document.id)}
          >
            <FolderOpen size={14} aria-hidden="true" />
            Show in folder
          </button>
        </div>
        {(owners.length > 0 || hit.versionMismatch) && (
          <div className="evidence-owners" data-testid="evidence-owners">
            {owners.map((owner) => (
              <span
                className="result-owner-badge"
                data-testid="evidence-owner-badge"
                data-library-id={owner.id}
                key={owner.id}
              >
                {owner.label}
              </span>
            ))}
            {hit.versionMismatch && (
              <span className="result-version-flag" data-testid="evidence-version-flag">
                Owner versions differ
              </span>
            )}
          </div>
        )}
        <div className="evidence-facts">
          <span>{formatBytes(hit.document.sizeBytes)}</span>
          <span>Modified {formatDate(hit.document.modifiedIso)}</span>
          <span>{hit.document.pageCount && format === "pdf" ? `${hit.document.pageCount} physical pages` : `${hit.document.blockCount} locations`}</span>
        </div>
      </div>

      <div className="evidence-locator-bar">
        <div className="evidence-locator">
          <MapPin size={16} aria-hidden="true" />
          <div>
            <strong>{preview?.locatorLabel ?? hit.locatorLabel}</strong>
            {hit.heading && <span>Section: {hit.heading}</span>}
          </div>
        </div>
        <span className="evidence-occurrence">
          {focusedIndex >= 0 ? `Match ${focusedIndex + 1} of ${hit.occurrences.length} here` : `${hit.occurrences.length} here`}
        </span>
      </div>

      <div className="evidence-scroll" ref={scrollRef}>
        {loading && (
          <div className="evidence-loading" role="status">
            <LoaderCircle size={20} className="spin" /> Loading passage…
          </div>
        )}
        {!loading && error && (
          <div className="evidence-error" role="alert">
            <FileSearch size={24} />
            <strong>This passage can’t be shown</strong>
            <p>{error}</p>
            <button className="button button-secondary button-small" onClick={onRetry}>
              Try again
            </button>
          </div>
        )}
        {!loading && !error && preview && (
          <>
            <div className="evidence-text-wrap">
              <div className="evidence-text" lang="en">
                {parts.map((part, index) =>
                  part.marked ? (
                    <mark
                      key={index}
                      className={part.focused ? "focus-mark" : undefined}
                    >
                      {part.text}
                    </mark>
                  ) : (
                    <span key={index}>{part.text}</span>
                  ),
                )}
              </div>
            </div>
            <div className="evidence-why">
              <BookOpenText size={15} aria-hidden="true" />
              <div>
                <strong>Why this matched</strong>
                <span>{modeLabel}</span>
              </div>
            </div>
            {format === "docx" && (
              <p className="evidence-note">
                DOCX locations are paragraph or table-cell positions in the document. They are not
                fixed page numbers. Opening the original lands at the top of the file.
              </p>
            )}
            {(format === "txt" || format === "md") && (
              <p className="evidence-note">
                This location is an extracted line range. The full surrounding paragraph is shown
                above.
              </p>
            )}
            {format === "pdf" && (
              <p className="evidence-note">
                Page numbers are physical pages counted from the start of the PDF, not the labels
                printed on a page.
              </p>
            )}
          </>
        )}
      </div>

      <footer className="evidence-actions" aria-label="Preview actions">
        {page !== null && format === "pdf" && (
          <button
            type="button"
            className="button button-primary evidence-action-primary"
            onClick={() => onOpenPdfPage(hit.document.id, page)}
          >
            <ExternalLink size={16} aria-hidden="true" /> Open PDF p.{page}
          </button>
        )}
        <button
          type="button"
          className={`button ${page !== null && format === "pdf" ? "button-secondary" : "button-primary"}`}
          onClick={() => onOpenOriginal(hit.document.id)}
        >
          <ArrowUpRight size={16} aria-hidden="true" /> Open original
        </button>
        <button
          type="button"
          className="icon-button bordered evidence-copy"
          aria-label="Copy this citation"
          title="Copy citation"
          onClick={onCopyCitation}
        >
          <Copy size={16} aria-hidden="true" />
        </button>
      </footer>
    </aside>
  );
}
