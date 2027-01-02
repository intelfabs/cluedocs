import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type {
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
  revealInFolder: vi.fn(),
  openOriginal: vi.fn(),
  openPdfPage: vi.fn(),
  copyToClipboard: vi.fn(),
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
    openOriginal: mocks.openOriginal,
    openPdfPage: mocks.openPdfPage,
    revealInFolder: mocks.revealInFolder,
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
  copyToClipboard: mocks.copyToClipboard,
}));

import App from "../App";

const coverage = {
  searchable: 2,
  noText: 0,
  encrypted: 0,
  corrupt: 0,
  unsupported: 0,
  excluded: 0,
  unavailable: 0,
  pending: 0,
  changed: 0,
  missing: 0,
  totalDocuments: 2,
  totalLocations: 2,
  totalBytes: 2048,
};

const library = {
  id: "lib-1",
  name: "Focus Research",
  createdAt: "2026-12-27T00:00:00.000Z",
  updatedAt: "2026-12-27T00:00:00.000Z",
  indexRevision: 1,
  sourceCount: 1,
  lastIndexedAt: "2026-12-27T00:00:00.000Z",
  coverage,
};

const libraryDetail: LibraryDetail = { library, sources: [], coverage };

const investigation: InvestigationDetail = {
  id: "inv-1",
  libraryId: "lib-1",
  libraryName: "Focus Research",
  ownerKind: "library",
  name: "Reduced motion evidence",
  stages: [
    {
      id: "stage-1",
      investigationId: "inv-1",
      position: 1,
      query: "evidence",
      mode: "exact",
      matchCase: false,
      scopeKind: "library",
      parentStageId: null,
      scopeDocumentCount: 2,
      timestamp: "2026-12-27T00:00:00.000Z",
      matchedDocumentCount: 2,
      matchedLocationCount: 2,
      totalOccurrences: 2,
      removedDocumentCount: 0,
      formatBreakdown: [],
      libraryIndexRevision: 1,
    },
  ],
  activeStageId: "stage-1",
  undoAvailable: false,
  refreshNote: null,
  createdAt: "2026-12-27T00:00:00.000Z",
  updatedAt: "2026-12-27T00:00:00.000Z",
};

const documents = [
  makeDocument("doc-a", "alpha.docx", { relativePath: "archive/alpha.docx" }),
  makeDocument("doc-b", "beta.docx", { relativePath: "archive/beta.docx" }),
];

const groups = documents.map((document, index) => {
  const rawText = `The evidence in ${document.displayName}.`;
  const rawStart = rawText.indexOf("evidence");
  const occurrence = makeOccurrence({
    excerptKey: 100 + index,
    rawStart,
    rawEnd: rawStart + "evidence".length,
    matchedText: "evidence",
  });
  return makeDocumentGroup(document, [
    makeLocation(500 + index, [occurrence], { locatorLabel: `Paragraph ${index + 1}` }),
  ]);
});

const stageResult: StageResult = makeStageResult(groups, {
  query: "evidence",
  stageId: "stage-1",
  investigationId: "inv-1",
  scopeKind: "library",
  scopeDocumentCount: 2,
});

function bootstrapWithInvestigation(): Bootstrap {
  return {
    appVersion: "0.3.0",
    dataDir: "C:\\Temp\\ClueDocs",
    pdfiumAvailable: true,
    pdfiumMessage: "",
    libraries: [library],
    activeScope: { kind: "library", library_id: "lib-1" },
    investigations: [
      {
        id: investigation.id,
        libraryId: investigation.libraryId,
        libraryName: investigation.libraryName,
        ownerKind: investigation.ownerKind,
        name: investigation.name,
        searchCount: investigation.stages.length,
        createdAt: investigation.createdAt,
        updatedAt: investigation.updatedAt,
      },
    ],
    activeLibrary: libraryDetail,
    activeInvestigation: investigation,
    indexStatus: { running: false, libraryId: null, lastProgress: null },
  };
}

interface QueuedFrame {
  id: number;
  callback: FrameRequestCallback;
}

describe("Evidence close focus restoration under reduced motion", () => {
  let frames: QueuedFrame[] = [];
  let nextFrameId = 1;
  let resultsLayerHidden = false;
  let originalMatchMedia: PropertyDescriptor | undefined;
  let originalGetComputedStyle: typeof window.getComputedStyle;
  let originalScrollIntoView: typeof HTMLElement.prototype.scrollIntoView;
  let originalClientHeight: PropertyDescriptor | undefined;
  let originalClientWidth: PropertyDescriptor | undefined;
  let originalOffsetHeight: PropertyDescriptor | undefined;

  const flushOneFrame = () => {
    const batch = frames.splice(0, frames.length);
    act(() => {
      for (const frame of batch) frame.callback(16);
    });
  };

  const runQueuedFrames = (limit = 20) => {
    let guard = 0;
    while (frames.length > 0 && guard < limit) {
      flushOneFrame();
      guard += 1;
    }
    expect(frames.length, "queued animation frames should drain").toBe(0);
  };

  const openEvidence = async (
    container: HTMLElement,
    blockId: number,
  ): Promise<HTMLButtonElement> => {
    const opener = container.querySelector<HTMLButtonElement>(
      `[data-row-key="location-${blockId}"] .location-header`,
    );
    expect(opener, `locator for block ${blockId}`).not.toBeNull();
    await act(async () => {
      opener!.focus();
      fireEvent.click(opener!);
    });
    await waitFor(() => {
      expect(container.querySelector(".evidence-pane")).not.toBeNull();
    });
    await waitFor(() => {
      const preview = mocks.getBlockPreview.mock.calls.at(-1);
      expect(preview).toBeDefined();
    });
    return opener!;
  };

  const revealLocators = async (container: HTMLElement) => {
    // v0.4.1: "By document" is the default view. File rows start collapsed;
    // expand each file so its matching locations become selectable.
    await waitFor(() => {
      expect(container.querySelectorAll('[data-testid="result-document"]')).toHaveLength(2);
    });
    for (const row of Array.from(
      container.querySelectorAll<HTMLButtonElement>(
        '[data-testid="result-document"][aria-expanded="false"]',
      ),
    )) {
      fireEvent.click(row);
    }
    await waitFor(() => {
      expect(container.querySelectorAll('[data-testid="result-location"]')).toHaveLength(2);
    });
  };

  beforeEach(() => {
    vi.clearAllMocks();
    frames = [];
    nextFrameId = 1;
    resultsLayerHidden = false;

    originalMatchMedia = Object.getOwnPropertyDescriptor(window, "matchMedia");
    Object.defineProperty(window, "matchMedia", {
      configurable: true,
      writable: true,
      value: vi.fn((query: string) => ({
        matches: query.includes("prefers-reduced-motion"),
        media: query,
        onchange: null,
        addEventListener: vi.fn(),
        removeEventListener: vi.fn(),
        addListener: vi.fn(),
        removeListener: vi.fn(),
        dispatchEvent: vi.fn(),
      })),
    });

    // Manual animation-frame queue so the test controls exactly when the
    // post-close retries run, like a browser painting frame by frame.
    vi.spyOn(window, "requestAnimationFrame").mockImplementation((callback) => {
      const id = nextFrameId;
      nextFrameId += 1;
      frames.push({ id, callback });
      return id;
    });
    vi.spyOn(window, "cancelAnimationFrame").mockImplementation((id) => {
      frames = frames.filter((frame) => frame.id !== id);
    });

    // jsdom does not apply the real stylesheet, so simulate the observed
    // reduced-motion lag: the results layer has lost is-covered but its
    // computed visibility stays hidden until a later frame.
    originalGetComputedStyle = window.getComputedStyle.bind(window);
    vi.spyOn(window, "getComputedStyle").mockImplementation((element: Element) => {
      const style = originalGetComputedStyle(element);
      if (!resultsLayerHidden) return style;
      const layer = element instanceof HTMLElement ? element.closest(".results-layer") : null;
      if (!layer) return style;
      return new Proxy(style, {
        get(target, property) {
          if (property === "visibility") return "hidden";
          const value = Reflect.get(target, property);
          return typeof value === "function" ? value.bind(target) : value;
        },
      }) as CSSStyleDeclaration;
    });

    originalScrollIntoView = HTMLElement.prototype.scrollIntoView;
    HTMLElement.prototype.scrollIntoView = vi.fn();
    originalClientHeight = Object.getOwnPropertyDescriptor(HTMLElement.prototype, "clientHeight");
    originalClientWidth = Object.getOwnPropertyDescriptor(HTMLElement.prototype, "clientWidth");
    originalOffsetHeight = Object.getOwnPropertyDescriptor(HTMLElement.prototype, "offsetHeight");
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

    mocks.bootstrap.mockResolvedValue(bootstrapWithInvestigation());
    mocks.getStageView.mockResolvedValue({
      investigation,
      stageResult,
      notice: null,
    });
    mocks.getBlockPreview.mockImplementation(async (blockId: number) => {
      const index = blockId - 500;
      const group = groups[index];
      const location = group.locations[0];
      const occurrence = location.occurrences[0];
      const rawText = `The evidence in ${group.document.displayName}.`;
      return {
        blockId,
        documentId: group.document.id,
        ordinal: location.ordinal,
        locator: location.locator,
        locatorLabel: location.locatorLabel,
        heading: location.heading,
        rawText: `${rawText.slice(0, occurrence.rawEnd)} trailing context`,
        document: group.document,
      };
    });
  });

  afterEach(() => {
    vi.restoreAllMocks();
    if (originalMatchMedia) Object.defineProperty(window, "matchMedia", originalMatchMedia);
    else delete (window as unknown as Record<string, unknown>).matchMedia;
    if (originalScrollIntoView) HTMLElement.prototype.scrollIntoView = originalScrollIntoView;
    else delete (HTMLElement.prototype as unknown as Record<string, unknown>).scrollIntoView;
    for (const [name, descriptor] of [
      ["clientHeight", originalClientHeight],
      ["clientWidth", originalClientWidth],
      ["offsetHeight", originalOffsetHeight],
    ] as const) {
      if (descriptor) Object.defineProperty(HTMLElement.prototype, name, descriptor);
      else delete (HTMLElement.prototype as unknown as Record<string, unknown>)[name];
    }
    window.localStorage.clear();
  });

  it("closes immediately then retries until the opener is actually focusable", async () => {
    const { container } = render(<App />);
    await revealLocators(container);
    runQueuedFrames();

    const opener = await openEvidence(container, 500);
    await waitFor(() => {
      expect(container.querySelector(".evidence-text .focus-mark")).toHaveTextContent("evidence");
    });
    runQueuedFrames();
    const focusSpy = vi.spyOn(opener, "focus");
    expect(frames).toHaveLength(0);

    // Reduced-motion close is synchronous: the evidence pane and its closing
    // animation state are gone in the same commit, without any timer.
    resultsLayerHidden = true;
    fireEvent.click(screen.getByRole("button", { name: "Back to results" }));
    expect(container.querySelector(".evidence-pane")).toBeNull();
    expect(container.querySelector(".evidence-layer")).toBeNull();
    const resultsLayer = container.querySelector<HTMLElement>(".results-layer")!;
    expect(resultsLayer.classList.contains("is-covered")).toBe(false);
    expect(resultsLayer.getAttribute("aria-hidden")).toBeNull();
    expect(focusSpy).not.toHaveBeenCalled();
    expect(document.activeElement).not.toBe(opener);
    expect(frames, "one retry should be scheduled").toHaveLength(1);

    // First frame: still computed hidden (the transition has not settled).
    // The opener must NOT be focused yet, and another bounded retry is queued.
    flushOneFrame();
    expect(focusSpy).not.toHaveBeenCalled();
    expect(document.activeElement).not.toBe(opener);
    expect(frames, "retry should be scheduled while still hidden").toHaveLength(1);

    // Second frame: the layer is now really focusable; focus lands with
    // preventScroll and the retry loop stops.
    resultsLayerHidden = false;
    flushOneFrame();
    expect(focusSpy).toHaveBeenCalledTimes(1);
    expect(focusSpy).toHaveBeenCalledWith({ preventScroll: true });
    expect(document.activeElement).toBe(opener);
    expect(frames, "no further frames after success").toHaveLength(0);
  });

  it("cancels a pending retry when another hit opens, so the stale opener is not focused", async () => {
    const { container } = render(<App />);
    await revealLocators(container);
    runQueuedFrames();

    const openerA = await openEvidence(container, 500);
    await waitFor(() => {
      expect(container.querySelector(".evidence-text .focus-mark")).not.toBeNull();
    });
    runQueuedFrames();
    const focusSpyA = vi.spyOn(openerA, "focus");

    resultsLayerHidden = true;
    fireEvent.click(screen.getByRole("button", { name: "Back to results" }));
    expect(container.querySelector(".evidence-pane")).toBeNull();
    expect(frames).toHaveLength(1);

    // Select a different hit while the old restore is still waiting.
    resultsLayerHidden = false;
    await act(async () => {
      const openerB = container.querySelector<HTMLButtonElement>(
        '[data-row-key="location-501"] .location-header',
      )!;
      openerB.focus();
      fireEvent.click(openerB);
    });
    expect(container.querySelector(".evidence-pane")).not.toBeNull();
    await waitFor(() => expect(mocks.getBlockPreview).toHaveBeenLastCalledWith(501));
    runQueuedFrames();

    expect(focusSpyA).not.toHaveBeenCalled();
    expect(document.activeElement).not.toBe(openerA);
    expect(document.activeElement).toBe(
      screen.getByRole("button", { name: "Back to results" }),
    );
  });

  it("cancels a pending retry when clearEvidence runs for a tree document filter", async () => {
    const { container } = render(<App />);
    await revealLocators(container);
    runQueuedFrames();

    const openerA = await openEvidence(container, 500);
    await waitFor(() => {
      expect(container.querySelector(".evidence-text .focus-mark")).not.toBeNull();
    });
    runQueuedFrames();
    const focusSpyA = vi.spyOn(openerA, "focus");

    resultsLayerHidden = true;
    fireEvent.click(screen.getByRole("button", { name: "Back to results" }));
    expect(container.querySelector(".evidence-pane")).toBeNull();
    expect(frames).toHaveLength(1);

    // Selecting a document in the tree calls clearEvidence, which must cancel
    // the pending restore rather than focusing the previous opener later.
    const treeDoc = container.querySelector<HTMLButtonElement>(".tree-doc-button");
    expect(treeDoc).not.toBeNull();
    resultsLayerHidden = false;
    fireEvent.click(treeDoc!);
    runQueuedFrames();

    expect(focusSpyA).not.toHaveBeenCalled();
    expect(document.activeElement).not.toBe(openerA);
    expect(document.activeElement).toBe(document.body);
  });

  it("cancels a pending retry on unmount", async () => {
    const { container, unmount } = render(<App />);
    await revealLocators(container);
    runQueuedFrames();

    const openerA = await openEvidence(container, 500);
    await waitFor(() => {
      expect(container.querySelector(".evidence-text .focus-mark")).not.toBeNull();
    });
    runQueuedFrames();
    const focusSpyA = vi.spyOn(openerA, "focus");

    resultsLayerHidden = true;
    fireEvent.click(screen.getByRole("button", { name: "Back to results" }));
    expect(container.querySelector(".evidence-pane")).toBeNull();
    expect(frames).toHaveLength(1);

    unmount();
    runQueuedFrames();
    expect(focusSpyA).not.toHaveBeenCalled();
  });

  it("reveals the opened hit through the narrow API and reports launch failures as a toast", async () => {
    const { container } = render(<App />);
    await revealLocators(container);
    runQueuedFrames();

    await openEvidence(container, 500);
    await waitFor(() => {
      expect(container.querySelector(".evidence-text .focus-mark")).not.toBeNull();
    });
    runQueuedFrames();

    const revealButton = screen.getByRole("button", { name: "Show in folder" });
    mocks.revealInFolder.mockResolvedValueOnce({
      method: "explorer-select",
      path: "C:\\Research\\alpha.docx",
    });
    await act(async () => {
      fireEvent.click(revealButton);
    });
    await waitFor(() => expect(mocks.revealInFolder).toHaveBeenCalledWith("doc-a"));
    expect(mocks.revealInFolder).toHaveBeenCalledTimes(1);
    // Revealing never launches the document, jumps to a PDF page, or copies.
    expect(mocks.openOriginal).not.toHaveBeenCalled();
    expect(mocks.openPdfPage).not.toHaveBeenCalled();
    expect(mocks.copyToClipboard).not.toHaveBeenCalled();
    // The reading pane stays open on the same passage.
    expect(container.querySelector(".evidence-pane")).not.toBeNull();
    expect(container.querySelector(".evidence-text .focus-mark")).not.toBeNull();

    mocks.revealInFolder.mockRejectedValueOnce(
      "Couldn't show this file in its folder: The original file is no longer at its indexed location. Refresh the index or relink its source.",
    );
    await act(async () => {
      fireEvent.click(revealButton);
    });
    const message = await screen.findByText(/no longer at its indexed location/);
    const toast = message.closest(".toast");
    expect(toast, "error toast for a failed reveal").not.toBeNull();
    expect(toast).toHaveClass("toast-error");
    expect(mocks.revealInFolder).toHaveBeenCalledTimes(2);
    expect(mocks.revealInFolder).toHaveBeenLastCalledWith("doc-a");
    expect(mocks.openOriginal).not.toHaveBeenCalled();
    expect(mocks.openPdfPage).not.toHaveBeenCalled();
  });

  it("closes evidence on Escape, restores opener focus and preserves expanded rows and scroll", async () => {
    const { container } = render(<App />);
    await revealLocators(container);
    runQueuedFrames();
    const opener = await openEvidence(container, 500);
    await waitFor(() => {
      expect(container.querySelector(".evidence-text .focus-mark")).not.toBeNull();
    });
    runQueuedFrames();

    const scroller = container.querySelector<HTMLElement>(".results-scroll");
    expect(scroller).not.toBeNull();
    scroller!.scrollTop = 180;
    const focusSpy = vi.spyOn(opener, "focus");
    await act(async () => {
      fireEvent.keyDown(window, { key: "Escape" });
    });
    expect(container.querySelector(".evidence-pane")).toBeNull();
    expect(container.querySelector<HTMLElement>(".results-scroll")).toBe(scroller);
    expect(scroller!.scrollTop).toBe(180);
    for (const row of screen.getAllByTestId("result-document")) {
      expect(row).toHaveAttribute("aria-expanded", "true");
    }
    runQueuedFrames();
    expect(focusSpy).toHaveBeenCalled();
    expect(document.activeElement).toBe(opener);
    expect(mocks.runSearch).not.toHaveBeenCalled();
    expect(mocks.getStageView).toHaveBeenCalledTimes(1);
  });
});
