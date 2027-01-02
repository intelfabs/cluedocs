import { cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { Sidebar } from "../components/Sidebar";
import { CombinedHome } from "../components/CombinedHome";
import { CombinedWorkspaceHeader } from "../components/CombinedWorkspaceHeader";
import { SearchComposer, type SearchComposerScope } from "../components/SearchComposer";
import { ResultsList } from "../components/ResultsList";
import { EvidencePane, type SelectedHit } from "../components/EvidencePane";
import { SearchTree } from "../components/SearchTree";
import type {
  BlockPreview,
  CombinedOverview,
  CoverageSummary,
  DocumentHitGroup,
  InvestigationSummary,
  LibrarySummary,
  StageRecord,
  StageResult,
} from "../types";
import {
  makeDocument,
  makeDocumentGroup,
  makeLocation,
  makeOccurrence,
  makeStageResult,
} from "./resultFixtures";

const originalClientHeight = Object.getOwnPropertyDescriptor(HTMLElement.prototype, "clientHeight");
const originalClientWidth = Object.getOwnPropertyDescriptor(HTMLElement.prototype, "clientWidth");
const originalOffsetHeight = Object.getOwnPropertyDescriptor(HTMLElement.prototype, "offsetHeight");

beforeEach(() => {
  window.localStorage.clear();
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
      return this.classList?.contains("result-virtual-row") ? 160 : 0;
    },
  });
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

afterAll(() => {
  for (const [name, descriptor] of [
    ["clientHeight", originalClientHeight],
    ["clientWidth", originalClientWidth],
    ["offsetHeight", originalOffsetHeight],
  ] as const) {
    if (descriptor) Object.defineProperty(HTMLElement.prototype, name, descriptor);
    else delete (HTMLElement.prototype as unknown as Record<string, unknown>)[name];
  }
});

function makeLibrary(id: string, name: string, searchable = 3): LibrarySummary {
  const coverage: CoverageSummary = {
    searchable,
    noText: 0,
    encrypted: 0,
    corrupt: 0,
    unsupported: 0,
    excluded: 0,
    unavailable: 0,
    pending: 0,
    changed: 0,
    missing: 0,
    totalDocuments: searchable,
    totalLocations: searchable,
    totalBytes: 512,
  };
  return {
    id,
    name,
    createdAt: "2026-12-27T00:00:00.000Z",
    updatedAt: "2026-12-27T00:00:00.000Z",
    indexRevision: 1,
    sourceCount: 1,
    lastIndexedAt: null,
    coverage,
  };
}

function makeSummary(
  id: string,
  libraryId: string | null,
  name: string,
  ownerKind: InvestigationSummary["ownerKind"] = libraryId === null ? "all_libraries" : "library",
): InvestigationSummary {
  return {
    id,
    libraryId,
    libraryName: ownerKind === "all_libraries" ? "All libraries" : "Research",
    ownerKind,
    name,
    searchCount: 2,
    createdAt: "2026-12-27T00:00:00.000Z",
    updatedAt: "2026-12-27T00:00:00.000Z",
  };
}

function makeOverview(overrides: Partial<CombinedOverview> = {}): CombinedOverview {
  return {
    memberLibraryIds: ["lib-a", "lib-b"],
    libraryCount: 2,
    searchableDocuments: 6,
    sourceRegistrations: 4,
    distinctSourcePaths: 3,
    pathFallbackDocuments: 2,
    coverage: {
      searchable: 6,
      noText: 0,
      encrypted: 0,
      corrupt: 0,
      unsupported: 0,
      excluded: 0,
      unavailable: 0,
      pending: 2,
      changed: 1,
      missing: 0,
      totalDocuments: 10,
      totalLocations: 14,
      totalBytes: 2048,
    },
    mixedStatuses: [
      {
        representativeDocumentId: "doc-shared",
        displayName: "shared.txt",
        relativePath: "shared/shared.txt",
        status: "indexed",
        versionMismatch: true,
        owners: [
          { libraryId: "lib-a", documentId: "doc-a-shared", status: "indexed" },
          { libraryId: "lib-b", documentId: "doc-b-shared", status: "pending" },
        ],
      },
    ],
    ...overrides,
  };
}

const alpha = makeLibrary("lib-a", "Alpha");
const beta = makeLibrary("lib-b", "Beta");

function sidebarProps(overrides: Record<string, unknown> = {}) {
  return {
    libraries: [alpha] as LibrarySummary[],
    investigations: [] as InvestigationSummary[],
    activeLibraryId: "lib-a" as string | null,
    activeInvestigationId: null as string | null,
    version: "0.3.0",
    onNewInvestigation: vi.fn(),
    onAddSources: vi.fn(),
    onNewLibrary: vi.fn(),
    onSelectLibrary: vi.fn(),
    onSelectAllLibraries: vi.fn(),
    onSelectInvestigation: vi.fn(),
    ...overrides,
  };
}

describe("Sidebar All libraries navigation", () => {
  it("pins All libraries above the members only with at least two libraries and keeps it out of the physical count", () => {
    const onSelectAllLibraries = vi.fn();
    const props = sidebarProps({ onSelectAllLibraries });
    const { rerender } = render(<Sidebar {...props} />);
    expect(screen.queryByTestId("sidebar-all-libraries")).toBeNull();
    expect(document.querySelector(".sidebar-count")).toHaveTextContent("1");

    rerender(
      <Sidebar
        {...props}
        libraries={[alpha, beta]}
        combinedSearchable={6}
        activeScope={{ kind: "all_libraries" }}
      />,
    );
    const combined = screen.getByTestId("sidebar-all-libraries");
    expect(document.querySelector(".sidebar-count")).toHaveTextContent("2");
    const combinedButton = within(combined).getByRole("button", { name: /^All libraries/ });
    expect(combinedButton).toHaveTextContent("Combined · 2 libraries · 6 searchable documents");
    expect(combinedButton).toHaveAttribute("aria-current", "page");
    expect(combinedButton).toHaveClass("is-selected");
    // Pinned above the first physical member group.
    const firstLibraryGroup = document.querySelector(".library-group");
    expect(firstLibraryGroup).not.toBeNull();
    expect(
      combined.compareDocumentPosition(firstLibraryGroup as Node) & Node.DOCUMENT_POSITION_FOLLOWING,
    ).toBeTruthy();
    // No rename/delete/add/source-management actions live on the combined view.
    expect(
      within(combined).queryByRole("button", { name: /rename|delete|add source|add to combined|new library/i }),
    ).toBeNull();

    fireEvent.click(combinedButton);
    expect(onSelectAllLibraries).toHaveBeenCalledTimes(1);
    // Physical member rows still exist and are not the current page.
    const alphaRow = screen.getByRole("button", { name: /^Alpha/ });
    expect(alphaRow).not.toHaveAttribute("aria-current");
  });

  it("groups combined saved searches under All libraries with its own disclosure and keeps member searches under their library", () => {
    const alphaSearch = makeSummary("inv-alpha", "lib-a", "Alpha tree");
    const combinedSearch = makeSummary("inv-combined", null, "Combined tree");
    const betaSearch = makeSummary("inv-beta", "lib-b", "Beta tree");
    const onSelectInvestigation = vi.fn();
    render(
      <Sidebar
        {...sidebarProps({
          libraries: [alpha, beta],
          investigations: [combinedSearch, alphaSearch, betaSearch],
          activeScope: { kind: "all_libraries" },
          activeInvestigationId: "inv-combined",
          onSelectInvestigation,
        })}
      />,
    );
    const combined = screen.getByTestId("sidebar-all-libraries");
    // Its own disclosure, closed or open depending on follow-active; the list is
    // separate from the member libraries.
    const disclosure = within(combined).getByRole("button", {
      name: /saved searches for All libraries/,
    });
    if (disclosure.getAttribute("aria-expanded") === "false") fireEvent.click(disclosure);
    expect(disclosure).toHaveAttribute("aria-expanded", "true");
    const combinedList = screen.getByRole("list", { name: "Saved searches in All libraries" });
    expect(within(combinedList).getByRole("button", { name: /^Combined tree/ })).toHaveAttribute(
      "aria-current",
      "page",
    );
    expect(within(combinedList).queryByRole("button", { name: /^Alpha tree/ })).toBeNull();
    // A combined saved search is current while All libraries stays the active context.
    const allLibrariesRow = within(combined).getByRole("button", { name: /^All libraries/ });
    expect(allLibrariesRow).not.toHaveAttribute("aria-current");
    expect(allLibrariesRow).toHaveClass("is-context");
    // Physical searches remain under their own member.
    const alphaGroup = screen.getByRole("list", { name: "Saved searches in Alpha" });
    expect(within(alphaGroup).getByRole("button", { name: /^Alpha tree/ })).toBeInTheDocument();
    expect(within(alphaGroup).queryByRole("button", { name: /^Combined tree/ })).toBeNull();
    fireEvent.click(within(combinedList).getByRole("button", { name: /^Combined tree/ }));
    expect(onSelectInvestigation).toHaveBeenCalledWith("inv-combined");
  });

  it("hides the combined entry and its saved searches below two libraries", () => {
    render(
      <Sidebar
        {...sidebarProps({
          libraries: [alpha],
          investigations: [makeSummary("inv-combined", null, "Combined tree")],
          activeScope: { kind: "all_libraries" },
        })}
      />,
    );
    expect(screen.queryByTestId("sidebar-all-libraries")).toBeNull();
    expect(screen.queryByRole("list", { name: "Saved searches in All libraries" })).toBeNull();
    expect(screen.queryByRole("button", { name: /^Combined tree/ })).toBeNull();
  });
});

describe("CombinedHome", () => {
  it("shows aggregate coverage, waiting, path fallback, mixed statuses and only combined recent searches", () => {
    const onRefreshAll = vi.fn();
    const onOpenInvestigation = vi.fn();
    const overview = makeOverview();
    render(
      <CombinedHome
        overview={overview}
        libraries={[alpha, beta]}
        libraryNames={{ "lib-a": "Alpha", "lib-b": "Beta" }}
        investigations={[
          makeSummary("inv-physical", "lib-a", "Alpha tree"),
          makeSummary("inv-combined", null, "Combined tree"),
        ]}
        composer={<div data-testid="combined-composer-slot" />}
        busy={false}
        refreshing={false}
        onRefreshAll={onRefreshAll}
        onAddSources={vi.fn()}
        onOpenInvestigation={onOpenInvestigation}
      />,
    );
    const home = screen.getByTestId("combined-home");
    expect(within(home).getByTestId("combined-composer-slot")).toBeInTheDocument();
    expect(home).toHaveTextContent("6 documents ready to search");
    expect(home).toHaveTextContent("3 new or changed files waiting across All libraries");
    expect(home).toHaveTextContent("2 pending · 1 changed");
    expect(home).toHaveTextContent("2.0 KB of file bytes, counted once per document");
    expect(home).toHaveTextContent("3 distinct source paths · registrations are counted separately");
    expect(home).toHaveTextContent("Alpha · Beta");
    // Waiting = pending + changed, not totalDocuments - searchable.
    expect(home).toHaveTextContent("3 files");
    expect(home).toHaveTextContent("4 files");
    expect(within(home).getByTestId("combined-path-fallback")).toHaveTextContent(
      "2 documents matched by resolved path only",
    );

    const mixed = within(home).getByTestId("combined-mixed-document");
    expect(mixed).toHaveTextContent("shared.txt");
    expect(mixed).toHaveTextContent("shared/shared.txt");
    const chips = within(mixed).getAllByTestId("combined-owner-chip");
    expect(chips.map((chip) => chip.textContent)).toEqual([
      "Alpha · Searchable",
      "Beta · Waiting to index",
    ]);
    expect(chips[0]).toHaveAttribute("data-status", "indexed");
    expect(chips[1]).toHaveAttribute("data-status", "pending");
    expect(mixed).toHaveTextContent("Counted as: Searchable");
    expect(within(mixed).getByTestId("combined-mixed-version-flag")).toHaveTextContent(
      "Owner versions differ",
    );

    // Only combined-scope saved searches are recent here.
    expect(within(home).getByRole("button", { name: /Combined tree/ })).toBeInTheDocument();
    expect(within(home).queryByRole("button", { name: /Alpha tree/ })).toBeNull();
    fireEvent.click(within(home).getByRole("button", { name: /Combined tree/ }));
    expect(onOpenInvestigation).toHaveBeenCalledWith("inv-combined");

    const refreshButtons = within(home).getAllByRole("button", { name: /Refresh All libraries/ });
    expect(refreshButtons.length).toBeGreaterThanOrEqual(1);
    fireEvent.click(refreshButtons[0]);
    expect(onRefreshAll).toHaveBeenCalledTimes(1);
  });

  it("treats pending + changed as waiting even when nothing is searchable yet and offers Refresh All libraries", () => {
    const onRefreshAll = vi.fn();
    const overview = makeOverview({
      searchableDocuments: 0,
      pathFallbackDocuments: 0,
      mixedStatuses: [],
      coverage: {
        ...makeOverview().coverage,
        searchable: 0,
        pending: 2,
        changed: 0,
        totalDocuments: 2,
        totalLocations: 0,
      },
    });
    render(
      <CombinedHome
        overview={overview}
        libraries={[alpha, beta]}
        libraryNames={{ "lib-a": "Alpha", "lib-b": "Beta" }}
        investigations={[]}
        composer={null}
        busy={false}
        refreshing={false}
        onRefreshAll={onRefreshAll}
        onAddSources={vi.fn()}
        onOpenInvestigation={vi.fn()}
      />,
    );
    expect(screen.getByText(/2 files are waiting to be indexed in All libraries/)).toBeInTheDocument();
    expect(
      screen.getByText(/Refresh All libraries to build the local index for their text/),
    ).toBeInTheDocument();
    fireEvent.click(screen.getAllByRole("button", { name: /Refresh All libraries/ })[0]);
    expect(onRefreshAll).toHaveBeenCalledTimes(1);
  });
});

describe("CombinedWorkspaceHeader", () => {
  it("renders the All libraries title, aggregate counts and the Refresh All libraries control", () => {
    const onRefreshAll = vi.fn();
    const onAddSources = vi.fn();
    const overview = makeOverview();
    const { rerender } = render(
      <CombinedWorkspaceHeader
        overview={overview}
        busy={false}
        refreshing={false}
        onAddSources={onAddSources}
        onRefreshAll={onRefreshAll}
      />,
    );
    expect(screen.getByRole("heading", { level: 1, name: "All libraries" })).toBeInTheDocument();
    const summary = screen.getByTestId("combined-coverage-summary");
    expect(summary).toHaveTextContent("6 searchable");
    expect(summary).toHaveTextContent("3 waiting");
    expect(summary).toHaveTextContent("4 not searchable");
    expect(summary).toHaveTextContent("2 libraries");
    expect(summary).toHaveTextContent("4 source registrations");
    const refresh = screen.getByRole("button", { name: /Refresh All libraries/ });
    fireEvent.click(refresh);
    expect(onRefreshAll).toHaveBeenCalledTimes(1);
    const addFiles = screen.getByRole("button", { name: /Add files or folders/ });
    expect(addFiles).toHaveAttribute("title", "Add files or folders to a library");
    fireEvent.click(addFiles);
    expect(onAddSources).toHaveBeenCalledTimes(1);

    rerender(
      <CombinedWorkspaceHeader
        overview={overview}
        busy
        refreshing
        onAddSources={onAddSources}
        onRefreshAll={onRefreshAll}
      />,
    );
    expect(screen.getByRole("button", { name: /Refreshing…/ })).toBeDisabled();
    expect(screen.getByRole("button", { name: /Add files or folders/ })).toBeDisabled();
  });
});

function composerProps(scope: SearchComposerScope, overrides: Record<string, unknown> = {}) {
  return {
    query: "letter",
    onQueryChange: vi.fn(),
    mode: "exact" as const,
    onModeChange: vi.fn(),
    matchCase: false,
    onMatchCaseChange: vi.fn(),
    onSubmit: vi.fn(),
    primaryLabel: "Find in all indexed documents",
    scope,
    inputRef: { current: null },
    ...overrides,
  };
}

describe("SearchComposer combined scope copy", () => {
  it("says All N documents · All libraries for the static global scope", () => {
    render(
      <SearchComposer
        {...composerProps({ kind: "global", searchable: 9, ownerLabel: "All libraries" })}
      />,
    );
    expect(screen.getByText("All 9 documents · All libraries")).toBeInTheDocument();
  });

  it("labels the editing scope with All libraries", () => {
    render(<SearchComposer {...composerProps({ kind: "editing", count: 2, ownerLabel: "All libraries" })} />);
    expect(screen.getByText("Same scope · 2 documents · All libraries")).toBeInTheDocument();
  });

  it("offers Search All libraries in the narrowed scope popover", () => {
    const onGlobalSubmit = vi.fn();
    render(
      <SearchComposer
        {...composerProps(
          { kind: "documents", count: 2, query: "signal", searchable: 9, ownerLabel: "All libraries" },
          { onGlobalSubmit, globalActionLabel: "Search All libraries" },
        )}
      />,
    );
    fireEvent.click(screen.getByRole("button", { name: "Inside 2 documents" }));
    const menu = screen.getByRole("dialog", { name: "Search scope" });
    expect(within(menu).getByText("Search All libraries")).toBeInTheDocument();
    expect(within(menu).getByText("All 9 searchable documents in All libraries")).toBeInTheDocument();
    fireEvent.click(within(menu).getByText("Search All libraries"));
    expect(onGlobalSubmit).toHaveBeenCalledTimes(1);
  });

  it("keeps the physical library popover wording unchanged", () => {
    const onGlobalSubmit = vi.fn();
    render(
      <SearchComposer
        {...composerProps(
          { kind: "documents", count: 2, query: "signal", searchable: 9 },
          { onGlobalSubmit },
        )}
      />,
    );
    fireEvent.click(screen.getByRole("button", { name: "Inside 2 documents" }));
    const menu = screen.getByRole("dialog", { name: "Search scope" });
    expect(within(menu).getByText("Search entire library")).toBeInTheDocument();
    expect(within(menu).getByText("All 9 searchable documents")).toBeInTheDocument();
    expect(within(menu).queryByText(/All libraries/)).toBeNull();
  });
});

function signalOccurrence(excerptKey: number, rawStart: number) {
  return makeOccurrence({
    excerptKey,
    rawStart,
    rawEnd: rawStart + "signal".length,
    matchedText: "signal",
    contextBefore: "… ",
    contextAfter: " …",
  });
}

/** Six-document overlap fixture: A owns a, b, c, shared; B owns shared, d, e. */
function overlapGroups(): DocumentHitGroup[] {
  const doc = (id: string, name: string, libraryId: string) =>
    makeDocument(id, name, {
      libraryId,
      format: "txt",
      extension: "txt",
      relativePath: name,
    });
  const a = makeDocumentGroup(doc("doc-a", "a.txt", "lib-a"), [
    makeLocation(1, [signalOccurrence(11, 0)], { locatorLabel: "Line 1" }),
  ]);
  a.ownerLibraryIds = ["lib-a"];
  const b = makeDocumentGroup(doc("doc-b", "b.txt", "lib-a"), [
    makeLocation(2, [signalOccurrence(12, 0), signalOccurrence(12, 7)], {
      locatorLabel: "Line 1",
    }),
  ]);
  b.ownerLibraryIds = ["lib-a"];
  const shared = makeDocumentGroup(doc("doc-shared", "shared.txt", "lib-a"), [
    makeLocation(3, [signalOccurrence(13, 0)], { locatorLabel: "Line 1" }),
    makeLocation(4, [signalOccurrence(13, 8)], { locatorLabel: "Line 3" }),
  ]);
  shared.ownerLibraryIds = ["lib-a", "lib-b"];
  shared.versionMismatch = true;
  const d = makeDocumentGroup(doc("doc-d", "d.txt", "lib-b"), [
    makeLocation(5, [signalOccurrence(15, 0)], { locatorLabel: "Line 1" }),
  ]);
  d.ownerLibraryIds = ["lib-b"];
  return [a, b, shared, d];
}

const libraryNames = { "lib-a": "Alpha", "lib-b": "Beta" };

function overlapResult(overrides: Partial<StageResult> = {}): StageResult {
  return makeStageResult(overlapGroups(), {
    query: "signal",
    stageId: "stage-all",
    scopeKind: "library",
    scopeDocumentCount: 6,
    matchedDocumentCount: 4,
    matchedLocationCount: 5,
    totalOccurrences: 6,
    removedDocumentCount: 2,
    ...overrides,
  });
}

function resultsProps(result: StageResult, overrides: Record<string, unknown> = {}) {
  return {
    result,
    stages: [] as StageRecord[],
    selectedHit: null as SelectedHit | null,
    onSelectHit: vi.fn(),
    onEditStep: vi.fn(),
    onSearchEntireLibrary: vi.fn(),
    globalSearchBusy: false,
    controlsDisabled: false,
    documentFilter: null,
    onClearDocumentFilter: vi.fn(),
    libraryNames,
    scopeLabel: "All libraries",
    ...overrides,
  };
}

describe("Combined results", () => {
  it("uses All libraries copy for the scope line and shows owner badges and version flags on one row per file", () => {
    render(<ResultsList {...resultsProps(overlapResult())} />);
    expect(screen.getByText(/Searched all/).parentElement).toHaveTextContent(
      "Searched all 6 searchable documents in All libraries",
    );
    expect(document.querySelector(".result-subline")).toHaveTextContent("2 removed");
    // The default By document view has one selectable file header per matched
    // document id; ownership is repeated on that file's single row.
    const rows = screen.getAllByTestId("result-document");
    expect(rows).toHaveLength(4);
    const rowFor = (name: string) =>
      rows.find((row) => row.getAttribute("data-document-name") === name) as HTMLElement;
    const sharedRow = rowFor("shared.txt");
    const sharedBadges = within(sharedRow).getAllByTestId("result-owner-badge");
    expect(sharedBadges.map((badge) => badge.textContent)).toEqual(["Alpha", "Beta"]);
    expect(within(sharedRow).getByTestId("result-version-flag")).toHaveTextContent(
      "Owner versions differ",
    );
    const aRow = rowFor("a.txt");
    expect(within(aRow).getAllByTestId("result-owner-badge").map((badge) => badge.textContent)).toEqual([
      "Alpha",
    ]);
    expect(within(aRow).queryByTestId("result-version-flag")).toBeNull();
    const dBadges = within(rowFor("d.txt")).getAllByTestId("result-owner-badge");
    expect(dBadges.map((badge) => badge.textContent)).toEqual(["Beta"]);
    // Shared has two selectable locations revealed beneath its single file row.
    fireEvent.click(sharedRow);
    expect(screen.getAllByTestId("result-location")).toHaveLength(2);
    expect(screen.getAllByTestId("result-document")).toHaveLength(4);
    // Six candidate documents: c and e did not match and have no rows.
    expect(screen.queryByText("c.txt")).toBeNull();
    expect(screen.queryByText("e.txt")).toBeNull();
  });

  it("propagates owners and the representative document/block/focus into a grouped file-row hit", () => {
    const onSelectHit = vi.fn();
    render(<ResultsList {...resultsProps(overlapResult(), { onSelectHit })} />);
    fireEvent.click(screen.getByRole("button", { name: "Grouped excerpts" }));
    const sharedEntry = screen
      .getAllByTestId("result-excerpt-file")
      .find((row) => row.getAttribute("data-document-name") === "shared.txt") as HTMLElement;
    fireEvent.click(sharedEntry);
    const sharedExcerpt = document.querySelector(
      '[data-testid="result-excerpt"][data-excerpt-key="13"]',
    ) as HTMLElement;
    fireEvent.click(within(sharedExcerpt).getByTestId("result-excerpt-passage"));
    expect(onSelectHit).toHaveBeenCalledTimes(1);
    const hit = onSelectHit.mock.calls[0][0] as SelectedHit;
    expect(hit.document.id).toBe("doc-shared");
    expect(hit.document.libraryId).toBe("lib-a");
    expect(hit.blockId).toBe(3);
    expect(hit.focusStart).toBe(0);
    expect(hit.focusEnd).toBe("signal".length);
    expect(hit.ownerLibraryIds).toEqual(["lib-a", "lib-b"]);
    expect(hit.versionMismatch).toBe(true);
    expect(hit.stageId).toBe("stage-all");
    // Selecting a physical-only grouped file carries its own single owner and no mismatch.
    const dEntry = screen
      .getAllByTestId("result-excerpt-file")
      .find((row) => row.getAttribute("data-document-name") === "d.txt") as HTMLElement;
    fireEvent.click(dEntry);
    const dExcerpt = document.querySelector(
      '[data-testid="result-excerpt"][data-excerpt-key="15"]',
    ) as HTMLElement;
    fireEvent.click(within(dExcerpt).getByTestId("result-excerpt-passage"));
    const second = onSelectHit.mock.calls[1][0] as SelectedHit;
    expect(second.document.id).toBe("doc-d");
    expect(second.ownerLibraryIds).toEqual(["lib-b"]);
    expect(second.versionMismatch).toBeUndefined();
  });

  it("shows owner badges on By-document headers and propagates owners from locations", () => {
    const onSelectHit = vi.fn();
    render(<ResultsList {...resultsProps(overlapResult(), { onSelectHit })} />);
    const headers = screen.getAllByTestId("result-document");
    expect(headers).toHaveLength(4);
    const sharedHeader = headers.find(
      (header) => header.getAttribute("data-document-name") === "shared.txt",
    ) as HTMLElement;
    expect(
      within(sharedHeader).getAllByTestId("result-owner-badge").map((badge) => badge.textContent),
    ).toEqual(["Alpha", "Beta"]);
    expect(within(sharedHeader).getByTestId("result-version-flag")).toBeInTheDocument();
    // v0.4.1 starts collapsed; expand the shared file and click its location.
    fireEvent.click(sharedHeader);
    const locations = screen.getAllByTestId("result-location");
    const sharedLocation = locations.find(
      (location) => location.getAttribute("data-card-document") === "doc-shared",
    ) as HTMLElement;
    fireEvent.click(sharedLocation.querySelector(".location-header") as HTMLElement);
    expect(onSelectHit).toHaveBeenCalledTimes(1);
    const hit = onSelectHit.mock.calls[0][0] as SelectedHit;
    expect(hit.document.id).toBe("doc-shared");
    expect(hit.ownerLibraryIds).toEqual(["lib-a", "lib-b"]);
    expect(hit.versionMismatch).toBe(true);
  });

  it("uses All libraries copy for zero results and for the global action", () => {
    const onSearchEntireLibrary = vi.fn();
    render(
      <ResultsList
        {...resultsProps(
          overlapResult({
            groups: [],
            matchedDocumentCount: 0,
            matchedLocationCount: 0,
            totalOccurrences: 0,
            removedDocumentCount: 6,
          }),
          { onSearchEntireLibrary },
        )}
      />,
    );
    expect(
      screen.getByRole("heading", { name: "No matches in All libraries" }),
    ).toBeInTheDocument();
    expect(document.querySelector(".no-results")).toHaveTextContent(
      "across the full extracted text of 6 documents in All libraries",
    );
    // The entire-library action belongs to narrowed searches, not the root.
    expect(screen.queryByRole("button", { name: "Search All libraries" })).toBeNull();
  });

  it("labels the narrowed combined zero-results action and hint with All libraries", () => {
    const onSearchEntireLibrary = vi.fn();
    render(
      <ResultsList
        {...resultsProps(
          overlapResult({
            scopeKind: "documents",
            groups: [],
            scopeDocumentCount: 2,
            matchedDocumentCount: 0,
            matchedLocationCount: 0,
            totalOccurrences: 0,
            removedDocumentCount: 2,
          }),
          { onSearchEntireLibrary },
        )}
      />,
    );
    expect(
      screen.getByRole("heading", { name: "No matches in these 2 documents" }),
    ).toBeInTheDocument();
    expect(
      screen.getByText("The wording may exist elsewhere in All libraries, outside this narrowed set."),
    ).toBeInTheDocument();
    expect(
      screen.getByText(
        "Searching All libraries adds a new branch from All documents. This branch stays in the tree.",
      ),
    ).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Search All libraries" }));
    expect(onSearchEntireLibrary).toHaveBeenCalledTimes(1);
  });

  it("keeps the physical zero-results wording unchanged when no combined scope label is supplied", () => {
    render(
      <ResultsList
        {...resultsProps(
          overlapResult({
            groups: [],
            matchedDocumentCount: 0,
            matchedLocationCount: 0,
            totalOccurrences: 0,
            removedDocumentCount: 6,
          }),
          { scopeLabel: undefined, libraryNames: undefined },
        )}
      />,
    );
    expect(
      screen.getByRole("heading", { name: "No matches in the entire library" }),
    ).toBeInTheDocument();
    expect(document.querySelector(".no-results")).toHaveTextContent(
      "across the full extracted text of 6 documents. No document matched.",
    );
  });
});

function evidenceHit(overrides: Partial<SelectedHit> = {}): SelectedHit {
  const document = makeDocument("doc-shared", "shared.txt", {
    libraryId: "lib-a",
    format: "txt",
    extension: "txt",
    relativePath: "shared.txt",
  });
  const occurrence = signalOccurrence(13, 0);
  return {
    blockId: 3,
    document,
    locator: { kind: "text_lines", start_line: 1, end_line: 1 },
    locatorLabel: "Line 1",
    heading: null,
    occurrences: [occurrence],
    focusStart: occurrence.rawStart,
    focusEnd: occurrence.rawEnd,
    stageId: "stage-all",
    query: "signal",
    mode: "exact",
    matchCase: false,
    ownerLibraryIds: ["lib-a", "lib-b"],
    versionMismatch: true,
    ...overrides,
  };
}

function evidencePreview(document = evidenceHit().document): BlockPreview {
  return {
    blockId: 3,
    documentId: document.id,
    ordinal: 1,
    locator: { kind: "text_lines", start_line: 1, end_line: 1 },
    locatorLabel: "Line 1",
    heading: null,
    rawText: "signal here",
    document,
  };
}

describe("EvidencePane owner badges", () => {
  it("shows every owning library and the version mismatch flag from the SelectedHit", () => {
    const hit = evidenceHit();
    render(
      <EvidencePane
        hit={hit}
        preview={evidencePreview(hit.document)}
        loading={false}
        error={null}
        onClose={vi.fn()}
        onRetry={vi.fn()}
        onOpenOriginal={vi.fn()}
        onRevealOriginal={vi.fn()}
        onOpenPdfPage={vi.fn()}
        onCopyCitation={vi.fn()}
        libraryNames={libraryNames}
      />,
    );
    const badges = screen.getAllByTestId("evidence-owner-badge");
    expect(badges.map((badge) => badge.textContent)).toEqual(["Alpha", "Beta"]);
    expect(badges[0]).toHaveAttribute("data-library-id", "lib-a");
    expect(screen.getByTestId("evidence-version-flag")).toHaveTextContent("Owner versions differ");
    expect(screen.getByTestId("evidence-owners")).toBeInTheDocument();
  });

  it("shows no owner badges for a physical single-library hit", () => {
    render(
      <EvidencePane
        hit={evidenceHit({ ownerLibraryIds: undefined, versionMismatch: undefined })}
        preview={null}
        loading={false}
        error={null}
        onClose={vi.fn()}
        onRetry={vi.fn()}
        onOpenOriginal={vi.fn()}
        onRevealOriginal={vi.fn()}
        onOpenPdfPage={vi.fn()}
        onCopyCitation={vi.fn()}
        libraryNames={libraryNames}
      />,
    );
    expect(screen.queryAllByTestId("evidence-owner-badge")).toHaveLength(0);
    expect(screen.queryByTestId("evidence-owner-badges")).toBeNull();
    expect(screen.queryByTestId("evidence-version-flag")).toBeNull();
  });
});

describe("SearchTree combined labels and owner badges", () => {
  it("uses All libraries in the root title and shows owner badges on matched-document rows", () => {
    const result = overlapResult({ stageId: "stage-a" });
    const stage: StageRecord = {
      id: "stage-a",
      investigationId: "inv-combined",
      position: 1,
      query: "signal",
      mode: "exact",
      matchCase: false,
      scopeKind: "library",
      parentStageId: null,
      scopeDocumentCount: 6,
      timestamp: "2026-12-27T00:00:00.000Z",
      matchedDocumentCount: 4,
      matchedLocationCount: 5,
      totalOccurrences: 6,
      removedDocumentCount: 2,
      formatBreakdown: [],
      libraryIndexRevision: 1,
    };
    render(
      <SearchTree
        stages={[stage]}
        allCount={6}
        activeStageId="stage-a"
        activeResult={result}
        scopeLabel="All libraries"
        libraryNames={libraryNames}
        onSelectRoot={vi.fn()}
        onSelectStage={vi.fn()}
        onSelectDocument={vi.fn()}
      />,
    );
    const root = screen.getByRole("button", { name: /All documents/ });
    expect(root).toHaveAttribute(
      "title",
      "All documents: all 6 searchable documents in All libraries",
    );
    // Matched-document rows for the active search may start collapsed for a
    // large set; 4 documents are within the open default, otherwise open.
    if (screen.queryAllByTestId("tree-owner-badge").length === 0) {
      const disclosure = screen.getByRole("button", {
        name: /matched documents for “Signal”/,
      });
      if (disclosure.getAttribute("aria-expanded") === "false") fireEvent.click(disclosure);
    }
    const rows = screen.getAllByTestId("tree-document");
    expect(rows.length).toBeGreaterThanOrEqual(4);
    const badges = screen.getAllByTestId("tree-owner-badge").map((badge) => badge.textContent);
    expect(badges).toContain("Alpha");
    expect(badges).toContain("Beta");
    expect(screen.getByTestId("tree-version-flag")).toHaveTextContent("Owner versions differ");
  });
});
