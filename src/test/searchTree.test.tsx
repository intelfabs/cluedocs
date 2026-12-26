import { fireEvent, render, screen } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import { SearchTree, TREE_DOC_BATCH, TREE_SMALL_STAGE_LIMIT } from "../components/SearchTree";
import type {
  DocumentHitGroup,
  DocumentSummary,
  StageRecord,
  StageResult,
} from "../types";

function stage(
  id: string,
  position: number,
  query: string,
  matched: number,
  options: Partial<StageRecord> = {},
): StageRecord {
  return {
    id,
    investigationId: "inv-1",
    position,
    query,
    mode: "exact",
    matchCase: false,
    scopeKind: position === 1 ? "library" : "documents",
    scopePreviousStageId: position === 1 ? null : `stage-${position - 1}`,
    scopeDocumentCount: position === 1 ? 9 : 5,
    timestamp: "2026-12-26T12:00:00Z",
    matchedDocumentCount: matched,
    matchedLocationCount: matched,
    totalOccurrences: matched,
    removedDocumentCount: 0,
    formatBreakdown: [],
    libraryIndexRevision: 1,
    ...options,
  };
}

function group(
  id: string,
  name: string,
  path: string,
  options: { format?: DocumentSummary["format"]; occurrences?: number; locations?: number } = {},
): DocumentHitGroup {
  return {
    document: {
      id,
      libraryId: "lib-1",
      sourceId: "source-1",
      path: `C:\\synthetic\\${path}`,
      relativePath: path,
      displayName: name,
      format: options.format ?? "pdf",
      extension: "pdf",
      sizeBytes: 2048,
      modifiedNs: 1,
      modifiedIso: "2026-12-26T12:00:00Z",
      status: "indexed",
      statusDetail: null,
      pageCount: 2,
      blockCount: options.locations ?? 2,
      textChars: 1200,
      extractedAt: "2026-12-26T12:00:00Z",
      indexedAt: "2026-12-26T12:00:00Z",
    },
    occurrenceCount: options.occurrences ?? 3,
    locationCount: options.locations ?? 2,
    locations: [],
  };
}

function result(stageId: string, groups: DocumentHitGroup[], totalDocs = groups.length): StageResult {
  return {
    stageId,
    investigationId: "inv-1",
    query: "invit*",
    mode: "prefix",
    matchCase: false,
    scopeKind: "documents",
    scopeDocumentCount: 5,
    matchedDocumentCount: totalDocs,
    matchedLocationCount: groups.reduce((sum, item) => sum + item.locationCount, 0),
    totalOccurrences: groups.reduce((sum, item) => sum + item.occurrenceCount, 0),
    removedDocumentCount: 3,
    formatBreakdown: [],
    groups,
  };
}

describe("SearchTree", () => {
  const stages = [
    stage("stage-1", 1, "social media post", 5),
    stage("stage-2", 2, "letter to the editor", 3),
    stage("stage-3", 3, "invit*", 2, { mode: "prefix" }),
  ];
  const northstar = group("doc-1", "northstar-engagement.pdf", "briefings/northstar-engagement.pdf", {
    occurrences: 5,
    locations: 2,
  });
  const editorial = group(
    "doc-2",
    "editorial-planning.docx",
    "notes/editorial-planning.docx",
    { format: "docx", occurrences: 3, locations: 3 },
  );

  it("renders the investigation path, real counts, and active step document leaves", () => {
    render(
      <SearchTree
        stages={stages}
        allCount={9}
        activeIndex={2}
        activeResult={result("stage-3", [northstar, editorial])}
        onSelectRoot={vi.fn()}
        onSelectStage={vi.fn()}
        onSelectDocument={vi.fn()}
      />,
    );

    const root = screen.getByRole("button", { name: /All documents\s*9/ });
    expect(root).not.toHaveAttribute("aria-current");
    expect(root.closest(".tree-root")).toHaveClass("is-on-path");

    const stepButtons = screen.getAllByTestId("tree-step");
    expect(stepButtons).toHaveLength(3);
    expect(stepButtons[0]).toHaveAccessibleName(/social media post/);
    expect(stepButtons[0]).toHaveAccessibleName(/5 docs/);
    expect(stepButtons[1]).toHaveAccessibleName(/letter to the editor/);
    expect(stepButtons[1]).toHaveAccessibleName(/3 docs/);
    expect(stepButtons[2]).toHaveAccessibleName(/invit\*/);
    expect(stepButtons[2]).toHaveAccessibleName(/Word family/);
    expect(stepButtons[2]).toHaveAccessibleName(/2 docs/);
    expect(stepButtons[2]).toHaveAttribute("aria-current", "true");
    expect(stepButtons[2]).toHaveAttribute("aria-expanded", "true");
    expect(stepButtons[0].closest(".tree-step")).toHaveClass("is-on-path");

    const docButtons = screen.getAllByTestId("tree-document");
    expect(docButtons).toHaveLength(2);
    expect(screen.getByRole("button", { name: /northstar-engagement\.pdf/ })).toHaveAccessibleName(/5 matches/);
    expect(screen.getByRole("button", { name: /editorial-planning\.docx/ })).toHaveAccessibleName(/DOCX/);
  });

  it("selects a document as a view filter only, and never re-selects or mutates the stage", () => {
    const onSelectRoot = vi.fn();
    const onSelectStage = vi.fn();
    const onSelectDocument = vi.fn();
    const { rerender } = render(
      <SearchTree
        stages={stages}
        allCount={9}
        activeIndex={2}
        activeResult={result("stage-3", [northstar, editorial])}
        onSelectRoot={onSelectRoot}
        onSelectStage={onSelectStage}
        onSelectDocument={onSelectDocument}
      />,
    );

    const docButton = screen.getByRole("button", { name: /northstar-engagement\.pdf/ });
    expect(docButton).not.toHaveAttribute("aria-current");
    fireEvent.click(docButton);
    expect(onSelectDocument).toHaveBeenCalledTimes(1);
    expect(onSelectDocument.mock.calls[0][0].document.id).toBe("doc-1");
    expect(onSelectStage).not.toHaveBeenCalled();
    expect(onSelectRoot).not.toHaveBeenCalled();

    rerender(
      <SearchTree
        stages={stages}
        allCount={9}
        activeIndex={2}
        activeResult={result("stage-3", [northstar, editorial])}
        selectedDocumentId="doc-1"
        onSelectRoot={onSelectRoot}
        onSelectStage={onSelectStage}
        onSelectDocument={onSelectDocument}
      />,
    );
    const selected = screen.getByRole("button", { name: /northstar-engagement\.pdf/ });
    expect(selected).toHaveAttribute("aria-current", "true");
    expect(selected.closest(".tree-doc")).toHaveClass("is-selected");
    expect(screen.getByRole("button", { name: /editorial-planning\.docx/ })).not.toHaveAttribute("aria-current");
  });

  it("keeps earlier and later steps visible and delegates earlier-step selection to the trail handler", () => {
    const onSelectStage = vi.fn();
    render(
      <SearchTree
        stages={stages}
        allCount={9}
        activeIndex={2}
        activeResult={result("stage-3", [northstar, editorial])}
        onSelectRoot={vi.fn()}
        onSelectStage={onSelectStage}
        onSelectDocument={vi.fn()}
      />,
    );
    fireEvent.click(screen.getByRole("button", { name: /letter to the editor/ }));
    expect(onSelectStage).toHaveBeenCalledWith(1);
    expect(screen.getAllByTestId("tree-step")).toHaveLength(3);
    expect(screen.getByRole("button", { name: /invit\*/ })).toBeInTheDocument();
  });

  it("expands the new active step automatically and toggle-collapses it locally without re-selecting", () => {
    const onSelectStage = vi.fn();
    const { rerender } = render(
      <SearchTree
        stages={stages}
        allCount={9}
        activeIndex={2}
        activeResult={result("stage-3", [northstar, editorial])}
        onSelectRoot={vi.fn()}
        onSelectStage={onSelectStage}
        onSelectDocument={vi.fn()}
      />,
    );
    const active = screen.getByRole("button", { name: /invit\*/ });
    fireEvent.click(active);
    expect(active).toHaveAttribute("aria-expanded", "false");
    expect(screen.queryByTestId("tree-document")).toBeNull();
    expect(onSelectStage).not.toHaveBeenCalled();
    fireEvent.click(active);
    expect(active).toHaveAttribute("aria-expanded", "true");
    expect(screen.getAllByTestId("tree-document")).toHaveLength(2);

    // Moving to step 1 loads its documents and expands it automatically.
    rerender(
      <SearchTree
        stages={stages}
        allCount={9}
        activeIndex={0}
        activeResult={result("stage-1", [northstar])}
        onSelectRoot={vi.fn()}
        onSelectStage={onSelectStage}
        onSelectDocument={vi.fn()}
      />,
    );
    const first = screen.getByRole("button", { name: /social media post/ });
    expect(first).toHaveAttribute("aria-expanded", "true");
    expect(first).toHaveAttribute("aria-current", "true");
    expect(screen.getAllByTestId("tree-step")).toHaveLength(3);
  });

  it("discloses large stages behind a collapsed branch and renders bounded batches only", () => {
    const many = Array.from({ length: 1_205 }, (_, index) =>
      group(`doc-${index}`, `record-${index}.txt`, `bulk/record-${index}.txt`, {
        format: "txt",
        occurrences: 1,
        locations: 1,
      }),
    );
    expect(TREE_SMALL_STAGE_LIMIT).toBeLessThan(many.length);
    render(
      <SearchTree
        stages={[stage("stage-big", 1, "common phrase", many.length)]}
        allCount={many.length}
        activeIndex={0}
        activeResult={result("stage-big", many)}
        onSelectRoot={vi.fn()}
        onSelectStage={vi.fn()}
        onSelectDocument={vi.fn()}
      />,
    );

    const branch = screen.getByRole("button", { name: /1205 matched documents/i });
    expect(branch).toHaveAttribute("aria-expanded", "false");
    expect(screen.queryAllByTestId("tree-document")).toHaveLength(0);

    fireEvent.click(branch);
    expect(branch).toHaveAttribute("aria-expanded", "true");
    expect(screen.getAllByTestId("tree-document")).toHaveLength(TREE_DOC_BATCH);
    expect(screen.getByText("Showing 24 of 1205 documents")).toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: "Show next 24 documents" }));
    expect(screen.getAllByTestId("tree-document")).toHaveLength(TREE_DOC_BATCH * 2);
    expect(screen.getByText("Showing 48 of 1205 documents")).toBeInTheDocument();
  });

  it("exposes full long and non-Latin labels through focusable buttons and titles", () => {
    const longQuery = "証拠 検索 — café e\u0301 très long phrase that will certainly be truncated visually";
    const longName = "長いファイル名_資料_検証レポート_2026_最終版.pdf";
    const longPath = "資料/調査/長いフォルダー名/長いファイル名_資料_検証レポート_2026_最終版.pdf";
    const longDoc = group("doc-long", longName, longPath);
    render(
      <SearchTree
        stages={[stage("stage-long", 1, longQuery, 1, { matchCase: true })]}
        allCount={1}
        activeIndex={0}
        activeResult={result("stage-long", [longDoc])}
        onSelectRoot={vi.fn()}
        onSelectStage={vi.fn()}
        onSelectDocument={vi.fn()}
      />,
    );
    const step = screen.getByTestId("tree-step");
    expect(step).toHaveAccessibleName(new RegExp(longQuery.slice(0, 12)));
    expect(step).toHaveAttribute("title", expect.stringContaining(longQuery));
    expect(step).toHaveAccessibleName(/Match case/);
    const doc = screen.getByRole("button", { name: new RegExp(longName.slice(0, 8)) });
    expect(doc.tagName).toBe("BUTTON");
    expect(doc).toHaveAttribute("type", "button");
    expect(doc).toHaveAttribute("title", expect.stringContaining(longName));
    expect(doc).toHaveAttribute("title", expect.stringContaining(longPath));
    expect(doc.textContent).toContain(longName);
    expect(doc.textContent).toContain(longPath);
    for (const control of screen.getAllByRole("button")) {
      expect(control.tagName).toBe("BUTTON");
      expect(control).toHaveAttribute("type", "button");
      expect(control.tabIndex).toBeLessThanOrEqual(0);
    }
  });

  it("marks only a newly arrived step for the signature branch transition", () => {
    const { container, rerender } = render(
      <SearchTree
        stages={stages}
        allCount={9}
        activeIndex={2}
        activeResult={result("stage-3", [northstar, editorial])}
        newStepId="stage-3"
        newStepNonce={1}
        onSelectRoot={vi.fn()}
        onSelectStage={vi.fn()}
        onSelectDocument={vi.fn()}
      />,
    );
    const steps = container.querySelectorAll(".tree-step");
    expect(steps[2]).toHaveClass("is-new-step");
    expect(steps[0]).not.toHaveClass("is-new-step");
    expect(steps[1]).not.toHaveClass("is-new-step");

    rerender(
      <SearchTree
        stages={stages}
        allCount={9}
        activeIndex={2}
        activeResult={result("stage-3", [northstar, editorial])}
        onSelectRoot={vi.fn()}
        onSelectStage={vi.fn()}
        onSelectDocument={vi.fn()}
      />,
    );
    expect(container.querySelector(".is-new-step")).toBeNull();
  });

  it("supports root selection and marks the root current", () => {
    const onSelectRoot = vi.fn();
    const { rerender } = render(
      <SearchTree
        stages={stages}
        allCount={9}
        activeIndex={2}
        activeResult={result("stage-3", [northstar, editorial])}
        onSelectRoot={onSelectRoot}
        onSelectStage={vi.fn()}
        onSelectDocument={vi.fn()}
      />,
    );
    fireEvent.click(screen.getByRole("button", { name: /All documents/ }));
    expect(onSelectRoot).toHaveBeenCalledTimes(1);

    rerender(
      <SearchTree
        stages={stages}
        allCount={9}
        activeIndex={-1}
        activeResult={null}
        onSelectRoot={onSelectRoot}
        onSelectStage={vi.fn()}
        onSelectDocument={vi.fn()}
      />,
    );
    expect(screen.getByRole("button", { name: /All documents/ })).toHaveAttribute("aria-current", "true");
    expect(screen.getAllByTestId("tree-step")).toHaveLength(3);
  });
});
