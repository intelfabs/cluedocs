import { useState } from "react";
import { fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  ResultsList,
  buildResultRows,
  resultRowKey,
  type ResultRow,
} from "../components/ResultsList";
import { EvidencePane, type SelectedHit } from "../components/EvidencePane";
import { projectExcerptGroups } from "../excerptGroups";
import { RESULTS_VIEW_STORAGE_KEY } from "../resultsView";
import type {
  BlockPreview,
  DocumentHitGroup,
  DocumentSummary,
  Occurrence,
  StageResult,
} from "../types";
import {
  makeDocument,
  makeDocumentGroup,
  makeLocation,
  makeOccurrence,
  makeStageResult,
} from "./resultFixtures";

const originalClientHeight = Object.getOwnPropertyDescriptor(
  HTMLElement.prototype,
  "clientHeight",
);
const originalClientWidth = Object.getOwnPropertyDescriptor(
  HTMLElement.prototype,
  "clientWidth",
);
const originalOffsetHeight = Object.getOwnPropertyDescriptor(
  HTMLElement.prototype,
  "offsetHeight",
);

let testViewportHeight = 4000;

beforeEach(() => {
  window.localStorage.clear();
  testViewportHeight = 4000;
  Object.defineProperty(HTMLElement.prototype, "clientHeight", {
    configurable: true,
    get(this: HTMLElement) {
      return this.classList?.contains("results-scroll") ? testViewportHeight : 0;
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
      const excerpt = this.querySelector(".excerpt-card");
      if (excerpt) {
        const textLength = excerpt.querySelector(".excerpt-text")?.textContent?.length ?? 0;
        const lines = Math.max(1, Math.ceil(textLength / 84));
        const sourceCount = excerpt.querySelectorAll(".excerpt-source").length;
        return 34 + lines * 24 + 34 + sourceCount * 23;
      }
      if (this.querySelector(".doc-group")) return 50;
      if (this.querySelector(".location-card")) return 110;
      return 0;
    },
  });
});

afterEach(() => {
  vi.restoreAllMocks();
  for (const [name, descriptor] of [
    ["clientHeight", originalClientHeight],
    ["clientWidth", originalClientWidth],
    ["offsetHeight", originalOffsetHeight],
  ] as const) {
    if (descriptor) Object.defineProperty(HTMLElement.prototype, name, descriptor);
    else delete (HTMLElement.prototype as unknown as Record<string, unknown>)[name];
  }
});

interface RenderOverrides {
  selectedHit?: SelectedHit | null;
  onSelectHit?: (hit: SelectedHit) => void;
  documentFilter?: DocumentHitGroup | null;
  onClearDocumentFilter?: () => void;
}

function resultsProps(result: StageResult, overrides: RenderOverrides = {}) {
  return {
    result,
    stages: [],
    selectedHit: null,
    onSelectHit: vi.fn(),
    onEditStep: vi.fn(),
    onSearchEntireLibrary: vi.fn(),
    globalSearchBusy: false,
    controlsDisabled: false,
    documentFilter: null,
    onClearDocumentFilter: vi.fn(),
    ...overrides,
  };
}

function duplicateFixture(sourceCount = 4) {
  const preferredNames = [
    "SS_UTP14_P1_RP_SE.docx",
    "SS_UTP14_P1_RP_TE.docx",
    "SS_UTP14_P1_RP_TE.pdf",
    "UTP14 Reading.pdf",
  ];
  const documents = Array.from({ length: sourceCount }, (_, index) => {
    const displayName = preferredNames[index] ?? `supporting-source-${index + 1}.docx`;
    const format = displayName.endsWith(".pdf") ? "pdf" : "docx";
    return makeDocument(`doc-${index + 1}`, displayName, {
      format,
      extension: format,
      pageCount: format === "pdf" ? 3 : null,
      relativePath: `briefings/internal/${displayName}`,
    });
  });
  const groups = documents.map((document, index) =>
    makeDocumentGroup(document, [
      makeLocation(
        500 + index,
        [
          makeOccurrence({
            excerptKey: 77,
            rawStart: index * 40,
            rawEnd: index * 40 + 9,
            matchedText: "empirical",
            contextBefore: "…we design experiments to find ",
            contextAfter: " answers. Human happiness is a major field of study…",
          }),
        ],
        { locatorLabel: `Paragraph ${38 + index}` },
      ),
    ]),
  );
  const result = makeStageResult(groups, {
    query: "empirical",
    scopeDocumentCount: Math.max(sourceCount, 8),
    removedDocumentCount: Math.max(0, sourceCount - sourceCount),
    matchedDocumentCount: sourceCount,
    matchedLocationCount: sourceCount,
    totalOccurrences: sourceCount,
  });
  return { documents, groups, result };
}

function selectionFixture() {
  const alpha = makeDocument("doc-a", "alpha-report.docx");
  const beta = makeDocument("doc-b", "beta-brief.pdf", {
    format: "pdf",
    extension: "pdf",
    pageCount: 3,
  });
  const alphaFirst = makeOccurrence({
    excerptKey: 10,
    rawStart: 0,
    rawEnd: 6,
    indexAtLocation: 1,
    indexInDocument: 1,
  });
  const alphaOtherExcerpt = makeOccurrence({
    excerptKey: 20,
    rawStart: 20,
    rawEnd: 26,
    indexAtLocation: 2,
    indexInDocument: 2,
    contextBefore: "A different surrounding sentence invites ",
    contextAfter: " a second look.",
  });
  const alphaRepeated = makeOccurrence({
    excerptKey: 10,
    rawStart: 40,
    rawEnd: 46,
    indexAtLocation: 3,
    indexInDocument: 3,
  });
  const alphaLocation = makeLocation(101, [alphaFirst, alphaOtherExcerpt, alphaRepeated], {
    locator: { kind: "docx_paragraph", paragraph: 38 },
    locatorLabel: "Paragraph 38",
    heading: "Findings",
  });
  const betaOccurrence = makeOccurrence({
    excerptKey: 10,
    rawStart: 12,
    rawEnd: 18,
    indexAtLocation: 1,
    indexInDocument: 1,
  });
  const betaLocation = makeLocation(202, [betaOccurrence], {
    locator: { kind: "pdf_page", page: 2 },
    locatorLabel: "Page 2",
    heading: null,
  });
  const groups = [
    makeDocumentGroup(alpha, [alphaLocation]),
    makeDocumentGroup(beta, [betaLocation]),
  ];
  const result = makeStageResult(groups, { query: "invite", stageId: "stage-selection" });
  return {
    alpha,
    beta,
    alphaLocation,
    betaLocation,
    alphaFirst,
    alphaOtherExcerpt,
    alphaRepeated,
    betaOccurrence,
    result,
  };
}

function SelectionHarness({
  result,
  onSelect,
}: {
  result: StageResult;
  onSelect: (hit: SelectedHit) => void;
}) {
  const [hit, setHit] = useState<SelectedHit | null>(null);
  const props = resultsProps(result, {
    selectedHit: hit,
    onSelectHit: (next) => {
      onSelect(next);
      setHit(next);
    },
  });
  return <ResultsList {...props} />;
}

function selectedHitFor(
  document: DocumentSummary,
  location: DocumentHitGroup["locations"][number],
  occurrence: Occurrence,
  result: StageResult,
): SelectedHit {
  return {
    blockId: location.blockId,
    document,
    locator: location.locator,
    locatorLabel: location.locatorLabel,
    heading: location.heading,
    occurrences: location.occurrences,
    focusStart: occurrence.rawStart,
    focusEnd: occurrence.rawEnd,
    stageId: result.stageId,
    query: result.query,
    mode: result.mode,
    matchCase: result.matchCase,
  };
}

describe("ResultsList grouped excerpts", () => {
  it("uses the grouped layout by default for a single hit and never writes on read", () => {
    const document = makeDocument("solo", "solo-notes.txt", {
      format: "txt",
      extension: "txt",
    });
    const occurrence = makeOccurrence({
      excerptKey: 12,
      matchedText: "evidence",
      contextBefore: "One ",
      contextAfter: " is enough.",
    });
    const group = makeDocumentGroup(document, [
      makeLocation(1, [occurrence], {
        locator: { kind: "text_lines", start_line: 3, end_line: 3 },
        locatorLabel: "Line 3",
      }),
    ]);
    const result = makeStageResult([group]);

    render(<ResultsList {...resultsProps(result)} />);

    expect(
      screen.getByText("Grouped excerpts", { selector: ".results-toolbar-label" }),
    ).toBeInTheDocument();
    expect(screen.getByText("Select a passage to preview evidence")).toBeInTheDocument();
    const toggle = screen.getByRole("button", { name: "By document" });
    expect(toggle).toHaveAttribute("aria-pressed", "false");
    expect(screen.queryByRole("button", { name: "Expand all" })).toBeNull();
    expect(screen.queryByRole("button", { name: "Collapse all" })).toBeNull();
    expect(screen.queryByTestId("result-document")).toBeNull();

    const card = screen.getByTestId("result-excerpt");
    expect(within(card).getByText("Found in 1 document")).toBeInTheDocument();
    expect(within(card).getByText("Sources (1)")).toBeInTheDocument();
    expect(card.querySelectorAll("mark")).toHaveLength(1);
    expect(card.querySelector("mark")).toHaveTextContent("evidence");
    const sources = within(card).getAllByTestId("result-excerpt-source");
    expect(sources).toHaveLength(1);
    expect(sources[0].textContent?.replace(/\s+/g, " ").trim()).toBe("TXT solo-notes · Line 3");
    const badge = sources[0].querySelector(".excerpt-source-format");
    expect(badge).toHaveTextContent("TXT");
    expect(badge).toHaveClass("tree-doc-format", "format-txt");
    const name = sources[0].querySelector(".excerpt-source-name");
    expect(name?.textContent).toBe("solo-notes");
    expect(name).toHaveAttribute("title", "solo-notes.txt");
    expect(sources[0].textContent).not.toContain(".txt");
    expect(sources[0]).toHaveAttribute("data-locator-label", "Line 3");
    expect(window.localStorage.getItem(RESULTS_VIEW_STORAGE_KEY)).toBeNull();
  });

  it("shows one excerpt card with every source row and only supporting counts", () => {
    const { documents, result } = duplicateFixture(4);
    render(<ResultsList {...resultsProps(result)} />);

    expect(screen.getAllByTestId("result-excerpt")).toHaveLength(1);
    expect(screen.queryAllByTestId("result-document")).toHaveLength(0);
    expect(screen.getByText("4 documents · 4 matches on 4 locations")).toBeInTheDocument();

    const card = screen.getByTestId("result-excerpt");
    expect(card).toHaveAttribute("data-excerpt-key", "77");
    expect(card.querySelectorAll("mark")).toHaveLength(1);
    expect(card.querySelector(".snippet-text.excerpt-text")?.textContent).toBe(
      "…we design experiments to find empirical answers. Human happiness is a major field of study…",
    );
    expect(within(card).getByText("Found in 4 documents")).toBeInTheDocument();
    expect(within(card).getByText("Sources (4)")).toBeInTheDocument();

    const sources = within(card).getAllByTestId("result-excerpt-source");
    expect(sources).toHaveLength(4);
    expect(
      sources.map((source) => source.textContent?.replace(/\s+/g, " ").trim()),
    ).toEqual(
      [
        "DOCX SS_UTP14_P1_RP_SE · Paragraph 38",
        "DOCX SS_UTP14_P1_RP_TE · Paragraph 39",
        "PDF SS_UTP14_P1_RP_TE · Paragraph 40",
        "PDF UTP14 Reading · Paragraph 41",
      ],
    );
    const expectedBadges = ["DOCX", "DOCX", "PDF", "PDF"];
    const expectedStems = [
      "SS_UTP14_P1_RP_SE",
      "SS_UTP14_P1_RP_TE",
      "SS_UTP14_P1_RP_TE",
      "UTP14 Reading",
    ];
    for (const [index, source] of sources.entries()) {
      expect(source).toHaveAttribute("data-document-name", documents[index].displayName);
      expect(source).toHaveAttribute("data-locator-label", `Paragraph ${38 + index}`);
      const badge = source.querySelector(".excerpt-source-format");
      expect(badge?.textContent).toBe(expectedBadges[index]);
      expect(badge).toHaveClass(
        "tree-doc-format",
        `format-${documents[index].format}`,
      );
      const name = source.querySelector(".excerpt-source-name");
      expect(name?.textContent).toBe(expectedStems[index]);
      expect(name).toHaveAttribute("title", documents[index].displayName);
      expect(source.textContent).not.toMatch(/\.(docx|pdf|txt|md)\b/i);
    }

    // Grouped rows are a colored tree-style format label, stem, and locator,
    // never repeated document metadata.
    const groupedText = card.textContent ?? "";
    expect(groupedText).not.toContain("briefings/internal");
    expect(groupedText).not.toContain("Modified");
    expect(groupedText).not.toContain("Searchable");
    expect(groupedText).not.toContain("4 KB");
    expect(card.querySelectorAll(".excerpt-source-format")).toHaveLength(4);
    expect(card.querySelectorAll(".excerpt-source-format.format-docx")).toHaveLength(2);
    expect(card.querySelectorAll(".excerpt-source-format.format-pdf")).toHaveLength(2);
    expect(card.querySelector(".format-badge")).toBeNull();
    expect(card.querySelector(".doc-group-path")).toBeNull();
    expect(card.querySelector(".snippet-number")).toBeNull();
  });

  it("distinguishes same-stem PDF and DOCX sources with tree-style format labels", () => {
    const pdf = makeDocument("report-pdf", "TermPaper60_Paper3_DF_TE.pdf", {
      format: "pdf",
      extension: "pdf",
    });
    const docx = makeDocument("report-docx", "TermPaper60_Paper3_DF_TE.docx", {
      format: "docx",
      extension: "docx",
    });
    const pdfOccurrence = makeOccurrence({ excerptKey: 77 });
    const docxOccurrence = makeOccurrence({ excerptKey: 77 });
    const result = makeStageResult([
      makeDocumentGroup(pdf, [
        makeLocation(1, [pdfOccurrence], {
          locator: { kind: "pdf_page", page: 2 },
          locatorLabel: "PDF p.2",
        }),
      ]),
      makeDocumentGroup(docx, [
        makeLocation(2, [docxOccurrence], {
          locator: { kind: "docx_table_cell", table: 3, row: 2, cell: 1 },
          locatorLabel: "DOCX table 3, row 2, cell 1",
        }),
      ]),
    ]);

    render(<ResultsList {...resultsProps(result)} />);
    const sources = within(screen.getByTestId("result-excerpt")).getAllByTestId(
      "result-excerpt-source",
    );
    expect(sources).toHaveLength(2);

    const badges = sources.map((source) => source.querySelector(".excerpt-source-format"));
    expect(badges.map((badge) => badge?.textContent)).toEqual(["PDF", "DOCX"]);
    expect(badges[0]).toHaveClass("tree-doc-format", "format-pdf");
    expect(badges[1]).toHaveClass("tree-doc-format", "format-docx");

    const names = sources.map((source) => source.querySelector(".excerpt-source-name"));
    expect(names.map((name) => name?.textContent)).toEqual([
      "TermPaper60_Paper3_DF_TE",
      "TermPaper60_Paper3_DF_TE",
    ]);
    expect(names[0]).toHaveAttribute("title", "TermPaper60_Paper3_DF_TE.pdf");
    expect(names[1]).toHaveAttribute("title", "TermPaper60_Paper3_DF_TE.docx");

    expect(
      sources.map((source) => source.textContent?.replace(/\s+/g, " ").trim()),
    ).toEqual([
      "PDF TermPaper60_Paper3_DF_TE · PDF p.2",
      "DOCX TermPaper60_Paper3_DF_TE · DOCX table 3, row 2, cell 1",
    ]);
    expect(sources[0].textContent).not.toContain(".pdf");
    expect(sources[1].textContent).not.toContain(".docx");
  });

  it("builds exact SelectedHit objects and keys selection by block id and focused range", () => {
    const fixture = selectionFixture();
    const { result, alphaLocation, betaLocation } = fixture;
    const onSelect = vi.fn();
    render(<SelectionHarness result={result} onSelect={onSelect} />);

    const cards = screen.getAllByTestId("result-excerpt");
    expect(cards).toHaveLength(2);
    expect(cards.map((card) => card.getAttribute("data-excerpt-key"))).toEqual(["10", "20"]);
    // The repeated key-10 occurrence at the same location is coalesced into
    // one source row, while the second key at that location has its own card.
    expect(within(cards[0]).getAllByTestId("result-excerpt-source")).toHaveLength(2);
    expect(within(cards[1]).getAllByTestId("result-excerpt-source")).toHaveLength(1);

    const firstCardSources = () => within(cards[0]).getAllByTestId("result-excerpt-source");
    const secondCardSources = () => within(cards[1]).getAllByTestId("result-excerpt-source");

    // A duplicate source in another document targets its own block and occurrence.
    fireEvent.click(
      within(cards[0]).getByRole("button", { name: "PDF beta-brief Page 2" }),
    );
    expect(onSelect).toHaveBeenLastCalledWith(
      selectedHitFor(fixture.beta, betaLocation, fixture.betaOccurrence, result),
    );
    const betaHit = onSelect.mock.calls.at(-1)![0] as SelectedHit;
    expect(betaHit.occurrences).toBe(betaLocation.occurrences);
    expect(cards[0]).toHaveClass("is-selected");
    expect(cards[1]).not.toHaveClass("is-selected");
    expect(firstCardSources()[0]).not.toHaveClass("is-selected");
    expect(firstCardSources()[1]).toHaveClass("is-selected");
    expect(cards[0].querySelector(".excerpt-passage")).not.toHaveClass("is-focused");

    // The same block id in the other card targets its own key/range.
    fireEvent.click(secondCardSources()[0]);
    expect(onSelect).toHaveBeenLastCalledWith(
      selectedHitFor(fixture.alpha, alphaLocation, fixture.alphaOtherExcerpt, result),
    );
    const secondExcerptHit = onSelect.mock.calls.at(-1)![0] as SelectedHit;
    expect(secondExcerptHit.blockId).toBe(alphaLocation.blockId);
    expect(secondExcerptHit.focusStart).toBe(fixture.alphaOtherExcerpt.rawStart);
    expect(secondExcerptHit.focusEnd).toBe(fixture.alphaOtherExcerpt.rawEnd);
    expect(secondExcerptHit.occurrences).toEqual([
      fixture.alphaFirst,
      fixture.alphaOtherExcerpt,
      fixture.alphaRepeated,
    ]);
    expect(cards[1]).toHaveClass("is-selected");
    expect(cards[0]).not.toHaveClass("is-selected");
    expect(cards[0].querySelectorAll(".excerpt-source.is-selected")).toHaveLength(0);
    expect(cards[1].querySelector(".excerpt-passage")).toHaveClass("is-focused");

    // The other excerpt at that block targets the first occurrence instead.
    fireEvent.click(firstCardSources()[0]);
    expect(onSelect).toHaveBeenLastCalledWith(
      selectedHitFor(fixture.alpha, alphaLocation, fixture.alphaFirst, result),
    );
    expect(cards[0]).toHaveClass("is-selected");
    expect(cards[1]).not.toHaveClass("is-selected");
    expect(firstCardSources()[0]).toHaveClass("is-selected");
    expect(firstCardSources()[1]).not.toHaveClass("is-selected");
    expect(cards[0].querySelector(".excerpt-passage")).toHaveClass("is-focused");
    expect(cards[1].querySelector(".excerpt-passage")).not.toHaveClass("is-focused");

    // Clicking the passage itself previews the representative first source.
    fireEvent.click(cards[0].querySelector(".excerpt-passage")!);
    expect(onSelect).toHaveBeenLastCalledWith(
      selectedHitFor(fixture.alpha, alphaLocation, fixture.alphaFirst, result),
    );
  });

  it("clears selection styling when the selected hit is closed", () => {
    const fixture = selectionFixture();
    const props = resultsProps(fixture.result, {
      selectedHit: selectedHitFor(
        fixture.beta,
        fixture.betaLocation,
        fixture.betaOccurrence,
        fixture.result,
      ),
    });
    const view = render(<ResultsList {...props} />);
    expect(screen.getAllByTestId("result-excerpt")[0]).toHaveClass("is-selected");
    expect(screen.getByRole("button", { name: "PDF beta-brief Page 2" })).toHaveClass(
      "is-selected",
    );

    view.rerender(<ResultsList {...props} selectedHit={null} />);
    expect(document.querySelectorAll(".excerpt-card.is-selected")).toHaveLength(0);
    expect(document.querySelectorAll(".excerpt-source.is-selected")).toHaveLength(0);
    expect(document.querySelectorAll(".excerpt-passage.is-focused")).toHaveLength(0);
  });
});

describe("ResultsList view toggle", () => {
  it("switches models, preserves expansion independently, and restores the saved choice", () => {
    const { result } = duplicateFixture(4);
    const props = resultsProps(result);
    const view = render(<ResultsList {...props} />);
    const virtualHeight = () =>
      view.container.querySelector<HTMLElement>(".results-virtual")!.style.height;

    expect(
      screen.getByText("Grouped excerpts", { selector: ".results-toolbar-label" }),
    ).toBeInTheDocument();
    // One measured grouped card: 34px chrome + two lines + metadata + four 23px sources.
    expect(virtualHeight()).toBe("208px");
    fireEvent.click(screen.getByRole("button", { name: "By document" }));

    expect(
      screen.getByText("Matches by document", { selector: ".results-toolbar-label" }),
    ).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "By document" })).toHaveAttribute(
      "aria-pressed",
      "true",
    );
    expect(window.localStorage.getItem(RESULTS_VIEW_STORAGE_KEY)).toBe("by-document");
    expect(screen.queryByTestId("result-excerpt")).toBeNull();
    expect(screen.getByRole("button", { name: "Expand all" })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Collapse all" })).toBeInTheDocument();
    let documents = screen.getAllByTestId("result-document");
    expect(documents).toHaveLength(4);
    expect(screen.getAllByTestId("result-location")).toHaveLength(4);
    // Fresh document rows were measured in the new model (four 50px groups + four 110px locations).
    expect(virtualHeight()).toBe("640px");

    // Existing document expansion controls work and are tracked independently.
    fireEvent.click(documents[0]);
    expect(documents[0]).toHaveAttribute("aria-expanded", "false");
    expect(screen.getAllByTestId("result-location")).toHaveLength(3);

    fireEvent.click(screen.getByRole("button", { name: "By document" }));
    expect(
      screen.getByText("Grouped excerpts", { selector: ".results-toolbar-label" }),
    ).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "By document" })).toHaveAttribute(
      "aria-pressed",
      "false",
    );
    expect(window.localStorage.getItem(RESULTS_VIEW_STORAGE_KEY)).toBe("grouped");
    expect(screen.getAllByTestId("result-excerpt")).toHaveLength(1);
    expect(screen.queryByTestId("result-location")).toBeNull();
    expect(screen.queryByRole("button", { name: "Expand all" })).toBeNull();

    // Returning to document view does not reset the per-document expansion.
    fireEvent.click(screen.getByRole("button", { name: "By document" }));
    documents = screen.getAllByTestId("result-document");
    expect(documents).toHaveLength(4);
    expect(documents[0]).toHaveAttribute("aria-expanded", "false");
    expect(documents[1]).toHaveAttribute("aria-expanded", "true");
    expect(screen.getAllByTestId("result-location")).toHaveLength(3);
    expect(virtualHeight()).toBe("530px");

    fireEvent.click(screen.getByRole("button", { name: "Collapse all" }));
    expect(screen.queryByTestId("result-location")).toBeNull();
    expect(
      screen.getAllByTestId("result-document").every((item) => item.getAttribute("aria-expanded") === "false"),
    ).toBe(true);
    expect(screen.getByRole("button", { name: "By document" })).toHaveAttribute(
      "aria-pressed",
      "true",
    );

    // A fresh mount restores the explicit By document choice from storage.
    view.unmount();
    const restored = render(<ResultsList {...resultsProps(result)} />);
    expect(
      screen.getByText("Matches by document", { selector: ".results-toolbar-label" }),
    ).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "By document" })).toHaveAttribute(
      "aria-pressed",
      "true",
    );
    expect(screen.getAllByTestId("result-document")).toHaveLength(4);
    expect(screen.queryByTestId("result-excerpt")).toBeNull();

    // Toggling back persists grouped, which a further mount restores.
    fireEvent.click(screen.getByRole("button", { name: "By document" }));
    expect(window.localStorage.getItem(RESULTS_VIEW_STORAGE_KEY)).toBe("grouped");
    restored.unmount();
    render(<ResultsList {...resultsProps(result)} />);
    expect(
      screen.getByText("Grouped excerpts", { selector: ".results-toolbar-label" }),
    ).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "By document" })).toHaveAttribute(
      "aria-pressed",
      "false",
    );
    expect(screen.getAllByTestId("result-excerpt")).toHaveLength(1);
  });

  it("resets the scroll area to the top on each explicit toggle and keeps an in-memory fallback", () => {
    const { result } = duplicateFixture(4);
    const { container } = render(<ResultsList {...resultsProps(result)} />);
    const scroll = container.querySelector<HTMLElement>(".results-scroll")!;
    let scrollTop = 120;
    Object.defineProperty(scroll, "scrollTop", {
      configurable: true,
      get: () => scrollTop,
      set: (value: number) => {
        scrollTop = value;
      },
    });

    const setItem = vi.spyOn(Storage.prototype, "setItem").mockImplementation(() => {
      throw new DOMException("Storage is blocked", "SecurityError");
    });

    fireEvent.click(screen.getByRole("button", { name: "By document" }));
    expect(scrollTop).toBe(0);
    expect(container.querySelector<HTMLElement>(".results-scroll")).not.toBe(scroll);
    expect(container.querySelector<HTMLElement>(".results-scroll")!.scrollTop).toBe(0);
    expect(
      screen.getByText("Matches by document", { selector: ".results-toolbar-label" }),
    ).toBeInTheDocument();
    expect(screen.getAllByTestId("result-document")).toHaveLength(4);

    const documentScroll = container.querySelector<HTMLElement>(".results-scroll")!;
    let documentScrollTop = 85;
    Object.defineProperty(documentScroll, "scrollTop", {
      configurable: true,
      get: () => documentScrollTop,
      set: (value: number) => {
        documentScrollTop = value;
      },
    });
    fireEvent.click(screen.getByRole("button", { name: "By document" }));
    expect(documentScrollTop).toBe(0);
    expect(container.querySelector<HTMLElement>(".results-scroll")).not.toBe(documentScroll);
    expect(container.querySelector<HTMLElement>(".results-scroll")!.scrollTop).toBe(0);
    expect(
      screen.getByText("Grouped excerpts", { selector: ".results-toolbar-label" }),
    ).toBeInTheDocument();
    expect(screen.getAllByTestId("result-excerpt")).toHaveLength(1);
    expect(setItem).toHaveBeenCalledTimes(2);
    expect(window.localStorage.getItem(RESULTS_VIEW_STORAGE_KEY)).toBeNull();
  });
});

describe("ResultsList document filtering", () => {
  it("projects only the filtered document first and restores all groups when cleared", () => {
    const { documents, groups, result } = duplicateFixture(4);
    const onClearDocumentFilter = vi.fn();
    const base = resultsProps(result);
    const view = render(
      <ResultsList
        {...base}
        documentFilter={groups[1]}
        onClearDocumentFilter={onClearDocumentFilter}
      />,
    );

    expect(
      screen.getByText("Grouped excerpts", { selector: ".results-toolbar-label" }),
    ).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "By document" })).toHaveAttribute(
      "aria-pressed",
      "false",
    );
    // Raw headline totals remain those of the complete search.
    expect(screen.getByText("4 documents · 4 matches on 4 locations")).toBeInTheDocument();

    let card = screen.getByTestId("result-excerpt");
    expect(within(card).getByText("Found in 1 document")).toBeInTheDocument();
    expect(within(card).getByText("Sources (1)")).toBeInTheDocument();
    let sources = within(card).getAllByTestId("result-excerpt-source");
    expect(sources).toHaveLength(1);
    expect(sources[0].textContent?.replace(/\s+/g, " ").trim()).toBe(
      "DOCX SS_UTP14_P1_RP_TE · Paragraph 39",
    );
    expect(sources[0].querySelector(".excerpt-source-format")).toHaveTextContent("DOCX");
    expect(sources[0]).toHaveAttribute("data-document-name", documents[1].displayName);
    expect(card.textContent).not.toContain("Paragraph 38");
    expect(card.textContent).not.toContain("Paragraph 40");
    expect(card.textContent).not.toContain("UTP14 Reading");
    expect(card.textContent).not.toMatch(/\.(docx|pdf)\b/i);
    expect(window.localStorage.getItem(RESULTS_VIEW_STORAGE_KEY)).toBeNull();

    fireEvent.click(screen.getByRole("button", { name: "Show all results for this search" }));
    expect(onClearDocumentFilter).toHaveBeenCalledTimes(1);

    view.rerender(<ResultsList {...base} />);
    card = screen.getByTestId("result-excerpt");
    expect(within(card).getByText("Found in 4 documents")).toBeInTheDocument();
    expect(within(card).getByText("Sources (4)")).toBeInTheDocument();
    expect(within(card).getAllByTestId("result-excerpt-source")).toHaveLength(4);
  });

  it("keeps By document preference and titles while the filter changes", () => {
    const { documents, groups, result } = duplicateFixture(4);
    const onClearDocumentFilter = vi.fn();
    const base = resultsProps(result);
    const view = render(
      <ResultsList
        {...base}
        documentFilter={groups[1]}
        onClearDocumentFilter={onClearDocumentFilter}
      />,
    );

    fireEvent.click(screen.getByRole("button", { name: "By document" }));
    expect(window.localStorage.getItem(RESULTS_VIEW_STORAGE_KEY)).toBe("by-document");
    expect(
      screen.getByText("Matches in this document", { selector: ".results-toolbar-label" }),
    ).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "By document" })).toHaveAttribute(
      "aria-pressed",
      "true",
    );
    expect(screen.getByText("4 documents · 4 matches on 4 locations")).toBeInTheDocument();
    let renderedDocuments = screen.getAllByTestId("result-document");
    expect(renderedDocuments).toHaveLength(1);
    expect(renderedDocuments[0]).toHaveAttribute("data-document-name", documents[1].displayName);
    expect(screen.getAllByTestId("result-location")).toHaveLength(1);

    // Simulate the App clearing the filter while the same ResultsList stays mounted.
    view.rerender(<ResultsList {...base} />);
    expect(
      screen.getByText("Matches by document", { selector: ".results-toolbar-label" }),
    ).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "By document" })).toHaveAttribute(
      "aria-pressed",
      "true",
    );
    expect(window.localStorage.getItem(RESULTS_VIEW_STORAGE_KEY)).toBe("by-document");
    renderedDocuments = screen.getAllByTestId("result-document");
    expect(renderedDocuments).toHaveLength(4);
    expect(screen.getAllByTestId("result-location")).toHaveLength(4);
    expect(screen.queryByTestId("result-excerpt")).toBeNull();

    // Grouped view under a filter also leaves the preference untouched.
    fireEvent.click(screen.getByRole("button", { name: "By document" }));
    expect(window.localStorage.getItem(RESULTS_VIEW_STORAGE_KEY)).toBe("grouped");
    view.rerender(<ResultsList {...base} documentFilter={groups[0]} />);
    expect(
      screen.getByText("Grouped excerpts", { selector: ".results-toolbar-label" }),
    ).toBeInTheDocument();
    expect(screen.getByTestId("result-excerpt")).toHaveTextContent("Found in 1 document");
    expect(window.localStorage.getItem(RESULTS_VIEW_STORAGE_KEY)).toBe("grouped");
  });
});

describe("result row models", () => {
  it("builds unique stable keys for grouped and expanded document rows without collisions", () => {
    const { result } = duplicateFixture(4);
    const excerpts = projectExcerptGroups(result.groups);
    const groupedRows = buildResultRows("grouped", result.groups, excerpts, new Set([0, 1]));
    expect(groupedRows.map((row) => row.type)).toEqual(["excerpt"]);
    const groupedKeys = groupedRows.map(resultRowKey);
    expect(groupedKeys).toEqual(["excerpt-77"]);

    const collapsedDocumentRows = buildResultRows("by-document", result.groups, excerpts, new Set());
    expect(collapsedDocumentRows.map((row) => row.type)).toEqual([
      "group",
      "group",
      "group",
      "group",
    ]);
    expect(collapsedDocumentRows.map(resultRowKey)).toEqual([
      "group-doc-1",
      "group-doc-2",
      "group-doc-3",
      "group-doc-4",
    ]);

    const mixedDocumentRows = buildResultRows(
      "by-document",
      result.groups,
      excerpts,
      new Set([0, 2]),
    );
    expect(mixedDocumentRows.map((row) => row.type)).toEqual([
      "group",
      "location",
      "group",
      "group",
      "location",
      "group",
    ]);
    const documentKeys = mixedDocumentRows.map(resultRowKey);
    expect(documentKeys).toEqual([
      "group-doc-1",
      "location-500",
      "group-doc-2",
      "group-doc-3",
      "location-502",
      "group-doc-4",
    ]);
    expect(new Set(documentKeys).size).toBe(documentKeys.length);

    // Even a raw row whose id resembles a prefixed excerpt key cannot collide.
    const collisionFixture = makeDocument("doc-x", "x.docx");
    const collisionResult = makeDocumentGroup(collisionFixture, [
      makeLocation(1, [makeOccurrence({ excerptKey: 0 })]),
    ]);
    const collisionExcerpts = projectExcerptGroups([collisionResult]);
    const collisionRows: ResultRow[] = [
      ...buildResultRows("by-document", [collisionResult], collisionExcerpts, new Set([0])),
      ...buildResultRows("grouped", [collisionResult], collisionExcerpts, new Set()),
    ];
    const allKeys = collisionRows.map(resultRowKey);
    expect(allKeys).toEqual(["group-doc-x", "location-1", "excerpt-0"]);
    expect(new Set(allKeys).size).toBe(allKeys.length);
  });
});

describe("EvidencePane UTF-8 contract characterization", () => {
  function evidenceFixture(rawText: string, rawStart: number, rawEnd: number) {
    const document = makeDocument("utf8-doc", "utf8-notes.txt", {
      format: "txt",
      extension: "txt",
      relativePath: "archive/utf8-notes.txt",
    });
    const occurrence = makeOccurrence({
      excerptKey: 1,
      rawStart,
      rawEnd,
      normalizedStart: rawStart,
      normalizedEnd: rawEnd,
      matchedText: "hit",
      contextBefore: "",
      contextAfter: "",
    });
    const locator = { kind: "text_lines" as const, start_line: 1, end_line: 1 };
    const hit: SelectedHit = {
      blockId: 88,
      document,
      locator,
      locatorLabel: "Line 1",
      heading: null,
      occurrences: [occurrence],
      focusStart: rawStart,
      focusEnd: rawEnd,
      stageId: "stage-utf8",
      query: "hit",
      mode: "exact",
      matchCase: false,
    };
    const preview: BlockPreview = {
      blockId: 88,
      documentId: document.id,
      ordinal: 1,
      locator,
      locatorLabel: "Line 1",
      heading: null,
      rawText,
      document,
    };
    return { hit, preview };
  }

  function withScrollIntoView(run: () => void) {
    const previous = HTMLElement.prototype.scrollIntoView;
    const stub = vi.fn();
    HTMLElement.prototype.scrollIntoView = stub;
    try {
      run();
    } finally {
      if (previous) HTMLElement.prototype.scrollIntoView = previous;
      else delete (HTMLElement.prototype as unknown as Record<string, unknown>).scrollIntoView;
    }
  }

  it("documents that Rust byte offsets can be dropped when they exceed JavaScript length", () => {
    withScrollIntoView(() => {
      // Rust emits "hit" at UTF-8 byte range [3, 6) in "é hit": "é" is two
      // bytes, the space is byte 2, and h/i/t are bytes 3..6. JavaScript sees
      // only five UTF-16 units, so the existing end <= raw.length filter drops
      // the highlight even though the full raw text remains visible.
      const raw = "é hit";
      expect(Array.from(raw).length).toBe(5);
      expect(new TextEncoder().encode(raw).length).toBe(6);
      expect(new TextEncoder().encode(raw).slice(3, 6)).toEqual(
        new TextEncoder().encode("hit"),
      );
      const { hit, preview } = evidenceFixture(raw, 3, 6);
      const { container } = render(
        <EvidencePane
          hit={hit}
          preview={preview}
          loading={false}
          error={null}
          onClose={vi.fn()}
          onRetry={vi.fn()}
          onOpenOriginal={vi.fn()}
          onOpenPdfPage={vi.fn()}
          onCopyCitation={vi.fn()}
        />,
      );
      const evidenceText = container.querySelector(".evidence-text")!;
      expect(evidenceText.textContent).toBe(raw);
      expect(evidenceText.querySelectorAll("mark")).toHaveLength(0);
      expect(evidenceText.querySelector(".focus-mark")).toBeNull();
      expect(evidenceText.querySelectorAll("span")).toHaveLength(1);
    });
  });

  it("documents wrong-substring highlighting when a byte range fits the UTF-16 length check", () => {
    withScrollIntoView(() => {
      // In "é hit x" the Rust [3, 6) range still names raw bytes h/i/t, but
      // JavaScript's length is seven, so the range passes validation and
      // slices UTF-16 code units [3, 6), which are "it " (not "hit").
      const raw = "é hit x";
      expect(raw.slice(3, 6)).toBe("it ");
      expect(new TextEncoder().encode(raw).slice(3, 6)).toEqual(
        new TextEncoder().encode("hit"),
      );
      const { hit, preview } = evidenceFixture(raw, 3, 6);
      const { container } = render(
        <EvidencePane
          hit={hit}
          preview={preview}
          loading={false}
          error={null}
          onClose={vi.fn()}
          onRetry={vi.fn()}
          onOpenOriginal={vi.fn()}
          onOpenPdfPage={vi.fn()}
          onCopyCitation={vi.fn()}
        />,
      );
      const evidenceText = container.querySelector(".evidence-text")!;
      expect(evidenceText.textContent).toBe(raw);
      const mark = evidenceText.querySelector("mark.focus-mark");
      expect(mark).not.toBeNull();
      expect(mark?.textContent).toBe("it ");
      expect(mark).not.toHaveTextContent("hit");
      expect(Array.from(evidenceText.children).map((part) => part.textContent)).toEqual([
        "é h",
        "it ",
        "x",
      ]);
    });
  });
});
