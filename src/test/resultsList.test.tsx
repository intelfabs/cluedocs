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
  LocationHitGroup,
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

const ROW_GAP = 10;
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

/**
 * Deterministic stand-in for layout: mirrors the new card structure and
 * includes the trailing virtual-row gap (10px, carried as bottom padding on
 * every row that is not joined to a following segment of the same card).
 */
function measuredHeightOf(row: HTMLElement): number {
  const gap = row.classList.contains("is-joined") ? 0 : ROW_GAP;
  const excerpt = row.querySelector(".excerpt-card");
  if (excerpt) {
    const textLength = excerpt.querySelector(".excerpt-text")?.textContent?.length ?? 0;
    const lines = Math.max(1, Math.ceil(textLength / 84));
    const heading = excerpt.querySelector(".excerpt-heading") ? 18 : 0;
    const fileRows = excerpt.querySelectorAll(".result-file-row").length;
    const locatorControls = excerpt.querySelectorAll(
      ".result-locator, .result-occurrence",
    ).length;
    return gap + 20 + heading + lines * 24 + fileRows * 44 + locatorControls * 24;
  }
  if (row.querySelector(".doc-group")) return gap + 56;
  if (row.querySelector(".location-card")) return gap + 110;
  return 0;
}

/** Mirrors measuredHeightOf for a grouped card with one occurrence per document. */
function groupedCardHeight(documentCount: number, lines = 2): number {
  const heading = documentCount > 1 ? 18 : 0;
  return (
    ROW_GAP + 20 + heading + lines * 24 + documentCount * 44 + documentCount * 24
  );
}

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
      return measuredHeightOf(this);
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
  libraryNames?: Record<string, string>;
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

/** One document with two locations and a repeated occurrence at the first one. */
function oneDocumentMultiLocationFixture() {
  const document = makeDocument("doc-notes", "field-notes.md", {
    format: "md",
    extension: "md",
    relativePath: "notebooks/2026/field-notes.md",
  });
  const first = makeOccurrence({
    excerptKey: 31,
    rawStart: 0,
    rawEnd: 6,
    indexAtLocation: 1,
    indexInDocument: 1,
    contextBefore: "First notebook invites ",
    contextAfter: " a closer reading.",
  });
  const repeat = makeOccurrence({
    excerptKey: 31,
    rawStart: 30,
    rawEnd: 36,
    indexAtLocation: 2,
    indexInDocument: 2,
    contextBefore: "First notebook invites ",
    contextAfter: " a closer reading.",
  });
  const secondLocationHit = makeOccurrence({
    excerptKey: 31,
    rawStart: 60,
    rawEnd: 66,
    indexAtLocation: 1,
    indexInDocument: 3,
    contextBefore: "First notebook invites ",
    contextAfter: " a closer reading.",
  });
  const firstLocation = makeLocation(601, [first, repeat], {
    locator: { kind: "text_lines", start_line: 3, end_line: 3 },
    locatorLabel: "Line 3",
    heading: "Opening notes",
  });
  const secondLocation = makeLocation(602, [secondLocationHit], {
    locator: { kind: "text_lines", start_line: 9, end_line: 9 },
    locatorLabel: "Line 9",
    heading: null,
  });
  const groups = [makeDocumentGroup(document, [firstLocation, secondLocation])];
  const result = makeStageResult(groups, {
    query: "invite",
    stageId: "stage-one-document",
    scopeKind: "documents",
    scopeDocumentCount: 1,
    removedDocumentCount: 0,
  });
  return { document, firstLocation, secondLocation, first, repeat, secondLocationHit, result };
}

/**
 * The overlap acceptance shape: 3 distinct documents, 4 locations. Alpha owns
 * two locations (one with a repeated occurrence), beta and gamma one each.
 */
function sharedPassageFixture() {
  const alpha = makeDocument("doc-alpha", "alpha dossier.docx", {
    format: "docx",
    extension: "docx",
    relativePath: "briefings/alpha dossier.docx",
  });
  const beta = makeDocument("doc-beta", "beta dossier.pdf", {
    format: "pdf",
    extension: "pdf",
    relativePath: "briefings/beta dossier.pdf",
  });
  const gamma = makeDocument("doc-gamma", "gamma dossier.txt", {
    format: "txt",
    extension: "txt",
    relativePath: "briefings/gamma dossier.txt",
  });
  const alphaFirst = makeOccurrence({
    excerptKey: 55,
    rawStart: 0,
    rawEnd: 6,
    indexAtLocation: 1,
    indexInDocument: 1,
  });
  const alphaRepeat = makeOccurrence({
    excerptKey: 55,
    rawStart: 20,
    rawEnd: 26,
    indexAtLocation: 2,
    indexInDocument: 2,
  });
  const alphaSecondLocation = makeOccurrence({
    excerptKey: 55,
    rawStart: 40,
    rawEnd: 46,
    indexAtLocation: 1,
    indexInDocument: 3,
  });
  const betaOccurrence = makeOccurrence({
    excerptKey: 55,
    rawStart: 8,
    rawEnd: 14,
    indexAtLocation: 1,
    indexInDocument: 1,
  });
  const gammaOccurrence = makeOccurrence({
    excerptKey: 55,
    rawStart: 15,
    rawEnd: 21,
    indexAtLocation: 1,
    indexInDocument: 1,
  });
  const alphaLocationOne = makeLocation(701, [alphaFirst, alphaRepeat], {
    locatorLabel: "Paragraph 1",
  });
  const alphaLocationTwo = makeLocation(702, [alphaSecondLocation], {
    locatorLabel: "Paragraph 4",
  });
  const betaLocation = makeLocation(703, [betaOccurrence], {
    locator: { kind: "pdf_page", page: 2 },
    locatorLabel: "Page 2",
  });
  const gammaLocation = makeLocation(704, [gammaOccurrence], {
    locator: { kind: "text_lines", start_line: 5, end_line: 5 },
    locatorLabel: "Line 5",
  });
  const groups = [
    makeDocumentGroup(alpha, [alphaLocationOne, alphaLocationTwo]),
    makeDocumentGroup(beta, [betaLocation]),
    makeDocumentGroup(gamma, [gammaLocation]),
  ];
  const result = makeStageResult(groups, {
    query: "invite",
    stageId: "stage-shared-passage",
    scopeDocumentCount: 3,
    removedDocumentCount: 0,
  });
  return {
    alpha,
    beta,
    gamma,
    alphaLocationOne,
    alphaLocationTwo,
    betaLocation,
    gammaLocation,
    alphaFirst,
    alphaRepeat,
    alphaSecondLocation,
    betaOccurrence,
    gammaOccurrence,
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
  location: LocationHitGroup,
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

function normalizedText(element: HTMLElement): string {
  return (element.textContent ?? "").replace(/\s+/g, " ").trim();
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
    const viewGroup = screen.getByRole("group", { name: "Result view" });
    const groupedChoice = within(viewGroup).getByRole("button", { name: "Grouped excerpts" });
    const documentChoice = within(viewGroup).getByRole("button", { name: "By document" });
    expect(groupedChoice).toHaveAttribute("aria-pressed", "true");
    expect(documentChoice).toHaveAttribute("aria-pressed", "false");
    expect(screen.queryByRole("button", { name: "Expand all" })).toBeNull();
    expect(screen.queryByRole("button", { name: "Collapse all" })).toBeNull();
    expect(screen.queryByTestId("result-document")).toBeNull();

    const card = screen.getByTestId("result-excerpt");
    expect(card).toHaveAttribute("data-document-count", "1");
    expect(card).toHaveAttribute("data-card-layout", "one-document");
    // The single-document card has no document/source counters any more.
    expect(within(card).queryByText(/Found in/)).toBeNull();
    expect(within(card).queryByText(/Sources \(/)).toBeNull();
    expect(card.querySelectorAll("mark")).toHaveLength(1);
    expect(card.querySelector("mark")).toHaveTextContent("evidence");

    // File row above the passage, full display name including extension.
    const fileRow = within(card).getByTestId("result-excerpt-source");
    const passage = card.querySelector(".excerpt-passage")!;
    expect(
      fileRow.compareDocumentPosition(passage) & Node.DOCUMENT_POSITION_FOLLOWING,
    ).toBeTruthy();
    expect(fileRow.querySelector(".result-file-name")?.textContent).toBe("solo-notes.txt");
    expect(fileRow.querySelector(".result-file-folder")?.textContent).toBe("archive");
    const tile = fileRow.querySelector(".result-format-tile");
    expect(tile).toHaveTextContent("TXT");
    expect(tile).toHaveAttribute("data-format", "txt");
    // No per-file colour scheme: a single neutral tile class, no format-* class.
    expect(tile?.className).toBe("result-format-tile");
    expect(fileRow.querySelector("[class*='format-txt']")).toBeNull();
    expect(normalizedText(fileRow)).toContain("solo-notes.txt");
    expect(normalizedText(fileRow)).toContain("archive");

    const locator = within(card).getByTestId("result-locator");
    expect(locator).toHaveTextContent("Line 3");
    expect(locator).toHaveAttribute("data-locator-label", "Line 3");
    expect(within(card).queryAllByTestId("result-occurrence")).toHaveLength(0);
    expect(window.localStorage.getItem(RESULTS_VIEW_STORAGE_KEY)).toBeNull();
  });

  it("shows one multi-document card: heading, passage, one full-width file row per distinct document", () => {
    const { documents, result } = duplicateFixture(4);
    render(<ResultsList {...resultsProps(result)} />);

    expect(screen.getAllByTestId("result-excerpt")).toHaveLength(1);
    expect(screen.queryAllByTestId("result-document")).toHaveLength(0);
    expect(screen.getByText("4 documents · 4 matches on 4 locations")).toBeInTheDocument();

    const card = screen.getByTestId("result-excerpt");
    expect(card).toHaveAttribute("data-excerpt-key", "77");
    expect(card).toHaveAttribute("data-document-count", "4");
    expect(card).toHaveAttribute("data-card-layout", "many-documents");
    expect(card.querySelectorAll("mark")).toHaveLength(1);
    expect(card.querySelector(".snippet-text.excerpt-text")?.textContent).toBe(
      "…we design experiments to find empirical answers. Human happiness is a major field of study…",
    );
    // Removed presentation counters must not come back.
    expect(within(card).queryByText("Found in 4 documents")).toBeNull();
    expect(within(card).queryByText("Sources (4)")).toBeNull();

    const heading = within(card).getByTestId("result-excerpt-heading");
    expect(normalizedText(heading)).toBe("Same passage in 4 documents");
    const passage = card.querySelector(".excerpt-passage")!;
    expect(
      heading.compareDocumentPosition(passage) & Node.DOCUMENT_POSITION_FOLLOWING,
    ).toBeTruthy();

    const fileRows = within(card).getAllByTestId("result-excerpt-source");
    expect(fileRows).toHaveLength(4);
    expect(fileRows.map((row) => row.getAttribute("data-document-name"))).toEqual(
      documents.map((document) => document.displayName),
    );
    expect(fileRows[0]).toHaveClass("result-file-row", "excerpt-source");
    expect(
      passage.compareDocumentPosition(fileRows[0]) & Node.DOCUMENT_POSITION_FOLLOWING,
    ).toBeTruthy();

    const expectedTiles = ["DOCX", "DOCX", "PDF", "PDF"];
    for (const [index, row] of fileRows.entries()) {
      // Full display name including extension is real DOM text, not a title.
      expect(row.querySelector(".result-file-name")?.textContent).toBe(
        documents[index].displayName,
      );
      expect(row).toHaveTextContent(documents[index].displayName);
      expect(normalizedText(row)).toContain("briefings/internal");
      expect(row.querySelector(".result-file-folder")?.textContent).toBe("briefings/internal");
      const tile = row.querySelector(".result-format-tile");
      expect(tile).toHaveTextContent(expectedTiles[index]);
      expect(tile?.className).toBe("result-format-tile");
      expect(row).toHaveAttribute("data-locator-label", `Paragraph ${38 + index}`);
      expect(row).toHaveAttribute("data-file-row", "grouped");
    }

    // One selectable locator per document location; nothing lost or duplicated.
    const locators = within(card).getAllByTestId("result-locator");
    expect(locators.map((locator) => normalizedText(locator))).toEqual([
      "Paragraph 38",
      "Paragraph 39",
      "Paragraph 40",
      "Paragraph 41",
    ]);
    expect(within(card).queryAllByTestId("result-occurrence")).toHaveLength(0);

    // Compact card text: identity only, no legacy metadata rows or per-file colour.
    const groupedText = normalizedText(card);
    expect(groupedText).not.toContain("Modified");
    expect(groupedText).not.toContain("Searchable");
    expect(groupedText).not.toContain("4 KB");
    expect(card.querySelectorAll(".excerpt-source-format")).toHaveLength(0);
    expect(card.querySelector(".doc-group-path")).toBeNull();
    expect(card.querySelector(".snippet-number")).toBeNull();
  });

  it("distinguishes same-stem PDF and DOCX files by their full names and neutral tiles", () => {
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
    const card = screen.getByTestId("result-excerpt");
    expect(normalizedText(within(card).getByTestId("result-excerpt-heading"))).toBe(
      "Same passage in 2 documents",
    );
    const rows = within(card).getAllByTestId("result-excerpt-source");
    expect(rows).toHaveLength(2);

    const tiles = rows.map((row) => row.querySelector(".result-format-tile"));
    expect(tiles.map((tile) => tile?.textContent)).toEqual(["PDF", "DOCX"]);
    expect(tiles.every((tile) => tile?.className === "result-format-tile")).toBe(true);

    const names = rows.map((row) => row.querySelector(".result-file-name"));
    expect(names.map((name) => name?.textContent)).toEqual([
      "TermPaper60_Paper3_DF_TE.pdf",
      "TermPaper60_Paper3_DF_TE.docx",
    ]);
    const locators = within(card).getAllByTestId("result-locator");
    expect(locators.map((locator) => normalizedText(locator))).toEqual([
      "PDF p.2",
      "DOCX table 3, row 2, cell 1",
    ]);
  });

  it("keeps pass-through file rows as the source rows (four distinct documents)", () => {
    // Same fixture shape as the legacy test: four documents, four locations.
    const { documents, result } = duplicateFixture(4);
    render(<ResultsList {...resultsProps(result)} />);
    const card = screen.getByTestId("result-excerpt");
    const rows = within(card).getAllByTestId("result-excerpt-source");
    expect(rows).toHaveLength(4);
    for (const [index, row] of rows.entries()) {
      expect(row).toHaveAttribute("data-document-name", documents[index].displayName);
      expect(row).toHaveAttribute("data-locator-label", `Paragraph ${38 + index}`);
      expect(row.querySelector(".result-file-name")?.textContent).toBe(
        documents[index].displayName,
      );
    }
  });

  it("builds exact SelectedHit objects and keys selection by block id and focused range", () => {
    const fixture = selectionFixture();
    const { result, alphaLocation, betaLocation } = fixture;
    const onSelect = vi.fn();
    render(<SelectionHarness result={result} onSelect={onSelect} />);

    const cards = screen.getAllByTestId("result-excerpt");
    expect(cards).toHaveLength(2);
    expect(cards.map((card) => card.getAttribute("data-excerpt-key"))).toEqual(["10", "20"]);
    // Key 10: two documents (alpha, beta); alpha's repeated occurrence is its
    // own additional control instead of a second source row.
    expect(within(cards[0]).getAllByTestId("result-excerpt-source")).toHaveLength(2);
    expect(within(cards[0]).getAllByTestId("result-locator")).toHaveLength(2);
    expect(within(cards[0]).getAllByTestId("result-occurrence")).toHaveLength(1);
    // Key 20: one document, one locator.
    expect(within(cards[1]).getAllByTestId("result-excerpt-source")).toHaveLength(1);
    expect(within(cards[1]).getAllByTestId("result-locator")).toHaveLength(1);
    expect(within(cards[1]).queryAllByTestId("result-occurrence")).toHaveLength(0);

    const firstCardSources = () => within(cards[0]).getAllByTestId("result-excerpt-source");
    const secondCardSources = () => within(cards[1]).getAllByTestId("result-excerpt-source");

    // A file row in another document targets its own block and occurrence.
    fireEvent.click(within(cards[0]).getByRole("button", { name: /beta-brief\.pdf/ }));
    expect(onSelect).toHaveBeenLastCalledWith(
      selectedHitFor(fixture.beta, betaLocation, fixture.betaOccurrence, result),
    );
    const betaHit = onSelect.mock.calls.at(-1)![0] as SelectedHit;
    expect(betaHit.occurrences).toBe(betaLocation.occurrences);
    expect(cards[0]).toHaveClass("is-selected");
    expect(cards[1]).not.toHaveClass("is-selected");
    expect(firstCardSources()[0]).not.toHaveClass("is-selected");
    expect(firstCardSources()[1]).toHaveClass("is-selected");
    expect(firstCardSources()[1]).toHaveAttribute("aria-current", "true");
    expect(within(firstCardSources()[1]).getByText("Selected")).toBeInTheDocument();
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
    expect(cards[0].querySelector(".excerpt-passage")).toHaveAttribute("aria-current", "true");
    expect(cards[1].querySelector(".excerpt-passage")).not.toHaveClass("is-focused");

    // Clicking the passage itself previews the representative first source.
    fireEvent.click(cards[0].querySelector(".excerpt-passage")!);
    expect(onSelect).toHaveBeenLastCalledWith(
      selectedHitFor(fixture.alpha, alphaLocation, fixture.alphaFirst, result),
    );
  });

  it("keeps the repeated occurrence at a location selectable with its own exact hit", () => {
    const fixture = selectionFixture();
    const { result, alphaLocation } = fixture;
    const onSelect = vi.fn();
    render(<SelectionHarness result={result} onSelect={onSelect} />);
    const card = screen.getAllByTestId("result-excerpt")[0];

    const repeated = within(card).getByRole("button", { name: "Paragraph 38, match 3" });
    expect(repeated).toHaveAttribute("data-testid", "result-occurrence");
    expect(repeated).toHaveAttribute("data-occurrence-index", "3");
    expect(repeated).toHaveAttribute("data-block-id", String(alphaLocation.blockId));
    fireEvent.click(repeated);

    expect(onSelect).toHaveBeenLastCalledWith(
      selectedHitFor(fixture.alpha, alphaLocation, fixture.alphaRepeated, result),
    );
    const hit = onSelect.mock.calls.at(-1)![0] as SelectedHit;
    expect(hit.occurrences).toBe(alphaLocation.occurrences);
    expect(hit.focusStart).toBe(fixture.alphaRepeated.rawStart);
    expect(hit.focusEnd).toBe(fixture.alphaRepeated.rawEnd);
    // Whole card and file row become selected; the representative passage is not.
    expect(card).toHaveClass("is-selected");
    expect(card.querySelector(".excerpt-passage")).not.toHaveClass("is-focused");
    const alphaRow = within(card).getByRole("button", { name: /alpha-report\.docx/ });
    expect(alphaRow).toHaveClass("is-selected");
    expect(repeated).toHaveClass("is-focused");
    expect(repeated).toHaveAttribute("aria-current", "true");

    // The locator still opens the first occurrence at that location.
    const locator = within(card).getAllByTestId("result-locator")[0];
    expect(normalizedText(locator)).toBe("Paragraph 38");
    fireEvent.click(locator);
    expect(onSelect).toHaveBeenLastCalledWith(
      selectedHitFor(fixture.alpha, alphaLocation, fixture.alphaFirst, result),
    );
  });

  it("puts one file row above the passage and exposes every locator under one file heading", () => {
    const fixture = oneDocumentMultiLocationFixture();
    const { result, document, firstLocation, secondLocation, first, repeat, secondLocationHit } =
      fixture;
    const onSelect = vi.fn();
    render(<SelectionHarness result={result} onSelect={onSelect} />);

    const card = screen.getByTestId("result-excerpt");
    expect(card).toHaveAttribute("data-card-layout", "one-document");
    expect(card).toHaveAttribute("data-document-count", "1");
    expect(within(card).queryByTestId("result-excerpt-heading")).toBeNull();
    expect(within(card).queryByText(/Found in/)).toBeNull();
    expect(within(card).queryByText(/Sources \(/)).toBeNull();

    // Exactly one file row for the single document.
    const fileRows = within(card).getAllByTestId("result-excerpt-source");
    expect(fileRows).toHaveLength(1);
    expect(fileRows[0].querySelector(".result-file-name")?.textContent).toBe("field-notes.md");
    expect(fileRows[0].querySelector(".result-file-folder")?.textContent).toBe(
      "notebooks/2026",
    );
    const passage = card.querySelector(".excerpt-passage")!;
    expect(
      fileRows[0].compareDocumentPosition(passage) & Node.DOCUMENT_POSITION_FOLLOWING,
    ).toBeTruthy();

    // Both locations are selectable under the one file heading.
    const locators = within(card).getAllByTestId("result-locator");
    expect(locators.map((locator) => normalizedText(locator))).toEqual(["Line 3", "Line 9"]);
    const occurrences = within(card).getAllByTestId("result-occurrence");
    expect(occurrences).toHaveLength(1);
    expect(occurrences[0]).toHaveAccessibleName("Line 3, match 2");

    // File row opens the first applicable hit.
    fireEvent.click(fileRows[0]);
    expect(onSelect).toHaveBeenLastCalledWith(
      selectedHitFor(document, firstLocation, first, result),
    );
    expect(card.querySelector(".excerpt-passage")).toHaveClass("is-focused");

    // Each locator and repeated occurrence opens exactly its own hit.
    fireEvent.click(locators[1]);
    expect(onSelect).toHaveBeenLastCalledWith(
      selectedHitFor(document, secondLocation, secondLocationHit, result),
    );
    expect((onSelect.mock.calls.at(-1)![0] as SelectedHit).occurrences).toBe(
      secondLocation.occurrences,
    );
    expect(card.querySelector(".excerpt-passage")).not.toHaveClass("is-focused");
    expect(locators[1]).toHaveClass("is-selected");

    fireEvent.click(locators[0]);
    expect(onSelect).toHaveBeenLastCalledWith(
      selectedHitFor(document, firstLocation, first, result),
    );

    fireEvent.click(occurrences[0]);
    expect(onSelect).toHaveBeenLastCalledWith(
      selectedHitFor(document, firstLocation, repeat, result),
    );
    const repeatHit = onSelect.mock.calls.at(-1)![0] as SelectedHit;
    expect(repeatHit.occurrences).toBe(firstLocation.occurrences);
    expect(repeatHit.focusStart).toBe(repeat.rawStart);
    expect(repeatHit.focusEnd).toBe(repeat.rawEnd);
    expect(card).toHaveClass("is-selected");
    expect(occurrences[0]).toHaveClass("is-focused");
    expect(occurrences[0]).toHaveAttribute("aria-current", "true");
  });

  it("shows a shared passage as a heading, the passage, then 3 file rows covering 4 locations", () => {
    const fixture = sharedPassageFixture();
    const {
      result,
      alpha,
      beta,
      gamma,
      alphaLocationOne,
      alphaLocationTwo,
      betaLocation,
      gammaLocation,
      alphaFirst,
      alphaRepeat,
      alphaSecondLocation,
      betaOccurrence,
      gammaOccurrence,
    } = fixture;
    const onSelect = vi.fn();
    render(<SelectionHarness result={result} onSelect={onSelect} />);

    const cards = screen.getAllByTestId("result-excerpt");
    expect(cards).toHaveLength(1);
    const card = cards[0];
    expect(card).toHaveAttribute("data-excerpt-key", "55");
    expect(card).toHaveAttribute("data-document-count", "3");
    expect(card).toHaveAttribute("data-card-layout", "many-documents");

    const heading = within(card).getByTestId("result-excerpt-heading");
    expect(normalizedText(heading)).toBe("Same passage in 3 documents");
    const passage = card.querySelector(".excerpt-passage")!;
    expect(
      heading.compareDocumentPosition(passage) & Node.DOCUMENT_POSITION_FOLLOWING,
    ).toBeTruthy();

    // 3 distinct documents in first-appearance order, not 4 source rows.
    const fileRows = within(card).getAllByTestId("result-excerpt-source");
    expect(fileRows).toHaveLength(3);
    expect(fileRows.map((row) => row.getAttribute("data-document-name"))).toEqual([
      "alpha dossier.docx",
      "beta dossier.pdf",
      "gamma dossier.txt",
    ]);
    expect(
      passage.compareDocumentPosition(fileRows[0]) & Node.DOCUMENT_POSITION_FOLLOWING,
    ).toBeTruthy();
    for (let index = 1; index < fileRows.length; index += 1) {
      expect(
        fileRows[index - 1].compareDocumentPosition(fileRows[index]) &
          Node.DOCUMENT_POSITION_FOLLOWING,
      ).toBeTruthy();
    }
    // Full names, including extensions, are visible DOM text with folder paths.
    expect(fileRows.map((row) => row.querySelector(".result-file-name")?.textContent)).toEqual([
      "alpha dossier.docx",
      "beta dossier.pdf",
      "gamma dossier.txt",
    ]);
    expect(within(card).queryByText(/Found in/)).toBeNull();
    expect(within(card).queryByText(/Sources \(/)).toBeNull();

    // All 4 locations stay selectable and all 5 occurrences stay addressable.
    const locators = within(card).getAllByTestId("result-locator");
    expect(locators.map((locator) => normalizedText(locator))).toEqual([
      "Paragraph 1",
      "Paragraph 4",
      "Page 2",
      "Line 5",
    ]);
    const occurrences = within(card).getAllByTestId("result-occurrence");
    expect(occurrences).toHaveLength(1);
    expect(occurrences[0]).toHaveAccessibleName("Paragraph 1, match 2");
    expect(card.querySelectorAll("mark")).toHaveLength(1);

    // Each file row opens its own first applicable hit.
    fireEvent.click(fileRows[0]);
    expect(onSelect).toHaveBeenLastCalledWith(
      selectedHitFor(alpha, alphaLocationOne, alphaFirst, result),
    );
    fireEvent.click(fileRows[1]);
    expect(onSelect).toHaveBeenLastCalledWith(
      selectedHitFor(beta, betaLocation, betaOccurrence, result),
    );
    const betaHit = onSelect.mock.calls.at(-1)![0] as SelectedHit;
    expect(betaHit.occurrences).toBe(betaLocation.occurrences);
    expect(fileRows[1]).toHaveClass("is-selected");
    expect(fileRows[0]).not.toHaveClass("is-selected");
    expect(fileRows[2]).not.toHaveClass("is-selected");

    fireEvent.click(fileRows[2]);
    expect(onSelect).toHaveBeenLastCalledWith(
      selectedHitFor(gamma, gammaLocation, gammaOccurrence, result),
    );
    expect(fileRows[2]).toHaveClass("is-selected");

    // A second location of the first file opens that exact hit, not the file's first.
    fireEvent.click(locators[1]);
    expect(onSelect).toHaveBeenLastCalledWith(
      selectedHitFor(alpha, alphaLocationTwo, alphaSecondLocation, result),
    );
    expect(fileRows[0]).toHaveClass("is-selected");
    expect(locators[1]).toHaveClass("is-selected");
    expect(locators[0]).not.toHaveClass("is-selected");

    // The repeated occurrence at alpha's first location is individually selectable.
    fireEvent.click(occurrences[0]);
    expect(onSelect).toHaveBeenLastCalledWith(
      selectedHitFor(alpha, alphaLocationOne, alphaRepeat, result),
    );
    const repeatHit = onSelect.mock.calls.at(-1)![0] as SelectedHit;
    expect(repeatHit.occurrences).toBe(alphaLocationOne.occurrences);
    expect(fileRows[0]).toHaveClass("is-selected");
    expect(occurrences[0]).toHaveClass("is-focused");

    // The representative passage action is still present and targets the first hit.
    fireEvent.click(passage);
    expect(onSelect).toHaveBeenLastCalledWith(
      selectedHitFor(alpha, alphaLocationOne, alphaFirst, result),
    );
    expect(passage).toHaveClass("is-focused");
  });

  it("wraps extreme file names with a meaningful stem+extension but keeps the full name in the DOM", () => {
    const stem = `Quarterly_${"VeryLongSegment".repeat(9)}_Final`;
    const extremeName = `${stem}.pdf`;
    expect(extremeName.length).toBeGreaterThan(120);
    const extremeFolder = `deep/archive/${"nested-folder/".repeat(6)}`;
    const extremeDocument = makeDocument("doc-extreme", extremeName, {
      format: "pdf",
      extension: "pdf",
      relativePath: `${extremeFolder}${extremeName}`,
    });
    const normalName = "Ordinary long filename for the quarterly review meeting.docx";
    expect(normalName.length).toBeLessThanOrEqual(64);
    const normalDocument = makeDocument("doc-normal", normalName, {
      relativePath: `deep/archive/${normalName}`,
    });
    const occurrence = (offset: number) =>
      makeOccurrence({ excerptKey: 88, rawStart: offset, rawEnd: offset + 6 });
    const result = makeStageResult([
      makeDocumentGroup(extremeDocument, [makeLocation(1, [occurrence(0)])]),
      makeDocumentGroup(normalDocument, [makeLocation(2, [occurrence(20)])]),
    ]);
    render(<ResultsList {...resultsProps(result)} />);

    const card = screen.getByTestId("result-excerpt");
    const rows = within(card).getAllByTestId("result-excerpt-source");
    const extremeRow = rows[0];

    const name = extremeRow.querySelector(".result-file-name")!;
    expect(name).toHaveClass("is-extreme");
    const compact = name.querySelector(".result-file-name-compact");
    const full = name.querySelector(".result-file-name-full");
    expect(compact?.textContent).toContain("…");
    expect(compact?.textContent?.startsWith(stem.slice(0, 24))).toBe(true);
    expect(compact?.textContent?.endsWith("_Final.pdf")).toBe(true);
    expect(compact?.textContent?.length).toBeLessThan(extremeName.length);
    expect(compact).toHaveAttribute("aria-hidden", "true");
    // The full display name is in DOM text (never title-only) and part of the
    // file row button's accessible name for keyboard/AT users.
    expect(full?.textContent).toBe(extremeName);
    expect(extremeRow.textContent).toContain(extremeName);
    expect(extremeRow).toHaveAccessibleName(new RegExp(stem.slice(0, 20)));
    expect(extremeRow).toHaveAccessibleName(/\.pdf/);
    expect(extremeRow).toHaveAccessibleName(new RegExp(extremeName.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")));
    // The full folder path is also plain, wrapping DOM text.
    const folderWithoutTrailingSlash = extremeFolder.slice(0, -1);
    expect(extremeRow.querySelector(".result-file-folder")?.textContent).toBe(
      folderWithoutTrailingSlash,
    );
    expect(extremeRow).toHaveTextContent(folderWithoutTrailingSlash);

    // Ordinary names are rendered as plain text, no compact form.
    const normalRow = rows[1];
    const normalLabel = normalRow.querySelector(".result-file-name")!;
    expect(normalLabel).not.toHaveClass("is-extreme");
    expect(normalLabel.textContent).toBe(normalName);
    expect(normalLabel.querySelector(".result-file-name-compact")).toBeNull();
    expect(normalRow).toHaveTextContent(normalName);
  });

  it("renders owner badges only when ownerLibraryIds are present, using names or short id fallback", () => {
    const { groups, result, documents } = duplicateFixture(2);
    // No owners supplied: no badge anywhere.
    const plain = render(<ResultsList {...resultsProps(result)} />);
    expect(screen.queryAllByTestId("result-owner-badge")).toHaveLength(0);
    plain.unmount();

    groups[0].ownerLibraryIds = ["lib-alpha", "lib-0123456789abcdef"];
    groups[0].versionMismatch = true;
    groups[1].ownerLibraryIds = [];

    // Fallback: short ids when no names are available.
    const { unmount } = render(<ResultsList {...resultsProps(result)} />);
    let badges = screen.getAllByTestId("result-owner-badge");
    expect(badges.map((badge) => normalizedText(badge))).toEqual(["lib-alpha", "lib-0123…"]);
    expect(badges.map((badge) => badge.getAttribute("data-library-id"))).toEqual([
      "lib-alpha",
      "lib-0123456789abcdef",
    ]);
    expect(screen.getByTestId("result-version-flag")).toHaveTextContent(
      "Owner versions differ",
    );
    unmount();

    // Named: labels resolved by id, still only on the owning document row.
    render(
      <ResultsList
        {...resultsProps(result, {
          libraryNames: {
            "lib-alpha": "Harborlight",
            "lib-0123456789abcdef": "Signal Lab Archive",
          },
        })}
      />,
    );
    const card = screen.getByTestId("result-excerpt");
    const rows = within(card).getAllByTestId("result-excerpt-source");
    expect(rows).toHaveLength(2);
    badges = within(rows[0]).getAllByTestId("result-owner-badge");
    expect(badges.map((badge) => normalizedText(badge))).toEqual([
      "Harborlight",
      "Signal Lab Archive",
    ]);
    expect(within(rows[1]).queryAllByTestId("result-owner-badge")).toHaveLength(0);
    expect(rows[0]).toHaveAttribute("data-document-name", documents[0].displayName);
    expect(within(rows[0]).getByTestId("result-version-flag")).toHaveTextContent(
      "Owner versions differ",
    );
    expect(within(rows[1]).queryByTestId("result-version-flag")).toBeNull();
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
    expect(
      screen
        .getAllByTestId("result-excerpt")[0]
        .querySelectorAll(".excerpt-source.is-selected"),
    ).toHaveLength(1);

    view.rerender(<ResultsList {...props} selectedHit={null} />);
    expect(document.querySelectorAll(".excerpt-card.is-selected")).toHaveLength(0);
    expect(document.querySelectorAll(".excerpt-source.is-selected")).toHaveLength(0);
    expect(document.querySelectorAll(".excerpt-passage.is-focused")).toHaveLength(0);
    expect(document.querySelectorAll(".result-file-row[aria-current]")).toHaveLength(0);
  });
});

describe("ResultsList segmented view control", () => {
  it("exposes an accessible two-choice segmented control with a non-colour selected cue", () => {
    const { result } = duplicateFixture(4);
    render(<ResultsList {...resultsProps(result)} />);
    const group = screen.getByRole("group", { name: "Result view" });
    expect(group).toHaveClass("results-view-segmented");
    const buttons = within(group).getAllByRole("button");
    expect(buttons.map((button) => normalizedText(button))).toEqual([
      "Grouped excerpts",
      "By document",
    ]);
    expect(buttons[0]).toHaveAttribute("aria-pressed", "true");
    expect(buttons[1]).toHaveAttribute("aria-pressed", "false");
    expect(buttons[0].querySelector(".results-view-segment-cue")).not.toBeNull();
    expect(buttons[1].querySelector(".results-view-segment-cue")).toBeNull();

    fireEvent.click(buttons[1]);
    expect(buttons[0]).toHaveAttribute("aria-pressed", "false");
    expect(buttons[1]).toHaveAttribute("aria-pressed", "true");
    expect(buttons[1].querySelector(".results-view-segment-cue")).not.toBeNull();
    expect(buttons[0].querySelector(".results-view-segment-cue")).toBeNull();
  });

  it("writes the preference only on an explicit mode choice, never on mount, refresh or disclosure", () => {
    const { result, groups } = duplicateFixture(4);
    window.localStorage.setItem(RESULTS_VIEW_STORAGE_KEY, "by-document");
    const setItem = vi.spyOn(Storage.prototype, "setItem");
    const props = resultsProps(result);

    const view = render(<ResultsList {...props} />);
    const group = () => screen.getByRole("group", { name: "Result view" });
    expect(within(group()).getByRole("button", { name: "By document" })).toHaveAttribute(
      "aria-pressed",
      "true",
    );
    expect(window.localStorage.getItem(RESULTS_VIEW_STORAGE_KEY)).toBe("by-document");
    expect(setItem).not.toHaveBeenCalled();

    // Result refresh (new result object) does not write.
    view.rerender(
      <ResultsList
        {...resultsProps({ ...result, query: result.query })}
      />,
    );
    expect(setItem).not.toHaveBeenCalled();

    // Disclosure (document collapse / expand) does not write.
    const documents = () => screen.getAllByTestId("result-document");
    fireEvent.click(documents()[0]);
    expect(documents()[0]).toHaveAttribute("aria-expanded", "false");
    expect(screen.getAllByTestId("result-location")).toHaveLength(3);
    fireEvent.click(documents()[0]);
    expect(documents()[0]).toHaveAttribute("aria-expanded", "true");
    expect(screen.getAllByTestId("result-location")).toHaveLength(4);
    // Expand all / Collapse all are disclosure, not a mode choice.
    fireEvent.click(screen.getByRole("button", { name: "Collapse all" }));
    fireEvent.click(screen.getByRole("button", { name: "Expand all" }));
    expect(setItem).not.toHaveBeenCalled();

    // Changing the document filter does not write either.
    view.rerender(<ResultsList {...props} documentFilter={groups[0]} />);
    expect(
      screen.getByText("Matches in this document", { selector: ".results-toolbar-label" }),
    ).toBeInTheDocument();
    expect(setItem).not.toHaveBeenCalled();
    view.rerender(<ResultsList {...props} />);
    expect(setItem).not.toHaveBeenCalled();

    // Clicking the already-active mode is a no-op: no write, no scroll reset.
    const scroll = view.container.querySelector<HTMLElement>(".results-scroll")!;
    let scrollTop = 140;
    Object.defineProperty(scroll, "scrollTop", {
      configurable: true,
      get: () => scrollTop,
      set: (value: number) => {
        scrollTop = value;
      },
    });
    fireEvent.click(within(group()).getByRole("button", { name: "By document" }));
    expect(setItem).not.toHaveBeenCalled();
    expect(scrollTop).toBe(140);

    // An explicit choice writes exactly once with the versioned key.
    fireEvent.click(within(group()).getByRole("button", { name: "Grouped excerpts" }));
    expect(setItem).toHaveBeenCalledTimes(1);
    expect(setItem).toHaveBeenLastCalledWith(RESULTS_VIEW_STORAGE_KEY, "grouped");
    expect(window.localStorage.getItem(RESULTS_VIEW_STORAGE_KEY)).toBe("grouped");
    expect(within(group()).getByRole("button", { name: "Grouped excerpts" })).toHaveAttribute(
      "aria-pressed",
      "true",
    );
    expect(screen.getAllByTestId("result-excerpt")).toHaveLength(1);

    fireEvent.click(within(group()).getByRole("button", { name: "By document" }));
    expect(setItem).toHaveBeenCalledTimes(2);
    expect(setItem).toHaveBeenLastCalledWith(RESULTS_VIEW_STORAGE_KEY, "by-document");
  });

  it("switches models, preserves expansion independently, and restores the saved choice", () => {
    const { result } = duplicateFixture(4);
    const props = resultsProps(result);
    const view = render(<ResultsList {...props} />);
    const virtualHeight = () =>
      view.container.querySelector<HTMLElement>(".results-virtual")!.style.height;

    expect(
      screen.getByText("Grouped excerpts", { selector: ".results-toolbar-label" }),
    ).toBeInTheDocument();
    // One measured grouped card: chrome + heading + two lines + four file rows
    // (44px) + four locators (24px) + the 10px trailing gap.
    expect(virtualHeight()).toBe(`${groupedCardHeight(4)}px`);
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
    // Fresh document rows measured in the new model: expanded headers are
    // joined (no gap, 56px) and each single location ends its card (gap, 120px).
    expect(virtualHeight()).toBe(`${4 * 56 + 4 * 120}px`);

    // Existing document expansion controls work and are tracked independently.
    fireEvent.click(documents[0]);
    expect(documents[0]).toHaveAttribute("aria-expanded", "false");
    expect(screen.getAllByTestId("result-location")).toHaveLength(3);
    // The collapsed header is its own card and carries the trailing gap again.
    expect(virtualHeight()).toBe(`${56 + ROW_GAP + 3 * 56 + 3 * 120}px`);

    fireEvent.click(screen.getByRole("button", { name: "Grouped excerpts" }));
    expect(
      screen.getByText("Grouped excerpts", { selector: ".results-toolbar-label" }),
    ).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "By document" })).toHaveAttribute(
      "aria-pressed", "false",
    );
    expect(window.localStorage.getItem(RESULTS_VIEW_STORAGE_KEY)).toBe("grouped");
    expect(screen.getAllByTestId("result-excerpt")).toHaveLength(1);
    expect(screen.queryByTestId("result-location")).toBeNull();
    expect(screen.queryByRole("button", { name: "Expand all" })).toBeNull();
    expect(virtualHeight()).toBe(`${groupedCardHeight(4)}px`);

    // Returning to document view does not reset the per-document expansion.
    fireEvent.click(screen.getByRole("button", { name: "By document" }));
    documents = screen.getAllByTestId("result-document");
    expect(documents).toHaveLength(4);
    expect(documents[0]).toHaveAttribute("aria-expanded", "false");
    expect(documents[1]).toHaveAttribute("aria-expanded", "true");
    expect(screen.getAllByTestId("result-location")).toHaveLength(3);
    expect(virtualHeight()).toBe(`${56 + ROW_GAP + 3 * 56 + 3 * 120}px`);

    fireEvent.click(screen.getByRole("button", { name: "Collapse all" }));
    expect(screen.queryByTestId("result-location")).toBeNull();
    expect(
      screen
        .getAllByTestId("result-document")
        .every((item) => item.getAttribute("aria-expanded") === "false"),
    ).toBe(true);
    expect(screen.getByRole("button", { name: "By document" })).toHaveAttribute(
      "aria-pressed",
      "true",
    );
    expect(virtualHeight()).toBe(`${4 * (56 + ROW_GAP)}px`);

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
    expect(
      restored.container.querySelector<HTMLElement>(".results-virtual")!.style.height,
    ).toBe(`${4 * 56 + 4 * 120}px`);

    // Choosing grouped persists grouped, which a further mount restores.
    fireEvent.click(screen.getByRole("button", { name: "Grouped excerpts" }));
    expect(window.localStorage.getItem(RESULTS_VIEW_STORAGE_KEY)).toBe("grouped");
    restored.unmount();
    const again = render(<ResultsList {...resultsProps(result)} />);
    expect(
      screen.getByText("Grouped excerpts", { selector: ".results-toolbar-label" }),
    ).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "By document" })).toHaveAttribute(
      "aria-pressed", "false",
    );
    expect(screen.getAllByTestId("result-excerpt")).toHaveLength(1);
    expect(
      again.container.querySelector<HTMLElement>(".results-virtual")!.style.height,
    ).toBe(`${groupedCardHeight(4)}px`);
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
    fireEvent.click(screen.getByRole("button", { name: "Grouped excerpts" }));
    expect(documentScrollTop).toBe(0);
    expect(container.querySelector<HTMLElement>(".results-scroll")).not.toBe(documentScroll);
    expect(container.querySelector<HTMLElement>(".results-scroll")!.scrollTop).toBe(0);
    expect(
      screen.getByText("Grouped excerpts", { selector: ".results-toolbar-label" }),
    ).toBeInTheDocument();
    expect(screen.getAllByTestId("result-excerpt")).toHaveLength(1);
    expect(setItem).toHaveBeenCalledTimes(2);
    expect(window.localStorage.getItem(RESULTS_VIEW_STORAGE_KEY)).toBeNull();
    // The in-memory fallback still shows the explicit choice.
    expect(screen.getByRole("button", { name: "Grouped excerpts" })).toHaveAttribute(
      "aria-pressed",
      "true",
    );
  });
});

describe("ResultsList By document joined cards", () => {
  function joinedFixture() {
    const first = makeDocument("doc-first", "first-card.docx", {
      relativePath: "cards/first-card.docx",
    });
    const second = makeDocument("doc-second", "second-card.pdf", {
      format: "pdf",
      extension: "pdf",
      relativePath: "cards/second-card.pdf",
    });
    const firstLocA = makeLocation(801, [makeOccurrence({ excerptKey: 1, rawStart: 0, rawEnd: 6 })], {
      locatorLabel: "Paragraph 1",
    });
    const firstLocB = makeLocation(802, [makeOccurrence({ excerptKey: 2, rawStart: 30, rawEnd: 36 })], {
      locatorLabel: "Paragraph 2",
    });
    const secondLoc = makeLocation(803, [makeOccurrence({ excerptKey: 3, rawStart: 0, rawEnd: 6 })], {
      locator: { kind: "pdf_page", page: 2 },
      locatorLabel: "Page 2",
    });
    const result = makeStageResult(
      [
        makeDocumentGroup(first, [firstLocA, firstLocB]),
        makeDocumentGroup(second, [secondLoc]),
      ],
      { query: "invite", stageId: "stage-joined" },
    );
    return { first, second, firstLocA, firstLocB, secondLoc, result };
  }

  it("joins each expanded header with its inset locations and keeps collapsed cards distinct", () => {
    const { result } = joinedFixture();
    const view = render(<ResultsList {...resultsProps(result)} />);
    fireEvent.click(screen.getByRole("button", { name: "By document" }));

    const rowElements = () =>
      Array.from(view.container.querySelectorAll<HTMLElement>(".result-virtual-row"));
    const rowByKey = (key: string) =>
      view.container.querySelector<HTMLElement>(`.result-virtual-row[data-row-key="${key}"]`)!;

    // Expected row order and geometry: header A (joined, 56), location A1
    // (joined, 110), location A2 (card end, gap, 120), header B (joined, 56),
    // location B1 (card end, gap, 120).
    const expected = [
      { key: "group-doc-first", joined: true, height: 56, part: "start" },
      { key: "location-801", joined: true, height: 110, part: "body" },
      { key: "location-802", joined: false, height: 110 + ROW_GAP, part: "end" },
      { key: "group-doc-second", joined: true, height: 56, part: "start" },
      { key: "location-803", joined: false, height: 110 + ROW_GAP, part: "end" },
    ];
    const rows = rowElements().sort(
      (left, right) => Number(left.dataset.index) - Number(right.dataset.index),
    );
    expect(rows.map((row) => row.dataset.rowKey)).toEqual(expected.map((item) => item.key));

    let offset = 0;
    for (const [index, item] of expected.entries()) {
      const row = rowByKey(item.key);
      expect(row).toHaveClass("result-virtual-row");
      expect(row.classList.contains("is-joined")).toBe(item.joined);
      expect(row.style.transform).toBe(`translateY(${offset}px)`);
      expect(measuredHeightOf(row)).toBe(item.height);
      expect(row.dataset.rowKey).toBe(item.key);
      expect(resultRowKey(groupRow(result, item.key))).toBe(item.key);
      const segment = row.querySelector<HTMLElement>("[data-card-part]")!;
      expect(segment.dataset.cardPart).toBe(item.part);
      offset += item.height;
      // Contiguity: the next row never overlaps this one and starts at its end.
      const next = rows[index + 1];
      if (next) {
        const nextStart = Number(/translateY\((-?[\d.]+)px\)/.exec(next.style.transform)![1]);
        expect(nextStart).toBe(offset);
      }
    }
    expect(
      view.container.querySelector<HTMLElement>(".results-virtual")!.style.height,
    ).toBe(`${offset}px`);

    // Header A is a start segment that carries its file identity and counts.
    const headerA = rowByKey("group-doc-first");
    expect(headerA.querySelector(".doc-group")).toHaveClass(
      "result-file-card",
      "is-expanded",
      "is-card-start",
    );
    expect(headerA.querySelector(".doc-group")).not.toHaveClass("is-collapsed");
    expect(within(headerA).getByTestId("result-document")).toHaveAttribute(
      "aria-expanded",
      "true",
    );
    expect(within(headerA).getByTestId("result-document")).toHaveClass(
      "result-file-row",
    );
    expect(headerA.querySelector(".result-file-name")?.textContent).toBe("first-card.docx");
    const counts = headerA.querySelector(".doc-group-counts")!;
    expect(counts.querySelector("strong")?.textContent).toBe("2 matches");
    expect(counts.querySelector("span")?.textContent).toBe("2 locations");

    // Locations are separate virtual rows, inset by the row wrapper, and carry
    // joined classes so only the last segment closes the card.
    const locA1 = rowByKey("location-801");
    const locA2 = rowByKey("location-802");
    expect(locA1).toHaveClass("is-location-row");
    expect(locA1.querySelector(".location-card")).toHaveClass("is-joined-first");
    expect(locA1.querySelector(".location-card")).not.toHaveClass(
      "is-joined-middle",
      "is-joined-last",
    );
    expect(locA2.querySelector(".location-card")).toHaveClass(
      "is-joined-middle",
      "is-joined-last",
    );
    expect(locA2.querySelector(".location-card")).not.toHaveClass("is-joined-first");
    expect(within(locA1).getByTestId("result-location")).toHaveAttribute(
      "data-card-part",
      "body",
    );
    expect(within(locA2).getByTestId("result-location")).toHaveAttribute(
      "data-card-part",
      "end",
    );

    // Collapsed card: one distinct card, no joined row, no gap row for hidden locations.
    fireEvent.click(within(rowByKey("group-doc-first")).getByTestId("result-document"));
    expect(rowByKey("location-801")).toBeNull();
    expect(rowByKey("location-802")).toBeNull();
    const collapsedA = rowByKey("group-doc-first");
    expect(collapsedA.classList.contains("is-joined")).toBe(false);
    expect(collapsedA.querySelector(".doc-group")).toHaveClass("is-collapsed", "is-card-single");
    expect(collapsedA.querySelector(".doc-group")).not.toHaveClass("is-expanded");
    expect(within(collapsedA).getByTestId("result-document")).toHaveAttribute(
      "aria-expanded",
      "false",
    );
    expect(collapsedA.querySelector(".doc-group")).toHaveAttribute(
      "data-card-part",
      "single",
    );
    expect(collapsedA.querySelector(".doc-group-peek")).not.toBeNull();
    // The collapsed header takes the trailing gap, and the other card shifts up.
    expect(measuredHeightOf(collapsedA)).toBe(56 + ROW_GAP);
    expect(collapsedA.style.transform).toBe("translateY(0px)");
    expect(rowByKey("group-doc-second").style.transform).toBe(`translateY(${56 + ROW_GAP}px)`);
    expect(rowByKey("location-803").style.transform).toBe(
      `translateY(${56 + ROW_GAP + 56}px)`,
    );
    expect(
      view.container.querySelector<HTMLElement>(".results-virtual")!.style.height,
    ).toBe(`${56 + ROW_GAP + 56 + 110 + ROW_GAP}px`);
    // Only the visible rows exist: no placeholder rows are rendered to draw borders.
    expect(rowElements()).toHaveLength(3);

    // Re-expanding restores the joined geometry exactly, with new measurements.
    fireEvent.click(within(rowByKey("group-doc-first")).getByTestId("result-document"));
    expect(rowElements()).toHaveLength(5);
    expect(rowByKey("group-doc-first").style.transform).toBe("translateY(0px)");
    expect(rowByKey("location-801").style.transform).toBe("translateY(56px)");
    expect(rowByKey("location-802").style.transform).toBe("translateY(166px)");
    expect(rowByKey("group-doc-second").style.transform).toBe("translateY(286px)");
    expect(rowByKey("location-803").style.transform).toBe("translateY(342px)");
    expect(
      view.container.querySelector<HTMLElement>(".results-virtual")!.style.height,
    ).toBe("462px");
  });

  it("keeps the exact evidence payload from expanded locations and their occurrences", () => {
    const { result, firstLocA, firstLocB, secondLoc } = joinedFixture();
    const onSelect = vi.fn();
    render(<SelectionHarness result={result} onSelect={onSelect} />);
    fireEvent.click(screen.getByRole("button", { name: "By document" }));

    // Collapse keeps only headers; the header toggles expansion but selects nothing.
    fireEvent.click(screen.getByRole("button", { name: "Collapse all" }));
    expect(onSelect).not.toHaveBeenCalled();
    const headers = screen.getAllByTestId("result-document");
    expect(headers).toHaveLength(2);
    expect(screen.queryAllByTestId("result-location")).toHaveLength(0);

    for (const header of headers) fireEvent.click(header);
    expect(onSelect).not.toHaveBeenCalled();
    const locations = screen.getAllByTestId("result-location");
    expect(locations).toHaveLength(3);
    expect(
      locations.every((location) => within(location).getAllByRole("button").length === 2),
    ).toBe(true);

    const firstLocation = locations[0];
    const firstDocument = result.groups[0].document;
    const occurrenceA = firstLocA.occurrences[0];
    fireEvent.click(within(firstLocation).getAllByRole("button")[1]);
    expect(onSelect).toHaveBeenLastCalledWith(
      selectedHitFor(firstDocument, firstLocA, occurrenceA, result),
    );
    const hit = onSelect.mock.calls.at(-1)![0] as SelectedHit;
    expect(hit.occurrences).toBe(firstLocA.occurrences);

    const secondLocation = locations[1];
    fireEvent.click(within(secondLocation).getAllByRole("button")[1]);
    expect(onSelect).toHaveBeenLastCalledWith(
      selectedHitFor(firstDocument, firstLocB, firstLocB.occurrences[0], result),
    );
    expect(secondLocation).toHaveClass("is-selected");
    expect(firstLocation).not.toHaveClass("is-selected");

    const thirdLocation = locations[2];
    fireEvent.click(within(thirdLocation).getAllByRole("button")[1]);
    expect(onSelect).toHaveBeenLastCalledWith(
      selectedHitFor(result.groups[1].document, secondLoc, secondLoc.occurrences[0], result),
    );
    expect(thirdLocation).toHaveClass("is-selected");
  });

  it("remembers per-document expansion and owner badges on By document headers", () => {
    const { result, first, second } = joinedFixture();
    result.groups[0].ownerLibraryIds = ["lib-first"];
    result.groups[1].ownerLibraryIds = ["lib-second"];
    render(
      <ResultsList
        {...resultsProps(result, {
          libraryNames: { "lib-first": "First Library", "lib-second": "Second Library" },
        })}
      />,
    );
    fireEvent.click(screen.getByRole("button", { name: "By document" }));
    const headers = screen.getAllByTestId("result-document");
    expect(headers.map((header) => header.getAttribute("data-document-name"))).toEqual([
      first.displayName,
      second.displayName,
    ]);
    expect(
      within(headers[0])
        .getAllByTestId("result-owner-badge")
        .map((badge) => normalizedText(badge)),
    ).toEqual(["First Library"]);
    expect(
      within(headers[1])
        .getAllByTestId("result-owner-badge")
        .map((badge) => normalizedText(badge)),
    ).toEqual(["Second Library"]);
    // Location rows do not repeat owner badges.
    expect(
      screen
        .getAllByTestId("result-location")
        .every((location) => within(location).queryAllByTestId("result-owner-badge").length === 0),
    ).toBe(true);
    // Header file identity carries full name + quiet folder path.
    expect(headers[0].querySelector(".result-file-folder")?.textContent).toBe("cards");
  });
});

function groupRow(result: StageResult, key: string): ResultRow {
  const index = result.groups.findIndex((group) => `group-${group.document.id}` === key);
  if (index >= 0) return { type: "group", groupIndex: index, group: result.groups[index] };
  for (const [groupIndex, group] of result.groups.entries()) {
    const locationIndex = group.locations.findIndex(
      (location) => `location-${location.blockId}` === key,
    );
    if (locationIndex >= 0) {
      return {
        type: "location",
        groupIndex,
        group,
        locationIndex,
        location: group.locations[locationIndex],
      };
    }
  }
  throw new Error(`Unknown row key ${key}`);
}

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
    // The filtered card holds one document, so there is no multi-document heading.
    expect(within(card).queryByTestId("result-excerpt-heading")).toBeNull();
    expect(within(card).queryByText(/Found in/)).toBeNull();
    expect(within(card).queryByText(/Sources \(/)).toBeNull();
    let rows = within(card).getAllByTestId("result-excerpt-source");
    expect(rows).toHaveLength(1);
    expect(rows[0].querySelector(".result-file-name")?.textContent).toBe(
      documents[1].displayName,
    );
    expect(rows[0].querySelector(".result-format-tile")).toHaveTextContent("DOCX");
    expect(rows[0]).toHaveAttribute("data-document-name", documents[1].displayName);
    expect(within(card).getAllByTestId("result-locator").map(normalizedText)).toEqual([
      "Paragraph 39",
    ]);
    expect(card.textContent).not.toContain("Paragraph 38");
    expect(card.textContent).not.toContain("Paragraph 40");
    expect(card.textContent).not.toContain("UTP14 Reading");
    expect(card.textContent).not.toContain("SS_UTP14_P1_RP_SE.docx");
    expect(window.localStorage.getItem(RESULTS_VIEW_STORAGE_KEY)).toBeNull();

    fireEvent.click(screen.getByRole("button", { name: "Show all results for this search" }));
    expect(onClearDocumentFilter).toHaveBeenCalledTimes(1);

    view.rerender(<ResultsList {...base} />);
    card = screen.getByTestId("result-excerpt");
    expect(normalizedText(within(card).getByTestId("result-excerpt-heading"))).toBe(
      "Same passage in 4 documents",
    );
    rows = within(card).getAllByTestId("result-excerpt-source");
    expect(rows).toHaveLength(4);
    expect(rows.map((row) => row.querySelector(".result-file-name")?.textContent)).toEqual(
      documents.map((document) => document.displayName),
    );
    expect(
      view.container.querySelector<HTMLElement>(".results-virtual")!.style.height,
    ).toBe(`${groupedCardHeight(4)}px`);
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
    fireEvent.click(screen.getByRole("button", { name: "Grouped excerpts" }));
    expect(window.localStorage.getItem(RESULTS_VIEW_STORAGE_KEY)).toBe("grouped");
    view.rerender(<ResultsList {...base} documentFilter={groups[0]} />);
    expect(
      screen.getByText("Grouped excerpts", { selector: ".results-toolbar-label" }),
    ).toBeInTheDocument();
    const filteredCard = screen.getByTestId("result-excerpt");
    expect(filteredCard.querySelector(".result-file-name")?.textContent).toBe(
      documents[0].displayName,
    );
    expect(within(filteredCard).queryByText(/Found in/)).toBeNull();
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



function hasLoneSurrogate(text: string): boolean {
  for (let index = 0; index < text.length; index += 1) {
    const unit = text.charCodeAt(index);
    if (unit >= 0xd800 && unit <= 0xdbff) {
      const next = text.charCodeAt(index + 1);
      if (!(next >= 0xdc00 && next <= 0xdfff)) return true;
      index += 1;
    } else if (unit >= 0xdc00 && unit <= 0xdfff) {
      return true;
    }
  }
  return false;
}

describe("EvidencePane UTF-8 evidence rendering", () => {
  const utf8 = new TextEncoder();

  interface EvidenceRange {
    rawStart: number;
    rawEnd: number;
    matchedText?: string;
  }

  interface EvidenceOptions {
    focusIndex?: number;
    mode?: "exact" | "prefix";
    matchCase?: boolean;
    query?: string;
  }

  let scrollTargets: HTMLElement[] = [];
  let originalScrollIntoView: typeof HTMLElement.prototype.scrollIntoView;

  beforeEach(() => {
    scrollTargets = [];
    originalScrollIntoView = HTMLElement.prototype.scrollIntoView;
    HTMLElement.prototype.scrollIntoView = function (this: HTMLElement) {
      scrollTargets.push(this);
    } as typeof HTMLElement.prototype.scrollIntoView;
    vi.spyOn(window, "requestAnimationFrame").mockImplementation((callback: FrameRequestCallback) => {
      callback(0);
      return 1;
    });
  });

  afterEach(() => {
    if (originalScrollIntoView) HTMLElement.prototype.scrollIntoView = originalScrollIntoView;
    else delete (HTMLElement.prototype as unknown as Record<string, unknown>).scrollIntoView;
  });

  function utf8Length(text: string): number {
    return utf8.encode(text).length;
  }

  // Fixture offsets are independent UTF-8 byte lengths of the raw prefix,
  // never JavaScript string lengths.
  function byteRange(raw: string, needle: string, occurrence = 0): EvidenceRange {
    let index = -1;
    let from = 0;
    for (let seen = 0; seen <= occurrence; seen += 1) {
      index = raw.indexOf(needle, from);
      expect(index, `occurrence ${occurrence + 1} of ${JSON.stringify(needle)}`).toBeGreaterThanOrEqual(0);
      from = index + 1;
    }
    const rawStart = utf8Length(raw.slice(0, index));
    return { rawStart, rawEnd: rawStart + utf8Length(needle), matchedText: needle };
  }

  function renderEvidence(raw: string, ranges: EvidenceRange[], options: EvidenceOptions = {}) {
    const document = makeDocument("utf8-doc", "utf8-notes.txt", {
      format: "txt",
      extension: "txt",
      relativePath: "archive/utf8-notes.txt",
    });
    const occurrences = ranges.map((range, index) =>
      makeOccurrence({
        excerptKey: index + 1,
        rawStart: range.rawStart,
        rawEnd: range.rawEnd,
        normalizedStart: range.rawStart,
        normalizedEnd: range.rawEnd,
        matchedText: range.matchedText ?? "hit",
        contextBefore: "",
        contextAfter: "",
        indexAtLocation: index + 1,
        indexInDocument: index + 1,
      }),
    );
    const focus = occurrences[options.focusIndex ?? 0];
    const locator = { kind: "text_lines" as const, start_line: 1, end_line: 1 };
    const hit: SelectedHit = {
      blockId: 88,
      document,
      locator,
      locatorLabel: "Line 1",
      heading: null,
      occurrences,
      focusStart: focus.rawStart,
      focusEnd: focus.rawEnd,
      stageId: "stage-utf8",
      query: options.query ?? "hit",
      mode: options.mode ?? "exact",
      matchCase: options.matchCase ?? false,
    };
    const preview: BlockPreview = {
      blockId: 88,
      documentId: document.id,
      ordinal: 1,
      locator,
      locatorLabel: "Line 1",
      heading: null,
      rawText: raw,
      document,
    };
    const onClose = vi.fn();
    const view = render(
      <EvidencePane
        hit={hit}
        preview={preview}
        loading={false}
        error={null}
        onClose={onClose}
        onRetry={vi.fn()}
        onOpenOriginal={vi.fn()}
        onOpenPdfPage={vi.fn()}
        onCopyCitation={vi.fn()}
      />,
    );
    return { ...view, hit, preview, occurrences, onClose };
  }

  function partsOf(container: HTMLElement) {
    const evidenceText = container.querySelector(".evidence-text");
    expect(evidenceText).not.toBeNull();
    return Array.from(evidenceText!.children).map((child) => ({
      text: child.textContent ?? "",
      marked: child.tagName === "MARK",
      focused: child.classList.contains("focus-mark"),
    }));
  }

  function expectRawPreserved(container: HTMLElement, raw: string) {
    const evidenceText = container.querySelector(".evidence-text");
    expect(evidenceText).not.toBeNull();
    const parts = partsOf(container);
    expect(parts.map((part) => part.text).join("")).toBe(raw);
    expect(evidenceText!.textContent).toBe(raw);
    for (const part of parts) expect(hasLoneSurrogate(part.text)).toBe(false);
    return parts;
  }

  it.each(["é hit", "é hit x"])(
    "focuses the UTF-8 byte range [3, 6) on “hit” in %j",
    (raw) => {
      const bytes = utf8.encode(raw);
      expect(Array.from(bytes.slice(3, 6))).toEqual(Array.from(utf8.encode("hit")));
      const { container, hit, occurrences } = renderEvidence(raw, [
        { rawStart: 3, rawEnd: 6, matchedText: "hit" },
      ]);
      const expectedParts = [
        { text: "é ", marked: false, focused: false },
        { text: "hit", marked: true, focused: true },
      ];
      if (raw.endsWith(" x")) expectedParts.push({ text: " x", marked: false, focused: false });
      expect(partsOf(container)).toEqual(expectedParts);
      expectRawPreserved(container, raw);
      const marks = container.querySelectorAll(".evidence-text mark");
      expect(marks).toHaveLength(1);
      const focusMarks = container.querySelectorAll(".evidence-text .focus-mark");
      expect(focusMarks).toHaveLength(1);
      expect(focusMarks[0].textContent).toBe("hit");
      expect(screen.getByText("Match 1 of 1 here")).toBeInTheDocument();
      expect(scrollTargets).toEqual([focusMarks[0]]);
      // Held offsets stay in bytes; conversion happens only for slicing.
      expect(occurrences[0]).toMatchObject({ rawStart: 3, rawEnd: 6 });
      expect(hit.focusStart).toBe(3);
      expect(hit.focusEnd).toBe(6);
    },
  );

  it("highlights an ASCII exact hit and returns navigation through the back control", () => {
    const raw = "Invite the guest, invite the host.";
    const range = byteRange(raw, "Invite");
    expect(range).toEqual({ rawStart: 0, rawEnd: 6, matchedText: "Invite" });
    const { container, onClose } = renderEvidence(raw, [range], {
      query: "Invite",
      mode: "exact",
      matchCase: true,
    });
    const parts = expectRawPreserved(container, raw);
    expect(parts[0]).toEqual({ text: "Invite", marked: true, focused: true });
    expect(parts.slice(1).every((part) => !part.marked && !part.focused)).toBe(true);
    const marks = container.querySelectorAll(".evidence-text mark");
    expect(marks).toHaveLength(1);
    expect(marks[0]).toHaveClass("focus-mark");
    expect(screen.getByText("Match 1 of 1 here")).toBeInTheDocument();
    expect(screen.getByText("Exact phrase · Match case")).toBeInTheDocument();
    expect(scrollTargets).toEqual([marks[0]]);
    const back = screen.getByRole("button", { name: "Back to results" });
    expect(back).toHaveFocus();
    fireEvent.click(back);
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it("highlights every ASCII prefix hit and focuses only the selected occurrence", () => {
    const raw = "Before the invite and the invited guest.";
    const first = byteRange(raw, "invite");
    const second = byteRange(raw, "invited");
    const { container } = renderEvidence(raw, [first, second], {
      query: "invit*",
      mode: "prefix",
      focusIndex: 1,
    });
    const parts = expectRawPreserved(container, raw);
    expect(parts.filter((part) => part.marked).map((part) => part.text)).toEqual([
      "invite",
      "invited",
    ]);
    expect(parts.filter((part) => part.focused).map((part) => part.text)).toEqual(["invited"]);
    const marks = container.querySelectorAll(".evidence-text mark");
    expect(marks).toHaveLength(2);
    expect(marks[0].textContent).toBe("invite");
    expect(marks[1].textContent).toBe("invited");
    expect(marks[0]).not.toHaveClass("focus-mark");
    expect(marks[1]).toHaveClass("focus-mark");
    expect(screen.getByText("Match 2 of 2 here")).toBeInTheDocument();
    expect(screen.getByText("Words starting with “invit”")).toBeInTheDocument();
    expect(scrollTargets).toEqual([marks[1]]);
  });

  it("focuses the second repeated hit containing Chinese after a Chinese prefix", () => {
    const raw = "前情提要：中文hit结果；再写中文hit词。";
    const first = byteRange(raw, "中文hit", 0);
    const second = byteRange(raw, "中文hit", 1);
    expect(first.rawStart).not.toBe(second.rawStart);
    expect(second.rawStart).toBe(
      utf8Length(raw.slice(0, raw.indexOf("中文hit", raw.indexOf("中文hit") + 1))),
    );
    const { container } = renderEvidence(raw, [first, second], {
      query: "中文hit",
      mode: "exact",
      focusIndex: 1,
    });
    const parts = expectRawPreserved(container, raw);
    const marks = container.querySelectorAll(".evidence-text mark");
    expect(marks).toHaveLength(2);
    expect(Array.from(marks).map((mark) => mark.textContent)).toEqual(["中文hit", "中文hit"]);
    expect(marks[0]).not.toHaveClass("focus-mark");
    expect(marks[1]).toHaveClass("focus-mark");
    expect(parts.find((part) => part.focused)).toEqual({
      text: "中文hit",
      marked: true,
      focused: true,
    });
    expect(screen.getByText("Match 2 of 2 here")).toBeInTheDocument();
    expect(screen.getByText("Exact phrase · Ignore case")).toBeInTheDocument();
    expect(scrollTargets).toEqual([marks[1]]);
  });

  it("keeps surrogate pairs whole when emoji surround the focused hit", () => {
    const raw = "😀 hit 🚀 tail";
    const range = byteRange(raw, "hit");
    expect(range.rawStart).toBe(5);
    expect(range.rawEnd).toBe(8);
    const { container } = renderEvidence(raw, [range]);
    const parts = expectRawPreserved(container, raw);
    expect(parts).toEqual([
      { text: "😀 ", marked: false, focused: false },
      { text: "hit", marked: true, focused: true },
      { text: " 🚀 tail", marked: false, focused: false },
    ]);
    const marks = container.querySelectorAll(".evidence-text mark");
    expect(marks).toHaveLength(1);
    expect(marks[0]).toHaveClass("focus-mark");
    expect(scrollTargets).toEqual([marks[0]]);
  });

  it("highlights an emoji-containing hit and focuses the second repeated occurrence", () => {
    const raw = "pre 🚀tail mid 🚀tail end";
    const first = byteRange(raw, "🚀tail", 0);
    const second = byteRange(raw, "🚀tail", 1);
    const { container } = renderEvidence(raw, [first, second], {
      query: "🚀tail",
      focusIndex: 1,
    });
    const parts = expectRawPreserved(container, raw);
    const marks = container.querySelectorAll(".evidence-text mark");
    expect(marks).toHaveLength(2);
    expect(Array.from(marks).map((mark) => mark.textContent)).toEqual(["🚀tail", "🚀tail"]);
    expect(marks[1]).toHaveClass("focus-mark");
    expect(parts.find((part) => part.focused)).toEqual({
      text: "🚀tail",
      marked: true,
      focused: true,
    });
    expect(screen.getByText("Match 2 of 2 here")).toBeInTheDocument();
    expect(scrollTargets).toEqual([marks[1]]);
  });

  it("maps byte boundaries around decomposed combining accents", () => {
    const raw = "cafe\u0301 pre\u0301cis re\u0301sume\u0301 tail re\u0301sume\u0301 end";
    const first = byteRange(raw, "re\u0301sume\u0301", 0);
    const second = byteRange(raw, "re\u0301sume\u0301", 1);
    // A combining accent is two UTF-8 bytes but a separate UTF-16 code unit.
    expect(first.rawEnd - first.rawStart).toBe(utf8Length("re\u0301sume\u0301"));
    expect(utf8Length("e\u0301")).toBe(3);
    const { container } = renderEvidence(raw, [first, second], {
      query: "resume",
      mode: "exact",
      focusIndex: 1,
    });
    const parts = expectRawPreserved(container, raw);
    const marks = container.querySelectorAll(".evidence-text mark");
    expect(marks).toHaveLength(2);
    expect(Array.from(marks).map((mark) => mark.textContent)).toEqual([
      "re\u0301sume\u0301",
      "re\u0301sume\u0301",
    ]);
    expect(marks[1]).toHaveClass("focus-mark");
    expect(parts.find((part) => part.focused)).toEqual({
      text: "re\u0301sume\u0301",
      marked: true,
      focused: true,
    });
    expect(screen.getByText("Match 2 of 2 here")).toBeInTheDocument();
    expect(scrollTargets).toEqual([marks[1]]);
  });

  it("maps the two-byte İ scalar without shifting later byte offsets", () => {
    const raw = "İstanbul İ hit İ";
    const first = byteRange(raw, "İ", 0);
    const second = byteRange(raw, "İ", 1);
    const third = byteRange(raw, "İ", 2);
    expect(first).toEqual({ rawStart: 0, rawEnd: 2, matchedText: "İ" });
    expect(second.rawStart).toBe(utf8Length("İstanbul "));
    expect(utf8Length("İstanbul ")).not.toBe("İstanbul ".length);
    const { container } = renderEvidence(raw, [first, second, third], {
      query: "İ",
      mode: "exact",
      matchCase: true,
      focusIndex: 1,
    });
    const parts = expectRawPreserved(container, raw);
    const marks = container.querySelectorAll(".evidence-text mark");
    expect(marks).toHaveLength(3);
    expect(Array.from(marks).map((mark) => mark.textContent)).toEqual(["İ", "İ", "İ"]);
    expect(marks[1]).toHaveClass("focus-mark");
    expect(parts[0]).toEqual({ text: "İ", marked: true, focused: false });
    expect(parts[1]).toEqual({ text: "stanbul ", marked: false, focused: false });
    expect(parts[2]).toEqual({ text: "İ", marked: true, focused: true });
    expect(screen.getByText("Match 2 of 3 here")).toBeInTheDocument();
    expect(screen.getByText("Exact phrase · Match case")).toBeInTheDocument();
    expect(scrollTargets).toEqual([marks[1]]);
  });

  it("preserves tabs and newlines and never locates hits by matchedText", () => {
    const raw = "intro\n\té  Social   media\npost  middle\n行二 social\tmedia   post\tend\n尾";
    const firstRaw = "Social   media\npost";
    const secondRaw = "social\tmedia   post";
    const first = byteRange(raw, firstRaw);
    const second = byteRange(raw, secondRaw);
    const { container } = renderEvidence(
      raw,
      [
        { ...first, matchedText: "Social media post" },
        { ...second, matchedText: "social media post" },
      ],
      { query: "social media post", mode: "exact", matchCase: false, focusIndex: 1 },
    );
    const parts = expectRawPreserved(container, raw);
    const marks = container.querySelectorAll(".evidence-text mark");
    expect(marks).toHaveLength(2);
    expect(marks[0].textContent).toBe(firstRaw);
    expect(marks[1].textContent).toBe(secondRaw);
    expect(marks[1]).toHaveClass("focus-mark");
    expect(parts.find((part) => part.focused)).toEqual({
      text: secondRaw,
      marked: true,
      focused: true,
    });
    expect(screen.getByText("Match 2 of 2 here")).toBeInTheDocument();
    expect(screen.getByText("Exact phrase · Ignore case")).toBeInTheDocument();
    expect(scrollTargets).toEqual([marks[1]]);
  });

  it.each([
    { label: "negative start", rawStart: -1, rawEnd: 11 },
    { label: "fractional start", rawStart: 8.5, rawEnd: 11 },
    { label: "fractional end", rawStart: 8, rawEnd: 10.5 },
    { label: "reversed", rawStart: 11, rawEnd: 8 },
    { label: "empty", rawStart: 8, rawEnd: 8 },
    { label: "out-of-bounds end", rawStart: 8, rawEnd: 23 },
    { label: "out-of-bounds start beyond the end", rawStart: 23, rawEnd: 24 },
    { label: "mid-scalar start", rawStart: 6, rawEnd: 11 },
    { label: "mid-scalar end", rawStart: 0, rawEnd: 2 },
    { label: "mid-scalar inside an astral emoji", rawStart: 1, rawEnd: 11 },
  ])(
    "rejects a $label range individually while preserving raw text and valid neighbors",
    ({ rawStart, rawEnd }) => {
      const raw = "😀 é hit 中文 end";
      const validHit = byteRange(raw, "hit");
      const validChinese = byteRange(raw, "中文");
      expect(validHit).toEqual({ rawStart: 8, rawEnd: 11, matchedText: "hit" });
      expect(validChinese).toEqual({ rawStart: 12, rawEnd: 18, matchedText: "中文" });
      const { container } = renderEvidence(
        raw,
        [validHit, { rawStart, rawEnd, matchedText: "invalid" }, validChinese],
        { focusIndex: 0 },
      );
      const parts = expectRawPreserved(container, raw);
      const marks = container.querySelectorAll(".evidence-text mark");
      expect(Array.from(marks).map((mark) => mark.textContent)).toEqual(["hit", "中文"]);
      expect(marks[0]).toHaveClass("focus-mark");
      expect(marks[1]).not.toHaveClass("focus-mark");
      expect(parts.filter((part) => part.marked).map((part) => part.text)).toEqual(["hit", "中文"]);
      expect(parts.filter((part) => part.focused)).toHaveLength(1);
      expect(scrollTargets).toEqual([marks[0]]);
    },
  );

  it("renders a dense long block with many multibyte occurrences", () => {
    const occurrences = 2048;
    let raw = "";
    const ranges: EvidenceRange[] = [];
    for (let index = 0; index < occurrences; index += 1) {
      raw += `é${index} 中文 `;
      const rawStart = utf8Length(raw);
      raw += "hit";
      ranges.push({ rawStart, rawEnd: rawStart + 3, matchedText: "hit" });
      raw += " 😀\n";
    }
    const { container } = renderEvidence(raw, ranges, {
      query: "hit",
      focusIndex: occurrences - 1,
    });
    const parts = expectRawPreserved(container, raw);
    const marks = container.querySelectorAll(".evidence-text mark");
    expect(marks).toHaveLength(occurrences);
    expect(marks[occurrences - 1]).toHaveClass("focus-mark");
    expect(marks[occurrences - 1].textContent).toBe("hit");
    expect(container.querySelectorAll(".evidence-text .focus-mark")).toHaveLength(1);
    expect(parts.filter((part) => part.focused)).toHaveLength(1);
    expect(screen.getByText(`Match ${occurrences} of ${occurrences} here`)).toBeInTheDocument();
    expect(scrollTargets).toEqual([marks[occurrences - 1]]);
  });
});
