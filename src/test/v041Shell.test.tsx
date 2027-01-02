import { cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import stylesCss from "../styles.css?raw";
import { Sidebar } from "../components/Sidebar";
import { WorkspaceHeader } from "../components/WorkspaceHeader";
import { CombinedWorkspaceHeader } from "../components/CombinedWorkspaceHeader";
import { CombinedHome } from "../components/CombinedHome";
import { LibraryHome } from "../components/LibraryHome";
import { IndexProgressCard } from "../components/IndexProgressCard";
import type {
  CombinedOverview,
  CoverageSummary,
  IndexProgress,
  InvestigationSummary,
  LibraryDetail,
  LibrarySummary,
  Source,
} from "../types";

/* ------------------------------------------------------------------------- */
/* Fixtures                                                                  */
/* ------------------------------------------------------------------------- */

const baseCoverage: CoverageSummary = {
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
  coverage: Partial<CoverageSummary> = {},
): LibrarySummary {
  return {
    id,
    name,
    createdAt: "2026-12-27T00:00:00.000Z",
    updatedAt: "2026-12-27T00:00:00.000Z",
    indexRevision: 1,
    sourceCount: 2,
    lastIndexedAt: "2026-12-27T00:00:00.000Z",
    coverage: { ...baseCoverage, ...coverage },
  };
}

function makeDetail(
  name: string,
  coverage: Partial<CoverageSummary> = {},
  id = "lib-1",
): LibraryDetail {
  const library = makeLibrary(id, name, coverage);
  return { library, sources: [] as Source[], coverage: library.coverage };
}

function makeOverview(
  coverage: Partial<CoverageSummary> = {},
  overrides: Partial<CombinedOverview> = {},
): CombinedOverview {
  const merged: CoverageSummary = {
    ...baseCoverage,
    searchable: 6,
    pending: 2,
    changed: 1,
    totalDocuments: 10,
    totalLocations: 14,
    totalBytes: 2048,
    ...coverage,
  };
  return {
    memberLibraryIds: ["lib-a", "lib-b"],
    libraryCount: 2,
    searchableDocuments: merged.searchable,
    sourceRegistrations: 4,
    distinctSourcePaths: 3,
    pathFallbackDocuments: 0,
    coverage: merged,
    mixedStatuses: [],
    ...overrides,
  };
}

function makeInvestigation(
  id: string,
  libraryId: string | null,
  name: string,
): InvestigationSummary {
  return {
    id,
    libraryId,
    libraryName: libraryId === null ? "All libraries" : "Research",
    ownerKind: libraryId === null ? "all_libraries" : "library",
    name,
    searchCount: 2,
    createdAt: "2026-12-27T00:00:00.000Z",
    updatedAt: "2026-12-27T00:00:00.000Z",
  };
}

function makeProgress(overrides: Partial<IndexProgress> = {}): IndexProgress {
  return {
    libraryId: "lib-1",
    phase: "indexing",
    total: 10,
    completed: 4,
    unchanged: 0,
    indexed: 4,
    noText: 0,
    skippedOther: 0,
    failed: 0,
    removed: 0,
    currentName: "northstar-engagement.pdf",
    elapsedMs: 4_200,
    message: null,
    ...overrides,
  };
}

/* ------------------------------------------------------------------------- */
/* CSS contract helpers (read the real stylesheet, including at-rules)       */
/* ------------------------------------------------------------------------- */

interface CssRule {
  selector: string;
  body: string;
  /** Enclosing at-rule prelude, or null for top-level rules. */
  at: string | null;
}

function parseCss(source: string): CssRule[] {
  const text = source.replace(/\/\*[\s\S]*?\*\//g, "");
  const rules: CssRule[] = [];

  const blockEnd = (open: number): number => {
    let depth = 0;
    for (let index = open; index < text.length; index += 1) {
      if (text[index] === "{") depth += 1;
      else if (text[index] === "}") {
        depth -= 1;
        if (depth === 0) return index;
      }
    }
    throw new Error("Unbalanced braces in stylesheet");
  };

  const walk = (from: number, to: number, at: string | null) => {
    let cursor = from;
    while (cursor < to) {
      const brace = text.indexOf("{", cursor);
      if (brace === -1 || brace >= to) break;
      const prelude = text.slice(cursor, brace).trim().replace(/\s+/g, " ");
      const close = blockEnd(brace);
      if (prelude.startsWith("@")) {
        if (/^@(media|container|supports|layer)\b/.test(prelude)) {
          walk(brace + 1, close, at ? `${at} && ${prelude}` : prelude);
        }
      } else {
        rules.push({ selector: prelude, body: text.slice(brace + 1, close), at });
      }
      cursor = close + 1;
    }
  };

  walk(0, text.length, null);
  return rules;
}

const cssRules = parseCss(stylesCss);

function declarationsOf(rule: CssRule): Map<string, string> {
  const declarations = new Map<string, string>();
  for (const part of rule.body.split(";")) {
    const colon = part.indexOf(":");
    if (colon < 0) continue;
    declarations.set(
      part.slice(0, colon).trim().toLowerCase(),
      part.slice(colon + 1).trim().replace(/\s+/g, " ").toLowerCase(),
    );
  }
  return declarations;
}

function selectorsOf(rule: CssRule): string[] {
  // A comma inside :not(...) / :is(...) is not expected in the rules we query.
  return rule.selector.split(",").map((part) => part.trim());
}

function rulesFor(selector: string, at: "top" | "any" = "top"): CssRule[] {
  return cssRules.filter(
    (rule) =>
      selectorsOf(rule).includes(selector) && (at === "any" || rule.at === null),
  );
}

/** Merged declarations for one selector, in source order (later rules win). */
function styleOf(selector: string, at: "top" | "any" = "top"): Map<string, string> {
  const merged = new Map<string, string>();
  const matches = rulesFor(selector, at);
  if (matches.length === 0) {
    throw new Error(`No CSS rule found for ${selector}`);
  }
  for (const rule of matches) {
    for (const [property, value] of declarationsOf(rule)) merged.set(property, value);
  }
  return merged;
}

function rulesInAt(selector: string, atFragment: string): CssRule[] {
  return cssRules.filter(
    (rule) =>
      rule.at !== null &&
      rule.at.includes(atFragment) &&
      selectorsOf(rule).includes(selector),
  );
}

/* ------------------------------------------------------------------------- */
/* Contrast helpers (WCAG 2.x relative luminance)                            */
/* ------------------------------------------------------------------------- */

function hexToRgb(hex: string): [number, number, number] {
  const value = hex.replace("#", "");
  const normalized =
    value.length === 3
      ? value
          .split("")
          .map((digit) => digit + digit)
          .join("")
      : value;
  return [0, 2, 4].map((offset) => parseInt(normalized.slice(offset, offset + 2), 16)) as [
    number,
    number,
    number,
  ];
}

function channelLuminance(channel: number): number {
  const value = channel / 255;
  return value <= 0.04045 ? value / 12.92 : ((value + 0.055) / 1.055) ** 2.4;
}

function contrastRatio(foreground: string, background: string): number {
  const luminance = (hex: string) => {
    const [r, g, b] = hexToRgb(hex);
    return (
      0.2126 * channelLuminance(r) +
      0.7152 * channelLuminance(g) +
      0.0722 * channelLuminance(b)
    );
  };
  const one = luminance(foreground);
  const two = luminance(background);
  return (Math.max(one, two) + 0.05) / (Math.min(one, two) + 0.05);
}

function blendOverlay(foreground: string, background: string, alpha: number): string {
  const top = hexToRgb(foreground);
  const bottom = hexToRgb(background);
  return `#${top
    .map((value, index) =>
      Math.round(value * alpha + bottom[index] * (1 - alpha))
        .toString(16)
        .padStart(2, "0"),
    )
    .join("")}`;
}

const rootTokens = declarationsOf(rulesFor(":root")[0]);

function token(name: string): string {
  const value = rootTokens.get(name);
  if (!value) throw new Error(`Missing :root token ${name}`);
  return value;
}

/* ------------------------------------------------------------------------- */
/* DOM tests                                                                 */
/* ------------------------------------------------------------------------- */

const cleanupCallbacks: Array<() => void> = [];

afterEach(() => {
  cleanup();
  while (cleanupCallbacks.length > 0) cleanupCallbacks.pop()?.();
});

describe("v0.4.1 sidebar actions and one-shot reveal", () => {
  const baseProps = {
    libraries: [makeLibrary("lib-1", "Research")],
    investigations: [makeInvestigation("inv-1", "lib-1", "Campaign wording")],
    activeLibraryId: "lib-1",
    activeInvestigationId: null,
    version: "0.4.1",
    onNewInvestigation: vi.fn(),
    onNewLibrary: vi.fn(),
    onSelectLibrary: vi.fn(),
    onSelectInvestigation: vi.fn(),
  };

  it("has exactly one visually primary sidebar action: New library, then New search", () => {
    const onNewLibrary = vi.fn();
    const onNewInvestigation = vi.fn();
    const onAddSources = vi.fn();
    render(
      <Sidebar
        {...baseProps}
        onNewLibrary={onNewLibrary}
        onNewInvestigation={onNewInvestigation}
        onAddSources={onAddSources}
      />,
    );
    const sidebar = screen.getByRole("complementary", { name: "ClueDocs navigation" });
    const actions = Array.from(sidebar.querySelectorAll<HTMLElement>(".sidebar-action"));
    expect(actions.map((action) => action.textContent?.trim())).toEqual([
      "New library",
      "New search",
    ]);
    expect(sidebar.querySelectorAll(".sidebar-action-primary")).toHaveLength(1);
    expect(actions[0]).toHaveClass("sidebar-action-primary");
    expect(actions[1]).not.toHaveClass("sidebar-action-primary");
    expect(actions[0]).toHaveAttribute("title", "Create a new library");
    expect(actions[1]).toHaveAttribute("title", "Start a new search");

    fireEvent.click(actions[0]);
    fireEvent.click(actions[1]);
    expect(onNewLibrary).toHaveBeenCalledTimes(1);
    expect(onNewInvestigation).toHaveBeenCalledTimes(1);
    expect(onAddSources).not.toHaveBeenCalled();

    // Libraries heading survives with its plain count and no second button.
    const heading = within(sidebar).getByRole("heading", { name: "Libraries" });
    const headingRow = heading.closest(".sidebar-heading-row") as HTMLElement;
    expect(headingRow).not.toBeNull();
    expect(headingRow.querySelector(".sidebar-count")).toHaveTextContent("1");
    expect(within(headingRow).queryByRole("button")).toBeNull();
  });

  it("keeps disclosures, saved searches and the All libraries row intact", () => {
    render(
      <Sidebar
        {...baseProps}
        libraries={[makeLibrary("lib-a", "Alpha"), makeLibrary("lib-b", "Beta")]}
        investigations={[
          makeInvestigation("inv-a", "lib-a", "Alpha search"),
          makeInvestigation("inv-c", null, "Combined search"),
        ]}
        activeLibraryId="lib-a"
        activeScope={{ kind: "all_libraries" }}
      />,
    );
    const sidebar = screen.getByRole("complementary", { name: "ClueDocs navigation" });
    expect(within(sidebar).getByTestId("sidebar-all-libraries")).toBeInTheDocument();
    expect(within(sidebar).getByRole("button", { name: /^All libraries/ })).toBeInTheDocument();
    expect(within(sidebar).getByRole("list", { name: "Saved searches in All libraries" })).toBeInTheDocument();
    expect(within(sidebar).getByRole("list", { name: "Saved searches in Alpha" })).toBeInTheDocument();
    expect(within(sidebar).getByRole("button", { name: /saved searches for Alpha/ })).toHaveAttribute(
      "aria-expanded",
      "true",
    );
    expect(within(sidebar).getByRole("button", { name: "New library" })).toBeInTheDocument();
  });

  it("tags each library by id, including duplicate names", () => {
    render(
      <Sidebar
        {...baseProps}
        libraries={[makeLibrary("lib-a", "Research"), makeLibrary("lib-b", "Research")]}
        activeLibraryId="lib-a"
      />,
    );
    const buttons = Array.from(
      document.querySelectorAll<HTMLElement>(".library-item[data-library-id]"),
    );
    expect(buttons.map((button) => button.dataset.libraryId)).toEqual(["lib-a", "lib-b"]);
    expect(buttons.every((button) => button.getAttribute("title") === "Research")).toBe(true);
    const groups = Array.from(
      document.querySelectorAll<HTMLElement>(".library-group[data-library-id]"),
    );
    expect(groups.map((group) => group.dataset.libraryId)).toEqual(["lib-a", "lib-b"]);
  });

  it("scrolls a revealed library row into view once per nonce, waits for it, and never focuses it", () => {
    const scrollIntoView = vi.fn();
    const original = HTMLElement.prototype.scrollIntoView;
    HTMLElement.prototype.scrollIntoView = scrollIntoView;
    cleanupCallbacks.push(() => {
      HTMLElement.prototype.scrollIntoView = original;
    });

    const first = makeLibrary("lib-a", "Alpha");
    const committed = makeLibrary("lib-b", "Beta");
    const { rerender } = render(
      <Sidebar
        {...baseProps}
        libraries={[first]}
        revealLibrary={{ id: "lib-b", nonce: 7 }}
      />,
    );
    // The row has not arrived yet: the request stays pending.
    expect(scrollIntoView).not.toHaveBeenCalled();

    rerender(
      <Sidebar
        {...baseProps}
        libraries={[first, committed]}
        revealLibrary={{ id: "lib-b", nonce: 7 }}
      />,
    );
    expect(scrollIntoView).toHaveBeenCalledTimes(1);
    const targetButton = document.querySelector<HTMLElement>(
      'button.library-item[data-library-id="lib-b"]',
    );
    const targetRow = targetButton?.closest("li.library-group");
    expect(targetRow).not.toBeNull();
    expect(targetRow?.getAttribute("data-library-id")).toBe("lib-b");
    expect(scrollIntoView.mock.instances[0]).toBe(targetButton);
    expect(scrollIntoView).toHaveBeenLastCalledWith({ block: "nearest" });
    expect(document.activeElement).not.toBe(targetButton);

    // A fresh object with the same nonce must not scroll again.
    rerender(
      <Sidebar
        {...baseProps}
        libraries={[first, committed]}
        revealLibrary={{ id: "lib-b", nonce: 7 }}
      />,
    );
    expect(scrollIntoView).toHaveBeenCalledTimes(1);

    // A new nonce is a new request.
    rerender(
      <Sidebar
        {...baseProps}
        libraries={[first, committed]}
        revealLibrary={{ id: "lib-a", nonce: 8 }}
      />,
    );
    expect(scrollIntoView).toHaveBeenCalledTimes(2);
    expect(
      (scrollIntoView.mock.instances[1] as HTMLElement).getAttribute("data-library-id"),
    ).toBe("lib-a");

    // Clearing the request does nothing; later list refreshes do not replay it.
    rerender(
      <Sidebar
        {...baseProps}
        libraries={[first, committed]}
        revealLibrary={null}
      />,
    );
    rerender(
      <Sidebar
        {...baseProps}
        libraries={[first, committed, makeLibrary("lib-c", "Gamma")]}
        revealLibrary={null}
      />,
    );
    expect(scrollIntoView).toHaveBeenCalledTimes(2);
  });
});

describe("v0.4.1 workspace headers", () => {
  const detailProps = {
    busy: false,
    indexingThisLibrary: false,
    onAddSources: vi.fn(),
    onRefresh: vi.fn(),
    onOpenDetails: vi.fn(),
    onRename: vi.fn(),
    onDelete: vi.fn(),
  };

  it("single library: destination-specific add label/tooltip and one primary action only when work waits", () => {
    const onAddSources = vi.fn();
    const { container, rerender } = render(
      <WorkspaceHeader
        {...detailProps}
        onAddSources={onAddSources}
        library={makeDetail("Regional Planning Archive", { pending: 3 })}
      />,
    );
    const add = screen.getByRole("button", { name: /Add files or folders/ });
    expect(add).toHaveAttribute("title", "Add files or folders to Regional Planning Archive");
    expect(add).not.toHaveClass("button-primary");
    expect(add.querySelector("svg")).toHaveAttribute("width", "16");
    expect(add.querySelector("svg")).toHaveAttribute("aria-hidden", "true");
    fireEvent.click(add);
    expect(onAddSources).toHaveBeenCalledTimes(1);

    const refresh = screen.getByRole("button", { name: /Refresh index/ });
    expect(refresh).toHaveClass("button-primary");
    expect(refresh).toHaveTextContent("3");
    expect(refresh).toHaveAttribute("title", "3 files waiting to be indexed");
    expect(container.querySelectorAll(".button-primary")).toHaveLength(1);

    const coverage = screen.getByRole("button", { name: /Sources & coverage/ });
    expect(coverage).toHaveAttribute("title", "Open sources and coverage");
    expect(coverage.querySelector("svg")).toHaveAttribute("width", "16");
    expect(screen.getByRole("button", { name: "Open sources and coverage" })).toHaveAttribute(
      "title",
      "Sources & coverage",
    );

    // Every icon in the header uses the 16px shell size.
    for (const icon of Array.from(container.querySelectorAll("header svg"))) {
      expect(icon).toHaveAttribute("width", "16");
      expect(icon).toHaveAttribute("height", "16");
    }

    rerender(
      <WorkspaceHeader
        {...detailProps}
        library={makeDetail("Regional Planning Archive", { pending: 0, changed: 0 })}
      />,
    );
    expect(container.querySelectorAll(".button-primary")).toHaveLength(0);
    expect(screen.getByRole("button", { name: /Refresh index/ })).toHaveClass("button-secondary");
    expect(screen.getByRole("button", { name: /Refresh index/ })).toHaveAttribute(
      "title",
      "Check sources for new, changed, or missing files",
    );

    rerender(
      <WorkspaceHeader
        {...detailProps}
        busy
        library={makeDetail("Regional Planning Archive", { pending: 3 })}
      />,
    );
    expect(screen.getByRole("button", { name: /Add files or folders/ })).toBeDisabled();
    expect(screen.getByRole("button", { name: /Refresh index/ })).toBeDisabled();
    expect(screen.getByRole("button", { name: "Rename library" })).toBeDisabled();
    expect(screen.getByRole("button", { name: "Delete library" })).toBeDisabled();
    // Read-only coverage entry points keep working while indexing.
    expect(screen.getByRole("button", { name: /Sources & coverage/ })).toBeEnabled();
    expect(screen.getByRole("button", { name: "Open sources and coverage" })).toBeEnabled();
  });

  it("All libraries: neutral add label/tooltip, static coverage metadata, one primary at most", () => {
    const onAddSources = vi.fn();
    const onRefreshAll = vi.fn();
    const { container, rerender } = render(
      <CombinedWorkspaceHeader
        overview={makeOverview()}
        busy={false}
        refreshing={false}
        onAddSources={onAddSources}
        onRefreshAll={onRefreshAll}
      />,
    );
    const add = screen.getByRole("button", { name: /Add files or folders/ });
    expect(add).toHaveAttribute("title", "Add files or folders to a library");
    expect(add).not.toHaveClass("button-primary");
    fireEvent.click(add);
    expect(onAddSources).toHaveBeenCalledTimes(1);

    const refresh = screen.getByRole("button", { name: /Refresh All libraries/ });
    expect(refresh).toHaveClass("button-primary");
    expect(refresh).toHaveTextContent("3");
    expect(container.querySelectorAll(".button-primary")).toHaveLength(1);
    fireEvent.click(refresh);
    expect(onRefreshAll).toHaveBeenCalledTimes(1);

    const summary = screen.getByTestId("combined-coverage-summary");
    expect(summary.tagName).toBe("DIV");
    expect(summary).toHaveTextContent("6 searchable");
    expect(summary).toHaveTextContent("3 waiting");
    expect(summary).toHaveTextContent("4 not searchable");
    expect(summary).toHaveTextContent("2 libraries");
    expect(summary).toHaveTextContent("4 source registrations");
    expect(summary.querySelector("svg")).toHaveAttribute("width", "16");
    for (const icon of Array.from(container.querySelectorAll("header svg"))) {
      expect(icon).toHaveAttribute("width", "16");
    }

    rerender(
      <CombinedWorkspaceHeader
        overview={makeOverview({ pending: 0, changed: 0 })}
        busy={false}
        refreshing={false}
        onAddSources={onAddSources}
        onRefreshAll={onRefreshAll}
      />,
    );
    expect(container.querySelectorAll(".button-primary")).toHaveLength(0);
    expect(screen.getByRole("button", { name: /Refresh All libraries/ })).toHaveClass(
      "button-secondary",
    );

    rerender(
      <CombinedWorkspaceHeader
        overview={makeOverview()}
        busy
        refreshing
        onAddSources={onAddSources}
        onRefreshAll={onRefreshAll}
      />,
    );
    expect(screen.getByRole("button", { name: /Refreshing…/ })).toBeDisabled();
    expect(screen.getByRole("button", { name: /Add files or folders/ })).toBeDisabled();
    expect(container.querySelectorAll("header button:not(:disabled)")).toHaveLength(0);
  });
});

describe("v0.4.1 CombinedHome hierarchy", () => {
  const homeProps = {
    libraries: [makeLibrary("lib-a", "Alpha"), makeLibrary("lib-b", "Beta")],
    libraryNames: { "lib-a": "Alpha", "lib-b": "Beta" },
    investigations: [],
    composer: <div data-testid="composer-slot" />,
    busy: false,
    refreshing: false,
    onRefreshAll: vi.fn(),
    onAddSources: vi.fn(),
    onOpenInvestigation: vi.fn(),
  };

  it("offers Refresh All libraries once in the waiting state and no duplicate in the glance heading", () => {
    const onRefreshAll = vi.fn();
    render(
      <CombinedHome
        {...homeProps}
        overview={makeOverview()}
        onRefreshAll={onRefreshAll}
      />,
    );
    const home = screen.getByTestId("combined-home");
    const refreshButtons = within(home).getAllByRole("button", {
      name: /Refresh All libraries/,
    });
    expect(refreshButtons).toHaveLength(1);
    expect(refreshButtons[0].closest(".callout-soft")).not.toBeNull();
    expect(refreshButtons[0]).toHaveClass("button-secondary", "button-small");
    expect(home.querySelector(".combined-glance-head button")).toBeNull();
    expect(home.querySelectorAll(".combined-glance-stat")).toHaveLength(6);
    expect(within(home).getByText("6 documents ready to search")).toBeInTheDocument();
    // Status is always written out, not carried by color alone.
    expect(home).toHaveTextContent("3 new or changed files waiting across All libraries");
    expect(home).toHaveTextContent("2 pending · 1 changed");
    fireEvent.click(refreshButtons[0]);
    expect(onRefreshAll).toHaveBeenCalledTimes(1);
  });

  it("labels the add action for an explicit destination and makes it the single primary when nothing waits", () => {
    const onAddSources = vi.fn();
    render(
      <CombinedHome
        {...homeProps}
        onAddSources={onAddSources}
        overview={makeOverview(
          { searchable: 0, pending: 0, changed: 0, totalDocuments: 0, totalLocations: 0, totalBytes: 0 },
          { pathFallbackDocuments: 0, mixedStatuses: [], searchableDocuments: 0 },
        )}
      />,
    );
    const home = screen.getByTestId("combined-home");
    const add = within(home).getByRole("button", { name: /Add files or folders/ });
    expect(add).toHaveAttribute("title", "Add files or folders to a library");
    expect(add).toHaveClass("button-primary");
    expect(home.querySelectorAll(".button-primary")).toHaveLength(1);
    expect(home).toHaveTextContent(
      "Add files or folders to a library, then refresh. Each library stays separate and searchable on its own.",
    );
    fireEvent.click(add);
    expect(onAddSources).toHaveBeenCalledTimes(1);
  });

  it("keeps one primary action when nothing is searchable but files wait", () => {
    render(
      <CombinedHome
        {...homeProps}
        overview={makeOverview(
          { searchable: 0, pending: 2, changed: 0, totalDocuments: 2, totalLocations: 0, totalBytes: 10 },
          { pathFallbackDocuments: 0, mixedStatuses: [], searchableDocuments: 0 },
        )}
      />,
    );
    const home = screen.getByTestId("combined-home");
    const primary = Array.from(home.querySelectorAll<HTMLElement>(".button-primary"));
    expect(primary).toHaveLength(1);
    expect(primary[0]).toHaveTextContent("Refresh All libraries");
    expect(within(home).getByText(/2 files are waiting to be indexed in All libraries/)).toBeInTheDocument();
    expect(
      within(home).queryByRole("button", { name: /Add files or folders/ }),
    ).toBeNull();
  });

  it("keeps text statuses for path fallback and mixed ownership", () => {
    render(
      <CombinedHome
        {...homeProps}
        overview={makeOverview(
          {},
          {
            pathFallbackDocuments: 2,
            mixedStatuses: [
              {
                representativeDocumentId: "doc-1",
                displayName: "shared.txt",
                relativePath: "shared/shared.txt",
                status: "pending",
                versionMismatch: true,
                owners: [
                  { libraryId: "lib-a", documentId: "doc-a", status: "indexed" },
                  { libraryId: "lib-b", documentId: "doc-b", status: "pending" },
                ],
              },
            ],
          },
        )}
      />,
    );
    const home = screen.getByTestId("combined-home");
    expect(within(home).getByTestId("combined-path-fallback")).toHaveTextContent(
      "2 documents matched by resolved path only",
    );
    expect(within(home).getByTestId("combined-mixed-statuses")).toHaveTextContent(
      "1 document with differing library statuses",
    );
    expect(within(home).getAllByTestId("combined-owner-chip").map((chip) => chip.textContent)).toEqual([
      "Alpha · Searchable",
      "Beta · Waiting to index",
    ]);
    expect(within(home).getByTestId("combined-mixed-version-flag")).toHaveTextContent(
      "Owner versions differ",
    );
    // With searchable documents and waiting work, the home body has no primary:
    // the header owns the Refresh All libraries primary action.
    expect(home.querySelectorAll(".button-primary")).toHaveLength(0);
  });
});

describe("v0.4.1 LibraryHome icon and action hierarchy", () => {
  it("keeps glance metrics readable and uses a 16px icon set", () => {
    render(
      <LibraryHome
        library={makeDetail("Alpha", { pending: 2, changed: 1, totalLocations: 14 })}
        investigations={[]}
        composer={<div />}
        busy={false}
        indexingThisLibrary={false}
        onBuildIndex={vi.fn()}
        onOpenInvestigation={vi.fn()}
        onOpenCoverage={vi.fn()}
      />,
    );
    const glanceLink = screen.getByRole("button", {
      name: /See exactly what is and isn’t searchable/,
    });
    for (const icon of Array.from(glanceLink.querySelectorAll("svg"))) {
      expect(icon).toHaveAttribute("width", "16");
      expect(icon).toHaveAttribute("height", "16");
    }
    expect(screen.getByText(/^Indexed /)).toBeInTheDocument();
    // The waiting callout offers the contextual refresh; its section is not a
    // primary action panel (the header owns the primary Refresh index).
    const callout = document.querySelector(".callout-soft") as HTMLElement;
    expect(callout.querySelectorAll(".button-primary")).toHaveLength(0);
    expect(within(callout).getByRole("button", { name: "Refresh index" })).toHaveClass(
      "button-secondary",
    );
  });

  it("has no primary inside the zero-document callout when nothing waits", () => {
    render(
      <LibraryHome
        library={makeDetail("Alpha", { searchable: 0, totalDocuments: 0, pending: 0, changed: 0 })}
        investigations={[]}
        composer={<div />}
        busy={false}
        indexingThisLibrary={false}
        onBuildIndex={vi.fn()}
        onOpenInvestigation={vi.fn()}
        onOpenCoverage={vi.fn()}
      />,
    );
    const callout = document.querySelector(".callout") as HTMLElement;
    expect(within(callout).getByRole("button", { name: "Inspect coverage" })).toHaveClass(
      "button-secondary",
    );
    expect(callout.querySelectorAll(".button-primary")).toHaveLength(0);
  });
});

describe("v0.4.1 IndexProgressCard hierarchy and content", () => {
  function renderCard(value: IndexProgress, running: boolean) {
    return render(
      <IndexProgressCard
        progress={value}
        running={running}
        onPause={vi.fn()}
        onCancel={vi.fn()}
        onDismiss={vi.fn()}
      />,
    );
  }

  it("makes Pause/Resume the one primary control and keeps Cancel quiet while running", () => {
    const onPause = vi.fn();
    const onCancel = vi.fn();
    const { container } = render(
      <IndexProgressCard
        progress={makeProgress()}
        running
        onPause={onPause}
        onCancel={onCancel}
        onDismiss={vi.fn()}
      />,
    );
    const card = container.querySelector(".index-card") as HTMLElement;
    expect(card.querySelectorAll(".button-primary")).toHaveLength(1);
    const pause = screen.getByRole("button", { name: "Pause" });
    const cancel = screen.getByRole("button", { name: "Cancel" });
    expect(pause).toHaveClass("button-primary");
    expect(cancel).toHaveClass("button-quiet");
    fireEvent.click(pause);
    expect(onPause).toHaveBeenCalledWith(true);
    fireEvent.click(cancel);
    expect(onCancel).toHaveBeenCalledTimes(1);
    expect(screen.queryByRole("button", { name: "Dismiss index status" })).toBeNull();
    for (const icon of Array.from(card.querySelectorAll("svg"))) {
      // 16px status/action icons; the ring SVG is sized by its container.
      if (icon.closest(".index-ring")) continue;
      expect(icon).toHaveAttribute("width", "16");
      expect(icon).toHaveAttribute("height", "16");
    }
  });

  it("paused: Resume is primary, ETA disappears, and status stays written out", () => {
    const { container } = renderCard(
      makeProgress({
        phase: "paused",
        message: "Paused. Documents already indexed stay searchable.",
      }),
      true,
    );
    const card = container.querySelector(".index-card") as HTMLElement;
    expect(card).toHaveClass("index-paused");
    expect(card.querySelectorAll(".button-primary")).toHaveLength(1);
    expect(screen.getByRole("button", { name: "Resume" })).toHaveClass("button-primary");
    expect(screen.getByRole("button", { name: "Cancel" })).toHaveClass("button-quiet");
    expect(card.querySelector(".index-eta")).toBeNull();
    expect(screen.getByText("Indexing paused")).toBeInTheDocument();
    expect(card).toHaveTextContent("4 of 10 files checked");
  });

  it("terminal states: no primary button, dismiss stays labelled, and progress text remains", () => {
    for (const phase of ["complete", "cancelled", "error"] as const) {
      const onDismiss = vi.fn();
      const { container, unmount } = render(
        <IndexProgressCard
          progress={makeProgress({ phase, total: 10, completed: 10, indexed: 10 })}
          running={false}
          onPause={vi.fn()}
          onCancel={vi.fn()}
          onDismiss={onDismiss}
        />,
      );
      const card = container.querySelector(".index-card") as HTMLElement;
      expect(card).toHaveClass(`index-${phase}`);
      expect(card.querySelectorAll(".button-primary")).toHaveLength(0);
      expect(card.querySelector(".index-eta")).toBeNull();
      expect(card).toHaveTextContent("10 of 10 files checked");
      const dismiss = screen.getByRole("button", { name: "Dismiss index status" });
      expect(dismiss).toHaveAttribute("title", "Dismiss");
      fireEvent.click(dismiss);
      expect(onDismiss).toHaveBeenCalledTimes(1);
      unmount();
    }
  });

  it("keeps the full long current name in the status line so CSS can wrap it", () => {
    const longName =
      "A deliberately very long scanned exhibit filename with Unicode 證據 and spaces " +
      "that must never be cut off before the reader can tell which document is being read.pdf";
    const { container } = renderCard(
      makeProgress({ currentName: longName, message: "Reading a large file" }),
      true,
    );
    const message = container.querySelector(".index-message") as HTMLElement;
    expect(message).not.toBeNull();
    expect(message.textContent).toContain(longName);
    expect(message.textContent).toContain("Reading a large file");
    // The card body is allowed to shrink (no fixed min width).
    expect(container.querySelector(".index-card-title")).not.toBeNull();
  });
});

/* ------------------------------------------------------------------------- */
/* CSS contract tests                                                        */
/* ------------------------------------------------------------------------- */

describe("v0.4.1 indexing card centering CSS contract", () => {
  it("caps the card at 880px, subtracts equal gutters from the workspace width and centers with auto inline margins", () => {
    const card = styleOf(".index-card");
    expect(card.get("width")).toBe(
      "min(880px, calc(100% - var(--index-card-gutter) - var(--index-card-gutter)))",
    );
    expect(card.get("max-width")).toBe("880px");
    expect(card.get("margin")).toBe("8px auto 0");
    expect(card.get("text-align")).toBe("left");
    expect(card.get("--index-card-gutter")).toBe("24px");
    // The old fixed 24px side margins are gone; nothing pins the card left.
    expect(card.get("margin")).not.toContain("24px");
    expect(card.has("margin-left")).toBe(false);
    expect(card.has("margin-right")).toBe(false);
    expect(card.has("margin-inline")).toBe(false);
  });

  it("switches to equal narrower gutters on narrow workspaces", () => {
    const tablet = rulesInAt(".index-card", "max-width: 1080px");
    expect(tablet.length).toBeGreaterThan(0);
    const tabletStyle = new Map(
      tablet.flatMap((rule) => Array.from(declarationsOf(rule).entries())),
    );
    expect(tabletStyle.get("--index-card-gutter")).toBe("16px");
    expect(tablet.some((rule) => declarationsOf(rule).has("width"))).toBe(false);

    const phone = rulesInAt(".index-card", "max-width: 560px");
    expect(phone.length).toBeGreaterThan(0);
    const phoneStyle = new Map(
      phone.flatMap((rule) => Array.from(declarationsOf(rule).entries())),
    );
    expect(phoneStyle.get("--index-card-gutter")).toBe("12px");
  });

  it("wraps the header, controls and footer before they can collide", () => {
    expect(styleOf(".index-card-head").get("flex-wrap")).toBe("wrap");
    expect(styleOf(".index-card-title").get("min-width")).toBe("0");
    expect(styleOf(".index-card-title").get("flex")).toBe("1 1 160px");

    const controls = styleOf(".index-card-controls");
    expect(controls.get("flex-wrap")).toBe("wrap");
    expect(controls.get("min-width")).toBe("0");
    expect(controls.get("margin-left")).toBe("auto");

    const foot = styleOf(".index-card-foot");
    expect(foot.get("flex-wrap")).toBe("wrap");
    expect(foot.get("align-items")).toBe("baseline");
    const eta = styleOf(".index-eta");
    expect(eta.get("margin-left")).toBe("auto");
    expect(eta.get("overflow-wrap")).toBe("anywhere");
    expect(eta.get("text-align")).toBe("right");

    expect(styleOf(".index-card-body").get("min-width")).toBe("0");
    expect(styleOf(".index-card-heading strong").get("overflow-wrap")).toBe("anywhere");
    expect(styleOf(".index-card-count").get("overflow-wrap")).toBe("anywhere");
    expect(styleOf(".index-message").get("overflow-wrap")).toBe("anywhere");
    expect(styleOf(".index-message").has("white-space")).toBe(false);
  });

  it("keeps state legibility and motion preferences", () => {
    expect(styleOf(".index-card.index-complete").get("background")).toBe("#f6faf6");
    expect(styleOf(".index-card.index-paused").get("background")).toBe("#fbf6ea");
    expect(styleOf(".index-card.index-cancelled").get("background")).toBe("#fdf5f3");
    expect(styleOf(".index-card.index-error").get("background")).toBe("#fdf5f3");
    expect(styleOf(".index-ring.is-complete .index-ring-progress").get("stroke")).toBe("var(--green)");
    expect(styleOf(".index-ring.is-paused .index-ring-progress").get("stroke")).toBe("#a67a33");
    expect(styleOf(".index-card.index-error .index-ring-progress").get("stroke")).toBe("var(--amber)");

    const reducedMotion = cssRules.filter(
      (rule) => rule.at !== null && rule.at.includes("prefers-reduced-motion: reduce"),
    );
    const selectors = reducedMotion.flatMap(selectorsOf);
    expect(selectors).toContain(".index-ring-arc");
    expect(selectors).toContain(".index-activity.is-active .index-activity-segment");
    expect(stylesheetIncludes("animation: none !important")).toBe(true);
  });
});

function stylesheetIncludes(fragment: string): boolean {
  return stylesCss.replace(/\s+/g, " ").includes(fragment);
}

describe("v0.4.1 selective Unslop CSS contract", () => {
  const spacingSelectors = [
    ".index-card",
    ".index-card-head",
    ".index-card-count",
    ".index-card-controls",
    ".index-card-controls .button",
    ".index-stats",
    ".index-card-foot",
    ".index-activity",
    ".workspace-header",
    ".workspace-actions",
    ".workspace-actions .button",
    ".coverage-link",
    ".sidebar",
    ".sidebar-actions",
    ".sidebar-action",
    ".sidebar-heading-row",
    ".sidebar-item",
    ".library-searches",
    ".sidebar-footer",
    ".library-home",
    ".library-home-intro",
    ".callout",
    ".callout p",
    ".glance-grid",
    ".glance-stat",
    ".glance-link",
    ".recent-block",
    ".section-heading-row",
    ".recent-grid",
    ".recent-card",
    ".how-it-works",
    ".how-step",
    ".how-step p",
  ];
  const spacingProperties = [
    "padding",
    "padding-top",
    "padding-right",
    "padding-bottom",
    "padding-left",
    "margin",
    "margin-top",
    "margin-right",
    "margin-bottom",
    "margin-left",
    "gap",
    "row-gap",
    "column-gap",
  ];
  const allowed = new Set([0, 4, 8, 12, 16, 24]);

  it("uses only 4/8/12/16/24 px spacing (and 0/auto) in the affected shell rules", () => {
    const offenders: string[] = [];
    for (const selector of spacingSelectors) {
      const style = styleOf(selector);
      for (const property of spacingProperties) {
        const value = style.get(property);
        if (!value) continue;
        for (const match of value.matchAll(/(-?\d+(?:\.\d+)?)px/g)) {
          const px = Math.abs(Number(match[1]));
          if (!allowed.has(px)) {
            offenders.push(`${selector} { ${property}: ${value} } -> ${match[0]}`);
          }
        }
      }
    }
    expect(offenders).toEqual([]);
  });

  it("uses thin separators and removes nested boxes on the landing views", () => {
    for (const selector of [".glance-stat", ".combined-home .combined-glance-stat"]) {
      const style = styleOf(selector);
      expect(style.get("border")).toBe("0");
      expect(style.get("border-top")).toBe("1px solid var(--line)");
      expect(style.get("border-radius")).toBe("0");
      expect(style.get("background")).toBe("transparent");
    }
    expect(styleOf(".library-glance").get("border")).toBe("0");
    expect(styleOf(".how-step").get("border")).toBe("0");
    expect(styleOf(".how-step").get("border-left")).toBe("1px solid var(--line)");

    const mixed = styleOf(".combined-home .combined-mixed-item");
    expect(mixed.get("border")).toBe("0");
    expect(mixed.get("border-top")).toBe("1px solid var(--line)");
    expect(mixed.get("background")).toBe("transparent");
    expect(styleOf(".combined-home .combined-mixed").get("border-radius")).toBe("12px");
  });

  it("keeps the warm ClueDocs palette tokens instead of replacing the theme", () => {
    expect(token("--paper")).toBe("#f2ede3");
    expect(token("--surface-strong")).toBe("#fffdf8");
    expect(token("--sidebar")).toBe("#e9e2d5");
    expect(token("--accent")).toBe("#a5432b");
    expect(token("--accent-strong")).toBe("#893420");
    expect(token("--accent-pale")).toBe("#fcf0ea");
    expect(token("--highlight")).toBe("#f7dfa5");
    expect(token("--font-serif")).toBe('georgia, "times new roman", serif');
    // Contextual card surfaces keep their warm state tints.
    expect(styleOf(".index-card").get("background")).toBe("var(--surface-strong)");
    expect(styleOf(".workspace-header").get("background")).toBe("#f6f1e8");
  });

  it("gives the sidebar exactly one soft rust primary action", () => {
    const primary = styleOf(".sidebar-action-primary");
    expect(primary.get("background")).toBe("var(--accent-pale)");
    expect(primary.get("color")).toBe("var(--accent-strong)");
    expect(primary.get("border-color")).toBe("rgba(165, 67, 43, 0.22)");
    expect(styleOf(".sidebar-action-primary:hover").get("background")).toBe("var(--accent-soft)");
    expect(styleOf(".sidebar-action-primary:hover").get("color")).toBe("var(--accent-strong)");
    expect(styleOf(".sidebar-action-primary:active").has("background")).toBe(true);
    expect(styleOf(".sidebar-action:disabled").get("opacity")).toBe("0.48");

    // Heading count is plain grey tabular text, not a pill badge.
    const count = styleOf(".sidebar-count");
    expect(count.get("background")).toBe("transparent");
    expect(count.get("border-radius")).toBe("0");
    expect(count.get("color")).toBe("var(--muted)");
  });

  it("wraps workspace actions below a readable title and keeps combined coverage metadata non-link", () => {
    expect(styleOf(".workspace-header").get("flex-wrap")).toBe("wrap");
    expect(styleOf(".workspace-library").get("flex")).toBe("1 1 240px");
    const actions = styleOf(".workspace-actions");
    expect(actions.get("flex")).toBe("0 1 auto");
    expect(actions.get("max-width")).toBe("100%");
    expect(actions.get("flex-wrap")).toBe("wrap");

    const summary = styleOf(
      ".workspace-header.combined-workspace-header .combined-coverage-summary .coverage-link-action",
    );
    expect(summary.get("text-decoration")).toBe("none");
    expect(summary.get("color")).toBe("var(--muted)");
    expect(summary.get("margin-left")).toBe("0");
    expect(
      styleOf(
        ".workspace-header.combined-workspace-header .combined-coverage-summary > svg",
      ).get("color"),
    ).toBe("var(--green)");
  });

  it("preserves focus, hover, pressed, disabled and reduced-motion states", () => {
    const focusRule = cssRules.find(
      (rule) =>
        rule.at === null &&
        selectorsOf(rule).includes(".sidebar-action:focus-visible") &&
        selectorsOf(rule).includes(".sidebar-item:focus-visible") &&
        selectorsOf(rule).includes(".library-disclosure:focus-visible"),
    );
    expect(focusRule).toBeDefined();
    const focus = declarationsOf(focusRule!);
    expect(focus.get("outline")).toBe("2px solid var(--accent-strong)");

    expect(styleOf(".sidebar-action:hover").get("background")).toBe("rgba(54, 47, 37, 0.065)");
    expect(styleOf(".sidebar-action:active").get("background")).toBe("rgba(54, 47, 37, 0.105)");
    expect(styleOf(".sidebar-item:hover").get("background")).toBe("rgba(54, 47, 37, 0.065)");
    expect(styleOf(".sidebar-item:active").get("background")).toBe("rgba(54, 47, 37, 0.105)");
    expect(styleOf(".button:disabled").get("opacity")).toBe("0.48");
    expect(styleOf(".button:not(:disabled):active").get("transform")).toBe("translatey(1px)");
    expect(styleOf(".button-primary:hover:not(:disabled)").get("background")).toBe(
      "var(--accent-strong)",
    );
    expect(styleOf(".button-secondary:hover:not(:disabled)").get("background")).toBe("#ffffff");
    expect(styleOf(".button-quiet:hover:not(:disabled)").get("background")).toBe(
      "rgba(69, 59, 45, 0.08)",
    );
    expect(styleOf(".recent-card:hover").get("border-color")).toBe("#b5a692");
    expect(styleOf(".coverage-link:hover").get("background")).toBe("#ebe3d7");
    expect(styleOf(".glance-link:hover").get("text-decoration")).toBe("underline");
    expect(stylesheetIncludes('.library-disclosure[aria-expanded="true"] svg')).toBe(true);

    // Reduced motion: global animation kill plus explicit static alternatives.
    expect(stylesheetIncludes("prefers-reduced-motion: reduce")).toBe(true);
    expect(stylesheetIncludes("animation-duration: 0.01ms !important")).toBe(true);
    expect(stylesheetIncludes(".index-ring-arc { animation: none !important; }")).toBe(true);
  });

  it("uses normal-text colors at 4.5:1 or better", () => {
    const readable = [
      ["muted", "surface-strong"],
      ["muted", "surface"],
      ["muted", "paper"],
      ["muted", "sidebar"],
      ["muted", "accent-pale"],
      ["ink-soft", "surface-strong"],
      ["ink-soft", "sidebar"],
      ["accent-strong", "accent-pale"],
      ["accent-strong", "header"],
    ] as const;
    for (const [foreground, background] of readable) {
      const bg = background === "header" ? "#f6f1e8" : token(`--${background}`);
      expect(
        contrastRatio(token(`--${foreground}`), bg),
        `${foreground} on ${background}`,
      ).toBeGreaterThanOrEqual(4.5);
    }
    expect(contrastRatio("#fffaf5", token("--accent"))).toBeGreaterThanOrEqual(4.5);
    expect(contrastRatio("#fffaf5", token("--accent-strong"))).toBeGreaterThanOrEqual(4.5);
    expect(contrastRatio(token("--amber"), token("--amber-soft"))).toBeGreaterThanOrEqual(4.5);
    expect(contrastRatio(token("--green"), token("--green-soft"))).toBeGreaterThanOrEqual(4.5);
    expect(contrastRatio(token("--red"), token("--red-soft"))).toBeGreaterThanOrEqual(4.5);
    expect(contrastRatio(token("--muted"), "#f6faf6")).toBeGreaterThanOrEqual(4.5);
    expect(contrastRatio(token("--muted"), "#fbf6ea")).toBeGreaterThanOrEqual(4.5);
    expect(contrastRatio(token("--muted"), "#fdf5f3")).toBeGreaterThanOrEqual(4.5);

    // Sidebar meta darkens on hover/selected fills where --muted would dip below 4.5.
    const hoverFill = blendOverlay("#362f25", token("--sidebar"), 0.065);
    const selectedFill = blendOverlay("#362f25", token("--sidebar"), 0.105);
    expect(contrastRatio(token("--muted"), selectedFill)).toBeLessThan(4.5);
    expect(contrastRatio("#4e5a53", hoverFill)).toBeGreaterThanOrEqual(4.5);
    expect(contrastRatio("#4e5a53", selectedFill)).toBeGreaterThanOrEqual(4.5);
    expect(styleOf(".sidebar-item:hover .sidebar-item-meta").get("color")).toBe("#4e5a53");
    expect(styleOf(".sidebar-item.is-selected .sidebar-item-meta").get("color")).toBe("#4e5a53");

    // Affected normal-text rules no longer use the failing --faint token.
    const formerlyFaint = [
      ".index-stats",
      ".index-card-foot",
      ".sidebar-version",
      ".glance-updated",
      ".recent-card-date",
      ".combined-home .combined-glance-stat small",
    ];
    for (const selector of formerlyFaint) {
      const color = styleOf(selector).get("color");
      expect(color, selector).toBe("var(--muted)");
      expect(color).not.toBe("var(--faint)");
    }
    expect(styleOf(".sidebar-item-meta").get("color")).toBe("var(--muted)");
    expect(styleOf(".index-card-count").get("color")).toBe("var(--muted)");
    expect(styleOf(".index-eta").get("color")).toBe("var(--ink-soft)");
    expect(styleOf(".index-card-heading").get("color")).toBe("var(--ink)");

    // The old sidebar version colour measured 3.13:1 and must stay gone.
    expect(contrastRatio("#788178", token("--sidebar"))).toBeLessThan(4.5);
    expect(styleOf(".sidebar-version").get("color")).not.toBe("#788178");
  });
});
