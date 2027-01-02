import {
  act,
  createEvent,
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type {
  Bootstrap,
  CoverageSummary,
  DeleteInvestigationResponse,
  DeleteStageResponse,
  InvestigationDetail,
  InvestigationSummary,
  LibraryDetail,
  SearchRunResponse,
  StageRecord,
  StageResult,
} from "../types";
import {
  makeDocument,
  makeDocumentGroup,
  makeLocation,
  makeOccurrence,
  makeStageResult,
} from "./resultFixtures";

const mocks = vi.hoisted(() => ({
  bootstrap: vi.fn(),
  previewSources: vi.fn(),
  addSources: vi.fn(),
  startIndex: vi.fn(),
  getStageView: vi.fn(),
  newInvestigationDraft: vi.fn(),
  runSearch: vi.fn(),
  renameLibrary: vi.fn(),
  deleteLibrary: vi.fn(),
  activateLibrary: vi.fn(),
  activateAllLibraries: vi.fn(),
  getCombinedOverview: vi.fn(),
  removeSource: vi.fn(),
  relinkSource: vi.fn(),
  listNonSearchable: vi.fn(),
  pauseIndex: vi.fn(),
  cancelIndex: vi.fn(),
  getIndexStatus: vi.fn(),
  openInvestigation: vi.fn(),
  getInvestigation: vi.fn(),
  setActiveStage: vi.fn(),
  renameInvestigation: vi.fn(),
  deleteInvestigation: vi.fn(),
  deleteStage: vi.fn(),
  undoLastAction: vi.fn(),
  getBlockPreview: vi.fn(),
  openOriginal: vi.fn(),
  openPdfPage: vi.fn(),
  copyStageDocuments: vi.fn(),
  exportStage: vi.fn(),
  citationsForStage: vi.fn(),
}));

vi.mock("../api", () => ({
  api: {
    ...mocks,
  },
  isTauriRuntime: () => false,
  pickFolder: vi.fn(),
  pickFiles: vi.fn(),
  pickFolderForRelink: vi.fn(),
  pickFileForRelink: vi.fn(),
  pickCopyDestination: vi.fn(),
  pickSaveDestination: vi.fn(),
  copyToClipboard: vi.fn(),
}));

import App from "../App";

const coverage: CoverageSummary = {
  searchable: 9,
  noText: 0,
  encrypted: 0,
  corrupt: 0,
  unsupported: 0,
  excluded: 0,
  unavailable: 0,
  pending: 0,
  changed: 0,
  missing: 0,
  totalDocuments: 9,
  totalLocations: 12,
  totalBytes: 1024,
};

const library = {
  id: "lib-1",
  name: "First Research",
  createdAt: "2026-12-27T00:00:00.000Z",
  updatedAt: "2026-12-27T00:00:00.000Z",
  indexRevision: 1,
  sourceCount: 1,
  lastIndexedAt: "2026-12-27T00:00:00.000Z" as string | null,
  coverage,
};

const libraryDetail: LibraryDetail = {
  library,
  sources: [],
  coverage,
};

function makeStage(
  id: string,
  position: number,
  query: string,
  parentStageId: string | null = null,
  investigationId = "inv-1",
  matched = 1,
): StageRecord {
  return {
    id,
    investigationId,
    position,
    query,
    mode: "exact",
    matchCase: false,
    scopeKind: parentStageId ? "documents" : "library",
    parentStageId,
    scopeDocumentCount: parentStageId ? 4 : 9,
    timestamp: "2026-12-27T00:00:00.000Z",
    matchedDocumentCount: matched,
    matchedLocationCount: matched,
    totalOccurrences: matched,
    removedDocumentCount: 0,
    formatBreakdown: [],
    libraryIndexRevision: 1,
  };
}

const stages: StageRecord[] = [
  makeStage("stage-report", 1, "report", null, "inv-1", 4),
  makeStage("stage-speech", 2, "speech", "stage-report", "inv-1", 4),
  makeStage("stage-editor", 3, "editor", "stage-speech", "inv-1", 3),
  makeStage("stage-script", 4, "script", "stage-editor", "inv-1", 2),
  makeStage("stage-draft", 5, "draft", "stage-editor", "inv-1", 1),
  makeStage("stage-notes", 6, "notes", "stage-speech", "inv-1", 1),
  makeStage("stage-appendix", 7, "appendix", null, "inv-1", 3),
];

const onlyStages: StageRecord[] = [makeStage("stage-only", 1, "only", null, "inv-only", 1)];

const fallbackStages: StageRecord[] = [
  makeStage("stage-fallback-root", 1, "fallback root", null, "inv-2", 1),
  makeStage("stage-fallback-child", 2, "fallback child", "stage-fallback-root", "inv-2", 1),
];

const allFixtureStages = [...stages, ...onlyStages, ...fallbackStages];

function makeInvestigation(
  id = "inv-1",
  name = "report · Dec 27",
  investigationStages: StageRecord[] = stages,
  activeStageId: string | null = "stage-speech",
  overrides: Partial<InvestigationDetail> = {},
): InvestigationDetail {
  return {
    id,
    libraryId: "lib-1",
    libraryName: "First Research",
    name,
    stages: investigationStages.map((stage) => ({ ...stage })),
    activeStageId,
    undoAvailable: false,
    refreshNote: null,
    createdAt: "2026-12-27T00:00:00.000Z",
    updatedAt: "2026-12-27T00:00:00.000Z",
    ...overrides,
    ownerKind: overrides.ownerKind ?? "library",
  };
}

const baseInv = makeInvestigation();
const onlyInv = makeInvestigation("inv-only", "Only search", onlyStages, "stage-only");
const fallbackInv = makeInvestigation(
  "inv-2",
  "Fallback search",
  fallbackStages,
  "stage-fallback-child",
  { undoAvailable: true },
);

function summaryOf(inv: InvestigationDetail): InvestigationSummary {
  return {
    id: inv.id,
    libraryId: inv.libraryId,
    libraryName: inv.libraryName,
    ownerKind: inv.ownerKind,
    name: inv.name,
    searchCount: inv.stages.length,
    createdAt: inv.createdAt,
    updatedAt: inv.updatedAt,
  };
}

const secondSummary: InvestigationSummary = {
  id: "inv-2",
  libraryId: "lib-1",
  libraryName: "First Research",
  ownerKind: "library",
  name: "Second saved search",
  searchCount: 3,
  createdAt: "2026-12-27T00:00:00.000Z",
  updatedAt: "2026-12-27T00:00:00.000Z",
};

function resultForStage(stage: StageRecord): StageResult {
  const document = makeDocument("doc-1", "briefing.txt", {
    format: "txt",
    extension: "txt",
    relativePath: "briefing.txt",
  });
  const occurrence = makeOccurrence({
    excerptKey: 1,
    matchedText: stage.query,
    rawStart: 0,
    rawEnd: stage.query.length,
    contextBefore: "Context before ",
    contextAfter: " context after.",
  });
  const location = makeLocation(101, [occurrence], {
    locator: { kind: "text_lines", start_line: 1, end_line: 1 },
    locatorLabel: "Line 1",
  });
  const group = makeDocumentGroup(document, [location]);
  return makeStageResult([group], {
    stageId: stage.id,
    investigationId: stage.investigationId,
    query: stage.query,
    mode: stage.mode,
    matchCase: stage.matchCase,
    scopeKind: stage.scopeKind,
    scopeDocumentCount: stage.scopeDocumentCount,
    removedDocumentCount: Math.max(0, stage.scopeDocumentCount - 1),
  });
}

function resultFor(stageId: string): StageResult {
  const stage = allFixtureStages.find((candidate) => candidate.id === stageId);
  if (!stage) throw new Error(`Unknown fixture stage ${stageId}`);
  return resultForStage(stage);
}

function makeBootstrap(
  activeInvestigation: InvestigationDetail | null = baseInv,
  investigations: InvestigationSummary[] = [summaryOf(baseInv)],
  activeLibrary: LibraryDetail | null = libraryDetail,
): Bootstrap {
  const base: Omit<Bootstrap, "activeScope"> = {
    appVersion: "0.2.3",
    dataDir: "C:\\Temp\\ClueDocs",
    pdfiumAvailable: true,
    pdfiumMessage: "",
    libraries: activeLibrary ? [activeLibrary.library] : [],
    investigations,
    activeLibrary,
    activeInvestigation,
    indexStatus: { running: false, libraryId: null, lastProgress: null },
  };
  const activeScope: Bootstrap["activeScope"] = activeLibrary
    ? { kind: "library", library_id: activeLibrary.library.id }
    : (activeInvestigation?.stages.length ?? 0) > 0
      ? { kind: "library", library_id: "lib-1" }
      : { kind: "empty" };
  return { ...base, activeScope };
}

const sidebar = () => screen.getByRole("complementary", { name: "ClueDocs navigation" });
const searchTree = () => screen.getByRole("navigation", { name: "Search tree" });

function treeButton(query: string): HTMLButtonElement {
  const button = Array.from(document.querySelectorAll<HTMLButtonElement>('[data-testid="tree-step"]')).find(
    (candidate) => candidate.querySelector(".tree-query")?.textContent === query,
  );
  if (!button) throw new Error(`Tree branch not found: ${query}`);
  return button;
}

/**
 * Plan §5 first open reveals only the root and the active row's ancestors, so
 * rows in other branches are legitimately collapsed. Open the branch
 * disclosures along the fixture parent chain before interacting with a row.
 * Disclosure is view-only: it never selects, searches or writes saved state.
 */
function revealTreeRow(query: string): HTMLButtonElement {
  const target = allFixtureStages.find((stage) => stage.query === query);
  if (!target) throw new Error(`Unknown fixture tree query: ${query}`);
  const ancestors: StageRecord[] = [];
  let parentId = target.parentStageId;
  while (parentId) {
    const parent = allFixtureStages.find((stage) => stage.id === parentId);
    if (!parent) break;
    ancestors.unshift(parent);
    parentId = parent.parentStageId;
  }
  for (const ancestor of ancestors) {
    const row = treeButton(ancestor.query).closest(".tree-row");
    const disclosure = row?.querySelector<HTMLButtonElement>(".tree-branch-disclosure");
    if (!disclosure) throw new Error(`Tree branch has no child disclosure: ${ancestor.query}`);
    if (disclosure.getAttribute("aria-expanded") !== "true") fireEvent.click(disclosure);
  }
  return treeButton(query);
}

function rightClick(target: Element, init: MouseEventInit = {}): MouseEvent {
  const event = createEvent.contextMenu(target, {
    button: 2,
    clientX: 140,
    clientY: 160,
    ...init,
  }) as MouseEvent;
  fireEvent(target, event);
  return event;
}

function expectNoAppMenu() {
  expect(screen.queryByRole("menu", { name: "Branch actions" })).toBeNull();
  expect(screen.queryByRole("menu", { name: "Saved search actions" })).toBeNull();
}

async function renderBase(
  bootstrap: Bootstrap = makeBootstrap(),
  stageViewNotice: (stageId: string) => string | null = () => null,
) {
  mocks.bootstrap.mockResolvedValue(bootstrap);
  mocks.getStageView.mockImplementation(async (stageId: string) => ({
    investigation: { ...baseInv, activeStageId: stageId },
    stageResult: resultFor(stageId),
    notice: stageViewNotice(stageId),
  }));
  render(<App />);
  await screen.findAllByTestId("tree-step");
  await waitFor(() => expect(mocks.getStageView).toHaveBeenCalled());
  await screen.findByText("speech", { selector: ".tree-query" });
}

beforeEach(() => {
  vi.resetAllMocks();
  mocks.listNonSearchable.mockResolvedValue([]);
  mocks.getStageView.mockImplementation(async (stageId: string) => ({
    investigation: { ...baseInv, activeStageId: stageId },
    stageResult: resultFor(stageId),
    notice: null,
  }));
});

describe("App scoped context menus and branch deletion", () => {
  it("targets the right-clicked nested branch without activating it, opens only Delete branch…, and cancel makes no call", async () => {
    await renderBase();
    const speech = treeButton("speech");
    const script = revealTreeRow("script");
    expect(speech).toHaveAttribute("aria-current", "true");
    expect(script).not.toHaveAttribute("aria-current");

    const event = rightClick(script, { clientX: 184, clientY: 226 });
    expect(event.defaultPrevented).toBe(true);
    const menu = screen.getByRole("menu", { name: "Branch actions" });
    expect(menu).toBeVisible();
    expect(within(menu).getAllByRole("menuitem")).toHaveLength(1);
    expect(within(menu).getByRole("menuitem", { name: "Delete branch…" })).toHaveFocus();
    expect(speech).toHaveAttribute("aria-current", "true");
    expect(script).not.toHaveAttribute("aria-current");

    fireEvent.click(within(menu).getByRole("menuitem", { name: "Delete branch…" }));
    const dialog = await screen.findByRole("dialog");
    expect(within(dialog).getByRole("heading", { name: "Delete this branch?" })).toBeInTheDocument();
    expect(dialog).toHaveTextContent(
      /This removes “script” from the saved search “report · Dec 27”\.\s*Other branches and all indexed documents stay\./,
    );
    expect(dialog).toHaveTextContent(/This cannot be undone\. No source documents or index entries are deleted\./);
    expect(within(dialog).getByRole("button", { name: "Delete branch" })).toBeInTheDocument();
    expect(mocks.deleteStage).not.toHaveBeenCalled();
    expect(mocks.deleteInvestigation).not.toHaveBeenCalled();

    fireEvent.click(within(dialog).getByRole("button", { name: "Cancel" }));
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    expect(mocks.deleteStage).not.toHaveBeenCalled();
    expect(treeButton("script")).toBeInTheDocument();
    expect(treeButton("speech")).toHaveAttribute("aria-current", "true");
  });

  it("uses plural-aware subtree confirmation copy and a scoped count button", async () => {
    await renderBase();
    rightClick(revealTreeRow("editor"));
    fireEvent.click(screen.getByRole("menuitem", { name: "Delete branch…" }));
    const dialog = await screen.findByRole("dialog");
    expect(
      within(dialog).getByRole("heading", { name: "Delete this branch and its children?" }),
    ).toBeInTheDocument();
    expect(dialog).toHaveTextContent(
      /This removes “editor”, its 2 nested branches, and all of their results from “report · Dec 27” \(3 branches total\)\.\s*Other branches and all indexed documents stay\./,
    );
    expect(dialog).toHaveTextContent(/This cannot be undone/);
    expect(within(dialog).getByRole("button", { name: "Delete 3 branches" })).toBeInTheDocument();
    expect(mocks.deleteStage).not.toHaveBeenCalled();
  });

  it("opens only Delete saved search… for active and inactive sidebar rows and names the whole tree in the dialog", async () => {
    await renderBase(makeBootstrap(baseInv, [summaryOf(baseInv), secondSummary]));
    const inactive = within(sidebar()).getByRole("button", { name: /^Second saved search/ });
    const event = rightClick(inactive);
    expect(event.defaultPrevented).toBe(true);
    const menu = screen.getByRole("menu", { name: "Saved search actions" });
    expect(within(menu).getAllByRole("menuitem")).toHaveLength(1);
    expect(within(menu).getByRole("menuitem", { name: "Delete saved search…" })).toHaveFocus();
    fireEvent.click(within(menu).getByRole("menuitem", { name: "Delete saved search…" }));
    const dialog = await screen.findByRole("dialog");
    expect(within(dialog).getByRole("heading", { name: "Delete this saved search?" })).toBeInTheDocument();
    expect(dialog).toHaveTextContent(
      /This removes the entire saved search “Second saved search” and all 3 branches in it from this computer\.\s*Indexed documents stay searchable\./,
    );
    expect(dialog).toHaveTextContent(/Your original files and index entries are not deleted\./);
    expect(within(dialog).getByRole("button", { name: "Delete saved search" })).toBeInTheDocument();
    expect(mocks.deleteInvestigation).not.toHaveBeenCalled();
    fireEvent.click(within(dialog).getByRole("button", { name: "Cancel" }));
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());

    const active = within(sidebar()).getByRole("button", { name: /^report · Dec 27/ });
    rightClick(active);
    expect(screen.getByRole("menu", { name: "Saved search actions" })).toBeInTheDocument();
    expect(screen.getByRole("menuitem", { name: "Delete saved search…" })).toBeInTheDocument();
    expect(screen.queryByRole("menuitem", { name: "Delete branch…" })).toBeNull();
    fireEvent.keyDown(screen.getByRole("menuitem"), { key: "Escape" });
    await waitFor(() => expectNoAppMenu());
    expect(treeButton("speech")).toHaveAttribute("aria-current", "true");
  });

  it("suppresses native menus without showing an app menu on non-editable surfaces, but keeps the native menu for text input", async () => {
    await renderBase();
    const allDocuments = screen.getByRole("button", { name: /All documents/ });
    const docLeaf = within(searchTree()).getByRole("button", { name: /briefing\.txt/ });
    const libraryRow = within(sidebar()).getByRole("button", { name: /^First Research\b/ });
    const resultText = document.querySelector(".result-headline") as HTMLElement;
    const toolbar = screen.getByRole("button", { name: "Copy citations" });
    const disabledControl = screen.getByRole("button", { name: /Undo edit/ });
    expect(disabledControl).toBeDisabled();

    for (const [label, target] of [
      ["All documents", allDocuments],
      ["tree document leaf", docLeaf],
      ["library row", libraryRow],
      ["result text", resultText],
      ["toolbar", toolbar],
      ["disabled control", disabledControl],
      ["blank app surface", document.querySelector(".center-column") as Element],
      ["body blank space", document.body],
    ] as const) {
      const event = rightClick(target);
      expect(event.defaultPrevented, label).toBe(true);
      expectNoAppMenu();
    }

    const input = screen.getByLabelText("Search query") as HTMLInputElement;
    const editorEvent = rightClick(input);
    expect(editorEvent.defaultPrevented).toBe(false);
    expectNoAppMenu();
  });

  it("opens from Shift+F10 and the Context Menu key, focuses the item, restores focus on Escape/Tab, and invokes from Enter", async () => {
    await renderBase();
    const script = revealTreeRow("script");
    script.focus();
    expect(script).toHaveFocus();

    fireEvent.keyDown(script, { key: "F10", shiftKey: true });
    let item = screen.getByRole("menuitem", { name: "Delete branch…" });
    expect(item).toHaveFocus();
    fireEvent.keyDown(item, { key: "ArrowDown" });
    fireEvent.keyDown(item, { key: "Home" });
    expect(item).toHaveFocus();
    fireEvent.keyDown(item, { key: "Escape" });
    await waitFor(() => expect(screen.queryByRole("menu")).toBeNull());
    await waitFor(() => expect(script).toHaveFocus());

    fireEvent.keyDown(script, { key: "ContextMenu" });
    item = await screen.findByRole("menuitem", { name: "Delete branch…" });
    expect(item).toHaveFocus();
    fireEvent.keyDown(item, { key: "Enter" });
    const dialog = await screen.findByRole("dialog");
    expect(within(dialog).getByRole("heading", { name: "Delete this branch?" })).toBeInTheDocument();
    expect(mocks.deleteStage).not.toHaveBeenCalled();
    fireEvent.click(within(dialog).getByRole("button", { name: "Cancel" }));
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());

    script.focus();
    fireEvent.keyDown(script, { key: "ContextMenu" });
    item = await screen.findByRole("menuitem", { name: "Delete branch…" });
    fireEvent.keyDown(item, { key: "Tab" });
    await waitFor(() => expect(screen.queryByRole("menu")).toBeNull());
    await waitFor(() => expect(script).toHaveFocus());
  });

  it("ignores right-clicks during search busy and dialog states, does not queue them, and keeps native editing in a dialog", async () => {
    await renderBase();
    const script = revealTreeRow("script");
    let resolveSearch!: (value: SearchRunResponse) => void;
    mocks.runSearch.mockReturnValue(
      new Promise<SearchRunResponse>((resolve) => {
        resolveSearch = resolve;
      }),
    );
    fireEvent.change(screen.getByLabelText("Search query"), { target: { value: "pending" } });
    fireEvent.click(document.querySelector(".search-submit") as HTMLElement);
    await waitFor(() => expect(mocks.runSearch).toHaveBeenCalledTimes(1));
    await waitFor(() => expect(script).toBeDisabled());

    const busyBranchEvent = rightClick(script);
    expect(busyBranchEvent.defaultPrevented).toBe(true);
    expectNoAppMenu();
    const busySavedEvent = rightClick(
      within(sidebar()).getByRole("button", { name: /^report · Dec 27/ }),
    );
    expect(busySavedEvent.defaultPrevented).toBe(true);
    expectNoAppMenu();

    await act(async () => {
      resolveSearch({
        investigation: baseInv,
        stageResult: resultFor("stage-speech"),
        activeStageId: "stage-speech",
        undoAvailable: false,
        notice: null,
      });
    });
    await waitFor(() => expect(screen.getByLabelText("Search query")).toHaveValue(""));
    expectNoAppMenu();
    expect(screen.queryByRole("dialog")).toBeNull();

    fireEvent.click(screen.getByRole("button", { name: "Add files or folders" }));
    const dialog = await screen.findByRole("dialog");
    const pathInput = within(dialog).getByLabelText(/Folder or document path/i);
    const nativeEvent = rightClick(pathInput);
    expect(nativeEvent.defaultPrevented).toBe(false);
    expectNoAppMenu();
    const blockedBranch = rightClick(script);
    expect(blockedBranch.defaultPrevented).toBe(true);
    expectNoAppMenu();

    fireEvent.click(within(dialog).getByRole("button", { name: "Close dialog" }));
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    rightClick(script);
    expect(screen.getByRole("menu", { name: "Branch actions" })).toBeInTheDocument();
  });

  it("keeps active results, selection, draft, and evidence state when an inactive leaf is deleted; only metadata and banner update", async () => {
    const updatedInv = makeInvestigation(
      "inv-1",
      "report · Dec 27",
      stages.filter((stage) => stage.id !== "stage-notes"),
      "stage-speech",
    );
    const updatedBootstrap = makeBootstrap(updatedInv, [summaryOf(updatedInv)]);
    const response: DeleteStageResponse = {
      investigation: updatedInv,
      stageResult: null,
      activeStageId: "stage-speech",
      activeChanged: false,
      deletedStageCount: 1,
    };
    mocks.deleteStage.mockResolvedValue(response);
    mocks.bootstrap
      .mockResolvedValueOnce(makeBootstrap())
      .mockResolvedValue(updatedBootstrap);
    mocks.getStageView.mockImplementation(async (stageId: string) => ({
      investigation: { ...baseInv, activeStageId: stageId },
      stageResult: resultFor(stageId),
      notice: stageId === "stage-speech" ? "Index rechecked. This saved search is current." : null,
    }));
    render(<App />);
    await screen.findByText("Index rechecked. This saved search is current.");

    const docLeaf = within(searchTree()).getByRole("button", { name: /briefing\.txt/ });
    fireEvent.click(docLeaf);
    expect(document.querySelector(".document-filter-bar")).not.toBeNull();
    const input = screen.getByLabelText("Search query");
    fireEvent.change(input, { target: { value: "draft survives" } });
    const headlineBefore = document.querySelector(".result-headline")?.textContent;

    rightClick(revealTreeRow("notes"));
    fireEvent.click(screen.getByRole("menuitem", { name: "Delete branch…" }));
    const dialog = await screen.findByRole("dialog");
    fireEvent.click(within(dialog).getByRole("button", { name: "Delete branch" }));
    await waitFor(() => expect(mocks.deleteStage).toHaveBeenCalledWith("stage-notes"));

    await screen.findByText(
      "Deleted “notes” from “report · Dec 27”. Other branches and indexed documents stay.",
    );
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(screen.queryByText("Index rechecked. This saved search is current.")).toBeNull();
    expect(treeButton("speech")).toHaveAttribute("aria-current", "true");
    expect(() => treeButton("notes")).toThrow();
    expect(screen.getByLabelText("Search query")).toHaveValue("draft survives");
    expect(document.querySelector(".document-filter-bar")).not.toBeNull();
    expect(document.querySelector(".result-headline")?.textContent).toBe(headlineBefore);
    expect(document.querySelector(".result-headline")?.textContent).toBe(
      "1 document · 1 match on 1 location",
    );
    expect(mocks.getStageView).toHaveBeenCalledTimes(1);
    expect(mocks.bootstrap).toHaveBeenCalledTimes(2);
    await waitFor(() => expect(within(sidebar()).getByText(/6 searches/)).toBeInTheDocument());
  });

  it("keeps All documents selected with its draft and refreshed sidebar when a root-selected leaf is deleted", async () => {
    const rootInv = makeInvestigation("inv-1", "report · Dec 27", stages, null, {
      undoAvailable: true,
    });
    const updatedInv = makeInvestigation(
      "inv-1",
      "report · Dec 27",
      stages.filter((stage) => stage.id !== "stage-appendix"),
      null,
    );
    const response: DeleteStageResponse = {
      investigation: updatedInv,
      stageResult: null,
      activeStageId: null,
      activeChanged: false,
      deletedStageCount: 1,
    };
    mocks.deleteStage.mockResolvedValue(response);
    mocks.bootstrap
      .mockResolvedValueOnce(makeBootstrap(rootInv, [summaryOf(rootInv)]))
      .mockResolvedValue(makeBootstrap(updatedInv, [summaryOf(updatedInv)]));

    render(<App />);
    const root = await screen.findByRole("button", { name: /All documents/ });
    expect(root).toHaveAttribute("aria-current", "true");
    expect(document.querySelector(".tree-step.is-current")).toBeNull();
    expect(
      screen.getByRole("heading", { level: 2, name: "All 9 searchable documents" }),
    ).toBeInTheDocument();
    expect(screen.getByRole("button", { name: /Undo last change/ })).toBeInTheDocument();
    expect(within(sidebar()).getByText(/7 searches/)).toBeInTheDocument();
    // Root-selected first open (plan §5) shows top-level searches only, so the
    // nested branch is collapsed until its disclosure is opened.
    expect(treeButton("report")).toBeInTheDocument();
    expect(treeButton("appendix")).toBeInTheDocument();
    expect(() => treeButton("speech")).toThrow();
    const input = screen.getByLabelText("Search query");
    fireEvent.change(input, { target: { value: "root draft survives" } });

    rightClick(treeButton("appendix"));
    fireEvent.click(screen.getByRole("menuitem", { name: "Delete branch…" }));
    const dialog = await screen.findByRole("dialog");
    expect(dialog).toHaveTextContent(
      /This removes “appendix” from the saved search “report · Dec 27”\.\s*Other branches and all indexed documents stay\./,
    );
    fireEvent.click(within(dialog).getByRole("button", { name: "Delete branch" }));
    await waitFor(() => expect(mocks.deleteStage).toHaveBeenCalledWith("stage-appendix"));
    await screen.findByText(
      "Deleted “appendix” from “report · Dec 27”. Other branches and indexed documents stay.",
    );

    expect(screen.queryByRole("dialog")).toBeNull();
    expect(root).toHaveAttribute("aria-current", "true");
    expect(document.querySelector(".tree-step.is-current")).toBeNull();
    expect(document.querySelector('.tree-step[aria-current="true"]')).toBeNull();
    expect(treeButton("report")).toBeInTheDocument();
    expect(() => treeButton("appendix")).toThrow();
    // The surviving nested subtree was never deleted: opening the report
    // disclosure reveals it again without changing the root selection.
    expect(revealTreeRow("speech")).toBeInTheDocument();
    expect(root).toHaveAttribute("aria-current", "true");
    expect(screen.getByLabelText("Search query")).toHaveValue("root draft survives");
    expect(
      screen.getByRole("heading", { level: 2, name: "All 9 searchable documents" }),
    ).toBeInTheDocument();
    expect(document.querySelector(".result-headline")).toBeNull();
    expect(screen.queryByText("This search could not be loaded. Select it again to retry.")).toBeNull();
    expect(screen.queryByRole("button", { name: /Undo last change/ })).toBeNull();
    await waitFor(() => expect(within(sidebar()).getByText(/6 searches/)).toBeInTheDocument());
    expect(mocks.getStageView).not.toHaveBeenCalled();
    expect(mocks.bootstrap).toHaveBeenCalledTimes(2);
  });

  it("applies an active-changed branch replacement from the delete response without reloading", async () => {
    const activeScriptInv = makeInvestigation("inv-1", "report · Dec 27", stages, "stage-script");
    const updatedInv = makeInvestigation(
      "inv-1",
      "report · Dec 27",
      stages.filter((stage) => stage.id !== "stage-script"),
      "stage-editor",
    );
    const replacementResult = resultFor("stage-editor");
    const response: DeleteStageResponse = {
      investigation: updatedInv,
      stageResult: replacementResult,
      activeStageId: "stage-editor",
      activeChanged: true,
      deletedStageCount: 1,
    };
    mocks.deleteStage.mockResolvedValue(response);
    mocks.bootstrap
      .mockResolvedValueOnce(makeBootstrap(activeScriptInv))
      .mockResolvedValue(makeBootstrap(updatedInv, [summaryOf(updatedInv)]));
    mocks.getStageView.mockImplementation(async (stageId: string) => ({
      investigation: { ...activeScriptInv, activeStageId: stageId },
      stageResult: resultFor(stageId),
      notice: stageId === "stage-script" ? "Old stale banner." : null,
    }));

    render(<App />);
    await screen.findByText("Old stale banner.");
    expect(treeButton("script")).toHaveAttribute("aria-current", "true");
    expect(document.querySelector(".stage-query")?.textContent).toBe("script");
    const docLeaf = within(searchTree()).getByRole("button", { name: /briefing\.txt/ });
    fireEvent.click(docLeaf);
    expect(document.querySelector(".document-filter-bar")).not.toBeNull();
    fireEvent.change(screen.getByLabelText("Search query"), { target: { value: "old draft" } });

    rightClick(treeButton("script"));
    fireEvent.click(screen.getByRole("menuitem", { name: "Delete branch…" }));
    const dialog = await screen.findByRole("dialog");
    fireEvent.click(within(dialog).getByRole("button", { name: "Delete branch" }));
    await waitFor(() => expect(mocks.deleteStage).toHaveBeenCalledWith("stage-script"));
    await screen.findByText(
      "Deleted “script” from “report · Dec 27”. Other branches and indexed documents stay.",
    );

    expect(screen.queryByRole("dialog")).toBeNull();
    expect(screen.queryByText("Old stale banner.")).toBeNull();
    expect(document.querySelector(".document-filter-bar")).toBeNull();
    expect(treeButton("editor")).toHaveAttribute("aria-current", "true");
    expect(() => treeButton("script")).toThrow();
    expect(document.querySelector(".stage-query")?.textContent).toBe("editor");
    expect(document.querySelector(".result-headline")?.textContent).toBe(
      "1 document · 1 match on 1 location",
    );
    expect(screen.getByLabelText("Search query")).toHaveValue("");
    expect(screen.queryByText("Loading search…")).toBeNull();
    expect(mocks.getStageView).toHaveBeenCalledTimes(1);
    expect(mocks.getStageView).toHaveBeenCalledWith("stage-script");
    expect(mocks.bootstrap).toHaveBeenCalledTimes(2);
  });

  it("clears to the same library home and refreshes only when the last branch removes the saved search", async () => {
    const homeBootstrap = makeBootstrap(null, []);
    const response: DeleteStageResponse = {
      investigation: null,
      stageResult: null,
      activeStageId: null,
      activeChanged: true,
      deletedStageCount: 1,
    };
    mocks.deleteStage.mockResolvedValue(response);
    mocks.bootstrap
      .mockResolvedValueOnce(makeBootstrap(onlyInv, [summaryOf(onlyInv)]))
      .mockResolvedValue(homeBootstrap);
    mocks.getStageView.mockImplementation(async (stageId: string) => ({
      investigation: { ...onlyInv, activeStageId: stageId },
      stageResult: resultFor(stageId),
      notice: null,
    }));

    render(<App />);
    await waitFor(() => expect(treeButton("only")).toBeInTheDocument());
    fireEvent.change(screen.getByLabelText("Search query"), { target: { value: "old draft" } });
    rightClick(treeButton("only"));
    fireEvent.click(screen.getByRole("menuitem", { name: "Delete branch…" }));
    const dialog = await screen.findByRole("dialog");
    expect(within(dialog).getByRole("heading", { name: "Delete this branch?" })).toBeInTheDocument();
    fireEvent.click(within(dialog).getByRole("button", { name: "Delete branch" }));
    await waitFor(() => expect(mocks.deleteStage).toHaveBeenCalledWith("stage-only"));

    expect(await screen.findByText("Find your first clue.")).toBeInTheDocument();
    await screen.findByText(
      "Deleted the last branch “only” and removed the saved search “Only search”. Indexed documents stay searchable.",
    );
    expect(screen.queryAllByTestId("tree-step")).toHaveLength(0);
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(screen.getByLabelText("Search query")).toHaveValue("");
    expect(within(sidebar()).getByRole("button", { name: /^First Research\b/ })).toHaveAttribute(
      "aria-current",
      "page",
    );
    expect(mocks.getStageView).toHaveBeenCalledTimes(1);
    expect(mocks.bootstrap).toHaveBeenCalledTimes(3);
  });

  it("does not optimistically remove a branch on error; it closes, toasts, and resyncs from bootstrap", async () => {
    const resyncedInv = makeInvestigation(
      "inv-1",
      "report · Dec 27",
      stages.filter((stage) => stage.id !== "stage-script"),
      "stage-speech",
    );
    let backendInv = baseInv;
    let resolveBootstrap!: (value: Bootstrap) => void;
    const pendingBootstrap = new Promise<Bootstrap>((resolve) => {
      resolveBootstrap = resolve;
    });
    mocks.deleteStage.mockRejectedValue("The requested item could not be found.");
    mocks.bootstrap
      .mockResolvedValueOnce(makeBootstrap())
      .mockReturnValueOnce(pendingBootstrap);
    mocks.getStageView.mockImplementation(async (stageId: string) => {
      const stage = backendInv.stages.find((candidate) => candidate.id === stageId);
      if (!stage) throw new Error("missing stage");
      return {
        investigation: { ...backendInv, activeStageId: stageId },
        stageResult: resultForStage(stage),
        notice: null,
      };
    });

    render(<App />);
    await screen.findAllByTestId("tree-step");
    const script = revealTreeRow("script");
    rightClick(script);
    fireEvent.click(screen.getByRole("menuitem", { name: "Delete branch…" }));
    fireEvent.click(within(await screen.findByRole("dialog")).getByRole("button", { name: "Delete branch" }));
    await waitFor(() => expect(mocks.deleteStage).toHaveBeenCalledWith("stage-script"));
    expect(await screen.findByText("The requested item could not be found.")).toBeInTheDocument();
    await waitFor(() => expect(mocks.bootstrap).toHaveBeenCalledTimes(2));
    // The refresh is still pending: the row must remain because no local state
    // was edited optimistically when the mutation failed.
    expect(script).toBeInTheDocument();
    expect(screen.queryByRole("dialog")).toBeNull();

    backendInv = resyncedInv;
    await act(async () => {
      resolveBootstrap(makeBootstrap(resyncedInv, [summaryOf(resyncedInv)]));
    });
    await waitFor(() => expect(() => treeButton("script")).toThrow());
    expect(treeButton("speech")).toHaveAttribute("aria-current", "true");
    expect(screen.queryByText(/Deleted “script”/)).toBeNull();
    expect(mocks.bootstrap).toHaveBeenCalledTimes(2);
  });

  it("deletes an inactive saved search by refreshing only the sidebar and leaving the active workspace untouched", async () => {
    const initial = makeBootstrap(baseInv, [summaryOf(baseInv), secondSummary]);
    const updated = makeBootstrap(baseInv, [summaryOf(baseInv)]);
    const response: DeleteInvestigationResponse = {
      activeInvestigation: null,
      stageResult: null,
      activeStageId: null,
      activeChanged: false,
    };
    mocks.deleteInvestigation.mockResolvedValue(response);
    mocks.bootstrap.mockResolvedValueOnce(initial).mockResolvedValue(updated);
    mocks.getStageView.mockImplementation(async (stageId: string) => ({
      investigation: { ...baseInv, activeStageId: stageId },
      stageResult: resultFor(stageId),
      notice: stageId === "stage-speech" ? "Keep this banner." : null,
    }));

    render(<App />);
    await screen.findByText("Keep this banner.");
    fireEvent.change(screen.getByLabelText("Search query"), { target: { value: "keep draft" } });
    fireEvent.click(within(searchTree()).getByRole("button", { name: /briefing\.txt/ }));
    expect(document.querySelector(".document-filter-bar")).not.toBeNull();

    rightClick(within(sidebar()).getByRole("button", { name: /^Second saved search/ }));
    fireEvent.click(screen.getByRole("menuitem", { name: "Delete saved search…" }));
    const dialog = await screen.findByRole("dialog");
    expect(dialog).toHaveTextContent(/all 3 branches in it/);
    fireEvent.click(within(dialog).getByRole("button", { name: "Delete saved search" }));
    await waitFor(() => expect(mocks.deleteInvestigation).toHaveBeenCalledWith("inv-2"));
    await screen.findByText(
      "Deleted saved search “Second saved search”. Indexed documents are still searchable.",
    );

    expect(screen.queryByRole("dialog")).toBeNull();
    expect(screen.queryByRole("button", { name: /^Second saved search/ })).toBeNull();
    expect(within(sidebar()).getByRole("button", { name: /^report · Dec 27/ })).toHaveAttribute(
      "aria-current",
      "page",
    );
    expect(screen.getByRole("heading", { level: 1, name: "report · Dec 27" })).toBeInTheDocument();
    expect(treeButton("speech")).toHaveAttribute("aria-current", "true");
    expect(document.querySelector(".stage-query")?.textContent).toBe("speech");
    expect(screen.getByText("Keep this banner.")).toBeInTheDocument();
    expect(screen.getByLabelText("Search query")).toHaveValue("keep draft");
    expect(document.querySelector(".document-filter-bar")).not.toBeNull();
    expect(mocks.getStageView).toHaveBeenCalledTimes(1);
    expect(mocks.bootstrap).toHaveBeenCalledTimes(2);
    expect(mocks.deleteStage).not.toHaveBeenCalled();
  });

  it("applies an active saved-search replacement directly from the header trash flow and preserves its stored branch and undo", async () => {
    const initial = makeBootstrap(baseInv, [summaryOf(baseInv), summaryOf(fallbackInv)]);
    const response: DeleteInvestigationResponse = {
      activeInvestigation: fallbackInv,
      stageResult: resultFor("stage-fallback-child"),
      activeStageId: "stage-fallback-child",
      activeChanged: true,
    };
    mocks.deleteInvestigation.mockResolvedValue(response);
    mocks.bootstrap
      .mockResolvedValueOnce(initial)
      .mockResolvedValue(makeBootstrap(fallbackInv, [summaryOf(fallbackInv)]));

    render(<App />);
    await screen.findAllByTestId("tree-step");
    fireEvent.change(screen.getByLabelText("Search query"), { target: { value: "old draft" } });
    const trash = screen.getByRole("button", { name: "Delete saved search" });
    expect(trash).toHaveAttribute("title", "Delete saved search");
    fireEvent.click(trash);
    const dialog = await screen.findByRole("dialog");
    expect(within(dialog).getByRole("heading", { name: "Delete this saved search?" })).toBeInTheDocument();
    expect(dialog).toHaveTextContent(
      /This removes the entire saved search “report · Dec 27” and all 7 branches in it from this computer\.\s*Indexed documents stay searchable\./,
    );
    fireEvent.click(within(dialog).getByRole("button", { name: "Delete saved search" }));
    await waitFor(() => expect(mocks.deleteInvestigation).toHaveBeenCalledWith("inv-1"));
    await screen.findByText(
      "Deleted saved search “report · Dec 27”. Indexed documents are still searchable.",
    );

    expect(screen.getByRole("heading", { level: 1, name: "Fallback search" })).toBeInTheDocument();
    expect(treeButton("fallback child")).toHaveAttribute("aria-current", "true");
    expect(document.querySelector(".stage-query")?.textContent).toBe("fallback child");
    expect(document.querySelector(".result-headline")?.textContent).toBe(
      "1 document · 1 match on 1 location",
    );
    expect(screen.getByLabelText("Search query")).toHaveValue("");
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(screen.getByRole("button", { name: /Undo edit/ })).toBeEnabled();
    expect(mocks.getStageView).toHaveBeenCalledTimes(1);
    expect(mocks.bootstrap).toHaveBeenCalledTimes(2);
    expect(mocks.deleteStage).not.toHaveBeenCalled();
  });

  it("returns to the same library home when deleting the active saved search leaves no replacement, using the sidebar menu flow", async () => {
    const initial = makeBootstrap(baseInv, [summaryOf(baseInv)]);
    const homeBootstrap = makeBootstrap(null, []);
    const response: DeleteInvestigationResponse = {
      activeInvestigation: null,
      stageResult: null,
      activeStageId: null,
      activeChanged: true,
    };
    mocks.deleteInvestigation.mockResolvedValue(response);
    mocks.bootstrap
      .mockResolvedValueOnce(initial)
      .mockResolvedValue(homeBootstrap);

    render(<App />);
    await screen.findAllByTestId("tree-step");
    fireEvent.change(screen.getByLabelText("Search query"), { target: { value: "old draft" } });
    rightClick(within(sidebar()).getByRole("button", { name: /^report · Dec 27/ }));
    fireEvent.click(screen.getByRole("menuitem", { name: "Delete saved search…" }));
    const dialog = await screen.findByRole("dialog");
    fireEvent.click(within(dialog).getByRole("button", { name: "Delete saved search" }));
    await waitFor(() => expect(mocks.deleteInvestigation).toHaveBeenCalledWith("inv-1"));

    expect(await screen.findByText("Find your first clue.")).toBeInTheDocument();
    await screen.findByText(
      "Deleted saved search “report · Dec 27”. Indexed documents are still searchable.",
    );
    expect(screen.queryAllByTestId("tree-step")).toHaveLength(0);
    expect(screen.getByLabelText("Search query")).toHaveValue("");
    expect(within(sidebar()).getByRole("button", { name: /^First Research\b/ })).toHaveAttribute(
      "aria-current",
      "page",
    );
    expect(mocks.getStageView).toHaveBeenCalledTimes(1);
    expect(mocks.bootstrap).toHaveBeenCalledTimes(3);
    expect(mocks.deleteStage).not.toHaveBeenCalled();
  });
});
