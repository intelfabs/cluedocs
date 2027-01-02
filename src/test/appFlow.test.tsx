import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type {
  AddSourcesResponse,
  Bootstrap,
  InvestigationDetail,
  LibraryDetail,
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
  activateLibrary: vi.fn(),
  activateAllLibraries: vi.fn(),
  getCombinedOverview: vi.fn(),
  getBlockPreview: vi.fn(),
  deleteStage: vi.fn(),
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
    activateAllLibraries: vi.fn(),
    getCombinedOverview: vi.fn(),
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
    deleteStage: mocks.deleteStage,
    undoLastAction: vi.fn(),
    getBlockPreview: mocks.getBlockPreview,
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
import { api, pickFolder } from "../api";
import { clearSessionTreeViewStores } from "../treeViewState";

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
    activeScope: { kind: "empty" },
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
    ownerKind: "library",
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
    window.localStorage.clear();
  });

  it("adds the first library straight from the native folder picker and starts indexing", async () => {
    const first = emptyBootstrap();
    const after: Bootstrap = {
      ...emptyBootstrap(),
      libraries: [library],
      activeScope: { kind: "library", library_id: "lib-1" },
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
    fireEvent.click(within(sidebar).getByRole("button", { name: "New library" }));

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
          ownerKind: "library" as const,
          name: inv.name,
          searchCount: inv.stages.length,
          createdAt: inv.createdAt,
          updatedAt: inv.updatedAt,
        },
      ],
      activeScope: { kind: "library", library_id: "lib-1" },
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
      ownerKind: "library" as const,
      name: inv.name,
      searchCount: inv.stages.length,
      createdAt: inv.createdAt,
      updatedAt: inv.updatedAt,
    };
    const withSearch: Bootstrap = {
      ...emptyBootstrap(),
      libraries: [{ ...library, coverage }],
      investigations: [summary],
      activeScope: { kind: "library", library_id: "lib-1" },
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
          ownerKind: "library" as const,
          name: inv.name,
          searchCount: inv.stages.length,
          createdAt: inv.createdAt,
          updatedAt: inv.updatedAt,
        },
      ],
      activeScope: { kind: "library", library_id: "lib-1" },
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
      ownerKind: "library",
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
      activeScope: { kind: "library", library_id: "lib-1" },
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
      ownerKind: "library",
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

  it("opens independent evidence for grouped duplicate sources and returns to grouped view", async () => {
    const clientHeight = Object.getOwnPropertyDescriptor(HTMLElement.prototype, "clientHeight");
    const clientWidth = Object.getOwnPropertyDescriptor(HTMLElement.prototype, "clientWidth");
    const offsetHeight = Object.getOwnPropertyDescriptor(HTMLElement.prototype, "offsetHeight");
    const scrollIntoView = HTMLElement.prototype.scrollIntoView;
    HTMLElement.prototype.scrollIntoView = vi.fn();
    Object.defineProperty(HTMLElement.prototype, "clientHeight", {
      configurable: true,
      get(this: HTMLElement) {
        return this.classList?.contains("results-scroll") ? 4000 : 0;
      },
    });
    Object.defineProperty(HTMLElement.prototype, "clientWidth", {
      configurable: true,
      get(this: HTMLElement) {
        return this.classList?.contains("results-scroll") ? 900 : 0;
      },
    });
    Object.defineProperty(HTMLElement.prototype, "offsetHeight", {
      configurable: true,
      get(this: HTMLElement) {
        if (!this.classList?.contains("result-virtual-row")) return 0;
        if (this.querySelector(".excerpt-card")) return 220;
        if (this.querySelector(".doc-group")) return 50;
        if (this.querySelector(".location-card")) return 100;
        return 0;
      },
    });

    try {
      const names = [
        "SS_UTP14_P1_RP_SE.docx",
        "SS_UTP14_P1_RP_TE.docx",
        "SS_UTP14_P1_RP_TE.pdf",
        "UTP14 Reading.pdf",
      ];
      const documents = names.map((name, index) =>
        makeDocument(`doc-${index + 1}`, name, {
          format: name.endsWith(".pdf") ? "pdf" : "docx",
          extension: name.endsWith(".pdf") ? "pdf" : "docx",
        }),
      );
      const groups = documents.map((document, index) => {
        const rawStart = index * 40;
        const occurrence = makeOccurrence({
          excerptKey: 77,
          rawStart,
          rawEnd: rawStart + "empirical".length,
          matchedText: "empirical",
          contextBefore: "…we design experiments to find ",
          contextAfter: " answers. Human happiness is a major field of study…",
        });
        return makeDocumentGroup(document, [
          makeLocation(500 + index, [occurrence], {
            locatorLabel: `Paragraph ${38 + index}`,
          }),
        ]);
      });
      const grouped: StageResult = {
        ...makeStageResult(groups, {
          query: "empirical",
          stageId: "stage-post",
          investigationId: "inv-1",
          scopeKind: "documents",
          scopeDocumentCount: 4,
          removedDocumentCount: 0,
        }),
      };
      const inv = treeInvestigation();
      const bootstrap: Bootstrap = {
        ...emptyBootstrap(),
        libraries: [{ ...library, coverage }],
        investigations: [
          {
            id: inv.id,
            libraryId: inv.libraryId,
            libraryName: inv.libraryName,
            ownerKind: "library" as const,
            name: inv.name,
            searchCount: inv.stages.length,
            createdAt: inv.createdAt,
            updatedAt: inv.updatedAt,
          },
        ],
        activeScope: { kind: "library", library_id: "lib-1" },
        activeLibrary: { ...libraryDetail, coverage },
        activeInvestigation: inv,
      };
      mocks.bootstrap.mockResolvedValue(bootstrap);
      mocks.getStageView.mockResolvedValue({
        investigation: inv,
        stageResult: grouped,
        notice: null,
      });
      mocks.getBlockPreview.mockImplementation(async (blockId: number) => {
        const index = blockId - 500;
        const group = groups[index];
        const location = group.locations[0];
        const occurrence = location.occurrences[0];
        return {
          blockId,
          documentId: group.document.id,
          ordinal: location.ordinal,
          locator: location.locator,
          locatorLabel: location.locatorLabel,
          heading: location.heading,
          rawText: `${"x".repeat(occurrence.rawStart)}${occurrence.matchedText} trailing context`,
          document: group.document,
        };
      });

      const { container } = render(<App />);
      fireEvent.click(await screen.findByRole("button", { name: "Grouped excerpts" }));
      const card = await screen.findByTestId("result-excerpt");
      expect(screen.getAllByTestId("result-excerpt")).toHaveLength(1);
      // Approved grouped multi-document card (plan §4): one heading for the
      // shared passage, then one full-width file row per distinct document.
      expect(card).toHaveAttribute("data-card-layout", "many-documents");
      expect(card).toHaveAttribute("data-document-count", "4");
      expect(within(card).getByTestId("result-excerpt-heading")).toHaveTextContent(
        "Same passage in 4 documents",
      );
      expect(within(card).queryByText("Found in 4 documents")).toBeNull();
      expect(within(card).queryByText("Sources (4)")).toBeNull();
      const sources = within(card).getAllByTestId("result-excerpt-source");
      expect(sources).toHaveLength(4);
      // Four selectable file rows in first-appearance order, each carrying the
      // full filename including its extension as real text.
      expect(sources.map((source) => source.getAttribute("data-document-name"))).toEqual(names);
      expect(
        sources.map(
          (source) => source.querySelector('[data-testid="result-file-name"]')?.textContent,
        ),
      ).toEqual(names);
      const fileItems = within(card).getAllByTestId("result-file-item");
      expect(fileItems.map((item) => item.getAttribute("data-document-name"))).toEqual(names);
      // Matching locations sit behind each source file's disclosure in the
      // folded grouped presentation.
      for (const item of fileItems) {
        fireEvent.click(within(item).getByTestId("result-excerpt-source-disclosure"));
      }
      // Four selectable locators, one under each file row, keeping block ids.
      const locators = within(card).getAllByTestId("result-locator");
      expect(locators).toHaveLength(4);
      expect(locators.map((locator) => locator.getAttribute("data-document-name"))).toEqual(names);
      expect(locators.map((locator) => locator.getAttribute("data-locator-label"))).toEqual([
        "Paragraph 38",
        "Paragraph 39",
        "Paragraph 40",
        "Paragraph 41",
      ]);
      expect(locators.map((locator) => locator.getAttribute("data-block-id"))).toEqual([
        "500",
        "501",
        "502",
        "503",
      ]);
      // Each file row owns its locator as a sibling control, never a nested button.
      for (const [index, item] of fileItems.entries()) {
        expect(item.querySelectorAll('[data-testid="result-excerpt-source"]')).toHaveLength(1);
        expect(item.querySelectorAll('[data-testid="result-locator"]')).toHaveLength(1);
        expect(
          item.querySelector(
            '[data-testid="result-excerpt-source"] [data-testid="result-locator"]',
          ),
        ).toBeNull();
        expect(
          item.querySelector(
            '[data-testid="result-locator"] [data-testid="result-excerpt-source"]',
          ),
        ).toBeNull();
        expect(item.querySelector('[data-testid="result-excerpt-source"]')).toBe(sources[index]);
        expect(item.querySelector('[data-testid="result-locator"]')).toBe(locators[index]);
      }

      // The third duplicate source opens its exact block, document, and occurrence.
      fireEvent.click(sources[2]);
      await waitFor(() => expect(mocks.getBlockPreview).toHaveBeenLastCalledWith(502));
      await waitFor(() =>
        expect(container.querySelector(".evidence-filename")).toHaveTextContent(
          "SS_UTP14_P1_RP_TE.pdf",
        ),
      );
      expect(container.querySelector(".evidence-text .focus-mark")).toHaveTextContent(
        "empirical",
      );
      expect(screen.getByText("Read in context")).toBeInTheDocument();
      await act(async () => {
        await new Promise<void>((resolve) =>
          window.requestAnimationFrame(() => resolve()),
        );
      });
      // Evidence overlays the same grouped list and styling remains tied to that source.
      expect(
        screen.getByText("Grouped excerpts", { selector: ".results-toolbar-label" }),
      ).toBeInTheDocument();
      expect(container.querySelectorAll(".excerpt-card.is-selected")).toHaveLength(1);
      expect(sources.filter((source) => source.classList.contains("is-selected"))).toEqual([
        sources[2],
      ]);

      fireEvent.click(screen.getByRole("button", { name: "Back to results" }));
      await waitFor(() => expect(container.querySelector(".evidence-pane")).toBeNull());
      expect(
        screen.getByText("Grouped excerpts", { selector: ".results-toolbar-label" }),
      ).toBeInTheDocument();
      expect(screen.getAllByTestId("result-excerpt")).toHaveLength(1);
      expect(within(card).getAllByTestId("result-excerpt-source")).toHaveLength(4);
      expect(screen.queryByTestId("result-document")).toBeNull();
      // The existing close lifecycle clears the selected hit.
      expect(container.querySelectorAll(".excerpt-card.is-selected")).toHaveLength(0);

      // Another duplicate source opens a different block/document through the same grouped card.
      fireEvent.click(within(card).getAllByTestId("result-excerpt-source")[0]);
      await waitFor(() => expect(mocks.getBlockPreview).toHaveBeenLastCalledWith(500));
      await waitFor(() =>
        expect(container.querySelector(".evidence-filename")).toHaveTextContent(
          "SS_UTP14_P1_RP_SE.docx",
        ),
      );
      expect(container.querySelector(".evidence-text .focus-mark")).toHaveTextContent(
        "empirical",
      );
      await act(async () => {
        await new Promise<void>((resolve) =>
          window.requestAnimationFrame(() => resolve()),
        );
      });
      expect(container.querySelectorAll(".excerpt-source.is-selected")).toHaveLength(1);
      expect(within(card).getAllByTestId("result-excerpt-source")[0]).toHaveClass(
        "is-selected",
      );
      fireEvent.click(screen.getByRole("button", { name: "Back to results" }));
      await waitFor(() => expect(container.querySelector(".evidence-pane")).toBeNull());

      // The explicit persistent toggle still restores the untouched document presentation.
      fireEvent.click(screen.getByRole("button", { name: "By document" }));
      expect(screen.getAllByTestId("result-document")).toHaveLength(4);
      expect(window.localStorage.getItem("cluedocs.results.view.v1")).toBe("by-document");
    } finally {
      for (const [name, descriptor] of [
        ["clientHeight", clientHeight],
        ["clientWidth", clientWidth],
        ["offsetHeight", offsetHeight],
      ] as const) {
        if (descriptor) Object.defineProperty(HTMLElement.prototype, name, descriptor);
        else delete (HTMLElement.prototype as unknown as Record<string, unknown>)[name];
      }
      if (scrollIntoView) HTMLElement.prototype.scrollIntoView = scrollIntoView;
      else delete (HTMLElement.prototype as unknown as Record<string, unknown>).scrollIntoView;
      window.localStorage.clear();
    }
  });

  it("keeps tree disclosure and result-mode changes view-only: no extra API work and only an explicit mode choice writes", async () => {
    const clientHeight = Object.getOwnPropertyDescriptor(HTMLElement.prototype, "clientHeight");
    const clientWidth = Object.getOwnPropertyDescriptor(HTMLElement.prototype, "clientWidth");
    const offsetHeight = Object.getOwnPropertyDescriptor(HTMLElement.prototype, "offsetHeight");
    const scrollIntoView = HTMLElement.prototype.scrollIntoView;
    HTMLElement.prototype.scrollIntoView = vi.fn();
    Object.defineProperty(HTMLElement.prototype, "clientHeight", {
      configurable: true,
      get(this: HTMLElement) {
        return this.classList?.contains("results-scroll") ? 4000 : 0;
      },
    });
    Object.defineProperty(HTMLElement.prototype, "clientWidth", {
      configurable: true,
      get(this: HTMLElement) {
        return this.classList?.contains("results-scroll") ? 900 : 0;
      },
    });
    Object.defineProperty(HTMLElement.prototype, "offsetHeight", {
      configurable: true,
      get(this: HTMLElement) {
        if (!this.classList?.contains("result-virtual-row")) return 0;
        if (this.querySelector(".excerpt-card")) return 220;
        if (this.querySelector(".doc-group")) return 56;
        if (this.querySelector(".location-card")) return 110;
        return 0;
      },
    });
    const setItem = vi.spyOn(Storage.prototype, "setItem");
    try {
      const documents = [
        makeDocument("doc-1", "brief.txt", { format: "txt", extension: "txt" }),
        makeDocument("doc-2", "appendix.pdf", { format: "pdf", extension: "pdf" }),
      ];
      const groups = documents.map((document, index) =>
        makeDocumentGroup(document, [
          makeLocation(
            300 + index,
            [
              makeOccurrence({
                excerptKey: 12,
                rawStart: index * 10,
                rawEnd: index * 10 + "evidence".length,
                matchedText: "evidence",
                contextBefore: "Before ",
                contextAfter: " after.",
              }),
            ],
            { locatorLabel: `Paragraph ${index + 1}` },
          ),
        ]),
      );
      const grouped: StageResult = makeStageResult(groups, {
        query: "evidence",
        stageId: "stage-post",
        investigationId: "inv-1",
        scopeKind: "documents",
        scopeDocumentCount: 2,
        removedDocumentCount: 0,
      });
      const inv: InvestigationDetail = {
        ...treeInvestigation(),
        stages: [
          stageRecord("stage-speech", 1, "speech", 2, null),
          stageRecord("stage-post", 2, "post", 2, "stage-speech"),
          stageRecord("stage-record", 3, "record", 1, "stage-post"),
        ],
        activeStageId: "stage-post",
      };
      const bootstrap: Bootstrap = {
        ...emptyBootstrap(),
        libraries: [{ ...library, coverage }],
        investigations: [
          {
            id: inv.id,
            libraryId: inv.libraryId,
            libraryName: inv.libraryName,
            ownerKind: "library" as const,
            name: inv.name,
            searchCount: inv.stages.length,
            createdAt: inv.createdAt,
            updatedAt: inv.updatedAt,
          },
        ],
        activeScope: { kind: "library", library_id: "lib-1" },
        activeLibrary: { ...libraryDetail, coverage },
        activeInvestigation: inv,
      };
      mocks.bootstrap.mockResolvedValue(bootstrap);
      mocks.getStageView.mockResolvedValue({
        investigation: inv,
        stageResult: grouped,
        notice: null,
      });

      render(<App />);
      await screen.findAllByTestId("result-document");
      await waitFor(() => expect(mocks.getStageView).toHaveBeenCalledTimes(1));

      // Every API method exposed by the mocked module is counted, so any extra
      // search, stage-view, activation, bootstrap, indexing or saved-search
      // write shows up as a difference.
      const apiMock = api as unknown as Record<string, ReturnType<typeof vi.fn>>;
      const callCounts = () =>
        Object.fromEntries(
          Object.entries(apiMock).map(([name, fn]) => [name, fn.mock.calls.length]),
        );
      const before = callCounts();
      expect(before.getStageView).toBe(1);
      expect(before.bootstrap).toBe(1);
      expect(before.setActiveStage).toBe(0);
      expect(before.runSearch).toBe(0);
      expect(before.newInvestigationDraft).toBe(0);
      expect(Object.keys(before).length).toBeGreaterThan(20);
      expect(setItem).not.toHaveBeenCalled();

      const tree = screen.getByRole("navigation", { name: "Search tree" });
      const stepButton = (query: string): HTMLButtonElement => {
        const button = Array.from(
          tree.querySelectorAll<HTMLButtonElement>('[data-testid="tree-step"]'),
        ).find((candidate) => candidate.querySelector(".tree-query")?.textContent === query);
        if (!button) throw new Error(`Tree branch not found: ${query}`);
        return button;
      };
      const branchDisclosure = (query: string): HTMLButtonElement => {
        const disclosure = stepButton(query)
          .closest(".tree-row")
          ?.querySelector<HTMLButtonElement>(".tree-branch-disclosure");
        if (!disclosure) throw new Error(`Branch disclosure not found: ${query}`);
        return disclosure;
      };
      const docsDisclosure = (query: string): HTMLButtonElement => {
        const disclosure = (
          stepButton(query).closest(".tree-step") as HTMLElement
        ).querySelector<HTMLButtonElement>(".tree-doc-disclosure");
        if (!disclosure) throw new Error(`Document disclosure not found: ${query}`);
        return disclosure;
      };

      // First open (plan §5): root + the active row's ancestors only. The
      // active search's own child branch is closed; its documents are listed.
      expect(stepButton("post")).toHaveAttribute("aria-current", "true");
      expect(branchDisclosure("speech")).toHaveAttribute("aria-expanded", "true");
      expect(branchDisclosure("post")).toHaveAttribute("aria-expanded", "false");
      expect(() => stepButton("record")).toThrow();
      expect(docsDisclosure("post")).toHaveAttribute("aria-expanded", "true");
      expect(screen.getAllByTestId("tree-document")).toHaveLength(2);

      // Branch disclosure opens the active search's children only: no result,
      // selection or draft change.
      fireEvent.click(branchDisclosure("post"));
      expect(stepButton("record")).toBeInTheDocument();
      expect(stepButton("post")).toHaveAttribute("aria-current", "true");
      expect(screen.getAllByTestId("result-document")).toHaveLength(2);

      // Closing an ancestor hides the active subtree while results, active id
      // and draft stay; reopening restores the previous branch disclosures.
      fireEvent.click(branchDisclosure("speech"));
      expect(() => stepButton("post")).toThrow();
      expect(() => stepButton("record")).toThrow();
      expect(screen.getAllByTestId("result-document")).toHaveLength(2);
      expect(screen.getByLabelText("Search query")).toHaveValue("");
      fireEvent.click(branchDisclosure("speech"));
      expect(stepButton("post")).toHaveAttribute("aria-current", "true");
      expect(stepButton("record")).toBeInTheDocument();

      // The active search's matched-document disclosure is independent of its
      // child-search disclosure and of the results list.
      fireEvent.click(docsDisclosure("post"));
      expect(docsDisclosure("post")).toHaveAttribute("aria-expanded", "false");
      expect(screen.queryAllByTestId("tree-document")).toHaveLength(0);
      expect(stepButton("record")).toBeInTheDocument();
      expect(screen.getAllByTestId("result-document")).toHaveLength(2);
      fireEvent.click(docsDisclosure("post"));
      expect(screen.getAllByTestId("tree-document")).toHaveLength(2);

      // Collapse all / Show active path are secondary view controls only.
      fireEvent.click(within(tree).getByRole("button", { name: "Collapse all" }));
      expect(tree.querySelectorAll('[data-testid="tree-step"]')).toHaveLength(0);
      fireEvent.click(within(tree).getByRole("button", { name: "Show active path" }));
      expect(stepButton("post")).toHaveAttribute("aria-current", "true");
      expect(branchDisclosure("speech")).toHaveAttribute("aria-expanded", "true");
      expect(() => stepButton("record")).toThrow();
      // Document disclosure preferences survive the branch view controls.
      expect(docsDisclosure("post")).toHaveAttribute("aria-expanded", "true");
      expect(screen.getAllByTestId("tree-document")).toHaveLength(2);

      expect(callCounts()).toEqual(before);
      expect(setItem).not.toHaveBeenCalled();

      // Result presentation: only the explicit mode choice writes the local
      // preference; expanding/collapsing By document headers does not.
      const segmented = screen.getByRole("group", { name: "Result view" });
      const headers = () => screen.getAllByTestId("result-document");
      expect(headers()).toHaveLength(2);
      // The new default is By document with no automatic expansion.
      expect(headers()[0]).toHaveAttribute("aria-expanded", "false");
      fireEvent.click(headers()[0]);
      expect(headers()[0]).toHaveAttribute("aria-expanded", "true");
      expect(setItem).not.toHaveBeenCalled();
      fireEvent.click(headers()[0]);
      expect(headers()[0]).toHaveAttribute("aria-expanded", "false");
      expect(setItem).not.toHaveBeenCalled();
      fireEvent.click(within(segmented).getByRole("button", { name: "Grouped excerpts" }));
      expect(setItem).toHaveBeenCalledTimes(1);
      expect(setItem).toHaveBeenLastCalledWith("cluedocs.results.view.v1", "grouped");
      expect(screen.getByTestId("result-excerpt")).toBeInTheDocument();
      fireEvent.click(within(segmented).getByRole("button", { name: "By document" }));
      expect(setItem).toHaveBeenCalledTimes(2);
      expect(setItem).toHaveBeenLastCalledWith("cluedocs.results.view.v1", "by-document");
      expect(headers()).toHaveLength(2);
      fireEvent.click(within(segmented).getByRole("button", { name: "Grouped excerpts" }));
      expect(setItem).toHaveBeenCalledTimes(3);
      expect(setItem).toHaveBeenLastCalledWith("cluedocs.results.view.v1", "grouped");

      // No search, stage-view, activation, bootstrap, indexing or saved-search
      // write was issued by any disclosure or presentation interaction.
      expect(callCounts()).toEqual(before);
      expect(mocks.getBlockPreview).not.toHaveBeenCalled();
      expect(screen.getAllByTestId("result-excerpt")).toHaveLength(1);
    } finally {
      setItem.mockRestore();
      for (const [name, descriptor] of [
        ["clientHeight", clientHeight],
        ["clientWidth", clientWidth],
        ["offsetHeight", offsetHeight],
      ] as const) {
        if (descriptor) Object.defineProperty(HTMLElement.prototype, name, descriptor);
        else delete (HTMLElement.prototype as unknown as Record<string, unknown>)[name];
      }
      if (scrollIntoView) HTMLElement.prototype.scrollIntoView = scrollIntoView;
      else delete (HTMLElement.prototype as unknown as Record<string, unknown>).scrollIntoView;
      window.localStorage.clear();
    }
  });

  it("restores independent tree disclosure state when switching investigations A→B→A with no extra API calls", async () => {
    clearSessionTreeViewStores();
    const record = (
      id: string,
      investigationId: string,
      position: number,
      query: string,
      parentStageId: string | null,
    ) => ({
      id,
      investigationId,
      position,
      query,
      mode: "exact" as const,
      matchCase: false,
      scopeKind: parentStageId ? ("documents" as const) : ("library" as const),
      parentStageId,
      scopePreviousStageId: parentStageId,
      scopeDocumentCount: parentStageId ? 2 : 9,
      timestamp: "2026-12-27T00:00:00.000Z",
      matchedDocumentCount: 0,
      matchedLocationCount: 0,
      totalOccurrences: 0,
      removedDocumentCount: 0,
      formatBreakdown: [],
      libraryIndexRevision: 1,
    });
    const stageResultFor = (
      stageId: string,
      investigationId: string,
      query: string,
    ): StageResult => ({
      stageId,
      investigationId,
      query,
      mode: "exact",
      matchCase: false,
      scopeKind: "library",
      scopeDocumentCount: 9,
      matchedDocumentCount: 0,
      matchedLocationCount: 0,
      totalOccurrences: 0,
      removedDocumentCount: 9,
      formatBreakdown: [],
      groups: [],
    });
    const invA: InvestigationDetail = {
      id: "inv-tree-a",
      libraryId: "lib-1",
      libraryName: "First Research",
      ownerKind: "library",
      name: "Alpha tree",
      stages: [
        record("stage-a1", "inv-tree-a", 1, "alpha one", null),
        record("stage-a2", "inv-tree-a", 2, "alpha two", "stage-a1"),
        record("stage-a3", "inv-tree-a", 3, "alpha three", "stage-a2"),
      ],
      activeStageId: "stage-a2",
      undoAvailable: false,
      refreshNote: null,
      createdAt: "2026-12-27T00:00:00.000Z",
      updatedAt: "2026-12-27T00:00:00.000Z",
    };
    const invB: InvestigationDetail = {
      id: "inv-tree-b",
      libraryId: "lib-1",
      libraryName: "First Research",
      ownerKind: "library",
      name: "Beta tree",
      stages: [
        record("stage-b1", "inv-tree-b", 1, "beta one", null),
        record("stage-b2", "inv-tree-b", 2, "beta two", "stage-b1"),
        record("stage-b3", "inv-tree-b", 3, "beta three", "stage-b2"),
      ],
      activeStageId: "stage-b1",
      undoAvailable: false,
      refreshNote: null,
      createdAt: "2026-12-27T00:00:00.000Z",
      updatedAt: "2026-12-27T00:00:00.000Z",
    };
    const results: Record<string, StageResult> = {
      "stage-a2": stageResultFor("stage-a2", "inv-tree-a", "alpha two"),
      "stage-b1": stageResultFor("stage-b1", "inv-tree-b", "beta one"),
    };
    const summaryA = {
      id: invA.id,
      libraryId: invA.libraryId,
      libraryName: invA.libraryName,
      ownerKind: "library" as const,
      name: invA.name,
      searchCount: invA.stages.length,
      createdAt: invA.createdAt,
      updatedAt: invA.updatedAt,
    };
    const summaryB = {
      id: invB.id,
      libraryId: invB.libraryId,
      libraryName: invB.libraryName,
      ownerKind: "library" as const,
      name: invB.name,
      searchCount: invB.stages.length,
      createdAt: invB.createdAt,
      updatedAt: invB.updatedAt,
    };
    let activeId: "inv-tree-a" | "inv-tree-b" = "inv-tree-a";
    mocks.bootstrap.mockImplementation(async () => ({
      ...emptyBootstrap(),
      libraries: [{ ...library, coverage }],
      activeScope: { kind: "library", library_id: "lib-1" },
      investigations: [summaryA, summaryB],
      activeLibrary: { ...libraryDetail, coverage },
      activeInvestigation: activeId === "inv-tree-a" ? invA : invB,
    }));
    vi.mocked(api.openInvestigation).mockImplementation(async (id: string) => {
      activeId = id === "inv-tree-b" ? "inv-tree-b" : "inv-tree-a";
      return activeId === "inv-tree-a" ? invA : invB;
    });
    mocks.getStageView.mockImplementation(async (stageId: string) => ({
      investigation: stageId.startsWith("stage-a") ? invA : invB,
      stageResult: results[stageId],
      notice: null,
    }));

    render(<App />);
    await screen.findByRole("navigation", { name: "Search tree" });
    // The tree pane can be replaced when the investigation changes, so always
    // query the live DOM rather than holding an earlier element reference.
    const treeRoot = () => screen.getByRole("navigation", { name: "Search tree" });
    const stepButton = (query: string): HTMLButtonElement | undefined =>
      Array.from(
        treeRoot().querySelectorAll<HTMLButtonElement>('[data-testid="tree-step"]'),
      ).find((candidate) => candidate.querySelector(".tree-query")?.textContent === query);
    const branchDisclosure = (button: HTMLButtonElement): HTMLButtonElement => {
      const disclosure = button
        .closest(".tree-row")
        ?.querySelector<HTMLButtonElement>(".tree-branch-disclosure");
      if (!disclosure) throw new Error("Branch disclosure not found");
      return disclosure;
    };
    const apiMock = api as unknown as Record<string, ReturnType<typeof vi.fn>>;
    const callCounts = () =>
      Object.fromEntries(
        Object.entries(apiMock).map(([name, fn]) => [name, fn.mock.calls.length]),
      );

    // First open of A: active row and its ancestors are revealed; A's own child
    // branch is closed.
    await waitFor(() => expect(stepButton("alpha two")).toBeDefined());
    expect(stepButton("alpha two")).toHaveAttribute("aria-current", "true");
    expect(branchDisclosure(stepButton("alpha two")!)).toHaveAttribute(
      "aria-expanded",
      "false",
    );
    expect(stepButton("alpha three")).toBeUndefined();

    // Disclosure is view-only: no API call of any kind.
    const beforeToggle = callCounts();
    fireEvent.click(branchDisclosure(stepButton("alpha two")!));
    expect(stepButton("alpha three")).toBeDefined();
    expect(branchDisclosure(stepButton("alpha two")!)).toHaveAttribute("aria-expanded", "true");
    expect(stepButton("alpha two")).toHaveAttribute("aria-current", "true");
    expect(callCounts()).toEqual(beforeToggle);

    const sidebar = screen.getByRole("complementary", { name: "ClueDocs navigation" });

    // Switch to B: its tree starts from its own first-open state. A's open
    // branch is not inherited.
    fireEvent.click(within(sidebar).getByRole("button", { name: /^Beta tree/ }));
    await waitFor(() => expect(stepButton("beta one")).toBeDefined());
    expect(stepButton("alpha two")).toBeUndefined();
    expect(stepButton("beta two")).toBeUndefined();
    const afterSwitchToB = callCounts();
    expect(afterSwitchToB.openInvestigation).toBe(1);
    expect(afterSwitchToB.bootstrap).toBe(2);
    expect(afterSwitchToB.getStageView).toBe(2);
    expect(afterSwitchToB.activateLibrary).toBe(0);
    expect(afterSwitchToB.setActiveStage).toBe(0);
    expect(afterSwitchToB.runSearch).toBe(0);

    // Open a branch in B; toggling adds no API calls.
    fireEvent.click(branchDisclosure(stepButton("beta one")!));
    expect(stepButton("beta two")).toBeDefined();
    expect(stepButton("beta three")).toBeUndefined();
    expect(callCounts()).toEqual(afterSwitchToB);

    // Back to A: exactly the disclosure left behind is restored, without any
    // call beyond the explicit open (one bootstrap + one stage view).
    fireEvent.click(within(sidebar).getByRole("button", { name: /^Alpha tree/ }));
    await waitFor(() => expect(stepButton("alpha two")).toBeDefined());
    expect(stepButton("beta one")).toBeUndefined();
    expect(stepButton("alpha two")).toHaveAttribute("aria-current", "true");
    expect(branchDisclosure(stepButton("alpha two")!)).toHaveAttribute("aria-expanded", "true");
    expect(stepButton("alpha three")).toBeDefined();
    const afterBackToA = callCounts();
    expect(afterBackToA.openInvestigation).toBe(2);
    expect(afterBackToA.bootstrap).toBe(3);
    expect(afterBackToA.getStageView).toBe(3);

    // A's own disclosure still toggles without any API work; B's state is untouched.
    fireEvent.click(branchDisclosure(stepButton("alpha two")!));
    expect(stepButton("alpha three")).toBeUndefined();
    fireEvent.click(branchDisclosure(stepButton("alpha two")!));
    expect(stepButton("alpha three")).toBeDefined();
    expect(callCounts()).toEqual(afterBackToA);

    // Back to B: B's own open branch survived A's turn.
    fireEvent.click(within(sidebar).getByRole("button", { name: /^Beta tree/ }));
    await waitFor(() => expect(stepButton("beta one")).toBeDefined());
    expect(stepButton("beta two")).toBeDefined();
    expect(stepButton("alpha two")).toBeUndefined();
    const finalCounts = callCounts();
    expect(finalCounts.openInvestigation).toBe(3);
    expect(finalCounts.bootstrap).toBe(4);
    expect(finalCounts.getStageView).toBe(4);
    expect(finalCounts.setActiveStage).toBe(0);
    expect(finalCounts.runSearch).toBe(0);
    expect(finalCounts.newInvestigationDraft).toBe(0);
  });
});
