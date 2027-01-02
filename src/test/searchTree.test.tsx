import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import type { ComponentProps } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { SearchTree, TREE_DOC_BATCH, TREE_SMALL_STAGE_LIMIT } from "../components/SearchTree";
import treeCss from "../components/SearchTree.css?raw";
import {
  clearSessionTreeViewStores,
  peekSessionTreeViewStore,
} from "../treeViewState";
import type {
  DocumentHitGroup,
  DocumentSummary,
  Format,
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
  options: {
    format?: Format;
    extension?: string;
    occurrences?: number;
    locations?: number;
  } = {},
): DocumentHitGroup {
  const format = options.format ?? "pdf";
  return {
    document: {
      id,
      libraryId: "lib-1",
      sourceId: "source-1",
      path: `C:\\synthetic\\${path}`,
      relativePath: path,
      displayName: name,
      format,
      extension: options.extension ?? format,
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

// A deeper chain plus an unrelated branch with its own child.
const chainStages = [
  stage("stage-a", 1, "alpha", 5),
  stage("stage-b", 2, "beta", 4, { parentStageId: "stage-a" }),
  stage("stage-c", 3, "gamma", 2, { parentStageId: "stage-b" }),
  stage("stage-x", 4, "other", 2),
  stage("stage-x2", 5, "other child", 1, { parentStageId: "stage-x" }),
];

type TreeProps = ComponentProps<typeof SearchTree>;

function renderTree(overrides: Partial<TreeProps> = {}) {
  const onSelectRoot = vi.fn();
  const onSelectStage = vi.fn();
  const onSelectDocument = vi.fn();
  const initial: TreeProps = {
    stages: branchedStages,
    allCount: 9,
    activeStageId: "stage-post",
    activeResult: result("stage-post", [northstar, editorial]),
    onSelectRoot,
    onSelectStage,
    onSelectDocument,
    ...overrides,
  };
  const utils = render(<SearchTree {...initial} />);
  const rerenderWith = (next: Partial<TreeProps> = {}) => {
    utils.rerender(<SearchTree {...initial} {...next} />);
  };
  return { ...utils, rerenderWith, onSelectRoot, onSelectStage, onSelectDocument };
}

const nav = () => screen.getByRole("navigation", { name: "Search tree" });
const selectionButtons = () =>
  screen.getAllByTestId("tree-step") as HTMLButtonElement[];
const step = (query: string): HTMLButtonElement => {
  const button = selectionButtons().find(
    (candidate) => candidate.querySelector(".tree-query")?.textContent === query,
  );
  if (!button) throw new Error(`Missing stage selection button: ${query}`);
  return button;
};
const stepQueries = () =>
  selectionButtons().map((button) => button.querySelector(".tree-query")?.textContent ?? "");
const rowOf = (element: HTMLElement) => element.closest(".tree-row") as HTMLElement;
const rootSelection = () => screen.getByRole("button", { name: /^All documents/ });
const rootToggle = () =>
  screen.getByRole("button", { name: /^(Show|Hide) searches \(/ });
const branchButtonMaybe = (query: string): HTMLButtonElement | null =>
  within(rowOf(step(query))).queryByRole("button", {
    name: /child searches/i,
  }) as HTMLButtonElement | null;
const branchButton = (query: string): HTMLButtonElement => {
  const button = branchButtonMaybe(query);
  if (!button) throw new Error(`Missing branch disclosure: ${query}`);
  return button;
};
const docsToggleMaybe = (query: string): HTMLButtonElement | null =>
  (step(query).closest(".tree-step") as HTMLElement).querySelector<HTMLButtonElement>(
    ".tree-doc-disclosure",
  );
const docsToggle = (query: string): HTMLButtonElement => {
  const button = docsToggleMaybe(query);
  if (!button) throw new Error(`Missing document disclosure: ${query}`);
  return button;
};
const docsIn = (query: string) =>
  within(step(query).closest(".tree-step") as HTMLElement).queryAllByTestId("tree-document");
const bulkGroups = (count: number): DocumentHitGroup[] =>
  Array.from({ length: count }, (_, index) =>
    group(`doc-${index}`, `record-${index}.txt`, `bulk/record-${index}.txt`, {
      format: "txt",
      occurrences: 1,
      locations: 1,
    }),
  );

afterEach(() => {
  clearSessionTreeViewStores();
  vi.restoreAllMocks();
});

describe("SearchTree", () => {
  it("renders the parent-link hierarchy with sibling selection and disclosure buttons", () => {
    const { onSelectStage } = renderTree();

    const root = rootSelection();
    expect(root).toHaveAccessibleName(/All documents\s*9/);
    expect(root).not.toHaveAttribute("aria-current");
    expect(root).not.toHaveAttribute("aria-expanded");
    expect(root.closest(".tree-root")).toHaveClass("is-on-path");
    const rootDisclosure = rootToggle();
    expect(rootDisclosure).toHaveAttribute("aria-expanded", "true");
    expect(rootDisclosure.parentElement).toBe(root.parentElement);
    expect(rootDisclosure).toHaveAccessibleName(/3 searches/);
    expect(rootDisclosure.getAttribute("aria-controls")).toBeTruthy();
    expect(document.getElementById(rootDisclosure.getAttribute("aria-controls")!)).toHaveClass(
      "tree-roots",
    );
    expect(rootDisclosure.contains(root)).toBe(false);
    expect(root.contains(rootDisclosure)).toBe(false);

    const stepButtons = selectionButtons();
    expect(stepButtons).toHaveLength(3);
    const speech = step("speech");
    const post = step("post");
    const script = step("script");
    expect(speech).toHaveAccessibleName(/5 docs/);
    expect(post).toHaveAccessibleName(/2 docs/);
    expect(script).toHaveAccessibleName(/3 docs/);
    expect(post).toHaveAttribute("aria-current", "true");
    expect(speech).not.toHaveAttribute("aria-current");
    // The selection buttons never own branch or document disclosure state.
    for (const button of stepButtons) {
      expect(button).not.toHaveAttribute("aria-expanded");
      expect(button).not.toHaveAttribute("aria-controls");
    }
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

    // Branch disclosure exists only for a real child and is a sibling button.
    const speechDisclosure = branchButton("speech");
    expect(speechDisclosure).toHaveAttribute("aria-expanded", "true");
    expect(speechDisclosure.parentElement).toBe(speech.parentElement);
    expect(speechDisclosure.contains(speech)).toBe(false);
    expect(speech.contains(speechDisclosure)).toBe(false);
    expect(speechDisclosure).toHaveAccessibleName(/child searches for “Speech”/i);
    expect(speechDisclosure).toHaveAccessibleName(/1 child search/);
    expect(speechDisclosure.getAttribute("aria-controls")).toBe(
      postItem.parentElement?.getAttribute("id"),
    );
    expect(branchButtonMaybe("post")).toBeNull();
    expect(branchButtonMaybe("script")).toBeNull();
    expect(within(rowOf(post)).getAllByRole("button")).toHaveLength(1);
    expect(within(rowOf(script)).getAllByRole("button")).toHaveLength(1);

    // Context-menu attributes stay on the stage row that hosts both buttons.
    for (const [query, id] of [
      ["speech", "stage-speech"],
      ["post", "stage-post"],
      ["script", "stage-script"],
    ] as const) {
      const row = rowOf(step(query));
      expect(row).toHaveAttribute("data-context-menu", "branch");
      expect(row).toHaveAttribute("data-stage-id", id);
    }

    // The active search always has its own separate matched-document disclosure,
    // even for a small non-empty set of two documents.
    const postDocs = docsToggle("post");
    expect(postDocs).toHaveAttribute("aria-expanded", "true");
    expect(postDocs).toHaveAccessibleName(/matched documents for “Post”/i);
    expect(postDocs).toHaveAccessibleName(/2 matched documents/i);
    expect(postDocs.parentElement).not.toBe(post);
    expect(post.contains(postDocs)).toBe(false);
    expect(document.getElementById(postDocs.getAttribute("aria-controls")!)).toBeInTheDocument();

    const docItems = screen.getAllByTestId("tree-document");
    expect(docItems).toHaveLength(2);
    for (const item of docItems) {
      expect(item.closest(".tree-step")).toBe(postItem);
    }
    expect(screen.getByRole("button", { name: /northstar-engagement\.pdf/ })).toHaveAccessibleName(
      /5 matches/,
    );
    expect(screen.getByRole("button", { name: /editorial-planning\.docx/ })).toHaveAccessibleName(
      /DOCX/,
    );

    expect(nav().textContent).not.toMatch(/Step\s+\d/i);
    expect(nav().querySelectorAll("button button")).toHaveLength(0);
    expect(onSelectStage).not.toHaveBeenCalled();
  });

  it("shows the root disclosure only when searches exist, and uses the scope label", () => {
    const empty = renderTree({
      stages: [],
      allCount: 3,
      activeStageId: null,
      activeResult: null,
    });
    expect(screen.queryByRole("button", { name: /^(Show|Hide) searches \(/ })).toBeNull();
    expect(rootSelection()).toHaveAttribute("aria-current", "true");
    expect(rootSelection()).toHaveAttribute("title", expect.stringContaining("in this library"));
    expect(screen.queryAllByTestId("tree-step")).toHaveLength(0);
    fireEvent.click(rootSelection());
    expect(empty.onSelectRoot).toHaveBeenCalledTimes(1);
    empty.unmount();

    const scoped = renderTree({ scopeLabel: "All libraries" });
    expect(rootSelection()).toHaveAttribute(
      "title",
      expect.stringContaining("in All libraries"),
    );
    scoped.unmount();
  });

  it("selects stages and the root by id, and treats an already-active healthy query as a no-op", () => {
    const { onSelectRoot, onSelectStage } = renderTree();

    fireEvent.click(step("script"));
    expect(onSelectStage).toHaveBeenCalledTimes(1);
    expect(onSelectStage).toHaveBeenCalledWith("stage-script");
    expect(onSelectRoot).not.toHaveBeenCalled();

    // The active search already has a loaded result: selection is a no-op.
    fireEvent.click(step("post"));
    expect(onSelectStage).toHaveBeenCalledTimes(1);
    expect(branchButton("speech")).toHaveAttribute("aria-expanded", "true");

    // Selecting an inactive branch selects it; it never toggles its children.
    fireEvent.click(step("speech"));
    expect(onSelectStage).toHaveBeenCalledTimes(2);
    expect(onSelectStage).toHaveBeenLastCalledWith("stage-speech");
    expect(branchButton("speech")).toHaveAttribute("aria-expanded", "true");
    expect(step("post")).toBeInTheDocument();

    fireEvent.click(rootSelection());
    expect(onSelectRoot).toHaveBeenCalledTimes(1);
    expect(onSelectStage).toHaveBeenCalledTimes(2);
    expect(stepQueries()).toHaveLength(3);
  });

  it("retries an active failed load explicitly, but does nothing while that load is in progress", () => {
    const { onSelectStage, rerenderWith } = renderTree({
      activeStageId: "stage-post",
      activeResult: null,
      loading: false,
    });

    expect(step("post")).toHaveAttribute("aria-current", "true");
    expect(docsToggleMaybe("post")).toBeNull();
    expect(screen.getByText(/Select this search to retry/)).toBeInTheDocument();
    fireEvent.click(step("post"));
    expect(onSelectStage).toHaveBeenCalledTimes(1);
    expect(onSelectStage).toHaveBeenCalledWith("stage-post");

    rerenderWith({ loading: true });
    expect(screen.getByText("Loading documents…")).toBeInTheDocument();
    expect(docsToggleMaybe("post")).toBeNull();
    fireEvent.click(step("post"));
    expect(onSelectStage).toHaveBeenCalledTimes(1);
  });

  it("selects a document as a view filter only, and never re-selects or mutates the search", () => {
    const { onSelectRoot, onSelectStage, onSelectDocument, rerenderWith } = renderTree();

    const docButton = screen.getByRole("button", { name: /northstar-engagement\.pdf/ });
    expect(docButton).not.toHaveAttribute("aria-current");
    fireEvent.click(docButton);
    expect(onSelectDocument).toHaveBeenCalledTimes(1);
    expect(onSelectDocument.mock.calls[0][0].document.id).toBe("doc-1");
    expect(onSelectStage).not.toHaveBeenCalled();
    expect(onSelectRoot).not.toHaveBeenCalled();

    rerenderWith({ selectedDocumentId: "doc-1" });
    const selected = screen.getByRole("button", { name: /northstar-engagement\.pdf/ });
    expect(selected).toHaveAttribute("aria-current", "true");
    expect(selected.closest(".tree-doc")).toHaveClass("is-selected");
    expect(screen.getByRole("button", { name: /editorial-planning\.docx/ })).not.toHaveAttribute(
      "aria-current",
    );
  });

  it("keeps child-search disclosure independent from document disclosure", () => {
    const { onSelectRoot, onSelectStage, onSelectDocument } = renderTree({
      stages: chainStages,
      activeStageId: "stage-b",
      activeResult: result("stage-b", [northstar, editorial]),
    });

    // First open: root and the active row's ancestors are open; the active row's
    // own children stay closed while its documents stay visible.
    expect(branchButton("alpha")).toHaveAttribute("aria-expanded", "true");
    expect(branchButton("beta")).toHaveAttribute("aria-expanded", "false");
    expect(stepQueries()).toEqual(["alpha", "beta", "other"]);
    expect(docsIn("beta")).toHaveLength(2);

    // Open the active search's own children: documents remain visible.
    fireEvent.click(branchButton("beta"));
    expect(branchButton("beta")).toHaveAttribute("aria-expanded", "true");
    expect(step("gamma")).toBeInTheDocument();
    expect(docsIn("beta")).toHaveLength(2);
    expect(docsToggle("beta")).toHaveAttribute("aria-expanded", "true");

    // Close the active search's own children: only their subtree hides.
    fireEvent.click(branchButton("beta"));
    expect(branchButton("beta")).toHaveAttribute("aria-expanded", "false");
    expect(stepQueries()).not.toContain("gamma");
    expect(docsIn("beta")).toHaveLength(2);

    // Reopen children, then close only the matched-document disclosure:
    // children stay visible and the active row remains selected.
    fireEvent.click(branchButton("beta"));
    expect(step("gamma")).toBeInTheDocument();
    fireEvent.click(docsToggle("beta"));
    expect(docsToggle("beta")).toHaveAttribute("aria-expanded", "false");
    expect(screen.queryAllByTestId("tree-document")).toHaveLength(0);
    expect(step("gamma")).toBeInTheDocument();
    expect(step("beta")).toHaveAttribute("aria-current", "true");

    // Reopen documents, then close an ancestor: its entire subtree (including
    // the active row and its documents) hides without changing active state.
    fireEvent.click(docsToggle("beta"));
    expect(docsIn("beta")).toHaveLength(2);
    expect(docsToggle("beta")).toHaveAttribute("aria-expanded", "true");
    fireEvent.click(branchButton("alpha"));
    expect(branchButton("alpha")).toHaveAttribute("aria-expanded", "false");
    expect(stepQueries()).toEqual(["alpha", "other"]);
    expect(screen.queryAllByTestId("tree-document")).toHaveLength(0);
    expect(screen.queryByRole("button", { name: /gamma/ })).toBeNull();

    // Reopening the ancestor restores the previous disclosures (beta children
    // stayed expanded and its documents stayed open).
    fireEvent.click(branchButton("alpha"));
    expect(step("beta")).toHaveAttribute("aria-current", "true");
    expect(branchButton("beta")).toHaveAttribute("aria-expanded", "true");
    expect(step("gamma")).toBeInTheDocument();
    expect(docsToggle("beta")).toHaveAttribute("aria-expanded", "true");
    expect(docsIn("beta")).toHaveLength(2);

    // Disclosure only touched view state: no selection or document callbacks.
    expect(onSelectRoot).not.toHaveBeenCalled();
    expect(onSelectStage).not.toHaveBeenCalled();
    expect(onSelectDocument).not.toHaveBeenCalled();
  });

  it("retains a manually hidden active path and document preference across refresh, edit and selection changes", () => {
    const { onSelectStage, rerenderWith } = renderTree({
      stages: chainStages,
      activeStageId: "stage-c",
      activeResult: result("stage-c", [northstar]),
    });

    expect(branchButton("alpha")).toHaveAttribute("aria-expanded", "true");
    expect(branchButton("beta")).toHaveAttribute("aria-expanded", "true");
    expect(step("gamma")).toHaveAttribute("aria-current", "true");
    expect(docsToggle("gamma")).toHaveAttribute("aria-expanded", "true");

    // Manually hide the active path.
    fireEvent.click(branchButton("alpha"));
    expect(branchButton("alpha")).toHaveAttribute("aria-expanded", "false");
    expect(stepQueries()).not.toContain("gamma");
    expect(onSelectStage).not.toHaveBeenCalled();

    // Refreshed result object, changed counts, selected document and an
    // edit/arrival signal for the same stage must not reveal or reset it.
    const refreshedStages = [
      stage("stage-a", 1, "alpha", 5),
      stage("stage-b", 2, "beta", 4, { parentStageId: "stage-a" }),
      stage("stage-c", 3, "gamma", 2, { parentStageId: "stage-b" }),
      stage("stage-x", 4, "other", 2),
      stage("stage-x2", 5, "other child", 1, { parentStageId: "stage-x" }),
    ];
    rerenderWith({
      stages: refreshedStages,
      activeStageId: "stage-c",
      activeResult: result("stage-c", [northstar, editorial]),
      selectedDocumentId: "doc-1",
      newStepId: "stage-c",
      newStepNonce: 7,
    });
    expect(branchButton("alpha")).toHaveAttribute("aria-expanded", "false");
    expect(stepQueries()).not.toContain("gamma");
    expect(onSelectStage).not.toHaveBeenCalled();
    // Document preference is still the first-display default (open) once shown.
    fireEvent.click(screen.getByRole("button", { name: "Show active path" }));
    expect(step("gamma")).toHaveAttribute("aria-current", "true");
    expect(docsToggle("gamma")).toHaveAttribute("aria-expanded", "true");
    expect(docsIn("gamma")).toHaveLength(2);
    expect(onSelectStage).not.toHaveBeenCalled();

    // Manually close documents, hide the path again, then add a real new node:
    // the new stage id reveals the active path but keeps the document choice.
    fireEvent.click(docsToggle("gamma"));
    fireEvent.click(branchButton("alpha"));
    expect(stepQueries()).not.toContain("gamma");
    rerenderWith({
      stages: [...refreshedStages, stage("stage-new", 6, "brand new", 1)],
      activeStageId: "stage-c",
      activeResult: result("stage-c", [northstar, editorial]),
    });
    expect(branchButton("alpha")).toHaveAttribute("aria-expanded", "true");
    expect(step("gamma")).toHaveAttribute("aria-current", "true");
    expect(docsToggle("gamma")).toHaveAttribute("aria-expanded", "false");
    expect(docsIn("gamma")).toHaveLength(0);
    expect(onSelectStage).not.toHaveBeenCalled();
  });

  it("opens on first display with only the active path revealed, leaving unrelated branches closed", () => {
    const { onSelectStage, rerenderWith } = renderTree({
      stages: chainStages,
      activeStageId: "stage-c",
      activeResult: result("stage-c", [northstar]),
    });

    expect(rootToggle()).toHaveAttribute("aria-expanded", "true");
    expect(branchButton("alpha")).toHaveAttribute("aria-expanded", "true");
    expect(branchButton("beta")).toHaveAttribute("aria-expanded", "true");
    expect(branchButton("other")).toHaveAttribute("aria-expanded", "false");
    expect(stepQueries()).toEqual(["alpha", "beta", "gamma", "other"]);
    expect(stepQueries()).not.toContain("other child");
    expect(step("gamma")).toHaveAttribute("aria-current", "true");
    expect(docsToggle("gamma")).toHaveAttribute("aria-expanded", "true");
    expect(docsIn("gamma")).toHaveLength(1);
    expect(onSelectStage).not.toHaveBeenCalled();

    // Navigating to an unrelated nested row reveals its own ancestry.
    rerenderWith({
      activeStageId: "stage-x2",
      activeResult: result("stage-x2", [northstar]),
    });
    expect(step("other child")).toHaveAttribute("aria-current", "true");
    expect(branchButton("other")).toHaveAttribute("aria-expanded", "true");
    expect(stepQueries()).toContain("other child");
    expect(onSelectStage).not.toHaveBeenCalled();
  });

  it("with the root selected on first open shows top-level searches only", () => {
    const { onSelectRoot, onSelectStage } = renderTree({
      activeStageId: null,
      activeResult: null,
    });
    const root = rootSelection();
    expect(root).toHaveAttribute("aria-current", "true");
    expect(root.closest(".tree-root")).toHaveClass("is-current");
    expect(rootToggle()).toHaveAttribute("aria-expanded", "true");
    expect(stepQueries()).toEqual(["speech", "script"]);
    expect(screen.queryAllByTestId("tree-document")).toHaveLength(0);

    fireEvent.click(root);
    expect(onSelectRoot).toHaveBeenCalledTimes(1);
    expect(onSelectStage).not.toHaveBeenCalled();
  });

  it("root disclosure hides and restores the search list without losing branch or document preferences", () => {
    const { onSelectRoot, onSelectStage, onSelectDocument } = renderTree({
      stages: chainStages,
      activeStageId: "stage-c",
      activeResult: result("stage-c", [northstar, editorial]),
    });
    fireEvent.click(docsToggle("gamma"));
    fireEvent.click(branchButton("other"));
    expect(step("other child")).toBeInTheDocument();
    expect(branchButton("alpha")).toHaveAttribute("aria-expanded", "true");

    fireEvent.click(rootToggle());
    expect(rootToggle()).toHaveAttribute("aria-expanded", "false");
    expect(screen.queryAllByTestId("tree-step")).toHaveLength(0);
    expect(rootSelection()).toBeInTheDocument();

    fireEvent.click(rootToggle());
    expect(rootToggle()).toHaveAttribute("aria-expanded", "true");
    expect(branchButton("alpha")).toHaveAttribute("aria-expanded", "true");
    expect(branchButton("beta")).toHaveAttribute("aria-expanded", "true");
    expect(branchButton("other")).toHaveAttribute("aria-expanded", "true");
    expect(step("other child")).toBeInTheDocument();
    expect(docsToggle("gamma")).toHaveAttribute("aria-expanded", "false");
    expect(onSelectRoot).not.toHaveBeenCalled();
    expect(onSelectStage).not.toHaveBeenCalled();
    expect(onSelectDocument).not.toHaveBeenCalled();
  });

  it("keeps focus on the disclosure button and scroll position stable across toggle and refresh", () => {
    const { rerenderWith } = renderTree();
    const scrollBox = nav().querySelector(".search-tree-scroll") as HTMLElement;
    scrollBox.scrollTop = 120;
    const toggle = docsToggle("post");
    toggle.focus();
    expect(document.activeElement).toBe(toggle);

    fireEvent.click(toggle);
    expect(toggle).toHaveAttribute("aria-expanded", "false");
    expect(document.activeElement).toBe(toggle);
    expect(scrollBox.scrollTop).toBe(120);

    // A refreshed result object with the same stage and count keeps both.
    rerenderWith({
      activeResult: result("stage-post", [northstar, editorial]),
    });
    expect(toggle).toHaveAttribute("aria-expanded", "false");
    expect(document.activeElement).toBe(toggle);
    expect(scrollBox.scrollTop).toBe(120);
  });

  it("discloses the first 24 of 40 documents and clamps the second batch to 40", () => {
    const forty = bulkGroups(40);
    const tree = renderTree({
      stages: [stage("stage-big", 1, "batch query", 40)],
      allCount: 40,
      activeStageId: "stage-big",
      activeResult: result("stage-big", forty, {
        scopeKind: "library",
        scopeDocumentCount: 40,
        removedDocumentCount: 0,
      }),
    });

    const toggle = docsToggle("batch query");
    expect(toggle).toHaveAttribute("aria-expanded", "true");
    expect(toggle).toHaveAccessibleName(/40 matched documents/i);
    expect(screen.getAllByTestId("tree-document")).toHaveLength(TREE_DOC_BATCH);
    expect(screen.getByText("Showing 24 of 40 documents")).toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: "Show next 16 documents" }));
    expect(screen.getAllByTestId("tree-document")).toHaveLength(40);
    expect(screen.getByText("Showing 40 of 40 documents")).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /Show next/ })).toBeNull();
    tree.unmount();
  });

  it("starts 41 documents collapsed with a count, opens 24 at a time and clamps to 41", () => {
    const fortyOne = bulkGroups(41);
    const tree = renderTree({
      stages: [stage("stage-big", 1, "batch query", 41)],
      allCount: 41,
      activeStageId: "stage-big",
      activeResult: result("stage-big", fortyOne, {
        scopeKind: "library",
        scopeDocumentCount: 41,
        removedDocumentCount: 0,
      }),
    });

    const toggle = docsToggle("batch query");
    expect(toggle).toHaveAttribute("aria-expanded", "false");
    expect(toggle).toHaveTextContent("41 matched documents");
    expect(screen.queryAllByTestId("tree-document")).toHaveLength(0);

    fireEvent.click(toggle);
    expect(toggle).toHaveAttribute("aria-expanded", "true");
    expect(screen.getAllByTestId("tree-document")).toHaveLength(TREE_DOC_BATCH);
    expect(screen.getByText("Showing 24 of 41 documents")).toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: "Show next 17 documents" }));
    expect(screen.getAllByTestId("tree-document")).toHaveLength(41);
    expect(screen.getByText("Showing 41 of 41 documents")).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /Show next/ })).toBeNull();
    tree.unmount();
  });

  it("renders 65 documents in 24/24/17 batches, clamps on shrink and resets on reopen", () => {
    const sixtyFive = bulkGroups(65);
    const binary = (count: number) => ({
      stages: [stage("stage-big", 1, "batch query", count)],
      allCount: count,
      activeStageId: "stage-big",
      activeResult: result("stage-big", sixtyFive.slice(0, count), {
        scopeKind: "library",
        scopeDocumentCount: count,
        removedDocumentCount: 0,
      }),
    });
    const tree = renderTree(binary(65));

    const toggle = docsToggle("batch query");
    expect(toggle).toHaveAttribute("aria-expanded", "false");
    fireEvent.click(toggle);
    expect(screen.getAllByTestId("tree-document")).toHaveLength(24);
    expect(screen.getByText("Showing 24 of 65 documents")).toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: "Show next 24 documents" }));
    expect(screen.getAllByTestId("tree-document")).toHaveLength(48);
    expect(screen.getByText("Showing 48 of 65 documents")).toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: "Show next 17 documents" }));
    expect(screen.getAllByTestId("tree-document")).toHaveLength(65);
    expect(screen.getByText("Showing 65 of 65 documents")).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /Show next/ })).toBeNull();

    // Result refresh with fewer documents clamps the rendered set to what exists.
    tree.rerenderWith(binary(50));
    expect(docsToggle("batch query")).toHaveAttribute("aria-expanded", "true");
    expect(screen.getAllByTestId("tree-document")).toHaveLength(50);
    expect(screen.getByText("Showing 50 of 50 documents")).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /Show next/ })).toBeNull();

    // Closing and reopening starts a fresh 24-document batch.
    fireEvent.click(docsToggle("batch query"));
    expect(screen.queryAllByTestId("tree-document")).toHaveLength(0);
    fireEvent.click(docsToggle("batch query"));
    expect(screen.getAllByTestId("tree-document")).toHaveLength(24);
    expect(screen.getByText("Showing 24 of 50 documents")).toBeInTheDocument();
    tree.unmount();
  });

  it("keeps zero-match branches visible and shows an empty message for the selected search", () => {
    const stages = [
      stage("stage-a", 1, "speech", 3),
      stage("stage-empty", 2, "missing phrase", 0, { parentStageId: "stage-a" }),
      stage("stage-sibling", 3, "script", 2),
    ];
    const { rerenderWith } = renderTree({
      stages,
      activeStageId: "stage-empty",
      activeResult: result("stage-empty", [], {
        query: "missing phrase",
        mode: "exact",
        matchedDocumentCount: 0,
        matchedLocationCount: 0,
        totalOccurrences: 0,
        scopeDocumentCount: 3,
        removedDocumentCount: 3,
      }),
    });
    const empty = step("missing phrase");
    expect(empty).toHaveAccessibleName(/0 docs/);
    expect(empty).toHaveAttribute("aria-current", "true");
    expect(screen.getByText("No matching documents")).toBeInTheDocument();
    expect(docsToggleMaybe("missing phrase")).toBeNull();
    expect(selectionButtons()).toHaveLength(3);

    rerenderWith({
      activeStageId: "stage-a",
      activeResult: result("stage-a", [northstar]),
    });
    // The empty descendant remains visible while an ancestor is selected.
    expect(step("missing phrase")).toBeInTheDocument();
    expect(step("missing phrase")).toHaveAccessibleName(/0 docs/);
    expect(step("missing phrase")).not.toHaveAttribute("aria-current");
    expect(step("speech")).toHaveAttribute("aria-current", "true");
    expect(docsIn("speech")).toHaveLength(1);
  });

  it("offers Collapse all and Show active path as view-only secondary controls", () => {
    const { onSelectRoot, onSelectStage, onSelectDocument, rerenderWith } = renderTree({
      stages: chainStages,
      activeStageId: "stage-c",
      activeResult: result("stage-c", [northstar, editorial]),
    });

    // Manual preferences: close active documents, open an unrelated branch.
    fireEvent.click(docsToggle("gamma"));
    expect(docsToggle("gamma")).toHaveAttribute("aria-expanded", "false");
    fireEvent.click(branchButton("other"));
    expect(branchButton("other")).toHaveAttribute("aria-expanded", "true");
    expect(step("other child")).toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: "Collapse all" }));
    expect(rootToggle()).toHaveAttribute("aria-expanded", "false");
    expect(screen.queryAllByTestId("tree-step")).toHaveLength(0);
    expect(rootSelection()).toBeInTheDocument();

    // Reopening the root after Collapse all shows top-level searches only:
    // the unrelated branch that was open before is closed.
    fireEvent.click(rootToggle());
    expect(rootToggle()).toHaveAttribute("aria-expanded", "true");
    expect(stepQueries()).toEqual(["alpha", "other"]);
    expect(stepQueries()).not.toContain("gamma");
    expect(stepQueries()).not.toContain("other child");

    // Show active path reveals only the active ancestry and row, restores
    // root/branch openness, and keeps the closed document preference.
    fireEvent.click(screen.getByRole("button", { name: "Show active path" }));
    expect(rootToggle()).toHaveAttribute("aria-expanded", "true");
    expect(branchButton("alpha")).toHaveAttribute("aria-expanded", "true");
    expect(branchButton("beta")).toHaveAttribute("aria-expanded", "true");
    expect(branchButton("other")).toHaveAttribute("aria-expanded", "false");
    expect(step("gamma")).toHaveAttribute("aria-current", "true");
    expect(stepQueries()).not.toContain("other child");
    expect(docsToggle("gamma")).toHaveAttribute("aria-expanded", "false");
    expect(screen.queryAllByTestId("tree-document")).toHaveLength(0);

    // Collapse all followed directly by Show active path reopens everything
    // needed for the active row without losing per-stage document state.
    fireEvent.click(screen.getByRole("button", { name: "Collapse all" }));
    fireEvent.click(screen.getByRole("button", { name: "Show active path" }));
    expect(rootToggle()).toHaveAttribute("aria-expanded", "true");
    expect(step("gamma")).toHaveAttribute("aria-current", "true");
    expect(docsToggle("gamma")).toHaveAttribute("aria-expanded", "false");
    fireEvent.click(docsToggle("gamma"));
    expect(docsIn("gamma")).toHaveLength(2);

    expect(onSelectRoot).not.toHaveBeenCalled();
    expect(onSelectStage).not.toHaveBeenCalled();
    expect(onSelectDocument).not.toHaveBeenCalled();

    // With the root active, Show active path leaves every branch closed.
    rerenderWith({ activeStageId: null, activeResult: null });
    expect(branchButton("alpha")).toHaveAttribute("aria-expanded", "true");
    expect(step("beta")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Show active path" }));
    expect(rootSelection()).toHaveAttribute("aria-current", "true");
    expect(stepQueries()).toEqual(["alpha", "other"]);
    expect(branchButton("alpha")).toHaveAttribute("aria-expanded", "false");
  });

  it("persists view state across remounts per viewKey, isolates keys and prunes deleted stages", () => {
    const stagesA = [
      stage("a-root", 1, "alpha", 2),
      stage("a-child", 2, "alpha child", 1, { parentStageId: "a-root" }),
      stage("a-other", 3, "other", 2),
      stage("a-other-child", 4, "other child", 1, { parentStageId: "a-other" }),
    ];
    const first = renderTree({
      viewKey: "lib-1::inv-a",
      stages: stagesA,
      activeStageId: "a-root",
      activeResult: result("a-root", [northstar, editorial]),
    });
    fireEvent.click(branchButton("other"));
    expect(branchButton("other")).toHaveAttribute("aria-expanded", "true");
    fireEvent.click(docsToggle("alpha"));
    expect(docsToggle("alpha")).toHaveAttribute("aria-expanded", "false");
    expect(first.onSelectStage).not.toHaveBeenCalled();
    first.unmount();

    // A fresh mount with the same key restores its own disclosures and docs.
    const remount = renderTree({
      viewKey: "lib-1::inv-a",
      stages: stagesA,
      activeStageId: "a-root",
      activeResult: result("a-root", [northstar, editorial]),
    });
    expect(branchButton("other")).toHaveAttribute("aria-expanded", "true");
    expect(step("other child")).toBeInTheDocument();
    expect(docsToggle("alpha")).toHaveAttribute("aria-expanded", "false");
    expect(screen.queryAllByTestId("tree-document")).toHaveLength(0);

    // Another investigation's key loads its own first-open defaults.
    remount.rerenderWith({
      viewKey: "lib-1::inv-b",
      stages: [stage("b-root", 1, "beta", 1)],
      activeStageId: "b-root",
      activeResult: result("b-root", [northstar]),
    });
    expect(step("beta")).toHaveAttribute("aria-current", "true");
    expect(docsToggle("beta")).toHaveAttribute("aria-expanded", "true");
    expect(screen.getAllByTestId("tree-document")).toHaveLength(1);

    // Returning to the first key restores that investigation's state.
    remount.rerenderWith({
      viewKey: "lib-1::inv-a",
      stages: stagesA,
      activeStageId: "a-root",
      activeResult: result("a-root", [northstar, editorial]),
    });
    expect(branchButton("other")).toHaveAttribute("aria-expanded", "true");
    expect(step("other child")).toBeInTheDocument();
    expect(docsToggle("alpha")).toHaveAttribute("aria-expanded", "false");
    expect(remount.onSelectStage).not.toHaveBeenCalled();

    // Deleted stage ids are pruned from the session store for that key.
    const storeA = peekSessionTreeViewStore("lib-1::inv-a");
    expect(storeA?.expandedBranches.has("a-other")).toBe(true);
    remount.rerenderWith({
      viewKey: "lib-1::inv-a",
      stages: [stagesA[0], stagesA[1]],
      activeStageId: "a-root",
      activeResult: result("a-root", [northstar, editorial]),
    });
    expect(storeA?.expandedBranches.has("a-other")).toBe(false);
    expect(storeA?.knownStageIds.has("a-other-child")).toBe(false);
    expect(storeA?.stages.has("a-other")).toBe(false);
    remount.unmount();
  });

  it("preserves Collapse all and a manually hidden active path across remount without reveal or scroll", () => {
    const viewKey = "lib-1::inv-remount";
    const props: Partial<TreeProps> & Pick<TreeProps, "viewKey" | "stages" | "activeStageId" | "activeResult"> = {
      viewKey,
      stages: chainStages,
      activeStageId: "stage-c",
      activeResult: result("stage-c", [northstar, editorial]),
    };

    const first = renderTree(props);
    const store = peekSessionTreeViewStore(viewKey);
    expect(store).toBeDefined();
    expect(step("gamma")).toHaveAttribute("aria-current", "true");

    fireEvent.click(screen.getByRole("button", { name: "Collapse all" }));
    expect(rootToggle()).toHaveAttribute("aria-expanded", "false");
    expect(store?.rootOpen).toBe(false);
    const collapsedRequest = store?.scrollRequest ?? 0;
    first.unmount();

    // Remounting the same collapse-all state must not reopen the root or
    // replay the old scroll request.
    const collapsedRemount = renderTree(props);
    expect(rootToggle()).toHaveAttribute("aria-expanded", "false");
    expect(screen.queryAllByTestId("tree-step")).toHaveLength(0);
    expect(store?.rootOpen).toBe(false);
    expect(store?.scrollRequest).toBe(collapsedRequest);
    expect(collapsedRemount.onSelectStage).not.toHaveBeenCalled();

    // Only an explicit view action reveals again.
    fireEvent.click(screen.getByRole("button", { name: "Show active path" }));
    expect(rootToggle()).toHaveAttribute("aria-expanded", "true");
    expect(branchButton("alpha")).toHaveAttribute("aria-expanded", "true");
    expect(step("gamma")).toHaveAttribute("aria-current", "true");
    expect(store?.scrollRequest).toBe(collapsedRequest + 1);
    const revealedRequest = store?.scrollRequest ?? 0;

    // Manually hide the active row's ancestor; the remount must keep it hidden
    // (and keep the old scroll request from forcing a reveal).
    fireEvent.click(branchButton("alpha"));
    expect(branchButton("alpha")).toHaveAttribute("aria-expanded", "false");
    expect(stepQueries()).not.toContain("gamma");
    collapsedRemount.unmount();

    const hiddenRemount = renderTree(props);
    expect(rootToggle()).toHaveAttribute("aria-expanded", "true");
    expect(branchButton("alpha")).toHaveAttribute("aria-expanded", "false");
    expect(stepQueries()).not.toContain("gamma");
    expect(store?.rootOpen).toBe(true);
    expect(store?.expandedBranches.has("alpha")).toBe(false);
    expect(store?.scrollRequest).toBe(revealedRequest);
    expect(hiddenRemount.onSelectStage).not.toHaveBeenCalled();

    // Show active path is still the explicit way to reveal the hidden row.
    fireEvent.click(screen.getByRole("button", { name: "Show active path" }));
    expect(branchButton("alpha")).toHaveAttribute("aria-expanded", "true");
    expect(branchButton("beta")).toHaveAttribute("aria-expanded", "true");
    expect(step("gamma")).toHaveAttribute("aria-current", "true");
    expect(store?.scrollRequest).toBe(revealedRequest + 1);
    hiddenRemount.unmount();
  });

  it("prefers the loaded active result count over a stale stage record count", () => {
    renderTree({
      stages: [
        stage("stage-speech", 1, "speech", 5),
        stage("stage-post", 2, "post", 50, { parentStageId: "stage-speech" }),
        stage("stage-script", 3, "script", 3),
      ],
      activeStageId: "stage-post",
      activeResult: result("stage-post", [northstar, editorial]),
    });

    const post = step("post");
    expect(post).toHaveAccessibleName(/2 docs/);
    expect(post).not.toHaveAccessibleName(/50 docs/);
    expect(post.getAttribute("title")).toContain("2 documents");
    expect(post.getAttribute("title")).not.toContain("50 documents");
    expect(docsToggle("post")).toHaveTextContent("2 matched documents");
    // Non-active rows still use their stage record count.
    expect(step("speech")).toHaveAccessibleName(/5 docs/);
    expect(step("script")).toHaveAccessibleName(/3 docs/);
  });

  it("uses a fresh transient store for every unkeyed tree mount", () => {
    const first = renderTree();
    fireEvent.click(docsToggle("post"));
    expect(docsToggle("post")).toHaveAttribute("aria-expanded", "false");
    first.unmount();

    const second = renderTree();
    expect(docsToggle("post")).toHaveAttribute("aria-expanded", "true");
    expect(screen.getAllByTestId("tree-document")).toHaveLength(2);
    second.unmount();
  });

  it("exposes full long and non-Latin labels through focusable native buttons", () => {
    const longQuery =
      "証拠 検索 — café e\u0301 très long phrase that will certainly be truncated visually";
    const longName = "長いファイル名_資料_検証レポート_2026_最終版.pdf";
    const longPath = "資料/調査/長いフォルダー名/長いファイル名_資料_検証レポート_2026_最終版.pdf";
    const longDoc = group("doc-long", longName, longPath);
    renderTree({
      stages: [stage("stage-long", 1, longQuery, 1, { matchCase: true })],
      allCount: 1,
      activeStageId: "stage-long",
      activeResult: result("stage-long", [longDoc], {
        query: longQuery,
        mode: "exact",
        matchCase: true,
        scopeKind: "library",
        scopeDocumentCount: 1,
        removedDocumentCount: 0,
      }),
    });
    const stepButton = screen.getByTestId("tree-step");
    expect(stepButton).toHaveAccessibleName(new RegExp(longQuery.slice(0, 12)));
    expect(stepButton).toHaveAttribute("title", expect.stringContaining(longQuery));
    expect(stepButton).toHaveAccessibleName(/Match case/);
    const doc = screen.getByRole("button", { name: new RegExp(longName.slice(0, 8)) });
    expect(doc.tagName).toBe("BUTTON");
    expect(doc).toHaveAttribute("type", "button");
    expect(doc).toHaveAttribute("title", expect.stringContaining(longName));
    expect(doc).toHaveAttribute("title", expect.stringContaining(longPath));
    expect(doc.textContent).toContain(longName);
    expect(doc.textContent).toContain(longPath);
    const docsDisclosure = docsToggle(longQuery);
    expect(docsDisclosure).toHaveAccessibleName(/matched documents/i);
    expect(docsDisclosure).toHaveAccessibleName(/1 matched document/);
    expect(docsDisclosure).toHaveAccessibleName(new RegExp(longQuery.slice(0, 12).replace(/[.*+?^${}()|[\]\\]/g, "\\$&")));
    for (const control of screen.getAllByRole("button")) {
      expect(control.tagName).toBe("BUTTON");
      expect(control).toHaveAttribute("type", "button");
      expect(control.tabIndex).toBe(0);
    }
    expect(nav().querySelectorAll("button button")).toHaveLength(0);
  });

  it("never renders a filename-less document row and always includes the extension", () => {
    const shortDoc = group("doc-short", "S", "letters/S", {
      format: "docx",
      occurrences: 1,
      locations: 1,
    });
    renderTree({
      stages: [stage("stage-short", 1, "short", 1)],
      allCount: 1,
      activeStageId: "stage-short",
      activeResult: result("stage-short", [shortDoc], {
        scopeKind: "library",
        scopeDocumentCount: 1,
        removedDocumentCount: 0,
      }),
    });
    const doc = within(nav()).getByRole("button", { name: /S\.docx/ });
    expect(doc.textContent).toContain("DOCX");
    expect(doc.textContent).toContain("S.docx");
    expect(doc.textContent).toMatch(/1\s*match/);
    for (const button of within(nav()).getAllByRole("button")) {
      expect(button.textContent ?? "").not.toMatch(/^DOCX\s*·\s*\d+\s*match/);
      expect(button.textContent ?? "").not.toMatch(/^DOCX\s+\d+\s*match/);
    }
  });

  it("caps indentation and exposes six-level depth metadata while preserving nested list semantics", () => {
    const chain = Array.from({ length: 6 }, (_, index) =>
      stage(
        `stage-${index + 1}`,
        index + 1,
        `level ${index + 1} query`,
        1,
        index === 0 ? {} : { parentStageId: `stage-${index}` },
      ),
    );
    renderTree({
      stages: chain,
      allCount: 1,
      activeStageId: "stage-6",
      activeResult: result("stage-6", [northstar]),
    });

    const queries = chain.map((item) => item.query);
    const buttons = queries.map((query) => step(query));
    const items = buttons.map((button) => button.closest(".tree-step") as HTMLElement);
    expect(selectionButtons()).toHaveLength(6);
    expect(items.map((item) => item.getAttribute("data-depth"))).toEqual([
      "1",
      "2",
      "3",
      "4",
      "5",
      "6",
    ]);
    expect(items.map((item) => item.getAttribute("data-visual-depth"))).toEqual([
      "1",
      "2",
      "3",
      "4",
      "4",
      "4",
    ]);
    expect(items.map((item) => item.style.getPropertyValue("--tree-indent"))).toEqual([
      "12px",
      "24px",
      "36px",
      "48px",
      "52px",
      "52px",
    ]);
    expect(items.map((item) => item.classList.contains("is-deep"))).toEqual([
      false,
      false,
      false,
      false,
      true,
      true,
    ]);

    // Real nested <ul><li> semantics remain intact at every level.
    expect(items[0].parentElement).toHaveClass("tree-roots");
    for (let index = 1; index < items.length; index += 1) {
      expect(items[index].parentElement).toHaveClass("tree-children");
      expect(items[index].parentElement?.parentElement).toBe(items[index - 1]);
    }
    expect(nav().querySelectorAll("ul ul").length).toBeGreaterThanOrEqual(6);

    // Every ancestor on the active path has an expanded branch disclosure.
    for (let index = 0; index < 5; index += 1) {
      const disclosure = branchButton(queries[index]);
      expect(disclosure).toHaveAttribute("aria-expanded", "true");
      expect(disclosure.parentElement).toBe(buttons[index].parentElement);
    }
    expect(branchButtonMaybe(queries[5])).toBeNull();
    expect(buttons[5]).toHaveAttribute("aria-current", "true");

    // Document rows sit in their own controlled container at the active stage.
    expect(docsToggle(queries[5])).toHaveAttribute("aria-expanded", "true");
    const docs = docsIn(queries[5]);
    expect(docs).toHaveLength(1);
    expect(docs[0]).toHaveAttribute("data-doc-depth", "6");
    expect(docs[0].closest(".tree-step-docs")?.getAttribute("data-doc-owner")).toBe("stage-6");
    expect(docs[0].closest(".tree-step")).toBe(items[5]);
    expect(nav().querySelectorAll("button button")).toHaveLength(0);
  });

  it("ships narrow-width wrapping, capped indentation and reduced-motion styles", () => {
    expect(treeCss).toContain("-webkit-line-clamp: 2");
    expect(treeCss).toContain(".search-tree .tree-step.is-deep > .tree-row::after");
    expect(treeCss).toContain("calc(var(--tree-indent, 0px) + 8px)");
    expect(treeCss).toContain(".search-tree .tree-doc-name");
    expect(treeCss).toMatch(/@media\s*\(prefers-reduced-motion:\s*reduce\)/);
    expect(treeCss).toMatch(/\.tree-doc-name\s*\{[^}]*overflow-wrap:\s*anywhere/s);
    expect(treeCss).toMatch(/\.tree-button:focus-visible/);
  });

  it("scrolls the active row into view when Show active path is used", async () => {
    renderTree({
      stages: chainStages,
      activeStageId: "stage-c",
      activeResult: result("stage-c", [northstar]),
    });
    // Let the initial reveal animation frame settle before measuring.
    await act(async () => {
      await new Promise((resolve) => window.setTimeout(resolve, 30));
    });
    const scrollBox = nav().querySelector(".search-tree-scroll") as HTMLElement;
    scrollBox.scrollTop = 0;

    fireEvent.click(screen.getByRole("button", { name: "Collapse all" }));
    expect(screen.queryAllByTestId("tree-step")).toHaveLength(0);

    const rect = (
      top: number,
      bottom: number,
      height: number,
      width = 280,
    ): DOMRect =>
      ({
        top,
        bottom,
        height,
        width,
        left: 0,
        right: width,
        x: 0,
        y: top,
        toJSON: () => ({}),
      }) as DOMRect;
    vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(
      function (this: HTMLElement) {
        if (this === scrollBox) return rect(100, 300, 200);
        if (
          this.classList.contains("tree-row") &&
          this.parentElement?.classList.contains("is-current")
        ) {
          return rect(340, 364, 24);
        }
        return rect(0, 0, 0, 0);
      },
    );

    fireEvent.click(screen.getByRole("button", { name: "Show active path" }));
    expect(step("gamma")).toHaveAttribute("aria-current", "true");
    await waitFor(() => expect(scrollBox.scrollTop).toBe(74));
  });
});
