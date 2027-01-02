import { BookOpenCheck, Filter, Layers3, Search, ShieldCheck } from "lucide-react";
import type { AddSourcesResponse, LibrarySummary } from "../types";
import { AddSourcesCard } from "./AddSourcesCard";

interface EmptyStateProps {
  /** Existing libraries (empty during first-run). Passed to the source flow. */
  libraries?: LibrarySummary[];
  onAdded: (result: AddSourcesResponse) => void;
  onError: (message: string) => void;
  hideAddCard?: boolean;
}

export function EmptyState({
  libraries = [],
  onAdded,
  onError,
  hideAddCard = false,
}: EmptyStateProps) {
  return (
    <div className="empty-state">
      <div className="empty-hero">
        <div className="eyebrow hero-eyebrow">
          <span className="eyebrow-line" /> Your private evidence desk
        </div>
        <h1>
          Search. Narrow.
          <br />
          <em>Find the evidence.</em>
        </h1>
        <p className="hero-copy">
          Search inside your PDFs and documents, then search again <strong>within the matches</strong>.
          Everything stays on this computer, and your originals are never modified.
        </p>
      </div>

      <div className="empty-card-wrap">
        {!hideAddCard && (
          <>
            <div className="empty-card-heading">
              <div>
                <span className="step-kicker">Start with your own documents</span>
                <h2>Add your first sources</h2>
              </div>
              <div className="local-only-pill">
                <ShieldCheck size={15} aria-hidden="true" /> Local only
              </div>
            </div>
            <AddSourcesCard
              libraries={libraries}
              currentLibraryId={null}
              scopeKind="library"
              autoFocus
              onAdded={(result) => onAdded(result)}
              onError={onError}
            />
          </>
        )}
      </div>

      <div className="empty-steps" aria-label="How ClueDocs works">
        <div className="empty-step">
          <span className="empty-step-icon">
            <Search size={18} />
          </span>
          <div>
            <strong>Search everything</strong>
            <span>Find a phrase or word family across all indexed documents.</span>
          </div>
        </div>
        <span className="empty-step-connector" aria-hidden="true" />
        <div className="empty-step">
          <span className="empty-step-icon">
            <Filter size={18} />
          </span>
          <div>
            <strong>Narrow inside the matches</strong>
            <span>Search every page, paragraph, and line of just those documents.</span>
          </div>
        </div>
        <span className="empty-step-connector" aria-hidden="true" />
        <div className="empty-step">
          <span className="empty-step-icon">
            <BookOpenCheck size={18} />
          </span>
          <div>
            <strong>Verify the wording</strong>
            <span>Read each passage in context and keep a clear record of the evidence.</span>
          </div>
        </div>
      </div>
      <div className="empty-footnote">
        <Layers3 size={14} aria-hidden="true" />
        Supports PDF with a text layer, DOCX, TXT, and Markdown. Scanned pages are never guessed at or OCR’d.
      </div>
    </div>
  );
}
