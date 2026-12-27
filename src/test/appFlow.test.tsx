import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type {
  AddSourcesResponse,
  Bootstrap,
  InvestigationDetail,
  LibraryDetail,
  StageResult,
} from "../types";

const mocks = vi.hoisted(() => ({
  bootstrap: vi.fn(),
  previewSources: vi.fn(),
  addSources: vi.fn(),
  startIndex: vi.fn(),
  getStageView: vi.fn(),
  newInvestigationDraft: vi.fn(),
  runSearch: vi.fn(),
  activateLibrary: vi.fn(),
}));

vi.mock("../api", () => ({
  api: {
    bootstrap: mocks.bootstrap,
    previewSources: mocks.previewSources,
    addSources: mocks.addSources,
    startIndex: mocks.startIndex,
    getStageView: mocks.getStageView,
    newInvestigationDraft: mocks.newInvestigationDraft,
    runSearch: mocks.runSearch,
    renameLibrary: vi.fn(),
    deleteLibrary: vi.fn(),
    activateLibrary: mocks.activateLibrary,
    removeSource: vi.fn(),
    relinkSource: vi.fn(),
    listNonSearchable: vi.fn().mockResolvedValue([]),
    pauseIndex: vi.fn(),
    cancelIndex: vi.fn(),
    getIndexStatus: vi.fn(),
    openInvestigation: vi.fn(),
    getInvestigation: vi.fn(),
    setActiveStage: vi.fn(),
    renameInvestigation: vi.fn(),
    deleteInvestigation: vi.fn(),
    undoLastAction: vi.fn(),
    getBlockPreview: vi.fn(),
    openOriginal: vi.fn(),
    openPdfPage: vi.fn(),
    copyStageDocuments: vi.fn(),
    exportStage: vi.fn(),
    citationsForStage: vi.fn(),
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
import { pickFolder } from "../api";

const coverage = {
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
  indexRevision: 0,
  sourceCount: 1,
  lastIndexedAt: null,
  coverage: { ...coverage, searchable: 0, pending: 3, totalDocuments: 3, totalLocations: 0 },
};

const libraryDetail: LibraryDetail = {
  library,
  sources: [],
  coverage: library.coverage,
};

function emptyBootstrap(): Bootstrap {
  return {
    appVersion: "0.1.1",
    dataDir: "C:\\Temp\\ClueDocs",
    pdfiumAvailable: true,
    pdfiumMessage: "",
    libraries: [],
    investigations: [],
    activeLibrary: null,
    activeInvestigation: null,
    indexStatus: { running: false, libraryId: null, lastProgress: null },
  };
}

function addResult(): AddSourcesResponse {
  return {
    library: { ...library, indexRevision: 0 },
    addedSources: [
      {
        id: "source-1",
        libraryId: "lib-1",
        kind: "folder",
        path: "C:\\Docs\\First Research",
        displayName: "First Research",
        includeSubfolders: true,
        isNetwork: false,
        lastStatus: "available",
        lastCheckedAt: null,
        lastError: null,
        createdAt: "2026-12-27T00:00:00.000Z",
      },
    ],
    skipped: [],
    totalAddedDocuments: 3,
    needsIndexing: true,
  };
}

const stageRecord = (
  id: string,
  position: number,
  query: string,
  matched: number,
  parentStageId: string | null,
) => ({
  id,
  investigationId: "inv-1",
  position,
  query,
  mode: "exact" as const,
  matchCase: false,
  scopeKind: parentStageId ? ("documents" as const) : ("library" as const),
  parentStageId,
  scopeDocumentCount: parentStageId ? 2 : 9,
  timestamp: "2026-12-27T00:00:00.000Z",
  matchedDocumentCount: matched,
  matchedLocationCount: matched,
  totalOccurrences: matched,
  removedDocumentCount: 0,
  formatBreakdown: [],
  libraryIndexRevision: 1,
});

function treeInvestigation(): InvestigationDetail {
  return {
    id: "inv-1",
    libraryId: "lib-1",
    libraryName: "First Research",
    name: "Campaign wording",
    stages: [
      stageRecord("stage-speech", 1, "speech", 2, null),
      stageRecord("stage-post", 2, "post", 1, "stage-speech"),
    ],
    activeStageId: "stage-post",
    undoAvailable: false,
    refreshNote: null,
    createdAt: "2026-12-27T00:00:00.000Z",
    updatedAt: "2026-12-27T00:00:00.000Z",
  };
}

function stageResult(id: string, query: string): StageResult {
  return {
    stageId: id,
    investigationId: "inv-1",
    query,
    mode: "exact",
    matchCase: false,
    scopeKind: "documents",
    scopeDocumentCount: 2,
    matchedDocumentCount: 1,
    matchedLocationCount: 1,
    totalOccurrences: 1,
    removedDocumentCount: 1,
    formatBreakdown: [],
    groups: [],
  };
}

describe("App flows", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("adds the first library straight from the native folder picker and starts indexing", async () => {
    const first = emptyBootstrap();
    const after: Bootstrap = {
      ...emptyBootstrap(),
      libraries: [library],
      activeLibrary: libraryDetail,
    };
    mocks.bootstrap.mockResolvedValueOnce(first).mockResolvedValue(after);
    vi.mocked(pickFolder).mockResolvedValue("C:\\Docs\\First Research");
    mocks.addSources.mockResolvedValue(addResult());
    mocks.startIndex.mockResolvedValue({ libraryId: "lib-1", started: true });

    render(<App />);
    expect(
      await screen.findByRole("heading", { name: "Add your first sources" }),
    ).toBeInTheDocument();

    // Before opening the modal, exactly one inline AddSourcesCard is live.
    expect(screen.getAllByLabelText(/Folder or document path/i)).toHaveLength(1);
    const sidebar = screen.getByRole("complementary", { name: "ClueDocs navigation" });
    fireEvent.click(within(sidebar).getByRole("button", { name: "Add source" }));

    const dialog = await screen.findByRole("dialog");
    // The inline editor unmounts while the modal owns the only live card.
    expect(screen.getAllByLabelText(/Folder or document path/i)).toHaveLength(1);
    expect(dialog.contains(screen.getByLabelText(/Folder or document path/i))).toBe(true);

    await act(async () => {
      fireEvent.click(within(dialog).getByRole("button", { name: /Choose folder/ }));
    });

    await waitFor(() => expect(mocks.addSources).toHaveBeenCalledTimes(1));
    expect(mocks.addSources).toHaveBeenCalledWith({
      libraryId: null,
      libraryName: null,
      paths: ["C:\\Docs\\First Research"],
      includeSubfolders: true,
    });
    await waitFor(() => expect(mocks.bootstrap).toHaveBeenCalledTimes(2));
    await waitFor(() => expect(mocks.startIndex).toHaveBeenCalledWith("lib-1"));
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    expect(
      await screen.findByRole("heading", { level: 1, name: "First Research" }),
    ).toBeInTheDocument();
  });

  it("New search opens a fresh workspace while the previous search stays nested in its library", async () => {
    const inv = treeInvestigation();
    const bootstrap: Bootstrap = {
      ...emptyBootstrap(),
      libraries: [{ ...library, coverage }],
      investigations: [
        {
          id: inv.id,
          libraryId: inv.libraryId,
          libraryName: inv.libraryName,
          name: inv.name,
          searchCount: inv.stages.length,
          createdAt: inv.createdAt,
          updatedAt: inv.updatedAt,
        },
      ],
      activeLibrary: { ...libraryDetail, coverage },
      activeInvestigation: inv,
    };
    mocks.bootstrap.mockResolvedValue(bootstrap);
    mocks.getStageView.mockResolvedValue({
      investigation: inv,
      stageResult: stageResult("stage-post", "post"),
      notice: null,
    });
    mocks.newInvestigationDraft.mockResolvedValue(undefined);

    render(<App />);
    expect(await screen.findByRole("button", { name: /speech/ })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: /post/ })).toBeInTheDocument();

    const sidebar = screen.getByRole("complementary", { name: "ClueDocs navigation" });
    fireEvent.click(within(sidebar).getByRole("button", { name: "New search" }));

    await waitFor(() => expect(mocks.newInvestigationDraft).toHaveBeenCalledTimes(1));
    // The old saved search is still listed and the fresh workspace is ready.
    expect(
      within(sidebar).getByRole("button", { name: /Campaign wording/ }),
    ).toBeInTheDocument();
    expect(
      await screen.findByText("New search", { selector: ".library-home-intro .eyebrow" }),
    ).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /speech/ })).toBeNull();
  });

  it("opens library home without drafting when the active library is clicked; only New search drafts", async () => {
    const inv = treeInvestigation();
    const summary = {
      id: inv.id,
      libraryId: inv.libraryId,
      libraryName: inv.libraryName,
      name: inv.name,
      searchCount: inv.stages.length,
      createdAt: inv.createdAt,
      updatedAt: inv.updatedAt,
    };
    const withSearch: Bootstrap = {
      ...emptyBootstrap(),
      libraries: [{ ...library, coverage }],
      investigations: [summary],
      activeLibrary: { ...libraryDetail, coverage },
      activeInvestigation: inv,
    };
    const libraryHome: Bootstrap = {
      ...withSearch,
      activeInvestigation: null,
    };
    mocks.bootstrap.mockResolvedValueOnce(withSearch).mockResolvedValue(libraryHome);
    mocks.getStageView.mockResolvedValue({
      investigation: inv,
      stageResult: stageResult("stage-post", "post"),
      notice: null,
    });
    mocks.activateLibrary.mockResolvedValue(undefined);
    mocks.newInvestigationDraft.mockResolvedValue(undefined);

    render(<App />);
    expect(await screen.findByRole("button", { name: /speech/ })).toBeInTheDocument();
    const sidebar = screen.getByRole("complementary", { name: "ClueDocs navigation" });
    const activeLibraryRow = within(sidebar).getByRole("button", { name: /^First Research\b/ });
    expect(activeLibraryRow).not.toHaveAttribute("aria-current");
    expect(activeLibraryRow).toHaveClass("is-context");
    expect(within(sidebar).getByRole("button", { name: /Campaign wording/ })).toHaveAttribute(
      "aria-current",
      "page",
    );

    // Re-selecting the already-active library is still a library activation,
    // never a request for a fresh draft.
    fireEvent.click(activeLibraryRow);

    await waitFor(() => expect(mocks.activateLibrary).toHaveBeenCalledTimes(1));
    expect(mocks.activateLibrary).toHaveBeenCalledWith("lib-1");
    expect(mocks.newInvestigationDraft).not.toHaveBeenCalled();
    expect(
      await screen.findByText("New search", { selector: ".library-home-intro .eyebrow" }),
    ).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /speech/ })).toBeNull();
    expect(activeLibraryRow).toHaveAttribute("aria-current", "page");
    // The old saved search remains listed in its library and is no longer the current page.
    const savedSearchRow = within(sidebar).getByRole("button", { name: /^Campaign wording/ });
    expect(savedSearchRow).toBeInTheDocument();
    expect(savedSearchRow).not.toHaveAttribute("aria-current");

    fireEvent.click(within(sidebar).getByRole("button", { name: "New search" }));
    await waitFor(() => expect(mocks.newInvestigationDraft).toHaveBeenCalledTimes(1));
    expect(mocks.activateLibrary).toHaveBeenCalledTimes(1);
  });

  it("wires the compact composer to the selected stage and runs Search entire library globally", async () => {
    const inv = treeInvestigation();
    const bootstrap: Bootstrap = {
      ...emptyBootstrap(),
      libraries: [{ ...library, coverage }],
      investigations: [
        {
          id: inv.id,
          libraryId: inv.libraryId,
          libraryName: inv.libraryName,
          name: inv.name,
          searchCount: inv.stages.length,
          createdAt: inv.createdAt,
          updatedAt: inv.updatedAt,
        },
      ],
      activeLibrary: { ...libraryDetail, coverage },
      activeInvestigation: inv,
    };
    const globalStage = stageRecord("stage-global", 3, "letter", 1, null);
    const invAfterGlobal: InvestigationDetail = {
      ...inv,
      stages: [...inv.stages, globalStage],
      activeStageId: globalStage.id,
      undoAvailable: true,
    };
    mocks.bootstrap.mockResolvedValue(bootstrap);
    mocks.getStageView.mockResolvedValue({
      investigation: inv,
      stageResult: stageResult("stage-post", "post"),
      notice: null,
    });
    mocks.runSearch.mockResolvedValue({
      investigation: invAfterGlobal,
      stageResult: {
        ...stageResult("stage-global", "letter"),
        scopeKind: "library",
        scopeDocumentCount: 9,
      },
      activeStageId: globalStage.id,
      undoAvailable: true,
      notice: null,
    });

    render(<App />);
    const scopeTrigger = await screen.findByRole("button", {
      name: "Inside 1 document",
    });
    expect(scopeTrigger).toHaveAttribute("aria-expanded", "false");
    expect(
      screen.getByRole("button", { name: "Find within this 1 document" }),
    ).toBeDisabled();

    fireEvent.click(scopeTrigger);
    const scopeMenu = await screen.findByRole("dialog", {
      name: "Search scope",
    });
    expect(
      within(scopeMenu).getByText("Matched by “post”"),
    ).toBeInTheDocument();
    expect(
      within(scopeMenu).getByText("All 9 searchable documents"),
    ).toBeInTheDocument();
    const globalButton = within(scopeMenu).getByRole("button", {
      name: /Search entire library/,
    });
    expect(globalButton).toBeDisabled();

    const input = screen.getByLabelText("Search query");
    fireEvent.change(input, { target: { value: "letter" } });
    expect(globalButton).toBeEnabled();
    expect(
      screen.getByRole("button", { name: "Find within this 1 document" }),
    ).toBeEnabled();
    fireEvent.click(globalButton);

    await waitFor(() => expect(mocks.runSearch).toHaveBeenCalledTimes(1));
    expect(mocks.runSearch).toHaveBeenCalledWith({
      investigationId: "inv-1",
      libraryId: "lib-1",
      query: "letter",
      mode: "exact",
      matchCase: false,
      target: { type: "global" },
    });
    expect(
      await screen.findByRole("button", { name: "Inside 1 document" }),
    ).toBeInTheDocument();
    expect(input).toHaveValue("");
  });

  it("keeps the library-home composer in global scope and submits through its existing path", async () => {
    const bootstrap: Bootstrap = {
      ...emptyBootstrap(),
      libraries: [{ ...library, coverage }],
      activeLibrary: { ...libraryDetail, coverage },
      activeInvestigation: null,
    };
    mocks.bootstrap.mockResolvedValue(bootstrap);
    mocks.runSearch.mockResolvedValue({
      investigation: treeInvestigation(),
      stageResult: stageResult("stage-speech", "speech"),
      activeStageId: "stage-speech",
      undoAvailable: false,
      notice: null,
    });

    render(<App />);
    expect(await screen.findByText("All 9 documents")).toBeInTheDocument();
    expect(
      screen.queryByRole("button", { name: /All 9 documents/ }),
    ).not.toBeInTheDocument();
    const input = screen.getByLabelText("Search query");
    const submit = screen.getByRole("button", {
      name: "Find in all indexed documents",
    });
    expect(submit).toBeDisabled();
    fireEvent.change(input, { target: { value: "speech" } });
    expect(submit).toBeEnabled();
    fireEvent.keyDown(input, { key: "Enter", code: "Enter" });

    await waitFor(() => expect(mocks.runSearch).toHaveBeenCalledTimes(1));
    expect(mocks.runSearch).toHaveBeenCalledWith({
      investigationId: null,
      libraryId: "lib-1",
      query: "speech",
      mode: "exact",
      matchCase: false,
      target: { type: "global" },
    });
    expect(
      await screen.findByRole("button", { name: "Inside 2 documents" }),
    ).toBeInTheDocument();
  });
});
