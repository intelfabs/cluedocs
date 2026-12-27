import { useCallback, useEffect, useMemo, useState } from "react";
import { ChevronRight, FolderSearch, LockKeyhole, Plus } from "lucide-react";
import logoUrl from "../../src-tauri/icons/128x128.png";
import type { InvestigationSummary, LibrarySummary } from "../types";
import { formatDateTime, plural } from "../utils";

interface SidebarProps {
  libraries: LibrarySummary[];
  investigations: InvestigationSummary[];
  activeLibraryId: string | null;
  activeInvestigationId: string | null;
  version: string;
  onNewInvestigation: () => void;
  onAddSources: () => void;
  onSelectLibrary: (id: string) => void;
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
  onNewInvestigation,
  onAddSources,
  onSelectLibrary,
  onSelectInvestigation,
}: SidebarProps) {
  const [expandedLibraryIds, setExpandedLibraryIds] = useState<Set<string>>(
    () => new Set(activeLibraryId ? [activeLibraryId] : []),
  );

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

  const toggleLibraryExpanded = useCallback((libraryId: string) => {
    setExpandedLibraryIds((previous) => {
      const next = new Set(previous);
      if (next.has(libraryId)) next.delete(libraryId);
      else next.add(libraryId);
      return next;
    });
  }, []);

  // Group by durable library id, preserving backend order both between
  // libraries and within each library's saved-search list.
  const investigationsByLibrary = useMemo(() => {
    const grouped = new Map<string, InvestigationSummary[]>();
    for (const investigation of investigations) {
      const existing = grouped.get(investigation.libraryId);
      if (existing) existing.push(investigation);
      else grouped.set(investigation.libraryId, [investigation]);
    }
    return grouped;
  }, [investigations]);

  return (
    <aside className="sidebar" aria-label="ClueDocs navigation">
      <div className="brand">
        <img className="brand-mark" src={logoUrl} alt="" width={34} height={34} />
        <div className="brand-name">ClueDocs</div>
      </div>

      <div className="sidebar-actions">
        <button type="button" className="sidebar-action" onClick={onAddSources}>
          <Plus size={15} aria-hidden="true" />
          <span>Add source</span>
        </button>
        <button type="button" className="sidebar-action" onClick={onNewInvestigation}>
          <Plus size={15} aria-hidden="true" />
          <span>New search</span>
        </button>
      </div>

      <nav className="sidebar-scroll" aria-label="Libraries and saved searches">
        <section className="sidebar-section" aria-labelledby="libraries-heading">
          <div className="sidebar-heading-row">
            <h2 id="libraries-heading">Libraries</h2>
            {libraries.length > 0 && <span className="sidebar-count">{libraries.length}</span>}
          </div>
          {libraries.length === 0 ? (
            <p className="sidebar-empty">Your libraries will appear here after you add your first source.</p>
          ) : (
            <ul className="sidebar-list library-list">
              {libraries.map((library, index) => {
                const libraryInvestigations = investigationsByLibrary.get(library.id) ?? [];
                const hasSearches = libraryInvestigations.length > 0;
                const expanded = expandedLibraryIds.has(library.id);
                const isContext = library.id === activeLibraryId;
                const isCurrentPage = isContext && activeInvestigationId === null;
                const groupId = `sidebar-library-searches-${index}`;
                const disclosureLabel = `${expanded ? "Collapse" : "Expand"} saved searches for ${library.name}`;

                return (
                  <li
                    key={library.id}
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
                          <ChevronRight size={14} aria-hidden="true" />
                        </button>
                      ) : (
                        <span className="library-disclosure-spacer" aria-hidden="true" />
                      )}
                      <button
                        type="button"
                        className={`sidebar-item library-item${isCurrentPage ? " is-selected" : ""}${
                          isContext ? " is-context" : ""
                        }`}
                        aria-current={isCurrentPage ? "page" : undefined}
                        onClick={() => onSelectLibrary(library.id)}
                        title={library.name}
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
          <LockKeyhole size={15} aria-hidden="true" />
          <span>Stored only on this PC. Originals are never modified.</span>
        </div>
        <div className="sidebar-version">ClueDocs {version} · MIT</div>
      </div>
    </aside>
  );
}
