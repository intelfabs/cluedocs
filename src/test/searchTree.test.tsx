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
  const parentStageId = options.parentStageId ?? null;
  const { parentStageId: _ignoredParent, ...rest } = options;
  void _ignoredParent;
  return {
    id,
    investigationId: "inv-1",
    position,
    query,
    mode: "exact",
    matchCase: false,
    scopeKind: parentStageId ? "documents" : "library",
    scopeDocumentCount: parentStageId ? 5 : 9,
    timestamp: "2026-12-26T12:00:00Z",
    matchedDocumentCount: matched,
    matchedLocationCount: matched,
    totalOccurrences: matched,
    removedDocumentCount: 0,
    formatBreakdown: [],
    libraryIndexRevision: 1,
    ...rest,
    parentStageId,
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

function result(
  stageId: string,
  groups: DocumentHitGroup[],
  options: Partial<StageResult> = {},
): StageResult {
  return {
    stageId,
    investigationId: "inv-1",
    query: "invit*",
    mode: "prefix",
    matchCase: false,
    scopeKind: "documents",
    scopeDocumentCount: 5,
    matchedDocumentCount: groups.length,
    matchedLocationCount: groups.reduce((sum, item) => sum + item.locationCount, 0),
    totalOccurrences: groups.reduce((sum, item) => sum + item.occurrenceCount, 0),
    removedDocumentCount: 3,
    formatBreakdown: [],
    groups,
    ...options,
  };
}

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

// All documents -> speech -> post, with a second root-level branch "script".
const branchedStages = [
  stage("stage-speech", 1, "speech", 5),
  stage("stage-post", 2, "post", 2, { parentStageId: "stage-speech" }),
  stage("stage-script", 3, "script", 3),
];

describe("SearchTree", () => {
  it("renders nested children from parent ids, with root branches aligned as siblings", () => {
    render(
      <SearchTree
        stages={branchedStages}
        allCount={9}
        activeStageId="stage-post"
        activeResult={result("stage-post", [northstar, editorial])}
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
    const speech = screen.getByRole("button", { name: /speech/ });
    const post = screen.getByRole("button", { name: /post/ });
    const script = screen.getByRole("button", { name: /script/ });
    expect(speech).toHaveAccessibleName(/5 docs/);
    expect(post).toHaveAccessibleName(/2 docs/);
    expect(script).toHaveAccessibleName(/3 docs/);
    expect(post).toHaveAttribute("aria-current", "true");
    expect(post).toHaveAttribute("aria-expanded", "true");
    expect(speech).not.toHaveAttribute("aria-current");
    expect(speech).toHaveAttribute("aria-expanded", "true");
    expect(script).toHaveAttribute("aria-expanded", "true");
    expect(speech.closest(".tree-step")).toHaveClass("is-on-path");
    expect(script.closest(".tree-step")).not.toHaveClass("is-on-path");

    // Root-level searches (speech and script) are direct siblings in the root list.
    const speechItem = speech.closest(".tree-step")!;
    const postItem = post.closest(".tree-step")!;
    const scriptItem = script.closest(".tree-step")!;
    expect(speechItem.parentElement).toBe(scriptItem.parentElement);
    expect(speechItem.parentElement).toHaveClass("tree-roots");
    // post is nested under speech, not aligned as another root.
    expect(postItem.parentElement).toHaveClass("tree-children");
    expect(postItem.parentElement?.parentElement).toBe(speechItem);

    // Document leaves appear only for the selected search (post).
    const docButtons = screen.getAllByTestId("tree-document");
    expect(docButtons).toHaveLength(2);
    for (const button of docButtons) {
      expect(button.closest(".tree-step")).toBe(postItem);
    }
    expect(screen.getByRole("button", { name: /northstar-engagement\.pdf/ })).toHaveAccessibleName(
      /5 matches/,
    );
    expect(screen.getByRole("button", { name: /editorial-planning\.docx/ })).toHaveAccessibleName(
      /DOCX/,
    );

    // No linear "Step N" labels remain anywhere in the tree.
    expect(screen.getByRole("navigation", { name: "Search tree" }).textContent).not.toMatch(
      /Step\s+\d/i,
    );
  });

  it("selects nodes and the root by id without removing other branches", () => {
    const onSelectRoot = vi.fn();
    const onSelectStage = vi.fn();
    render(
      <SearchTree
        stages={branchedStages}
        allCount={9}
        activeStageId="stage-post"
        activeResult={result("stage-post", [northstar, editorial])}
        onSelectRoot={onSelectRoot}
        onSelectStage={onSelectStage}
        onSelectDocument={vi.fn()}
      />,
    );

    fireEvent.click(screen.getByRole("button", { name: /script/ }));
    expect(onSelectStage).toHaveBeenCalledTimes(1);
    expect(onSelectStage).toHaveBeenCalledWith("stage-script");
    expect(onSelectRoot).not.toHaveBeenCalled();

    fireEvent.click(screen.getByRole("button", { name: /All documents/ }));
    expect(onSelectRoot).toHaveBeenCalledTimes(1);
    expect(onSelectStage).toHaveBeenCalledTimes(1);
    expect(screen.getAllByTestId("tree-step")).toHaveLength(3);
  });

  it("selects a document as a view filter only, and never re-selects or mutates the search", () => {
    const onSelectRoot = vi.fn();
    const onSelectStage = vi.fn();
    const onSelectDocument = vi.fn();
    const { rerender } = render(
      <SearchTree
        stages={branchedStages}
        allCount={9}
        activeStageId="stage-post"
        activeResult={result("stage-post", [northstar, editorial])}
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
        stages={branchedStages}
        allCount={9}
        activeStageId="stage-post"
        activeResult={result("stage-post", [northstar, editorial])}
        selectedDocumentId="doc-1"
        onSelectRoot={onSelectRoot}
        onSelectStage={onSelectStage}
        onSelectDocument={onSelectDocument}
      />,
    );
    const selected = screen.getByRole("button", { name: /northstar-engagement\.pdf/ });
    expect(selected).toHaveAttribute("aria-current", "true");
    expect(selected.closest(".tree-doc")).toHaveClass("is-selected");
    expect(screen.getByRole("button", { name: /editorial-planning\.docx/ })).not.toHaveAttribute(
      "aria-current",
    );
  });

  it("collapses a node as a view-only action, hiding descendants and documents until expanded", () => {
    const onSelectStage = vi.fn();
    render(
      <SearchTree
        stages={branchedStages}
        allCount={9}
        activeStageId="stage-speech"
        activeResult={result("stage-speech", [northstar])}
        onSelectRoot={vi.fn()}
        onSelectStage={onSelectStage}
        onSelectDocument={vi.fn()}
      />,
    );

    const speech = screen.getByRole("button", { name: /speech/ });
    expect(speech).toHaveAttribute("aria-expanded", "true");
    expect(screen.getByRole("button", { name: /post/ })).toBeInTheDocument();
    expect(screen.getAllByTestId("tree-document")).toHaveLength(1);

    fireEvent.click(speech);
    expect(onSelectStage).not.toHaveBeenCalled();
    expect(speech).toHaveAttribute("aria-expanded", "false");
    expect(screen.queryByRole("button", { name: /post/ })).toBeNull();
    expect(screen.queryByTestId("tree-document")).toBeNull();
    // Unrelated root branch remains visible and untouched.
    expect(screen.getByRole("button", { name: /script/ })).toBeInTheDocument();

    fireEvent.click(speech);
    expect(speech).toHaveAttribute("aria-expanded", "true");
    expect(screen.getByRole("button", { name: /post/ })).toBeInTheDocument();
    expect(screen.getAllByTestId("tree-document")).toHaveLength(1);
  });

  it("auto-expands necessary ancestors when selecting a node or adding a child", () => {
    const { rerender } = render(
      <SearchTree
        stages={branchedStages}
        allCount={9}
        activeStageId="stage-speech"
        activeResult={result("stage-speech", [northstar])}
        onSelectRoot={vi.fn()}
        onSelectStage={vi.fn()}
        onSelectDocument={vi.fn()}
      />,
    );
    const speech = screen.getByRole("button", { name: /speech/ });
    fireEvent.click(speech);
    expect(speech).toHaveAttribute("aria-expanded", "false");
    expect(screen.queryByRole("button", { name: /post/ })).toBeNull();

    // Selecting the nested child expands its ancestor and shows its documents.
    rerender(
      <SearchTree
        stages={branchedStages}
        allCount={9}
        activeStageId="stage-post"
        activeResult={result("stage-post", [northstar, editorial])}
        newStepId="stage-post"
        newStepNonce={1}
        onSelectRoot={vi.fn()}
        onSelectStage={vi.fn()}
        onSelectDocument={vi.fn()}
      />,
    );
    expect(screen.getByRole("button", { name: /speech/ })).toHaveAttribute(
      "aria-expanded",
      "true",
    );
    const post = screen.getByRole("button", { name: /post/ });
    expect(post).toHaveAttribute("aria-current", "true");
    expect(post).toHaveAttribute("aria-expanded", "true");
    expect(post.closest(".tree-step")).toHaveClass("is-new-step");
    expect(screen.getByRole("button", { name: /speech/ }).closest(".tree-step")).not.toHaveClass(
      "is-new-step",
    );
    expect(screen.getAllByTestId("tree-document")).toHaveLength(2);

    rerender(
      <SearchTree
        stages={branchedStages}
        allCount={9}
        activeStageId="stage-post"
        activeResult={result("stage-post", [northstar, editorial])}
        onSelectRoot={vi.fn()}
        onSelectStage={vi.fn()}
        onSelectDocument={vi.fn()}
      />,
    );
    expect(document.querySelector(".is-new-step")).toBeNull();
  });

  it("keeps zero-match branches visible and shows an empty branch message for the selected search", () => {
    const stages = [
      stage("stage-a", 1, "speech", 3),
      stage("stage-empty", 2, "missing phrase", 0, { parentStageId: "stage-a" }),
      stage("stage-sibling", 3, "script", 2),
    ];
    const { rerender } = render(
      <SearchTree
        stages={stages}
        allCount={9}
        activeStageId="stage-empty"
        activeResult={result("stage-empty", [], {
          query: "missing phrase",
          mode: "exact",
          matchedDocumentCount: 0,
          matchedLocationCount: 0,
          totalOccurrences: 0,
          scopeDocumentCount: 3,
          removedDocumentCount: 3,
        })}
        onSelectRoot={vi.fn()}
        onSelectStage={vi.fn()}
        onSelectDocument={vi.fn()}
      />,
    );
    const empty = screen.getByRole("button", { name: /missing phrase/ });
    expect(empty).toHaveAccessibleName(/0 docs/);
    expect(empty).toHaveAttribute("aria-current", "true");
    expect(screen.getByText("No matching documents")).toBeInTheDocument();
    expect(screen.getAllByTestId("tree-step")).toHaveLength(3);

    rerender(
      <SearchTree
        stages={stages}
        allCount={9}
        activeStageId="stage-a"
        activeResult={result("stage-a", [northstar])}
        onSelectRoot={vi.fn()}
        onSelectStage={vi.fn()}
        onSelectDocument={vi.fn()}
      />,
    );
    // The empty descendant remains visible while an ancestor is selected.
    expect(screen.getByRole("button", { name: /missing phrase/ })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: /missing phrase/ })).toHaveAccessibleName(/0 docs/);
  });

  it("discloses large result sets behind a collapsed branch and renders bounded batches only", () => {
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
        activeStageId="stage-big"
        activeResult={result("stage-big", many, {
          scopeKind: "library",
          scopeDocumentCount: many.length,
          removedDocumentCount: 0,
        })}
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
    const longQuery =
      "証拠 検索 — café e\u0301 très long phrase that will certainly be truncated visually";
    const longName = "長いファイル名_資料_検証レポート_2026_最終版.pdf";
    const longPath = "資料/調査/長いフォルダー名/長いファイル名_資料_検証レポート_2026_最終版.pdf";
    const longDoc = group("doc-long", longName, longPath);
    render(
      <SearchTree
        stages={[stage("stage-long", 1, longQuery, 1, { matchCase: true })]}
        allCount={1}
        activeStageId="stage-long"
        activeResult={result("stage-long", [longDoc], {
          query: longQuery,
          mode: "exact",
          matchCase: true,
          scopeKind: "library",
          scopeDocumentCount: 1,
          removedDocumentCount: 0,
        })}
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

  it("marks the root current on All documents while keeping every branch visible", () => {
    const onSelectRoot = vi.fn();
    render(
      <SearchTree
        stages={branchedStages}
        allCount={9}
        activeStageId={null}
        activeResult={null}
        onSelectRoot={onSelectRoot}
        onSelectStage={vi.fn()}
        onSelectDocument={vi.fn()}
      />,
    );
    const root = screen.getByRole("button", { name: /All documents/ });
    expect(root).toHaveAttribute("aria-current", "true");
    expect(root.closest(".tree-root")).toHaveClass("is-current");
    expect(screen.getAllByTestId("tree-step")).toHaveLength(3);
    expect(screen.queryByTestId("tree-document")).toBeNull();
    fireEvent.click(root);
    expect(onSelectRoot).toHaveBeenCalledTimes(1);
  });
});
