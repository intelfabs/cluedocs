import {
  useEffect,
  useId,
  useLayoutEffect,
  useMemo,
  useRef,
  useSyncExternalStore,
  type CSSProperties,
  type ReactNode,
} from "react";
import { ChevronDown, ChevronRight, Layers3 } from "lucide-react";
import type {
  DocumentHitGroup,
  DocumentSummary,
  StageRecord,
  StageResult,
} from "../types";
import { ancestorStageIds, buildStageTree, type StageTreeNode } from "../treeModel";
import { FORMAT_LABEL, modeLabel, parentStageIdOf, plural } from "../utils";
import { libraryOwnerLabels } from "../resultCards";
import {
  TREE_DEPTH_INDENT_CAP,
  TREE_DOC_BATCH,
  TREE_SMALL_STAGE_LIMIT,
  collapseAllTreeView,
  createTreeViewStore,
  documentDisclosure,
  getSessionTreeViewStore,
  showActivePathTreeView,
  showNextDocumentBatch,
  syncTreeView,
  toggleBranchExpanded,
  toggleDocumentsOpen,
  toggleRootOpen,
  type TreeViewStore,
} from "../treeViewState";
import "./SearchTree.css";

export { TREE_DOC_BATCH, TREE_SMALL_STAGE_LIMIT } from "../treeViewState";

interface SearchTreeProps {
  stages: StageRecord[];
  allCount: number;
  activeStageId: string | null;
  activeResult: StageResult | null;
  loading?: boolean;
  selectedDocumentId?: string | null;
  newStepId?: string | null;
  newStepNonce?: number;
  disabled?: boolean;
  /**
   * Session view-state key (scope + investigation id). When omitted the tree
   * uses a component-instance-unique transient store, so standalone trees and
   * tests never share disclosure state.
   */
  viewKey?: string;
  /** Human-readable scope name for the root title (for example "All libraries"). */
  scopeLabel?: string;
  /** Display names for combined-scope owner badges on matched-document rows. */
  libraryNames?: Record<string, string>;
  onSelectRoot: () => void;
  onSelectStage: (stageId: string) => void;
  onSelectDocument: (group: DocumentHitGroup) => void;
}

interface SearchTreeViewProps extends SearchTreeProps {
  store: TreeViewStore;
}

function ensureVisible(container: HTMLElement, target: HTMLElement, margin: number) {
  const view = container.getBoundingClientRect();
  const rect = target.getBoundingClientRect();
  if (view.height <= 0) return;
  if (rect.top < view.top + margin) {
    container.scrollTop -= view.top + margin - rect.top;
  } else if (rect.bottom > view.bottom - margin) {
    container.scrollTop += rect.bottom - (view.bottom - margin);
  }
}

function safeIdPart(value: string): string {
  return value.replace(/[^a-zA-Z0-9_-]/g, "_");
}

/**
 * Disclosure buttons carry the query in their accessible name. The label
 * presents the first character upper-cased so it never duplicates the visible
 * selection button's name (which keeps the query's exact case).
 */
function queryLabelForDisclosure(query: string): string {
  const trimmed = query.trim();
  if (!trimmed) return query;
  return trimmed[0].toLocaleUpperCase() + trimmed.slice(1);
}

/** Always show a meaningful filename together with its extension. */
function documentDisplayName(doc: DocumentSummary): string {
  const name = (doc.displayName ?? "").trim();
  const extension = (doc.extension ?? "").trim().replace(/^\.+/, "");
  const withExtension = (value: string) => {
    if (!extension) return value;
    return value.toLowerCase().endsWith(`.${extension.toLowerCase()}`)
      ? value
      : `${value}.${extension}`;
  };
  if (name) return withExtension(name);
  const fallback =
    (doc.relativePath ?? "")
      .split(/[\\/]/)
      .filter(Boolean)
      .pop()
      ?.trim() ?? "";
  if (fallback) return withExtension(fallback);
  return extension ? `Untitled.${extension}` : "Untitled document";
}

interface DocumentTreeItemProps {
  group: DocumentHitGroup;
  stageDepth: number;
  selected: boolean;
  disabled: boolean;
  onSelect: (group: DocumentHitGroup) => void;
  libraryNames?: Record<string, string>;
}

function DocumentTreeItem({
  group,
  stageDepth,
  selected,
  disabled,
  onSelect,
  libraryNames,
}: DocumentTreeItemProps) {
  const doc = group.document;
  const name = documentDisplayName(doc);
  const owners = libraryOwnerLabels(group.ownerLibraryIds, libraryNames);
  return (
    <li
      className={`tree-doc ${selected ? "is-selected" : ""}`}
      data-testid="tree-document"
      data-document-id={doc.id}
      data-doc-depth={stageDepth}
    >
      <div className="tree-row">
        <button
          type="button"
          className="tree-button tree-doc-button"
          aria-current={selected ? "true" : undefined}
          title={`${name}\n${doc.relativePath}`}
          onClick={() => onSelect(group)}
          disabled={disabled}
        >
          <span className={`tree-doc-format format-${doc.format ?? "unknown"}`}>
            {doc.format ? FORMAT_LABEL[doc.format] : "FILE"}
          </span>
          <span className="tree-doc-text">
            <span className="tree-doc-name" title={name}>
              {name}
            </span>
            <span className="tree-doc-path" title={doc.relativePath}>
              {doc.relativePath}
            </span>
            {(owners.length > 0 || group.versionMismatch) && (
              <span className="tree-doc-owners" data-testid="tree-doc-owners">
                {owners.map((owner) => (
                  <span
                    className="tree-doc-owner-badge"
                    data-testid="tree-owner-badge"
                    data-library-id={owner.id}
                    key={owner.id}
                  >
                    {owner.label}
                  </span>
                ))}
                {group.versionMismatch && (
                  <span
                    className="tree-doc-version-flag"
                    data-testid="tree-version-flag"
                  >
                    Owner versions differ
                  </span>
                )}
              </span>
            )}
          </span>
          <span
            className="tree-doc-count"
            title={`${plural(group.occurrenceCount, "match", "matches")} in ${plural(
              group.locationCount,
              "location",
            )}`}
          >
            {group.occurrenceCount}
            <span className="tree-doc-count-unit">
              {" "}
              {group.occurrenceCount === 1 ? "match" : "matches"}
            </span>
          </span>
        </button>
      </div>
    </li>
  );
}

export function SearchTree(props: SearchTreeProps) {
  const transientRef = useRef<TreeViewStore | null>(null);
  if (transientRef.current === null) transientRef.current = createTreeViewStore();
  const viewKey = props.viewKey && props.viewKey.length > 0 ? props.viewKey : null;
  const store = viewKey !== null ? getSessionTreeViewStore(viewKey) : transientRef.current;
  return (
    <SearchTreeView key={viewKey ?? "__transient__"} {...props} store={store} />
  );
}

function SearchTreeView({
  stages,
  allCount,
  activeStageId,
  activeResult,
  loading = false,
  selectedDocumentId = null,
  newStepId = null,
  newStepNonce = 0,
  disabled = false,
  scopeLabel,
  libraryNames,
  store,
  onSelectRoot,
  onSelectStage,
  onSelectDocument,
}: SearchTreeViewProps) {
  // Subscribe to the session store so view controls, disclosure and key
  // changes all render from one consistent snapshot.
  useSyncExternalStore(store.subscribe, store.getSnapshot, store.getSnapshot);

  const scrollRef = useRef<HTMLDivElement>(null);
  // Only scroll requests raised after this mount are consumed. A remount must
  // not replay an older reveal request from the persisted session store.
  const lastScrolledRef = useRef(store.scrollRequest);
  const baseId = useId();

  const roots = useMemo(() => buildStageTree(stages), [stages]);
  const activeStage = activeStageId
    ? (stages.find((stage) => stage.id === activeStageId) ?? null)
    : null;
  const effectiveActiveId = activeStage ? activeStage.id : null;
  const ancestors = useMemo(
    () =>
      effectiveActiveId
        ? ancestorStageIds(stages, effectiveActiveId)
        : new Set<string>(),
    [stages, effectiveActiveId],
  );
  const resultMatches =
    activeStage && activeResult && activeResult.stageId === activeStage.id
      ? activeResult
      : null;
  const groups = resultMatches?.groups ?? [];

  // Reconcile session view state only after commit; the tree shell renders
  // from the store immediately, and the layout effect reveals the active row
  // before paint when a first open/navigation/new node requires it. Mounting
  // an already-initialized store never forces root/branch disclosure open.
  useLayoutEffect(() => {
    const result = syncTreeView(store, {
      stageIds: stages.map((stage) => stage.id),
      activeStageId: effectiveActiveId,
      activeAncestorIds: ancestors,
      activeGroupCount: resultMatches ? groups.length : null,
    });
    if (result.changed) store.emit();
  });

  // Scroll only when the store asks for a reveal. Refreshes, result changes
  // and disclosure toggles never move the tree's scroll position.
  useEffect(() => {
    const request = store.scrollRequest;
    if (request === lastScrolledRef.current) return;
    lastScrolledRef.current = request;
    const container = scrollRef.current;
    if (!container) return;
    const frame = window.requestAnimationFrame(() => {
      if (!container.isConnected) return;
      const target = effectiveActiveId
        ? container.querySelector<HTMLElement>(".tree-step.is-current > .tree-row")
        : container.querySelector<HTMLElement>(".tree-root > .tree-row");
      if (target) ensureVisible(container, target, effectiveActiveId ? 10 : 8);
    });
    return () => window.cancelAnimationFrame(frame);
  });

  const enteringStepId = newStepNonce > 0 ? newStepId : null;
  const scopePhrase = scopeLabel?.trim() ? scopeLabel.trim() : "this library";
  const rootTitle = `All documents: all ${plural(allCount, "searchable document")} in ${scopePhrase}`;
  const hasSearches = stages.length > 0;
  const rootCurrent = effectiveActiveId === null;
  const rootListId = `${baseId}-root-searches`;

  const handleSelectStage = (stage: StageRecord) => {
    if (disabled) return;
    if (stage.id === effectiveActiveId) {
      // Selecting a healthy active search is a no-op. A failed load (active,
      // no matching result, not loading) keeps its explicit retry.
      if (!loading && !resultMatches) onSelectStage(stage.id);
      return;
    }
    onSelectStage(stage.id);
  };

  const renderDocs = (stage: StageRecord, stageDepth: number): ReactNode => {
    if (loading) {
      return <p className="tree-note">Loading documents…</p>;
    }
    if (!resultMatches) {
      return <p className="tree-note">Documents unavailable. Select this search to retry.</p>;
    }
    if (groups.length === 0) {
      return <p className="tree-note">No matching documents</p>;
    }

    const disclosure = documentDisclosure(store, stage.id, groups.length);
    const listId = `${baseId}-documents-${safeIdPart(stage.id)}-list`;
    const queryLabel = queryLabelForDisclosure(stage.query);
    const docsLabel = `${disclosure.open ? "Hide" : "Show"} matched documents for “${queryLabel}” (${plural(
      groups.length,
      "matched document",
    )})`;
    const nextCount = Math.min(TREE_DOC_BATCH, disclosure.remaining);

    return (
      <ul className="tree-list tree-docs">
        <li className="tree-doc-branch">
          <div className="tree-row">
            <button
              type="button"
              className="tree-button tree-branch-button tree-doc-disclosure"
              aria-expanded={disclosure.open}
              aria-controls={listId}
              aria-label={docsLabel}
              title={docsLabel}
              onClick={() => toggleDocumentsOpen(store, stage.id, groups.length)}
            >
              <span
                className={`tree-branch-chevron ${disclosure.open ? "is-open" : ""}`}
                aria-hidden="true"
              >
                {disclosure.open ? <ChevronDown size={13} /> : <ChevronRight size={13} />}
              </span>
              <span className="tree-branch-label">
                {plural(groups.length, "matched document")}
              </span>
            </button>
          </div>
          {disclosure.open && (
            <ul id={listId} className="tree-list tree-docs-batch">
              {groups.length > TREE_DOC_BATCH && (
                <li className="tree-batch-note-row">
                  <span className="tree-batch-note">
                    Showing {disclosure.shown} of {groups.length} documents
                  </span>
                </li>
              )}
              {groups.slice(0, disclosure.shown).map((group) => (
                <DocumentTreeItem
                  key={group.document.id}
                  group={group}
                  stageDepth={stageDepth}
                  selected={selectedDocumentId === group.document.id}
                  disabled={disabled}
                  onSelect={onSelectDocument}
                  libraryNames={libraryNames}
                />
              ))}
              {disclosure.remaining > 0 && (
                <li className="tree-batch-controls">
                  <button
                    type="button"
                    className="tree-show-more"
                    onClick={() => showNextDocumentBatch(store, stage.id, groups.length)}
                  >
                    Show next {plural(nextCount, "document")}
                  </button>
                </li>
              )}
            </ul>
          )}
        </li>
      </ul>
    );
  };

  const renderNode = (node: StageTreeNode, depth: number): ReactNode => {
    const stage = node.stage;
    const active = stage.id === effectiveActiveId;
    const onPath = ancestors.has(stage.id);
    const rowCount = resultMatches && active ? groups.length : stage.matchedDocumentCount;
    const hasChildren = node.children.length > 0;
    const branchExpanded = hasChildren && store.expandedBranches.has(stage.id);
    const isEntering = enteringStepId === stage.id;
    const isDeep = depth > TREE_DEPTH_INDENT_CAP;
    const indentPx =
      Math.min(depth, TREE_DEPTH_INDENT_CAP) * 12 + (isDeep ? 4 : 0);
    const childrenId = `${baseId}-children-${safeIdPart(stage.id)}`;
    const queryLabel = queryLabelForDisclosure(stage.query);
    const branchLabel = `${branchExpanded ? "Hide" : "Show"} child searches for “${queryLabel}” (${plural(
      node.children.length,
      "child search",
      "child searches",
    )})`;
    const title = `${stage.query} · ${modeLabel(stage.mode, stage.matchCase)} · ${plural(
      rowCount,
      "document",
    )}`;

    return (
      <li
        key={stage.id}
        className={`tree-step ${active ? "is-current" : ""} ${onPath ? "is-on-path" : ""} ${
          isEntering ? "is-new-step" : ""
        } ${isDeep ? "is-deep" : ""}`}
        data-stage-id={stage.id}
        data-parent-stage-id={parentStageIdOf(stage) ?? undefined}
        data-depth={depth}
        data-visual-depth={Math.min(depth, TREE_DEPTH_INDENT_CAP)}
        style={{ "--tree-indent": `${indentPx}px` } as CSSProperties}
      >
        <div
          className="tree-row"
          data-context-menu="branch"
          data-stage-id={stage.id}
        >
          {hasChildren ? (
            <button
              type="button"
              className="tree-disclosure tree-branch-disclosure"
              aria-expanded={branchExpanded}
              aria-controls={childrenId}
              aria-label={branchLabel}
              title={branchLabel}
              onClick={() => toggleBranchExpanded(store, stage.id)}
            >
              <span
                className={`tree-disclosure-icon ${branchExpanded ? "is-open" : ""}`}
                aria-hidden="true"
              >
                {branchExpanded ? <ChevronDown size={13} /> : <ChevronRight size={13} />}
              </span>
            </button>
          ) : (
            <span className="tree-disclosure-spacer" aria-hidden="true" />
          )}
          <button
            type="button"
            className="tree-button tree-step-button"
            aria-current={active ? "true" : undefined}
            title={title}
            onClick={() => handleSelectStage(stage)}
            disabled={disabled}
            data-testid="tree-step"
          >
            <span className="tree-node-dot" aria-hidden="true" />
            <span className="tree-step-copy">
              <span className="tree-query" title={stage.query}>
                {stage.query}
              </span>
              <span className="tree-step-meta">{modeLabel(stage.mode, stage.matchCase)}</span>
            </span>
            <span className="tree-step-count">
              {rowCount}
              <span className="tree-count-unit">
                {rowCount === 1 ? " doc" : " docs"}
              </span>
            </span>
          </button>
        </div>

        {hasChildren && branchExpanded && (
          <ul id={childrenId} className="tree-list tree-steps tree-children">
            {node.children.map((child) => renderNode(child, depth + 1))}
          </ul>
        )}
        {active && (
          <div className="tree-step-docs" data-doc-owner={stage.id}>
            {renderDocs(stage, depth)}
          </div>
        )}
      </li>
    );
  };

  return (
    <nav className="search-tree" aria-label="Search tree">
      <div className="tree-view-controls" role="group" aria-label="Search tree view controls">
        <button
          type="button"
          className="tree-view-button"
          onClick={() => collapseAllTreeView(store)}
        >
          Collapse all
        </button>
        <button
          type="button"
          className="tree-view-button"
          onClick={() => showActivePathTreeView(store, effectiveActiveId, ancestors)}
        >
          Show active path
        </button>
      </div>

      <div className="search-tree-scroll" ref={scrollRef}>
        <ul className="tree-list tree-root-list">
          <li
            className={`tree-root ${rootCurrent ? "is-current" : "is-on-path"}`}
            data-depth="0"
            style={{ "--tree-indent": "0px" } as CSSProperties}
          >
            <div className="tree-row">
              {hasSearches && (
                <button
                  type="button"
                  className="tree-disclosure tree-root-disclosure"
                  aria-expanded={store.rootOpen}
                  aria-controls={rootListId}
                  aria-label={`${store.rootOpen ? "Hide" : "Show"} searches (${plural(
                    stages.length,
                    "search",
                    "searches",
                  )})`}
                  title={`${store.rootOpen ? "Hide" : "Show"} searches`}
                  onClick={() => toggleRootOpen(store)}
                >
                  <span
                    className={`tree-disclosure-icon ${store.rootOpen ? "is-open" : ""}`}
                    aria-hidden="true"
                  >
                    {store.rootOpen ? <ChevronDown size={13} /> : <ChevronRight size={13} />}
                  </span>
                </button>
              )}
              <button
                type="button"
                className="tree-button tree-root-button"
                aria-current={rootCurrent ? "true" : undefined}
                title={rootTitle}
                onClick={() => {
                  if (!disabled) onSelectRoot();
                }}
                disabled={disabled}
              >
                <span className="tree-root-mark" aria-hidden="true">
                  <Layers3 size={14} />
                </span>
                <span className="tree-root-label">All documents</span>
                <span
                  className="tree-root-count"
                  title={plural(allCount, "searchable document")}
                >
                  {allCount}
                </span>
              </button>
            </div>

            {hasSearches && store.rootOpen && (
              <ul id={rootListId} className="tree-list tree-steps tree-roots">
                {roots.map((node) => renderNode(node, 1))}
              </ul>
            )}
          </li>
        </ul>
      </div>
    </nav>
  );
}
