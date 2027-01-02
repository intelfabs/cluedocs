import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type {
  AddSourcesResponse,
  CoverageSummary,
  LibrarySummary,
  PathPreview,
  PreviewSourcesResponse,
} from "../types";

const mocks = vi.hoisted(() => ({
  pickFolder: vi.fn(),
  pickFiles: vi.fn(),
  previewSources: vi.fn(),
  addSources: vi.fn(),
}));

vi.mock("../api", () => ({
  api: {
    previewSources: mocks.previewSources,
    addSources: mocks.addSources,
  },
  isTauriRuntime: () => false,
  pickFolder: mocks.pickFolder,
  pickFiles: mocks.pickFiles,
}));

import { AddSourcesCard } from "../components/AddSourcesCard";

const coverage: CoverageSummary = {
  searchable: 3,
  noText: 0,
  encrypted: 0,
  corrupt: 0,
  unsupported: 0,
  excluded: 0,
  unavailable: 0,
  pending: 0,
  changed: 0,
  missing: 0,
  totalDocuments: 3,
  totalLocations: 4,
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

const library = makeLibrary("lib-1", "Research");

function baseName(input: string): string {
  const parts = input.split(/[\\/]/).filter(Boolean);
  return parts.length > 0 ? parts[parts.length - 1] : input;
}

function item(input: string, overrides: Partial<PathPreview> = {}): PathPreview {
  const isFile = /\.[a-z0-9]+$/i.test(input.trim());
  const name = baseName(input);
  return {
    input,
    resolvedPath: input,
    kind: isFile ? "file" : "folder",
    displayName: name,
    isNetwork: false,
    format: isFile ? "pdf" : null,
    supportedCount: isFile ? 1 : 3,
    unsupportedCount: 0,
    totalBytes: 512,
    warning: null,
    error: null,
    ...overrides,
  };
}

function previewOf(
  items: PathPreview[],
  overrides: Partial<PreviewSourcesResponse> = {},
): PreviewSourcesResponse {
  const valid = items.filter((entry) => !entry.error);
  const supported = valid.reduce((sum, entry) => sum + entry.supportedCount, 0);
  const unsupported = valid.reduce((sum, entry) => sum + entry.unsupportedCount, 0);
  return {
    items,
    totalSupported: supported,
    totalUnsupported: unsupported,
    validCount: valid.length,
    addableCount: valid.length,
    newDocumentCount: supported,
    existingDocumentCount: 0,
    overlapDocumentCount: 0,
    overlaps: [],
    skipped: [],
    ...overrides,
  };
}

function autoPreview(paths: string[]): PreviewSourcesResponse {
  return previewOf(paths.map((path) => item(path)));
}

function addResponse(overrides: Partial<AddSourcesResponse> = {}): AddSourcesResponse {
  return {
    library: { ...library, indexRevision: 0 },
    addedSources: [
      {
        id: "source-1",
        libraryId: "lib-1",
        kind: "folder",
        path: "C:\\Docs\\Research",
        displayName: "Research",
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

async function click(element: HTMLElement) {
  await act(async () => {
    fireEvent.click(element);
  });
}

async function typePath(value: string) {
  fireEvent.change(screen.getByLabelText(/Folder or document path/i), {
    target: { value },
  });
}

async function waitForButton(name: string | RegExp) {
  await waitFor(
    () => expect(screen.getByRole("button", { name })).toBeEnabled(),
    { timeout: 3000 },
  );
  return screen.getByRole("button", { name });
}

function renderLibraryCard(overrides: Partial<Parameters<typeof AddSourcesCard>[0]> = {}) {
  const onAdded = vi.fn();
  const onError = vi.fn();
  const utils = render(
    <AddSourcesCard
      libraries={[library]}
      currentLibraryId="lib-1"
      scopeKind="library"
      onAdded={onAdded}
      onError={onError}
      {...overrides}
    />,
  );
  return { ...utils, onAdded, onError };
}

describe("AddSourcesCard destination defaults and options", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.pickFolder.mockResolvedValue(null);
    mocks.pickFiles.mockResolvedValue([]);
    mocks.previewSources.mockImplementation(async (paths: string[]) => autoPreview(paths));
    mocks.addSources.mockResolvedValue(addResponse());
  });

  it("physical library: defaults to that exact library, offers current + create, and previews with its id", async () => {
    const other = makeLibrary("lib-2", "Second Library");
    const { onAdded } = renderLibraryCard({ libraries: [library, other] });

    const addToCurrent = screen.getByRole("radio", { name: "Add to Research" });
    expect(addToCurrent).toBeChecked();
    expect(screen.getByRole("radio", { name: "Create a new library" })).not.toBeChecked();
    // The physical-library dialog offers the current library and create only.
    expect(screen.queryByRole("radio", { name: /Add to Second Library/ })).toBeNull();
    expect(screen.queryByLabelText("New library name")).toBeNull();

    await typePath("C:\\Docs\\Typed");
    await waitFor(() =>
      expect(mocks.previewSources).toHaveBeenCalledWith(["C:\\Docs\\Typed"], true, "lib-1"),
    );
    const addButton = await waitForButton("Add 1 source to Research");
    expect(mocks.addSources).not.toHaveBeenCalled();

    await click(addButton);
    await waitFor(() => expect(mocks.addSources).toHaveBeenCalledTimes(1));
    expect(mocks.addSources).toHaveBeenCalledWith({
      libraryId: "lib-1",
      libraryName: null,
      paths: ["C:\\Docs\\Typed"],
      includeSubfolders: true,
    });
    // Revalidation used the exact same destination and paths before adding.
    expect(mocks.previewSources).toHaveBeenNthCalledWith(2, ["C:\\Docs\\Typed"], true, "lib-1");
    expect(onAdded).toHaveBeenCalledWith(expect.objectContaining({ needsIndexing: true }), true);
  });

  it("new-library entry starts in create mode with the name field visible", async () => {
    const { onAdded } = renderLibraryCard({
      libraries: [library],
      currentLibraryId: null,
      scopeKind: "new-library",
    });

    expect(screen.getByRole("radio", { name: "Create a new library" })).toBeChecked();
    expect(screen.getByRole("radio", { name: "Add to Research" })).not.toBeChecked();
    const nameInput = screen.getByLabelText("New library name");
    expect(nameInput).toHaveValue("");
    expect(screen.getByText("Enter a library name.")).toBeInTheDocument();

    await typePath("C:\\Docs\\Folder");
    await waitFor(() => expect(screen.getByLabelText("New library name")).toHaveValue("Folder"));
    const createButton = await waitForButton("Create library Folder with 1 source");

    await click(createButton);
    await waitFor(() => expect(mocks.addSources).toHaveBeenCalledTimes(1));
    expect(mocks.addSources).toHaveBeenCalledWith({
      libraryId: null,
      libraryName: "Folder",
      paths: ["C:\\Docs\\Folder"],
      includeSubfolders: true,
    });
    expect(mocks.previewSources).toHaveBeenLastCalledWith(["C:\\Docs\\Folder"], true, null);
    expect(onAdded).toHaveBeenCalledTimes(1);
  });

  it("all-libraries entry preselects no destination, never infers the current library, and requires a choice", async () => {
    const second = makeLibrary("lib-2", "Second Library");
    renderLibraryCard({
      libraries: [library, second],
      currentLibraryId: "lib-1",
      scopeKind: "all-libraries",
    });

    expect(screen.getByRole("radio", { name: "Add to Research" })).not.toBeChecked();
    expect(screen.getByRole("radio", { name: "Add to Second Library" })).not.toBeChecked();
    expect(screen.getByRole("radio", { name: "Create a new library" })).not.toBeChecked();
    expect(
      screen.getByText(/Choose an existing library or create a new one before adding sources/),
    ).toBeInTheDocument();

    await typePath("C:\\Docs\\Folder");
    expect(screen.getByRole("button", { name: "Add sources" })).toBeDisabled();
    // No destination means no preview request and certainly no add.
    await act(async () => {
      await new Promise((resolve) => window.setTimeout(resolve, 340));
    });
    expect(mocks.previewSources).not.toHaveBeenCalled();
    expect(mocks.addSources).not.toHaveBeenCalled();

    await click(screen.getByRole("radio", { name: "Add to Second Library" }));
    await waitFor(() =>
      expect(mocks.previewSources).toHaveBeenCalledWith(["C:\\Docs\\Folder"], true, "lib-2"),
    );
    await waitForButton("Add 1 source to Second Library");

    await click(screen.getByRole("radio", { name: "Create a new library" }));
    await waitFor(() => expect(screen.getByLabelText("New library name")).toHaveValue("Folder"));
    await waitForButton("Create library Folder with 1 source");
    expect(mocks.previewSources).toHaveBeenLastCalledWith(["C:\\Docs\\Folder"], true, null);
  });

  it("no libraries: hides the destination selector and states up front that choosing a folder creates the first library", async () => {
    mocks.pickFolder.mockResolvedValue("C:\\Docs\\First Library");
    const { onAdded } = renderLibraryCard({
      libraries: [],
      currentLibraryId: null,
    });

    expect(screen.queryByRole("radio")).toBeNull();
    expect(screen.queryByLabelText("New library name")).toBeNull();
    expect(screen.getByText(/This creates your first library/)).toBeInTheDocument();
    expect(
      screen.getByText(/Choosing a folder adds it right away and creates your first library/),
    ).toBeInTheDocument();

    await click(screen.getByRole("button", { name: /Choose folder/ }));
    await waitFor(() => expect(mocks.addSources).toHaveBeenCalledTimes(1));
    // First-run keeps the backend default name.
    expect(mocks.addSources).toHaveBeenCalledWith({
      libraryId: null,
      libraryName: null,
      paths: ["C:\\Docs\\First Library"],
      includeSubfolders: true,
    });
    expect(mocks.previewSources).not.toHaveBeenCalled();
    expect(onAdded).toHaveBeenCalledWith(expect.objectContaining({ needsIndexing: true }), true);
  });

  it("first-run typed paths preview with the new-library destination and wait for confirmation", async () => {
    const { onAdded } = renderLibraryCard({ libraries: [], currentLibraryId: null });
    await typePath("C:\\Docs\\Typed");
    await waitFor(() =>
      expect(mocks.previewSources).toHaveBeenCalledWith(["C:\\Docs\\Typed"], true, null),
    );
    const createButton = await waitForButton("Create first library with 1 source");
    expect(mocks.addSources).not.toHaveBeenCalled();

    await click(createButton);
    await waitFor(() => expect(mocks.addSources).toHaveBeenCalledTimes(1));
    expect(mocks.addSources).toHaveBeenCalledWith({
      libraryId: null,
      libraryName: null,
      paths: ["C:\\Docs\\Typed"],
      includeSubfolders: true,
    });
    expect(onAdded).toHaveBeenCalledTimes(1);
  });

  it("does not auto-add when a library exists and the native folder picker is used; it previews and waits", async () => {
    mocks.pickFolder.mockResolvedValue("C:\\Docs\\Picked");
    const { onAdded } = renderLibraryCard();

    await click(screen.getByRole("button", { name: /Choose folder/ }));
    await waitFor(() =>
      expect(mocks.previewSources).toHaveBeenCalledWith(["C:\\Docs\\Picked"], true, "lib-1"),
    );
    await waitForButton("Add 1 source to Research");
    expect(mocks.addSources).not.toHaveBeenCalled();
    expect(onAdded).not.toHaveBeenCalled();

    await click(screen.getByRole("button", { name: "Add 1 source to Research" }));
    await waitFor(() => expect(mocks.addSources).toHaveBeenCalledTimes(1));
    expect(mocks.addSources).toHaveBeenCalledWith({
      libraryId: "lib-1",
      libraryName: null,
      paths: ["C:\\Docs\\Picked"],
      includeSubfolders: true,
    });
    expect(onAdded).toHaveBeenCalledWith(expect.anything(), true);
  });

  it("cancelling the native folder picker writes nothing", async () => {
    mocks.pickFolder.mockResolvedValue(null);
    const { onAdded, onError } = renderLibraryCard();

    await click(screen.getByRole("button", { name: /Choose folder/ }));

    expect(mocks.pickFolder).toHaveBeenCalledTimes(1);
    await act(async () => {
      await new Promise((resolve) => window.setTimeout(resolve, 340));
    });
    expect(mocks.previewSources).not.toHaveBeenCalled();
    expect(mocks.addSources).not.toHaveBeenCalled();
    expect(onAdded).not.toHaveBeenCalled();
    expect(onError).not.toHaveBeenCalled();
    expect(screen.queryByRole("alert")).toBeNull();
    expect(screen.getByRole("button", { name: /Choose folder/ })).toBeEnabled();
  });

  it("physical-library helper text says nothing is added until the destination is confirmed", () => {
    renderLibraryCard();
    expect(
      screen.getByText(/Nothing is added until you review the preview and confirm the destination/),
    ).toBeInTheDocument();
  });
});

describe("AddSourcesCard naming", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.pickFolder.mockResolvedValue(null);
    mocks.pickFiles.mockResolvedValue([]);
    mocks.addSources.mockResolvedValue(addResponse());
  });

  it("derives the name from the first valid chosen folder, otherwise the first valid file stem, and stops after typing", async () => {
    mocks.previewSources.mockImplementation(async (paths: string[]) => {
      if (paths[0] === "C:\\Docs\\report.final.pdf") {
        return previewOf([
          item("C:\\Docs\\report.final.pdf", {
            kind: "file",
            displayName: "report.final.pdf",
            format: "pdf",
            supportedCount: 1,
          }),
        ]);
      }
      return autoPreview(paths);
    });
    const { onAdded } = renderLibraryCard({
      libraries: [library],
      currentLibraryId: null,
      scopeKind: "new-library",
    });
    const nameInput = () => screen.getByLabelText("New library name") as HTMLInputElement;

    await typePath("C:\\Docs\\report.final.pdf");
    await waitFor(() => expect(nameInput().value).toBe("report.final"));

    await typePath("C:\\Docs\\Chosen Folder");
    await waitFor(() => expect(nameInput().value).toBe("Chosen Folder"));

    // Typed names stop being replaced by later previews.
    fireEvent.change(nameInput(), { target: { value: "My Custom Name" } });
    await typePath("C:\\Docs\\Another Folder");
    await waitFor(() =>
      expect(mocks.previewSources).toHaveBeenLastCalledWith(
        ["C:\\Docs\\Another Folder"],
        true,
        null,
      ),
    );
    await waitForButton("Create library My Custom Name with 1 source");
    expect(nameInput().value).toBe("My Custom Name");

    await click(screen.getByRole("button", { name: "Create library My Custom Name with 1 source" }));
    await waitFor(() => expect(mocks.addSources).toHaveBeenCalledTimes(1));
    expect(mocks.addSources).toHaveBeenCalledWith({
      libraryId: null,
      libraryName: "My Custom Name",
      paths: ["C:\\Docs\\Another Folder"],
      includeSubfolders: true,
    });
    expect(onAdded).toHaveBeenCalledTimes(1);
  });

  it("validates the trimmed name and keeps the typed name through preview updates", async () => {
    const { onAdded } = renderLibraryCard({
      libraries: [library],
      currentLibraryId: null,
      scopeKind: "new-library",
    });
    const nameInput = () => screen.getByLabelText("New library name") as HTMLInputElement;

    await typePath("C:\\Docs\\Folder");
    await waitFor(() => expect(nameInput().value).toBe("Folder"));

    fireEvent.change(nameInput(), { target: { value: "   " } });
    await waitFor(() => expect(screen.getByText("Enter a library name.")).toBeInTheDocument());
    expect(screen.getByRole("button", { name: "Create library" })).toBeDisabled();

    fireEvent.change(nameInput(), { target: { value: "  Trimmed Name  " } });
    const createButton = await waitForButton("Create library Trimmed Name with 1 source");

    // A preview update does not overwrite the typed name.
    fireEvent.click(screen.getByRole("checkbox", { name: /Include subfolders/i }));
    await waitFor(() =>
      expect(mocks.previewSources).toHaveBeenLastCalledWith(["C:\\Docs\\Folder"], false, null),
    );
    await waitForButton("Create library Trimmed Name with 1 source");
    expect(nameInput().value).toBe("  Trimmed Name  ");

    await click(createButton);
    await waitFor(() => expect(mocks.addSources).toHaveBeenCalledTimes(1));
    expect(mocks.addSources).toHaveBeenCalledWith({
      libraryId: null,
      libraryName: "Trimmed Name",
      paths: ["C:\\Docs\\Folder"],
      includeSubfolders: false,
    });
    expect(onAdded).toHaveBeenCalledTimes(1);
  });
});

describe("AddSourcesCard preview counts, warnings and states", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.pickFolder.mockResolvedValue(null);
    mocks.pickFiles.mockResolvedValue([]);
    mocks.previewSources.mockImplementation(async (paths: string[]) => autoPreview(paths));
    mocks.addSources.mockResolvedValue(addResponse());
  });

  it("uses addableCount for the action, separates discovered/new/existing counts and shows invalid items", async () => {
    mocks.previewSources.mockResolvedValue(
      previewOf(
        [
          item("C:\\Docs\\Research", { supportedCount: 5 }),
          item("C:\\Docs\\Missing.txt", {
            resolvedPath: null,
            kind: null,
            displayName: null,
            error: "This path does not exist.",
          }),
        ],
        {
          totalSupported: 5,
          totalUnsupported: 2,
          validCount: 1,
          addableCount: 1,
          newDocumentCount: 4,
          existingDocumentCount: 2,
          skipped: [{ input: "C:\\Docs\\Missing.txt", reason: "This path does not exist." }],
        },
      ),
    );
    renderLibraryCard();
    await typePath("C:\\Docs\\Research");

    await waitFor(() => expect(screen.getByText("1 source to add")).toBeInTheDocument());
    expect(screen.getByText(/1 valid source/)).toBeInTheDocument();
    expect(screen.getByText(/5 supported documents discovered/)).toBeInTheDocument();
    expect(screen.getByText(/4 new documents/)).toBeInTheDocument();
    expect(
      screen.getByText(/2 existing documents already in “Research”/),
    ).toBeInTheDocument();
    expect(screen.getByText(/2 unsupported files not searchable/)).toBeInTheDocument();
    expect(screen.getByRole("alert")).toHaveTextContent("This path does not exist.");
    // An invalid input's error is shown once (not repeated by the skipped list).
    expect(screen.getAllByText(/This path does not exist\./)).toHaveLength(1);
    expect(screen.getByRole("button", { name: "Add 1 source to Research" })).toBeEnabled();
  });

  it("counts only addable sources in the button when some valid sources are skipped", async () => {
    mocks.previewSources.mockResolvedValue(
      previewOf(
        [item("C:\\Docs\\Research", { supportedCount: 4 }), item("C:\\Docs\\Existing")],
        {
          validCount: 2,
          addableCount: 1,
          newDocumentCount: 4,
          existingDocumentCount: 0,
          skipped: [
            { input: "C:\\Docs\\Existing", reason: "This source is already in the library." },
          ],
        },
      ),
    );
    renderLibraryCard();
    await typePath("C:\\Docs\\Research");

    await waitFor(() =>
      expect(screen.getByRole("button", { name: "Add 1 source to Research" })).toBeEnabled(),
    );
    // Not "Add 2 sources": addableCount is the number the backend would register.
    expect(screen.queryByRole("button", { name: /Add 2 sources/ })).toBeNull();
    expect(screen.getByText("1 source skipped")).toBeInTheDocument();
    expect(screen.getByText(/This source is already in the library\./)).toBeInTheDocument();
  });

  it("treats a valid folder with no supported documents distinctly from an invalid path", async () => {
    mocks.previewSources.mockResolvedValue(
      previewOf(
        [
          item("C:\\Docs\\Empty Folder", {
            supportedCount: 0,
            unsupportedCount: 2,
          }),
        ],
        { totalSupported: 0, totalUnsupported: 2, newDocumentCount: 0 },
      ),
    );
    renderLibraryCard();
    await typePath("C:\\Docs\\Empty Folder");

    await waitFor(() =>
      expect(screen.getByText(/valid but contains no supported documents yet/)).toBeInTheDocument(),
    );
    expect(screen.getByText("No supported documents found yet")).toBeInTheDocument();
    expect(screen.queryByRole("alert")).toBeNull();
    const addButton = await waitForButton("Add 1 source to Research");
    await click(addButton);
    await waitFor(() => expect(mocks.addSources).toHaveBeenCalledTimes(1));
  });

  it("disables and explains when the input is invalid and nothing is addable", async () => {
    mocks.previewSources.mockResolvedValue(
      previewOf(
        [
          item("C:\\Docs\\Missing.txt", {
            resolvedPath: null,
            kind: null,
            displayName: null,
            error: "This path does not exist.",
          }),
        ],
        {
          validCount: 0,
          addableCount: 0,
          newDocumentCount: 0,
          skipped: [{ input: "C:\\Docs\\Missing.txt", reason: "This path does not exist." }],
        },
      ),
    );
    renderLibraryCard();
    await typePath("C:\\Docs\\Missing.txt");

    await waitFor(() =>
      expect(screen.getByText(/Nothing can be added yet/)).toBeInTheDocument(),
    );
    expect(screen.getByRole("alert")).toHaveTextContent("This path does not exist.");
    expect(screen.getByRole("button", { name: "Add 0 sources to Research" })).toBeDisabled();
  });

  it("warns about overlaps, names the owning library by id, and disambiguates same-named libraries", async () => {
    const alpha = makeLibrary("lib-alpha-111", "Research", {
      coverage: { ...coverage, searchable: 3 },
    });
    const beta = makeLibrary("lib-beta-222", "Research", {
      coverage: { ...coverage, searchable: 6 },
    });
    mocks.previewSources.mockResolvedValue(
      previewOf([item("C:\\Docs\\Shared Folder", { supportedCount: 2 })], {
        addableCount: 1,
        newDocumentCount: 2,
        overlapDocumentCount: 2,
        overlaps: [
          {
            input: "C:\\Docs\\Shared Folder",
            resolvedPath: "C:\\Docs\\Shared Folder",
            displayName: "shared.txt",
            libraryId: "lib-beta-222",
            documentId: "doc-shared",
            status: "indexed",
          },
          {
            input: "C:\\Docs\\Shared Folder",
            resolvedPath: "C:\\Docs\\Shared Folder",
            displayName: "pending.txt",
            libraryId: "lib-beta-222",
            documentId: "doc-pending",
            status: "pending",
          },
        ],
      }),
    );
    renderLibraryCard({ libraries: [alpha, beta], currentLibraryId: "lib-alpha-111" });
    await typePath("C:\\Docs\\Shared Folder");

    await waitFor(() =>
      expect(screen.getByText(/2 documents also in another library\./)).toBeInTheDocument(),
    );
    // The owning library is named by id, with count and short id because names collide.
    expect(
      screen.getByText("Research — 6 searchable documents · lib-beta"),
    ).toBeInTheDocument();
    expect(screen.getByText(/shared\.txt, pending\.txt/)).toBeInTheDocument();
    // The selected destination label is disambiguated the same way.
    expect(
      screen.getByRole("radio", { name: "Add to Research — 3 searchable documents · lib-alph" }),
    ).toBeChecked();
    await waitForButton("Add 1 source to Research — 3 searchable documents · lib-alph");
  });

  it("lists skipped sources with reasons when nothing new can be added", async () => {
    mocks.previewSources.mockResolvedValue(
      previewOf([item("C:\\Docs\\Research")], {
        validCount: 1,
        addableCount: 0,
        newDocumentCount: 0,
        skipped: [
          { input: "C:\\Docs\\Research", reason: "This source is already in the library." },
        ],
      }),
    );
    renderLibraryCard();
    await typePath("C:\\Docs\\Research");

    await waitFor(() => expect(screen.getByText("1 source skipped")).toBeInTheDocument());
    expect(screen.getByText(/This source is already in the library\./)).toBeInTheDocument();
    expect(screen.getByText(/Nothing new to add/)).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Add 0 sources to Research" })).toBeDisabled();
    expect(mocks.addSources).not.toHaveBeenCalled();
  });

  it("disables submit and explains when the library bound to the draft no longer exists", async () => {
    renderLibraryCard({ libraries: [library], currentLibraryId: "lib-gone" });

    expect(
      screen.getByText(/The selected library is no longer available/),
    ).toBeInTheDocument();
    await typePath("C:\\Docs\\Folder");
    await act(async () => {
      await new Promise((resolve) => window.setTimeout(resolve, 340));
    });
    expect(mocks.previewSources).not.toHaveBeenCalled();
    expect(
      screen.getByRole("button", { name: "Add sources to Unavailable library (lib-gone)" }),
    ).toBeDisabled();

    await click(screen.getByRole("radio", { name: "Add to Research" }));
    await waitFor(() =>
      expect(mocks.previewSources).toHaveBeenCalledWith(["C:\\Docs\\Folder"], true, "lib-1"),
    );
    await waitForButton("Add 1 source to Research");
  });
});

describe("AddSourcesCard stale replies, revalidation and duplicate submission", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.pickFolder.mockResolvedValue(null);
    mocks.pickFiles.mockResolvedValue([]);
    mocks.previewSources.mockImplementation(async (paths: string[]) => autoPreview(paths));
    mocks.addSources.mockResolvedValue(addResponse());
  });

  it("does not auto-add typed, pasted or dropped paths and keeps them pending confirmation", async () => {
    const { onAdded } = renderLibraryCard();
    const input = screen.getByLabelText(/Folder or document path/i);

    fireEvent.change(input, { target: { value: "C:\\Docs\\Typed" } });
    await waitFor(() =>
      expect(mocks.previewSources).toHaveBeenCalledWith(["C:\\Docs\\Typed"], true, "lib-1"),
    );
    await waitForButton("Add 1 source to Research");
    expect(mocks.addSources).not.toHaveBeenCalled();

    const droppedFile = Object.assign(new File(["x"], "drop.pdf"), { path: "C:\\Docs\\drop.pdf" });
    fireEvent.drop(document.querySelector(".source-card")!, {
      dataTransfer: { files: [droppedFile] },
    });
    await waitFor(() =>
      expect(mocks.previewSources).toHaveBeenCalledWith(["C:\\Docs\\drop.pdf"], true, "lib-1"),
    );
    await waitForButton("Add 1 source to Research");
    expect(mocks.addSources).not.toHaveBeenCalled();
    expect(onAdded).not.toHaveBeenCalled();
  });

  it("waits for confirmation for Choose files selections", async () => {
    mocks.pickFiles.mockResolvedValue(["C:\\Docs\\a.pdf", "C:\\Docs\\b.txt"]);
    mocks.previewSources.mockImplementation(async (paths: string[]) =>
      previewOf(
        paths.map((path) =>
          item(path, {
            kind: "file",
            format: "pdf",
            supportedCount: 1,
          }),
        ),
      ),
    );
    const { onAdded } = renderLibraryCard();

    await click(screen.getByRole("button", { name: /Choose files/ }));
    await waitFor(() => expect(mocks.previewSources).toHaveBeenCalled());
    const addButton = await waitForButton("Add 2 sources to Research");
    expect(mocks.addSources).not.toHaveBeenCalled();

    await click(addButton);
    await waitFor(() => expect(mocks.addSources).toHaveBeenCalledTimes(1));
    expect(mocks.addSources).toHaveBeenCalledWith({
      libraryId: "lib-1",
      libraryName: null,
      paths: ["C:\\Docs\\a.pdf", "C:\\Docs\\b.txt"],
      includeSubfolders: true,
    });
    expect(onAdded).toHaveBeenCalledWith(expect.anything(), true);
  });

  it("ignores a slower earlier path preview and adds only from the current preview", async () => {
    const slowOld = deferred<PreviewSourcesResponse>();
    mocks.previewSources.mockImplementation((paths: string[]) =>
      paths[0] === "C:\\Docs\\Old"
        ? slowOld.promise
        : Promise.resolve(autoPreview(paths)),
    );
    const { onAdded } = renderLibraryCard();
    const input = screen.getByLabelText(/Folder or document path/i);

    fireEvent.change(input, { target: { value: "C:\\Docs\\Old" } });
    await waitFor(() => expect(mocks.previewSources).toHaveBeenCalledTimes(1));
    fireEvent.change(input, { target: { value: "C:\\Docs\\New" } });
    await waitFor(() => expect(mocks.previewSources).toHaveBeenCalledTimes(2));
    await waitForButton("Add 1 source to Research");

    await act(async () => {
      slowOld.resolve(autoPreview(["C:\\Docs\\Old"]));
      await slowOld.promise;
    });

    expect(screen.getByText("C:\\Docs\\New")).toBeTruthy();
    expect(screen.queryByText("C:\\Docs\\Old")).toBeNull();
    await click(screen.getByRole("button", { name: "Add 1 source to Research" }));
    await waitFor(() => expect(mocks.addSources).toHaveBeenCalledTimes(1));
    expect(mocks.addSources).toHaveBeenCalledWith({
      libraryId: "lib-1",
      libraryName: null,
      paths: ["C:\\Docs\\New"],
      includeSubfolders: true,
    });
    expect(onAdded).toHaveBeenCalledTimes(1);
  });

  it("keeps the latest subfolder toggle current when an older reply resolves", async () => {
    const first = deferred<PreviewSourcesResponse>();
    const second = deferred<PreviewSourcesResponse>();
    const calls: Array<{ paths: string[]; includeSubfolders: boolean; destination: string | null }> =
      [];
    mocks.previewSources.mockImplementation(
      (paths: string[], includeSubfolders: boolean, destination: string | null) => {
        calls.push({ paths, includeSubfolders, destination });
        return calls.length === 1 ? first.promise : second.promise;
      },
    );
    renderLibraryCard();
    const input = screen.getByLabelText(/Folder or document path/i);

    fireEvent.change(input, { target: { value: "C:\\Docs\\Toggle" } });
    await waitFor(() => expect(calls).toHaveLength(1));
    expect(calls[0]).toEqual({
      paths: ["C:\\Docs\\Toggle"],
      includeSubfolders: true,
      destination: "lib-1",
    });

    fireEvent.click(screen.getByRole("checkbox", { name: /Include subfolders/i }));
    await waitFor(() => expect(calls).toHaveLength(2));
    expect(calls[1].includeSubfolders).toBe(false);

    await act(async () => {
      first.resolve(autoPreview(["C:\\Docs\\Toggle"]));
      await first.promise;
    });
    expect(screen.getByRole("button", { name: "Add sources to Research" })).toBeDisabled();
    expect(screen.queryByText(/Top-level files only/)).toBeNull();

    await act(async () => {
      second.resolve(autoPreview(["C:\\Docs\\Toggle"]));
      await second.promise;
    });
    await waitForButton("Add 1 source to Research");
    expect(screen.getByText(/Top-level files only/)).toBeTruthy();
  });

  it("ignores an old reply after the path is cleared or the card unmounts", async () => {
    const cleared = deferred<PreviewSourcesResponse>();
    const unmounted = deferred<PreviewSourcesResponse>();
    let call = 0;
    mocks.previewSources.mockImplementation(() => {
      call += 1;
      return call === 1 ? cleared.promise : unmounted.promise;
    });
    const { onAdded, unmount } = renderLibraryCard();
    const input = screen.getByLabelText(/Folder or document path/i);

    fireEvent.change(input, { target: { value: "C:\\Docs\\Cleared" } });
    await waitFor(() => expect(mocks.previewSources).toHaveBeenCalledTimes(1));
    fireEvent.change(input, { target: { value: "" } });
    await act(async () => {
      cleared.resolve(autoPreview(["C:\\Docs\\Cleared"]));
      await cleared.promise;
    });
    expect(screen.getByRole("button", { name: "Add sources to Research" })).toBeDisabled();
    expect(screen.queryByText("C:\\Docs\\Cleared")).toBeNull();

    fireEvent.change(input, { target: { value: "C:\\Docs\\Unmounted" } });
    await waitFor(() => expect(mocks.previewSources).toHaveBeenCalledTimes(2));
    unmount();
    await act(async () => {
      unmounted.resolve(autoPreview(["C:\\Docs\\Unmounted"]));
      await unmounted.promise;
    });
    expect(mocks.addSources).not.toHaveBeenCalled();
    expect(onAdded).not.toHaveBeenCalled();
  });

  it("coalesces a burst of typed paths into one preview for the latest path and current destination", async () => {
    renderLibraryCard();
    const input = screen.getByLabelText(/Folder or document path/i);

    fireEvent.change(input, { target: { value: "C:\\Docs\\A" } });
    fireEvent.change(input, { target: { value: "C:\\Docs\\AB" } });
    fireEvent.change(input, { target: { value: "C:\\Docs\\ABC" } });

    await waitFor(() => expect(mocks.previewSources).toHaveBeenCalledTimes(1));
    expect(mocks.previewSources).toHaveBeenCalledWith(["C:\\Docs\\ABC"], true, "lib-1");
    await waitForButton("Add 1 source to Research");
    expect(screen.getByText("C:\\Docs\\ABC")).toBeTruthy();
  });

  it("ignores a stale reply from the previous destination after the destination changes", async () => {
    const slowLibrary = deferred<PreviewSourcesResponse>();
    let calls = 0;
    mocks.previewSources.mockImplementation((paths: string[], _sub: boolean, dest: string | null) => {
      calls += 1;
      if (calls === 1) return slowLibrary.promise;
      void dest;
      return Promise.resolve(autoPreview(paths));
    });
    renderLibraryCard({ libraries: [library], currentLibraryId: null, scopeKind: "new-library" });
    await typePath("C:\\Docs\\Folder");
    await waitFor(() => expect(calls).toBe(1));

    await click(screen.getByRole("radio", { name: "Add to Research" }));
    await waitFor(() => expect(calls).toBe(2));
    await waitForButton("Add 1 source to Research");

    // The late create-destination reply (3 addable) must not overwrite the library preview.
    await act(async () => {
      slowLibrary.resolve(
        previewOf([item("C:\\Docs\\Folder")], { addableCount: 3, newDocumentCount: 3 }),
      );
      await slowLibrary.promise;
    });
    expect(screen.getByRole("button", { name: "Add 1 source to Research" })).toBeEnabled();
    expect(screen.queryByRole("button", { name: /Add 3 sources/ })).toBeNull();
    expect(screen.queryByLabelText("New library name")).toBeNull();
  });

  it("keeps a name-only edit local during an in-flight preview: no new request, late reply kept, typed name preserved", async () => {
    const slow = deferred<PreviewSourcesResponse>();
    let calls = 0;
    mocks.previewSources.mockImplementation((paths: string[]) => {
      calls += 1;
      if (calls === 1) return slow.promise;
      return Promise.resolve(
        previewOf(
          [item(paths[0], { displayName: "Stale Folder Name" })],
          { addableCount: 7, newDocumentCount: 7 },
        ),
      );
    });
    renderLibraryCard({ libraries: [library], currentLibraryId: null, scopeKind: "new-library" });
    await typePath("C:\\Docs\\Folder");
    await waitFor(() => expect(calls).toBe(1));

    const nameInput = screen.getByLabelText("New library name");
    fireEvent.change(nameInput, { target: { value: "Mine" } });
    // Name validation is local: editing the name neither restarts nor adds a
    // preview request while the first one is still in flight.
    await act(async () => {
      await new Promise((resolve) => window.setTimeout(resolve, 340));
    });
    expect(calls).toBe(1);
    expect(nameInput).toHaveValue("Mine");
    expect(screen.getByRole("button", { name: "Create library Mine" })).toBeDisabled();
    expect(screen.getByText("Checking folder and counting documents…")).toBeInTheDocument();

    // The pending reply belongs to the same request key (paths + subfolders +
    // destination), so it fills the preview ...
    await act(async () => {
      slow.resolve(
        previewOf([item("C:\\Docs\\Folder", { displayName: "Stale Folder Name" })], {
          addableCount: 7,
          newDocumentCount: 7,
        }),
      );
      await slow.promise;
    });
    await waitForButton("Create library Mine with 7 sources");
    // ... but its derived suggestion never replaces the typed name.
    expect(nameInput).toHaveValue("Mine");
    expect(calls).toBe(1);

    // A further name-only edit is still local and is what gets committed.
    fireEvent.change(nameInput, { target: { value: "Final Name" } });
    expect(calls).toBe(1);
    const createButton = await waitForButton("Create library Final Name with 7 sources");
    expect(calls).toBe(1);
    await click(createButton);
    await waitFor(() => expect(mocks.addSources).toHaveBeenCalledTimes(1));
    expect(mocks.addSources).toHaveBeenCalledWith({
      libraryId: null,
      libraryName: "Final Name",
      paths: ["C:\\Docs\\Folder"],
      includeSubfolders: true,
    });
    // Only the fresh pre-commit validation asks the backend again.
    expect(calls).toBe(2);
  });

  it("blocks a synchronous double submit and adds once", async () => {
    const preflight = deferred<PreviewSourcesResponse>();
    let calls = 0;
    mocks.previewSources.mockImplementation((paths: string[]) => {
      calls += 1;
      if (calls === 1) return Promise.resolve(autoPreview(paths));
      return preflight.promise;
    });
    renderLibraryCard();
    await typePath("C:\\Docs\\Folder");
    const addButton = await waitForButton("Add 1 source to Research");

    // Two clicks in the same tick: the second is rejected by the synchronous lock.
    fireEvent.click(addButton);
    fireEvent.click(addButton);
    await waitFor(() => expect(calls).toBe(2));
    expect(mocks.addSources).not.toHaveBeenCalled();

    await act(async () => {
      preflight.resolve(autoPreview(["C:\\Docs\\Folder"]));
      await preflight.promise;
    });
    await waitFor(() => expect(mocks.addSources).toHaveBeenCalledTimes(1));
    await act(async () => {
      await Promise.resolve();
    });
    expect(mocks.addSources).toHaveBeenCalledTimes(1);
  });

  it("revalidates and asks for a second explicit confirmation when an overlap warning materially changed", async () => {
    const changed = previewOf([item("C:\\Docs\\Shared Folder", { supportedCount: 2 })], {
      addableCount: 1,
      newDocumentCount: 2,
      overlapDocumentCount: 1,
      overlaps: [
        {
          input: "C:\\Docs\\Shared Folder",
          resolvedPath: "C:\\Docs\\Shared Folder",
          displayName: "shared.txt",
          libraryId: "lib-2",
          documentId: "doc-shared",
          status: "indexed",
        },
      ],
    });
    let calls = 0;
    mocks.previewSources.mockImplementation((paths: string[]) => {
      calls += 1;
      if (calls === 1) {
        return Promise.resolve(
          previewOf([item(paths[0], { supportedCount: 2 })], {
            addableCount: 1,
            newDocumentCount: 2,
          }),
        );
      }
      return Promise.resolve(changed);
    });
    const second = makeLibrary("lib-2", "Second Library");
    const { onAdded } = renderLibraryCard({ libraries: [library, second] });
    await typePath("C:\\Docs\\Shared Folder");
    const addButton = await waitForButton("Add 1 source to Research");
    expect(screen.queryByText(/also in another library/)).toBeNull();

    await click(addButton);
    await waitFor(() =>
      expect(screen.getByText(/changed — review and confirm again/)).toBeInTheDocument(),
    );
    expect(mocks.previewSources).toHaveBeenCalledTimes(2);
    expect(mocks.previewSources).toHaveBeenLastCalledWith(
      ["C:\\Docs\\Shared Folder"],
      true,
      "lib-1",
    );
    // Never submits on a changed signature; updates the preview and warns.
    expect(mocks.addSources).not.toHaveBeenCalled();
    expect(screen.getByText(/1 document also in another library\./)).toBeInTheDocument();
    expect(screen.getByText("Second Library")).toBeInTheDocument();
    expect(screen.getByRole("radio", { name: "Add to Research" })).toBeChecked();
    expect(screen.getByRole("button", { name: "Add 1 source to Research" })).toBeEnabled();

    // Only the second explicit confirmation adds, and never to a substituted destination.
    await click(screen.getByRole("button", { name: "Add 1 source to Research" }));
    await waitFor(() => expect(mocks.addSources).toHaveBeenCalledTimes(1));
    expect(mocks.addSources).toHaveBeenCalledWith({
      libraryId: "lib-1",
      libraryName: null,
      paths: ["C:\\Docs\\Shared Folder"],
      includeSubfolders: true,
    });
    expect(mocks.previewSources).toHaveBeenNthCalledWith(
      3,
      ["C:\\Docs\\Shared Folder"],
      true,
      "lib-1",
    );
    expect(onAdded).toHaveBeenCalledTimes(1);
  });

  it("resets the reconfirm warning on any input or destination change", async () => {
    const changedOnce = previewOf([item("C:\\Docs\\Folder")], {
      addableCount: 1,
      newDocumentCount: 1,
      skipped: [{ input: "C:\\Docs\\Other", reason: "Not readable." }],
    });
    let calls = 0;
    mocks.previewSources.mockImplementation((paths: string[]) => {
      calls += 1;
      if (calls === 1) return Promise.resolve(autoPreview(paths));
      if (calls === 2) return Promise.resolve(changedOnce);
      return Promise.resolve(autoPreview(paths));
    });
    renderLibraryCard();
    await typePath("C:\\Docs\\Folder");
    await click(await waitForButton("Add 1 source to Research"));
    await waitFor(() =>
      expect(screen.getByText(/changed — review and confirm again/)).toBeInTheDocument(),
    );
    expect(mocks.addSources).not.toHaveBeenCalled();

    // Editing the path resets the warning; the next confirm uses the fresh preview.
    fireEvent.change(screen.getByLabelText(/Folder or document path/i), {
      target: { value: "C:\\Docs\\Other" },
    });
    await waitFor(() =>
      expect(screen.queryByText(/changed — review and confirm again/)).toBeNull(),
    );
    await waitForButton("Add 1 source to Research");
  });

  it("does not submit when the revalidation preflight fails because the destination disappeared", async () => {
    let calls = 0;
    mocks.previewSources.mockImplementation((paths: string[]) => {
      calls += 1;
      if (calls === 1) return Promise.resolve(autoPreview(paths));
      return Promise.reject(new Error("Library not found: lib-1"));
    });
    renderLibraryCard();
    await typePath("C:\\Docs\\Folder");
    await click(await waitForButton("Add 1 source to Research"));

    await waitFor(() =>
      expect(screen.getByText(/changed — review and confirm again/)).toBeInTheDocument(),
    );
    expect(mocks.addSources).not.toHaveBeenCalled();
    expect(screen.getByRole("alert")).toHaveTextContent("Library not found: lib-1");
    expect(screen.getByRole("button", { name: "Check again" })).toBeInTheDocument();
    expect(mocks.previewSources).toHaveBeenLastCalledWith(["C:\\Docs\\Folder"], true, "lib-1");
  });

  it("does not add or report when the dialog is cancelled while revalidation is pending", async () => {
    const preflight = deferred<PreviewSourcesResponse>();
    let calls = 0;
    mocks.previewSources.mockImplementation((paths: string[]) => {
      calls += 1;
      return calls === 1 ? Promise.resolve(autoPreview(paths)) : preflight.promise;
    });
    const { onAdded, onError, unmount } = renderLibraryCard();
    await typePath("C:\\Docs\\Folder");
    const addButton = await waitForButton("Add 1 source to Research");
    await click(addButton);
    await waitFor(() => expect(calls).toBe(2));

    // Closing the dialog unmounts the card while the revalidation is pending.
    unmount();
    await act(async () => {
      preflight.resolve(autoPreview(["C:\\Docs\\Folder"]));
      await preflight.promise;
    });

    expect(mocks.addSources).not.toHaveBeenCalled();
    expect(onAdded).not.toHaveBeenCalled();
    expect(onError).not.toHaveBeenCalled();
  });

  it("does not add after the first-run folder picker resolves for a cancelled card", async () => {
    const pick = deferred<string | null>();
    mocks.pickFolder.mockReturnValue(pick.promise);
    const { onAdded, onError, unmount } = renderLibraryCard({
      libraries: [],
      currentLibraryId: null,
    });
    fireEvent.click(screen.getByRole("button", { name: /Choose folder/ }));
    await waitFor(() => expect(mocks.pickFolder).toHaveBeenCalledTimes(1));

    unmount();
    await act(async () => {
      pick.resolve("C:\\Docs\\Late Folder");
      await pick.promise;
    });

    expect(mocks.addSources).not.toHaveBeenCalled();
    expect(mocks.previewSources).not.toHaveBeenCalled();
    expect(onAdded).not.toHaveBeenCalled();
    expect(onError).not.toHaveBeenCalled();
  });

  it("does not report a result after the card unmounts while addSources is in flight", async () => {
    const pendingAdd = deferred<AddSourcesResponse>();
    mocks.addSources.mockReturnValue(pendingAdd.promise);
    const { onAdded, onError, unmount } = renderLibraryCard();
    await typePath("C:\\Docs\\Folder");
    await click(await waitForButton("Add 1 source to Research"));
    await waitFor(() => expect(mocks.addSources).toHaveBeenCalledTimes(1));

    unmount();
    await act(async () => {
      pendingAdd.resolve(addResponse());
      await pendingAdd.promise;
    });

    expect(mocks.addSources).toHaveBeenCalledTimes(1);
    expect(onAdded).not.toHaveBeenCalled();
    expect(onError).not.toHaveBeenCalled();
  });

  it("reports the adding phase only once addSources is dispatched, not during revalidation", async () => {
    const preflight = deferred<PreviewSourcesResponse>();
    const pendingAdd = deferred<AddSourcesResponse>();
    let calls = 0;
    mocks.previewSources.mockImplementation((paths: string[]) => {
      calls += 1;
      return calls === 1 ? Promise.resolve(autoPreview(paths)) : preflight.promise;
    });
    mocks.addSources.mockReturnValue(pendingAdd.promise);
    const onAddingChange = vi.fn();
    const { onAdded } = renderLibraryCard({ onAddingChange });
    await typePath("C:\\Docs\\Folder");
    await click(await waitForButton("Add 1 source to Research"));
    await waitFor(() => expect(calls).toBe(2));

    // Revalidation is still cancellable: the lock callback is not engaged.
    expect(onAddingChange).not.toHaveBeenCalled();
    expect(mocks.addSources).not.toHaveBeenCalled();

    await act(async () => {
      preflight.resolve(autoPreview(["C:\\Docs\\Folder"]));
      await preflight.promise;
    });
    await waitFor(() => expect(mocks.addSources).toHaveBeenCalledTimes(1));
    expect(onAddingChange.mock.calls.map((call) => call[0])).toEqual([true]);
    expect(onAdded).not.toHaveBeenCalled();

    await act(async () => {
      pendingAdd.resolve(addResponse());
      await pendingAdd.promise;
    });
    await waitFor(() => expect(onAdded).toHaveBeenCalledTimes(1));
    expect(onAddingChange.mock.calls.map((call) => call[0])).toEqual([true, false]);
  });

  it("shows a busy state, blocks duplicate actions and keeps the first-run add error inline", async () => {
    const pending = deferred<AddSourcesResponse>();
    mocks.pickFolder.mockResolvedValue("C:\\Docs\\Locked");
    mocks.addSources.mockReturnValue(pending.promise);
    const onAddingChange = vi.fn();
    const { onAdded, onError } = renderLibraryCard({
      libraries: [],
      currentLibraryId: null,
      onAddingChange,
    });

    fireEvent.click(screen.getByRole("button", { name: /Choose folder/ }));
    await waitFor(() => expect(mocks.addSources).toHaveBeenCalledTimes(1));
    // The first-run immediate add reports its dispatched commit phase too.
    expect(onAddingChange.mock.calls.map((call) => call[0])).toEqual([true]);

    const chooseFolder = screen.getByRole("button", { name: /Choose folder/ });
    expect(chooseFolder).toBeDisabled();
    expect(screen.getByRole("button", { name: /Saving…/ })).toBeDisabled();
    expect(screen.getByRole("checkbox", { name: /Include subfolders/i })).toBeDisabled();
    expect(screen.getByRole("status")).toHaveTextContent(
      /Saving your first library and its sources/,
    );

    // Clicking/choosing again while in flight must not submit a second time.
    fireEvent.click(chooseFolder);
    fireEvent.click(screen.getByRole("button", { name: /Saving…/ }));
    expect(mocks.pickFolder).toHaveBeenCalledTimes(1);
    expect(mocks.addSources).toHaveBeenCalledTimes(1);

    await act(async () => {
      pending.reject(new Error("Access denied: folder is not readable"));
    });

    const alert = await screen.findByRole("alert");
    expect(alert).toHaveTextContent("Access denied: folder is not readable");
    expect(onError).toHaveBeenCalledWith("Access denied: folder is not readable");
    expect(onAdded).not.toHaveBeenCalled();
    expect(mocks.addSources).toHaveBeenCalledTimes(1);
    // A failed commit releases the adding phase so the dialog can be dismissed.
    expect(onAddingChange.mock.calls.map((call) => call[0])).toEqual([true, false]);
    await waitFor(() =>
      expect(screen.getByRole("button", { name: /Choose folder/ })).toBeEnabled(),
    );
    expect(screen.getByRole("alert")).toHaveTextContent("Access denied: folder is not readable");
    expect(screen.getByLabelText(/Folder or document path/i)).toHaveValue("");
  });
});
