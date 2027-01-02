import { fireEvent, render, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { EvidencePane, type SelectedHit } from "../components/EvidencePane";
import type { BlockPreview, DocumentSummary, Locator } from "../types";
import { makeDocument, makeOccurrence } from "./resultFixtures";

const RAW_TEXT = "The evidence is clear.";
const HIT_START = RAW_TEXT.indexOf("evidence");
const HIT_END = HIT_START + "evidence".length;

function pdfDocument(overrides: Partial<DocumentSummary> = {}): DocumentSummary {
  return makeDocument("doc-pdf", "report.pdf", {
    format: "pdf",
    extension: "pdf",
    relativePath: "evidence/2026/report.pdf",
    pageCount: 12,
    ...overrides,
  });
}

function docxDocument(overrides: Partial<DocumentSummary> = {}): DocumentSummary {
  return makeDocument("doc-docx", "notes.docx", {
    format: "docx",
    extension: "docx",
    relativePath: "evidence/2026/notes.docx",
    ...overrides,
  });
}

function makeHit(overrides: Partial<SelectedHit> = {}): SelectedHit {
  return {
    blockId: 701,
    document: pdfDocument(),
    locator: { kind: "pdf_page", page: 7 },
    locatorLabel: "Page 7",
    heading: null,
    occurrences: [
      makeOccurrence({
        excerptKey: 77,
        rawStart: HIT_START,
        rawEnd: HIT_END,
        matchedText: "evidence",
      }),
    ],
    focusStart: HIT_START,
    focusEnd: HIT_END,
    stageId: "stage-1",
    query: "evidence",
    mode: "exact",
    matchCase: false,
    ...overrides,
  };
}

function makePreview(
  document: DocumentSummary,
  locator: Locator,
  overrides: Partial<BlockPreview> = {},
): BlockPreview {
  return {
    blockId: 701,
    documentId: document.id,
    ordinal: 1,
    locator,
    locatorLabel: locator.kind === "pdf_page" ? `Page ${locator.page}` : "Paragraph 4",
    heading: null,
    rawText: RAW_TEXT,
    document,
    ...overrides,
  };
}

interface Handlers {
  onClose: ReturnType<typeof vi.fn>;
  onRetry: ReturnType<typeof vi.fn>;
  onOpenOriginal: ReturnType<typeof vi.fn>;
  onOpenPdfPage: ReturnType<typeof vi.fn>;
  onRevealOriginal: ReturnType<typeof vi.fn>;
  onCopyCitation: ReturnType<typeof vi.fn>;
}

interface PaneOptions {
  libraryNames?: Record<string, string>;
  loading?: boolean;
  error?: string | null;
}

function paneElement(
  hit: SelectedHit,
  preview: BlockPreview | null,
  handlers: Handlers,
  options: PaneOptions = {},
) {
  return (
    <EvidencePane
      hit={hit}
      preview={preview}
      loading={options.loading ?? false}
      error={options.error ?? null}
      onClose={handlers.onClose}
      onRetry={handlers.onRetry}
      onOpenOriginal={handlers.onOpenOriginal}
      onOpenPdfPage={handlers.onOpenPdfPage}
      onRevealOriginal={handlers.onRevealOriginal}
      onCopyCitation={handlers.onCopyCitation}
      libraryNames={options.libraryNames}
    />
  );
}

function renderPane(
  options: {
    hit?: SelectedHit;
    preview?: BlockPreview | null;
  } & PaneOptions = {},
) {
  const hit = options.hit ?? makeHit();
  const preview =
    options.preview === undefined ? makePreview(hit.document, hit.locator) : options.preview;
  const handlers: Handlers = {
    onClose: vi.fn(),
    onRetry: vi.fn(),
    onOpenOriginal: vi.fn(),
    onOpenPdfPage: vi.fn(),
    onRevealOriginal: vi.fn(),
    onCopyCitation: vi.fn(),
  };
  const view = render(
    paneElement(hit, preview, handlers, {
      libraryNames: options.libraryNames,
      loading: options.loading,
      error: options.error,
    }),
  );
  return { ...view, hit, handlers };
}

function actionsOf(container: HTMLElement): HTMLElement {
  const actions = container.querySelector<HTMLElement>(".evidence-actions");
  expect(actions, "preview actions toolbar").not.toBeNull();
  return actions as HTMLElement;
}

function buttonName(button: Element): string {
  return button.getAttribute("aria-label") ?? button.textContent?.trim() ?? "";
}

beforeEach(() => {
  // Run the scroll-into-view frame immediately; jsdom has no layout.
  vi.spyOn(window, "requestAnimationFrame").mockImplementation((callback) => {
    callback(0);
    return 1;
  });
  vi.spyOn(window, "cancelAnimationFrame").mockImplementation(() => {});
  HTMLElement.prototype.scrollIntoView = vi.fn();
});

afterEach(() => {
  vi.restoreAllMocks();
  delete (HTMLElement.prototype as unknown as Record<string, unknown>).scrollIntoView;
});

describe("EvidencePane preview toolbar", () => {
  it("renders the PDF toolbar as page jump (primary), open original (secondary), then copy", () => {
    const { container, handlers, hit } = renderPane();
    const actions = actionsOf(container);
    const buttons = Array.from(actions.querySelectorAll("button"));
    expect(buttons.map(buttonName)).toEqual([
      "Open PDF p.7",
      "Open original",
      "Copy this citation",
    ]);

    // Exactly one primary action: the page jump.
    expect(buttons[0]).toHaveClass("button-primary");
    expect(buttons[0]).not.toHaveClass("button-secondary");
    expect(buttons[1]).toHaveClass("button-secondary");
    expect(buttons[1]).not.toHaveClass("button-primary");
    expect(buttons[2]).toHaveClass("icon-button");
    expect(buttons[2]).toHaveClass("evidence-copy");

    fireEvent.click(buttons[0]);
    expect(handlers.onOpenPdfPage).toHaveBeenCalledTimes(1);
    expect(handlers.onOpenPdfPage).toHaveBeenCalledWith(hit.document.id, 7);
    expect(handlers.onOpenOriginal).not.toHaveBeenCalled();
    expect(handlers.onCopyCitation).not.toHaveBeenCalled();

    fireEvent.click(buttons[1]);
    expect(handlers.onOpenOriginal).toHaveBeenCalledTimes(1);
    expect(handlers.onOpenOriginal).toHaveBeenCalledWith("doc-pdf");
    expect(handlers.onOpenPdfPage).toHaveBeenCalledTimes(1);

    fireEvent.click(buttons[2]);
    expect(handlers.onCopyCitation).toHaveBeenCalledTimes(1);
    expect(handlers.onOpenPdfPage).toHaveBeenCalledTimes(1);
    expect(handlers.onOpenOriginal).toHaveBeenCalledTimes(1);
  });

  it("jumps to the preview's page and falls back to the hit locator before the preview loads", () => {
    const hit = makeHit();
    const withPreview = renderPane({
      hit,
      preview: makePreview(hit.document, { kind: "pdf_page", page: 9 }),
    });
    const jump = within(actionsOf(withPreview.container)).getByRole("button", {
      name: "Open PDF p.9",
    });
    expect(jump).toHaveClass("button-primary");
    fireEvent.click(jump);
    expect(withPreview.handlers.onOpenPdfPage).toHaveBeenCalledWith("doc-pdf", 9);
    withPreview.unmount();

    // Preview not loaded yet: the page comes from the selected hit's locator.
    const withoutPreview = renderPane({ hit, preview: null, loading: true });
    const fallback = within(actionsOf(withoutPreview.container)).getByRole("button", {
      name: "Open PDF p.7",
    });
    expect(fallback).toHaveClass("button-primary");
    fireEvent.click(fallback);
    expect(withoutPreview.handlers.onOpenPdfPage).toHaveBeenCalledWith("doc-pdf", 7);
  });

  it("makes Open original primary for non-PDF documents and invents no page", () => {
    const document = docxDocument();
    const hit = makeHit({
      document,
      locator: { kind: "docx_paragraph", paragraph: 4 },
      locatorLabel: "Paragraph 4",
    });
    const { container, handlers } = renderPane({
      hit,
      preview: makePreview(document, hit.locator, { locatorLabel: "Paragraph 4" }),
    });
    const actions = actionsOf(container);
    expect(within(actions).queryByRole("button", { name: /Open PDF/ })).toBeNull();
    expect(actions.textContent).not.toMatch(/Open PDF/);

    const original = within(actions).getByRole("button", { name: "Open original" });
    expect(original).toHaveClass("button-primary");
    expect(original).not.toHaveClass("button-secondary");
    expect(within(actions).getByRole("button", { name: "Copy this citation" })).toBeInTheDocument();
    expect(actions.querySelectorAll(".button-primary")).toHaveLength(1);

    fireEvent.click(original);
    expect(handlers.onOpenOriginal).toHaveBeenCalledWith("doc-docx");
    expect(handlers.onOpenPdfPage).not.toHaveBeenCalled();
  });

  it("never shows a page jump for a non-PDF hit even when a stale locator says pdf_page", () => {
    const document = docxDocument();
    const hit = makeHit({
      document,
      locator: { kind: "pdf_page", page: 3 },
      locatorLabel: "Paragraph 1",
    });
    const { container, handlers } = renderPane({
      hit,
      preview: makePreview(document, { kind: "pdf_page", page: 3 }),
    });
    const actions = actionsOf(container);
    expect(within(actions).queryByRole("button", { name: /Open PDF/ })).toBeNull();
    expect(actions.textContent).not.toMatch(/p\.3/);
    const original = within(actions).getByRole("button", { name: "Open original" });
    expect(original).toHaveClass("button-primary");
    fireEvent.click(original);
    expect(handlers.onOpenOriginal).toHaveBeenCalledWith("doc-docx");
    expect(handlers.onOpenPdfPage).not.toHaveBeenCalled();
  });

  it("falls back to Open original primary for a PDF with no page locator", () => {
    const document = pdfDocument();
    const hit = makeHit({
      document,
      locator: { kind: "docx_paragraph", paragraph: 2 },
      locatorLabel: "Paragraph 2",
    });
    const { container, handlers } = renderPane({
      hit,
      preview: makePreview(document, hit.locator, { locatorLabel: "Paragraph 2" }),
    });
    const actions = actionsOf(container);
    expect(within(actions).queryByRole("button", { name: /Open PDF/ })).toBeNull();
    expect(actions.querySelectorAll(".button-primary")).toHaveLength(1);
    const original = within(actions).getByRole("button", { name: "Open original" });
    expect(original).toHaveClass("button-primary");
    fireEvent.click(original);
    expect(handlers.onOpenOriginal).toHaveBeenCalledWith("doc-pdf");
    expect(handlers.onOpenPdfPage).not.toHaveBeenCalled();
  });
});

describe("EvidencePane Show in folder", () => {
  it("sits beside the selectable path and passes only the indexed document ID", () => {
    const document = pdfDocument({
      id: "doc-索引-42",
      displayName: "判决书, 2026 副本 (1).pdf",
      relativePath: "证据/2026 第一季, 二审/判决书, 2026 副本 (1).pdf",
      path: "C:\\案卷\\证据 第一季, 复核\\判决书, 2026 副本 (1).pdf",
    });
    const hit = makeHit({ document });
    const { container, handlers } = renderPane({
      hit,
      preview: makePreview(document, hit.locator),
    });
    const meta = container.querySelector<HTMLElement>(".evidence-meta");
    expect(meta).not.toBeNull();
    const row = meta!.querySelector<HTMLElement>(".evidence-path-row");
    expect(row, "path row wrapper").not.toBeNull();

    const path = row!.querySelector<HTMLElement>(".evidence-relpath");
    expect(path).not.toBeNull();
    expect(path).toHaveTextContent("证据/2026 第一季, 二审/判决书, 2026 副本 (1).pdf");
    expect(path).toHaveAttribute(
      "title",
      "证据/2026 第一季, 二审/判决书, 2026 副本 (1).pdf",
    );

    const reveal = within(row as HTMLElement).getByRole("button", { name: "Show in folder" });
    expect(reveal.tagName).toBe("BUTTON");
    expect(reveal).toHaveAttribute("type", "button");
    expect(reveal).toHaveAttribute("title", "Show the original file selected in File Explorer");
    // Beside the path: same row, after the path text, before the facts.
    expect(
      path!.compareDocumentPosition(reveal) & Node.DOCUMENT_POSITION_FOLLOWING,
    ).toBeTruthy();
    expect(row!.contains(reveal)).toBe(true);
    expect(meta!.contains(reveal)).toBe(true);
    expect(actionsOf(container).contains(reveal)).toBe(false);

    fireEvent.click(reveal);
    expect(handlers.onRevealOriginal).toHaveBeenCalledTimes(1);
    expect(handlers.onRevealOriginal).toHaveBeenCalledWith("doc-索引-42");
    // Never the displayed relative path, the absolute path or the file name.
    const passed = handlers.onRevealOriginal.mock.calls[0][0] as string;
    expect(passed).not.toContain("判决书");
    expect(passed).not.toContain("证据");
    expect(passed).not.toContain("C:\\");
    expect(passed).not.toContain(".pdf");
    expect(handlers.onOpenOriginal).not.toHaveBeenCalled();
    expect(handlers.onOpenPdfPage).not.toHaveBeenCalled();
    expect(handlers.onCopyCitation).not.toHaveBeenCalled();
  });

  it("keeps the hit's representative document ID under combined ownership", () => {
    const document = docxDocument({
      id: "doc-shared-representative",
      displayName: "shared 报告.txt",
      relativePath: "shared/共享, 报告.txt",
    });
    const hit = makeHit({
      document,
      locator: { kind: "docx_paragraph", paragraph: 4 },
      locatorLabel: "Paragraph 4",
      ownerLibraryIds: ["lib-a", "lib-b", "lib-a"],
      versionMismatch: true,
    });
    const { container, handlers } = renderPane({
      hit,
      preview: makePreview(document, hit.locator, { locatorLabel: "Paragraph 4" }),
      libraryNames: { "lib-a": "案卷 A", "lib-b": "案卷 B" },
    });

    expect(
      within(container)
        .getAllByTestId("evidence-owner-badge")
        .map((badge) => badge.textContent),
    ).toEqual(["案卷 A", "案卷 B"]);
    expect(within(container).getByTestId("evidence-version-flag")).toHaveTextContent(
      "Owner versions differ",
    );
    expect(container.querySelector(".evidence-relpath")).toHaveTextContent("shared/共享, 报告.txt");

    fireEvent.click(within(container).getByRole("button", { name: "Show in folder" }));
    expect(handlers.onRevealOriginal).toHaveBeenCalledTimes(1);
    expect(handlers.onRevealOriginal).toHaveBeenCalledWith("doc-shared-representative");

    fireEvent.click(within(container).getByRole("button", { name: "Open original" }));
    expect(handlers.onOpenOriginal).toHaveBeenCalledWith("doc-shared-representative");
    expect(handlers.onOpenPdfPage).not.toHaveBeenCalled();
  });
});

describe("EvidencePane keyboard, copy and reading pane", () => {
  it("keeps every preview control keyboard-operable as native buttons in DOM tab order", () => {
    const { container, handlers } = renderPane();
    const buttons = Array.from(
      container.querySelectorAll<HTMLButtonElement>(".evidence-pane button"),
    );
    expect(buttons.map(buttonName)).toEqual([
      "Back to results",
      "Show in folder",
      "Open PDF p.7",
      "Open original",
      "Copy this citation",
    ]);
    for (const button of buttons) {
      expect(button.tagName).toBe("BUTTON");
      expect(button.getAttribute("type")).toBe("button");
      expect(button.tabIndex).toBe(0);
      expect(button.disabled).toBe(false);
      // No positive or explicit tabindex: natural DOM order is the tab order.
      expect(button.hasAttribute("tabindex")).toBe(false);
      button.focus();
      expect(document.activeElement).toBe(button);
    }

    // A real browser activates a focused native button with Enter or Space;
    // jsdom does not synthesize that default action, so invoke the button's
    // own click() while focused, exactly as keyboard activation would.
    buttons[1].focus();
    buttons[1].click();
    buttons[2].focus();
    buttons[2].click();
    buttons[3].focus();
    buttons[3].click();
    buttons[4].focus();
    buttons[4].click();
    expect(handlers.onRevealOriginal).toHaveBeenCalledWith("doc-pdf");
    expect(handlers.onOpenPdfPage).toHaveBeenCalledWith("doc-pdf", 7);
    expect(handlers.onOpenOriginal).toHaveBeenCalledWith("doc-pdf");
    expect(handlers.onCopyCitation).toHaveBeenCalledTimes(1);
  });

  it("keeps copy icon-only with an accessible name and tooltip, and never opens anything", () => {
    const { container, handlers } = renderPane();
    const copy = within(actionsOf(container)).getByRole("button", {
      name: "Copy this citation",
    });
    expect(copy).toHaveAccessibleName("Copy this citation");
    expect(copy).toHaveAttribute("title", "Copy citation");
    expect(copy.textContent?.trim()).toBe("");
    const icon = copy.querySelector("svg");
    expect(icon).not.toBeNull();
    expect(icon).toHaveAttribute("aria-hidden", "true");

    fireEvent.click(copy);
    fireEvent.click(copy);
    expect(handlers.onCopyCitation).toHaveBeenCalledTimes(2);
    expect(handlers.onOpenOriginal).not.toHaveBeenCalled();
    expect(handlers.onOpenPdfPage).not.toHaveBeenCalled();
    expect(handlers.onRevealOriginal).not.toHaveBeenCalled();
  });

  it("keeps the reading pane, text size, highlights, and Back to results focus behavior", () => {
    const hit = makeHit();
    const view = renderPane({ hit });
    expect(
      within(view.container).getByRole("heading", { name: "Read in context" }),
    ).toBeInTheDocument();

    const text = view.container.querySelector<HTMLElement>(".evidence-text");
    expect(text).not.toBeNull();
    expect(text).toHaveClass("evidence-text");
    expect(text).toHaveTextContent(RAW_TEXT);
    const focusMark = text!.querySelector("mark.focus-mark");
    expect(focusMark).toHaveTextContent("evidence");
    expect(within(view.container).getByText("Why this matched")).toBeInTheDocument();

    const back = within(view.container).getByRole("button", { name: "Back to results" });
    expect(document.activeElement).toBe(back);
    fireEvent.click(back);
    expect(view.handlers.onClose).toHaveBeenCalledTimes(1);

    // Opening a different hit moves focus back to the pane's Back control.
    (document.activeElement as HTMLElement).blur();
    const nextHit = makeHit({ blockId: 702 });
    view.rerender(
      paneElement(nextHit, makePreview(nextHit.document, nextHit.locator), view.handlers),
    );
    expect(document.activeElement).toBe(
      within(view.container).getByRole("button", { name: "Back to results" }),
    );
  });

  it("keeps Show in folder available while the passage is loading or failed", () => {
    const hit = makeHit();
    const loading = renderPane({ hit, preview: null, loading: true });
    expect(
      within(actionsOf(loading.container)).getByRole("button", { name: "Open PDF p.7" }),
    ).toBeInTheDocument();
    expect(
      within(loading.container).getByRole("button", { name: "Show in folder" }),
    ).toBeInTheDocument();
    loading.unmount();

    const failed = renderPane({ hit, preview: null, error: "The passage is unavailable." });
    expect(within(failed.container).getByRole("alert")).toHaveTextContent(
      "The passage is unavailable.",
    );
    fireEvent.click(within(failed.container).getByRole("button", { name: "Show in folder" }));
    expect(failed.handlers.onRevealOriginal).toHaveBeenCalledWith("doc-pdf");
  });
});
