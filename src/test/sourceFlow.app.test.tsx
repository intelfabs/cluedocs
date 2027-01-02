import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type {
  AddSourcesResponse,
  Bootstrap,
  CoverageSummary,
  IndexProgress,
  LibraryDetail,
  LibrarySummary,
  PreviewSourcesResponse,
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
    lastIndexedAt: "2026-12-27T00:00:00.000Z",
    coverage: { ...coverage },
    ...overrides,
  };
}

const alpha = makeLibrary("lib-1", "Alpha Library");

function detailFor(library: LibrarySummary): LibraryDetail {
  return { library, sources: [], coverage: library.coverage };
}

function makeBootstrap(overrides: Partial<Bootstrap> = {}): Bootstrap {
  const base: Omit<Bootstrap, "activeScope"> = {
    appVersion: "0.3.0",
    dataDir: "C:\\Temp\\ClueDocs",
    pdfiumAvailable: true,
    pdfiumMessage: "",
    libraries: [alpha],
    investigations: [],
    activeLibrary: detailFor(alpha),
    activeInvestigation: null,
    indexStatus: { running: false, libraryId: null, lastProgress: null },
  };
  const merged = { ...base, ...overrides } as Bootstrap;
  if (!overrides.activeScope) {
    if (merged.libraries.length === 0) merged.activeScope = { kind: "empty" };
    else if (merged.activeLibrary) {
      merged.activeScope = { kind: "library", library_id: merged.activeLibrary.library.id };
    } else if (
      merged.activeInvestigation?.ownerKind === "all_libraries" &&
      merged.libraries.length >= 2
    ) {
      merged.activeScope = { kind: "all_libraries" };
    } else {
      merged.activeScope = { kind: "library", library_id: merged.libraries[0].id };
    }
  }
  return merged;
}

function previewResponse(
  paths: string[],
  options: {
    kind?: "folder" | "file";
    displayName?: string;
    supported?: number;
    addable?: number;
    newDocuments?: number;
    skipped?: PreviewSourcesResponse["skipped"];
  } = {},
): PreviewSourcesResponse {
  const kind = options.kind ?? "folder";
  const supported = options.supported ?? (kind === "file" ? 1 : 4);
  const items = paths.map((input) => ({
    input,
    resolvedPath: input,
    kind,
    displayName:
      options.displayName ?? input.split(/[\\/]/).filter(Boolean).pop() ?? input,
    isNetwork: false,
    format: kind === "file" ? ("pdf" as const) : null,
    supportedCount: supported,
    unsupportedCount: 0,
    totalBytes: 512,
    warning: null,
    error: null,
  }));
  return {
    items,
    totalSupported: supported * paths.length,
    totalUnsupported: 0,
    validCount: paths.length,
    addableCount: options.addable ?? paths.length,
    newDocumentCount: options.newDocuments ?? supported * paths.length,
    existingDocumentCount: 0,
    overlapDocumentCount: 0,
    overlaps: [],
    skipped: options.skipped ?? [],
  };
}

function addResponse(input: {
  library: LibrarySummary;
  sourceCount: number;
  skipped?: AddSourcesResponse["skipped"];
  totalAddedDocuments: number;
  needsIndexing?: boolean;
}): AddSourcesResponse {
  return {
    library: input.library,
    addedSources: Array.from({ length: input.sourceCount }, (_, index) => ({
      id: `source-${index + 1}`,
      libraryId: input.library.id,
      kind: "folder" as const,
      path: `C:\\Docs\\Source ${index + 1}`,
      displayName: `Source ${index + 1}`,
      includeSubfolders: true,
      isNetwork: false,
      lastStatus: "available" as const,
      lastCheckedAt: null,
      lastError: null,
      createdAt: "2026-12-27T00:00:00.000Z",
    })),
    skipped: input.skipped ?? [],
    totalAddedDocuments: input.totalAddedDocuments,
    needsIndexing: input.needsIndexing ?? true,
  };
}

function makeProgress(overrides: Partial<IndexProgress> = {}): IndexProgress {
  return {
    libraryId: "lib-1",
    phase: "complete",
    total: 4,
    completed: 4,
    unchanged: 0,
    indexed: 4,
    noText: 0,
    skippedOther: 0,
    failed: 0,
    removed: 0,
    currentName: null,
    elapsedMs: 1000,
    message: null,
    ...overrides,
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

async function renderApp() {
  const result = render(<App />);
  await screen.findByRole("heading", { level: 1, name: "Alpha Library" });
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

function dialogElement(): HTMLElement {
  return screen.getByRole("dialog");
}

async function typePath(value: string) {
  fireEvent.change(within(dialogElement()).getByLabelText(/Folder or document path/i), {
    target: { value },
  });
}

async function findEnabledButton(name: string | RegExp) {
  let button: HTMLElement | undefined;
  await waitFor(
    () => {
      button = screen.getByRole("button", { name });
      expect(button).toBeEnabled();
    },
    { timeout: 3000 },
  );
  return button as HTMLElement;
}

describe("App source-flow destination wiring", () => {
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
    mocks.startIndex.mockResolvedValue({ libraryId: "lib-1", started: true });
    mocks.previewSources.mockImplementation(async (paths: string[]) => previewResponse(paths));
    mocks.addSources.mockResolvedValue(
      addResponse({
        library: alpha,
        sourceCount: 1,
        totalAddedDocuments: 4,
      }),
    );
    mocks.bootstrap.mockResolvedValue(makeBootstrap());
  });

  afterEach(() => {
    cleanup();
  });

  it("New library opens the create dialog, creates the named library, refreshes the workspace and starts indexing", async () => {
    const fieldNotes = makeLibrary("lib-2", "Field Notes");
    const initial = makeBootstrap();
    const afterCreate = makeBootstrap({
      libraries: [alpha, fieldNotes],
      activeLibrary: detailFor(fieldNotes),
      investigations: [],
    });
    mocks.bootstrap.mockReset();
    mocks.bootstrap.mockResolvedValueOnce(initial).mockResolvedValue(afterCreate);
    mocks.pickFolder.mockResolvedValue("C:\\Docs\\Field Notes");
    mocks.previewSources.mockImplementation(async (paths: string[]) =>
      previewResponse(paths, { displayName: "Field Notes", supported: 4 }),
    );
    mocks.addSources.mockResolvedValue(
      addResponse({ library: fieldNotes, sourceCount: 1, totalAddedDocuments: 4 }),
    );
    mocks.startIndex.mockResolvedValue({ libraryId: "lib-2", started: true });

    await renderApp();
    const sidebar = screen.getByRole("complementary", { name: "ClueDocs navigation" });
    fireEvent.click(within(sidebar).getByRole("button", { name: "New library" }));

    const dialog = await screen.findByRole("dialog");
    expect(within(dialog).getByRole("heading", { name: "New library" })).toBeInTheDocument();
    expect(within(dialog).getByRole("radio", { name: "Create a new library" })).toBeChecked();
    expect(within(dialog).getByRole("radio", { name: "Add to Alpha Library" })).not.toBeChecked();
    expect(within(dialog).getByLabelText("New library name")).toHaveValue("");
    expect(within(dialog).getByRole("button", { name: "Create library" })).toBeDisabled();

    fireEvent.click(within(dialog).getByRole("button", { name: /Choose folder/ }));
    await waitFor(
      () => expect(within(dialog).getByLabelText("New library name")).toHaveValue("Field Notes"),
      { timeout: 3000 },
    );
    const createButton = await findEnabledButton("Create library Field Notes with 1 source");
    // A folder chosen in a create dialog only previews; nothing is committed yet.
    expect(mocks.addSources).not.toHaveBeenCalled();
    expect(mocks.previewSources).toHaveBeenCalledWith(["C:\\Docs\\Field Notes"], true, null);

    fireEvent.click(createButton);
    await waitFor(() => expect(mocks.addSources).toHaveBeenCalledTimes(1));
    expect(mocks.addSources).toHaveBeenCalledWith({
      libraryId: null,
      libraryName: "Field Notes",
      paths: ["C:\\Docs\\Field Notes"],
      includeSubfolders: true,
    });
    // Revalidation preflight used the same create destination.
    expect(mocks.previewSources).toHaveBeenLastCalledWith(
      ["C:\\Docs\\Field Notes"],
      true,
      null,
    );
    await waitFor(() => expect(mocks.startIndex).toHaveBeenCalledWith("lib-2"));
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    await waitFor(() =>
      expect(screen.getByRole("heading", { level: 1, name: "Field Notes" })).toBeInTheDocument(),
    );
    expect(mocks.activateLibrary).not.toHaveBeenCalled();
    expect(
      screen.getByText(
        /Created library “Field Notes” with 1 source · 4 documents discovered · indexing started/,
      ),
    ).toBeInTheDocument();
  });

  it("adding to the current library keeps the workspace, reports the committed destination and actual counts", async () => {
    mocks.pickFiles.mockResolvedValue(["C:\\Docs\\a.pdf", "C:\\Docs\\b.pdf"]);
    mocks.previewSources.mockImplementation(async (paths: string[]) =>
      previewResponse(paths, { kind: "file", supported: 1, newDocuments: 3 }),
    );
    mocks.addSources.mockResolvedValue(
      addResponse({
        library: alpha,
        sourceCount: 2,
        skipped: [{ input: "C:\\Docs\\skip.txt", reason: "This source is already in the library." }],
        totalAddedDocuments: 3,
        needsIndexing: true,
      }),
    );

    await renderApp();
    fireEvent.click(screen.getByRole("button", { name: "Add files or folders" }));
    const dialog = await screen.findByRole("dialog");
    expect(within(dialog).getByRole("heading", { name: "Add files or folders" })).toBeInTheDocument();
    expect(within(dialog).getByRole("radio", { name: "Add to Alpha Library" })).toBeChecked();

    fireEvent.click(within(dialog).getByRole("button", { name: /Choose files/ }));
    const addButton = await findEnabledButton("Add 2 sources to Alpha Library");
    expect(mocks.addSources).not.toHaveBeenCalled();

    fireEvent.click(addButton);
    await waitFor(() => expect(mocks.addSources).toHaveBeenCalledTimes(1));
    expect(mocks.addSources).toHaveBeenCalledWith({
      libraryId: "lib-1",
      libraryName: null,
      paths: ["C:\\Docs\\a.pdf", "C:\\Docs\\b.pdf"],
      includeSubfolders: true,
    });
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    // The workspace was refreshed, not retargeted: no activation, same heading.
    expect(mocks.activateLibrary).not.toHaveBeenCalled();
    expect(mocks.bootstrap).toHaveBeenCalledTimes(2);
    expect(screen.getByRole("heading", { level: 1, name: "Alpha Library" })).toBeInTheDocument();
    // A second manual refresh is only required if the backend had not kept the workspace.
    await waitFor(() => expect(mocks.startIndex).toHaveBeenCalledWith("lib-1"));
    expect(
      screen.getByText(
        /Added 2 sources to “Alpha Library” · 3 documents discovered · 1 selected path skipped · indexing started/,
      ),
    ).toBeInTheDocument();
    expect(
      screen.getByText(/1 selected path skipped: This source is already in the library\./),
    ).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Retry indexing" })).toBeNull();
  });

  it("shows the committed destination as waiting when the index slot is busy, and Retry only starts indexing", async () => {
    await renderApp();
    // Start an index run for the destination from the header; the single slot is now busy.
    fireEvent.click(screen.getByRole("button", { name: "Refresh index" }));
    await waitFor(() => expect(mocks.startIndex).toHaveBeenCalledTimes(1));
    expect(mocks.startIndex).toHaveBeenLastCalledWith("lib-1");

    // The workspace header add action is disabled while its library indexes.
    // The sidebar New library entry still opens the dialog, where the user can
    // explicitly switch to the existing destination.
    const sidebar = screen.getByRole("complementary", { name: "ClueDocs navigation" });
    fireEvent.click(within(sidebar).getByRole("button", { name: "New library" }));
    const dialog = await screen.findByRole("dialog");
    fireEvent.click(within(dialog).getByRole("radio", { name: "Add to Alpha Library" }));
    await typePath("C:\\Docs\\New Folder");
    const addButton = await findEnabledButton("Add 1 source to Alpha Library");
    fireEvent.click(addButton);
    await waitFor(() => expect(mocks.addSources).toHaveBeenCalledTimes(1));

    const retry = await screen.findByRole("button", { name: "Retry indexing" });
    expect(retry.closest(".source-flow-waiting")).toHaveTextContent(
      "Alpha Library has committed sources waiting to be indexed.",
    );
    expect(screen.queryByRole("dialog")).toBeNull();
    // The busy slot did not start a second indexing job, and sources were submitted once.
    expect(mocks.startIndex).toHaveBeenCalledTimes(1);
    expect(mocks.addSources).toHaveBeenCalledTimes(1);

    // Retrying while the same run is still active is refused and keeps the notice.
    fireEvent.click(retry);
    await flushAsync();
    expect(mocks.startIndex).toHaveBeenCalledTimes(1);
    expect(screen.getByRole("button", { name: "Retry indexing" })).toBeInTheDocument();

    // The pre-existing run finishes; the committed destination is still waiting.
    await emitEvent("index-progress", makeProgress());
    expect(screen.getByRole("button", { name: "Retry indexing" })).toBeInTheDocument();
    expect(mocks.addSources).toHaveBeenCalledTimes(1);

    fireEvent.click(screen.getByRole("button", { name: "Retry indexing" }));
    await waitFor(() => expect(mocks.startIndex).toHaveBeenCalledTimes(2));
    expect(mocks.startIndex).toHaveBeenLastCalledWith("lib-1");
    await waitFor(() =>
      expect(screen.queryByRole("button", { name: "Retry indexing" })).toBeNull(),
    );
    // Retry only ever starts indexing; the sources were never submitted twice.
    expect(mocks.addSources).toHaveBeenCalledTimes(1);
  });

  it("shows a waiting notice when indexing fails to start and Retry starts indexing without re-adding", async () => {
    mocks.startIndex.mockRejectedValueOnce(new Error("Index start failed"));
    mocks.bootstrap.mockResolvedValue(makeBootstrap());

    await renderApp();
    fireEvent.click(screen.getByRole("button", { name: "Add files or folders" }));
    const dialog = await screen.findByRole("dialog");
    await typePath("C:\\Docs\\New Folder");
    const addButton = await findEnabledButton("Add 1 source to Alpha Library");
    fireEvent.click(addButton);
    await waitFor(() => expect(mocks.addSources).toHaveBeenCalledTimes(1));
    await waitFor(() => expect(mocks.startIndex).toHaveBeenCalledTimes(1));

    const retry = await screen.findByRole("button", { name: "Retry indexing" });
    expect(retry.closest(".source-flow-waiting")).toHaveTextContent(
      "Alpha Library has committed sources waiting to be indexed.",
    );
    expect(screen.getByText("Index start failed")).toBeInTheDocument();
    expect(screen.queryByRole("dialog")).toBeNull();

    // A retry attempt that fails to start must not clear the waiting notice.
    mocks.startIndex.mockRejectedValueOnce(new Error("Index is still unavailable"));
    fireEvent.click(retry);
    await waitFor(() => expect(mocks.startIndex).toHaveBeenCalledTimes(2));
    expect(screen.getByRole("button", { name: "Retry indexing" })).toBeInTheDocument();
    expect(mocks.addSources).toHaveBeenCalledTimes(1);

    mocks.startIndex.mockResolvedValueOnce({ libraryId: "lib-1", started: true });
    fireEvent.click(screen.getByRole("button", { name: "Retry indexing" }));
    await waitFor(() => expect(mocks.startIndex).toHaveBeenCalledTimes(3));
    expect(mocks.startIndex).toHaveBeenLastCalledWith("lib-1");
    await waitFor(() =>
      expect(screen.queryByRole("button", { name: "Retry indexing" })).toBeNull(),
    );
    expect(mocks.addSources).toHaveBeenCalledTimes(1);
  });

  it("cancelling the dialog writes nothing and never starts indexing", async () => {
    await renderApp();
    fireEvent.click(screen.getByRole("button", { name: "Add files or folders" }));
    const dialog = await screen.findByRole("dialog");
    await typePath("C:\\Docs\\Abandoned");
    await findEnabledButton("Add 1 source to Alpha Library");
    expect(mocks.previewSources).toHaveBeenCalledTimes(1);

    fireEvent.click(within(dialog).getByRole("button", { name: "Close dialog" }));
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    await flushAsync();
    expect(mocks.addSources).not.toHaveBeenCalled();
    expect(mocks.startIndex).not.toHaveBeenCalled();
    expect(mocks.bootstrap).toHaveBeenCalledTimes(1);
    expect(screen.queryByRole("button", { name: "Retry indexing" })).toBeNull();
  });

  it("closing the dialog while commit revalidation is pending adds nothing and starts nothing", async () => {
    const preflight = deferred<PreviewSourcesResponse>();
    let calls = 0;
    mocks.previewSources.mockImplementation((paths: string[]) => {
      calls += 1;
      return calls === 1 ? Promise.resolve(previewResponse(paths)) : preflight.promise;
    });

    await renderApp();
    fireEvent.click(screen.getByRole("button", { name: "Add files or folders" }));
    const dialog = await screen.findByRole("dialog");
    await typePath("C:\\Docs\\Pending Folder");
    fireEvent.click(await findEnabledButton("Add 1 source to Alpha Library"));
    await waitFor(() => expect(calls).toBe(2));
    expect(mocks.addSources).not.toHaveBeenCalled();

    // Escape / X / backdrop all just close the dialog: cancel before dispatch.
    const closeButton = within(dialog).getByRole("button", { name: "Close dialog" });
    expect(closeButton).toBeEnabled();
    fireEvent.click(closeButton);
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    await act(async () => {
      preflight.resolve(previewResponse(["C:\\Docs\\Pending Folder"]));
      await preflight.promise;
    });
    await flushAsync();

    expect(mocks.addSources).not.toHaveBeenCalled();
    expect(mocks.startIndex).not.toHaveBeenCalled();
    expect(mocks.bootstrap).toHaveBeenCalledTimes(1);
    expect(screen.queryByRole("button", { name: "Retry indexing" })).toBeNull();
    expect(document.querySelector(".toast-success")).toBeNull();
  });

  it("locks dialog dismissal while addSources is in flight and reports the commit once it resolves", async () => {
    const pendingAdd = deferred<AddSourcesResponse>();
    mocks.addSources.mockReturnValueOnce(pendingAdd.promise);
    await renderApp();
    fireEvent.click(screen.getByRole("button", { name: "Add files or folders" }));
    const dialog = await screen.findByRole("dialog");
    await typePath("C:\\Docs\\New Folder");
    fireEvent.click(await findEnabledButton("Add 1 source to Alpha Library"));
    await waitFor(() => expect(mocks.addSources).toHaveBeenCalledTimes(1));

    // The write is now dispatched: Escape, backdrop and Close cannot dismiss
    // the dialog, so the committed result cannot be lost with an unmount.
    const closeButton = within(dialog).getByRole("button", { name: "Close dialog" });
    expect(closeButton).toBeDisabled();
    fireEvent.keyDown(dialog, { key: "Escape" });
    expect(screen.getByRole("dialog")).toBeInTheDocument();
    const backdrop = document.querySelector(".modal-backdrop") as HTMLElement;
    expect(backdrop).not.toBeNull();
    fireEvent.mouseDown(backdrop);
    expect(screen.getByRole("dialog")).toBeInTheDocument();
    fireEvent.click(closeButton);
    expect(screen.getByRole("dialog")).toBeInTheDocument();
    expect(mocks.bootstrap).toHaveBeenCalledTimes(1);
    expect(mocks.startIndex).not.toHaveBeenCalled();

    // Resolving the commit closes the dialog and runs refresh, indexing and
    // the committed toast reporting the actual destination/counts.
    await act(async () => {
      pendingAdd.resolve(
        addResponse({ library: alpha, sourceCount: 1, totalAddedDocuments: 4 }),
      );
      await pendingAdd.promise;
    });
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    await waitFor(() => expect(mocks.bootstrap).toHaveBeenCalledTimes(2));
    await waitFor(() => expect(mocks.startIndex).toHaveBeenCalledWith("lib-1"));
    expect(
      await screen.findByText(
        /Added 1 source to “Alpha Library” · 4 documents discovered · indexing started/,
      ),
    ).toBeInTheDocument();
    expect(mocks.addSources).toHaveBeenCalledTimes(1);
  });

  it("keeps committed destination, counts and waiting/Retry when the workspace refresh fails after commit", async () => {
    await renderApp();
    mocks.bootstrap.mockRejectedValueOnce(new Error("Workspace refresh failed"));
    mocks.startIndex.mockRejectedValueOnce(new Error("Index start failed"));

    fireEvent.click(screen.getByRole("button", { name: "Add files or folders" }));
    const dialog = await screen.findByRole("dialog");
    await typePath("C:\\Docs\\New Folder");
    fireEvent.click(await findEnabledButton("Add 1 source to Alpha Library"));
    await waitFor(() => expect(mocks.addSources).toHaveBeenCalledTimes(1));

    // The commit toast reports the actual destination/counts despite the
    // refresh failing, and indexing was still attempted for the committed
    // library.
    expect(
      await screen.findByText(
        /Added 1 source to “Alpha Library” · 4 documents discovered · indexing waiting to start/,
      ),
    ).toBeInTheDocument();
    expect(screen.queryByRole("dialog")).toBeNull();
    await waitFor(() => expect(mocks.startIndex).toHaveBeenCalledWith("lib-1"));
    expect(
      screen.getByText(
        /Committed to “Alpha Library”, but the workspace could not be refreshed: Workspace refresh failed/,
      ),
    ).toBeInTheDocument();
    const retry = await screen.findByRole("button", { name: "Retry indexing" });
    expect(retry.closest(".source-flow-waiting")).toHaveTextContent(
      "Alpha Library has committed sources waiting to be indexed.",
    );

    // Retry starts indexing only; the sources are never submitted twice.
    mocks.startIndex.mockResolvedValueOnce({ libraryId: "lib-1", started: true });
    fireEvent.click(retry);
    await waitFor(() => expect(mocks.startIndex).toHaveBeenCalledTimes(2));
    expect(mocks.startIndex).toHaveBeenLastCalledWith("lib-1");
    await waitFor(() =>
      expect(screen.queryByRole("button", { name: "Retry indexing" })).toBeNull(),
    );
    expect(mocks.addSources).toHaveBeenCalledTimes(1);
  });

  it("clears a waiting notice when a new run starts through the normal Refresh index action after the prior run ends", async () => {
    await renderApp();
    // A pre-existing run is active for the destination when the add commits.
    fireEvent.click(screen.getByRole("button", { name: "Refresh index" }));
    await waitFor(() => expect(mocks.startIndex).toHaveBeenCalledTimes(1));
    const sidebar = screen.getByRole("complementary", { name: "ClueDocs navigation" });
    fireEvent.click(within(sidebar).getByRole("button", { name: "New library" }));
    const dialog = await screen.findByRole("dialog");
    fireEvent.click(within(dialog).getByRole("radio", { name: "Add to Alpha Library" }));
    await typePath("C:\\Docs\\New Folder");
    fireEvent.click(await findEnabledButton("Add 1 source to Alpha Library"));
    await waitFor(() => expect(mocks.addSources).toHaveBeenCalledTimes(1));
    await screen.findByRole("button", { name: "Retry indexing" });

    // The pre-existing run ends; the notice stays until something new starts.
    await emitEvent("index-progress", makeProgress());
    expect(screen.getByRole("button", { name: "Retry indexing" })).toBeInTheDocument();

    // A genuinely new run started through the normal header action clears it.
    fireEvent.click(screen.getByRole("button", { name: "Refresh index" }));
    await waitFor(() => expect(mocks.startIndex).toHaveBeenCalledTimes(2));
    expect(mocks.startIndex).toHaveBeenLastCalledWith("lib-1");
    await waitFor(() =>
      expect(screen.queryByRole("button", { name: "Retry indexing" })).toBeNull(),
    );
    expect(mocks.addSources).toHaveBeenCalledTimes(1);
  });

  it("reports no new documents added when an added source only aliases documents already known", async () => {
    mocks.addSources.mockResolvedValue(
      addResponse({
        library: alpha,
        sourceCount: 1,
        totalAddedDocuments: 0,
        needsIndexing: false,
      }),
    );
    await renderApp();
    fireEvent.click(screen.getByRole("button", { name: "Add files or folders" }));
    const dialog = await screen.findByRole("dialog");
    await typePath("C:\\Docs\\Alias Folder");
    fireEvent.click(await findEnabledButton("Add 1 source to Alpha Library"));
    await waitFor(() => expect(mocks.addSources).toHaveBeenCalledTimes(1));

    expect(
      await screen.findByText(
        /Added 1 source to “Alpha Library” · 0 documents discovered · no new documents added/,
      ),
    ).toBeInTheDocument();
    expect(screen.queryByText(/no supported documents found yet/)).toBeNull();
    expect(mocks.startIndex).not.toHaveBeenCalled();
    expect(screen.queryByRole("button", { name: "Retry indexing" })).toBeNull();
  });
});
