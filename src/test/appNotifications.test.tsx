import { act, cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type {
  AddSourcesResponse,
  Bootstrap,
  CoverageSummary,
  IndexProgress,
  InvestigationSummary,
  LibraryDetail,
  LibrarySummary,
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
  return {
    appVersion: "0.2.1",
    dataDir: "C:\\Temp\\ClueDocs",
    pdfiumAvailable: true,
    pdfiumMessage: "",
    libraries: [library],
    investigations: [],
    activeLibrary: libraryDetail,
    activeInvestigation: null,
    indexStatus: { running: false, libraryId: null, lastProgress: null },
    ...overrides,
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

const investigationSummary: InvestigationSummary = {
  id: "inv-error",
  libraryId: "lib-1",
  libraryName: "First Research",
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
    await flushAsync(10);

    expect(mocks.addSources).toHaveBeenCalledTimes(1);
    expect(mocks.startIndex).toHaveBeenCalledWith("lib-1");
    const successToast = toastByText(/Added 1 source · 3 documents discovered · indexing started/);
    expect(successToast).toHaveClass("toast-success");
    const infoToast = toastByText(/1 selected path skipped: Already in this library\./);
    expect(infoToast).toHaveClass("toast-info");
    expect(document.querySelector(".index-card")).toHaveAttribute("data-phase", "preparing");
    expect(screen.getByText("Preparing to index")).toBeInTheDocument();

    await advance(2999);
    expect(toastByText(/Added 1 source/)).toBeInTheDocument();
    expect(toastByText(/1 selected path skipped/)).toBeInTheDocument();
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
});
