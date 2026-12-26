import { useEffect, useRef, useState } from "react";
import { ChevronDown, ChevronRight, Layers3 } from "lucide-react";
import type { DocumentHitGroup, StageRecord, StageResult } from "../types";
import { FORMAT_LABEL, modeLabel, plural } from "../utils";

export const TREE_SMALL_STAGE_LIMIT = 40;
export const TREE_DOC_BATCH = 24;

interface SearchTreeProps {
  stages: StageRecord[];
  allCount: number;
  activeIndex: number;
  activeResult: StageResult | null;
  loading?: boolean;
  selectedDocumentId?: string | null;
  newStepId?: string | null;
  newStepNonce?: number;
  disabled?: boolean;
  onSelectRoot: () => void;
  onSelectStage: (index: number) => void;
  onSelectDocument: (group: DocumentHitGroup) => void;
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
  activeIndex,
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
  const [collapsedSteps, setCollapsedSteps] = useState<Set<string>>(new Set());
  const [docsExpanded, setDocsExpanded] = useState(false);
  const [docBatch, setDocBatch] = useState(TREE_DOC_BATCH);

  const activeStage =
    activeIndex >= 0 && activeIndex < stages.length ? stages[activeIndex] : null;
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

  // A newly selected step expands automatically. Manual collapse is kept only
  // for the current stage until the active step or its result set changes.
  useEffect(() => {
    if (!activeStage) return;
    setCollapsedSteps((previous) => {
      if (!previous.has(activeStage.id)) return previous;
      const next = new Set(previous);
      next.delete(activeStage.id);
      return next;
    });
    const large = (resultMatches ? resultMatches.groups.length : activeStage.matchedDocumentCount) > TREE_SMALL_STAGE_LIMIT;
    setDocsExpanded(!large);
    setDocBatch(TREE_DOC_BATCH);
    // resultKey captures result-set identity without depending on every group object.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [activeStage?.id, resultKey]);

  // Bring the active step into view without touching page scroll. This never
  // depends on selectedDocumentId, so picking documents/evidence keeps the
  // tree's own scroll position.
  useEffect(() => {
    const container = scrollRef.current;
    if (!container) return;
    const frame = window.requestAnimationFrame(() => {
      if (activeIndex === -1) {
        const root = container.querySelector<HTMLElement>(".tree-root > .tree-row");
        if (root) ensureVisible(container, root, 8);
        return;
      }
      const step = container.querySelector<HTMLElement>(".tree-step.is-current > .tree-row");
      if (step) ensureVisible(container, step, 10);
    });
    return () => window.cancelAnimationFrame(frame);
  }, [activeIndex, activeStage?.id, newStepNonce]);

  const handleStepClick = (stage: StageRecord, index: number) => {
    if (disabled) return;
    if (index === activeIndex) {
      setCollapsedSteps((previous) => {
        const next = new Set(previous);
        if (next.has(stage.id)) next.delete(stage.id);
        else next.add(stage.id);
        return next;
      });
      return;
    }
    onSelectStage(index);
  };

  const enteringStepId = newStepNonce > 0 ? newStepId : null;
  const activeExpanded = activeStage ? !collapsedSteps.has(activeStage.id) : false;

  const rootTitle = `Starting set: all ${plural(allCount, "searchable document")} in this library`;
  const docGroups = groups;

  return (
    <nav className="search-tree" aria-label="Investigation search tree">
      <div className="search-tree-scroll" ref={scrollRef}>
        <ul className="tree-list tree-root-list">
          <li
            className={`tree-root ${
              activeIndex === -1 ? "is-current" : activeIndex >= 0 ? "is-on-path" : ""
            }`}
          >
            <div className="tree-row">
              <button
                type="button"
                className="tree-button tree-root-button"
                aria-current={activeIndex === -1 ? "true" : undefined}
                title={rootTitle}
                onClick={onSelectRoot}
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

            {stages.length > 0 && (
              <ul className="tree-list tree-steps">
                {stages.map((stage, index) => {
                  const active = index === activeIndex;
                  const onPath = activeIndex >= 0 && index <= activeIndex;
                  const expanded = active && activeExpanded;
                  const isEntering = enteringStepId === stage.id;
                  const stageCount = resultMatches && active ? groups.length : stage.matchedDocumentCount;
                  const stageIsLarge = stageCount > TREE_SMALL_STAGE_LIMIT;
                  const title = `${stage.query} · ${modeLabel(stage.mode, stage.matchCase)} · ${plural(
                    stage.matchedDocumentCount,
                    "document",
                  )}`;
                  return (
                    <li
                      key={stage.id}
                      className={`tree-step ${active ? "is-current" : ""} ${
                        onPath ? "is-on-path" : "is-later"
                      } ${isEntering ? "is-new-step" : ""}`}
                      data-stage-id={stage.id}
                    >
                      <div className="tree-row">
                        <button
                          type="button"
                          className="tree-button tree-step-button"
                          aria-current={active ? "true" : undefined}
                          aria-expanded={active ? expanded : undefined}
                          title={title}
                          onClick={() => handleStepClick(stage, index)}
                          disabled={disabled}
                          data-testid="tree-step"
                        >
                          <span className="tree-node-dot" aria-hidden="true" />
                          <span className="tree-step-copy">
                            <span className="tree-query" title={stage.query}>
                              {stage.query}
                            </span>
                            <span className="tree-step-meta">
                              Step {stage.position} · {modeLabel(stage.mode, stage.matchCase)}
                            </span>
                          </span>
                          <span className="tree-step-count">
                            {stage.matchedDocumentCount}
                            <span className="tree-count-unit">
                              {stage.matchedDocumentCount === 1 ? " doc" : " docs"}
                            </span>
                          </span>
                          {active && (
                            <span
                              className={`tree-chevron ${expanded ? "is-open" : ""}`}
                              aria-hidden="true"
                            >
                              {expanded ? <ChevronDown size={13} /> : <ChevronRight size={13} />}
                            </span>
                          )}
                        </button>
                      </div>

                      {active && expanded && (
                        <div className="tree-step-children">
                          {loading || !resultMatches ? (
                            <p className="tree-note">Loading documents…</p>
                          ) : docGroups.length === 0 ? (
                            <p className="tree-note">No matching documents</p>
                          ) : stageIsLarge ? (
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
                                      {docsExpanded ? (
                                        <ChevronDown size={13} />
                                      ) : (
                                        <ChevronRight size={13} />
                                      )}
                                    </span>
                                    <span className="tree-branch-label">
                                      {plural(docGroups.length, "matched document")}
                                    </span>
                                  </button>
                                </div>
                                {docsExpanded && (
                                  <ul className="tree-list tree-docs-batch">
                                    <li className="tree-batch-note-row">
                                      <span className="tree-batch-note">
                                        Showing {Math.min(docBatch, docGroups.length)} of{" "}
                                        {docGroups.length} documents
                                      </span>
                                    </li>
                                    {docGroups.slice(0, docBatch).map((group) => (
                                      <DocumentTreeItem
                                        key={group.document.id}
                                        group={group}
                                        selected={selectedDocumentId === group.document.id}
                                        disabled={disabled}
                                        onSelect={onSelectDocument}
                                      />
                                    ))}
                                    {docBatch < docGroups.length && (
                                      <li className="tree-batch-controls">
                                        <button
                                          type="button"
                                          className="tree-show-more"
                                          onClick={() =>
                                            setDocBatch((count) =>
                                              Math.min(docGroups.length, count + TREE_DOC_BATCH),
                                            )
                                          }
                                          disabled={disabled}
                                        >
                                          Show next{" "}
                                          {Math.min(TREE_DOC_BATCH, docGroups.length - docBatch)}{" "}
                                          documents
                                        </button>
                                      </li>
                                    )}
                                  </ul>
                                )}
                              </li>
                            </ul>
                          ) : (
                            <ul className="tree-list tree-docs">
                              {docGroups.map((group) => (
                                <DocumentTreeItem
                                  key={group.document.id}
                                  group={group}
                                  selected={selectedDocumentId === group.document.id}
                                  disabled={disabled}
                                  onSelect={onSelectDocument}
                                />
                              ))}
                            </ul>
                          )}
                        </div>
                      )}
                    </li>
                  );
                })}
              </ul>
            )}
          </li>
        </ul>
      </div>
    </nav>
  );
}
