import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ResultsList } from "../components/ResultsList";
import type { SelectedHit } from "../components/EvidencePane";
import {
  RESULTS_VIEW_STORAGE_KEY,
  type ResultsListSnapshot,
} from "../resultsView";
import type {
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

const ROW_GAP = 8;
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
let testViewportWidth = 900;

/** Deterministic layout stand-in for the v0.4.1 compact rows. */
function measuredHeightOf(row: HTMLElement): number {
  const gap = row.classList.contains("is-joined") ? 0 : ROW_GAP;
  const excerpt = row.querySelector(".excerpt-card");
  if (excerpt) {
    const textLength = excerpt.querySelector(".excerpt-text")?.textContent?.length ?? 0;
    const lines = Math.max(1, Math.ceil(textLength / 64));
    if (excerpt.classList.contains("excerpt-multi")) {
      const heading = excerpt.querySelector(".excerpt-heading") ? 22 : 0;
      const fileRows = excerpt.querySelectorAll(".excerpt-file-line").length;
      const locatorControls = excerpt.querySelectorAll(".result-locator, .result-occurrence").length;
      return gap + 20 + heading + lines * 20 + 10 + fileRows * 44 + locatorControls * 28 + 8;
    }
    const locatorControls = excerpt.querySelectorAll(".result-locator, .result-occurrence").length;
    return gap + 14 + lines * 20 + 8 + Math.max(1, Math.ceil(locatorControls / 4)) * 28 + 8;
  }
  if (row.querySelector(".excerpt-file-card")) return gap + 70;
  if (row.querySelector(".doc-group")) return gap + 70;
  if (row.querySelector(".location-card")) {
    const occurrences = row.querySelectorAll(".snippet-line").length;
    return gap + 34 + occurrences * 26 + 8;
  }
  return 0;
}

beforeEach(() => {
  window.localStorage.clear();
  testViewportHeight = 4000;
  testViewportWidth = 900;
  Object.defineProperty(HTMLElement.prototype, "clientHeight", {
    configurable: true,
    get(this: HTMLElement) {
      return this.classList?.contains("results-scroll") ? testViewportHeight : 0;
    },
  });
  Object.defineProperty(HTMLElement.prototype, "clientWidth", {
    configurable: true,
    get(this: HTMLElement) {
      return this.classList?.contains("results-scroll") ? testViewportWidth : 0;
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
  delete (window as unknown as Record<string, unknown>).ResizeObserver;
});

interface Overrides {
  selectedHit?: SelectedHit | null;
  onSelectHit?: (hit: SelectedHit) => void;
  documentFilter?: DocumentHitGroup | null;
  onClearDocumentFilter?: () => void;
  libraryNames?: Record<string, string>;
  scopeLabel?: string | null;
  resultsSnapshot?: ResultsListSnapshot | null;
  onResultsSnapshotChange?: (snapshot: ResultsListSnapshot) => void;
  stages?: never[];
}

function resultsProps(result: StageResult, overrides: Overrides = {}) {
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

function normalizedText(element: HTMLElement): string {
  return (element.textContent ?? "").replace(/\s+/g, " ").trim();
}

function rowKeys(container: HTMLElement): string[] {
  return Array.from(container.querySelectorAll<HTMLElement>(".result-virtual-row"))
    .sort((left, right) => Number(left.dataset.index) - Number(right.dataset.index))
    .map((row) => row.dataset.rowKey ?? "");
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

/* ------------------------------------------------------------------ *
 * Fixtures
 * ------------------------------------------------------------------ */

/** One PDF document whose only hits are pages 2, 2 and 9. */
function pagesTwoTwoNine() {
  const document = makeDocument("doc-exam", "Mock examination.pdf", {
    format: "pdf",
    extension: "pdf",
    pageCount: 12,
    relativePath: "English / Practice/Mock examination.pdf",
    path: "C:\\Research\\English / Practice\\Mock examination.pdf",
  });
  const page2First = makeOccurrence({
    excerptKey: 10,
    rawStart: 100,
    rawEnd: 109,
    indexAtLocation: 1,
    indexInDocument: 1,
    matchedText: "HKDSE",
    contextBefore: "… Performance Plus for the ",
    contextAfter: " syllabus …",
  });
  const page2Second = makeOccurrence({
    excerptKey: 11,
    rawStart: 400,
    rawEnd: 409,
    indexAtLocation: 2,
    indexInDocument: 2,
    matchedText: "DSE",
    contextBefore: "… held by the ",
    contextAfter: " authority …",
  });
  const page9Only = makeOccurrence({
    excerptKey: 12,
    rawStart: 900,
    rawEnd: 909,
    indexAtLocation: 1,
    indexInDocument: 3,
    matchedText: "exam",
    contextBefore: "… the ",
    contextAfter: " timetable …",
  });
  const page2 = makeLocation(201, [page2First, page2Second], {
    ordinal: 2,
    locator: { kind: "pdf_page", page: 2 },
    locatorLabel: "PDF p.2",
  });
  const page9 = makeLocation(209, [page9Only], {
    ordinal: 9,
    locator: { kind: "pdf_page", page: 9 },
    locatorLabel: "PDF p.9",
  });
  const group = makeDocumentGroup(document, [page2, page9]);
  const result = makeStageResult([group], {
    stageId: "stage-pages",
    query: "HKDSE",
    matchedDocumentCount: 1,
    matchedLocationCount: 2,
    totalOccurrences: 3,
    removedDocumentCount: 0,
    scopeDocumentCount: 1,
  });
  return { document, page2, page9, page2First, page2Second, page9Only, group, result };
}

/** Repeated hits of the same excerpt key across pages 2, 2 and 9. */
function repeatedExcerptPagesTwoTwoNine() {
  const document = makeDocument("doc-repeat", "Repeated phrasing.pdf", {
    format: "pdf",
    extension: "pdf",
    relativePath: "handbook/Repeated phrasing.pdf",
  });
  const one = makeOccurrence({
    excerptKey: 44,
    rawStart: 0,
    rawEnd: 6,
    indexAtLocation: 1,
    indexInDocument: 1,
    matchedText: "invite",
    contextBefore: "Please ",
    contextAfter: " the panel.",
  });
  const two = makeOccurrence({
    excerptKey: 44,
    rawStart: 50,
    rawEnd: 56,
    indexAtLocation: 2,
    indexInDocument: 2,
    matchedText: "invite",
    contextBefore: "Please ",
    contextAfter: " the panel.",
  });
  const three = makeOccurrence({
    excerptKey: 44,
    rawStart: 90,
    rawEnd: 96,
    indexAtLocation: 1,
    indexInDocument: 3,
    matchedText: "invite",
    contextBefore: "Please ",
    contextAfter: " the panel.",
  });
  const page2 = makeLocation(301, [one, two], {
    locator: { kind: "pdf_page", page: 2 },
    locatorLabel: "PDF p.2",
  });
  const page9 = makeLocation(309, [three], {
    locator: { kind: "pdf_page", page: 9 },
    locatorLabel: "PDF p.9",
  });
  const group = makeDocumentGroup(document, [page2, page9]);
  const result = makeStageResult([group], {
    stageId: "stage-repeat",
    query: "invite",
    matchedDocumentCount: 1,
    matchedLocationCount: 2,
    totalOccurrences: 3,
    removedDocumentCount: 0,
    scopeDocumentCount: 1,
  });
  return { document, page2, page9, one, two, three, result };
}

/**
 * doc-a has two solo excerpts (keys 7, 9); doc-b and doc-c share excerpt 55;
 * doc-b has solo 60; doc-c has solo 61.
 */
function foldingFixture() {
  const alpha = makeDocument("doc-a", "alpha.docx", { relativePath: "briefings/alpha.docx" });
  const beta = makeDocument("doc-b", "beta.pdf", {
    format: "pdf",
    extension: "pdf",
    relativePath: "briefings/nested/beta.pdf",
  });
  const gamma = makeDocument("doc-c", "gamma.txt", {
    format: "txt",
    extension: "txt",
    relativePath: "briefings/gamma.txt",
  });
  const a7First = makeOccurrence({ excerptKey: 7, rawStart: 0, contextBefore: "alpha one " });
  const a9First = makeOccurrence({ excerptKey: 9, rawStart: 20, indexAtLocation: 2, contextBefore: "alpha two " });
  const a7Repeat = makeOccurrence({ excerptKey: 7, rawStart: 40, indexAtLocation: 3, contextBefore: "alpha one " });
  const a9Elsewhere = makeOccurrence({ excerptKey: 9, rawStart: 10, contextBefore: "alpha two " });
  const aLoc1 = makeLocation(101, [a7First, a9First, a7Repeat], { locatorLabel: "Paragraph 1" });
  const aLoc2 = makeLocation(103, [a9Elsewhere], { locatorLabel: "Paragraph 4" });

  const b55 = makeOccurrence({
    excerptKey: 55,
    rawStart: 0,
    matchedText: "shared",
    contextBefore: "the ",
    contextAfter: " passage",
  });
  const b60First = makeOccurrence({ excerptKey: 60, rawStart: 30, contextBefore: "beta only " });
  const b60Second = makeOccurrence({ excerptKey: 60, rawStart: 50, contextBefore: "beta only " });
  const bLoc1 = makeLocation(201, [b55, b60First], {
    locator: { kind: "pdf_page", page: 2 },
    locatorLabel: "PDF p.2",
  });
  const bLoc2 = makeLocation(203, [b60Second], {
    locator: { kind: "pdf_page", page: 5 },
    locatorLabel: "PDF p.5",
  });

  const c55 = makeOccurrence({
    excerptKey: 55,
    rawStart: 5,
    matchedText: "shared",
    contextBefore: "the ",
    contextAfter: " passage",
  });
  const c61 = makeOccurrence({ excerptKey: 61, rawStart: 25, contextBefore: "gamma only " });
  const cLoc = makeLocation(301, [c55, c61], {
    locator: { kind: "text_lines", start_line: 3, end_line: 3 },
    locatorLabel: "Line 3",
  });
  const groups = [
    makeDocumentGroup(alpha, [aLoc1, aLoc2]),
    makeDocumentGroup(beta, [bLoc1, bLoc2]),
    makeDocumentGroup(gamma, [cLoc]),
  ];
  const result = makeStageResult(groups, {
    stageId: "stage-fold",
    query: "shared",
    matchedDocumentCount: 3,
    matchedLocationCount: 5,
    totalOccurrences: 9,
    removedDocumentCount: 0,
    scopeDocumentCount: 3,
  });
  return {
    alpha,
    beta,
    gamma,
    groups,
    result,
    a7First,
    a7Repeat,
    a9First,
    a9Elsewhere,
    b55,
    b60First,
    b60Second,
    c55,
    c61,
  };
}

function manyDocuments(count: number): StageResult {
  const groups: DocumentHitGroup[] = Array.from({ length: count }, (_, index) => {
    const number = String(index + 1).padStart(2, "0");
    const document = makeDocument(`doc-${number}`, `file-${number}.pdf`, {
      format: "pdf",
      extension: "pdf",
      relativePath: `deep/folder-${number}/file-${number}.pdf`,
    });
    return makeDocumentGroup(document, [
      makeLocation(1000 + index, [makeOccurrence({ excerptKey: 5, rawStart: index * 10 })], {
        locator: { kind: "pdf_page", page: 1 },
        locatorLabel: "PDF p.1",
      }),
    ]);
  });
  return makeStageResult(groups, {
    matchedDocumentCount: count,
    matchedLocationCount: count,
    totalOccurrences: count,
    removedDocumentCount: 0,
    scopeDocumentCount: count,
  });
}

/* ------------------------------------------------------------------ *
 * Default preference in the rendered list
 * ------------------------------------------------------------------ */

describe("v0.4.1 ResultsList default view", () => {
  it.each([
    ["absent", null],
    ["invalid", "sideways"],
    ["empty", ""],
  ])("renders By document for an %s preference without writing storage", (_label, stored) => {
    if (stored !== null) window.localStorage.setItem(RESULTS_VIEW_STORAGE_KEY, stored);
    const setItem = vi.spyOn(Storage.prototype, "setItem");
    const { result } = foldingFixture();
    render(<ResultsList {...resultsProps(result)} />);

    expect(
      screen.getByText("Matches by document", { selector: ".results-toolbar-label" }),
    ).toBeInTheDocument();
    const group = screen.getByRole("group", { name: "Result view" });
    expect(within(group).getByRole("button", { name: "By document" })).toHaveAttribute(
      "aria-pressed",
      "true",
    );
    expect(screen.getAllByTestId("result-document")).toHaveLength(3);
    expect(screen.queryAllByTestId("result-location")).toHaveLength(0);
    expect(screen.queryByTestId("result-excerpt-file")).toBeNull();
    expect(screen.queryByTestId("result-excerpt")).toBeNull();
    expect(setItem).not.toHaveBeenCalled();
  });

  it("falls back to By document when storage cannot be read", () => {
    vi.spyOn(Storage.prototype, "getItem").mockImplementation(() => {
      throw new DOMException("Storage is blocked", "SecurityError");
    });
    const { result } = pagesTwoTwoNine();
    render(<ResultsList {...resultsProps(result)} />);
    expect(
      screen.getByText("Matches by document", { selector: ".results-toolbar-label" }),
    ).toBeInTheDocument();
    expect(screen.getAllByTestId("result-document")).toHaveLength(1);
    expect(screen.queryByTestId("result-excerpt-file")).toBeNull();
  });

  it("respects an explicitly saved grouped preference", () => {
    window.localStorage.setItem(RESULTS_VIEW_STORAGE_KEY, "grouped");
    const setItem = vi.spyOn(Storage.prototype, "setItem");
    const { result } = foldingFixture();
    render(<ResultsList {...resultsProps(result)} />);
    expect(
      screen.getByText("Grouped excerpts", { selector: ".results-toolbar-label" }),
    ).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Grouped excerpts" })).toHaveAttribute(
      "aria-pressed",
      "true",
    );
    expect(screen.getAllByTestId("result-excerpt-file")).toHaveLength(3);
    expect(screen.queryAllByTestId("result-document")).toHaveLength(0);
    // Only the genuine shared excerpt is a card; every single-file excerpt is folded.
    const cards = screen.getAllByTestId("result-excerpt");
    expect(cards).toHaveLength(1);
    expect(cards[0]).toHaveAttribute("data-excerpt-key", "55");
    expect(setItem).not.toHaveBeenCalled();
  });
});

/* ------------------------------------------------------------------ *
 * Regression: pages 2, 2, 9 -> one file, three matches, two matching pages
 * ------------------------------------------------------------------ */

describe("v0.4.1 pages 2, 2, 9 regression", () => {
  it("By document: one collapsed file, three matches over two pages; page 2 offers both hits and page 9 one", () => {
    const fixture = pagesTwoTwoNine();
    const { result, document, page2, page9, page2First, page2Second, page9Only } = fixture;
    const onSelect = vi.fn();
    const props = resultsProps(result, { onSelectHit: onSelect });
    const view = render(<ResultsList {...props} />);

    // One file, collapsed, with three matches on two pages.
    const headers = screen.getAllByTestId("result-document");
    expect(headers).toHaveLength(1);
    const header = headers[0];
    expect(header).toHaveAttribute("data-document-id", "doc-exam");
    expect(header).toHaveAttribute("data-document-name", "Mock examination.pdf");
    expect(header).toHaveAttribute("aria-expanded", "false");
    expect(header.querySelector(".doc-group-counts strong")?.textContent).toBe("3 matches");
    expect(header.querySelector("[data-testid='result-location-count']")?.textContent).toBe(
      "2 pages",
    );
    expect(header.querySelector(".doc-group-counts")).toHaveAttribute("data-count-matches", "3");
    expect(header.querySelector(".doc-group-counts")).toHaveAttribute("data-count-locations", "2");
    expect(header.querySelector(".result-file-name")?.textContent).toBe("Mock examination.pdf");
    expect(header.querySelector(".result-file-folder")?.textContent).toBe("English / Practice");
    expect(header.querySelector(".result-format-tile")).toHaveTextContent("PDF");
    expect(header).toHaveAttribute("title", document.path);
    // One highlighted, match-centred peek line (first hit).
    const peek = header.querySelector(".doc-group-peek") as HTMLElement;
    expect(peek.querySelector("mark")).toHaveTextContent("HKDSE");
    expect(peek.textContent).toBe("… Performance Plus for the HKDSE syllabus …");
    expect(screen.queryAllByTestId("result-location")).toHaveLength(0);
    expect(rowKeys(view.container)).toEqual(["group-doc-exam"]);

    // Disclosure lists only the two matching pages, once each and in order.
    fireEvent.click(header);
    expect(header).toHaveAttribute("aria-expanded", "true");
    const locations = screen.getAllByTestId("result-location");
    expect(locations).toHaveLength(2);
    expect(locations.map((item) => item.getAttribute("data-locator-label"))).toEqual([
      "PDF p.2",
      "PDF p.9",
    ]);
    expect(new Set(locations.map((item) => item.getAttribute("data-locator-label"))).size).toBe(2);
    expect(rowKeys(view.container)).toEqual([
      "group-doc-exam",
      "location-201",
      "location-209",
    ]);

    // Page 2 offers both hits; each is individually selectable.
    const page2Card = locations[0];
    expect(page2Card).toHaveAttribute("data-card-document", "doc-exam");
    const page2Header = within(page2Card).getByRole("button", {
      name: "PDF p.2, 2 matches. Preview evidence.",
    });
    expect(page2Header).toHaveClass("location-header");
    const page2Lines = within(page2Card)
      .getAllByRole("button")
      .filter((button) => button.classList.contains("snippet-line"));
    expect(page2Lines).toHaveLength(2);
    expect(page2Lines.map((line) => line.querySelector("mark")?.textContent)).toEqual([
      "HKDSE",
      "DSE",
    ]);
    expect(page2Lines.map((line) => line.querySelector(".snippet-number")?.textContent)).toEqual([
      "1",
      "2",
    ]);

    // Page 9 offers its single hit.
    const page9Card = locations[1];
    const page9Header = within(page9Card).getByRole("button", {
      name: "PDF p.9, 1 match. Preview evidence.",
    });
    expect(page9Header).toHaveClass("location-header");
    const page9Lines = within(page9Card)
      .getAllByRole("button")
      .filter((button) => button.classList.contains("snippet-line"));
    expect(page9Lines).toHaveLength(1);
    expect(page9Lines[0].querySelector("mark")?.textContent).toBe("exam");
    expect(page2Card.querySelectorAll(".snippet-line")).toHaveLength(2);
    expect(page9Card.querySelectorAll(".snippet-line")).toHaveLength(1);

    // Selecting each hit opens Read in context at that exact highlight.
    fireEvent.click(page2Lines[0]);
    expect(onSelect).toHaveBeenLastCalledWith(
      selectedHitFor(document, page2, page2First, result),
    );
    let hit = onSelect.mock.calls.at(-1)![0] as SelectedHit;
    expect(hit.blockId).toBe(201);
    expect([hit.focusStart, hit.focusEnd]).toEqual([100, 109]);
    expect(hit.occurrences).toBe(page2.occurrences);

    fireEvent.click(page2Lines[1]);
    expect(onSelect).toHaveBeenLastCalledWith(
      selectedHitFor(document, page2, page2Second, result),
    );
    hit = onSelect.mock.calls.at(-1)![0] as SelectedHit;
    expect(hit.blockId).toBe(201);
    expect([hit.focusStart, hit.focusEnd]).toEqual([400, 409]);

    fireEvent.click(page9Lines[0]);
    expect(onSelect).toHaveBeenLastCalledWith(
      selectedHitFor(document, page9, page9Only, result),
    );
    hit = onSelect.mock.calls.at(-1)![0] as SelectedHit;
    expect(hit.blockId).toBe(209);
    expect([hit.focusStart, hit.focusEnd]).toEqual([900, 909]);
    expect(hit.occurrences).toBe(page9.occurrences);
    expect(hit.document).toBe(document);

    // The page header opens the first occurrence at that page.
    fireEvent.click(page9Header);
    expect(onSelect).toHaveBeenLastCalledWith(
      selectedHitFor(document, page9, page9Only, result),
    );

    // Disclosure did not change the row count or trigger any other page.
    expect(view.container.querySelectorAll(".location-card")).toHaveLength(2);
    expect(view.container.querySelectorAll(".result-virtual-row")).toHaveLength(3);
  });

  it("By document: marks the selected hit inside the expanded card without losing expansion", () => {
    const fixture = pagesTwoTwoNine();
    const { result, page2, page2Second } = fixture;
    const onSelect = vi.fn();
    const props = resultsProps(result, { onSelectHit: onSelect });
    const view = render(<ResultsList {...props} />);
    fireEvent.click(screen.getByTestId("result-document"));
    const page2Card = screen.getAllByTestId("result-location")[0];
    const line = within(page2Card)
      .getAllByRole("button")
      .filter((button) => button.classList.contains("snippet-line"))[1];
    fireEvent.click(line);

    // Simulate the App passing the chosen hit back in (evidence open).
    view.rerender(<ResultsList {...props} selectedHit={selectedHitFor(fixture.document, page2, page2Second, result)} />);
    const stillPage2 = screen.getAllByTestId("result-location")[0];
    expect(stillPage2).toHaveClass("is-selected");
    expect(screen.getByTestId("result-document")).toHaveAttribute("aria-expanded", "true");
    expect(screen.getByTestId("result-document")).toHaveAttribute("aria-current", "true");
    const focused = stillPage2.querySelectorAll(".snippet-line.is-focused");
    expect(focused).toHaveLength(1);
    expect(focused[0]).toHaveAttribute("aria-current", "true");
    expect(focused[0].querySelector("mark")).toHaveTextContent("DSE");
    expect(stillPage2.querySelector(".location-header")).not.toHaveClass("is-selected");

    // Closing the evidence clears the selection styling but keeps the page open.
    view.rerender(<ResultsList {...props} selectedHit={null} />);
    expect(screen.getAllByTestId("result-location")).toHaveLength(2);
    expect(document.querySelectorAll(".location-card.is-selected")).toHaveLength(0);
    expect(document.querySelectorAll(".snippet-line.is-focused")).toHaveLength(0);
    expect(screen.getByTestId("result-document")).toHaveAttribute("aria-expanded", "true");
    expect(screen.getByTestId("result-document")).not.toHaveAttribute("aria-current");
  });

  it("Grouped excerpts: the same 2, 2, 9 hits fold into one file entry and keep all three hits selectable", () => {
    window.localStorage.setItem(RESULTS_VIEW_STORAGE_KEY, "grouped");
    const fixture = pagesTwoTwoNine();
    const { result, document, page2, page9, page2First, page2Second, page9Only } = fixture;
    const onSelect = vi.fn();
    const view = render(<ResultsList {...resultsProps(result, { onSelectHit: onSelect })} />);

    const entry = screen.getByTestId("result-excerpt-file");
    expect(entry).toHaveAttribute("data-document-id", "doc-exam");
    expect(entry).toHaveAttribute("data-excerpt-count", "3");
    expect(entry).toHaveAttribute("data-count-matches", "3");
    expect(entry).toHaveAttribute("data-count-locations", "2");
    expect(entry).toHaveTextContent("3 matches");
    expect(entry).toHaveTextContent("2 pages");
    expect(screen.queryAllByTestId("result-excerpt")).toHaveLength(0);

    fireEvent.click(entry);
    expect(rowKeys(view.container)).toEqual(["excerptfile-doc-exam", "excerpt-10", "excerpt-11", "excerpt-12"]);
    const cards = screen.getAllByTestId("result-excerpt");
    expect(cards).toHaveLength(3);
    expect(cards.map((card) => card.getAttribute("data-excerpt-key"))).toEqual(["10", "11", "12"]);
    for (const card of cards) {
      expect(card).toHaveAttribute("data-excerpt-placement", "inline");
      expect(card).toHaveAttribute("data-card-layout", "one-document");
      expect(card.querySelectorAll(".excerpt-text mark")).toHaveLength(1);
    }
    expect(cards.map((card) => card.querySelector(".excerpt-text mark")?.textContent)).toEqual([
      "HKDSE",
      "DSE",
      "exam",
    ]);
    // Each excerpt keeps its own location chip; page 2 carries two distinct hits
    // because they are two distinct excerpt keys, and each chip is selectable.
    const locatorLabels = cards.map((card) =>
      normalizedText(within(card).getByTestId("result-locator")),
    );
    expect(locatorLabels).toEqual(["PDF p.2", "PDF p.2", "PDF p.9"]);

    fireEvent.click(within(cards[0]).getByTestId("result-locator"));
    expect(onSelect).toHaveBeenLastCalledWith(selectedHitFor(document, page2, page2First, result));
    fireEvent.click(within(cards[1]).getByTestId("result-locator"));
    expect(onSelect).toHaveBeenLastCalledWith(selectedHitFor(document, page2, page2Second, result));
    fireEvent.click(within(cards[2]).getByTestId("result-locator"));
    expect(onSelect).toHaveBeenLastCalledWith(selectedHitFor(document, page9, page9Only, result));
    const hit = onSelect.mock.calls.at(-1)![0] as SelectedHit;
    expect(hit.blockId).toBe(209);
    expect([hit.focusStart, hit.focusEnd]).toEqual([900, 909]);

    // The representative passage of each card also selects that excerpt's first hit.
    fireEvent.click(cards[1].querySelector(".excerpt-passage") as HTMLElement);
    expect(onSelect).toHaveBeenLastCalledWith(selectedHitFor(document, page2, page2Second, result));
  });

  it("Grouped excerpts: repeated hits of one excerpt key across pages 2, 2, 9 keep both pages and every hit", () => {
    window.localStorage.setItem(RESULTS_VIEW_STORAGE_KEY, "grouped");
    const fixture = repeatedExcerptPagesTwoTwoNine();
    const { result, document, page2, page9, one, two, three } = fixture;
    const onSelect = vi.fn();
    render(<ResultsList {...resultsProps(result, { onSelectHit: onSelect })} />);

    const entry = screen.getByTestId("result-excerpt-file");
    expect(entry).toHaveAttribute("data-excerpt-count", "1");
    expect(entry).toHaveAttribute("data-count-matches", "3");
    expect(entry).toHaveAttribute("data-count-locations", "2");
    fireEvent.click(entry);

    // One excerpt key -> one inline card; its locations are once each and the
    // repeated hit at page 2 stays its own control.
    const card = screen.getByTestId("result-excerpt");
    expect(card).toHaveAttribute("data-excerpt-key", "44");
    const locators = within(card).getAllByTestId("result-locator");
    expect(locators.map(normalizedText)).toEqual(["PDF p.2", "PDF p.9"]);
    const extras = within(card).getAllByTestId("result-occurrence");
    expect(extras).toHaveLength(1);
    expect(extras[0]).toHaveAccessibleName("PDF p.2, match 2");

    fireEvent.click(locators[0]);
    expect(onSelect).toHaveBeenLastCalledWith(selectedHitFor(document, page2, one, result));
    fireEvent.click(extras[0]);
    expect(onSelect).toHaveBeenLastCalledWith(selectedHitFor(document, page2, two, result));
    fireEvent.click(locators[1]);
    expect(onSelect).toHaveBeenLastCalledWith(selectedHitFor(document, page9, three, result));
  });
});

/* ------------------------------------------------------------------ *
 * Grouped excerpts folding
 * ------------------------------------------------------------------ */

describe("v0.4.1 Grouped excerpts folding", () => {
  beforeEach(() => {
    window.localStorage.setItem(RESULTS_VIEW_STORAGE_KEY, "grouped");
  });

  it("collects single-file-only excerpt cards per document while keeping the shared group intact", () => {
    const fixture = foldingFixture();
    const { result, alpha, beta, gamma } = fixture;
    const onSelect = vi.fn();
    const view = render(<ResultsList {...resultsProps(result, { onSelectHit: onSelect })} />);

    // First-appearance order: entry A, shared card 55, entry B, entry C.
    expect(rowKeys(view.container)).toEqual([
      "excerptfile-doc-a",
      "excerpt-55",
      "excerptfile-doc-b",
      "excerptfile-doc-c",
    ]);
    const entries = screen.getAllByTestId("result-excerpt-file");
    expect(entries.map((entry) => entry.getAttribute("data-document-id"))).toEqual([
      "doc-a",
      "doc-b",
      "doc-c",
    ]);
    expect(entries.map((entry) => entry.getAttribute("data-excerpt-count"))).toEqual([
      "2",
      "1",
      "1",
    ]);
    expect(entries.map((entry) => entry.getAttribute("data-count-matches"))).toEqual([
      "4",
      "2",
      "1",
    ]);
    expect(entries.map((entry) => entry.getAttribute("data-count-locations"))).toEqual([
      "2",
      "2",
      "1",
    ]);
    expect(entries[0]).toHaveTextContent("4 matches");
    expect(entries[0]).toHaveTextContent("2 locations");
    // Collapsed entries show file identity and a peek line; no excerpt cards yet.
    expect(screen.queryAllByTestId("result-excerpt")).toHaveLength(1);
    expect(entries[0].querySelector(".result-file-name")?.textContent).toBe("alpha.docx");
    expect(entries[0].querySelector(".result-file-folder")?.textContent).toBe("briefings");
    expect(entries[1].querySelector(".result-file-folder")?.textContent).toBe("briefings/nested");
    expect(entries[0].querySelector(".doc-group-peek mark")).toHaveTextContent("invite");
    expect(entries[0]).toHaveAttribute("aria-expanded", "false");

    // The genuine multi-file group is intact: heading, passage, two source files once each.
    const multi = screen.getByTestId("result-excerpt");
    expect(multi).toHaveAttribute("data-excerpt-key", "55");
    expect(multi).toHaveAttribute("data-excerpt-placement", "group");
    expect(multi).toHaveAttribute("data-card-layout", "many-documents");
    expect(multi).toHaveAttribute("data-document-count", "2");
    expect(normalizedText(within(multi).getByTestId("result-excerpt-heading"))).toBe(
      "Same passage in 2 documents",
    );
    const multiItems = within(multi).getAllByTestId("result-file-item");
    expect(multiItems).toHaveLength(2);
    expect(
      multiItems.map((item) => item.querySelector(".result-file-name")?.textContent),
    ).toEqual(["beta.pdf", "gamma.txt"]);
    expect(new Set(multiItems.map((item) => item.getAttribute("data-document-id"))).size).toBe(2);
    expect(within(multi).queryAllByTestId("result-locator")).toHaveLength(0);
    expect(
      multiItems.every(
        (item) =>
          within(item).getByTestId("result-excerpt-source-disclosure").getAttribute("aria-expanded") ===
          "false",
      ),
    ).toBe(true);

    // Expand entry A: its two solo excerpts appear beneath the file, in order.
    fireEvent.click(entries[0]);
    expect(rowKeys(view.container)).toEqual([
      "excerptfile-doc-a",
      "excerpt-7",
      "excerpt-9",
      "excerpt-55",
      "excerptfile-doc-b",
      "excerptfile-doc-c",
    ]);
    const card7 = view.container.querySelector<HTMLElement>(
      ".result-virtual-row[data-row-key='excerpt-7'] [data-testid='result-excerpt']",
    )!;
    const card9 = view.container.querySelector<HTMLElement>(
      ".result-virtual-row[data-row-key='excerpt-9'] [data-testid='result-excerpt']",
    )!;
    expect(card7).toHaveAttribute("data-excerpt-key", "7");
    expect(card7).toHaveAttribute("data-excerpt-placement", "inline");
    expect(card9).toHaveAttribute("data-excerpt-key", "9");
    // Key 7: one location, two individually selectable occurrences.
    expect(within(card7).getAllByTestId("result-locator").map(normalizedText)).toEqual([
      "Paragraph 1",
    ]);
    expect(within(card7).getAllByTestId("result-occurrence")).toHaveLength(1);
    expect(within(card7).getByTestId("result-occurrence")).toHaveAccessibleName(
      "Paragraph 1, match 3",
    );
    // Key 9: two locations, one occurrence each.
    expect(within(card9).getAllByTestId("result-locator").map(normalizedText)).toEqual([
      "Paragraph 1",
      "Paragraph 4",
    ]);
    expect(within(card9).queryAllByTestId("result-occurrence")).toHaveLength(0);

    // Every hit selects its own exact occurrence/block.
    fireEvent.click(within(card7).getAllByTestId("result-locator")[0]);
    let hit = onSelect.mock.calls.at(-1)![0] as SelectedHit;
    expect(hit.document.id).toBe(alpha.id);
    expect(hit.blockId).toBe(101);
    expect(hit.locatorLabel).toBe("Paragraph 1");
    expect([hit.focusStart, hit.focusEnd]).toEqual([fixture.a7First.rawStart, fixture.a7First.rawEnd]);
    // EvidencePane receives the whole block's occurrence list (all hits at
    // Paragraph 1) with focus pinned to the chosen excerpt hit.
    expect(hit.occurrences).toEqual([fixture.a7First, fixture.a9First, fixture.a7Repeat]);
    fireEvent.click(within(card7).getByTestId("result-occurrence"));
    expect((onSelect.mock.calls.at(-1)![0] as SelectedHit).focusStart).toBe(fixture.a7Repeat.rawStart);
    fireEvent.click(within(card9).getAllByTestId("result-locator")[1]);
    expect((onSelect.mock.calls.at(-1)![0] as SelectedHit).blockId).toBe(103);
    expect((onSelect.mock.calls.at(-1)![0] as SelectedHit).focusStart).toBe(fixture.a9Elsewhere.rawStart);

    // Expand entry B: its PDF solo excerpt shows pages 2 and 5.
    const entryB = screen
      .getAllByTestId("result-excerpt-file")
      .find((entry) => entry.getAttribute("data-document-id") === "doc-b")!;
    fireEvent.click(entryB);
    const card60 = view.container.querySelector<HTMLElement>(
      ".result-virtual-row[data-row-key='excerpt-60'] [data-testid='result-excerpt']",
    )!;
    expect(card60).toHaveAttribute("data-excerpt-key", "60");
    expect(within(card60).getAllByTestId("result-locator").map(normalizedText)).toEqual([
      "PDF p.2",
      "PDF p.5",
    ]);
    expect(rowKeys(view.container)).toEqual([
      "excerptfile-doc-a",
      "excerpt-7",
      "excerpt-9",
      "excerpt-55",
      "excerptfile-doc-b",
      "excerpt-60",
      "excerptfile-doc-c",
    ]);

    // The shared card's per-file pages stay behind their own disclosures.
    const openedShared = view.container.querySelector<HTMLElement>(
      ".result-virtual-row[data-row-key='excerpt-55'] [data-testid='result-excerpt']",
    )!;
    const sharedItems = within(openedShared).getAllByTestId("result-file-item");
    fireEvent.click(within(sharedItems[0]).getByTestId("result-excerpt-source-disclosure"));
    expect(within(sharedItems[0]).getAllByTestId("result-locator").map(normalizedText)).toEqual([
      "PDF p.2",
    ]);
    expect(within(sharedItems[1]).queryAllByTestId("result-locator")).toHaveLength(0);
    fireEvent.click(within(sharedItems[1]).getByTestId("result-excerpt-source-disclosure"));
    expect(within(sharedItems[1]).getAllByTestId("result-locator").map(normalizedText)).toEqual([
      "Line 3",
    ]);
    // The shared excerpt hit starts at beta's / gamma's own occurrence.
    fireEvent.click(within(sharedItems[0]).getByTestId("result-locator"));
    expect((onSelect.mock.calls.at(-1)![0] as SelectedHit).document.id).toBe(beta.id);
    fireEvent.click(within(sharedItems[1]).getByTestId("result-locator"));
    const gammaHit = onSelect.mock.calls.at(-1)![0] as SelectedHit;
    expect(gammaHit.document.id).toBe(gamma.id);
    expect(gammaHit.blockId).toBe(301);
    expect(gammaHit.focusStart).toBe(fixture.c55.rawStart);

    // Entry B appears both inside the shared card and as its own folded file entry.
    const allBetaNames = Array.from(view.container.querySelectorAll(".result-file-name"))
      .map((node) => node.textContent)
      .filter((text) => text === "beta.pdf");
    expect(allBetaNames).toHaveLength(2);
  });

  it("keeps every excerpt key, individual hit and file identity for same-named files", () => {
    window.localStorage.setItem(RESULTS_VIEW_STORAGE_KEY, "grouped");
    const left = makeDocument("doc-left", "report.txt", {
      format: "txt",
      extension: "txt",
      relativePath: "term-a/report.txt",
    });
    const right = makeDocument("doc-right", "report.txt", {
      format: "txt",
      extension: "txt",
      relativePath: "term-b/report.txt",
    });
    const leftHit = makeOccurrence({ excerptKey: 1, rawStart: 0, contextBefore: "left " });
    const rightHit = makeOccurrence({ excerptKey: 2, rawStart: 10, contextBefore: "right " });
    const result = makeStageResult(
      [
        makeDocumentGroup(left, [makeLocation(11, [leftHit], { locatorLabel: "Line 1" })]),
        makeDocumentGroup(right, [makeLocation(22, [rightHit], { locatorLabel: "Line 2" })]),
      ],
      { stageId: "stage-same-name" },
    );
    const onSelect = vi.fn();
    const view = render(<ResultsList {...resultsProps(result, { onSelectHit: onSelect })} />);

    const entries = screen.getAllByTestId("result-excerpt-file");
    expect(entries).toHaveLength(2);
    expect(entries.map((entry) => entry.getAttribute("data-document-id"))).toEqual([
      "doc-left",
      "doc-right",
    ]);
    expect(entries.map((entry) => entry.getAttribute("data-document-name"))).toEqual([
      "report.txt",
      "report.txt",
    ]);
    expect(entries.map((entry) => entry.querySelector(".result-file-folder")?.textContent)).toEqual([
      "term-a",
      "term-b",
    ]);
    // Expanding one same-named file never expands the other.
    fireEvent.click(entries[0]);
    expect(entries[0]).toHaveAttribute("aria-expanded", "true");
    expect(entries[1]).toHaveAttribute("aria-expanded", "false");
    expect(rowKeys(view.container)).toEqual([
      "excerptfile-doc-left",
      "excerpt-1",
      "excerptfile-doc-right",
    ]);
    fireEvent.click(within(screen.getByTestId("result-excerpt")).getByTestId("result-locator"));
    const hit = onSelect.mock.calls.at(-1)![0] as SelectedHit;
    expect(hit.document.id).toBe("doc-left");
    expect(hit.document.relativePath).toBe("term-a/report.txt");
    expect(hit.blockId).toBe(11);
    expect(hit.occurrences).toEqual([leftHit]);
    expect(hit.focusStart).toBe(leftHit.rawStart);
  });

  it("keeps compact file identity for extreme names and deep folders in a folded entry", () => {
    const stem = `Quarterly_${"VeryLongSegment".repeat(9)}_Final`;
    const extremeName = `${stem}.pdf`;
    const folder = `deep/${"nested-folder/".repeat(6)}archive`;
    const document = makeDocument("doc-extreme", extremeName, {
      format: "pdf",
      extension: "pdf",
      relativePath: `${folder}/${extremeName}`,
    });
    const occurrence = makeOccurrence({
      excerptKey: 88,
      rawStart: 0,
      matchedText: "evidence",
      contextBefore: "One ",
      contextAfter: " is enough.",
    });
    const result = makeStageResult([
      makeDocumentGroup(document, [
        makeLocation(1, [occurrence], {
          locator: { kind: "pdf_page", page: 4 },
          locatorLabel: "PDF p.4",
        }),
      ]),
    ]);
    render(<ResultsList {...resultsProps(result)} />);

    const entry = screen.getByTestId("result-excerpt-file");
    const name = entry.querySelector(".result-file-name")!;
    expect(name).toHaveClass("is-extreme");
    expect(name.querySelector(".result-file-name-compact")?.textContent).toBe(
      `${stem.slice(0, 24)}…${stem.slice(-10)}.pdf`,
    );
    expect(name.querySelector(".result-file-name-full")?.textContent).toBe(extremeName);
    expect(entry.querySelector(".result-file-folder")?.textContent).toBe(folder);
    expect(entry).toHaveAttribute("title", document.path);
    expect(name).toHaveAttribute("title", document.path);
    // The whole entry is still one native disclosure button with the full name in its accessible name.
    expect(entry.tagName).toBe("BUTTON");
    expect(entry).toHaveAccessibleName(new RegExp(extremeName.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")));
    expect(entry.querySelector(".doc-group-peek")?.textContent).toBe("One evidence is enough.");
    fireEvent.click(entry);
    expect(entry).toHaveAttribute("aria-expanded", "true");
    expect(screen.getByTestId("result-excerpt")).toHaveAttribute("data-excerpt-key", "88");
    expect(within(screen.getByTestId("result-excerpt")).getByTestId("result-locator")).toHaveTextContent(
      "PDF p.4",
    );
  });
});

/* ------------------------------------------------------------------ *
 * Identity, long names and combined ownership in By document
 * ------------------------------------------------------------------ */

describe("v0.4.1 By document identity and accessibility", () => {
  it("keeps same-named files in different folders distinct in rows, disclosure, selection and filtering", () => {
    const second = makeDocument("doc-b", "report.pdf", {
      format: "pdf",
      extension: "pdf",
      relativePath: "2026/term-2/report.pdf",
      path: "C:\\Research\\2026\\term-2\\report.pdf",
    });
    const first = makeDocument("doc-a", "report.pdf", {
      format: "pdf",
      extension: "pdf",
      relativePath: "2026/term-1/report.pdf",
      path: "C:\\Research\\2026\\term-1\\report.pdf",
    });
    const secondHit = makeOccurrence({
      excerptKey: 21,
      rawStart: 0,
      matchedText: "policy",
      contextBefore: "term two ",
      contextAfter: " note",
    });
    const firstHit = makeOccurrence({
      excerptKey: 22,
      rawStart: 0,
      matchedText: "policy",
      contextBefore: "term one ",
      contextAfter: " note",
    });
    const secondLoc = makeLocation(702, [secondHit], {
      locator: { kind: "pdf_page", page: 7 },
      locatorLabel: "PDF p.7",
    });
    const firstLoc = makeLocation(701, [firstHit], {
      locator: { kind: "pdf_page", page: 3 },
      locatorLabel: "PDF p.3",
    });
    // Backend order is [second, first]; the list must keep it.
    const secondGroup = makeDocumentGroup(second, [secondLoc]);
    const firstGroup = makeDocumentGroup(first, [firstLoc]);
    const result = makeStageResult([secondGroup, firstGroup], {
      stageId: "stage-same-names",
      query: "policy",
      matchedDocumentCount: 2,
      matchedLocationCount: 2,
      totalOccurrences: 2,
      removedDocumentCount: 0,
      scopeDocumentCount: 2,
    });
    const view = render(<ResultsList {...resultsProps(result)} />);

    let headers = screen.getAllByTestId("result-document");
    expect(headers).toHaveLength(2);
    expect(headers.map((header) => header.getAttribute("data-document-id"))).toEqual([
      "doc-b",
      "doc-a",
    ]);
    expect(headers.map((header) => header.querySelector(".result-file-folder")?.textContent)).toEqual([
      "2026/term-2",
      "2026/term-1",
    ]);
    expect(headers.map((header) => header.getAttribute("title"))).toEqual([
      second.path,
      first.path,
    ]);
    expect(headers[0].querySelector(".doc-group-peek")?.textContent).toBe("term two policy note");
    expect(headers[1].querySelector(".doc-group-peek")?.textContent).toBe("term one policy note");

    // Expand only the second group (first in backend order): its page 7 appears, never page 3.
    fireEvent.click(headers[0]);
    expect(screen.queryAllByTestId("result-location")).toHaveLength(1);
    expect(screen.getByTestId("result-location")).toHaveAttribute("data-locator-label", "PDF p.7");
    expect(screen.getByTestId("result-location")).toHaveAttribute("data-card-document", "doc-b");
    expect(headers[1]).toHaveAttribute("aria-expanded", "false");

    // Expand the other too: two location rows, each bound to its own file.
    fireEvent.click(headers[1]);
    const locations = screen.getAllByTestId("result-location");
    expect(locations.map((location) => location.getAttribute("data-card-document"))).toEqual([
      "doc-b",
      "doc-a",
    ]);
    expect(locations.map((location) => location.getAttribute("data-locator-label"))).toEqual([
      "PDF p.7",
      "PDF p.3",
    ]);
    expect(rowKeys(view.container)).toEqual([
      "group-doc-b",
      "location-702",
      "group-doc-a",
      "location-701",
    ]);

    // Selecting page 7 vs page 3 returns the matching returned document object.
    const onSelect = vi.fn();
    view.rerender(<ResultsList {...resultsProps(result, { onSelectHit: onSelect })} />);
    // Expansion is component state and survives a rerender with a new handler.
    expect(screen.getAllByTestId("result-location")).toHaveLength(2);
    fireEvent.click(
      within(screen.getAllByTestId("result-location")[0])
        .getAllByRole("button")
        .find((button) => button.classList.contains("snippet-line"))!,
    );
    let hit = onSelect.mock.calls.at(-1)![0] as SelectedHit;
    expect(hit.document.id).toBe("doc-b");
    expect(hit.document.path).toBe(second.path);
    expect(hit.blockId).toBe(702);
    expect(hit.focusStart).toBe(secondHit.rawStart);
    fireEvent.click(
      within(screen.getAllByTestId("result-location")[1])
        .getAllByRole("button")
        .find((button) => button.classList.contains("snippet-line"))!,
    );
    hit = onSelect.mock.calls.at(-1)![0] as SelectedHit;
    expect(hit.document.id).toBe("doc-a");
    expect(hit.document.path).toBe(first.path);
    expect(hit.blockId).toBe(701);

    // Document filter by ID keeps the right same-named file.
    view.rerender(
      <ResultsList {...resultsProps(result, { documentFilter: firstGroup })} />,
    );
    headers = screen.getAllByTestId("result-document");
    expect(headers).toHaveLength(1);
    expect(headers[0]).toHaveAttribute("data-document-id", "doc-a");
    expect(headers[0]).toHaveAttribute("title", first.path);
    // doc-a stays expanded through the filter (identity within the stage).
    expect(screen.getAllByTestId("result-location")).toHaveLength(1);
    expect(screen.getByTestId("result-location")).toHaveAttribute("data-locator-label", "PDF p.3");
  });

  it("keeps extreme names, deep folders and the highlighted context in the DOM on a collapsed compact row", () => {
    const stem = `Quarterly_${"VeryLongSegment".repeat(9)}_Final`;
    const extremeName = `${stem}.docx`;
    const deepFolder = `deep/archive/${"nested-folder/".repeat(6)}`;
    const extremeDocument = makeDocument("doc-extreme", extremeName, {
      relativePath: `${deepFolder}${extremeName}`,
    });
    const occurrence = makeOccurrence({
      excerptKey: 88,
      rawStart: 0,
      matchedText: "中文🚀evidence",
      contextBefore: "前面 ",
      contextAfter: " 后面的上下文",
    });
    const group = makeDocumentGroup(extremeDocument, [
      makeLocation(11, [occurrence], { locatorLabel: "DOCX paragraph 5" }),
    ]);
    const result = makeStageResult([group], {
      query: "中文🚀evidence",
    });
    render(<ResultsList {...resultsProps(result)} />);

    const header = screen.getByTestId("result-document");
    const name = header.querySelector(".result-file-name")!;
    expect(name).toHaveClass("is-extreme");
    const compact = name.querySelector(".result-file-name-compact");
    const full = name.querySelector(".result-file-name-full");
    expect(compact?.textContent).toBe(`${stem.slice(0, 24)}…${stem.slice(-10)}.docx`);
    expect(compact).toHaveAttribute("aria-hidden", "true");
    expect(full?.textContent).toBe(extremeName);
    expect(header).toHaveTextContent(extremeName);
    // Deep folder is complete, wrapping DOM text; full absolute path is the tooltip.
    const folderText = deepFolder.slice(0, -1);
    expect(header.querySelector(".result-file-folder")?.textContent).toBe(folderText);
    expect(header.querySelector(".result-file-folder")).toHaveAttribute("title", extremeDocument.path);
    expect(header).toHaveAttribute("title", extremeDocument.path);
    // Unicode highlight is rendered intact in the peek line, exactly once.
    const marks = header.querySelectorAll(".doc-group-peek mark");
    expect(marks).toHaveLength(1);
    expect(marks[0].textContent).toBe("中文🚀evidence");
    expect(header.querySelector(".doc-group-peek")?.textContent).toBe(
      "前面 中文🚀evidence 后面的上下文",
    );
    expect(header.querySelector(".doc-group-counts strong")?.textContent).toBe("1 match");
    expect(header.querySelector("[data-testid='result-location-count']")?.textContent).toBe(
      "1 location",
    );
    // Accessible name contains full name, folder and context.
    expect(header).toHaveAccessibleName(new RegExp(extremeName.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")));
    expect(header).toHaveAccessibleName(/中文🚀evidence/);

    // Expanding shows the DOCX paragraph label and all highlighted hits.
    fireEvent.click(header);
    const location = screen.getByTestId("result-location");
    expect(location).toHaveAttribute("data-locator-label", "DOCX paragraph 5");
    const snippet = location.querySelector(".snippet-line") as HTMLElement;
    expect(snippet.querySelector("mark")?.textContent).toBe("中文🚀evidence");
    expect(snippet.querySelector(".snippet-text")?.textContent).toBe(
      "前面 中文🚀evidence 后面的上下文",
    );
  });

  it("retains owner badges and discrepancy indicators and propagates combined ownership from every hit", () => {
    window.localStorage.setItem(RESULTS_VIEW_STORAGE_KEY, "by-document");
    const representative = makeDocument("doc-shared", "shared-file.txt", {
      libraryId: "lib-alpha",
      format: "txt",
      extension: "txt",
      relativePath: "joint/shared-file.txt",
    });
    const sole = makeDocument("doc-sole", "beta-only.txt", {
      libraryId: "lib-beta",
      format: "txt",
      extension: "txt",
      relativePath: "beta-only.txt",
    });
    const sharedOccurrence = makeOccurrence({
      excerptKey: 1,
      rawStart: 4,
      rawEnd: 10,
      matchedText: "signal",
      contextBefore: "…the ",
      contextAfter: " is clear…",
    });
    const sharedLocation = makeLocation(31, [sharedOccurrence], {
      locator: { kind: "text_lines", start_line: 1, end_line: 1 },
      locatorLabel: "Line 1",
    });
    const soleOccurrence = makeOccurrence({ excerptKey: 2, rawStart: 0 });
    const soleLocation = makeLocation(32, [soleOccurrence], {
      locator: { kind: "text_lines", start_line: 4, end_line: 4 },
      locatorLabel: "Line 4",
    });
    const sharedGroup = makeDocumentGroup(representative, [sharedLocation]);
    sharedGroup.ownerLibraryIds = ["lib-alpha", "lib-beta"];
    sharedGroup.versionMismatch = true;
    const soleGroup = makeDocumentGroup(sole, [soleLocation]);
    soleGroup.ownerLibraryIds = ["lib-beta"];
    const result = makeStageResult([sharedGroup, soleGroup], {
      stageId: "stage-combined",
      query: "signal",
      scopeDocumentCount: 6,
      removedDocumentCount: 2,
      matchedDocumentCount: 2,
      matchedLocationCount: 2,
      totalOccurrences: 2,
    });
    const libraryNames = { "lib-alpha": "Alpha Library", "lib-beta": "Beta Library" };
    const onSelect = vi.fn();
    const view = render(
      <ResultsList
        {...resultsProps(result, {
          libraryNames,
          scopeLabel: "All libraries",
          onSelectHit: onSelect,
        })}
      />,
    );

    // Scope copy is unchanged and totals come from the result, not from rows.
    expect(screen.getByText(/Searched all/).parentElement).toHaveTextContent(
      "Searched all 6 searchable documents in All libraries",
    );
    expect(screen.getByText("2 documents · 2 matches on 2 locations")).toBeInTheDocument();

    const headers = screen.getAllByTestId("result-document");
    expect(headers).toHaveLength(2);
    expect(
      within(headers[0])
        .getAllByTestId("result-owner-badge")
        .map((badge) => normalizedText(badge)),
    ).toEqual(["Alpha Library", "Beta Library"]);
    expect(within(headers[0]).getByTestId("result-version-flag")).toHaveTextContent(
      "Owner versions differ",
    );
    expect(
      within(headers[1])
        .getAllByTestId("result-owner-badge")
        .map((badge) => normalizedText(badge)),
    ).toEqual(["Beta Library"]);
    expect(within(headers[1]).queryByTestId("result-version-flag")).toBeNull();
    // Badges/indicators stay visible in the collapsed compact row.
    expect(headers[0]).toHaveAttribute("aria-expanded", "false");
    expect(headers[0].querySelector(".result-file-name")?.textContent).toBe("shared-file.txt");
    expect(headers[0].querySelector(".doc-group-peek mark")).toHaveTextContent("signal");

    // Expand shared doc; badges live on the file row only, never repeated per page.
    fireEvent.click(headers[0]);
    const sharedLocationCard = screen.getAllByTestId("result-location")[0];
    expect(within(sharedLocationCard).queryAllByTestId("result-owner-badge")).toHaveLength(0);
    expect(within(sharedLocationCard).queryByTestId("result-version-flag")).toBeNull();

    // A hit from the location header carries the combined owners and mismatch flag.
    fireEvent.click(within(sharedLocationCard).getByRole("button", { name: /Line 1/ }));
    let hit = onSelect.mock.calls.at(-1)![0] as SelectedHit;
    expect(hit.document).toBe(representative);
    expect(hit.ownerLibraryIds).toEqual(["lib-alpha", "lib-beta"]);
    expect(hit.versionMismatch).toBe(true);
    expect(hit.blockId).toBe(31);
    expect([hit.focusStart, hit.focusEnd]).toEqual([4, 10]);

    // A hit from a snippet line carries the same ownership.
    fireEvent.click(sharedLocationCard.querySelector(".snippet-line") as HTMLElement);
    hit = onSelect.mock.calls.at(-1)![0] as SelectedHit;
    expect(hit.ownerLibraryIds).toEqual(["lib-alpha", "lib-beta"]);
    expect(hit.versionMismatch).toBe(true);

    // Sole-owner document carries its single owner and no mismatch flag.
    fireEvent.click(headers[1]);
    const soleCard = screen.getAllByTestId("result-location")[1];
    fireEvent.click(soleCard.querySelector(".snippet-line") as HTMLElement);
    hit = onSelect.mock.calls.at(-1)![0] as SelectedHit;
    expect(hit.document).toBe(sole);
    expect(hit.ownerLibraryIds).toEqual(["lib-beta"]);
    expect(hit.versionMismatch).toBeUndefined();
    expect(view.container.querySelectorAll(".doc-group-peek")).toHaveLength(0);
  });

  it("renders headline totals verbatim instead of recomputing them from visible rows", () => {
    // A synthetic mismatch between result totals and rows proves presentation
    // never rewrites backend counts (Harborlight parity is checked on the backend).
    const groups = manyDocuments(2).groups;
    const result = makeStageResult(groups, {
      matchedDocumentCount: 9,
      matchedLocationCount: 7,
      totalOccurrences: 7,
      scopeDocumentCount: 12,
      removedDocumentCount: 3,
    });
    render(<ResultsList {...resultsProps(result)} />);
    // 9 matched of 12 candidates with 3 removed -> 25% narrower; all headline
    // numbers come straight from the returned StageResult.
    expect(screen.getByRole("heading", { level: 2 }).textContent).toBe(
      "9 documents · 7 matches on 7 locations",
    );
    expect(screen.getByText(/25% narrower/)).toBeInTheDocument();
    expect(screen.getByText("9 documents · 7 matches on 7 locations")).toBeInTheDocument();
    expect(screen.getByText(/Searched all/).parentElement).toHaveTextContent(
      "Searched all 12 searchable documents",
    );
    // Only the two returned rows are drawn; their own counts are untouched.
    const headers = screen.getAllByTestId("result-document");
    expect(headers).toHaveLength(2);
    expect(headers.map((header) => header.querySelector(".doc-group-counts strong")?.textContent)).toEqual([
      "1 match",
      "1 match",
    ]);
  });
});

/* ------------------------------------------------------------------ *
 * Snapshot: Back/Escape restores opener state, expansion and scroll
 * ------------------------------------------------------------------ */

describe("v0.4.1 ResultsList snapshot and restoration", () => {
  function twoDocFixture() {
    const alpha = makeDocument("doc-alpha", "alpha.docx", {
      relativePath: "first/alpha.docx",
    });
    const beta = makeDocument("doc-beta", "beta.pdf", {
      format: "pdf",
      extension: "pdf",
      relativePath: "second/beta.pdf",
    });
    const alphaHit = makeOccurrence({ excerptKey: 1, rawStart: 0 });
    const alphaSecond = makeOccurrence({ excerptKey: 2, rawStart: 30 });
    const betaHit = makeOccurrence({ excerptKey: 3, rawStart: 0, matchedText: "beta" });
    const alphaLoc = makeLocation(41, [alphaHit], { locatorLabel: "Paragraph 1" });
    const alphaLoc2 = makeLocation(42, [alphaSecond], { locatorLabel: "Paragraph 2" });
    const betaLoc = makeLocation(43, [betaHit], {
      locator: { kind: "pdf_page", page: 4 },
      locatorLabel: "PDF p.4",
    });
    const result = makeStageResult(
      [
        makeDocumentGroup(alpha, [alphaLoc, alphaLoc2]),
        makeDocumentGroup(beta, [betaLoc]),
      ],
      { stageId: "stage-snap", query: "invite" },
    );
    return { alpha, beta, alphaHit, alphaSecond, betaHit, alphaLoc, alphaLoc2, betaLoc, result };
  }

  it("emits disclosure and scroll state, keeps it through evidence Back and restores it on remount", () => {
    const { result, beta, betaLoc, betaHit, alpha } = twoDocFixture();
    let latest: ResultsListSnapshot | null = null;
    const onSnapshot = (snapshot: ResultsListSnapshot) => {
      latest = snapshot;
    };
    const onSelect = vi.fn();
    const view = render(
      <ResultsList
        {...resultsProps(result, {
          onSelectHit: onSelect,
          resultsSnapshot: null,
          onResultsSnapshotChange: onSnapshot,
        })}
      />,
    );

    // No auto-expansion and nothing emitted before any interaction.
    expect(latest).toBeNull();
    const scrollEl = view.container.querySelector<HTMLElement>(".results-scroll")!;
    scrollEl.scrollTop = 240;
    fireEvent.scroll(scrollEl);
    expect(latest).not.toBeNull();
    expect(latest!.stageId).toBe("stage-snap");
    expect(latest!.scrollTop).toBe(240);
    expect(latest!.expandedDocumentIds).toEqual([]);

    // Expand beta: the snapshot records the returned document ID only.
    const headers = screen.getAllByTestId("result-document");
    fireEvent.click(headers[1]);
    expect(headers[1]).toHaveAttribute("aria-expanded", "true");
    expect(latest!.expandedDocumentIds).toEqual(["doc-beta"]);
    expect(latest!.scrollTop).toBe(240);
    expect(latest!.expandedExcerptFileIds).toEqual([]);
    expect(latest!.expandedExcerptSourceKeys).toEqual([]);

    // Select the beta hit: the existing Read in context callback still fires
    // with the exact hit, and the snapshot is emitted with the live scroll.
    const location = screen.getByTestId("result-location");
    fireEvent.click(location.querySelector(".snippet-line") as HTMLElement);
    expect(onSelect).toHaveBeenCalledTimes(1);
    expect(onSelect).toHaveBeenLastCalledWith(selectedHitFor(beta, betaLoc, betaHit, result));
    expect(latest!.expandedDocumentIds).toEqual(["doc-beta"]);
    expect(latest!.scrollTop).toBe(240);

    // Back/Escape while mounted: evidence closes (selectedHit null); expansion
    // and scroll position stay exactly as they were.
    view.rerender(
      <ResultsList
        {...resultsProps(result, {
          selectedHit: selectedHitFor(beta, betaLoc, betaHit, result),
          resultsSnapshot: latest,
          onResultsSnapshotChange: onSnapshot,
        })}
      />,
    );
    expect(screen.getByTestId("result-location").querySelector(".snippet-line")).toHaveClass(
      "is-focused",
    );
    view.rerender(
      <ResultsList
        {...resultsProps(result, {
          selectedHit: null,
          resultsSnapshot: latest,
          onResultsSnapshotChange: onSnapshot,
        })}
      />,
    );
    expect(screen.getAllByTestId("result-document")).toHaveLength(2);
    const betaHeader = screen.getAllByTestId("result-document")[1];
    expect(betaHeader).toHaveAttribute("aria-expanded", "true");
    expect(screen.getAllByTestId("result-location")).toHaveLength(1);
    expect(view.container.querySelector<HTMLElement>(".results-scroll")).toBe(scrollEl);
    expect(scrollEl.scrollTop).toBe(240);

    // If the list is remounted (e.g. a layout change), the snapshot restores
    // expansion and scroll for the same stage/result content.
    view.unmount();
    const remounted = render(
      <ResultsList
        {...resultsProps(result, {
          resultsSnapshot: latest,
          onResultsSnapshotChange: onSnapshot,
        })}
      />,
    );
    const restoredHeaders = screen.getAllByTestId("result-document");
    expect(restoredHeaders[0]).toHaveAttribute("aria-expanded", "false");
    expect(restoredHeaders[1]).toHaveAttribute("aria-expanded", "true");
    expect(screen.getAllByTestId("result-location")).toHaveLength(1);
    expect(screen.getByTestId("result-location")).toHaveAttribute(
      "data-card-document",
      "doc-beta",
    );
    expect(remounted.container.querySelector<HTMLElement>(".results-scroll")!.scrollTop).toBe(240);

    // A snapshot for another stage or another result content is ignored.
    remounted.unmount();
    const otherStage = render(
      <ResultsList
        {...resultsProps(result, {
          resultsSnapshot: { ...latest!, stageId: "stage-other" },
        })}
      />,
    );
    expect(
      screen.getAllByTestId("result-document").every((header) => header.getAttribute("aria-expanded") === "false"),
    ).toBe(true);
    expect(otherStage.container.querySelector<HTMLElement>(".results-scroll")!.scrollTop).toBe(0);
    otherStage.unmount();

    const edited = render(
      <ResultsList
        {...resultsProps({ ...result, query: "edited query" }, {
          resultsSnapshot: latest,
        })}
      />,
    );
    expect(
      screen.getAllByTestId("result-document").every((header) => header.getAttribute("aria-expanded") === "false"),
    ).toBe(true);
    expect(edited.container.querySelector<HTMLElement>(".results-scroll")!.scrollTop).toBe(0);
    void alpha;
  });

  it("restores grouped file-entry and source disclosures from the snapshot", () => {
    window.localStorage.setItem(RESULTS_VIEW_STORAGE_KEY, "grouped");
    const fixture = foldingFixture();
    let latest: ResultsListSnapshot | null = null;
    const onSnapshot = (snapshot: ResultsListSnapshot) => {
      latest = snapshot;
    };
    const props = resultsProps(fixture.result, {
      resultsSnapshot: null,
      onResultsSnapshotChange: onSnapshot,
    });
    const view = render(<ResultsList {...props} />);

    // Expand entry A and beta's source in the shared card.
    fireEvent.click(
      screen.getAllByTestId("result-excerpt-file").find((entry) => entry.getAttribute("data-document-id") === "doc-a")!,
    );
    const multiRow = () =>
      view.container.querySelector<HTMLElement>(
        ".result-virtual-row[data-row-key='excerpt-55'] [data-testid='result-excerpt']",
      )!;
    const betaItem = within(multiRow()).getAllByTestId("result-file-item")[0];
    fireEvent.click(within(betaItem).getByTestId("result-excerpt-source-disclosure"));
    expect(latest).not.toBeNull();
    expect(latest!.expandedExcerptFileIds).toEqual(["doc-a"]);
    expect(latest!.expandedExcerptSourceKeys).toEqual(["55\u0000doc-b"]);
    expect(rowKeys(view.container)).toEqual([
      "excerptfile-doc-a",
      "excerpt-7",
      "excerpt-9",
      "excerpt-55",
      "excerptfile-doc-b",
      "excerptfile-doc-c",
    ]);
    expect(within(betaItem).getAllByTestId("result-locator")).toHaveLength(1);

    // Remount with the snapshot: both disclosures come back open.
    view.unmount();
    const restored = render(
      <ResultsList
        {...resultsProps(fixture.result, {
          resultsSnapshot: latest,
          onResultsSnapshotChange: onSnapshot,
        })}
      />,
    );
    const entries = screen.getAllByTestId("result-excerpt-file");
    expect(entries[0]).toHaveAttribute("aria-expanded", "true");
    expect(entries[1]).toHaveAttribute("aria-expanded", "false");
    const restoredMulti = restored.container.querySelector<HTMLElement>(
      ".result-virtual-row[data-row-key='excerpt-55'] [data-testid='result-excerpt']",
    )!;
    expect(restoredMulti).not.toBeNull();
    const restoredBeta = within(restoredMulti).getAllByTestId("result-file-item")[0];
    expect(within(restoredBeta).getByTestId("result-excerpt-source-disclosure")).toHaveAttribute(
      "aria-expanded",
      "true",
    );
    expect(within(restoredBeta).getAllByTestId("result-locator").map(normalizedText)).toEqual([
      "PDF p.2",
    ]);
    // Restored inline excerpt cards for entry A are back too.
    expect(restored.container.querySelector(".result-virtual-row[data-row-key='excerpt-7']")).not.toBeNull();
    expect(rowKeys(restored.container)).toEqual([
      "excerptfile-doc-a",
      "excerpt-7",
      "excerpt-9",
      "excerpt-55",
      "excerptfile-doc-b",
      "excerptfile-doc-c",
    ]);
    // The view preference is still the stored grouped choice, never rewritten by restoration.
    expect(window.localStorage.getItem(RESULTS_VIEW_STORAGE_KEY)).toBe("grouped");
  });

  it("never writes storage or calls a missing snapshot callback during disclosure", () => {
    window.localStorage.setItem(RESULTS_VIEW_STORAGE_KEY, "by-document");
    const setItem = vi.spyOn(Storage.prototype, "setItem");
    const { result } = twoDocFixture();
    render(<ResultsList {...resultsProps(result)} />);
    fireEvent.click(screen.getAllByTestId("result-document")[0]);
    expect(screen.getAllByTestId("result-location")).toHaveLength(2);
    fireEvent.click(screen.getAllByTestId("result-document")[0]);
    expect(screen.queryAllByTestId("result-location")).toHaveLength(0);
    expect(setItem).not.toHaveBeenCalled();
  });
});

/* ------------------------------------------------------------------ *
 * Virtualization: scrolling, large sets, resize, repeated navigation
 * ------------------------------------------------------------------ */

describe("v0.4.1 ResultsList virtualized list", () => {
  it("virtualizes a large collapsed set and renders later documents after scrolling", async () => {
    testViewportHeight = 260;
    const result = manyDocuments(40);
    const view = render(<ResultsList {...resultsProps(result)} />);

    const renderedIds = () =>
      screen.getAllByTestId("result-document").map((header) => header.getAttribute("data-document-id"));
    const initial = renderedIds();
    expect(initial.length).toBeGreaterThan(0);
    expect(initial.length).toBeLessThan(40);
    expect(initial[0]).toBe("doc-01");
    expect(initial).not.toContain("doc-40");
    // Collapsed large set: no auto-expansion anywhere in the virtual window.
    expect(screen.queryAllByTestId("result-location")).toHaveLength(0);
    // The virtual spacer accounts for all 40 documents.
    const spacer = view.container.querySelector<HTMLElement>(".results-virtual")!;
    expect(parseFloat(spacer.style.height)).toBeGreaterThanOrEqual(40 * 70);

    const scrollEl = view.container.querySelector<HTMLElement>(".results-scroll")!;
    scrollEl.scrollTop = 40 * 70 - 260;
    await act(async () => {
      fireEvent.scroll(scrollEl);
    });
    await waitFor(() => {
      const ids = renderedIds();
      expect(ids).toContain("doc-40");
      expect(ids).not.toContain("doc-01");
    });
    // Still a bounded window, not all 40 rows.
    expect(renderedIds().length).toBeLessThan(40);
    // Order is preserved in the virtual window (ascending document numbers).
    const ids = renderedIds();
    expect([...ids].sort()).toEqual(ids);

    // Back at the top the first documents return.
    scrollEl.scrollTop = 0;
    await act(async () => {
      fireEvent.scroll(scrollEl);
    });
    await waitFor(() => {
      expect(renderedIds()).toContain("doc-01");
    });
  });

  it("keeps expanded location rows virtualized and in order in a large set", async () => {
    testViewportHeight = 320;
    const result = manyDocuments(30);
    const view = render(<ResultsList {...resultsProps(result)} />);
    // Expand the first document: one joined location row follows its header.
    fireEvent.click(screen.getAllByTestId("result-document")[0]);
    expect(screen.getAllByTestId("result-location")).toHaveLength(1);
    expect(rowKeys(view.container).slice(0, 2)).toEqual(["group-doc-01", "location-1000"]);
    // Scroll to the bottom: the tail rows render, the head rows unmount.
    const scrollEl = view.container.querySelector<HTMLElement>(".results-scroll")!;
    scrollEl.scrollTop = 30 * 76;
    await act(async () => {
      fireEvent.scroll(scrollEl);
    });
    await waitFor(() => {
      const ids = screen.getAllByTestId("result-document").map((header) => header.getAttribute("data-document-id"));
      expect(ids).toContain("doc-30");
    });
    await waitFor(() => {
      expect(screen.queryByTestId("result-location")).toBeNull();
    });
  });

  it("re-measures the virtual window when the results area is resized", async () => {
    interface ObserverRecord {
      element: Element;
      callback: () => void;
    }
    const records: ObserverRecord[] = [];
    class FakeResizeObserver {
      private readonly callback: () => void;
      constructor(callback: () => void) {
        this.callback = callback;
      }
      observe(element: Element): void {
        records.push({ element, callback: this.callback });
      }
      unobserve(): void {}
      disconnect(): void {}
    }
    (window as unknown as Record<string, unknown>).ResizeObserver = FakeResizeObserver;

    testViewportHeight = 200;
    const result = manyDocuments(40);
    const view = render(<ResultsList {...resultsProps(result)} />);
    const renderedCount = () => screen.getAllByTestId("result-document").length;
    const compactCount = renderedCount();
    expect(compactCount).toBeLessThan(40);

    // Grow the results area: the scroll element's ResizeObserver fires and
    // more rows enter the virtual window.
    testViewportHeight = 3200;
    act(() => {
      for (const record of records) {
        if (record.element.classList.contains("results-scroll")) record.callback();
      }
    });
    await waitFor(() => {
      expect(renderedCount()).toBeGreaterThan(compactCount);
    });
    expect(renderedCount()).toBe(40);

    // Shrink again: the window contracts instead of leaving stale rows.
    testViewportHeight = 200;
    act(() => {
      for (const record of records) {
        if (record.element.classList.contains("results-scroll")) record.callback();
      }
    });
    await waitFor(() => {
      expect(renderedCount()).toBeLessThan(40);
    });
  });

  it("starts a different stage collapsed at the top and keeps earlier expansion scoped to its stage", () => {
    const first = manyDocuments(4);
    first.stageId = "stage-one";
    const view = render(<ResultsList {...resultsProps(first)} />);
    fireEvent.click(screen.getAllByTestId("result-document")[1]);
    expect(screen.getAllByTestId("result-location")).toHaveLength(1);
    const scrollEl = view.container.querySelector<HTMLElement>(".results-scroll")!;
    scrollEl.scrollTop = 150;
    fireEvent.scroll(scrollEl);

    // Navigate to a different search stage.
    const second = manyDocuments(5);
    second.stageId = "stage-two";
    view.rerender(<ResultsList {...resultsProps(second)} />);
    expect(screen.getAllByTestId("result-document")).toHaveLength(5);
    expect(
      screen
        .getAllByTestId("result-document")
        .every((header) => header.getAttribute("aria-expanded") === "false"),
    ).toBe(true);
    expect(screen.queryAllByTestId("result-location")).toHaveLength(0);
    expect(view.container.querySelector<HTMLElement>(".results-scroll")!.scrollTop).toBe(0);
    expect(rowKeys(view.container)[0]).toBe("group-doc-01");

    // Returning to the first stage starts collapsed again unless the caller
    // restores its snapshot through the optional props.
    view.rerender(<ResultsList {...resultsProps(first)} />);
    expect(
      screen
        .getAllByTestId("result-document")
        .every((header) => header.getAttribute("aria-expanded") === "false"),
    ).toBe(true);
    expect(screen.queryAllByTestId("result-location")).toHaveLength(0);
  });
});
