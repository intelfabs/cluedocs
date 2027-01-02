import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type {
  AddSourcesResponse,
  Bootstrap,
  CoverageSummary,
  InvestigationDetail,
  LibraryDetail,
  LibrarySummary,
  PreviewSourcesResponse,
  SearchRunResponse,
  StageRecord,
  StageResult,
} from "../types";

type EventHandler = (event: { payload: unknown }) => void;

const mocks = vi.hoisted(() => ({
  listeners: new Map<string, EventHandler>(),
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
  activateAllLibraries: vi.fn(),
  getCombinedOverview: vi.fn(),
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
  getCurrentWebview: () => ({ onDragDropEvent: vi.fn().mockResolvedValue(() => undefined) }),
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

function makeLibrary(id: string, name: string, overrides: Partial<LibrarySummary> = {}): LibrarySummary {
  return {
    id,
    name,
    createdAt: "2027-01-02T00:00:00.000Z",
    updatedAt: "2027-01-02T00:00:00.000Z",
    indexRevision: 1,
    sourceCount: 1,
    lastIndexedAt: "2027-01-02T00:00:00.000Z",
    coverage: { ...coverage },
    ...overrides,
  };
}

function detailFor(library: LibrarySummary): LibraryDetail {
  return { library, sources: [], coverage: library.coverage };
}

function makeBootstrap(libraries: LibrarySummary[], activeId?: string): Bootstrap {
  const active = libraries.find((library) => library.id === activeId) ?? libraries[0];
  return {
    appVersion: "0.4.1",
    dataDir: "C:\\Temp\\ClueDocs v041 test",
    pdfiumAvailable: true,
    pdfiumMessage: "",
    libraries,
    investigations: [],
    activeScope: active ? { kind: "library", library_id: active.id } : { kind: "empty" },
    activeLibrary: active ? detailFor(active) : null,
    activeInvestigation: null,
    indexStatus: { running: false, libraryId: null, lastProgress: null },
  };
}

function previewFor(path: string): PreviewSourcesResponse {
  return {
    items: [
      {
        input: path,
        resolvedPath: path,
        kind: "folder",
        displayName: "Field Notes",
        isNetwork: false,
        format: null,
        supportedCount: 4,
        unsupportedCount: 0,
        totalBytes: 512,
        warning: null,
        error: null,
      },
    ],
    totalSupported: 4,
    totalUnsupported: 0,
    validCount: 1,
    addableCount: 1,
    newDocumentCount: 4,
    existingDocumentCount: 0,
    overlapDocumentCount: 0,
    overlaps: [],
    skipped: [],
  };
}

function addResponse(library: LibrarySummary, needsIndexing = true): AddSourcesResponse {
  return {
    library,
    addedSources: [
      {
        id: `source-${library.id}`,
        libraryId: library.id,
        kind: "folder",
        path: "C:\\Synthetic\\Field Notes",
        displayName: "Field Notes",
        includeSubfolders: true,
        isNetwork: false,
        lastStatus: "available",
        lastCheckedAt: null,
        lastError: null,
        createdAt: "2027-01-02T00:00:00.000Z",
      },
    ],
    skipped: [],
    totalAddedDocuments: 4,
    needsIndexing,
  };
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

async function flushAsync(rounds = 8) {
  for (let index = 0; index < rounds; index += 1) {
    await act(async () => {
      await Promise.resolve();
    });
  }
}

const stageRecord: StageRecord = {
  id: "stage-1",
  investigationId: "inv-1",
  position: 0,
  query: "probe",
  mode: "exact",
  matchCase: false,
  scopeKind: "library",
  parentStageId: null,
  scopePreviousStageId: null,
  scopeDocumentCount: 9,
  timestamp: "2027-01-02T00:00:00.000Z",
  matchedDocumentCount: 0,
  matchedLocationCount: 0,
  totalOccurrences: 0,
  removedDocumentCount: 0,
  formatBreakdown: [],
  libraryIndexRevision: 1,
};

const stageResult: StageResult = {
  stageId: "stage-1",
  investigationId: "inv-1",
  query: "probe",
  mode: "exact",
  matchCase: false,
  scopeKind: "library",
  scopeDocumentCount: 9,
  matchedDocumentCount: 0,
  matchedLocationCount: 0,
  totalOccurrences: 0,
  removedDocumentCount: 0,
  formatBreakdown: [],
  groups: [],
};

function searchResponse(): SearchRunResponse {
  const investigation: InvestigationDetail = {
    id: "inv-1",
    libraryId: "lib-1",
    libraryName: "Alpha Library",
    ownerKind: "library",
    name: "probe",
    stages: [stageRecord],
    activeStageId: "stage-1",
    undoAvailable: false,
    refreshNote: null,
    createdAt: "2027-01-02T00:00:00.000Z",
    updatedAt: "2027-01-02T00:00:00.000Z",
  };
  return {
    investigation,
    stageResult,
    activeStageId: "stage-1",
    undoAvailable: false,
    notice: null,
  };
}

async function openNewLibraryDialog() {
  const sidebar = screen.getByRole("complementary", { name: "ClueDocs navigation" });
  const button = within(sidebar).getByRole("button", { name: "New library" });
  fireEvent.click(button);
  return await screen.findByRole("dialog");
}

async function enterFolderAndCreate(dialog: HTMLElement, path: string, name: string) {
  const input = within(dialog).getByLabelText(/Folder or document path/i);
  fireEvent.change(input, { target: { value: path } });
  await waitFor(() => expect(mocks.previewSources).toHaveBeenCalled());
  if (name && (within(dialog).getByLabelText("New library name") as HTMLInputElement).value !== name) {
    fireEvent.change(within(dialog).getByLabelText("New library name"), { target: { value: name } });
  }
  let button: HTMLElement | undefined;
  await waitFor(
    () => {
      button = within(dialog).getByRole("button", { name: /Create library/ });
      expect(button).toBeEnabled();
    },
    { timeout: 3000 },
  );
  fireEvent.click(button as HTMLElement);
}

describe("v0.4.1 sidebar optimistic reconciliation", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.listeners.clear();
    mocks.listen.mockImplementation(async (name: string, handler: EventHandler) => {
      mocks.listeners.set(name, handler);
      return () => {
        if (mocks.listeners.get(name) === handler) mocks.listeners.delete(name);
      };
    });
    mocks.listNonSearchable.mockResolvedValue([]);
    mocks.pickFolder.mockResolvedValue(null);
    mocks.pickFiles.mockResolvedValue([]);
    mocks.startIndex.mockResolvedValue({ libraryId: "lib-new", started: true });
    mocks.activateLibrary.mockResolvedValue(detailFor(makeLibrary("lib-1", "Alpha Library")));
    mocks.activateAllLibraries.mockResolvedValue(null);
    mocks.getCombinedOverview.mockResolvedValue(null);
    mocks.renameLibrary.mockResolvedValue(makeLibrary("lib-1", "Alpha Library"));
    mocks.deleteLibrary.mockResolvedValue(undefined);
    mocks.removeSource.mockResolvedValue({});
    mocks.relinkSource.mockResolvedValue({});
    mocks.newInvestigationDraft.mockResolvedValue(undefined);
    mocks.setActiveStage.mockResolvedValue({
      id: "inv-1",
      libraryId: "lib-1",
      libraryName: "Alpha Library",
      ownerKind: "library",
      name: "probe",
      stages: [stageRecord],
      activeStageId: null,
      undoAvailable: false,
      refreshNote: null,
      createdAt: "2027-01-02T00:00:00.000Z",
      updatedAt: "2027-01-02T00:00:00.000Z",
    });
  });

  afterEach(() => cleanup());

  it("shows a committed new library by id once while the refresh is still delayed, and scrolls it into view without focus", async () => {
    const alpha = makeLibrary("lib-1", "Alpha Library");
    const notes = makeLibrary("lib-new", "Field Notes", { sourceCount: 1, lastIndexedAt: null });
    const initial = makeBootstrap([alpha]);
    const refresh = deferred<Bootstrap>();
    let bootCalls = 0;
    mocks.bootstrap.mockImplementation(() => {
      bootCalls += 1;
      return bootCalls === 1 ? Promise.resolve(initial) : refresh.promise;
    });
    mocks.previewSources.mockImplementation(async (paths: string[]) => previewFor(paths[0]));
    mocks.addSources.mockResolvedValue(addResponse(notes));
    const scrollIntoView = vi.fn();
    const previousScroll = HTMLElement.prototype.scrollIntoView;
    HTMLElement.prototype.scrollIntoView = scrollIntoView;

    try {
      render(<App />);
      await screen.findByRole("heading", { level: 1, name: "Alpha Library" });
      const dialog = await openNewLibraryDialog();
      await enterFolderAndCreate(dialog, "C:\\Synthetic\\Field Notes", "Field Notes");
      await waitFor(() => expect(mocks.addSources).toHaveBeenCalledTimes(1));

      // Refresh is still pending, but the committed row is already present once.
      await waitFor(() => {
        expect(document.querySelectorAll('.sidebar-item[data-library-id="lib-new"]')).toHaveLength(1);
      });
      const row = document.querySelector('.sidebar-item[data-library-id="lib-new"]') as HTMLElement;
      expect(row).toBeTruthy();
      expect(row.textContent).toContain("Field Notes");
      expect(document.activeElement).not.toBe(row);
      await waitFor(() => expect(scrollIntoView).toHaveBeenCalled());
      expect(scrollIntoView.mock.contexts).toContain(row);
      expect(mocks.startIndex).not.toHaveBeenCalled();

      await act(async () => {
        refresh.resolve(makeBootstrap([alpha, notes], notes.id));
        await refresh.promise;
      });
      await waitFor(() =>
        expect(screen.getByRole("heading", { level: 1, name: "Field Notes" })).toBeInTheDocument(),
      );
      expect(document.querySelectorAll('.sidebar-item[data-library-id="lib-new"]')).toHaveLength(1);
      expect(await screen.findByText(/Created library “Field Notes”/)).toBeInTheDocument();
    } finally {
      HTMLElement.prototype.scrollIntoView = previousScroll;
    }
  });

  it("keeps the committed row when the workspace refresh fails, and never shows a row for preview or cancellation", async () => {
    const alpha = makeLibrary("lib-1", "Alpha Library");
    const notes = makeLibrary("lib-new", "Field Notes");
    mocks.bootstrap
      .mockResolvedValueOnce(makeBootstrap([alpha]))
      .mockRejectedValueOnce(new Error("Workspace refresh failed"));
    mocks.previewSources.mockImplementation(async (paths: string[]) => previewFor(paths[0]));
    mocks.addSources.mockResolvedValue(addResponse(notes));

    render(<App />);
    await screen.findByRole("heading", { level: 1, name: "Alpha Library" });
    let dialog = await openNewLibraryDialog();
    // Preview is not a commit: no phantom sidebar row.
    await enterFolderAndCreate(dialog, "C:\\Synthetic\\Field Notes", "Field Notes");
    await waitFor(() => expect(mocks.addSources).toHaveBeenCalledTimes(1));
    // This test's live dialog is replaced with a cancelled one only after the first
    // commit; assert the post-failure row and attached error from the first commit.
    await waitFor(() => {
      expect(document.querySelectorAll('.sidebar-item[data-library-id="lib-new"]')).toHaveLength(1);
    });
    expect(
      await screen.findByText(/Committed to “Field Notes”, but the workspace could not be refreshed/),
    ).toBeInTheDocument();
    expect(document.querySelectorAll('.sidebar-item[data-library-id="lib-new"]')).toHaveLength(1);
    expect(mocks.addSources).toHaveBeenCalledTimes(1);

    // Cancellation after commit failure cannot remove the durable row or re-add.
    dialog = await openNewLibraryDialog();
    fireEvent.change(within(dialog).getByLabelText(/Folder or document path/i), {
      target: { value: "C:\\Synthetic\\Abandoned" },
    });
    await waitFor(() => expect(mocks.previewSources).toHaveBeenCalledTimes(2));
    fireEvent.click(within(dialog).getByRole("button", { name: "Close dialog" }));
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    await flushAsync();
    expect(document.querySelectorAll('.sidebar-item[data-library-id="lib-new"]')).toHaveLength(1);
    expect(mocks.addSources).toHaveBeenCalledTimes(1);
  });

  it("does not let an older sidebar-sync bootstrap erase the optimistic row after a newer refresh included it", async () => {
    const alpha = makeLibrary("lib-1", "Alpha Library");
    const notes = makeLibrary("lib-new", "Field Notes");
    const staleSync = deferred<Bootstrap>();
    const afterCreate = makeBootstrap([alpha, notes], notes.id);
    let bootCalls = 0;
    mocks.bootstrap.mockImplementation(() => {
      bootCalls += 1;
      if (bootCalls === 1) return Promise.resolve(makeBootstrap([alpha]));
      if (bootCalls === 2) return staleSync.promise;
      return Promise.resolve(afterCreate);
    });
    mocks.previewSources.mockImplementation(async (paths: string[]) => previewFor(paths[0]));
    mocks.addSources.mockResolvedValue(addResponse(notes));
    mocks.runSearch.mockResolvedValue(searchResponse());

    render(<App />);
    await screen.findByRole("heading", { level: 1, name: "Alpha Library" });

    // A search calls syncSidebar and holds a bootstrap request in flight.
    const input = screen.getByLabelText("Search query");
    fireEvent.change(input, { target: { value: "probe" } });
    fireEvent.click(screen.getByRole("button", { name: "Find in all indexed documents" }));
    await waitFor(() => expect(mocks.runSearch).toHaveBeenCalledTimes(1));
    await waitFor(() => expect(bootCalls).toBe(2));

    // Commit a new library while the older sync is still pending.
    const dialog = await openNewLibraryDialog();
    await enterFolderAndCreate(dialog, "C:\\Synthetic\\Field Notes", "Field Notes");
    await waitFor(() => expect(mocks.addSources).toHaveBeenCalledTimes(1));
    await waitFor(() =>
      expect(document.querySelectorAll('.sidebar-item[data-library-id="lib-new"]')).toHaveLength(1),
    );
    // The newer refresh (bootstrap #3) authoritatively includes lib-new.
    await waitFor(() => expect(bootCalls).toBe(3));
    await waitFor(() =>
      expect(screen.getByRole("heading", { level: 1, name: "Field Notes" })).toBeInTheDocument(),
    );

    // Now the older request finishes late with the pre-commit list.
    await act(async () => {
      staleSync.resolve(makeBootstrap([alpha]));
      await staleSync.promise;
    });
    await flushAsync();
    expect(document.querySelectorAll('.sidebar-item[data-library-id="lib-new"]')).toHaveLength(1);
    expect(document.querySelectorAll('.sidebar-item[data-library-id="lib-1"]')).toHaveLength(1);
    expect(await screen.findByRole("heading", { level: 1, name: "Field Notes" })).toBeInTheDocument();
    expect(mocks.addSources).toHaveBeenCalledTimes(1);
  });

  it("deduplicates rows by id rather than name when duplicate library names exist", async () => {
    const alpha = makeLibrary("lib-1", "Alpha Library");
    const duplicateName = makeLibrary("lib-2", "Alpha Library");
    const third = makeLibrary("lib-new", "Alpha Library");
    const refresh = deferred<Bootstrap>();
    let bootCalls = 0;
    mocks.bootstrap.mockImplementation(() => {
      bootCalls += 1;
      return bootCalls === 1 ? Promise.resolve(makeBootstrap([alpha, duplicateName])) : refresh.promise;
    });
    mocks.previewSources.mockImplementation(async (paths: string[]) => previewFor(paths[0]));
    mocks.addSources.mockResolvedValue(addResponse(third));

    render(<App />);
    await screen.findByRole("heading", { level: 1, name: "Alpha Library" });
    const dialog = await openNewLibraryDialog();
    await enterFolderAndCreate(dialog, "C:\\Synthetic\\Field Notes", "Alpha Library");
    await waitFor(() => expect(mocks.addSources).toHaveBeenCalledTimes(1));
    await waitFor(() => {
      for (const id of ["lib-1", "lib-2", "lib-new"]) {
        expect(document.querySelectorAll(`.sidebar-item[data-library-id="${id}"]`)).toHaveLength(1);
      }
    });
    expect(document.querySelectorAll(".sidebar-item.library-item[data-library-id]")).toHaveLength(3);
    await act(async () => {
      refresh.resolve(makeBootstrap([alpha, duplicateName, third]));
      await refresh.promise;
    });
    await flushAsync();
    expect(document.querySelectorAll(".sidebar-item.library-item[data-library-id]")).toHaveLength(3);
    expect(mocks.renameLibrary).not.toHaveBeenCalled();
    expect(mocks.addSources).toHaveBeenCalledTimes(1);
  });
});
