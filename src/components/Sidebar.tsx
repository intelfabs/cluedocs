import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { ChevronRight, FolderSearch, Layers3, LockKeyhole, Plus } from "lucide-react";
import logoUrl from "../../src-tauri/icons/128x128.png";
import type { ActiveScope, InvestigationSummary, LibrarySummary } from "../types";
import { formatDateTime, plural } from "../utils";
import "../styles/combined.css";

interface SidebarProps {
  libraries: LibrarySummary[];
  investigations: InvestigationSummary[];
  /** Physical library that owns the current workspace, or null in combined/empty scope. */
  activeLibraryId: string | null;
  activeInvestigationId: string | null;
  version: string;
  /**
   * Explicit workspace scope. When omitted, the Sidebar falls back to the
   * legacy physical-library-only behaviour (`activeLibraryId`).
   */
  activeScope?: ActiveScope;
  /** Searchable-document count for the pinned All-libraries row (combined overview). */
  combinedSearchable?: number;
  /**
   * One-shot request to bring a library row into view (for example right after
   * a committed add). Scrolls with `block: "nearest"` once per nonce and never
   * moves keyboard focus.
   */
  revealLibrary?: { id: string; nonce: number } | null;
  onNewInvestigation: () => void;
  /**
   * @deprecated v0.4.1 — the sidebar no longer opens the generic add-source
   * dialog. Its first action opens the create-library flow through
   * `onNewLibrary`. Kept optional so existing callers keep compiling.
   */
  onAddSources?: () => void;
  onNewLibrary: () => void;
  onSelectLibrary: (id: string) => void;
  onSelectAllLibraries?: () => void;
  onSelectInvestigation: (id: string) => void;
}

function libraryStatusLabel(library: LibrarySummary): string {
  const waiting = library.coverage.pending + library.coverage.changed;
  if (waiting > 0) return `${waiting.toLocaleString()} waiting`;
  return `${library.coverage.searchable.toLocaleString()} ${
    library.coverage.searchable === 1 ? "doc" : "docs"
  }`;
}

export function Sidebar({
  libraries,
  investigations,
  activeLibraryId,
  activeInvestigationId,
  version,
  activeScope,
  combinedSearchable,
  revealLibrary,
  onNewInvestigation,
  onNewLibrary,
  onSelectLibrary,
  onSelectAllLibraries,
  onSelectInvestigation,
}: SidebarProps) {
  const combinedActive = activeScope?.kind === "all_libraries";
  const showCombined = libraries.length >= 2;
  const [combinedExpanded, setCombinedExpanded] = useState(
    () => activeScope?.kind === "all_libraries",
  );
  const [expandedLibraryIds, setExpandedLibraryIds] = useState<Set<string>>(
    () => new Set(activeLibraryId ? [activeLibraryId] : []),
  );
  const libraryRowRefs = useRef<Map<string, HTMLButtonElement>>(new Map());
  const handledRevealRef = useRef<string | null>(null);

  // Follow active-library changes (including opening a search from another
  // library), but leave any manual collapse alone while the id stays the same.
  useEffect(() => {
    if (!activeLibraryId) return;
    setExpandedLibraryIds((previous) => {
      if (previous.has(activeLibraryId)) return previous;
      const next = new Set(previous);
      next.add(activeLibraryId);
      return next;
    });
  }, [activeLibraryId]);

  // All libraries is a context like a library: follow it when the combined
  // scope becomes active, without overriding a manual collapse while it stays.
  useEffect(() => {
    if (combinedActive) setCombinedExpanded(true);
  }, [combinedActive]);

  // Bring a freshly committed library into view once per reveal request. The
  // row may arrive in `libraries` on a later render, so an unresolved id is
  // left unhandled and retried when the list changes; a resolved request is
  // never repeated for the same nonce and never steals keyboard focus.
  useEffect(() => {
    if (!revealLibrary) return;
    const revealKey = `${revealLibrary.nonce}:${revealLibrary.id}`;
    if (handledRevealRef.current === revealKey) return;
    const row = libraryRowRefs.current.get(revealLibrary.id);
    if (!row) return;
    handledRevealRef.current = revealKey;
    // jsdom has no layout engine and no scrollIntoView; real WebView2 does.
    if (typeof row.scrollIntoView === "function") {
      row.scrollIntoView({ block: "nearest" });
    }
  }, [revealLibrary, libraries]);

  const toggleLibraryExpanded = useCallback((libraryId: string) => {
    setExpandedLibraryIds((previous) => {
      const next = new Set(previous);
      if (next.has(libraryId)) next.delete(libraryId);
      else next.add(libraryId);
      return next;
    });
  }, []);

  // Group by durable owner: combined investigations have no physical library
  // id and sit under the pinned All-libraries row; everything else stays under
  // its library id, preserving backend order in both places.
  const investigationsByOwner = useMemo(() => {
    const grouped = new Map<string | null, InvestigationSummary[]>();
    for (const investigation of investigations) {
      const key =
        investigation.ownerKind === "all_libraries" || investigation.libraryId === null
          ? null
          : investigation.libraryId;
      const existing = grouped.get(key);
      if (existing) existing.push(investigation);
      else grouped.set(key, [investigation]);
    }
    return grouped;
  }, [investigations]);

  const combinedInvestigations = investigationsByOwner.get(null) ?? [];
  const combinedDocCount =
    combinedSearchable ??
    libraries.reduce((total, library) => total + library.coverage.searchable, 0);
  const combinedCurrentPage = combinedActive && activeInvestigationId === null;

  return (
    <aside className="sidebar" aria-label="ClueDocs navigation">
      <div className="brand">
        <img className="brand-mark" src={logoUrl} alt="" width={34} height={34} />
        <div className="brand-name">ClueDocs</div>
      </div>

      <div className="sidebar-actions">
        <button
          type="button"
          className="sidebar-action sidebar-action-primary"
          onClick={onNewLibrary}
          title="Create a new library"
        >
          <Plus size={16} aria-hidden="true" />
          <span>New library</span>
        </button>
        <button
          type="button"
          className="sidebar-action"
          onClick={onNewInvestigation}
          title="Start a new search"
        >
          <Plus size={16} aria-hidden="true" />
          <span>New search</span>
        </button>
      </div>

      <nav className="sidebar-scroll" aria-label="Libraries and saved searches">
        <section className="sidebar-section" aria-labelledby="libraries-heading">
          <div className="sidebar-heading-row">
            <h2 id="libraries-heading">Libraries</h2>
            {libraries.length > 0 && (
              <span className="sidebar-count" title="Physical libraries">
                {libraries.length}
              </span>
            )}
          </div>
          {libraries.length === 0 && !showCombined ? (
            <p className="sidebar-empty">Your libraries will appear here after you add your first source.</p>
          ) : (
            <ul className="sidebar-list library-list">
              {showCombined && (
                <li
                  className={`combined-nav-group${combinedActive ? " is-context" : ""}${
                    combinedExpanded && combinedInvestigations.length > 0 ? " is-expanded" : ""
                  }`}
                  data-testid="sidebar-all-libraries"
                >
                  <div className="library-row">
                    {combinedInvestigations.length > 0 ? (
                      <button
                        type="button"
                        className="library-disclosure"
                        aria-label={`${
                          combinedExpanded ? "Collapse" : "Expand"
                        } saved searches for All libraries`}
                        aria-expanded={combinedExpanded}
                        aria-controls="sidebar-all-libraries-searches"
                        title={`${combinedExpanded ? "Collapse" : "Expand"} saved searches for All libraries`}
                        onClick={() => setCombinedExpanded((expanded) => !expanded)}
                      >
                        <ChevronRight size={16} aria-hidden="true" />
                      </button>
                    ) : (
                      <span className="library-disclosure-spacer" aria-hidden="true" />
                    )}
                    <button
                      type="button"
                      className={`sidebar-item library-item combined-item${
                        combinedCurrentPage ? " is-selected" : ""
                      }${combinedActive ? " is-context" : ""}`}
                      aria-current={combinedCurrentPage ? "page" : undefined}
                      onClick={() => onSelectAllLibraries?.()}
                      title={`All libraries — Combined · ${plural(
                        libraries.length,
                        "library",
                        "libraries",
                      )} · ${combinedDocCount} searchable ${combinedDocCount === 1 ? "document" : "documents"}`}
                    >
                      <span className="sidebar-icon" aria-hidden="true">
                        <Layers3 size={16} />
                      </span>
                      <span className="sidebar-item-text">
                        <span className="sidebar-item-title">All libraries</span>
                        <span className="sidebar-item-meta">
                          Combined · {plural(libraries.length, "library", "libraries")} ·{" "}
                          {combinedDocCount} searchable{" "}
                          {combinedDocCount === 1 ? "document" : "documents"}
                        </span>
                      </span>
                    </button>
                  </div>
                  {combinedInvestigations.length > 0 && (
                    <ul
                      id="sidebar-all-libraries-searches"
                      className="library-searches"
                      aria-label="Saved searches in All libraries"
                      hidden={!combinedExpanded}
                    >
                      {combinedInvestigations.map((investigation) => {
                        const active = investigation.id === activeInvestigationId;
                        return (
                          <li key={investigation.id}>
                            <button
                              type="button"
                              className={`sidebar-item investigation-item${
                                active ? " is-selected" : ""
                              }`}
                              aria-current={active ? "page" : undefined}
                              onClick={() => onSelectInvestigation(investigation.id)}
                              title={investigation.name}
                              data-context-menu="saved-search"
                              data-investigation-id={investigation.id}
                              data-owner-kind="all_libraries"
                            >
                              <span className="sidebar-item-text">
                                <span className="sidebar-item-title">{investigation.name}</span>
                                <span className="sidebar-item-meta">
                                  {plural(investigation.searchCount, "search", "searches")} ·{" "}
                                  {formatDateTime(investigation.updatedAt)}
                                </span>
                              </span>
                            </button>
                          </li>
                        );
                      })}
                    </ul>
                  )}
                </li>
              )}
              {libraries.map((library, index) => {
                const libraryInvestigations = investigationsByOwner.get(library.id) ?? [];
                const hasSearches = libraryInvestigations.length > 0;
                const expanded = expandedLibraryIds.has(library.id);
                const isContext = !combinedActive && library.id === activeLibraryId;
                const isCurrentPage = isContext && activeInvestigationId === null;
                const groupId = `sidebar-library-searches-${index}`;
                const disclosureLabel = `${expanded ? "Collapse" : "Expand"} saved searches for ${library.name}`;

                return (
                  <li
                    key={library.id}
                    data-library-id={library.id}
                    className={`library-group${isContext ? " is-context" : ""}${
                      expanded && hasSearches ? " is-expanded" : ""
                    }`}
                  >
                    <div className="library-row">
                      {hasSearches ? (
                        <button
                          type="button"
                          className="library-disclosure"
                          aria-label={disclosureLabel}
                          aria-expanded={expanded}
                          aria-controls={groupId}
                          title={disclosureLabel}
                          onClick={() => toggleLibraryExpanded(library.id)}
                        >
                          <ChevronRight size={16} aria-hidden="true" />
                        </button>
                      ) : (
                        <span className="library-disclosure-spacer" aria-hidden="true" />
                      )}
                      <button
                        type="button"
                        ref={(node) => {
                          if (node) libraryRowRefs.current.set(library.id, node);
                          else libraryRowRefs.current.delete(library.id);
                        }}
                        className={`sidebar-item library-item${isCurrentPage ? " is-selected" : ""}${
                          isContext ? " is-context" : ""
                        }`}
                        aria-current={isCurrentPage ? "page" : undefined}
                        onClick={() => onSelectLibrary(library.id)}
                        title={library.name}
                        data-library-id={library.id}
                      >
                        <span className="sidebar-icon" aria-hidden="true">
                          <FolderSearch size={16} />
                        </span>
                        <span className="sidebar-item-text">
                          <span className="sidebar-item-title">{library.name}</span>
                          <span className="sidebar-item-meta">{libraryStatusLabel(library)}</span>
                        </span>
                      </button>
                    </div>

                    {hasSearches && (
                      <ul
                        id={groupId}
                        className="library-searches"
                        aria-label={`Saved searches in ${library.name}`}
                        hidden={!expanded}
                      >
                        {libraryInvestigations.map((investigation) => {
                          const active = investigation.id === activeInvestigationId;
                          return (
                            <li key={investigation.id}>
                              <button
                                type="button"
                                className={`sidebar-item investigation-item${
                                  active ? " is-selected" : ""
                                }`}
                                aria-current={active ? "page" : undefined}
                                onClick={() => onSelectInvestigation(investigation.id)}
                                title={investigation.name}
                                data-context-menu="saved-search"
                                data-investigation-id={investigation.id}
                                data-owner-kind="library"
                              >
                                <span className="sidebar-item-text">
                                  <span className="sidebar-item-title">{investigation.name}</span>
                                  <span className="sidebar-item-meta">
                                    {plural(investigation.searchCount, "search", "searches")} ·{" "}
                                    {formatDateTime(investigation.updatedAt)}
                                  </span>
                                </span>
                              </button>
                            </li>
                          );
                        })}
                      </ul>
                    )}
                  </li>
                );
              })}
            </ul>
          )}
        </section>
      </nav>

      <div className="sidebar-footer">
        <div className="privacy-note">
          <LockKeyhole size={16} aria-hidden="true" />
          <span>Stored only on this PC. Originals are never modified.</span>
        </div>
        <div className="sidebar-version">ClueDocs {version} · MIT</div>
      </div>
    </aside>
  );
}
