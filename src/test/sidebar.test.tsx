import type { ComponentProps } from "react";
import { cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import { Sidebar } from "../components/Sidebar";
import type {
  CoverageSummary,
  InvestigationSummary,
  LibrarySummary,
} from "../types";

type SidebarProps = ComponentProps<typeof Sidebar>;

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
  coverageOverrides: Partial<CoverageSummary> = {},
): LibrarySummary {
  return {
    id,
    name,
    createdAt: "2026-12-27T00:00:00.000Z",
    updatedAt: "2026-12-27T00:00:00.000Z",
    indexRevision: 1,
    sourceCount: 1,
    lastIndexedAt: "2026-12-27T00:00:00.000Z",
    coverage: { ...coverage, ...coverageOverrides },
  };
}

function makeInvestigation(
  id: string,
  libraryId: string | null,
  name: string,
  options: {
    libraryName?: string;
    searchCount?: number;
    updatedAt?: string;
    ownerKind?: InvestigationSummary["ownerKind"];
  } = {},
): InvestigationSummary {
  return {
    id,
    libraryId,
    libraryName: options.libraryName ?? (libraryId === null ? "All libraries" : "Research"),
    ownerKind: options.ownerKind ?? (libraryId === null ? "all_libraries" : "library"),
    name,
    searchCount: options.searchCount ?? 3,
    createdAt: "2026-12-27T00:00:00.000Z",
    updatedAt: options.updatedAt ?? "2026-12-27T00:00:00.000Z",
  };
}

function renderSidebar(overrides: Partial<SidebarProps> = {}) {
  const callbacks = {
    onNewInvestigation: vi.fn(),
    onAddSources: vi.fn(),
    onNewLibrary: vi.fn(),
    onSelectLibrary: vi.fn(),
    onSelectInvestigation: vi.fn(),
  };
  const props: SidebarProps = {
    libraries: [makeLibrary("lib-1", "Research")],
    investigations: [makeInvestigation("inv-1", "lib-1", "Campaign wording")],
    activeLibraryId: "lib-1",
    activeInvestigationId: null,
    version: "0.2.1",
    ...callbacks,
    ...overrides,
  };
  const result = render(<Sidebar {...props} />);
  return { ...result, ...callbacks, props };
}

function sidebarElement() {
  return screen.getByRole("complementary", { name: "ClueDocs navigation" });
}

function groupElements(sidebar: HTMLElement) {
  return Array.from(sidebar.querySelectorAll<HTMLElement>(".library-group"));
}

describe("Sidebar", () => {
  it("renders compact New library then New search actions with decorative plus icons", () => {
    const onNewLibrary = vi.fn();
    const onNew = vi.fn();
    const onAddSources = vi.fn();
    renderSidebar({ onNewLibrary, onNewInvestigation: onNew, onAddSources });
    const sidebar = sidebarElement();

    const newLibrary = within(sidebar).getByRole("button", { name: "New library" });
    const newSearch = within(sidebar).getByRole("button", { name: "New search" });
    expect(newLibrary.compareDocumentPosition(newSearch) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(newLibrary.nextElementSibling).toBe(newSearch);
    expect(newLibrary).toHaveClass("sidebar-action", "sidebar-action-primary");
    expect(newSearch).toHaveClass("sidebar-action");
    expect(newSearch).not.toHaveClass("sidebar-action-primary");
    expect(newLibrary).toHaveAttribute("title", "Create a new library");
    expect(newSearch).toHaveAttribute("title", "Start a new search");
    expect(newLibrary.querySelector(".lucide-plus")).not.toBeNull();
    expect(newSearch.querySelector(".lucide-plus")).not.toBeNull();
    expect(newLibrary.querySelector("svg")).toHaveAttribute("aria-hidden", "true");
    expect(newSearch.querySelector("svg")).toHaveAttribute("aria-hidden", "true");

    fireEvent.click(newLibrary);
    fireEvent.click(newSearch);
    expect(onNewLibrary).toHaveBeenCalledTimes(1);
    expect(onNew).toHaveBeenCalledTimes(1);
    expect(onNewLibrary.mock.invocationCallOrder[0]).toBeLessThan(
      onNew.mock.invocationCallOrder[0],
    );
    // The deprecated generic add-source callback is no longer a sidebar action.
    expect(onAddSources).not.toHaveBeenCalled();

    expect(sidebar).toHaveTextContent("ClueDocs");
    expect(sidebar).not.toHaveTextContent("Search. Narrow. Find.");
    expect(within(sidebar).getByText(/Stored only on this PC/)).toBeInTheDocument();
    expect(sidebar.querySelector(".brand-mark")).toHaveAttribute("width", "34");
  });

  it("groups nested searches by library id even when library names match, in backend order", () => {
    const alpha = makeLibrary("lib-alpha", "Research", { searchable: 6223 });
    const beta = makeLibrary("lib-beta", "Research", { pending: 2, changed: 1 });
    const alphaFirst = makeInvestigation("inv-alpha-1", "lib-alpha", "Alpha first", {
      searchCount: 2,
    });
    const alphaSecond = makeInvestigation("inv-alpha-2", "lib-alpha", "Alpha second", {
      searchCount: 4,
    });
    const betaOnly = makeInvestigation("inv-beta-1", "lib-beta", "Beta only");
    const onSelectLibrary = vi.fn();
    const onSelectInvestigation = vi.fn();

    renderSidebar({
      libraries: [alpha, beta],
      // Deliberately interleaved and sharing a display name with the other library.
      investigations: [betaOnly, alphaFirst, alphaSecond],
      activeLibraryId: "lib-alpha",
      activeInvestigationId: null,
      onSelectLibrary,
      onSelectInvestigation,
    });
    const sidebar = sidebarElement();
    const groups = groupElements(sidebar);
    expect(groups).toHaveLength(2);

    const alphaRow = within(groups[0]).getByRole("button", { name: /^Research\b/ });
    const betaRow = within(groups[1]).getByRole("button", { name: /^Research\b/ });
    expect(alphaRow).toHaveTextContent("6,223 docs");
    expect(betaRow).toHaveTextContent("3 waiting");

    const alphaList = within(groups[0]).getByRole("list", {
      name: "Saved searches in Research",
    });
    const alphaItems = within(alphaList).getAllByRole("button");
    expect(alphaItems).toHaveLength(2);
    expect(alphaItems[0]).toHaveTextContent("Alpha first");
    expect(alphaItems[1]).toHaveTextContent("Alpha second");
    expect(alphaItems[0]).toHaveAttribute("title", "Alpha first");

    const alphaMeta = alphaItems[0].querySelector(".sidebar-item-meta");
    expect(alphaMeta).toHaveTextContent(/^2 searches · /);
    expect(alphaMeta).not.toHaveTextContent("Research");
    expect(alphaItems[0]).not.toHaveTextContent("Research");
    expect(alphaItems[0].querySelectorAll(".sidebar-item-meta")).toHaveLength(1);

    const betaToggle = within(groups[1]).getByRole("button", { name: /saved searches/i });
    const betaControls = betaToggle.getAttribute("aria-controls");
    expect(betaControls).toBeTruthy();
    const betaList = document.getElementById(betaControls!);
    expect(betaList).not.toBeNull();
    expect(betaList).toHaveAttribute("hidden");
    expect(within(betaList!).getByRole("button", { name: /^Beta only/, hidden: true })).toBeInTheDocument();
    expect(betaList).not.toHaveTextContent("Alpha first");
    expect(alphaList).not.toHaveTextContent("Beta only");

    fireEvent.click(alphaItems[0]);
    fireEvent.click(betaRow);
    expect(onSelectInvestigation).toHaveBeenCalledWith("inv-alpha-1");
    expect(onSelectLibrary).toHaveBeenCalledWith("lib-beta");
  });

  it("keeps the Libraries heading with its count and no second New library button", () => {
    const onNewLibrary = vi.fn();
    renderSidebar({ onNewLibrary });
    const sidebar = sidebarElement();
    const newLibrary = within(sidebar).getByRole("button", { name: "New library" });
    const heading = within(sidebar).getByRole("heading", { name: "Libraries" });
    const headingRow = sidebar.querySelector(".sidebar-heading-row") as HTMLElement;

    expect(newLibrary).toHaveAttribute("title", "Create a new library");
    expect(newLibrary).toHaveTextContent("New library");
    expect(headingRow.contains(heading)).toBe(true);
    expect(headingRow).toHaveTextContent("Libraries");
    expect(headingRow.querySelector(".sidebar-count")).toHaveTextContent("1");
    expect(within(headingRow).queryByRole("button")).toBeNull();
    expect(newLibrary.querySelector("svg")).toHaveAttribute("aria-hidden", "true");
    expect(sidebar.querySelector(".sidebar-actions")?.contains(newLibrary)).toBe(true);
    // The heading is alone with its count: no leftover action wrapper.
    expect(sidebar.querySelector(".sidebar-heading-actions")).toBeNull();
    expect(sidebar.querySelector(".sidebar-new-library")).toBeNull();

    fireEvent.click(newLibrary);
    expect(onNewLibrary).toHaveBeenCalledTimes(1);

    // The sidebar action stays available during first-run so a named library
    // can be created without using the folder shortcut; the empty heading has
    // no zero count and still no button.
    cleanup();
    render(
      <Sidebar
        libraries={[]}
        investigations={[]}
        activeLibraryId={null}
        activeInvestigationId={null}
        version="0.2.1"
        onNewInvestigation={vi.fn()}
        onAddSources={vi.fn()}
        onNewLibrary={onNewLibrary}
        onSelectLibrary={vi.fn()}
        onSelectInvestigation={vi.fn()}
      />,
    );
    const firstRunSidebar = sidebarElement();
    const firstRunHeadingRow = firstRunSidebar.querySelector(".sidebar-heading-row") as HTMLElement;
    expect(within(firstRunHeadingRow).queryByRole("button")).toBeNull();
    expect(firstRunHeadingRow.querySelector(".sidebar-count")).toBeNull();
    fireEvent.click(within(firstRunSidebar).getByRole("button", { name: "New library" }));
    expect(onNewLibrary).toHaveBeenCalledTimes(2);
  });

  it("starts with only the active library expanded and toggles disclosure without selecting", () => {
    const alpha = makeLibrary("lib-alpha", "Research");
    const beta = makeLibrary("lib-beta", "Research");
    const onSelectLibrary = vi.fn();
    const onSelectInvestigation = vi.fn();
    renderSidebar({
      libraries: [alpha, beta],
      investigations: [
        makeInvestigation("inv-alpha", "lib-alpha", "Alpha search"),
        makeInvestigation("inv-beta", "lib-beta", "Beta search"),
      ],
      activeLibraryId: "lib-alpha",
      onSelectLibrary,
      onSelectInvestigation,
    });
    const sidebar = sidebarElement();
    const groups = groupElements(sidebar);
    const alphaToggle = within(groups[0]).getByRole("button", { name: /saved searches/i });
    const betaToggle = within(groups[1]).getByRole("button", { name: /saved searches/i });

    expect(alphaToggle).toHaveAttribute("aria-expanded", "true");
    expect(betaToggle).toHaveAttribute("aria-expanded", "false");
    expect(alphaToggle).toHaveAttribute(
      "aria-controls",
      within(groups[0]).getByRole("list").id,
    );
    expect(within(groups[0]).getByRole("list")).toBeVisible();
    expect(within(groups[0]).getByRole("button", { name: /^Alpha search/ })).toBeVisible();
    expect(within(groups[1]).getByRole("list", { hidden: true })).not.toBeVisible();
    expect(within(sidebar).queryByRole("button", { name: /^Beta search/ })).toBeNull();

    fireEvent.click(betaToggle);
    expect(betaToggle).toHaveAttribute("aria-expanded", "true");
    expect(betaToggle).toHaveAttribute("aria-controls", within(groups[1]).getByRole("list").id);
    expect(within(groups[1]).getByRole("list")).toBeVisible();
    expect(within(groups[1]).getByRole("button", { name: /^Beta search/ })).toBeVisible();
    expect(alphaToggle).toHaveAttribute("aria-expanded", "true");

    fireEvent.click(alphaToggle);
    expect(alphaToggle).toHaveAttribute("aria-expanded", "false");
    expect(within(groups[0]).getByRole("list", { hidden: true })).not.toBeVisible();
    expect(onSelectLibrary).not.toHaveBeenCalled();
    expect(onSelectInvestigation).not.toHaveBeenCalled();
  });

  it("auto-expands a newly active library when activeLibraryId changes, including for an opened search", () => {
    const alpha = makeLibrary("lib-alpha", "Alpha");
    const beta = makeLibrary("lib-beta", "Beta");
    const props: SidebarProps = {
      libraries: [alpha, beta],
      investigations: [
        makeInvestigation("inv-alpha", "lib-alpha", "Alpha search", { libraryName: "Alpha" }),
        makeInvestigation("inv-beta", "lib-beta", "Beta search", { libraryName: "Beta" }),
      ],
      activeLibraryId: "lib-alpha",
      activeInvestigationId: null,
      version: "0.2.1",
      onNewInvestigation: vi.fn(),
      onAddSources: vi.fn(),
      onNewLibrary: vi.fn(),
      onSelectLibrary: vi.fn(),
      onSelectInvestigation: vi.fn(),
    };
    const { rerender } = render(<Sidebar {...props} />);
    let groups = groupElements(sidebarElement());
    let betaToggle = within(groups[1]).getByRole("button", { name: /saved searches/i });
    expect(betaToggle).toHaveAttribute("aria-expanded", "false");

    // A manual expand then collapse leaves the inactive group closed.
    fireEvent.click(betaToggle);
    expect(betaToggle).toHaveAttribute("aria-expanded", "true");
    fireEvent.click(betaToggle);
    expect(betaToggle).toHaveAttribute("aria-expanded", "false");

    // Opening a saved search in Beta changes activeLibraryId; Beta opens itself.
    rerender(<Sidebar {...props} activeLibraryId="lib-beta" activeInvestigationId="inv-beta" />);
    groups = groupElements(sidebarElement());
    betaToggle = within(groups[1]).getByRole("button", { name: /saved searches/i });
    expect(betaToggle).toHaveAttribute("aria-expanded", "true");
    expect(within(groups[1]).getByRole("list")).toBeVisible();
    expect(within(groups[1]).getByRole("button", { name: /^Beta search/ })).toHaveAttribute(
      "aria-current",
      "page",
    );
    expect(within(groups[1]).getByRole("button", { name: /^Beta 9 docs$/ })).not.toHaveAttribute(
      "aria-current",
    );
    expect(groups[1].querySelector(".library-item")).toHaveClass("is-context");
    expect(groups[1].querySelector(".library-item")).not.toHaveClass("is-selected");
    expect(groups[0].querySelector(".library-item")).not.toHaveClass("is-context");
  });

  it("omits disclosure buttons for libraries without saved searches and preserves the empty state", () => {
    const emptyLibrary = makeLibrary("lib-empty", "Empty shelf", { searchable: 0 });
    const { rerender } = renderSidebar({
      libraries: [emptyLibrary],
      investigations: [],
      activeLibraryId: "lib-empty",
    });
    let sidebar = sidebarElement();
    expect(within(sidebar).getByRole("heading", { name: "Libraries" })).toBeInTheDocument();
    expect(sidebar.querySelector(".sidebar-count")).toHaveTextContent("1");
    expect(within(sidebar).queryByRole("heading", { name: /Saved searches/i })).toBeNull();
    const onlyGroup = groupElements(sidebar)[0];
    expect(within(onlyGroup).queryByRole("button", { name: /saved searches/i })).toBeNull();
    expect(onlyGroup.querySelector(".library-disclosure")).toBeNull();
    expect(onlyGroup.querySelector(".library-disclosure-spacer")).not.toBeNull();
    expect(within(onlyGroup).queryByRole("list")).toBeNull();
    const libraryRow = within(onlyGroup).getByRole("button", { name: /^Empty shelf/ });
    expect(libraryRow).toHaveAttribute("aria-current", "page");
    expect(libraryRow).toHaveClass("is-selected");

    rerender(
      <Sidebar
        libraries={[]}
        investigations={[]}
        activeLibraryId={null}
        activeInvestigationId={null}
        version="0.2.1"
        onNewInvestigation={vi.fn()}
        onAddSources={vi.fn()}
        onNewLibrary={vi.fn()}
        onSelectLibrary={vi.fn()}
        onSelectInvestigation={vi.fn()}
      />,
    );
    sidebar = sidebarElement();
    expect(
      within(sidebar).getByText(
        "Your libraries will appear here after you add your first source.",
      ),
    ).toBeInTheDocument();
    expect(within(sidebar).getByRole("heading", { name: "Libraries" })).toBeInTheDocument();
    expect(sidebar.querySelector(".sidebar-count")).toBeNull();
  });

  it("marks only the open saved search as the current page and never marks the parent library as selected", () => {
    renderSidebar({
      libraries: [makeLibrary("lib-1", "Research"), makeLibrary("lib-2", "Archive")],
      investigations: [
        makeInvestigation("inv-1", "lib-1", "Open search"),
        makeInvestigation("inv-2", "lib-2", "Other search", { libraryName: "Archive" }),
      ],
      activeLibraryId: "lib-1",
      activeInvestigationId: "inv-1",
    });
    const sidebar = sidebarElement();
    const current = sidebar.querySelectorAll('[aria-current="page"]');
    expect(current).toHaveLength(1);
    expect(current[0]).toHaveTextContent("Open search");
    expect(current[0]).toHaveClass("investigation-item", "is-selected");

    const libraryRow = within(sidebar).getByRole("button", { name: /^Research\b/ });
    expect(libraryRow).not.toHaveAttribute("aria-current");
    expect(libraryRow).not.toHaveClass("is-selected");
    expect(libraryRow).toHaveClass("is-context");
    expect(sidebar.querySelectorAll(".sidebar-item.is-selected")).toHaveLength(1);
    expect(
      within(sidebar).getByRole("button", { name: /^Other search/, hidden: true }),
    ).not.toHaveAttribute("aria-current");
  });

  it("marks the active library as the current page when no saved search is open", () => {
    renderSidebar({
      libraries: [makeLibrary("lib-1", "Research"), makeLibrary("lib-2", "Archive")],
      investigations: [makeInvestigation("inv-1", "lib-1", "Saved search")],
      activeLibraryId: "lib-1",
      activeInvestigationId: null,
    });
    const sidebar = sidebarElement();
    const current = sidebar.querySelectorAll('[aria-current="page"]');
    expect(current).toHaveLength(1);
    expect(current[0]).toHaveClass("library-item", "is-selected", "is-context");
    expect(current[0]).toHaveTextContent("Research");
    expect(within(sidebar).getByRole("button", { name: /^Saved search/ })).not.toHaveAttribute(
      "aria-current",
    );
    expect(within(sidebar).getByRole("button", { name: /^Archive\b/ })).not.toHaveAttribute(
      "aria-current",
    );
  });

  it("reflects renamed, added, and deleted searches from refreshed props", () => {
    const alpha = makeLibrary("lib-alpha", "Research");
    const beta = makeLibrary("lib-beta", "Archive");
    const callbacks = {
      onNewInvestigation: vi.fn(),
      onAddSources: vi.fn(),
      onNewLibrary: vi.fn(),
      onSelectLibrary: vi.fn(),
      onSelectInvestigation: vi.fn(),
    };
    const { rerender } = render(
      <Sidebar
        {...callbacks}
        libraries={[alpha, beta]}
        investigations={[
          makeInvestigation("inv-alpha", "lib-alpha", "Old alpha title"),
          makeInvestigation("inv-beta", "lib-beta", "Beta title", { libraryName: "Archive" }),
        ]}
        activeLibraryId="lib-alpha"
        activeInvestigationId={null}
        version="0.2.1"
      />,
    );
    expect(screen.getByRole("button", { name: /^Old alpha title/ })).toBeInTheDocument();

    rerender(
      <Sidebar
        {...callbacks}
        libraries={[alpha]}
        investigations={[
          makeInvestigation("inv-alpha", "lib-alpha", "Renamed alpha title"),
          makeInvestigation("inv-new", "lib-alpha", "Fresh alpha search"),
        ]}
        activeLibraryId="lib-alpha"
        activeInvestigationId={null}
        version="0.2.1"
      />,
    );
    const sidebar = sidebarElement();
    expect(screen.queryByRole("button", { name: /^Old alpha title/ })).toBeNull();
    expect(screen.getByRole("button", { name: /^Renamed alpha title/ })).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /^Beta title/ })).toBeNull();
    expect(screen.queryByRole("button", { name: /^Archive\b/ })).toBeNull();
    const alphaItems = within(
      within(sidebar).getByRole("list", { name: "Saved searches in Research" }),
    ).getAllByRole("button");
    expect(alphaItems.map((item) => item.querySelector(".sidebar-item-title")?.textContent)).toEqual([
      "Renamed alpha title",
      "Fresh alpha search",
    ]);
  });

  it("keeps full long library and search names in title attributes while truncating labels", () => {
    const longLibraryName =
      "A deliberately long library name about regional planning and environmental review";
    const longSearchName =
      "A deliberately long saved search name that cannot fit in a narrow sidebar row";
    renderSidebar({
      libraries: [makeLibrary("lib-long", longLibraryName)],
      investigations: [makeInvestigation("inv-long", "lib-long", longSearchName)],
      activeLibraryId: "lib-long",
    });
    const sidebar = sidebarElement();
    const libraryRow = within(sidebar).getByRole("button", {
      name: new RegExp(`^${longLibraryName}`),
    });
    const searchRow = within(sidebar).getByRole("button", {
      name: new RegExp(`^${longSearchName}`),
    });
    expect(libraryRow).toHaveAttribute("title", longLibraryName);
    expect(searchRow).toHaveAttribute("title", longSearchName);
    expect(libraryRow.querySelector(".sidebar-item-title")).toHaveTextContent(longLibraryName);
    expect(searchRow.querySelector(".sidebar-item-title")).toHaveTextContent(longSearchName);
  });
});
