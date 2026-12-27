import { useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { ChevronDown, ChevronRight, Layers3 } from "lucide-react";
import type { DocumentHitGroup, StageRecord, StageResult } from "../types";
import { FORMAT_LABEL, modeLabel, parentStageIdOf, plural } from "../utils";

export const TREE_SMALL_STAGE_LIMIT = 40;
export const TREE_DOC_BATCH = 24;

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
  onSelectRoot: () => void;
  onSelectStage: (stageId: string) => void;
  onSelectDocument: (group: DocumentHitGroup) => void;
}

interface SearchTreeNode {
  stage: StageRecord;
  children: SearchTreeNode[];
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

function createsCycle(nodeId: string, parentId: string, nodes: Map<string, SearchTreeNode>): boolean {
  let current = nodes.get(parentId);
  const seen = new Set<string>();
  while (current) {
    if (current.stage.id === nodeId) return true;
    if (seen.has(current.stage.id)) return true;
    seen.add(current.stage.id);
    const next = parentStageIdOf(current.stage);
    current = next ? nodes.get(next) : undefined;
  }
  return false;
}

function buildTree(stages: StageRecord[]): SearchTreeNode[] {
  const sorted = [...stages].sort(
    (left, right) => left.position - right.position || left.id.localeCompare(right.id),
  );
  const nodes = new Map<string, SearchTreeNode>();
  for (const stage of sorted) {
    nodes.set(stage.id, { stage, children: [] });
  }
  const roots: SearchTreeNode[] = [];
  for (const stage of sorted) {
    const node = nodes.get(stage.id);
    if (!node) continue;
    const parentId = parentStageIdOf(stage);
    const parent = parentId ? nodes.get(parentId) : undefined;
    if (
      parent &&
      parent !== node &&
      !createsCycle(stage.id, parentId as string, nodes)
    ) {
      parent.children.push(node);
    } else {
      roots.push(node);
    }
  }
  return roots;
}

function ancestorIdsOf(stages: StageRecord[], stageId: string): Set<string> {
  const byId = new Map(stages.map((stage) => [stage.id, stage]));
  const ancestors = new Set<string>();
  let current = parentStageIdOf(byId.get(stageId));
  while (current && !ancestors.has(current)) {
    const parent = byId.get(current);
    if (!parent) break;
    ancestors.add(current);
    current = parentStageIdOf(parent);
  }
  return ancestors;
}

interface DocumentTreeItemProps {
  group: DocumentHitGroup;
  selected: boolean;
  disabled: boolean;
  onSelect: (group: DocumentHitGroup) => void;
}

function DocumentTreeItem({ group, selected, disabled, onSelect }: DocumentTreeItemProps) {
  const doc = group.document;
  return (
    <li
      className={`tree-doc ${selected ? "is-selected" : ""}`}
      data-testid="tree-document"
      data-document-id={doc.id}
    >
      <div className="tree-row">
        <button
          type="button"
          className="tree-button tree-doc-button"
          aria-current={selected ? "true" : undefined}
          title={`${doc.displayName}\n${doc.relativePath}`}
          onClick={() => onSelect(group)}
          disabled={disabled}
        >
          <span className={`tree-doc-format format-${doc.format ?? "unknown"}`}>
            {doc.format ? FORMAT_LABEL[doc.format] : "FILE"}
          </span>
          <span className="tree-doc-text">
            <span className="tree-doc-name" title={doc.displayName}>
              {doc.displayName}
            </span>
            <span className="tree-doc-path" title={doc.relativePath}>
              {doc.relativePath}
            </span>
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

export function SearchTree({
  stages,
  allCount,
  activeStageId,
  activeResult,
  loading = false,
  selectedDocumentId = null,
  newStepId = null,
  newStepNonce = 0,
  disabled = false,
  onSelectRoot,
  onSelectStage,
  onSelectDocument,
}: SearchTreeProps) {
  const scrollRef = useRef<HTMLDivElement>(null);
  const [collapsedNodes, setCollapsedNodes] = useState<Set<string>>(new Set());
  const [docsExpanded, setDocsExpanded] = useState(false);
  const [docBatch, setDocBatch] = useState(TREE_DOC_BATCH);

  const roots = useMemo(() => buildTree(stages), [stages]);
  const ancestors = useMemo(
    () => (activeStageId ? ancestorIdsOf(stages, activeStageId) : new Set<string>()),
    [stages, activeStageId],
  );
  const activeStage = activeStageId
    ? (stages.find((stage) => stage.id === activeStageId) ?? null)
    : null;
  const resultMatches =
    activeStage && activeResult && activeResult.stageId === activeStage.id
      ? activeResult
      : null;
  const groups = resultMatches?.groups ?? [];
  const expectedCount = resultMatches ? groups.length : (activeStage?.matchedDocumentCount ?? 0);
  const largeStage = expectedCount > TREE_SMALL_STAGE_LIMIT;
  const resultKey = resultMatches
    ? `${resultMatches.stageId}:${groups.length}:${groups[0]?.document.id ?? ""}:${
        groups[groups.length - 1]?.document.id ?? ""
      }`
    : activeStage
      ? `${activeStage.id}:loading`
      : "root";

  // Selecting a node (or adding a child under it) auto-expands the node and
  // every ancestor so the selected search and its results are visible.
  useEffect(() => {
    if (!activeStageId) return;
    const toExpand = ancestorIdsOf(stages, activeStageId);
    toExpand.add(activeStageId);
    setCollapsedNodes((previous) => {
      let changed = false;
      const next = new Set(previous);
      for (const id of toExpand) {
        if (next.delete(id)) changed = true;
      }
      return changed ? next : previous;
    });
    // Only the selection identity should force expansion; manual collapses on
    // the currently active node are preserved until the selection changes.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [activeStageId]);

  // A newly selected/search result set resets document batching and expands the
  // active node so its fresh matched documents are visible.
  useEffect(() => {
    const large =
      (resultMatches ? resultMatches.groups.length : (activeStage?.matchedDocumentCount ?? 0)) >
      TREE_SMALL_STAGE_LIMIT;
    setDocsExpanded(!large);
    setDocBatch(TREE_DOC_BATCH);
    if (activeStageId) {
      setCollapsedNodes((previous) => {
        if (!previous.has(activeStageId)) return previous;
        const next = new Set(previous);
        next.delete(activeStageId);
        return next;
      });
    }
    // resultKey captures result-set identity without depending on every group object.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [activeStageId, resultKey]);

  // Bring the active node into view without touching page scroll. This never
  // depends on selectedDocumentId, so picking documents/evidence keeps the
  // tree's own scroll position.
  useEffect(() => {
    const container = scrollRef.current;
    if (!container) return;
    const frame = window.requestAnimationFrame(() => {
      if (!activeStageId) {
        const root = container.querySelector<HTMLElement>(".tree-root > .tree-row");
        if (root) ensureVisible(container, root, 8);
        return;
      }
      const node = container.querySelector<HTMLElement>(".tree-step.is-current > .tree-row");
      if (node) ensureVisible(container, node, 10);
    });
    return () => window.cancelAnimationFrame(frame);
  }, [activeStageId, activeStage?.id, newStepNonce]);

  const handleNodeClick = (stage: StageRecord) => {
    if (disabled) return;
    if (stage.id === activeStageId) {
      setCollapsedNodes((previous) => {
        const next = new Set(previous);
        if (next.has(stage.id)) next.delete(stage.id);
        else next.add(stage.id);
        return next;
      });
      return;
    }
    onSelectStage(stage.id);
  };

  const enteringStepId = newStepNonce > 0 ? newStepId : null;
  const rootTitle = `All documents: all ${plural(allCount, "searchable document")} in this library`;
  const stageCountFor = (stage: StageRecord) =>
    resultMatches && stage.id === activeStageId ? groups.length : stage.matchedDocumentCount;

  const renderDocs = (large: boolean): ReactNode => {
    if (loading || !resultMatches) {
      return <p className="tree-note">Loading documents…</p>;
    }
    if (groups.length === 0) {
      return <p className="tree-note">No matching documents</p>;
    }
    if (large) {
      return (
        <ul className="tree-list tree-docs">
          <li className="tree-doc-branch">
            <div className="tree-row">
              <button
                type="button"
                className="tree-button tree-branch-button"
                aria-expanded={docsExpanded}
                onClick={() => {
                  if (!docsExpanded) setDocBatch(TREE_DOC_BATCH);
                  setDocsExpanded(!docsExpanded);
                }}
                disabled={disabled}
              >
                <span
                  className={`tree-branch-chevron ${docsExpanded ? "is-open" : ""}`}
                  aria-hidden="true"
                >
                  {docsExpanded ? <ChevronDown size={13} /> : <ChevronRight size={13} />}
                </span>
                <span className="tree-branch-label">
                  {plural(groups.length, "matched document")}
                </span>
              </button>
            </div>
            {docsExpanded && (
              <ul className="tree-list tree-docs-batch">
                <li className="tree-batch-note-row">
                  <span className="tree-batch-note">
                    Showing {Math.min(docBatch, groups.length)} of {groups.length} documents
                  </span>
                </li>
                {groups.slice(0, docBatch).map((group) => (
                  <DocumentTreeItem
                    key={group.document.id}
                    group={group}
                    selected={selectedDocumentId === group.document.id}
                    disabled={disabled}
                    onSelect={onSelectDocument}
                  />
                ))}
                {docBatch < groups.length && (
                  <li className="tree-batch-controls">
                    <button
                      type="button"
                      className="tree-show-more"
                      onClick={() =>
                        setDocBatch((count) => Math.min(groups.length, count + TREE_DOC_BATCH))
                      }
                      disabled={disabled}
                    >
                      Show next {Math.min(TREE_DOC_BATCH, groups.length - docBatch)} documents
                    </button>
                  </li>
                )}
              </ul>
            )}
          </li>
        </ul>
      );
    }
    return (
      <ul className="tree-list tree-docs">
        {groups.map((group) => (
          <DocumentTreeItem
            key={group.document.id}
            group={group}
            selected={selectedDocumentId === group.document.id}
            disabled={disabled}
            onSelect={onSelectDocument}
          />
        ))}
      </ul>
    );
  };

  const renderNode = (node: SearchTreeNode): ReactNode => {
    const stage = node.stage;
    const active = stage.id === activeStageId;
    const onPath = ancestors.has(stage.id);
    const expanded = !collapsedNodes.has(stage.id);
    const isEntering = enteringStepId === stage.id;
    const stageDocumentCount = stageCountFor(stage);
    const stageIsLarge = stageDocumentCount > TREE_SMALL_STAGE_LIMIT;
    const hasChildren = node.children.length > 0;
    const title = `${stage.query} · ${modeLabel(stage.mode, stage.matchCase)} · ${plural(
      stage.matchedDocumentCount,
      "document",
    )}`;
    return (
      <li
        key={stage.id}
        className={`tree-step ${active ? "is-current" : ""} ${onPath ? "is-on-path" : ""} ${
          isEntering ? "is-new-step" : ""
        }`}
        data-stage-id={stage.id}
        data-parent-stage-id={parentStageIdOf(stage) ?? undefined}
      >
        <div className="tree-row">
          <button
            type="button"
            className="tree-button tree-step-button"
            aria-current={active ? "true" : undefined}
            aria-expanded={expanded}
            title={title}
            onClick={() => handleNodeClick(stage)}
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
              {stage.matchedDocumentCount}
              <span className="tree-count-unit">
                {stage.matchedDocumentCount === 1 ? " doc" : " docs"}
              </span>
            </span>
            <span className={`tree-chevron ${expanded ? "is-open" : ""}`} aria-hidden="true">
              {expanded ? <ChevronDown size={13} /> : <ChevronRight size={13} />}
            </span>
          </button>
        </div>

        {expanded && (hasChildren || active) && (
          <>
            {hasChildren && (
              <ul className="tree-list tree-steps tree-children">
                {node.children.map((child) => renderNode(child))}
              </ul>
            )}
            {active && <div className="tree-step-docs">{renderDocs(stageIsLarge)}</div>}
          </>
        )}
      </li>
    );
  };

  return (
    <nav className="search-tree" aria-label="Search tree">
      <div className="search-tree-scroll" ref={scrollRef}>
        <ul className="tree-list tree-root-list">
          <li
            className={`tree-root ${
              activeStageId === null || !activeStage
                ? "is-current"
                : "is-on-path"
            }`}
          >
            <div className="tree-row">
              <button
                type="button"
                className="tree-button tree-root-button"
                aria-current={activeStageId === null ? "true" : undefined}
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
                <span className="tree-root-count" title={plural(allCount, "searchable document")}>
                  {allCount}
                </span>
              </button>
            </div>

            {roots.length > 0 && (
              <ul className="tree-list tree-steps tree-roots">
                {roots.map((node) => renderNode(node))}
              </ul>
            )}
          </li>
        </ul>
      </div>
    </nav>
  );
}
