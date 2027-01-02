import type { ReactNode } from "react";
import {
  ArrowRight,
  CheckCircle2,
  Clock3,
  FileText,
  FolderClock,
  RefreshCw,
  ShieldCheck,
} from "lucide-react";
import type { InvestigationSummary, LibraryDetail } from "../types";
import { formatDateTime, formatElapsed, plural } from "../utils";

interface LibraryHomeProps {
  library: LibraryDetail;
  investigations: InvestigationSummary[];
  composer: ReactNode;
  busy: boolean;
  indexingThisLibrary: boolean;
  onBuildIndex: () => void;
  onOpenInvestigation: (id: string) => void;
  onOpenCoverage: () => void;
}

export function LibraryHome({
  library,
  investigations,
  composer,
  busy,
  indexingThisLibrary,
  onBuildIndex,
  onOpenInvestigation,
  onOpenCoverage,
}: LibraryHomeProps) {
  const { coverage } = library;
  const waiting = coverage.pending + coverage.changed;
  const recent = investigations.filter((item) => item.libraryId === library.library.id).slice(0, 3);
  const skipped = coverage.totalDocuments - coverage.searchable;

  return (
    <div className="library-home">
      <div className="library-home-intro">
        <span className="eyebrow">New search</span>
        <h2>Find your first clue.</h2>
        <p>
          Search the full extracted text of every indexed document. Then search inside the matches
          and branch from any result set.
        </p>
      </div>

      {composer}

      {coverage.searchable === 0 && (
        <div className="callout callout-action">
          <span className="callout-icon" aria-hidden="true">
            {waiting > 0 ? <Clock3 size={20} /> : <FileText size={20} />}
          </span>
          <div>
            <strong>
              {waiting > 0
                ? `${plural(waiting, "file")} ${waiting === 1 ? "is" : "are"} waiting to be indexed`
                : "This library has no searchable documents yet"}
            </strong>
            <p>
              {waiting > 0
                ? "Build the local index to make their text searchable. Nothing leaves this computer."
                : "Inspect sources and coverage to see what was found, or add another folder or document."}
            </p>
          </div>
          {waiting > 0 ? (
            <button
              className="button button-primary"
              onClick={onBuildIndex}
              disabled={busy || indexingThisLibrary}
            >
              <RefreshCw size={16} className={indexingThisLibrary ? "spin" : undefined} />
              {indexingThisLibrary ? "Indexing…" : coverage.searchable === 0 && library.library.lastIndexedAt === null ? "Build index" : "Continue indexing"}
            </button>
          ) : (
            <button className="button button-secondary" onClick={onOpenCoverage}>
              Inspect coverage
            </button>
          )}
        </div>
      )}

      {waiting > 0 && coverage.searchable > 0 && (
        <div className="callout callout-soft">
          <span className="callout-icon" aria-hidden="true">
            <Clock3 size={19} />
          </span>
          <div>
            <strong>{plural(waiting, "new or changed file")} waiting</strong>
            <p>Refresh the index to include the latest versions in your searches.</p>
          </div>
          <button
            className="button button-secondary button-small"
            onClick={onBuildIndex}
            disabled={busy || indexingThisLibrary}
          >
            Refresh index
          </button>
        </div>
      )}

      {coverage.searchable > 0 && (
        <div className="library-glance">
          <div className="glance-head">
            <div>
              <span className="eyebrow">At a glance</span>
              <h3>
                {plural(coverage.searchable, "document")} ready to search
              </h3>
            </div>
            {library.library.lastIndexedAt && (
              <span className="glance-updated">Indexed {formatDateTime(library.library.lastIndexedAt)}</span>
            )}
          </div>
          <div className="glance-grid">
            <div className="glance-stat">
              <span>Searchable text</span>
              <strong>{plural(coverage.searchable, "document")}</strong>
              <small>{plural(coverage.totalLocations, "location")} indexed</small>
            </div>
            <div className="glance-stat">
              <span>Not searched</span>
              <strong>{plural(skipped, "file")}</strong>
              <small>
                {skipped === 0 ? "Everything discovered is searchable" : "Listed plainly in coverage"}
              </small>
            </div>
            <div className="glance-stat">
              <span>Sources</span>
              <strong>{plural(library.sources.length, "source")}</strong>
              <small>
                {library.sources.some((source) => source.isNetwork)
                  ? "Includes a network location"
                  : "Local folders or documents"}
              </small>
            </div>
          </div>
          <button className="glance-link" onClick={onOpenCoverage}>
            <ShieldCheck size={16} aria-hidden="true" /> See exactly what is and isn’t searchable
            <ArrowRight size={16} aria-hidden="true" />
          </button>
        </div>
      )}

      {recent.length > 0 ? (
        <div className="recent-block">
          <div className="section-heading-row">
            <div>
              <span className="eyebrow">Saved locally</span>
              <h3>Continue a recent search</h3>
            </div>
            <FolderClock size={16} aria-hidden="true" />
          </div>
          <div className="recent-grid">
            {recent.map((item) => (
              <button
                key={item.id}
                className="recent-card"
                onClick={() => onOpenInvestigation(item.id)}
              >
                <span className="recent-card-top">
                  <strong>{item.name}</strong>
                  <ArrowRight size={16} aria-hidden="true" />
                </span>
                <span className="recent-card-meta">
                  {plural(item.searchCount, "search", "searches")}
                </span>
                <span className="recent-card-date">{formatDateTime(item.updatedAt)}</span>
              </button>
            ))}
          </div>
        </div>
      ) : (
        coverage.searchable > 0 && (
          <div className="how-it-works">
            <div className="how-step">
              <span>01</span>
              <div>
                <strong>Search all indexed documents</strong>
                <p>Look for an exact phrase or a word family in the full extracted text.</p>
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
                <strong>Keep a visible search tree</strong>
                <p>
                  Every search is saved automatically. Branch inside any result set, or return to
                  an earlier search.
                </p>
              </div>
            </div>
          </div>
        )
      )}
    </div>
  );
}
