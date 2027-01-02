/// <reference types="vite/client" />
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
import {
  LONG_WAIT_MS,
  PREVIEW_DEBOUNCE_MS,
  SOURCE_PREVIEW_READY_MESSAGE,
  libraryDisplayLabels,
  selectionKind,
  sourceDialogCopy,
  sourceFeedbackCopy,
} from "../sourceFlow";
import sourceFlowCss from "../styles/source-flow.css?raw";

/**
 * v0.4.1 scoped tests for the source flow.
 * Decision 3: one clear job per library action (labels, default destination,
 *             explicit destination in All libraries, bindings by library id).
 * Decision 5: immediate visible feedback, long waits, phase distinction,
 *             local name validation and committed-summary reporting.
 * Everything here is synthetic; no real folder is read by the card (the API
 * boundary is mocked) and no user data is involved.
 */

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
const second = makeLibrary("lib-2", "Second Library");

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
        path: "C:\\Synthetic\\Folder",
        displayName: "Folder",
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
  await waitFor(() => expect(screen.getByRole("button", { name })).toBeEnabled(), {
    timeout: 3000,
  });
  return screen.getByRole("button", { name });
}

function renderCard(overrides: Partial<Parameters<typeof AddSourcesCard>[0]> = {}) {
  const onAdded = vi.fn();
  const onError = vi.fn();
  const onCommitted = vi.fn();
  const utils = render(
    <AddSourcesCard
      libraries={[library]}
      currentLibraryId="lib-1"
      scopeKind="library"
      onAdded={onAdded}
      onError={onError}
      onCommitted={onCommitted}
      {...overrides}
    />,
  );
  return { ...utils, onAdded, onError, onCommitted };
}

function feedbackSlot(): HTMLElement {
  const slot = document.querySelector<HTMLElement>(".source-feedback");
  if (!slot) throw new Error("feedback slot not rendered");
  return slot;
}

describe("v0.4.1 Decision 3: source action labels and destination routing", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.pickFolder.mockResolvedValue(null);
    mocks.pickFiles.mockResolvedValue([]);
    mocks.previewSources.mockImplementation(async (paths: string[]) => autoPreview(paths));
    mocks.addSources.mockResolvedValue(addResponse());
  });

  it("names the actions consistently through the shared dialog copy", () => {
    const alpha = makeLibrary("lib-alpha-111", "Research", {
      coverage: { ...coverage, searchable: 3 },
    });
    const beta = makeLibrary("lib-beta-222", "Research", {
      coverage: { ...coverage, searchable: 6 },
    });
    const duplicateNames = [alpha, beta];

    // "+ New library" opens the form with "Create a new library" selected.
    expect(
      sourceDialogCopy({ scopeKind: "new-library", libraries: duplicateNames, currentLibraryId: null }),
    ).toEqual({
      title: "New library",
      eyebrow: "Create a library",
      intro: "Create a new library for these files or folders.",
    });

    // Upper-right add from a single library: same action name, library named in the dialog.
    const single = sourceDialogCopy({
      scopeKind: "library",
      libraries: duplicateNames,
      currentLibraryId: "lib-beta-222",
    });
    expect(single.title).toBe("Add files or folders");
    expect(single.eyebrow).toBe(libraryDisplayLabels(duplicateNames).get("lib-beta-222"));
    expect(single.eyebrow).toBe("Research — 6 searchable documents · lib-beta");
    expect(single.intro).toContain("“Research — 6 searchable documents · lib-beta” by default");
    expect(single.intro).toContain("Create a new library");

    // All libraries: same action name, explicit destination, never guesses the current library.
    const all = sourceDialogCopy({
      scopeKind: "all-libraries",
      libraries: duplicateNames,
      currentLibraryId: "lib-alpha-111",
    });
    expect(all.title).toBe("Add files or folders");
    expect(all.eyebrow).toBe("All libraries");
    expect(all.intro).toBe(
      "Choose the library for these files or folders. No destination is preselected.",
    );

    // Zero libraries and a vanished current library both ask for an explicit context.
    expect(
      sourceDialogCopy({ scopeKind: "library", libraries: [], currentLibraryId: null }).eyebrow,
    ).toBe("Your first library");
    expect(
      sourceDialogCopy({ scopeKind: "library", libraries: duplicateNames, currentLibraryId: "gone" })
        .eyebrow,
    ).toBe("Choose a library");
  });

  it("zero libraries: no destination picker, the first-run native folder exception adds immediately and reports the committed summary", async () => {
    mocks.pickFolder.mockResolvedValue("C:\\Synthetic\\First");
    const onCommitted = vi.fn();
    const { onAdded } = renderCard({ libraries: [], currentLibraryId: null, onCommitted });

    expect(screen.queryByRole("radio")).toBeNull();
    expect(screen.queryByLabelText("New library name")).toBeNull();
    expect(screen.getByText(/This creates your first library/)).toBeInTheDocument();

    // Typed paths still preview as the first library and wait for confirmation.
    await typePath("C:\\Synthetic\\Typed");
    await waitFor(() =>
      expect(mocks.previewSources).toHaveBeenCalledWith(["C:\\Synthetic\\Typed"], true, null),
    );
    await waitForButton("Create first library with 1 source");
    expect(mocks.addSources).not.toHaveBeenCalled();
    expect(onCommitted).not.toHaveBeenCalled();

    fireEvent.click(screen.getByRole("button", { name: "Clear selected paths" }));
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: /Choose folder/ }));
    });
    await waitFor(() => expect(mocks.addSources).toHaveBeenCalledTimes(1));

    // The only immediate-add exception is preserved, with the backend default name.
    expect(mocks.addSources).toHaveBeenCalledWith({
      libraryId: null,
      libraryName: null,
      paths: ["C:\\Synthetic\\First"],
      includeSubfolders: true,
    });
    expect(onCommitted).toHaveBeenCalledTimes(1);
    expect(onCommitted).toHaveBeenCalledWith({
      created: true,
      libraryId: "lib-1",
      libraryName: "Research",
      needsIndexing: true,
      addedSourceCount: 1,
      addedDocumentCount: 3,
      skippedCount: 0,
      includeSubfolders: true,
    });
    expect(onAdded).toHaveBeenCalledWith(expect.objectContaining({ needsIndexing: true }), true);
    expect(onCommitted.mock.invocationCallOrder[0]).toBeLessThan(
      onAdded.mock.invocationCallOrder[0],
    );
  });

  it("one library: the single-library add defaults to that library by id, names it in the dialog, and keeps the create option", async () => {
    const onCommitted = vi.fn();
    const { onAdded } = renderCard({ libraries: [library], currentLibraryId: "lib-1", onCommitted });

    const current = screen.getByRole("radio", { name: "Add to Research" });
    expect(current).toBeChecked();
    expect(current).toHaveAttribute("value", "lib-1");
    expect(screen.getByRole("radio", { name: "Create a new library" })).not.toBeChecked();
    // The dialog names the library it defaults to and explains the create option.
    const picker = document.querySelector<HTMLElement>(".destination-picker")!;
    expect(picker).toHaveAttribute("aria-describedby", "source-destination-default");
    const note = document.getElementById("source-destination-default")!;
    expect(note).toHaveTextContent("Research is selected for this add.");
    expect(note).toHaveTextContent("Create a new library");
    expect(screen.queryByLabelText("New library name")).toBeNull();

    await typePath("C:\\Synthetic\\Folder");
    await waitFor(() =>
      expect(mocks.previewSources).toHaveBeenCalledWith(["C:\\Synthetic\\Folder"], true, "lib-1"),
    );
    await click(await waitForButton("Add 1 source to Research"));
    await waitFor(() => expect(mocks.addSources).toHaveBeenCalledTimes(1));
    expect(mocks.addSources).toHaveBeenCalledWith({
      libraryId: "lib-1",
      libraryName: null,
      paths: ["C:\\Synthetic\\Folder"],
      includeSubfolders: true,
    });
    expect(onCommitted).toHaveBeenCalledWith({
      created: false,
      libraryId: "lib-1",
      libraryName: "Research",
      needsIndexing: true,
      addedSourceCount: 1,
      addedDocumentCount: 3,
      skippedCount: 0,
      includeSubfolders: true,
    });
    expect(onAdded).toHaveBeenCalledTimes(1);
  });

  it("multiple libraries: the single-library dialog offers only the library it opened from plus create, in every destination state", async () => {
    renderCard({ libraries: [library, second], currentLibraryId: "lib-1", scopeKind: "library" });

    expect(screen.getByRole("radio", { name: "Add to Research" })).toBeChecked();
    expect(screen.queryByRole("radio", { name: "Add to Second Library" })).toBeNull();
    expect(document.getElementById("source-destination-default")).toHaveTextContent(
      "Research is selected for this add.",
    );

    // Choosing create keeps other libraries out of this single-library dialog.
    await click(screen.getByRole("radio", { name: "Create a new library" }));
    expect(screen.getByRole("radio", { name: "Create a new library" })).toBeChecked();
    expect(screen.getByLabelText("New library name")).toBeInTheDocument();
    expect(screen.getByRole("radio", { name: "Add to Research" })).toBeInTheDocument();
    expect(screen.queryByRole("radio", { name: "Add to Second Library" })).toBeNull();
    expect(screen.queryByText(/is selected for this add/)).toBeNull();
    expect(document.querySelector(".destination-picker")).not.toHaveAttribute(
      "aria-describedby",
    );

    // Switching back retargets the same library by id, never by its label.
    await click(screen.getByRole("radio", { name: "Add to Research" }));
    expect(screen.getByRole("radio", { name: "Add to Research" })).toBeChecked();
    expect(document.getElementById("source-destination-default")).toHaveTextContent(
      "Research is selected for this add.",
    );
  });

  it("duplicate names in All libraries: nothing is preselected, labels disambiguate, and the chosen id is what is sent", async () => {
    const alpha = makeLibrary("lib-alpha-111", "Research", {
      coverage: { ...coverage, searchable: 3 },
    });
    const beta = makeLibrary("lib-beta-222", "Research", {
      coverage: { ...coverage, searchable: 6 },
    });
    const alphaLabel = "Add to Research — 3 searchable documents · lib-alph";
    const betaLabel = "Add to Research — 6 searchable documents · lib-beta";
    const { onAdded } = renderCard({
      libraries: [alpha, beta],
      // Even with a current library supplied, All libraries must not guess it.
      currentLibraryId: "lib-alpha-111",
      scopeKind: "all-libraries",
    });

    expect(screen.getByRole("radio", { name: alphaLabel })).not.toBeChecked();
    expect(screen.getByRole("radio", { name: betaLabel })).not.toBeChecked();
    expect(screen.getByRole("radio", { name: "Create a new library" })).not.toBeChecked();
    expect(
      screen.getByText(/All libraries never guesses a destination/),
    ).toBeInTheDocument();

    await typePath("C:\\Synthetic\\Folder");
    expect(screen.getByRole("button", { name: "Add sources" })).toBeDisabled();
    await act(async () => {
      await new Promise((resolve) => window.setTimeout(resolve, PREVIEW_DEBOUNCE_MS + 60));
    });
    expect(mocks.previewSources).not.toHaveBeenCalled();

    // Picking the second same-named library previews against its exact id.
    await click(screen.getByRole("radio", { name: betaLabel }));
    await waitFor(() =>
      expect(mocks.previewSources).toHaveBeenLastCalledWith(
        ["C:\\Synthetic\\Folder"],
        true,
        "lib-beta-222",
      ),
    );
    await waitForButton("Add 1 source to Research — 6 searchable documents · lib-beta");

    // Picking the other same-named library retargets by its id too.
    await click(screen.getByRole("radio", { name: alphaLabel }));
    await waitFor(() =>
      expect(mocks.previewSources).toHaveBeenLastCalledWith(
        ["C:\\Synthetic\\Folder"],
        true,
        "lib-alpha-111",
      ),
    );
    await waitForButton("Add 1 source to Research — 3 searchable documents · lib-alph");

    await click(screen.getByRole("radio", { name: betaLabel }));
    const addButton = await waitForButton(
      "Add 1 source to Research — 6 searchable documents · lib-beta",
    );
    await click(addButton);
    await waitFor(() => expect(mocks.addSources).toHaveBeenCalledTimes(1));
    expect(mocks.addSources).toHaveBeenCalledWith({
      libraryId: "lib-beta-222",
      libraryName: null,
      paths: ["C:\\Synthetic\\Folder"],
      includeSubfolders: true,
    });
    expect(onAdded).toHaveBeenCalledWith(expect.anything(), true);
  });

  it("duplicate names on the new-library entry: Create is selected and a typed name is sent with libraryId null", async () => {
    const alpha = makeLibrary("lib-alpha-111", "Research", {
      coverage: { ...coverage, searchable: 3 },
    });
    const beta = makeLibrary("lib-beta-222", "Research", {
      coverage: { ...coverage, searchable: 6 },
    });
    renderCard({
      libraries: [alpha, beta],
      currentLibraryId: null,
      scopeKind: "new-library",
    });

    expect(screen.getByRole("radio", { name: "Create a new library" })).toBeChecked();
    const existingOptions = screen.getAllByRole("radio", { name: /^Add to Research/ });
    expect(existingOptions).toHaveLength(2);
    for (const option of existingOptions) expect(option).not.toBeChecked();
    expect(screen.getByLabelText("New library name")).toHaveValue("");

    await typePath("C:\\Synthetic\\Folder");
    await waitFor(() =>
      expect(mocks.previewSources).toHaveBeenLastCalledWith(["C:\\Synthetic\\Folder"], true, null),
    );
    await waitFor(() => expect(screen.getByLabelText("New library name")).toHaveValue("Folder"));
    fireEvent.change(screen.getByLabelText("New library name"), {
      target: { value: "Research" },
    });
    await click(await waitForButton("Create library Research with 1 source"));
    await waitFor(() => expect(mocks.addSources).toHaveBeenCalledTimes(1));
    expect(mocks.addSources).toHaveBeenCalledWith({
      libraryId: null,
      libraryName: "Research",
      paths: ["C:\\Synthetic\\Folder"],
      includeSubfolders: true,
    });
  });

  it("reports the committed summary for a created library and only after the backend answers", async () => {
    const pendingAdd = deferred<AddSourcesResponse>();
    mocks.addSources.mockReturnValue(pendingAdd.promise);
    const onCommitted = vi.fn();
    const onAddingChange = vi.fn();
    const { onAdded } = renderCard({
      libraries: [library],
      currentLibraryId: null,
      scopeKind: "new-library",
      onCommitted,
      onAddingChange,
    });

    await typePath("C:\\Synthetic\\Folder");
    await waitFor(() => expect(screen.getByLabelText("New library name")).toHaveValue("Folder"));
    fireEvent.change(screen.getByLabelText("New library name"), {
      target: { value: "Synthetic New" },
    });
    await click(await waitForButton("Create library Synthetic New with 1 source"));
    await waitFor(() => expect(mocks.addSources).toHaveBeenCalledTimes(1));

    // Preview and revalidation never produce a committed summary.
    expect(onCommitted).not.toHaveBeenCalled();
    expect(onAdded).not.toHaveBeenCalled();
    expect(onAddingChange.mock.calls.map((call) => call[0])).toEqual([true]);

    await act(async () => {
      pendingAdd.resolve(
        addResponse({
          library: { ...library, id: "lib-new-0001", name: "Synthetic New", indexRevision: 0 },
          addedSources: [
            { ...addResponse().addedSources[0], id: "source-new", libraryId: "lib-new-0001" },
          ],
          skipped: [{ input: "C:\\Synthetic\\Missing", reason: "Not readable." }],
          totalAddedDocuments: 5,
        }),
      );
      await pendingAdd.promise;
    });
    await waitFor(() => expect(onAdded).toHaveBeenCalledTimes(1));
    expect(onCommitted).toHaveBeenCalledTimes(1);
    expect(onCommitted).toHaveBeenCalledWith({
      created: true,
      libraryId: "lib-new-0001",
      libraryName: "Synthetic New",
      needsIndexing: true,
      addedSourceCount: 1,
      addedDocumentCount: 5,
      skippedCount: 1,
      includeSubfolders: true,
    });
    expect(onCommitted.mock.invocationCallOrder[0]).toBeLessThan(
      onAdded.mock.invocationCallOrder[0],
    );
    expect(onAddingChange.mock.calls.map((call) => call[0])).toEqual([true, false]);
  });

  it("never reports a committed summary when the save fails or the card unmounts first", async () => {
    const failing = deferred<AddSourcesResponse>();
    mocks.addSources.mockReturnValue(failing.promise);
    const firstCard = renderCard({ onCommitted: vi.fn() });
    const firstCommitted = firstCard.onCommitted;
    await typePath("C:\\Synthetic\\Folder");
    await click(await waitForButton("Add 1 source to Research"));
    await waitFor(() => expect(mocks.addSources).toHaveBeenCalledTimes(1));
    await act(async () => {
      failing.reject(new Error("Access denied: folder is not readable"));
      await failing.promise.catch(() => undefined);
    });
    expect(await screen.findByRole("alert")).toHaveTextContent(
      "Access denied: folder is not readable",
    );
    expect(firstCommitted).not.toHaveBeenCalled();
    expect(firstCard.onAdded).not.toHaveBeenCalled();
    firstCard.unmount();

    const late = deferred<AddSourcesResponse>();
    mocks.addSources.mockReturnValue(late.promise);
    const secondCard = renderCard({ onCommitted: vi.fn() });
    await typePath("C:\\Synthetic\\Folder");
    await click(await waitForButton("Add 1 source to Research"));
    await waitFor(() => expect(mocks.addSources).toHaveBeenCalledTimes(2));
    secondCard.unmount();
    await act(async () => {
      late.resolve(addResponse());
      await late.promise;
    });
    expect(secondCard.onCommitted).not.toHaveBeenCalled();
    expect(secondCard.onAdded).not.toHaveBeenCalled();
  });
});

describe("v0.4.1 Decision 5: feedback, long waits and local name validation", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.pickFolder.mockResolvedValue(null);
    mocks.pickFiles.mockResolvedValue([]);
    mocks.previewSources.mockImplementation(async (paths: string[]) => autoPreview(paths));
    mocks.addSources.mockResolvedValue(addResponse());
  });

  it("shows first feedback immediately after selection, before the debounced request, in a reserved busy region with a separate polite status", async () => {
    const pending = deferred<PreviewSourcesResponse>();
    mocks.previewSources.mockReturnValue(pending.promise);
    renderCard();
    const input = screen.getByLabelText(/Folder or document path/i);

    await typePath("C:\\Synthetic\\Folder");
    const slot = feedbackSlot();

    // Feedback is synchronous with the selection; the 280 ms debounce is still pending.
    expect(slot).toHaveAttribute("data-phase", "checking");
    expect(slot).toHaveAttribute("aria-busy", "true");
    expect(slot).toHaveTextContent("Checking folder and counting documents…");
    expect(slot.querySelector(".source-feedback-bar")).not.toBeNull();
    expect(slot.querySelector(".source-feedback-bar-fill")).not.toBeNull();
    expect(slot.querySelector(".spin")).not.toBeNull();
    expect(mocks.previewSources).not.toHaveBeenCalled();

    // The polite live region is outside the busy region and carries the phase only.
    const live = screen.getByRole("status");
    expect(live).toHaveTextContent("Checking folder and counting documents.");
    expect(slot.contains(live)).toBe(false);
    expect(slot).not.toHaveAttribute("role");

    // The status area sits directly after the path entry row, before the preview details.
    const pathRow = document.querySelector(".path-entry-row")!;
    expect(
      pathRow.compareDocumentPosition(slot) & Node.DOCUMENT_POSITION_FOLLOWING,
    ).toBeTruthy();
    const pickerRow = document.querySelector(".picker-row")!;
    expect(
      slot.compareDocumentPosition(pickerRow) & Node.DOCUMENT_POSITION_FOLLOWING,
    ).toBeTruthy();

    await act(async () => {
      await new Promise((resolve) => window.setTimeout(resolve, PREVIEW_DEBOUNCE_MS + 60));
    });
    expect(mocks.previewSources).toHaveBeenCalledTimes(1);
    expect(mocks.previewSources).toHaveBeenCalledWith(["C:\\Synthetic\\Folder"], true, "lib-1");
    // Still waiting on the backend: the status stays visible and announced.
    expect(feedbackSlot()).toHaveTextContent("Checking folder and counting documents…");
    expect(screen.getByRole("status")).toHaveTextContent("Checking folder and counting documents.");

    await act(async () => {
      pending.resolve(autoPreview(["C:\\Synthetic\\Folder"]));
      await pending.promise;
    });
    await waitForButton("Add 1 source to Research");
    expect(screen.getByText("1 source to add")).toBeInTheDocument();
    const previewRegion = document.querySelector(".source-preview")!;
    expect(
      slot.compareDocumentPosition(previewRegion) & Node.DOCUMENT_POSITION_FOLLOWING,
    ).toBeTruthy();
    // Idle after a preview: a quiet ready line replaces the busy bar; no live chatter.
    expect(feedbackSlot()).toHaveAttribute("data-phase", "idle");
    expect(feedbackSlot()).not.toHaveAttribute("aria-busy");
    expect(feedbackSlot().querySelector(".source-feedback-bar")).toBeNull();
    expect(screen.getByText(SOURCE_PREVIEW_READY_MESSAGE)).toBeInTheDocument();
    expect(screen.getByRole("status")).toBeEmptyDOMElement();
  });

  it("uses file wording for document selections and folder wording otherwise", async () => {
    expect(selectionKind(["C:\\Synthetic\\report.pdf"])).toBe("file");
    expect(selectionKind(["C:\\Synthetic\\Folder"])).toBe("folder");
    expect(selectionKind(["C:\\Synthetic\\a.pdf", "C:\\Synthetic\\Folder"])).toBe("mixed");
    // A natively picked folder can end in a document extension; the picker's
    // kind wins over this copy-only heuristic.
    expect(selectionKind(["C:\\Synthetic\\Archive.pdf"], "folder")).toBe("folder");
    expect(
      sourceFeedbackCopy({
        phase: "checking",
        paths: ["C:\\Synthetic\\Archive.pdf"],
        knownKind: "folder",
      }).message,
    ).toBe("Checking folder and counting documents…");
    expect(
      sourceFeedbackCopy({ phase: "checking", paths: ["C:\\Synthetic\\report.pdf"] }).message,
    ).toBe("Checking file and counting documents…");
    expect(
      sourceFeedbackCopy({
        phase: "checking",
        paths: ["C:\\Synthetic\\report.pdf", "C:\\Synthetic\\notes.docx"],
      }).message,
    ).toBe("Checking 2 files and counting documents…");
    expect(
      sourceFeedbackCopy({ phase: "checking", paths: ["C:\\Synthetic\\Folder"] }).message,
    ).toBe("Checking folder and counting documents…");

    // Phases are distinct and no copy invents a percentage or stage.
    const saving = sourceFeedbackCopy({
      phase: "saving",
      paths: [],
      destinationLabel: "Research",
    });
    expect(saving.message).toBe("Saving the sources to Research…");
    expect(saving.detail).toBe("Indexing starts after saving completes, when it is needed.");
    expect(saving.longWaitHint).toBe("Large libraries can take longer.");
    for (const copy of [saving, sourceFeedbackCopy({ phase: "rechecking", paths: [] })]) {
      expect(copy.message).not.toMatch(/%|step \d/i);
    }

    const pending = deferred<PreviewSourcesResponse>();
    mocks.previewSources.mockReturnValue(pending.promise);
    renderCard();
    await typePath("C:\\Synthetic\\report.final.pdf");
    expect(feedbackSlot()).toHaveTextContent("Checking file and counting documents…");
    expect(screen.getByRole("status")).toHaveTextContent("Checking file and counting documents.");
  });

  it("adds elapsed time and the long-wait hint only after the threshold and never announces ticks", async () => {
    vi.useFakeTimers();
    try {
      const pending = deferred<PreviewSourcesResponse>();
      mocks.previewSources.mockReturnValue(pending.promise);
      renderCard();

      await typePath("C:\\Synthetic\\Huge");
      expect(feedbackSlot()).toHaveTextContent("Checking folder and counting documents…");

      await act(async () => {
        await vi.advanceTimersByTimeAsync(1000);
      });
      // The request went out at the debounce; still short of the long-wait threshold.
      expect(mocks.previewSources).toHaveBeenCalledTimes(1);
      expect(document.querySelector(".source-feedback-long")).toBeNull();
      expect(screen.getByRole("status")).toHaveTextContent("Checking folder and counting documents.");

      await act(async () => {
        await vi.advanceTimersByTimeAsync(LONG_WAIT_MS - 1000 + 100);
      });
      const longWait = document.querySelector(".source-feedback-long");
      expect(longWait).not.toBeNull();
      expect(longWait).toHaveTextContent("Elapsed 2s");
      expect(longWait).toHaveTextContent("Large folders can take longer.");
      expect(screen.getByRole("status")).toHaveTextContent("Checking folder and counting documents.");
      expect(screen.getByRole("status")).not.toHaveTextContent("Elapsed");

      await act(async () => {
        await vi.advanceTimersByTimeAsync(1000);
      });
      expect(document.querySelector(".source-feedback-long")).toHaveTextContent("Elapsed 3s");
      const announcement = screen.getByRole("status").textContent;
      await act(async () => {
        await vi.advanceTimersByTimeAsync(1000);
      });
      // The elapsed display ticks, the polite announcement does not.
      expect(document.querySelector(".source-feedback-long")).toHaveTextContent("Elapsed 4s");
      expect(screen.getByRole("status").textContent).toBe(announcement);
      expect(document.querySelector(".source-feedback-long")?.closest("[role='status']")).toBeNull();

      await act(async () => {
        pending.resolve(autoPreview(["C:\\Synthetic\\Huge"]));
        await pending.promise;
      });
      expect(document.querySelector(".source-feedback-long")).toBeNull();
      expect(feedbackSlot()).toHaveAttribute("data-phase", "idle");
      expect(screen.getByText(SOURCE_PREVIEW_READY_MESSAGE)).toBeInTheDocument();
    } finally {
      vi.useRealTimers();
    }
  });

  it("keeps the status visible with a previous same-key preview and distinguishes rechecking, saving and indexing", async () => {
    const preflight = deferred<PreviewSourcesResponse>();
    const saving = deferred<AddSourcesResponse>();
    let previewCalls = 0;
    mocks.previewSources.mockImplementation((paths: string[]) => {
      previewCalls += 1;
      return previewCalls === 1 ? Promise.resolve(autoPreview(paths)) : preflight.promise;
    });
    mocks.addSources.mockReturnValue(saving.promise);
    const onCommitted = vi.fn();
    const onAddingChange = vi.fn();
    const { onAdded } = renderCard({ onCommitted, onAddingChange });

    await typePath("C:\\Synthetic\\Folder");
    const addButton = await waitForButton("Add 1 source to Research");
    expect(feedbackSlot()).toHaveTextContent(SOURCE_PREVIEW_READY_MESSAGE);
    expect(screen.getByText("1 source to add")).toBeInTheDocument();

    // 1) Rechecking: the previous same-key preview stays on screen and is not replaced.
    await click(addButton);
    await waitFor(() => expect(previewCalls).toBe(2));
    expect(feedbackSlot()).toHaveAttribute("data-phase", "rechecking");
    expect(feedbackSlot()).toHaveAttribute("aria-busy", "true");
    expect(feedbackSlot()).toHaveTextContent(
      "Rechecking the destination and sources before saving…",
    );
    expect(screen.getByText("1 source to add")).toBeInTheDocument();
    expect(screen.getByText("C:\\Synthetic\\Folder")).toBeInTheDocument();
    expect(screen.getByRole("status")).toHaveTextContent(
      "Rechecking the destination and sources before saving.",
    );
    expect(onAddingChange).not.toHaveBeenCalled();
    expect(onCommitted).not.toHaveBeenCalled();
    expect(mocks.addSources).not.toHaveBeenCalled();

    // 2) Saving: a distinct label and hint; the save is not yet committed and duplicates are blocked.
    await act(async () => {
      preflight.resolve(autoPreview(["C:\\Synthetic\\Folder"]));
      await preflight.promise;
    });
    await waitFor(() => expect(mocks.addSources).toHaveBeenCalledTimes(1));
    expect(feedbackSlot()).toHaveAttribute("data-phase", "saving");
    expect(feedbackSlot()).toHaveTextContent("Saving the sources to Research…");
    expect(feedbackSlot()).toHaveTextContent(
      "Indexing starts after saving completes, when it is needed.",
    );
    expect(feedbackSlot()).not.toHaveTextContent("Rechecking");
    expect(screen.getByRole("button", { name: "Saving…" })).toBeDisabled();
    expect(screen.getByText("1 source to add")).toBeInTheDocument();
    expect(screen.getByRole("status")).toHaveTextContent("Saving the sources to Research.");
    expect(onAddingChange.mock.calls.map((call) => call[0])).toEqual([true]);
    expect(onCommitted).not.toHaveBeenCalled();
    expect(onAdded).not.toHaveBeenCalled();

    fireEvent.click(screen.getByRole("button", { name: "Saving…" }));
    expect(mocks.addSources).toHaveBeenCalledTimes(1);
    expect(mocks.previewSources).toHaveBeenCalledTimes(2);

    await act(async () => {
      saving.resolve(addResponse());
      await saving.promise;
    });
    await waitFor(() => expect(onAdded).toHaveBeenCalledTimes(1));
    expect(onCommitted).toHaveBeenCalledTimes(1);
    expect(onCommitted).toHaveBeenCalledWith(
      expect.objectContaining({
        created: false,
        libraryId: "lib-1",
        libraryName: "Research",
        addedSourceCount: 1,
        addedDocumentCount: 3,
        needsIndexing: true,
        includeSubfolders: true,
      }),
    );
    // Indexing is not reported by the card; the host starts it after this callback.
    expect(feedbackSlot()).toHaveAttribute("data-phase", "idle");
  });

  it("validates the name locally: invalid input blocks submit, valid input re-enables it, and no scan is started", async () => {
    renderCard({ libraries: [library], currentLibraryId: null, scopeKind: "new-library" });
    await typePath("C:\\Synthetic\\Folder");
    await waitFor(() => expect(screen.getByLabelText("New library name")).toHaveValue("Folder"));
    await waitForButton("Create library Folder with 1 source");
    expect(mocks.previewSources).toHaveBeenCalledTimes(1);
    const nameInput = screen.getByLabelText("New library name");

    fireEvent.change(nameInput, { target: { value: "   " } });
    expect(screen.getByText("Enter a library name.")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Create library" })).toBeDisabled();

    fireEvent.change(nameInput, { target: { value: "a".repeat(121) } });
    expect(screen.getByText("Library name must be 120 characters or fewer.")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: /^Create library a/ })).toBeDisabled();

    await act(async () => {
      await new Promise((resolve) => window.setTimeout(resolve, PREVIEW_DEBOUNCE_MS + 60));
    });
    // Zero additional directory scans from name-only edits.
    expect(mocks.previewSources).toHaveBeenCalledTimes(1);
    expect(mocks.addSources).not.toHaveBeenCalled();
    // The existing preview remains valid for the same paths/subfolders/destination.
    expect(screen.getByText("1 source to add")).toBeInTheDocument();
    expect(feedbackSlot()).toHaveTextContent(SOURCE_PREVIEW_READY_MESSAGE);

    fireEvent.change(nameInput, { target: { value: "Renamed" } });
    await waitForButton("Create library Renamed with 1 source");
    expect(mocks.previewSources).toHaveBeenCalledTimes(1);
    expect(screen.queryByText(/must be 120 characters/)).toBeNull();
    expect(screen.queryByText("Enter a library name.")).toBeNull();
  });

  it("keeps a pending second-confirmation warning when only the name changes, then commits with fresh validation", async () => {
    const changed = previewOf([item("C:\\Synthetic\\Folder")], {
      addableCount: 1,
      newDocumentCount: 1,
      skipped: [{ input: "C:\\Synthetic\\Other", reason: "Not readable." }],
    });
    let calls = 0;
    mocks.previewSources.mockImplementation((paths: string[]) => {
      calls += 1;
      return Promise.resolve(calls === 1 ? autoPreview(paths) : changed);
    });
    renderCard({ libraries: [library], currentLibraryId: null, scopeKind: "new-library" });

    await typePath("C:\\Synthetic\\Folder");
    await waitFor(() => expect(screen.getByLabelText("New library name")).toHaveValue("Folder"));
    await click(await waitForButton("Create library Folder with 1 source"));
    await waitFor(() =>
      expect(screen.getByText(/changed — review and confirm again/)).toBeInTheDocument(),
    );
    expect(calls).toBe(2);
    expect(mocks.addSources).not.toHaveBeenCalled();

    const nameInput = screen.getByLabelText("New library name");
    fireEvent.change(nameInput, { target: { value: "Renamed" } });
    await waitFor(() => expect(nameInput).toHaveValue("Renamed"));
    await act(async () => {
      await new Promise((resolve) => window.setTimeout(resolve, PREVIEW_DEBOUNCE_MS + 60));
    });
    // The name is not a material change: the warning stays up and no new scan is started.
    expect(screen.getByText(/changed — review and confirm again/)).toBeInTheDocument();
    expect(calls).toBe(2);
    expect(screen.getByText(/Not readable\./)).toBeInTheDocument();

    // The next explicit confirmation revalidates fresh and only then saves.
    await click(screen.getByRole("button", { name: "Create library Renamed with 1 source" }));
    await waitFor(() => expect(mocks.addSources).toHaveBeenCalledTimes(1));
    expect(calls).toBe(3);
    expect(mocks.previewSources).toHaveBeenLastCalledWith(["C:\\Synthetic\\Folder"], true, null);
    expect(mocks.addSources).toHaveBeenCalledWith({
      libraryId: null,
      libraryName: "Renamed",
      paths: ["C:\\Synthetic\\Folder"],
      includeSubfolders: true,
    });
  });

  it("an explicit Check again still invalidates earlier replies and re-requests the same key", async () => {
    const late = deferred<PreviewSourcesResponse>();
    let calls = 0;
    mocks.previewSources.mockImplementation((paths: string[]) => {
      calls += 1;
      if (calls === 1) return Promise.resolve(autoPreview(paths));
      if (calls === 2) return Promise.reject(new Error("Destination unavailable"));
      if (calls === 3) return late.promise;
      return Promise.resolve(autoPreview(paths));
    });
    renderCard();

    await typePath("C:\\Synthetic\\Folder");
    await click(await waitForButton("Add 1 source to Research"));
    await waitFor(() =>
      expect(screen.getByText(/changed — review and confirm again/)).toBeInTheDocument(),
    );
    expect(mocks.addSources).not.toHaveBeenCalled();
    expect(calls).toBe(2);

    await click(screen.getByRole("button", { name: "Check again" }));
    await waitFor(() => expect(calls).toBe(3));
    expect(mocks.previewSources).toHaveBeenLastCalledWith(["C:\\Synthetic\\Folder"], true, "lib-1");
    expect(feedbackSlot()).toHaveAttribute("data-phase", "checking");
    expect(feedbackSlot()).toHaveTextContent("Checking folder and counting documents…");
    expect(screen.getByRole("status")).toHaveTextContent("Checking folder and counting documents.");

    await act(async () => {
      late.resolve(autoPreview(["C:\\Synthetic\\Folder"]));
      await late.promise;
    });
    await waitForButton("Add 1 source to Research");
    expect(screen.getByText("C:\\Synthetic\\Folder")).toBeInTheDocument();
    expect(mocks.addSources).not.toHaveBeenCalled();
  });

  it("provides a static reduced-motion alternative for the indeterminate bar and spinner", () => {
    const start = sourceFlowCss.indexOf("@media (prefers-reduced-motion: reduce)");
    expect(start).toBeGreaterThan(-1);
    const reduced = sourceFlowCss.slice(start);
    expect(reduced).toMatch(/\.source-feedback-bar-fill\s*\{[^}]*animation:\s*none/);
    expect(reduced).toMatch(/\.source-feedback \.spin\s*\{[^}]*animation:\s*none/);
    // The animated bar is genuinely indeterminate: a fixed-width segment sliding
    // across the track, with no width/percentage progress states.
    expect(sourceFlowCss).toContain("@keyframes source-feedback-slide");
    expect(sourceFlowCss).toMatch(
      /@keyframes source-feedback-slide\s*\{[\s\S]*?left:\s*-38%[\s\S]*?left:\s*100%/,
    );
    expect(sourceFlowCss).not.toMatch(/aria-valuenow|progressbar/);
  });
});

describe("v0.4.1 frontend timing with synthetic data", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.pickFolder.mockResolvedValue(null);
    mocks.pickFiles.mockResolvedValue([]);
    mocks.addSources.mockResolvedValue(addResponse());
  });

  it("measures selection → feedback → request → reply → preview render and reports call counts", async () => {
    interface PendingPreview {
      resolve: (value: PreviewSourcesResponse) => void;
      paths: string[];
    }
    const pending: PendingPreview[] = [];
    const marks: Record<string, number> = {};
    let previewCalls = 0;
    mocks.previewSources.mockImplementation((paths: string[]) => {
      previewCalls += 1;
      marks[`request${previewCalls}`] = performance.now();
      return new Promise<PreviewSourcesResponse>((resolve) => {
        pending.push({ resolve, paths });
      });
    });
    renderCard({ libraries: [library], currentLibraryId: null, scopeKind: "new-library" });
    const input = screen.getByLabelText(/Folder or document path/i);

    // Run A: first selection.
    marks.selectionA = performance.now();
    await typePath("C:\\Synthetic\\Run A");
    marks.feedbackA = performance.now();
    expect(feedbackSlot()).toHaveAttribute("data-phase", "checking");
    expect(mocks.previewSources).not.toHaveBeenCalled();
    await waitFor(() => expect(pending).toHaveLength(1));
    await act(async () => {
      marks.reply1 = performance.now();
      pending[0].resolve(autoPreview(pending[0].paths));
      await Promise.resolve();
      await Promise.resolve();
    });
    marks.render1 = performance.now();
    expect(screen.getByText("1 source to add")).toBeInTheDocument();
    await waitFor(() => expect(screen.getByLabelText("New library name")).toHaveValue("Run A"));

    // Run B: a repeated selection on the same mounted card.
    marks.selectionB = performance.now();
    await typePath("C:\\Synthetic\\Run B");
    marks.feedbackB = performance.now();
    expect(feedbackSlot()).toHaveAttribute("data-phase", "checking");
    expect(screen.queryByText("1 source to add")).toBeNull();
    await waitFor(() => expect(pending).toHaveLength(2));
    await act(async () => {
      marks.reply2 = performance.now();
      pending[1].resolve(autoPreview(pending[1].paths));
      await Promise.resolve();
      await Promise.resolve();
    });
    marks.render2 = performance.now();
    expect(screen.getByText("1 source to add")).toBeInTheDocument();
    await waitFor(() => expect(screen.getByLabelText("New library name")).toHaveValue("Run B"));

    // Name-only edits: local validation, zero extra scans.
    const nameInput = screen.getByLabelText("New library name");
    fireEvent.change(nameInput, { target: { value: "Run B renamed" } });
    await act(async () => {
      await new Promise((resolve) => window.setTimeout(resolve, PREVIEW_DEBOUNCE_MS + 60));
    });
    expect(previewCalls).toBe(2);

    // Commit: one fresh pre-commit revalidation, then one save.
    await click(screen.getByRole("button", { name: "Create library Run B renamed with 1 source" }));
    await waitFor(() => expect(pending).toHaveLength(3));
    marks.preflightRequested = marks.request3;
    await act(async () => {
      marks.preflightReply = performance.now();
      pending[2].resolve(autoPreview(pending[2].paths));
      await Promise.resolve();
      await Promise.resolve();
    });
    await waitFor(() => expect(mocks.addSources).toHaveBeenCalledTimes(1));
    expect(mocks.addSources).toHaveBeenCalledWith({
      libraryId: null,
      libraryName: "Run B renamed",
      paths: ["C:\\Synthetic\\Run B"],
      includeSubfolders: true,
    });

    const round = (value: number) => Math.round(value * 100) / 100;
    const report = {
      note: "jsdom + mocked api boundary; synthetic paths; no native traversal",
      selectionToFirstFeedbackMs: round(marks.feedbackA - marks.selectionA),
      selectionToRequestMs: round(marks.request1 - marks.selectionA),
      requestToReplyMs: round(marks.reply1 - marks.request1),
      replyToPreviewRenderedMs: round(marks.render1 - marks.reply1),
      selectionToPreviewRenderedMs: round(marks.render1 - marks.selectionA),
      repeatedSelectionToFeedbackMs: round(marks.feedbackB - marks.selectionB),
      repeatedSelectionToRequestMs: round(marks.request2 - marks.selectionB),
      repeatedRequestToReplyMs: round(marks.reply2 - marks.request2),
      repeatedReplyToPreviewRenderedMs: round(marks.render2 - marks.reply2),
      preflightRequestToReplyMs: round(marks.preflightReply - marks.preflightRequested),
      previewCalls: 3,
      previewCallsAttributableToNameEdits: 0,
      addCalls: 1,
    };
    // eslint-disable-next-line no-console
    console.log(`[v041-frontend-timing] ${JSON.stringify(report)}`);

    expect(previewCalls).toBe(3);
    expect(mocks.addSources).toHaveBeenCalledTimes(1);
    expect(marks.request1 - marks.selectionA).toBeGreaterThanOrEqual(PREVIEW_DEBOUNCE_MS - 5);
    expect(marks.request2 - marks.selectionB).toBeGreaterThanOrEqual(PREVIEW_DEBOUNCE_MS - 5);
    expect(marks.feedbackA - marks.selectionA).toBeLessThan(PREVIEW_DEBOUNCE_MS);
    expect(marks.render1).toBeGreaterThanOrEqual(marks.reply1);
  });

  it("measures reply → preview render for a larger synthetic selection (24 files)", async () => {
    const files = Array.from(
      { length: 24 },
      (_, index) => `C:\\Synthetic\\batch\\file-${String(index + 1).padStart(2, "0")}.pdf`,
    );
    mocks.pickFiles.mockResolvedValue(files);
    let resolvePreview: ((value: PreviewSourcesResponse) => void) | null = null;
    mocks.previewSources.mockImplementation(
      () =>
        new Promise<PreviewSourcesResponse>((resolve) => {
          resolvePreview = resolve;
        }),
    );
    renderCard();

    await click(screen.getByRole("button", { name: /Choose files/ }));
    await waitFor(() => expect(mocks.previewSources).toHaveBeenCalledTimes(1));
    expect(mocks.previewSources).toHaveBeenCalledWith(files, true, "lib-1");
    expect(feedbackSlot()).toHaveTextContent("Checking 24 files and counting documents…");

    let replyAt = 0;
    await act(async () => {
      replyAt = performance.now();
      resolvePreview!(autoPreview(files));
      await Promise.resolve();
      await Promise.resolve();
    });
    const renderedAt = performance.now();
    // 24 preview rows + summary are committed before this measurement.
    expect(screen.getByText("24 sources to add")).toBeInTheDocument();
    expect(document.querySelectorAll(".preview-item")).toHaveLength(24);
    await waitForButton("Add 24 sources to Research");

    const round = (value: number) => Math.round(value * 100) / 100;
    // eslint-disable-next-line no-console
    console.log(
      `[v041-frontend-timing] ${JSON.stringify({
        note: "jsdom + mocked api boundary; 24 synthetic files; reply→render measured after act flush",
        previewItems: 24,
        replyToPreviewRenderedMs: round(renderedAt - replyAt),
      })}`,
    );
    expect(renderedAt).toBeGreaterThanOrEqual(replyAt);
  });
});
