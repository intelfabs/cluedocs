import { fireEvent, render, screen, within } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import { Sidebar } from "../components/Sidebar";
import type { InvestigationSummary, LibrarySummary } from "../types";

const coverage = {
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

const library: LibrarySummary = {
  id: "lib-1",
  name: "Research",
  createdAt: "2026-12-27T00:00:00.000Z",
  updatedAt: "2026-12-27T00:00:00.000Z",
  indexRevision: 1,
  sourceCount: 1,
  lastIndexedAt: "2026-12-27T00:00:00.000Z",
  coverage,
};

const investigation: InvestigationSummary = {
  id: "inv-1",
  libraryId: "lib-1",
  libraryName: "Research",
  name: "Campaign wording",
  searchCount: 3,
  createdAt: "2026-12-27T00:00:00.000Z",
  updatedAt: "2026-12-27T00:00:00.000Z",
};

describe("Sidebar", () => {
  it("shows New Search as the primary action with Add Sources directly below it", () => {
    const onNew = vi.fn();
    const onAdd = vi.fn();
    render(
      <Sidebar
        libraries={[library]}
        investigations={[investigation]}
        activeLibraryId="lib-1"
        activeInvestigationId={null}
        version="0.1.1"
        onNewInvestigation={onNew}
        onAddSources={onAdd}
        onSelectLibrary={vi.fn()}
        onSelectInvestigation={vi.fn()}
      />,
    );

    const sidebar = screen.getByRole("complementary", { name: "ClueDocs navigation" });
    const newSearch = within(sidebar).getByRole("button", { name: "New Search" });
    const addSources = within(sidebar).getByRole("button", { name: "Add Sources" });
    expect(newSearch).toBeInTheDocument();
    expect(addSources).toBeInTheDocument();
    // "New Search" stays primary; "Add Sources" is secondary but visible.
    expect(newSearch.className).toContain("new-investigation-button");
    expect(addSources.className).toContain("add-sources-sidebar-button");
    expect(newSearch.querySelector(".lucide-plus")).not.toBeNull();
    expect(addSources.querySelector(".lucide-plus")).not.toBeNull();
    // Add Sources sits directly below New Search in DOM order.
    expect(
      newSearch.compareDocumentPosition(addSources) & Node.DOCUMENT_POSITION_FOLLOWING,
    ).toBeTruthy();
    expect(newSearch.nextElementSibling).toBe(addSources);
    expect(sidebar.textContent).not.toMatch(/New investigation/i);

    fireEvent.click(newSearch);
    fireEvent.click(addSources);
    expect(onNew).toHaveBeenCalledTimes(1);
    expect(onAdd).toHaveBeenCalledTimes(1);
  });

  it("uses plain saved-search language and shows search count and date instead of a final document count", () => {
    render(
      <Sidebar
        libraries={[library]}
        investigations={[investigation]}
        activeLibraryId="lib-1"
        activeInvestigationId="inv-1"
        version="0.1.1"
        onNewInvestigation={vi.fn()}
        onAddSources={vi.fn()}
        onSelectLibrary={vi.fn()}
        onSelectInvestigation={vi.fn()}
      />,
    );

    const sidebar = screen.getByRole("complementary", { name: "ClueDocs navigation" });
    expect(within(sidebar).getByRole("heading", { name: "Saved searches" })).toBeInTheDocument();
    expect(sidebar.textContent).not.toMatch(/Investigations/i);
    const item = within(sidebar).getByRole("button", { name: /Campaign wording/ });
    expect(item).toHaveTextContent("Research · 3 searches");
    expect(item).not.toHaveTextContent(/\bsteps?\b/i);
    expect(item).not.toHaveTextContent(/final/i);
    expect(item.querySelector(".sidebar-item-date")).not.toBeNull();
  });
});
