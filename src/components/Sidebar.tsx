import { FolderSearch, History, LockKeyhole, Plus, Search } from "lucide-react";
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
  onSelectLibrary: (id: string) => void;
  onSelectInvestigation: (id: string) => void;
}

export function Sidebar({
  libraries,
  investigations,
  activeLibraryId,
  activeInvestigationId,
  version,
  onNewInvestigation,
  onSelectLibrary,
  onSelectInvestigation,
}: SidebarProps) {
  return (
    <aside className="sidebar" aria-label="ClueDocs navigation">
      <div className="brand">
        <img className="brand-mark" src={logoUrl} alt="" width={38} height={38} />
        <div>
          <div className="brand-name">ClueDocs</div>
          <div className="brand-tagline">Search. Narrow. Find.</div>
        </div>
      </div>

      <button className="new-investigation-button" onClick={onNewInvestigation}>
        <Plus size={17} aria-hidden="true" />
        New investigation
      </button>

      <nav className="sidebar-scroll" aria-label="Libraries and saved investigations">
        <section className="sidebar-section" aria-labelledby="libraries-heading">
          <div className="sidebar-heading-row">
            <h2 id="libraries-heading">Libraries</h2>
            {libraries.length > 0 && <span className="sidebar-count">{libraries.length}</span>}
          </div>
          {libraries.length === 0 ? (
            <p className="sidebar-empty">Your libraries will appear here after you add your first source.</p>
          ) : (
            <ul className="sidebar-list">
              {libraries.map((library) => {
                const active = library.id === activeLibraryId;
                return (
                  <li key={library.id}>
                    <button
                      className={`sidebar-item library-item ${active ? "is-active" : ""}`}
                      aria-current={active ? "page" : undefined}
                      onClick={() => onSelectLibrary(library.id)}
                      title={library.name}
                    >
                      <span className="sidebar-icon" aria-hidden="true">
                        <FolderSearch size={17} />
                      </span>
                      <span className="sidebar-item-text">
                        <span className="sidebar-item-title">{library.name}</span>
                        <span className="sidebar-item-meta">
                          {library.coverage.pending + library.coverage.changed > 0
                            ? `${library.coverage.searchable} searchable · ${library.coverage.pending + library.coverage.changed} waiting`
                            : `${plural(library.coverage.searchable, "searchable document")}`}
                        </span>
                      </span>
                    </button>
                  </li>
                );
              })}
            </ul>
          )}
        </section>

        <section className="sidebar-section" aria-labelledby="investigations-heading">
          <div className="sidebar-heading-row">
            <h2 id="investigations-heading">Investigations</h2>
            {investigations.length > 0 && (
              <span className="sidebar-count">{investigations.length}</span>
            )}
          </div>
          {investigations.length === 0 ? (
            <p className="sidebar-empty">
              Saved trails appear here. Each step stays inside the documents matched before it.
            </p>
          ) : (
            <ul className="sidebar-list">
              {investigations.map((investigation) => {
                const active = investigation.id === activeInvestigationId;
                return (
                  <li key={investigation.id}>
                    <button
                      className={`sidebar-item investigation-item ${active ? "is-active" : ""}`}
                      aria-current={active ? "page" : undefined}
                      onClick={() => onSelectInvestigation(investigation.id)}
                      title={`${investigation.name} — ${investigation.libraryName}`}
                    >
                      <span className="sidebar-icon" aria-hidden="true">
                        {active ? <Search size={16} /> : <History size={16} />}
                      </span>
                      <span className="sidebar-item-text">
                        <span className="sidebar-item-title">{investigation.name}</span>
                        <span className="sidebar-item-meta">
                          {investigation.libraryName} · {plural(investigation.stageCount, "step")} ·{" "}
                          {investigation.finalDocumentCount} docs
                        </span>
                        <span className="sidebar-item-date">
                          {formatDateTime(investigation.updatedAt)}
                        </span>
                      </span>
                    </button>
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
