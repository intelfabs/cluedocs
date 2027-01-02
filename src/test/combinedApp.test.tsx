import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type {
  AddSourcesResponse,
  Bootstrap,
  CombinedOverview,
  CoverageSummary,
  DocumentHitGroup,
  IndexProgress,
  InvestigationDetail,
  InvestigationSummary,
  LibraryDetail,
  LibrarySummary,
  PreviewSourcesResponse,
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

type EventHandler = (event: { payload: unknown }) => void;

const mocks = vi.hoisted(() => ({
  listeners: new Map<string, (event: { payload: unknown }) => void>(),
  listen: vi.fn(),
  bootstrap: vi.fn(),
  previewSources: vi.fn(),
  addSources: vi.fn(),
  renameLibrary: vi.fn(),
  deleteLibrary: vi.fn(),
  activateLibrary: vi.fn(),
  activateAllLibraries: vi.fn(),
  getCombinedOverview: vi.fn(),
  removeSource: vi.fn(),
  relinkSource: vi.fn(),
  listNonSearchable: vi.fn(),
  startIndex: vi.fn(),
  pauseIndex: vi.fn(),
  cancelIndex: vi.fn(),
  getIndexStatus: vi.fn(),
  runSearch: vi.fn(),
  openInvestigation: vi.fn(),
  newInvestigationDraft: vi.fn(),
  getInvestigation: vi.fn(),
  getStageView: vi.fn(),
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
  pickFolder: vi.fn(),
  pickFiles: vi.fn(),
  pickFolderForRelink: vi.fn(),
  pickFileForRelink: vi.fn(),
  pickCopyDestination: vi.fn(),
  pickSaveDestination: vi.fn(),
  copyToClipboard: vi.fn(),
}));

vi.mock("@tauri-apps/api/event", () => ({ listen: mocks.listen }));

vi.mock("@tauri-apps/api/webview", () => ({
  getCurrentWebview: () => ({
    onDragDropEvent: vi.fn().mockResolvedValue(() => undefined),
  }),
}));

vi.mock("../api", () => ({
  api: {
    bootstrap: mocks.bootstrap,
    previewSources: mocks.previewSources,
    addSources: mocks.addSources,
    startIndex: mocks.startIndex,
    pauseIndex: mocks.pauseIndex,
    cancelIndex: mocks.cancelIndex,
    getIndexStatus: mocks.getIndexStatus,
    getStageView: mocks.getStageView,
    runSearch: mocks.runSearch,
    newInvestigationDraft: mocks.newInvestigationDraft,
    activateLibrary: mocks.activateLibrary,
    activateAllLibraries: mocks.activateAllLibraries,
    getCombinedOverview: mocks.getCombinedOverview,
    openInvestigation: mocks.openInvestigation,
    renameLibrary: mocks.renameLibrary,
    deleteLibrary: mocks.deleteLibrary,
    removeSource: mocks.removeSource,
    relinkSource: mocks.relinkSource,
    renameInvestigation: mocks.renameInvestigation,
    deleteInvestigation: mocks.deleteInvestigation,
    deleteStage: mocks.deleteStage,
    setActiveStage: mocks.setActiveStage,
    undoLastAction: mocks.undoLastAction,
    getBlockPreview: mocks.getBlockPreview,
    openOriginal: mocks.openOriginal,
    openPdfPage: mocks.openPdfPage,
    copyStageDocuments: mocks.copyStageDocuments,
    exportStage: mocks.exportStage,
    citationsForStage: mocks.citationsForStage,
    listNonSearchable: mocks.listNonSearchable,
  },
  isTauriRuntime: () => true,
  pickFolder: mocks.pickFolder,
  pickFiles: mocks.pickFiles,
  pickFolderForRelink: mocks.pickFolderForRelink,
  pickFileForRelink: mocks.pickFileForRelink,
  pickCopyDestination: mocks.pickCopyDestination,
  pickSaveDestination: mocks.pickSaveDestination,
  copyToClipboard: mocks.copyToClipboard,
}));

import App from "../App";
import { api } from "../api";

function coverage(overrides: Partial<CoverageSummary> = {}): CoverageSummary {
  return {
    searchable: 0,
    noText: 0,
    encrypted: 0,
    corrupt: 0,
    unsupported: 0,
    excluded: 0,
    unavailable: 0,
    pending: 0,
    changed: 0,
    missing: 0,
    totalDocuments: 0,
    totalLocations: 0,
    totalBytes: 0,
    ...overrides,
  };
}

function makeLibrary(
  id: string,
  name: string,
  overrides: Partial<LibrarySummary> = {},
): LibrarySummary {
  return {
    id,
    name,
    createdAt: "2026-12-27T00:00:00.000Z",
    updatedAt: "2026-12-27T00:00:00.000Z",
    indexRevision: 1,
    sourceCount: 1,
    lastIndexedAt: null,
    coverage: coverage({ searchable: 2, totalDocuments: 2, totalLocations: 2, totalBytes: 512 }),
    ...overrides,
  };
}

const alpha = makeLibrary("lib-a", "Alpha", {
  sourceCount: 2,
  coverage: coverage({
    searchable: 4,
    pending: 1,
    totalDocuments: 5,
    totalLocations: 6,
    totalBytes: 1024,
  }),
});
const beta = makeLibrary("lib-b", "Beta", {
  sourceCount: 1,
  coverage: coverage({
    searchable: 2,
    changed: 1,
    totalDocuments: 3,
    totalLocations: 3,
    totalBytes: 1024,
  }),
});
const gamma = makeLibrary("lib-g", "Gamma", {
  sourceCount: 1,
  coverage: coverage({ searchable: 1, totalDocuments: 1, totalLocations: 1, totalBytes: 256 }),
});

function detailFor(library: LibrarySummary): LibraryDetail {
  return { library, sources: [], coverage: library.coverage };
}

function makeSummary(
  id: string,
  libraryId: string | null,
  name: string,
  ownerKind: InvestigationSummary["ownerKind"] = libraryId === null ? "all_libraries" : "library",
): InvestigationSummary {
  return {
    id,
    libraryId,
    libraryName: ownerKind === "all_libraries" ? "All libraries" : "Library",
    ownerKind,
    name,
    searchCount: 2,
    createdAt: "2026-12-27T00:00:00.000Z",
    updatedAt: "2026-12-27T00:00:00.000Z",
  };
}

const combinedSummary = makeSummary("inv-combined", null, "Combined tree");
const alphaSummary = makeSummary("inv-alpha", "lib-a", "Alpha tree");

function makeOverview(overrides: Partial<CombinedOverview> = {}): CombinedOverview {
  return {
    memberLibraryIds: ["lib-a", "lib-b"],
    libraryCount: 2,
    searchableDocuments: 6,
    sourceRegistrations: 3,
    distinctSourcePaths: 2,
    pathFallbackDocuments: 0,
    coverage: coverage({
      searchable: 6,
      pending: 1,
      changed: 1,
      totalDocuments: 8,
      totalLocations: 9,
      totalBytes: 2048,
    }),
    mixedStatuses: [],
    ...overrides,
  };
}

function combinedBootstrap(overrides: Partial<Bootstrap> = {}): Bootstrap {
  return {
    appVersion: "0.3.0",
    dataDir: "C:\\Temp\\ClueDocs",
    pdfiumAvailable: true,
    pdfiumMessage: "",
    libraries: [alpha, beta],
    investigations: [combinedSummary, alphaSummary],
    activeScope: { kind: "all_libraries" },
    combinedOverview: makeOverview(),
    activeLibrary: null,
    activeInvestigation: null,
    indexStatus: { running: false, libraryId: null, lastProgress: null },
    ...overrides,
  };
}

function physicalBootstrap(options: {
  libraries?: LibrarySummary[];
  active: LibrarySummary;
  activeInv?: InvestigationDetail | null;
  investigations?: InvestigationSummary[];
}): Bootstrap {
  const libraries = options.libraries ?? [alpha, beta];
  return {
    appVersion: "0.3.0",
    dataDir: "C:\\Temp\\ClueDocs",
    pdfiumAvailable: true,
    pdfiumMessage: "",
    libraries,
    investigations: options.investigations ?? [alphaSummary],
    activeScope: { kind: "library", library_id: options.active.id },
    activeLibrary: detailFor(options.active),
    activeInvestigation: options.activeInv ?? null,
    indexStatus: { running: false, libraryId: null, lastProgress: null },
  };
}

function stageRecord(
  id: string,
  query: string,
  matched: number,
  parentStageId: string | null,
  investigationId = "inv-combined",
): StageRecord {
  return {
    id,
    investigationId,
    position: parentStageId ? 2 : 1,
    query,
    mode: "exact",
    matchCase: false,
    scopeKind: parentStageId ? "documents" : "library",
    parentStageId,
    scopeDocumentCount: parentStageId ? 4 : 6,
    timestamp: "2026-12-27T00:00:00.000Z",
    matchedDocumentCount: matched,
    matchedLocationCount: matched,
    totalOccurrences: matched,
    removedDocumentCount: parentStageId ? 2 : 2,
    formatBreakdown: [],
    libraryIndexRevision: 1,
  };
}

function combinedInvestigation(activeStageId: string | null = "stage-all"): InvestigationDetail {
  return {
    id: "inv-combined",
    libraryId: null,
    libraryName: "All libraries",
    ownerKind: "all_libraries",
    name: "Combined tree",
    stages: [
      stageRecord("stage-all", "signal", 4, null),
      stageRecord("stage-child", "invit", 2, "stage-all"),
    ],
    activeStageId,
    undoAvailable: false,
    refreshNote: null,
    createdAt: "2026-12-27T00:00:00.000Z",
    updatedAt: "2026-12-27T00:00:00.000Z",
  };
}

function alphaInvestigation(): InvestigationDetail {
  return {
    id: "inv-alpha",
    libraryId: "lib-a",
    libraryName: "Alpha",
    ownerKind: "library",
    name: "Alpha tree",
    stages: [stageRecord("stage-alpha", "draft", 1, null, "inv-alpha")],
    activeStageId: "stage-alpha",
    undoAvailable: true,
    refreshNote: null,
    createdAt: "2026-12-27T00:00:00.000Z",
    updatedAt: "2026-12-27T00:00:00.000Z",
  };
}

function signalOccurrence(excerptKey: number, rawStart: number) {
  return makeOccurrence({
    excerptKey,
    rawStart,
    rawEnd: rawStart + "signal".length,
    matchedText: "signal",
    contextBefore: "… ",
    contextAfter: " …",
  });
}

function overlapGroups(): DocumentHitGroup[] {
  const doc = (id: string, name: string, libraryId: string) =>
    makeDocument(id, name, {
      libraryId,
      format: "txt",
      extension: "txt",
      relativePath: name,
    });
  const a = makeDocumentGroup(doc("doc-a", "a.txt", "lib-a"), [
    makeLocation(1, [signalOccurrence(11, 0)], { locatorLabel: "Line 1" }),
  ]);
  a.ownerLibraryIds = ["lib-a"];
  const b = makeDocumentGroup(doc("doc-b", "b.txt", "lib-a"), [
    makeLocation(2, [signalOccurrence(12, 0), signalOccurrence(12, 7)], {
      locatorLabel: "Line 1",
    }),
  ]);
  b.ownerLibraryIds = ["lib-a"];
  const shared = makeDocumentGroup(doc("doc-shared", "shared.txt", "lib-a"), [
    makeLocation(3, [signalOccurrence(13, 0)], { locatorLabel: "Line 1" }),
    makeLocation(4, [signalOccurrence(13, 8)], { locatorLabel: "Line 3" }),
  ]);
  shared.ownerLibraryIds = ["lib-a", "lib-b"];
  shared.versionMismatch = true;
  const d = makeDocumentGroup(doc("doc-d", "d.txt", "lib-b"), [
    makeLocation(5, [signalOccurrence(15, 0)], { locatorLabel: "Line 1" }),
  ]);
  d.ownerLibraryIds = ["lib-b"];
  return [a, b, shared, d];
}

function overlapResult(): StageResult {
  return makeStageResult(overlapGroups(), {
    query: "signal",
    stageId: "stage-all",
    investigationId: "inv-combined",
    scopeKind: "library",
    scopeDocumentCount: 6,
    matchedDocumentCount: 4,
    matchedLocationCount: 5,
    totalOccurrences: 6,
    removedDocumentCount: 2,
  });
}

function childResult(): StageResult {
  const groups = overlapGroups().filter((group) =>
    ["doc-a", "doc-shared"].includes(group.document.id),
  );
  return makeStageResult(groups, {
    query: "invit",
    stageId: "stage-child",
    investigationId: "inv-combined",
    scopeKind: "documents",
    scopeDocumentCount: 4,
    matchedDocumentCount: 2,
    matchedLocationCount: 2,
    totalOccurrences: 2,
    removedDocumentCount: 2,
  });
}

function alphaResult(): StageResult {
  const document = makeDocument("doc-alpha", "alpha.txt", {
    libraryId: "lib-a",
    format: "txt",
    extension: "txt",
    relativePath: "alpha.txt",
  });
  const occurrence = makeOccurrence({
    excerptKey: 31,
    rawStart: 0,
    rawEnd: 5,
    matchedText: "draft",
    contextBefore: "… ",
    contextAfter: " …",
  });
  return makeStageResult([makeDocumentGroup(document, [makeLocation(31, [occurrence])])], {
    query: "draft",
    stageId: "stage-alpha",
    investigationId: "inv-alpha",
    scopeKind: "library",
    scopeDocumentCount: 4,
    matchedDocumentCount: 1,
    matchedLocationCount: 1,
    totalOccurrences: 1,
    removedDocumentCount: 3,
  });
}

function makeProgress(
  libraryId: string,
  phase: IndexProgress["phase"],
  overrides: Partial<IndexProgress> = {},
): IndexProgress {
  return {
    libraryId,
    phase,
    total: 3,
    completed: phase === "complete" ? 3 : 1,
    unchanged: 0,
    indexed: phase === "complete" ? 3 : 0,
    noText: 0,
    skippedOther: 0,
    failed: 0,
    removed: 0,
    currentName: null,
    elapsedMs: 500,
    message: null,
    ...overrides,
  };
}

function previewResponse(paths: string[]): PreviewSourcesResponse {
  return {
    items: paths.map((input) => ({
      input,
      resolvedPath: input,
      kind: "folder" as const,
      displayName: "New",
      isNetwork: false,
      format: null,
      supportedCount: 1,
      unsupportedCount: 0,
      totalBytes: 100,
      warning: null,
      error: null,
    })),
    totalSupported: paths.length,
    totalUnsupported: 0,
    validCount: paths.length,
    addableCount: paths.length,
    newDocumentCount: paths.length,
    existingDocumentCount: 0,
    overlapDocumentCount: 0,
    overlaps: [],
    skipped: [],
  };
}

function addResultFor(library: LibrarySummary, needsIndexing = false): AddSourcesResponse {
  return {
    library,
    addedSources: [
      {
        id: `source-${library.id}`,
        libraryId: library.id,
        kind: "folder",
        path: "C:\\Docs\\New",
        displayName: "New",
        includeSubfolders: true,
        isNetwork: false,
        lastStatus: "available",
        lastCheckedAt: null,
        lastError: null,
        createdAt: "2026-12-27T00:00:00.000Z",
      },
    ],
    skipped: [],
    totalAddedDocuments: 1,
    needsIndexing,
  };
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((onResolve, onReject) => {
    resolve = onResolve;
    reject = onReject;
  });
  return { promise, resolve, reject };
}

async function flushAsync(rounds = 10) {
  for (let index = 0; index < rounds; index += 1) {
    await act(async () => {
      await Promise.resolve();
    });
  }
}

async function renderApp() {
  const result = render(<App />);
  await flushAsync();
  return result;
}

async function emitEvent(name: string, payload: unknown) {
  const handler = mocks.listeners.get(name);
  if (!handler) throw new Error(`No listener registered for ${name}`);
  await act(async () => {
    handler({ payload });
  });
  await flushAsync();
}

async function waitMs(ms: number) {
  await act(async () => {
    await new Promise((resolve) => window.setTimeout(resolve, ms));
  });
}

const sidebar = () => screen.getByRole("complementary", { name: "ClueDocs navigation" });

function sidebarLibraryButton(name: string): HTMLElement {
  const buttons = within(sidebar()).getAllByRole("button");
  const found = buttons.find(
    (button) =>
      button.classList.contains("library-item") &&
      button.querySelector(".sidebar-item-title")?.textContent === name,
  );
  if (!found) throw new Error(`Library row not found: ${name}`);
  return found;
}

const originalClientHeight = Object.getOwnPropertyDescriptor(HTMLElement.prototype, "clientHeight");
const originalClientWidth = Object.getOwnPropertyDescriptor(HTMLElement.prototype, "clientWidth");
const originalOffsetHeight = Object.getOwnPropertyDescriptor(HTMLElement.prototype, "offsetHeight");

beforeEach(() => {
  vi.resetAllMocks();
  window.localStorage.clear();
  Object.defineProperty(HTMLElement.prototype, "scrollIntoView", {
    configurable: true,
    writable: true,
    value: vi.fn(),
  });
  // Deterministic layout for the virtualized result list.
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
      return this.classList?.contains("result-virtual-row") ? 160 : 0;
    },
  });
  mocks.listeners.clear();
  mocks.listen.mockImplementation(async (name: string, handler: EventHandler) => {
    mocks.listeners.set(name, handler);
    return () => {
      if (mocks.listeners.get(name) === handler) mocks.listeners.delete(name);
    };
  });
  mocks.startIndex.mockImplementation(async (libraryId: string) => ({
    libraryId,
    started: true,
  }));
  mocks.listNonSearchable.mockResolvedValue([]);
  mocks.previewSources.mockImplementation(async (paths: string[]) => previewResponse(paths));
  mocks.getBlockPreview.mockImplementation(async (blockId: number) => {
    const document = makeDocument("doc-shared", "shared.txt", {
      libraryId: "lib-a",
      format: "txt",
      extension: "txt",
      relativePath: "shared.txt",
    });
    return {
      blockId,
      documentId: document.id,
      ordinal: 1,
      locator: { kind: "text_lines" as const, start_line: 1, end_line: 1 },
      locatorLabel: "Line 1",
      heading: null,
      rawText: "before signal after",
      document,
    };
  });
});

afterEach(() => {
  cleanup();
});

afterAll(() => {
  for (const [name, descriptor] of [
    ["clientHeight", originalClientHeight],
    ["clientWidth", originalClientWidth],
    ["offsetHeight", originalOffsetHeight],
  ] as const) {
    if (descriptor) Object.defineProperty(HTMLElement.prototype, name, descriptor);
    else delete (HTMLElement.prototype as unknown as Record<string, unknown>)[name];
  }
});

describe("Explicit workspace scope", () => {
  it("renders the combined workspace only from an explicit all_libraries scope with coverage, waiting, mixed statuses and combined recent searches", async () => {
    const overview = makeOverview({
      mixedStatuses: [
        {
          representativeDocumentId: "doc-shared",
          displayName: "shared.txt",
          relativePath: "shared/shared.txt",
          status: "indexed",
          versionMismatch: false,
          owners: [
            { libraryId: "lib-a", documentId: "doc-a-shared", status: "indexed" },
            { libraryId: "lib-b", documentId: "doc-b-shared", status: "pending" },
          ],
        },
      ],
    });
    mocks.bootstrap.mockResolvedValue(combinedBootstrap({ combinedOverview: overview }));

    await renderApp();
    expect(screen.getByRole("heading", { level: 1, name: "All libraries" })).toBeInTheDocument();
    const home = screen.getByTestId("combined-home");
    expect(home).toHaveTextContent("6 documents ready to search");
    expect(home).toHaveTextContent("2 files"); // pending 1 + changed 1
    expect(home).toHaveTextContent("1 pending · 1 changed");
    expect(home).toHaveTextContent("8 documents");
    expect(home).toHaveTextContent("2.0 KB of file bytes, counted once per document");
    expect(home).toHaveTextContent("3 source registrations");
    expect(home).toHaveTextContent("2 distinct source paths · registrations are counted separately");
    // Covered once with both owners; the indexed path has a waiting owner.
    const chips = within(home).getAllByTestId("combined-owner-chip");
    expect(chips.map((chip) => chip.textContent)).toEqual([
      "Alpha · Searchable",
      "Beta · Waiting to index",
    ]);
    // Recent searches stay in the same scope.
    expect(within(home).getByRole("button", { name: /Combined tree/ })).toBeInTheDocument();
    expect(within(home).queryByRole("button", { name: /Alpha tree/ })).toBeNull();
    // Combined composer says All libraries and is enabled with searchable content.
    expect(screen.getByText("All 6 documents · All libraries")).toBeInTheDocument();
    expect(screen.getByLabelText("Search query")).toBeEnabled();

    const combinedRow = within(sidebar()).getByTestId("sidebar-all-libraries");
    const rowButton = within(combinedRow).getByRole("button", { name: /^All libraries/ });
    expect(rowButton).toHaveTextContent("Combined · 2 libraries · 6 searchable documents");
    expect(rowButton).toHaveAttribute("aria-current", "page");
    expect(within(sidebar()).getByRole("button", { name: /^Combined tree/ })).toBeInTheDocument();
    // No physical library is marked as the context.
    expect(sidebarLibraryButton("Alpha")).not.toHaveClass("is-context");
    expect(mocks.getStageView).not.toHaveBeenCalled();
    expect(mocks.runSearch).not.toHaveBeenCalled();
  });

  it("honours an explicit empty scope even when libraries remain, and keeps physical library scope on the member workspace", async () => {
    mocks.bootstrap.mockResolvedValueOnce(
      combinedBootstrap({ activeScope: { kind: "empty" }, combinedOverview: undefined }),
    );
    const { unmount } = await renderApp();
    expect(screen.getByRole("heading", { name: "Add your first sources" })).toBeInTheDocument();
    expect(screen.queryByTestId("combined-home")).toBeNull();
    unmount();

    mocks.bootstrap.mockResolvedValueOnce(
      physicalBootstrap({ active: alpha, activeInv: null, investigations: [alphaSummary, combinedSummary] }),
    );
    await renderApp();
    expect(screen.getByRole("heading", { level: 1, name: "Alpha" })).toBeInTheDocument();
    expect(screen.queryByTestId("combined-home")).toBeNull();
    expect(sidebarLibraryButton("Alpha")).toHaveClass("is-context");
    // Combined saved searches stay pinned under All libraries, not under the member.
    const combinedRow = within(sidebar()).getByTestId("sidebar-all-libraries");
    expect(within(combinedRow).queryByRole("button", { name: /^Alpha tree/ })).toBeNull();
    expect(
      within(sidebar()).getByRole("list", { name: "Saved searches in Alpha" }),
    ).toBeInTheDocument();
  });
});

describe("Combined search request scope and labels", () => {
  it("sends all_libraries with a null library id from the combined home and shows owners on rows, tree and evidence", async () => {
    const researchA = makeLibrary("lib-a", "Research", {
      coverage: coverage({ searchable: 4, totalDocuments: 5, totalLocations: 6 }),
      sourceCount: 2,
    });
    const researchB = makeLibrary("lib-b", "Research", {
      coverage: coverage({ searchable: 2, totalDocuments: 3, totalLocations: 3 }),
    });
    const overview = makeOverview({
      coverage: coverage({ searchable: 6, totalDocuments: 8, totalLocations: 9 }),
    });
    mocks.bootstrap.mockResolvedValue(
      combinedBootstrap({
        libraries: [researchA, researchB],
        investigations: [combinedSummary],
        combinedOverview: overview,
      }),
    );
    const inv = combinedInvestigation("stage-all");
    mocks.runSearch.mockResolvedValue({
      investigation: inv,
      stageResult: overlapResult(),
      activeStageId: "stage-all",
      undoAvailable: true,
      notice: null,
    });

    await renderApp();
    const input = screen.getByLabelText("Search query");
    fireEvent.change(input, { target: { value: "signal" } });
    fireEvent.click(screen.getByRole("button", { name: "Find in all indexed documents" }));
    await waitFor(() => expect(mocks.runSearch).toHaveBeenCalledTimes(1));
    expect(mocks.runSearch).toHaveBeenCalledWith({
      investigationId: null,
      ownerKind: "all_libraries",
      libraryId: null,
      query: "signal",
      mode: "exact",
      matchCase: false,
      target: { type: "global" },
    });

    // Combined results copy and owner badges with duplicate library names disambiguated by short id.
    await screen.findAllByTestId("result-document");
    expect(document.querySelector(".result-subline")).toHaveTextContent(
      "Searched all 6 searchable documents in All libraries",
    );
    expect(document.querySelector(".result-subline")).toHaveTextContent("2 removed");
    const sharedRow = screen
      .getAllByTestId("result-document")
      .find((row) => row.getAttribute("data-document-name") === "shared.txt") as HTMLElement;
    expect(within(sharedRow).getAllByTestId("result-owner-badge").map((badge) => badge.textContent)).toEqual([
      "Research (lib-a)",
      "Research (lib-b)",
    ]);
    expect(within(sharedRow).getByTestId("result-version-flag")).toHaveTextContent(
      "Owner versions differ",
    );
    // SearchTree root title and tree document rows also say All libraries and show owners.
    expect(screen.getByRole("button", { name: /All documents/ })).toHaveAttribute(
      "title",
      "All documents: all 6 searchable documents in All libraries",
    );
    if (screen.queryAllByTestId("tree-owner-badge").length === 0) {
      const disclosure = screen.getByRole("button", { name: /matched documents for “Signal”/ });
      if (disclosure.getAttribute("aria-expanded") === "false") fireEvent.click(disclosure);
    }
    const treeBadges = screen.getAllByTestId("tree-owner-badge").map((badge) => badge.textContent);
    expect(treeBadges).toContain("Research (lib-a)");
    expect(treeBadges).toContain("Research (lib-b)");
    expect(screen.getByTestId("tree-version-flag")).toHaveTextContent("Owner versions differ");
    // The default By-document group starts collapsed; expand the shared file,
    // then open its first location to inspect the representative hit.
    fireEvent.click(sharedRow);
    const sharedLocation = screen
      .getAllByTestId("result-location")
      .find((location) => location.getAttribute("data-card-document") === "doc-shared") as HTMLElement;
    fireEvent.click(sharedLocation.querySelector(".location-header") as HTMLElement);
    await waitFor(() => expect(mocks.getBlockPreview).toHaveBeenCalledWith(3));
    const evidence = await screen.findByRole("complementary", { name: "Evidence preview" });
    expect(
      within(evidence).getAllByTestId("evidence-owner-badge").map((badge) => badge.textContent),
    ).toEqual(["Research (lib-a)", "Research (lib-b)"]);
    expect(within(evidence).getByTestId("evidence-version-flag")).toHaveTextContent(
      "Owner versions differ",
    );
    fireEvent.click(within(evidence).getByRole("button", { name: /Open original/ }));
    await waitFor(() => expect(mocks.openOriginal).toHaveBeenCalledWith("doc-shared"));
    // Saved-search list keeps the combined tree under All libraries.
    expect(within(sidebar()).getByRole("button", { name: /^Combined tree/ })).toBeInTheDocument();
  });

  it("keeps the existing combined investigation owner for a narrowed request and uses combined labels for the root view", async () => {
    const inv = combinedInvestigation("stage-all");
    mocks.bootstrap.mockResolvedValue(
      combinedBootstrap({ activeInvestigation: inv, investigations: [combinedSummary, alphaSummary] }),
    );
    mocks.getStageView.mockResolvedValue({
      investigation: inv,
      stageResult: overlapResult(),
      notice: null,
    });
    mocks.runSearch.mockResolvedValue({
      investigation: combinedInvestigation("stage-child"),
      stageResult: childResult(),
      activeStageId: "stage-child",
      undoAvailable: true,
      notice: null,
    });

    await renderApp();
    await screen.findAllByTestId("result-document");
    const input = screen.getByLabelText("Search query");
    fireEvent.change(input, { target: { value: "invit" } });
    const narrow = screen.getByRole("button", { name: "Find within these 4 documents" });
    fireEvent.click(narrow);
    await waitFor(() => expect(mocks.runSearch).toHaveBeenCalledTimes(1));
    expect(mocks.runSearch).toHaveBeenCalledWith({
      investigationId: "inv-combined",
      ownerKind: "all_libraries",
      libraryId: null,
      query: "invit",
      mode: "exact",
      matchCase: false,
      target: { type: "narrow", after_stage_id: "stage-all" },
    });
    cleanup();

    // Root-selected combined investigation: no stage selected → root view copy.
    mocks.runSearch.mockReset();
    const rootInv = combinedInvestigation(null);
    mocks.bootstrap.mockResolvedValue(
      combinedBootstrap({ activeInvestigation: rootInv, investigations: [combinedSummary] }),
    );
    mocks.getStageView.mockReset();
    await renderApp();
    expect(screen.getByRole("heading", { name: "All 6 searchable documents in All libraries" })).toBeInTheDocument();
    expect(
      screen.getByText(/You’re viewing All libraries\. Enter a search above/),
    ).toBeInTheDocument();
    expect(screen.getByRole("button", { name: /All documents/ })).toHaveAttribute(
      "title",
      "All documents: all 6 searchable documents in All libraries",
    );
  });
});

describe("Add sources from All libraries", () => {
  it("opens with no destination preselected, commits to a chosen member and stays in the combined workspace", async () => {
    mocks.bootstrap.mockResolvedValue(combinedBootstrap());
    mocks.addSources.mockResolvedValue(addResultFor(beta, true));
    await renderApp();
    fireEvent.click(screen.getAllByRole("button", { name: "Add files or folders" })[0]);
    const dialog = await screen.findByRole("dialog");
    expect(within(dialog).getByRole("radio", { name: "Add to Alpha" })).not.toBeChecked();
    expect(within(dialog).getByRole("radio", { name: "Add to Beta" })).not.toBeChecked();
    expect(within(dialog).getByRole("radio", { name: "Create a new library" })).not.toBeChecked();
    fireEvent.change(within(dialog).getByLabelText(/Folder or document path/i), {
      target: { value: "C:\\Docs\\New" },
    });
    // No destination → no preview request, no inferred destination.
    await waitMs(340);
    expect(mocks.previewSources).not.toHaveBeenCalled();
    expect(mocks.addSources).not.toHaveBeenCalled();

    fireEvent.click(within(dialog).getByRole("radio", { name: "Add to Beta" }));
    await waitFor(() =>
      expect(mocks.previewSources).toHaveBeenCalledWith(["C:\\Docs\\New"], true, "lib-b"),
    );
    const submit = await within(dialog).findByRole("button", { name: "Add 1 source to Beta" });
    await waitFor(() => expect(submit).toBeEnabled());
    fireEvent.click(submit);
    await waitFor(() => expect(mocks.addSources).toHaveBeenCalledTimes(1));
    expect(mocks.addSources).toHaveBeenCalledWith({
      libraryId: "lib-b",
      libraryName: null,
      paths: ["C:\\Docs\\New"],
      includeSubfolders: true,
    });
    await waitFor(() =>
      expect(screen.getByText(/Added 1 source to “Beta” · 1 document discovered · indexing started/)).toBeInTheDocument(),
    );
    await waitFor(() => expect(mocks.startIndex).toHaveBeenCalledWith("lib-b"));
    // The workspace stays combined and reports the committed destination.
    expect(screen.getByRole("heading", { level: 1, name: "All libraries" })).toBeInTheDocument();
    expect(screen.getByTestId("combined-home")).toBeInTheDocument();
    expect(screen.queryByRole("heading", { level: 1, name: "Beta" })).toBeNull();
  });

  it("switches to the newly created library after a create-from-All-libraries commit", async () => {
    mocks.bootstrap
      .mockResolvedValueOnce(combinedBootstrap())
      .mockResolvedValue(
        physicalBootstrap({
          libraries: [alpha, beta, gamma],
          active: gamma,
          activeInv: null,
          investigations: [combinedSummary, alphaSummary],
        }),
      );
    mocks.addSources.mockResolvedValue(addResultFor(gamma, false));
    await renderApp();
    fireEvent.click(screen.getAllByRole("button", { name: "Add files or folders" })[0]);
    const dialog = await screen.findByRole("dialog");
    fireEvent.click(within(dialog).getByRole("radio", { name: "Create a new library" }));
    fireEvent.change(within(dialog).getByLabelText(/Folder or document path/i), {
      target: { value: "C:\\Docs\\New" },
    });
    await waitFor(() =>
      expect(mocks.previewSources).toHaveBeenCalledWith(["C:\\Docs\\New"], true, null),
    );
    const nameInput = within(dialog).getByLabelText("New library name");
    fireEvent.change(nameInput, { target: { value: "Gamma" } });
    const submit = await within(dialog).findByRole("button", {
      name: "Create library Gamma with 1 source",
    });
    await waitFor(() => expect(submit).toBeEnabled());
    fireEvent.click(submit);
    await waitFor(() => expect(mocks.addSources).toHaveBeenCalledTimes(1));
    expect(mocks.addSources).toHaveBeenCalledWith({
      libraryId: null,
      libraryName: "Gamma",
      paths: ["C:\\Docs\\New"],
      includeSubfolders: true,
    });
    await waitFor(() =>
      expect(screen.getByRole("heading", { level: 1, name: "Gamma" })).toBeInTheDocument(),
    );
    // Multi-library navigation returns; the new library is the selected member.
    expect(within(sidebar()).getByTestId("sidebar-all-libraries")).toBeInTheDocument();
    expect(screen.queryByTestId("combined-home")).toBeNull();
  });
});

describe("Refresh All libraries", () => {
  it("refreshes members sequentially, locks combined search while active, suppresses mid-queue reconciliation and reconciles once at the end", async () => {
    mocks.bootstrap.mockResolvedValue(combinedBootstrap());
    await renderApp();
    expect(mocks.bootstrap).toHaveBeenCalledTimes(1);
    const header = screen.getByRole("banner");
    fireEvent.click(within(header).getByRole("button", { name: /Refresh All libraries/ }));
    await waitFor(() => expect(mocks.startIndex).toHaveBeenCalledTimes(1));
    expect(mocks.startIndex).toHaveBeenLastCalledWith("lib-a");
    const panel = screen.getByTestId("combined-refresh-panel");
    expect(panel).toHaveAttribute("data-phase", "running");
    expect(panel).toHaveTextContent("Member 1 of 2: Alpha");
    // Search is locked while any member is indexing.
    expect(screen.getByLabelText("Search query")).toBeDisabled();
    expect(
      screen.getByText("A library is indexing. Search over All libraries becomes available as soon as this refresh finishes."),
    ).toBeInTheDocument();

    await emitEvent("index-progress", makeProgress("lib-a", "indexing", { completed: 1, total: 3 }));
    expect(panel).toHaveTextContent("3 files in this library · 1 checked");
    expect(mocks.startIndex).toHaveBeenCalledTimes(1);
    expect(mocks.bootstrap).toHaveBeenCalledTimes(1); // no mid-queue reconcile

    await emitEvent("index-progress", makeProgress("lib-a", "complete", { completed: 3, total: 3 }));
    await waitFor(() => expect(mocks.startIndex).toHaveBeenCalledTimes(2));
    expect(mocks.startIndex).toHaveBeenLastCalledWith("lib-b");
    expect(mocks.bootstrap).toHaveBeenCalledTimes(1); // terminal event suppressed during queue
    expect(panel).toHaveTextContent("Member 2 of 2: Beta");
    // Trailing finish for the completed first member does not reconcile or start anything.
    await emitEvent("index-finished", "lib-a");
    expect(mocks.startIndex).toHaveBeenCalledTimes(2);
    expect(mocks.bootstrap).toHaveBeenCalledTimes(1);

    await emitEvent("index-progress", makeProgress("lib-b", "indexing", { completed: 1, total: 2 }));
    await emitEvent("index-progress", makePickProgress("lib-b"));
    await emitEvent("index-progress", makeProgress("lib-b", "complete", { completed: 2, total: 2 }));
    await waitFor(() => expect(mocks.bootstrap).toHaveBeenCalledTimes(2));
    await waitFor(() =>
      expect(screen.getByTestId("combined-refresh-panel")).toHaveAttribute("data-phase", "completed"),
    );
    expect(screen.getByTestId("combined-refresh-panel")).toHaveTextContent(
      "Refreshed 2 of 2 libraries.",
    );
    // Trailing finish after settlement does not reconcile again.
    await emitEvent("index-finished", "lib-b");
    expect(mocks.bootstrap).toHaveBeenCalledTimes(2);
    expect(screen.getByLabelText("Search query")).toBeEnabled();
    // One job at a time, sorted member order.
    expect(mocks.startIndex.mock.calls.map((call) => call[0])).toEqual(["lib-a", "lib-b"]);
  });

  it("pauses, resumes and cancels the queue, clearing remaining members and settling only on the cancelled member's terminal", async () => {
    mocks.bootstrap.mockResolvedValue(combinedBootstrap());
    await renderApp();
    fireEvent.click(
      within(screen.getByRole("banner")).getByRole("button", { name: /Refresh All libraries/ }),
    );
    await waitFor(() => expect(mocks.startIndex).toHaveBeenCalledWith("lib-a"));
    const panel = () => screen.getByTestId("combined-refresh-panel");
    fireEvent.click(within(panel()).getByRole("button", { name: /Pause/ }));
    await waitFor(() => expect(mocks.pauseIndex).toHaveBeenCalledWith(true));
    await waitFor(() => expect(panel()).toHaveAttribute("data-phase", "paused"));
    fireEvent.click(within(panel()).getByRole("button", { name: /Resume/ }));
    await waitFor(() => expect(mocks.pauseIndex).toHaveBeenCalledWith(false));
    await waitFor(() => expect(panel()).toHaveAttribute("data-phase", "running"));

    fireEvent.click(within(panel()).getByRole("button", { name: /Cancel/ }));
    await waitFor(() => expect(mocks.cancelIndex).toHaveBeenCalledTimes(1));
    await waitFor(() => expect(panel()).toHaveAttribute("data-phase", "cancelled"));
    expect(panel()).toHaveTextContent("2 cancelled");
    expect(mocks.startIndex).toHaveBeenCalledTimes(1);
    expect(mocks.startIndex).not.toHaveBeenCalledWith("lib-b");
    // The native cancel only sets a flag: no reconcile may run until the worker
    // reports its terminal state after committing any completed documents.
    expect(mocks.bootstrap).toHaveBeenCalledTimes(1);
    // The terminal for the cancelled member settles the queue and reconciles once.
    await emitEvent("index-progress", makeProgress("lib-a", "cancelled", { completed: 1, total: 3 }));
    await waitFor(() => expect(mocks.bootstrap).toHaveBeenCalledTimes(2));
    await waitFor(() => expect(screen.getByLabelText("Search query")).toBeEnabled());
    // The trailing index-finished for the settled cancellation does not reconcile again.
    await emitEvent("index-finished", "lib-a");
    expect(mocks.bootstrap).toHaveBeenCalledTimes(2);
    expect(screen.getByLabelText("Search query")).toBeEnabled();
    // No partial success reported as complete.
    expect(screen.getByTestId("combined-refresh-panel")).toHaveAttribute("data-phase", "cancelled");
  });

  it("reconciles exactly once against committed state when the cancelled member's terminal is deferred and index-finished arrives while the settle refresh is in flight", async () => {
    const committed = combinedBootstrap({
      combinedOverview: makeOverview({
        searchableDocuments: 7,
        coverage: coverage({
          searchable: 7,
          pending: 0,
          changed: 0,
          totalDocuments: 8,
          totalLocations: 9,
          totalBytes: 2048,
        }),
      }),
    });
    mocks.bootstrap.mockResolvedValueOnce(combinedBootstrap());
    await renderApp();
    expect(mocks.bootstrap).toHaveBeenCalledTimes(1);
    fireEvent.click(
      within(screen.getByRole("banner")).getByRole("button", { name: /Refresh All libraries/ }),
    );
    await waitFor(() => expect(mocks.startIndex).toHaveBeenCalledWith("lib-a"));
    const panel = () => screen.getByTestId("combined-refresh-panel");
    fireEvent.click(within(panel()).getByRole("button", { name: /Cancel/ }));
    await waitFor(() => expect(mocks.cancelIndex).toHaveBeenCalledTimes(1));
    await waitFor(() => expect(panel()).toHaveAttribute("data-phase", "cancelled"));
    expect(panel()).toHaveTextContent("2 cancelled");
    // Nothing has settled or reconciled yet: the worker is still committing.
    expect(mocks.bootstrap).toHaveBeenCalledTimes(1);
    expect(mocks.startIndex).toHaveBeenCalledTimes(1);

    // The cancelled member's terminal starts the one settle reconcile, whose
    // bootstrap is deliberately left pending while the trailing event arrives.
    let resolveBootstrap!: (value: Bootstrap) => void;
    mocks.bootstrap.mockImplementationOnce(
      () =>
        new Promise<Bootstrap>((resolve) => {
          resolveBootstrap = resolve;
        }),
    );
    await emitEvent(
      "index-progress",
      makeProgress("lib-a", "cancelled", { completed: 1, total: 3 }),
    );
    await waitFor(() => expect(mocks.bootstrap).toHaveBeenCalledTimes(2));
    expect(mocks.startIndex).toHaveBeenCalledTimes(1);
    expect(mocks.startIndex).not.toHaveBeenCalledWith("lib-b");
    // The trailing index-finished arrives while the settle refresh is in flight.
    await emitEvent("index-finished", "lib-a");
    expect(mocks.bootstrap).toHaveBeenCalledTimes(2);
    expect(mocks.getStageView).not.toHaveBeenCalled();

    // Resolving the in-flight bootstrap publishes the committed state exactly once.
    await act(async () => {
      resolveBootstrap(committed);
      await Promise.resolve();
    });
    await flushAsync();
    await waitFor(() =>
      expect(screen.getByTestId("combined-home")).toHaveTextContent("7 documents ready to search"),
    );
    expect(mocks.bootstrap).toHaveBeenCalledTimes(2);
    expect(mocks.startIndex).toHaveBeenCalledTimes(1);
    expect(screen.getByLabelText("Search query")).toBeEnabled();
    expect(panel()).toHaveAttribute("data-phase", "cancelled");
    await waitFor(() => expect(panel()).toHaveTextContent("Refreshing All libraries was cancelled."));
  });

  it("does not let a trailing index-finished from a cancelled run complete the same member in a consecutive queue", async () => {
    mocks.bootstrap.mockResolvedValue(combinedBootstrap());
    await renderApp();
    const header = screen.getByRole("banner");
    const panel = () => screen.getByTestId("combined-refresh-panel");
    fireEvent.click(within(header).getByRole("button", { name: /Refresh All libraries/ }));
    await waitFor(() => expect(mocks.startIndex).toHaveBeenCalledTimes(1));
    expect(mocks.startIndex).toHaveBeenLastCalledWith("lib-a");
    fireEvent.click(within(panel()).getByRole("button", { name: /Cancel/ }));
    await waitFor(() => expect(mocks.cancelIndex).toHaveBeenCalledTimes(1));
    await emitEvent(
      "index-progress",
      makeProgress("lib-a", "cancelled", { completed: 1, total: 3 }),
    );
    await waitFor(() => expect(mocks.bootstrap).toHaveBeenCalledTimes(2));
    await waitFor(() => expect(screen.getByLabelText("Search query")).toBeEnabled());
    await waitFor(() =>
      expect(within(header).getByRole("button", { name: /Refresh All libraries/ })).toBeEnabled(),
    );

    // Start a fresh run for the same member before the cancelled run's
    // trailing index-finished has arrived.
    fireEvent.click(within(header).getByRole("button", { name: /Refresh All libraries/ }));
    await waitFor(() => expect(mocks.startIndex).toHaveBeenCalledTimes(2));
    expect(mocks.startIndex).toHaveBeenLastCalledWith("lib-a");
    expect(panel()).toHaveAttribute("data-phase", "running");
    await emitEvent("index-finished", "lib-a");
    // The stale trailing finish must neither complete the new lib-a job nor
    // start Beta nor trigger another reconcile.
    expect(mocks.startIndex).toHaveBeenCalledTimes(2);
    expect(mocks.startIndex).not.toHaveBeenCalledWith("lib-b");
    expect(panel()).toHaveTextContent("Member 1 of 2: Alpha");
    expect(panel()).toHaveAttribute("data-phase", "running");
    expect(mocks.bootstrap).toHaveBeenCalledTimes(2);

    // The new run's own terminal continues the queue normally.
    await emitEvent("index-progress", makeProgress("lib-a", "complete", { completed: 3, total: 3 }));
    await waitFor(() => expect(mocks.startIndex).toHaveBeenCalledTimes(3));
    expect(mocks.startIndex).toHaveBeenLastCalledWith("lib-b");
    await emitEvent("index-progress", makeProgress("lib-b", "complete", { completed: 2, total: 2 }));
    await waitFor(() => expect(mocks.bootstrap).toHaveBeenCalledTimes(3));
    await waitFor(() => expect(panel()).toHaveAttribute("data-phase", "completed"));
  });

  it("identifies a failed member, stops the queue and retries the failed work on demand", async () => {
    mocks.bootstrap.mockResolvedValue(combinedBootstrap());
    await renderApp();
    fireEvent.click(
      within(screen.getByRole("banner")).getByRole("button", { name: /Refresh All libraries/ }),
    );
    await waitFor(() => expect(mocks.startIndex).toHaveBeenCalledWith("lib-a"));
    await emitEvent(
      "index-progress",
      makeProgress("lib-a", "error", { message: "Disk unavailable" }),
    );
    await waitFor(() =>
      expect(screen.getByTestId("combined-refresh-panel")).toHaveAttribute("data-phase", "failed"),
    );
    const panel = () => screen.getByTestId("combined-refresh-panel");
    expect(panel()).toHaveTextContent("Refreshing “Alpha” failed: Disk unavailable");
    expect(mocks.startIndex).toHaveBeenCalledTimes(1);
    expect(mocks.startIndex).not.toHaveBeenCalledWith("lib-b");
    await waitFor(() => expect(mocks.bootstrap).toHaveBeenCalledTimes(2));

    fireEvent.click(within(panel()).getByRole("button", { name: /Retry failed/ }));
    await waitFor(() => expect(mocks.startIndex).toHaveBeenCalledTimes(2));
    expect(mocks.startIndex).toHaveBeenLastCalledWith("lib-a");
    expect(panel()).toHaveAttribute("data-phase", "running");
    await emitEvent("index-progress", makeProgress("lib-a", "complete", { completed: 3, total: 3 }));
    await waitFor(() => expect(mocks.startIndex).toHaveBeenCalledTimes(3));
    expect(mocks.startIndex).toHaveBeenLastCalledWith("lib-b");
    await emitEvent("index-progress", makeProgress("lib-b", "complete", { completed: 2, total: 2 }));
    await waitFor(() => expect(panel()).toHaveAttribute("data-phase", "completed"));
    expect(panel()).toHaveTextContent("Refreshed 2 of 2 libraries.");
    await waitFor(() => expect(mocks.bootstrap).toHaveBeenCalledTimes(3));
  });

  it("does not reset an unrelated member's open search, draft, results or evidence while another member is refreshing", async () => {
    const inv = alphaInvestigation();
    mocks.bootstrap
      .mockResolvedValueOnce(combinedBootstrap())
      .mockResolvedValueOnce(
        physicalBootstrap({ active: alpha, activeInv: null, investigations: [combinedSummary, alphaSummary] }),
      )
      .mockResolvedValue(
        physicalBootstrap({
          active: alpha,
          activeInv: inv,
          investigations: [combinedSummary, alphaSummary],
        }),
      );
    mocks.activateLibrary.mockResolvedValue(undefined);
    mocks.openInvestigation.mockResolvedValue(inv);
    mocks.getStageView.mockResolvedValue({
      investigation: inv,
      stageResult: alphaResult(),
      notice: null,
    });
    await renderApp();
    fireEvent.click(
      within(screen.getByRole("banner")).getByRole("button", { name: /Refresh All libraries/ }),
    );
    await waitFor(() => expect(mocks.startIndex).toHaveBeenCalledWith("lib-a"));

    // Switch to the physical Alpha library and open its own saved search.
    fireEvent.click(sidebarLibraryButton("Alpha"));
    await waitFor(() => expect(screen.getByRole("heading", { level: 1, name: "Alpha" })).toBeInTheDocument());
    fireEvent.click(within(sidebar()).getByRole("button", { name: /^Alpha tree/ }));
    await waitFor(() => expect(mocks.openInvestigation).toHaveBeenCalledWith("inv-alpha"));
    await screen.findAllByTestId("result-document");
    const input = screen.getByLabelText("Search query");
    fireEvent.change(input, { target: { value: "draft text" } });
    // Open evidence from the physical Alpha result (By document, collapsed by default).
    fireEvent.click(screen.getAllByTestId("result-document")[0]);
    fireEvent.click(screen.getAllByTestId("result-location")[0].querySelector(".location-header") as HTMLElement);
    await screen.findByRole("complementary", { name: "Evidence preview" });
    const bootstrapBefore = mocks.bootstrap.mock.calls.length;

    // Alpha's job finishes; the queue starts Beta and Beta reports progress.
    await emitEvent("index-progress", makeProgress("lib-a", "complete", { completed: 3, total: 3 }));
    await waitFor(() => expect(mocks.startIndex).toHaveBeenLastCalledWith("lib-b"));
    expect(mocks.bootstrap.mock.calls.length).toBe(bootstrapBefore);
    await emitEvent("index-progress", makeProgress("lib-b", "indexing", { completed: 1, total: 2 }));
    // Intermediate progress from the other member neither reloads nor locks the
    // physical Alpha workspace: draft, results and open evidence stay put.
    expect(mocks.bootstrap.mock.calls.length).toBe(bootstrapBefore);
    expect(screen.getByLabelText("Search query")).toHaveValue("draft text");
    expect(screen.getByLabelText("Search query")).toBeEnabled();
    expect(screen.getByRole("complementary", { name: "Evidence preview" })).toBeInTheDocument();
    expect(screen.getAllByTestId("result-document").length).toBeGreaterThanOrEqual(1);

    await emitEvent("index-progress", makeProgress("lib-b", "complete", { completed: 2, total: 2 }));
    // The queue settles and reconciles exactly once against committed state.
    await waitFor(() => expect(mocks.bootstrap.mock.calls.length).toBe(bootstrapBefore + 1));
    await flushAsync();
    expect(mocks.bootstrap.mock.calls.length).toBe(bootstrapBefore + 1);
    // The draft survives that single reconcile; the job lock is gone.
    expect(screen.getByLabelText("Search query")).toHaveValue("draft text");
    expect(screen.getByLabelText("Search query")).toBeEnabled();
  });
});

function makePickProgress(libraryId: string): IndexProgress {
  return makeProgress(libraryId, "indexing", { completed: 2, total: 2 });
}

describe("Stale async responses", () => {
  it("discards a search response that resolves after the user switched scope", async () => {
    const search = deferred<{
      investigation: InvestigationDetail;
      stageResult: StageResult;
      activeStageId: string;
      undoAvailable: boolean;
      notice: string | null;
    }>();
    mocks.bootstrap
      .mockResolvedValueOnce(combinedBootstrap())
      .mockResolvedValueOnce(physicalBootstrap({ active: alpha, activeInv: null }));
    mocks.activateLibrary.mockResolvedValue(undefined);
    mocks.runSearch.mockReturnValue(search.promise);
    await renderApp();
    fireEvent.change(screen.getByLabelText("Search query"), { target: { value: "signal" } });
    fireEvent.click(screen.getByRole("button", { name: "Find in all indexed documents" }));
    await waitFor(() => expect(mocks.runSearch).toHaveBeenCalledTimes(1));

    fireEvent.click(sidebarLibraryButton("Alpha"));
    await waitFor(() => expect(screen.getByRole("heading", { level: 1, name: "Alpha" })).toBeInTheDocument());
    expect(mocks.activateLibrary).toHaveBeenCalledWith("lib-a");

    await act(async () => {
      search.resolve({
        investigation: combinedInvestigation("stage-all"),
        stageResult: overlapResult(),
        activeStageId: "stage-all",
        undoAvailable: true,
        notice: null,
      });
    });
    await flushAsync();
    // The stale combined search must not replace the newly selected library.
    expect(screen.getByRole("heading", { level: 1, name: "Alpha" })).toBeInTheDocument();
    expect(screen.queryByTestId("result-document")).toBeNull();
    expect(screen.queryByRole("navigation", { name: "Search tree" })).toBeNull();
  });

  it("discards a stage view that resolves after switching to another library", async () => {
    let phase: "combined-home" | "combined-inv" | "alpha" = "combined-home";
    mocks.bootstrap.mockImplementation(async () => {
      if (phase === "combined-home") return combinedBootstrap();
      if (phase === "combined-inv") {
        return combinedBootstrap({
          activeInvestigation: combinedInvestigation("stage-all"),
          investigations: [combinedSummary],
        });
      }
      return physicalBootstrap({ active: alpha, activeInv: null, investigations: [alphaSummary] });
    });
    const stageView = deferred<{
      investigation: InvestigationDetail;
      stageResult: StageResult;
      notice: string | null;
    }>();
    mocks.openInvestigation.mockImplementation(async () => {
      phase = "combined-inv";
      return combinedInvestigation("stage-all");
    });
    mocks.activateLibrary.mockImplementation(async () => {
      phase = "alpha";
    });
    mocks.getStageView.mockReturnValue(stageView.promise);
    await renderApp();
    fireEvent.click(within(sidebar()).getByRole("button", { name: /^Combined tree/ }));
    await waitFor(() => expect(mocks.getStageView).toHaveBeenCalledWith("stage-all"));
    await waitFor(() => expect(screen.getByRole("button", { name: /Search tree/ })).toBeInTheDocument());

    fireEvent.click(sidebarLibraryButton("Alpha"));
    await waitFor(() => expect(screen.getByRole("heading", { level: 1, name: "Alpha" })).toBeInTheDocument());

    await act(async () => {
      stageView.resolve({
        investigation: combinedInvestigation("stage-all"),
        stageResult: overlapResult(),
        notice: null,
      });
    });
    await flushAsync();
    expect(screen.getByRole("heading", { level: 1, name: "Alpha" })).toBeInTheDocument();
    expect(screen.queryByTestId("result-document")).toBeNull();
    expect(screen.queryByRole("navigation", { name: "Search tree" })).toBeNull();
  });

  it("discards an older bootstrap response that resolves after a newer scope selection", async () => {
    const staleBootstrap = deferred<Bootstrap>();
    let call = 0;
    mocks.bootstrap.mockImplementation(async () => {
      call += 1;
      if (call === 1) return combinedBootstrap();
      if (call === 2) return staleBootstrap.promise;
      return physicalBootstrap({ active: alpha, activeInv: null });
    });
    mocks.activateLibrary.mockResolvedValue(undefined);
    await renderApp();
    fireEvent.click(
      within(screen.getByRole("banner")).getByRole("button", { name: /Refresh All libraries/ }),
    );
    await waitFor(() => expect(mocks.startIndex).toHaveBeenCalledWith("lib-a"));
    await emitEvent("index-progress", makeProgress("lib-a", "complete", { completed: 3, total: 3 }));
    await waitFor(() => expect(mocks.startIndex).toHaveBeenCalledWith("lib-b"));
    await emitEvent("index-progress", makeProgress("lib-b", "complete", { completed: 2, total: 2 }));
    // Queue settled: its single reconcile bootstrap call is in flight.
    await waitFor(() => expect(mocks.bootstrap).toHaveBeenCalledTimes(2));

    fireEvent.click(sidebarLibraryButton("Alpha"));
    await waitFor(() => expect(screen.getByRole("heading", { level: 1, name: "Alpha" })).toBeInTheDocument());

    // The older queue reconcile now resolves with combined data.
    await act(async () => {
      staleBootstrap.resolve(combinedBootstrap());
    });
    await flushAsync();
    expect(screen.getByRole("heading", { level: 1, name: "Alpha" })).toBeInTheDocument();
    expect(screen.queryByTestId("combined-home")).toBeNull();
  });

  it("discards an undo response that resolves after switching to another library", async () => {
    const undo = deferred<{
      investigation: InvestigationDetail;
      stageResult: StageResult;
      activeStageId: string;
      undoAvailable: boolean;
      notice: string | null;
    }>();
    const inv = alphaInvestigation();
    mocks.bootstrap
      .mockResolvedValueOnce(
        physicalBootstrap({ active: alpha, activeInv: inv, investigations: [alphaSummary] }),
      )
      .mockResolvedValueOnce(physicalBootstrap({ active: beta, activeInv: null, investigations: [alphaSummary] }));
    mocks.getStageView.mockResolvedValue({
      investigation: inv,
      stageResult: alphaResult(),
      notice: null,
    });
    mocks.activateLibrary.mockResolvedValue(undefined);
    mocks.undoLastAction.mockReturnValue(undo.promise);
    await renderApp();
    await screen.findAllByTestId("result-document");
    fireEvent.click(screen.getByRole("button", { name: /Undo edit/ }));
    await waitFor(() => expect(mocks.undoLastAction).toHaveBeenCalledWith("inv-alpha"));

    fireEvent.click(sidebarLibraryButton("Beta"));
    await waitFor(() => expect(screen.getByRole("heading", { level: 1, name: "Beta" })).toBeInTheDocument());

    await act(async () => {
      undo.resolve({
        investigation: alphaInvestigation(),
        stageResult: alphaResult(),
        activeStageId: "stage-alpha",
        undoAvailable: true,
        notice: null,
      });
    });
    await flushAsync();
    expect(screen.getByRole("heading", { level: 1, name: "Beta" })).toBeInTheDocument();
    expect(screen.queryByTestId("result-document")).toBeNull();
    expect(mocks.getStageView).toHaveBeenCalledTimes(1);
  });

  it("discards a delete response that resolves after switching to another library", async () => {
    const deletion = deferred<{
      activeInvestigation: InvestigationDetail | null;
      stageResult: StageResult | null;
      activeStageId: string | null;
      activeChanged: boolean;
    }>();
    const inv = alphaInvestigation();
    mocks.bootstrap
      .mockResolvedValueOnce(
        physicalBootstrap({ active: alpha, activeInv: inv, investigations: [alphaSummary] }),
      )
      .mockResolvedValue(physicalBootstrap({ active: beta, activeInv: null, investigations: [] }));
    mocks.getStageView.mockResolvedValue({
      investigation: inv,
      stageResult: alphaResult(),
      notice: null,
    });
    mocks.activateLibrary.mockResolvedValue(undefined);
    mocks.deleteInvestigation.mockReturnValue(deletion.promise);
    await renderApp();
    await screen.findAllByTestId("result-document");
    fireEvent.click(screen.getByRole("button", { name: "Delete saved search" }));
    const dialog = screen.getByRole("dialog");
    fireEvent.click(within(dialog).getByRole("button", { name: "Delete saved search" }));
    await waitFor(() => expect(mocks.deleteInvestigation).toHaveBeenCalledWith("inv-alpha"));

    fireEvent.click(sidebarLibraryButton("Beta"));
    await waitFor(() => expect(screen.getByRole("heading", { level: 1, name: "Beta" })).toBeInTheDocument());

    await act(async () => {
      deletion.resolve({
        activeInvestigation: alphaInvestigation(),
        stageResult: alphaResult(),
        activeStageId: "stage-alpha",
        activeChanged: true,
      });
    });
    await flushAsync();
    // The deletion's replacement view belongs to the old scope and is discarded.
    expect(screen.getByRole("heading", { level: 1, name: "Beta" })).toBeInTheDocument();
    expect(screen.queryByTestId("result-document")).toBeNull();
  });
});

describe("Combined dormancy and restoration", () => {
  it("hides All libraries below two members, explains retained combined searches, and restores access without auto-opening", async () => {
    const inv = combinedInvestigation("stage-all");
    let step = 0;
    mocks.bootstrap.mockImplementation(async () => {
      step += 1;
      if (step === 1) return combinedBootstrap();
      if (step === 2) {
        return physicalBootstrap({
          active: beta,
          activeInv: null,
          investigations: [combinedSummary, alphaSummary],
        });
      }
      if (step === 3) {
        // Member deleted: one library survives, combined summaries are dormant.
        return physicalBootstrap({
          libraries: [alpha],
          active: alpha,
          activeInv: null,
          investigations: [alphaSummary],
        });
      }
      if (step === 4) {
        return physicalBootstrap({
          libraries: [alpha, gamma],
          active: gamma,
          activeInv: null,
          investigations: [combinedSummary, alphaSummary],
        });
      }
      return combinedBootstrap({
        libraries: [alpha, gamma],
        combinedOverview: makeOverview({ libraryCount: 2, memberLibraryIds: ["lib-a", "lib-g"] }),
        activeInvestigation: inv,
        investigations: [combinedSummary, alphaSummary],
      });
    });
    mocks.activateLibrary.mockResolvedValue(undefined);
    mocks.deleteLibrary.mockResolvedValue(undefined);
    mocks.openInvestigation.mockResolvedValue(inv);
    mocks.getStageView.mockResolvedValue({
      investigation: inv,
      stageResult: overlapResult(),
      notice: null,
    });
    mocks.addSources.mockResolvedValue(addResultFor(gamma, false));
    await renderApp();
    expect(screen.getByRole("heading", { level: 1, name: "All libraries" })).toBeInTheDocument();
    expect(within(sidebar()).getByRole("button", { name: /^Combined tree/ })).toBeInTheDocument();

    // Select the member that will be deleted.
    fireEvent.click(sidebarLibraryButton("Beta"));
    await waitFor(() => expect(screen.getByRole("heading", { level: 1, name: "Beta" })).toBeInTheDocument());
    fireEvent.click(screen.getByRole("button", { name: "Delete library" }));
    const confirm = await screen.findByRole("dialog");
    expect(within(confirm).getByTestId("delete-library-combined-note")).toHaveTextContent(
      "Saved searches under All libraries are kept, not deleted.",
    );
    fireEvent.click(within(confirm).getByRole("button", { name: "Delete library" }));
    await waitFor(() => expect(mocks.deleteLibrary).toHaveBeenCalledWith("lib-b"));

    // Backend fallback: surviving library home; the combined entry disappears.
    await waitFor(() => expect(screen.getByRole("heading", { level: 1, name: "Alpha" })).toBeInTheDocument());
    expect(within(sidebar()).queryByTestId("sidebar-all-libraries")).toBeNull();
    expect(within(sidebar()).queryByRole("button", { name: /^Combined tree/ })).toBeNull();
    expect(screen.queryByTestId("combined-home")).toBeNull();

    // Add a second library again (create through the source dialog).
    fireEvent.click(within(sidebar()).getByRole("button", { name: "New library" }));
    const addDialog = await screen.findByRole("dialog");
    fireEvent.click(within(addDialog).getByRole("radio", { name: "Create a new library" }));
    fireEvent.change(within(addDialog).getByLabelText(/Folder or document path/i), {
      target: { value: "C:\\Docs\\Gamma" },
    });
    await waitFor(() =>
      expect(mocks.previewSources).toHaveBeenCalledWith(["C:\\Docs\\Gamma"], true, null),
    );
    const nameInput = within(addDialog).getByLabelText("New library name");
    fireEvent.change(nameInput, { target: { value: "Gamma" } });
    const createButton = await within(addDialog).findByRole("button", {
      name: "Create library Gamma with 1 source",
    });
    await waitFor(() => expect(createButton).toBeEnabled());
    fireEvent.click(createButton);
    await waitFor(() => expect(mocks.addSources).toHaveBeenCalledTimes(1));
    // The newly created library is the active workspace; the old combined search does not auto-open.
    await waitFor(() => expect(screen.getByRole("heading", { level: 1, name: "Gamma" })).toBeInTheDocument());
    expect(within(sidebar()).getByTestId("sidebar-all-libraries")).toBeInTheDocument();
    expect(within(sidebar()).getByRole("button", { name: /^Combined tree/ })).toBeInTheDocument();
    expect(screen.queryByTestId("combined-home")).toBeNull();
    expect(screen.queryByTestId("result-document")).toBeNull();
    expect(mocks.getStageView).not.toHaveBeenCalled();

    // Opening the dormant tree later reconciles against current membership and shows results.
    fireEvent.click(within(sidebar()).getByRole("button", { name: /^Combined tree/ }));
    await waitFor(() => expect(mocks.openInvestigation).toHaveBeenCalledWith("inv-combined"));
    await screen.findAllByTestId("result-document");
    expect(screen.getByRole("heading", { level: 1, name: "All libraries" })).toBeInTheDocument();
    expect(mocks.getStageView).toHaveBeenCalledWith("stage-all");
  });

  it("keeps the All-libraries saved-search retention note when deleting the last library even when no combined summary is visible", async () => {
    // Exactly one library, and the only visible saved search belongs to it.
    // Any All-libraries searches are dormant and absent from `investigations`.
    mocks.bootstrap.mockResolvedValue(
      physicalBootstrap({
        libraries: [alpha],
        active: alpha,
        investigations: [alphaSummary],
      }),
    );
    await renderApp();
    expect(within(sidebar()).queryByTestId("sidebar-all-libraries")).toBeNull();
    expect(within(sidebar()).queryByRole("button", { name: /Combined tree/ })).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Delete library" }));
    const confirm = await screen.findByRole("dialog");
    const note = within(confirm).getByTestId("delete-library-combined-note");
    expect(note).toHaveTextContent("Saved searches under All libraries are kept, not deleted.");
    expect(note).toHaveTextContent(
      "They stay dormant while fewer than two libraries remain and reappear here when two libraries are available again.",
    );
    expect(within(confirm).getByText(/This removes/)).toHaveTextContent(
      "This removes Alpha, its local search index, source list, and saved searches from ClueDocs.",
    );
  });
});

describe("No extra calls from disclosure and presentation", () => {
  it("keeps disclosure, mode switch and document filter free of search, stage, bootstrap and activation calls", async () => {
    const inv = combinedInvestigation("stage-all");
    mocks.bootstrap.mockResolvedValue(
      combinedBootstrap({ activeInvestigation: inv, investigations: [combinedSummary] }),
    );
    mocks.getStageView.mockResolvedValue({
      investigation: inv,
      stageResult: overlapResult(),
      notice: null,
    });
    await renderApp();
    await screen.findAllByTestId("result-document");
    await waitFor(() => expect(mocks.getStageView).toHaveBeenCalledTimes(1));
    const apiMock = api as unknown as Record<string, ReturnType<typeof vi.fn>>;
    const counts = () =>
      Object.fromEntries(
        Object.entries(apiMock).map(([name, fn]) => [name, fn.mock.calls.length]),
      );
    const before = counts();
    // Tree disclosure controls and result presentation mode.
    const treeNavigation = screen.getByRole("navigation", { name: "Search tree" });
    fireEvent.click(within(treeNavigation).getByRole("button", { name: "Collapse all" }));
    fireEvent.click(within(treeNavigation).getByRole("button", { name: "Show active path" }));
    const viewSwitch = screen.getByRole("group", { name: "Result view" });
    fireEvent.click(within(viewSwitch).getByRole("button", { name: "By document" }));
    fireEvent.click(within(viewSwitch).getByRole("button", { name: "Grouped excerpts" }));
    await flushAsync();
    expect(counts()).toEqual(before);
    expect(before.runSearch).toBe(0);
    expect(before.activateLibrary).toBe(0);
    expect(before.activateAllLibraries).toBe(0);
    expect(before.bootstrap).toBe(1);
    // Results remain visible: mode switches moved nothing back to empty.
    expect(screen.getAllByTestId("result-excerpt-file").length).toBeGreaterThanOrEqual(1);
  });
});

describe("Scope activation ordering", () => {
  it("serializes activations so a slow earlier activation cannot overwrite the last clicked library", async () => {
    const activationA = deferred<void>();
    let backend: "combined" | "lib-a" | "lib-b" = "combined";
    mocks.bootstrap.mockImplementation(async () => {
      if (backend === "lib-a") return physicalBootstrap({ active: alpha, activeInv: null });
      if (backend === "lib-b") return physicalBootstrap({ active: beta, activeInv: null });
      return combinedBootstrap();
    });
    mocks.activateLibrary.mockImplementation(async (id: string) => {
      if (id === "lib-a") {
        await activationA.promise;
        backend = "lib-a";
      } else if (id === "lib-b") {
        backend = "lib-b";
      }
    });
    await renderApp();
    fireEvent.click(sidebarLibraryButton("Alpha"));
    await waitFor(() => expect(mocks.activateLibrary).toHaveBeenCalledWith("lib-a"));
    fireEvent.click(sidebarLibraryButton("Beta"));
    await flushAsync();
    // The slow Alpha activation still holds the chain; Beta waits for it.
    expect(mocks.activateLibrary).toHaveBeenCalledTimes(1);
    await act(async () => {
      activationA.resolve();
    });
    await waitFor(() => expect(mocks.activateLibrary).toHaveBeenCalledTimes(2));
    expect(mocks.activateLibrary.mock.calls.map((call) => call[0])).toEqual(["lib-a", "lib-b"]);
    await waitFor(() =>
      expect(screen.getByRole("heading", { level: 1, name: "Beta" })).toBeInTheDocument(),
    );
    expect(screen.queryByRole("heading", { level: 1, name: "Alpha" })).toBeNull();
  });
});

describe("Representative and evidence safety", () => {
  it("clears evidence and reloads the representative document and block when the refreshed snapshot changes it", async () => {
    const inv = combinedInvestigation("stage-all");
    let refreshed = false;
    const refreshedResult = (): StageResult => {
      const group = overlapGroups().find(
        (candidate) => candidate.document.id === "doc-shared",
      ) as DocumentHitGroup;
      const newDocument = makeDocument("doc-shared-b", "shared.txt", {
        libraryId: "lib-b",
        format: "txt",
        extension: "txt",
        relativePath: "shared.txt",
      });
      const newShared = makeDocumentGroup(newDocument, [
        makeLocation(43, [signalOccurrence(13, 0)], { locatorLabel: "Line 1" }),
        makeLocation(44, [signalOccurrence(13, 8)], { locatorLabel: "Line 3" }),
      ]);
      newShared.ownerLibraryIds = ["lib-b"];
      const groups = overlapGroups().map((candidate) =>
        candidate.document.id === "doc-shared" ? newShared : candidate,
      );
      // Keep the fixture's shared metadata for the original snapshot only.
      expect(group.ownerLibraryIds).toEqual(["lib-a", "lib-b"]);
      return makeStageResult(groups, {
        query: "signal",
        stageId: "stage-all",
        investigationId: "inv-combined",
        scopeKind: "library",
        scopeDocumentCount: 6,
        matchedDocumentCount: 4,
        matchedLocationCount: 5,
        totalOccurrences: 6,
        removedDocumentCount: 2,
      });
    };
    mocks.bootstrap.mockImplementation(async () =>
      combinedBootstrap({ activeInvestigation: inv, investigations: [combinedSummary] }),
    );
    mocks.getStageView.mockImplementation(async () => ({
      investigation: inv,
      stageResult: refreshed ? refreshedResult() : overlapResult(),
      notice: null,
    }));
    await renderApp();
    await screen.findAllByTestId("result-document");
    const originalSharedRow = screen
      .getAllByTestId("result-document")
      .find((row) => row.getAttribute("data-document-name") === "shared.txt") as HTMLElement;
    fireEvent.click(originalSharedRow);
    fireEvent.click(
      screen
        .getAllByTestId("result-location")
        .find((location) => location.getAttribute("data-card-document") === "doc-shared")
        ?.querySelector(".location-header") as HTMLElement,
    );
    await screen.findByRole("complementary", { name: "Evidence preview" });
    await waitFor(() => expect(mocks.getBlockPreview).toHaveBeenCalledWith(3));

    // A refresh reconciles to a snapshot where the indexed representative of
    // shared.txt is Beta's document row with different block ids.
    fireEvent.click(screen.getByRole("button", { name: /Refresh All libraries/ }));
    await waitFor(() => expect(mocks.startIndex).toHaveBeenCalledWith("lib-a"));
    refreshed = true;
    await emitEvent("index-progress", makeProgress("lib-a", "complete", { completed: 3, total: 3 }));
    await waitFor(() => expect(mocks.startIndex).toHaveBeenLastCalledWith("lib-b"));
    await emitEvent("index-progress", makeProgress("lib-b", "complete", { completed: 2, total: 2 }));
    await waitFor(() => expect(mocks.getStageView).toHaveBeenCalledTimes(2));
    await flushAsync();
    // Evidence from the old representative is gone; the new owner is shown.
    expect(screen.queryByRole("complementary", { name: "Evidence preview" })).toBeNull();
    const newSharedRow = screen
      .getAllByTestId("result-document")
      .find((row) => row.getAttribute("data-document-name") === "shared.txt") as HTMLElement;
    expect(
      within(newSharedRow).getAllByTestId("result-owner-badge").map((badge) => badge.textContent),
    ).toEqual(["Beta"]);
    expect(within(newSharedRow).queryByTestId("result-version-flag")).toBeNull();
    // Opening the file again previews the new representative's actual block.
    mocks.getBlockPreview.mockClear();
    fireEvent.click(newSharedRow);
    fireEvent.click(
      screen
        .getAllByTestId("result-location")
        .find((location) => location.getAttribute("data-card-document") === "doc-shared-b")
        ?.querySelector(".location-header") as HTMLElement,
    );
    await waitFor(() => expect(mocks.getBlockPreview).toHaveBeenCalledWith(43));
    const evidence = await screen.findByRole("complementary", { name: "Evidence preview" });
    fireEvent.click(within(evidence).getByRole("button", { name: /Open original/ }));
    await waitFor(() => expect(mocks.openOriginal).toHaveBeenCalledWith("doc-shared-b"));
  });

  it("keeps copy and export covering the whole combined search while a tree document filter is active", async () => {
    const inv = combinedInvestigation("stage-all");
    mocks.bootstrap.mockResolvedValue(
      combinedBootstrap({ activeInvestigation: inv, investigations: [combinedSummary] }),
    );
    mocks.getStageView.mockResolvedValue({
      investigation: inv,
      stageResult: overlapResult(),
      notice: null,
    });
    mocks.pickCopyDestination.mockResolvedValue("C:\\Out");
    mocks.copyStageDocuments.mockResolvedValue({
      destDir: "C:\\Out",
      copied: [],
      skipped: [],
      errors: [],
      totalBytes: 0,
    });
    mocks.pickSaveDestination.mockResolvedValue("C:\\Out\\report.html");
    mocks.exportStage.mockResolvedValue({ path: "C:\\Out\\report.html", bytes: 100, rows: 5 });
    await renderApp();
    await screen.findAllByTestId("result-document");
    if (screen.queryAllByTestId("tree-document").length === 0) {
      const disclosure = screen.getByRole("button", { name: /matched documents for “Signal”/ });
      if (disclosure.getAttribute("aria-expanded") === "false") fireEvent.click(disclosure);
    }
    const sharedTreeDoc = screen
      .getAllByTestId("tree-document")
      .find((item) => item.getAttribute("data-document-id") === "doc-shared") as HTMLElement;
    fireEvent.click(within(sharedTreeDoc).getByRole("button"));
    expect(
      screen.getByText(/Copy and export still cover the whole search/),
    ).toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: /Copy documents/ }));
    await waitFor(() =>
      expect(mocks.copyStageDocuments).toHaveBeenCalledWith("stage-all", "C:\\Out"),
    );
    const exportButton = screen.getByRole("button", { name: /^Export/ });
    expect(exportButton).toBeEnabled();
    fireEvent.click(exportButton);
    fireEvent.click(screen.getByRole("menuitem", { name: /Evidence report/ }));
    await waitFor(() =>
      expect(mocks.exportStage).toHaveBeenCalledWith("stage-all", "html", "C:\\Out\\report.html"),
    );
    // The tree document filter is a view filter only; the export still names the whole search.
    expect(mocks.copyStageDocuments).toHaveBeenCalledTimes(1);
  });
});
