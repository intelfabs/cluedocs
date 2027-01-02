import { act, cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type {
  AddSourcesResponse,
  Bootstrap,
  CoverageSummary,
  IndexProgress,
  InvestigationDetail,
  InvestigationSummary,
  LibraryDetail,
  LibrarySummary,
  PreviewSourcesResponse,
  StageResult,
} from "../types";

type EventHandler = (event: { payload: unknown }) => void;

const mocks = vi.hoisted(() => ({
  listeners: new Map<string, (event: { payload: unknown }) => void>(),
  listen: vi.fn(),
  bootstrap: vi.fn(),
  previewSources: vi.fn(),
  addSources: vi.fn(),
  startIndex: vi.fn(),
  pauseIndex: vi.fn(),
  cancelIndex: vi.fn(),
  getStageView: vi.fn(),
  runSearch: vi.fn(),
  newInvestigationDraft: vi.fn(),
  activateLibrary: vi.fn(),
  openInvestigation: vi.fn(),
  renameLibrary: vi.fn(),
  deleteLibrary: vi.fn(),
  removeSource: vi.fn(),
  relinkSource: vi.fn(),
  renameInvestigation: vi.fn(),
  deleteInvestigation: vi.fn(),
  deleteStage: vi.fn(),
  setActiveStage: vi.fn(),
  undoLastAction: vi.fn(),
  getBlockPreview: vi.fn(),
  openOriginal: vi.fn(),
  openPdfPage: vi.fn(),
  copyStageDocuments: vi.fn(),
  exportStage: vi.fn(),
  citationsForStage: vi.fn(),
  listNonSearchable: vi.fn(),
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
    getStageView: mocks.getStageView,
    runSearch: mocks.runSearch,
    newInvestigationDraft: mocks.newInvestigationDraft,
    activateLibrary: mocks.activateLibrary,
    activateAllLibraries: vi.fn(),
    getCombinedOverview: vi.fn(),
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

const library: LibrarySummary = {
  id: "lib-1",
  name: "First Research",
  createdAt: "2026-12-27T00:00:00.000Z",
  updatedAt: "2026-12-27T00:00:00.000Z",
  indexRevision: 1,
  sourceCount: 1,
  lastIndexedAt: "2026-12-27T00:00:00.000Z",
  coverage,
};

const libraryDetail: LibraryDetail = {
  library,
  sources: [],
  coverage,
};

function makeBootstrap(overrides: Partial<Bootstrap> = {}): Bootstrap {
  const base: Omit<Bootstrap, "activeScope"> = {
    appVersion: "0.2.1",
    dataDir: "C:\\Temp\\ClueDocs",
    pdfiumAvailable: true,
    pdfiumMessage: "",
    libraries: [library],
    investigations: [],
    activeLibrary: libraryDetail,
    activeInvestigation: null,
    indexStatus: { running: false, libraryId: null, lastProgress: null },
  };
  const merged = { ...base, ...overrides } as Bootstrap;
  if (!overrides.activeScope) {
    if (merged.libraries.length === 0) merged.activeScope = { kind: "empty" };
    else if (
      merged.activeInvestigation?.ownerKind === "all_libraries" &&
      merged.libraries.length >= 2
    ) {
      merged.activeScope = { kind: "all_libraries" };
    } else if (merged.activeLibrary) {
      merged.activeScope = { kind: "library", library_id: merged.activeLibrary.library.id };
    } else {
      merged.activeScope = { kind: "library", library_id: merged.libraries[0].id };
    }
  }
  return merged;
}

function bootstrapWithSearchable(
  count: number,
  overrides: Partial<Bootstrap> = {},
): Bootstrap {
  const nextCoverage = {
    ...coverage,
    searchable: count,
    totalDocuments: count,
    totalLocations: count * 2,
  };
  const summary = { ...library, coverage: nextCoverage };
  const detail = { ...libraryDetail, library: summary, coverage: nextCoverage };
  return makeBootstrap({ libraries: [summary], activeLibrary: detail, ...overrides });
}

function deferred<T>() {
  let resolve!: (value: T | PromiseLike<T>) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((onResolve, onReject) => {
    resolve = onResolve;
    reject = onReject;
  });
  return { promise, resolve, reject };
}

function makeInvestigation(refreshNote: string | null = null): InvestigationDetail {
  return {
    id: "inv-1",
    libraryId: "lib-1",
    libraryName: library.name,
    ownerKind: "library",
    name: "Campaign wording",
    stages: [
      {
        id: "stage-post",
        investigationId: "inv-1",
        position: 1,
        query: "post",
        mode: "exact",
        matchCase: false,
        scopeKind: "library",
        parentStageId: null,
        scopeDocumentCount: 2,
        timestamp: "2026-12-27T00:00:00.000Z",
        matchedDocumentCount: 1,
        matchedLocationCount: 1,
        totalOccurrences: 1,
        removedDocumentCount: 0,
        formatBreakdown: [],
        libraryIndexRevision: 1,
      },
    ],
    activeStageId: "stage-post",
    undoAvailable: false,
    refreshNote,
    createdAt: "2026-12-27T00:00:00.000Z",
    updatedAt: "2026-12-27T00:00:00.000Z",
  };
}

function makeStageResult(): StageResult {
  return {
    stageId: "stage-post",
    investigationId: "inv-1",
    query: "post",
    mode: "exact",
    matchCase: false,
    scopeKind: "library",
    scopeDocumentCount: 2,
    matchedDocumentCount: 1,
    matchedLocationCount: 1,
    totalOccurrences: 1,
    removedDocumentCount: 0,
    formatBreakdown: [],
    groups: [],
  };
}

function makeProgress(
  phase: IndexProgress["phase"],
  overrides: Partial<IndexProgress> = {},
): IndexProgress {
  const complete = phase === "complete";
  return {
    libraryId: "lib-1",
    phase,
    total: complete ? 10 : 0,
    completed: complete ? 10 : 0,
    unchanged: 0,
    indexed: complete ? 9 : 0,
    noText: 0,
    skippedOther: 0,
    failed: complete ? 1 : 0,
    removed: 0,
    currentName: null,
    elapsedMs: 2000,
    message: null,
    ...overrides,
  };
}

function addResult(withSkipped: boolean): AddSourcesResponse {
  return {
    library,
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
    skipped: withSkipped
      ? [{ input: "C:\\Docs\\Ignored", reason: "Already in this library." }]
      : [],
    totalAddedDocuments: 3,
    needsIndexing: true,
  };
}

function previewResponse(paths: string[]): PreviewSourcesResponse {
  return {
    items: paths.map((input) => ({
      input,
      resolvedPath: input,
      kind: "folder" as const,
      displayName: "First Research",
      isNetwork: false,
      format: null,
      supportedCount: 3,
      unsupportedCount: 0,
      totalBytes: 512,
      warning: null,
      error: null,
    })),
    totalSupported: 3 * paths.length,
    totalUnsupported: 0,
    validCount: paths.length,
    addableCount: paths.length,
    newDocumentCount: 3 * paths.length,
    existingDocumentCount: 0,
    overlapDocumentCount: 0,
    overlaps: [],
    skipped: [],
  };
}

const investigationSummary: InvestigationSummary = {
  id: "inv-error",
  libraryId: "lib-1",
  libraryName: "First Research",
  ownerKind: "library",
  name: "Unavailable search",
  searchCount: 2,
  createdAt: "2026-12-27T00:00:00.000Z",
  updatedAt: "2026-12-27T00:00:00.000Z",
};

async function flushAsync(rounds = 6) {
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

async function advance(ms: number) {
  await act(async () => {
    await vi.advanceTimersByTimeAsync(ms);
  });
}

async function emitEvent(name: string, payload: unknown) {
  const handler = mocks.listeners.get(name);
  if (!handler) throw new Error(`No listener registered for ${name}`);
  await act(async () => {
    handler({ payload });
  });
  await flushAsync();
}

function toastByText(pattern: string | RegExp): HTMLElement {
  const text = screen.getByText(pattern);
  const toast = text.closest<HTMLElement>(".toast");
  if (!toast) throw new Error(`No toast found for ${pattern}`);
  return toast;
}

describe("App notification lifetimes", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.resetAllMocks();
    mocks.listeners.clear();
    mocks.listen.mockImplementation(async (name: string, handler: EventHandler) => {
      mocks.listeners.set(name, handler);
      return () => {
        if (mocks.listeners.get(name) === handler) mocks.listeners.delete(name);
      };
    });
    mocks.listNonSearchable.mockResolvedValue([]);
    mocks.startIndex.mockResolvedValue({ libraryId: "lib-1", started: true });
    mocks.previewSources.mockImplementation(async (paths: string[]) => previewResponse(paths));
  });

  afterEach(() => {
    cleanup();
    vi.clearAllTimers();
    vi.useRealTimers();
  });

  it("dismisses a success toast at 3,000 ms and the completed card 3,000 ms after completion, even after the follow-up refresh", async () => {
    const complete = makeProgress("complete", {
      total: 10,
      completed: 10,
      indexed: 9,
      failed: 1,
      elapsedMs: 2400,
    });
    const initial = makeBootstrap();
    const afterAdd = makeBootstrap();
    const afterComplete = makeBootstrap({
      indexStatus: { running: false, libraryId: null, lastProgress: complete },
    });
    mocks.bootstrap
      .mockResolvedValueOnce(initial)
      .mockResolvedValueOnce(afterAdd)
      .mockResolvedValue(afterComplete);
    mocks.pickFolder.mockResolvedValue("C:\\Docs\\First Research");
    mocks.addSources.mockResolvedValue(addResult(true));

    await renderApp();
    const sidebar = screen.getByRole("complementary", { name: "ClueDocs navigation" });
    fireEvent.click(within(sidebar).getByRole("button", { name: "Add source" }));
    const dialog = screen.getByRole("dialog");
    await act(async () => {
      fireEvent.click(within(dialog).getByRole("button", { name: /Choose folder/ }));
    });
    // A physical library folder waits for preview + explicit confirmation.
    expect(mocks.addSources).not.toHaveBeenCalled();
    await advance(300);
    const confirmAdd = within(dialog).getByRole("button", {
      name: "Add 1 source to First Research",
    });
    expect(confirmAdd).toBeEnabled();
    await act(async () => {
      fireEvent.click(confirmAdd);
    });
    await flushAsync(10);

    expect(mocks.addSources).toHaveBeenCalledTimes(1);
    expect(mocks.startIndex).toHaveBeenCalledWith("lib-1");
    const successToast = toastByText(
      /Added 1 source to “First Research” · 3 documents discovered · 1 selected path skipped · indexing started/,
    );
    expect(successToast).toHaveClass("toast-success");
    const infoToast = toastByText(/1 selected path skipped: Already in this library\./);
    expect(infoToast).toHaveClass("toast-info");
    expect(document.querySelector(".index-card")).toHaveAttribute("data-phase", "preparing");
    expect(screen.getByText("Preparing to index")).toBeInTheDocument();

    await advance(2999);
    expect(toastByText(/Added 1 source/)).toBeInTheDocument();
    expect(
      toastByText(/1 selected path skipped: Already in this library\./),
    ).toBeInTheDocument();
    expect(document.querySelector(".index-card")).not.toBeNull();
    expect(vi.getTimerCount()).toBeGreaterThanOrEqual(2);

    await advance(1);
    expect(document.querySelector(".toast-success")).toBeNull();
    expect(document.querySelector(".toast-info")).not.toBeNull();
    expect(document.querySelector(".index-card")).toHaveAttribute("data-phase", "preparing");

    // The run completes with one unreadable file. Completion still counts;
    // the follow-up bootstrap refresh returns a fresh object with the same
    // completed progress and must neither re-show the card nor restart its timer.
    await emitEvent("index-progress", complete);
    expect(mocks.bootstrap).toHaveBeenCalledTimes(3);
    expect(document.querySelector(".index-card")).toHaveAttribute("data-phase", "complete");
    expect(screen.getByText("Index up to date")).toBeInTheDocument();
    expect(screen.getByText(/1 unreadable/)).toBeInTheDocument();

    await advance(1799);
    expect(document.querySelector(".toast-info")).not.toBeNull();
    expect(document.querySelector(".index-card")).not.toBeNull();

    await advance(1);
    expect(document.querySelector(".toast-info")).toBeNull();
    expect(document.querySelector(".index-card")).not.toBeNull();

    await advance(1199);
    expect(document.querySelector(".index-card")).toHaveAttribute("data-phase", "complete");

    await advance(1);
    expect(document.querySelector(".index-card")).toBeNull();
    expect(vi.getTimerCount()).toBe(0);
  });

  it("keeps errors visible past 3,000 ms and dismisses them at the existing 9,000 ms timeout", async () => {
    mocks.bootstrap.mockResolvedValue(
      makeBootstrap({ investigations: [investigationSummary] }),
    );
    mocks.openInvestigation.mockRejectedValue(new Error("The saved search is unavailable."));

    await renderApp();
    const sidebar = screen.getByRole("complementary", { name: "ClueDocs navigation" });
    fireEvent.click(within(sidebar).getByRole("button", { name: /^Unavailable search/ }));
    await flushAsync();

    const errorToast = toastByText("The saved search is unavailable.");
    expect(errorToast).toHaveClass("toast-error");
    expect(vi.getTimerCount()).toBe(1);

    await advance(2999);
    expect(toastByText("The saved search is unavailable.")).toBeInTheDocument();
    await advance(1);
    expect(document.querySelector(".toast-error")).not.toBeNull();

    await advance(5999);
    expect(document.querySelector(".toast-error")).not.toBeNull();
    await advance(1);
    expect(document.querySelector(".toast-error")).toBeNull();
    expect(vi.getTimerCount()).toBe(0);
  });

  it.each(["indexing", "paused", "cancelled", "error"] as const)(
    "does not auto-dismiss a progress card in the %s phase",
    async (phase) => {
      const update = makeProgress(phase, {
        total: 10,
        completed: phase === "indexing" ? 4 : phase === "paused" ? 4 : 10,
        indexed: phase === "indexing" ? 4 : phase === "paused" ? 4 : 9,
        failed: phase === "error" ? 1 : 0,
      });
      const initial = makeBootstrap({
        indexStatus: { running: true, libraryId: "lib-1", lastProgress: null },
      });
      const afterTerminal = makeBootstrap({
        indexStatus: { running: false, libraryId: null, lastProgress: update },
      });
      mocks.bootstrap.mockResolvedValueOnce(initial).mockResolvedValue(afterTerminal);

      await renderApp();
      await emitEvent("index-progress", update);
      expect(document.querySelector(".index-card")).toHaveAttribute("data-phase", phase);

      await advance(30000);
      expect(document.querySelector(".index-card")).toHaveAttribute("data-phase", phase);
      if (phase === "cancelled" || phase === "error") {
        expect(vi.getTimerCount()).toBe(0);
      }
    },
  );

  it("does not auto-dismiss a phase-complete card while the run is still reported as running", async () => {
    const complete = makeProgress("complete");
    const initial = makeBootstrap({
      indexStatus: { running: true, libraryId: "lib-1", lastProgress: complete },
    });
    mocks.bootstrap.mockResolvedValue(initial);

    await renderApp();
    expect(document.querySelector(".index-card")).toHaveAttribute("data-phase", "complete");
    expect(vi.getTimerCount()).toBe(0);
    await advance(9000);
    expect(document.querySelector(".index-card")).toHaveAttribute("data-phase", "complete");
  });

  it("cancels the old completion timer when a new run starts before expiry", async () => {
    const indexing = makeProgress("indexing", {
      total: 10,
      completed: 4,
      indexed: 4,
      currentName: "first-run.pdf",
    });
    const firstComplete = makeProgress("complete", {
      total: 10,
      completed: 10,
      indexed: 9,
      failed: 1,
      elapsedMs: 2000,
    });
    const secondComplete = makeProgress("complete", {
      total: 10,
      completed: 10,
      indexed: 10,
      failed: 0,
      elapsedMs: 900,
    });
    const initial = makeBootstrap({
      indexStatus: { running: true, libraryId: "lib-1", lastProgress: null },
    });
    const afterFirst = makeBootstrap({
      indexStatus: { running: false, libraryId: null, lastProgress: firstComplete },
    });
    mocks.bootstrap.mockResolvedValueOnce(initial).mockResolvedValue(afterFirst);

    await renderApp();
    await emitEvent("index-progress", indexing);
    await emitEvent("index-progress", firstComplete);
    expect(document.querySelector(".index-card")).toHaveAttribute("data-phase", "complete");
    await advance(2000);
    expect(document.querySelector(".index-card")).not.toBeNull();
    expect(vi.getTimerCount()).toBe(1);

    const refresh = screen.getByRole("button", { name: "Refresh index" });
    await act(async () => {
      fireEvent.click(refresh);
    });
    await flushAsync(8);

    expect(mocks.startIndex).toHaveBeenCalledTimes(1);
    expect(mocks.startIndex).toHaveBeenCalledWith("lib-1");
    expect(document.querySelector(".index-card")).toHaveAttribute("data-phase", "preparing");
    expect(vi.getTimerCount()).toBe(0);

    // The previous run would have expired here; the new run stays visible.
    await advance(1000);
    expect(document.querySelector(".index-card")).toHaveAttribute("data-phase", "preparing");
    expect(document.querySelector(".index-card")).not.toBeNull();
    expect(vi.getTimerCount()).toBe(0);

    await advance(4000);
    expect(document.querySelector(".index-card")).toHaveAttribute("data-phase", "preparing");

    mocks.bootstrap.mockResolvedValue(
      makeBootstrap({
        indexStatus: { running: false, libraryId: null, lastProgress: secondComplete },
      }),
    );
    await emitEvent("index-progress", secondComplete);
    expect(document.querySelector(".index-card")).toHaveAttribute("data-phase", "complete");
    await advance(2999);
    expect(document.querySelector(".index-card")).not.toBeNull();
    await advance(1);
    expect(document.querySelector(".index-card")).toBeNull();
    expect(vi.getTimerCount()).toBe(0);
  });

  it("clears a toast timer on manual dismissal and on unmount", async () => {
    mocks.bootstrap.mockResolvedValue(
      makeBootstrap({ investigations: [investigationSummary] }),
    );
    mocks.openInvestigation.mockRejectedValue(new Error("The saved search is unavailable."));

    const { unmount } = await renderApp();
    const sidebar = screen.getByRole("complementary", { name: "ClueDocs navigation" });
    const searchRow = within(sidebar).getByRole("button", { name: /^Unavailable search/ });
    fireEvent.click(searchRow);
    await flushAsync();
    expect(document.querySelector(".toast-error")).not.toBeNull();
    expect(vi.getTimerCount()).toBe(1);

    fireEvent.click(screen.getByRole("button", { name: "Dismiss notification" }));
    await flushAsync();
    expect(document.querySelector(".toast-error")).toBeNull();
    expect(vi.getTimerCount()).toBe(0);
    await advance(10000);
    expect(document.querySelector(".toast-error")).toBeNull();

    fireEvent.click(searchRow);
    await flushAsync();
    expect(document.querySelector(".toast-error")).not.toBeNull();
    expect(vi.getTimerCount()).toBe(1);

    await act(async () => {
      unmount();
    });
    expect(vi.getTimerCount()).toBe(0);
    await advance(10000);
    expect(document.querySelector(".toast-error")).toBeNull();
  });

  it("clears the completed-card timer on manual dismissal and on unmount", async () => {
    const complete = makeProgress("complete");
    const initial = makeBootstrap({
      indexStatus: { running: true, libraryId: "lib-1", lastProgress: null },
    });
    const afterTerminal = makeBootstrap({
      indexStatus: { running: false, libraryId: null, lastProgress: complete },
    });
    mocks.bootstrap.mockResolvedValueOnce(initial).mockResolvedValue(afterTerminal);

    const first = await renderApp();
    await emitEvent("index-progress", complete);
    expect(document.querySelector(".index-card")).toHaveAttribute("data-phase", "complete");
    expect(vi.getTimerCount()).toBe(1);

    fireEvent.click(screen.getByRole("button", { name: "Dismiss index status" }));
    await flushAsync();
    expect(document.querySelector(".index-card")).toBeNull();
    expect(vi.getTimerCount()).toBe(0);
    await advance(5000);
    expect(document.querySelector(".index-card")).toBeNull();
    first.unmount();

    mocks.bootstrap.mockReset();
    mocks.bootstrap.mockResolvedValueOnce(initial).mockResolvedValue(afterTerminal);
    const second = await renderApp();
    await emitEvent("index-progress", complete);
    expect(document.querySelector(".index-card")).not.toBeNull();
    expect(vi.getTimerCount()).toBe(1);

    await act(async () => {
      second.unmount();
    });
    expect(vi.getTimerCount()).toBe(0);
    await advance(5000);
    expect(document.querySelector(".index-card")).toBeNull();
  });

  it("refreshes once for a single run even when terminal progress and index-finished repeat", async () => {
    const initial = bootstrapWithSearchable(2);
    const after = bootstrapWithSearchable(3);
    mocks.bootstrap.mockResolvedValueOnce(initial).mockResolvedValue(after);

    await renderApp();
    const refresh = screen.getByRole("button", { name: "Refresh index" });
    await act(async () => {
      fireEvent.click(refresh);
    });
    await flushAsync();
    expect(mocks.startIndex).toHaveBeenCalledTimes(1);

    const complete = makeProgress("complete", {
      total: 2,
      completed: 2,
      indexed: 2,
      failed: 0,
    });
    await emitEvent("index-progress", complete);
    expect(mocks.bootstrap).toHaveBeenCalledTimes(2);
    expect(screen.getByText("3 searchable")).toBeInTheDocument();
    expect(
      within(screen.getByRole("complementary", { name: "ClueDocs navigation" })).getByText(
        "3 docs",
      ),
    ).toBeInTheDocument();

    await emitEvent("index-progress", complete);
    await emitEvent("index-finished", "lib-1");
    await emitEvent("index-finished", "lib-1");
    expect(mocks.bootstrap).toHaveBeenCalledTimes(2);
    expect(document.querySelector(".index-card")).toHaveAttribute("data-phase", "complete");

    await advance(2999);
    expect(document.querySelector(".index-card")).not.toBeNull();
    await advance(1);
    expect(document.querySelector(".index-card")).toBeNull();
  });

  it.each(["error", "cancelled"] as const)(
    "reconciles a %s run once and keeps its card visible without a success timer",
    async (phase) => {
      const initial = bootstrapWithSearchable(2);
      const after = bootstrapWithSearchable(2);
      mocks.bootstrap.mockResolvedValueOnce(initial).mockResolvedValue(after);

      await renderApp();
      await act(async () => {
        fireEvent.click(screen.getByRole("button", { name: "Refresh index" }));
      });
      await flushAsync();

      const terminal = makeProgress(phase, {
        total: 2,
        completed: phase === "error" ? 0 : 2,
        indexed: phase === "error" ? 0 : 2,
        failed: phase === "error" ? 1 : 0,
        message: phase === "error" ? "The worker stopped unexpectedly." : null,
      });
      await emitEvent("index-progress", terminal);
      await emitEvent("index-finished", "lib-1");
      await emitEvent("index-finished", "lib-1");

      expect(mocks.bootstrap).toHaveBeenCalledTimes(2);
      expect(document.querySelector(".index-card")).toHaveAttribute("data-phase", phase);
      await advance(30000);
      expect(document.querySelector(".index-card")).toHaveAttribute("data-phase", phase);
    },
  );

  it("reconciles two distinct same-library jobs inside the old 1,400 ms window", async () => {
    const initial = bootstrapWithSearchable(2);
    const afterFirst = bootstrapWithSearchable(2);
    const afterSecond = bootstrapWithSearchable(3);
    mocks.bootstrap
      .mockResolvedValueOnce(initial)
      .mockResolvedValueOnce(afterFirst)
      .mockResolvedValue(afterSecond);

    await renderApp();
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "Refresh index" }));
    });
    await flushAsync();
    await emitEvent(
      "index-progress",
      makeProgress("complete", { total: 2, completed: 2, indexed: 2, failed: 0 }),
    );
    expect(mocks.bootstrap).toHaveBeenCalledTimes(2);

    // No clock advance: the second job finishes well inside 1,400 ms.
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "Refresh index" }));
    });
    await flushAsync();
    expect(mocks.startIndex).toHaveBeenCalledTimes(2);
    await emitEvent(
      "index-progress",
      makeProgress("complete", { total: 3, completed: 3, indexed: 3, failed: 0 }),
    );
    await emitEvent("index-finished", "lib-1");

    expect(mocks.bootstrap).toHaveBeenCalledTimes(3);
    expect(screen.getByText("3 searchable")).toBeInTheDocument();
    expect(
      within(screen.getByRole("complementary", { name: "ClueDocs navigation" })).getByText(
        "3 docs",
      ),
    ).toBeInTheDocument();
  });

  it("reconciles a distinct same-library job outside the old 1,400 ms window", async () => {
    const initial = bootstrapWithSearchable(2);
    const afterFirst = bootstrapWithSearchable(2);
    const afterSecond = bootstrapWithSearchable(3);
    mocks.bootstrap
      .mockResolvedValueOnce(initial)
      .mockResolvedValueOnce(afterFirst)
      .mockResolvedValue(afterSecond);

    await renderApp();
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "Refresh index" }));
    });
    await flushAsync();
    await emitEvent(
      "index-progress",
      makeProgress("complete", { total: 2, completed: 2, indexed: 2, failed: 0 }),
    );
    await advance(1401);
    expect(mocks.bootstrap).toHaveBeenCalledTimes(2);

    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "Refresh index" }));
    });
    await flushAsync();
    await emitEvent(
      "index-progress",
      makeProgress("complete", { total: 3, completed: 3, indexed: 3, failed: 0 }),
    );
    expect(mocks.bootstrap).toHaveBeenCalledTimes(3);
    expect(screen.getByText("3 searchable")).toBeInTheDocument();
  });

  it("starts a fresh reconciliation for the second job while the first refresh is in flight and ignores the older reply", async () => {
    const firstRefresh = deferred<Bootstrap>();
    const secondRefresh = deferred<Bootstrap>();
    const latest = bootstrapWithSearchable(3);
    const stale = bootstrapWithSearchable(2);
    mocks.bootstrap
      .mockResolvedValueOnce(bootstrapWithSearchable(2))
      .mockReturnValueOnce(firstRefresh.promise)
      .mockReturnValueOnce(secondRefresh.promise);

    await renderApp();
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "Refresh index" }));
    });
    await flushAsync();
    await emitEvent(
      "index-progress",
      makeProgress("complete", { total: 2, completed: 2, indexed: 2, failed: 0 }),
    );
    expect(mocks.bootstrap).toHaveBeenCalledTimes(2);

    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "Refresh index" }));
    });
    await flushAsync();
    expect(mocks.startIndex).toHaveBeenCalledTimes(2);
    await emitEvent(
      "index-progress",
      makeProgress("complete", { total: 3, completed: 3, indexed: 3, failed: 0 }),
    );
    expect(mocks.bootstrap).toHaveBeenCalledTimes(3);

    await act(async () => {
      secondRefresh.resolve(latest);
      await secondRefresh.promise;
    });
    await flushAsync();
    expect(screen.getByText("3 searchable")).toBeInTheDocument();

    await act(async () => {
      firstRefresh.resolve(stale);
      await firstRefresh.promise;
    });
    await flushAsync();
    expect(screen.getByText("3 searchable")).toBeInTheDocument();
    expect(
      within(screen.getByRole("complementary", { name: "ClueDocs navigation" })).getByText(
        "3 docs",
      ),
    ).toBeInTheDocument();
  });

  it("ignores a late start acknowledgement after that run has already completed", async () => {
    const startAck = deferred<{ libraryId: string; started: boolean }>();
    mocks.startIndex.mockReturnValueOnce(startAck.promise);
    mocks.bootstrap
      .mockResolvedValueOnce(bootstrapWithSearchable(2))
      .mockResolvedValue(bootstrapWithSearchable(3));

    await renderApp();
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "Refresh index" }));
    });
    await flushAsync();
    expect(screen.getByText("Preparing to index")).toBeInTheDocument();

    const complete = makeProgress("complete", {
      total: 3,
      completed: 3,
      indexed: 3,
      failed: 0,
    });
    await emitEvent("index-progress", complete);
    expect(mocks.bootstrap).toHaveBeenCalledTimes(2);
    expect(screen.getByText("3 searchable")).toBeInTheDocument();
    expect(document.querySelector(".index-card")).toHaveAttribute("data-phase", "complete");

    await act(async () => {
      startAck.resolve({ libraryId: "lib-1", started: true });
      await startAck.promise;
    });
    await flushAsync();

    expect(document.querySelector(".index-card")).toHaveAttribute("data-phase", "complete");
    expect(screen.queryByRole("button", { name: "Pause" })).toBeNull();
    expect(screen.getByRole("button", { name: "Refresh index" })).toBeEnabled();
  });

  it("ignores a late start rejection from an older run after a new run started", async () => {
    const lateFailure = deferred<{ libraryId: string; started: boolean }>();
    mocks.startIndex
      .mockReturnValueOnce(lateFailure.promise)
      .mockResolvedValueOnce({ libraryId: "lib-1", started: true });
    mocks.bootstrap
      .mockResolvedValueOnce(bootstrapWithSearchable(2))
      .mockResolvedValue(bootstrapWithSearchable(2));

    await renderApp();
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "Refresh index" }));
    });
    await flushAsync();
    await emitEvent(
      "index-progress",
      makeProgress("complete", { total: 2, completed: 2, indexed: 2, failed: 0 }),
    );
    await emitEvent("index-finished", "lib-1");
    expect(mocks.bootstrap).toHaveBeenCalledTimes(2);

    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "Refresh index" }));
    });
    await flushAsync();
    expect(mocks.startIndex).toHaveBeenCalledTimes(2);
    expect(document.querySelector(".index-card")).toHaveAttribute("data-phase", "preparing");

    await act(async () => {
      lateFailure.reject(new Error("Late start failure"));
      await lateFailure.promise.catch(() => undefined);
    });
    await flushAsync();

    expect(document.querySelector(".index-card")).toHaveAttribute("data-phase", "preparing");
    expect(document.querySelector(".toast-error")).toBeNull();
  });

  it("does not let a previous job's trailing finish clear a new same-library start", async () => {
    const secondAck = deferred<{ libraryId: string; started: boolean }>();
    mocks.startIndex
      .mockResolvedValueOnce({ libraryId: "lib-1", started: true })
      .mockReturnValueOnce(secondAck.promise);
    mocks.bootstrap
      .mockResolvedValueOnce(bootstrapWithSearchable(2))
      .mockResolvedValue(bootstrapWithSearchable(2));

    await renderApp();
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "Refresh index" }));
    });
    await flushAsync();
    await emitEvent(
      "index-progress",
      makeProgress("complete", { total: 2, completed: 2, indexed: 2, failed: 0 }),
    );
    expect(mocks.bootstrap).toHaveBeenCalledTimes(2);

    // Start the second same-library job before the first job's trailing
    // index-finished event arrives. Its acknowledgement is still pending.
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "Refresh index" }));
    });
    await flushAsync();
    expect(mocks.startIndex).toHaveBeenCalledTimes(2);
    expect(screen.getByText("Preparing to index")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Cancel" })).toBeInTheDocument();

    await emitEvent("index-finished", "lib-1");
    expect(mocks.bootstrap).toHaveBeenCalledTimes(2);
    expect(screen.getByText("Preparing to index")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Cancel" })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Indexing…" })).toBeDisabled();

    await act(async () => {
      secondAck.resolve({ libraryId: "lib-1", started: true });
      await secondAck.promise;
    });
    await flushAsync();
  });

  it("keeps the active stage, banner and user draft after a completed index refresh", async () => {
    const initialInv = makeInvestigation(null);
    const updatedInv = makeInvestigation("Index refresh preserved this search.");
    const initial = bootstrapWithSearchable(2, { activeInvestigation: initialInv });
    const after = bootstrapWithSearchable(3, { activeInvestigation: updatedInv });
    mocks.bootstrap.mockResolvedValueOnce(initial).mockResolvedValue(after);
    mocks.getStageView
      .mockResolvedValueOnce({
        investigation: initialInv,
        stageResult: makeStageResult(),
        notice: null,
      })
      .mockResolvedValueOnce({
        investigation: updatedInv,
        stageResult: makeStageResult(),
        notice: "Index refresh preserved this search.",
      });

    await renderApp();
    const input = screen.getByLabelText("Search query");
    fireEvent.change(input, { target: { value: "pending draft" } });
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "Refresh index" }));
    });
    await flushAsync();
    await emitEvent(
      "index-progress",
      makeProgress("complete", { total: 3, completed: 3, indexed: 3, failed: 0 }),
    );

    expect(mocks.getStageView).toHaveBeenCalledTimes(2);
    expect(screen.getByRole("heading", { name: "Campaign wording" })).toBeInTheDocument();
    expect(screen.getByText("Index refresh preserved this search.")).toBeInTheDocument();
    expect(screen.getByLabelText("Search query")).toHaveValue("pending draft");
  });

  it("ignores a stale stage-view reply after a newer reconciliation wins", async () => {
    const initialInv = makeInvestigation(null);
    const firstInv = makeInvestigation("Old refresh");
    const latestInv = makeInvestigation("Latest refresh");
    const staleView = deferred<{
      investigation: InvestigationDetail;
      stageResult: StageResult;
      notice: string | null;
    }>();
    mocks.bootstrap
      .mockResolvedValueOnce(bootstrapWithSearchable(2, { activeInvestigation: initialInv }))
      .mockResolvedValueOnce(bootstrapWithSearchable(2, { activeInvestigation: firstInv }))
      .mockResolvedValue(bootstrapWithSearchable(3, { activeInvestigation: latestInv }));
    mocks.getStageView
      .mockResolvedValueOnce({
        investigation: initialInv,
        stageResult: makeStageResult(),
        notice: null,
      })
      .mockReturnValueOnce(staleView.promise)
      .mockResolvedValueOnce({
        investigation: latestInv,
        stageResult: makeStageResult(),
        notice: "Latest refresh",
      });

    await renderApp();
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "Refresh index" }));
    });
    await flushAsync();
    await emitEvent(
      "index-progress",
      makeProgress("complete", { total: 2, completed: 2, indexed: 2, failed: 0 }),
    );
    expect(mocks.getStageView).toHaveBeenCalledTimes(2);

    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "Refresh index" }));
    });
    await flushAsync();
    await emitEvent(
      "index-progress",
      makeProgress("complete", { total: 3, completed: 3, indexed: 3, failed: 0 }),
    );
    expect(mocks.bootstrap).toHaveBeenCalledTimes(3);
    expect(screen.getByText("3 searchable")).toBeInTheDocument();
    expect(screen.getByText("Latest refresh")).toBeInTheDocument();

    await act(async () => {
      staleView.resolve({
        investigation: firstInv,
        stageResult: makeStageResult(),
        notice: "Old refresh",
      });
      await staleView.promise;
    });
    await flushAsync();
    expect(screen.getByText("3 searchable")).toBeInTheDocument();
    expect(screen.getByText("Latest refresh")).toBeInTheDocument();
    expect(screen.queryByText("Old refresh")).toBeNull();
  });

  it("tracks completion signals independently for another library", async () => {
    mocks.bootstrap.mockResolvedValue(bootstrapWithSearchable(3));
    await renderApp();
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "Refresh index" }));
    });
    await flushAsync();
    const complete = makeProgress("complete", {
      total: 3,
      completed: 3,
      indexed: 3,
      failed: 0,
    });
    await emitEvent("index-progress", complete);
    await emitEvent("index-finished", "lib-1");
    expect(mocks.bootstrap).toHaveBeenCalledTimes(2);

    const otherLibrary = makeProgress("complete", {
      libraryId: "lib-2",
      total: 5,
      completed: 5,
      indexed: 5,
      failed: 0,
    });
    await emitEvent("index-progress", otherLibrary);
    expect(mocks.bootstrap).toHaveBeenCalledTimes(3);
    await emitEvent("index-progress", otherLibrary);
    await emitEvent("index-finished", "lib-2");
    await emitEvent("index-finished", "lib-2");
    expect(mocks.bootstrap).toHaveBeenCalledTimes(3);
  });

  it("ignores refresh replies after unmount and leaves no owned timers", async () => {
    const pending = deferred<Bootstrap>();
    mocks.bootstrap
      .mockResolvedValueOnce(bootstrapWithSearchable(2))
      .mockReturnValueOnce(pending.promise);
    const rendered = await renderApp();
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "Refresh index" }));
    });
    await flushAsync();
    await emitEvent(
      "index-progress",
      makeProgress("complete", { total: 2, completed: 2, indexed: 2, failed: 0 }),
    );
    expect(mocks.bootstrap).toHaveBeenCalledTimes(2);

    await act(async () => {
      rendered.unmount();
    });
    expect(vi.getTimerCount()).toBe(0);
    await act(async () => {
      pending.resolve(bootstrapWithSearchable(3));
      await pending.promise;
    });
    await flushAsync();
    expect(document.querySelector(".index-card")).toBeNull();
  });
});
