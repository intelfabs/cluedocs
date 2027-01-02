import { describe, expect, it } from "vitest";
import {
  buildLibraryBadgeNames,
  combinedInvestigations,
  combinedNavSummary,
  effectiveActiveScope,
  isCombinedInvestigation,
  libraryInvestigations,
  normalizeActiveScope,
  resolveCombinedOverview,
} from "../combinedScope";
import type {
  Bootstrap,
  CombinedOverview,
  CoverageSummary,
  InvestigationSummary,
  LibrarySummary,
} from "../types";

const emptyCoverage: CoverageSummary = {
  searchable: 0,
  noText: 0,
  encrypted: 0,
  corrupt: 0,
  unsupported: 0,
  excluded: 0,
  unavailable: 0,
  pending: 0,
  changed: 0,
  missing: 0,
  totalDocuments: 0,
  totalLocations: 0,
  totalBytes: 0,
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
    lastIndexedAt: null,
    coverage: { ...emptyCoverage, searchable: 2, totalDocuments: 2 },
    ...overrides,
  };
}

function makeSummary(
  id: string,
  libraryId: string | null,
  ownerKind: InvestigationSummary["ownerKind"],
  name = id,
): InvestigationSummary {
  return {
    id,
    libraryId,
    libraryName: ownerKind === "all_libraries" ? "All libraries" : "Research",
    ownerKind,
    name,
    searchCount: 1,
    createdAt: "2026-12-27T00:00:00.000Z",
    updatedAt: "2026-12-27T00:00:00.000Z",
  };
}

function makeBootstrap(overrides: Partial<Bootstrap> = {}): Bootstrap {
  return {
    appVersion: "0.3.0",
    dataDir: "C:\\Temp\\ClueDocs",
    pdfiumAvailable: true,
    pdfiumMessage: "",
    libraries: [],
    investigations: [],
    activeScope: { kind: "empty" },
    activeLibrary: null,
    activeInvestigation: null,
    indexStatus: { running: false, libraryId: null, lastProgress: null },
    ...overrides,
  };
}

describe("normalizeActiveScope", () => {
  it("uses the explicit bootstrap scope: empty, library and all_libraries", () => {
    const alpha = makeLibrary("lib-a", "Alpha");
    const beta = makeLibrary("lib-b", "Beta");
    expect(normalizeActiveScope(makeBootstrap({ activeScope: { kind: "empty" } }))).toEqual({
      kind: "empty",
    });
    expect(
      normalizeActiveScope(
        makeBootstrap({
          libraries: [alpha],
          activeScope: { kind: "library", library_id: "lib-a" },
        }),
      ),
    ).toEqual({ kind: "library", library_id: "lib-a" });
    expect(
      normalizeActiveScope(
        makeBootstrap({
          libraries: [alpha, beta],
          activeScope: { kind: "all_libraries" },
        }),
      ),
    ).toEqual({ kind: "all_libraries" });
  });

  it("never infers combined scope from a missing activeLibrary", () => {
    const alpha = makeLibrary("lib-a", "Alpha");
    const beta = makeLibrary("lib-b", "Beta");
    const legacy = makeBootstrap({
      libraries: [alpha, beta],
      activeLibrary: null,
      activeScope: undefined as unknown as Bootstrap["activeScope"],
    });
    // Legacy payload without activeScope chooses the deterministic first library.
    expect(normalizeActiveScope(legacy)).toEqual({ kind: "library", library_id: "lib-a" });
    const noLibraries = makeBootstrap({
      libraries: [],
      activeLibrary: null,
      activeScope: undefined as unknown as Bootstrap["activeScope"],
    });
    expect(normalizeActiveScope(noLibraries)).toEqual({ kind: "empty" });
  });

  it("prefers the active library detail for legacy payloads and only treats a combined investigation as combined with two members", () => {
    const alpha = makeLibrary("lib-a", "Alpha");
    const beta = makeLibrary("lib-b", "Beta");
    const combinedInv = {
      id: "inv-combined",
      libraryId: null,
      libraryName: "All libraries",
      ownerKind: "all_libraries" as const,
      name: "Combined search",
      stages: [],
      activeStageId: null,
      undoAvailable: false,
      refreshNote: null,
      createdAt: "2026-12-27T00:00:00.000Z",
      updatedAt: "2026-12-27T00:00:00.000Z",
    };
    const legacyCombined = makeBootstrap({
      libraries: [alpha, beta],
      activeInvestigation: combinedInv,
      activeScope: undefined as unknown as Bootstrap["activeScope"],
    });
    expect(normalizeActiveScope(legacyCombined)).toEqual({ kind: "all_libraries" });
    const dormantLegacy = makeBootstrap({
      libraries: [alpha],
      activeInvestigation: combinedInv,
      activeScope: undefined as unknown as Bootstrap["activeScope"],
    });
    expect(normalizeActiveScope(dormantLegacy)).toEqual({ kind: "library", library_id: "lib-a" });
  });
});

describe("effectiveActiveScope", () => {
  const alpha = makeLibrary("lib-a", "Alpha");
  const beta = makeLibrary("lib-b", "Beta");

  it("keeps combined only with at least two real libraries and repairs to a surviving library otherwise", () => {
    expect(effectiveActiveScope({ kind: "all_libraries" }, [alpha, beta])).toEqual({
      kind: "all_libraries",
    });
    expect(effectiveActiveScope({ kind: "all_libraries" }, [alpha])).toEqual({
      kind: "library",
      library_id: "lib-a",
    });
    expect(effectiveActiveScope({ kind: "all_libraries" }, [])).toEqual({ kind: "empty" });
  });

  it("keeps an existing physical library and repairs a deleted pointer to the first library or empty", () => {
    expect(effectiveActiveScope({ kind: "library", library_id: "lib-b" }, [alpha, beta])).toEqual({
      kind: "library",
      library_id: "lib-b",
    });
    expect(effectiveActiveScope({ kind: "library", library_id: "lib-gone" }, [alpha])).toEqual({
      kind: "library",
      library_id: "lib-a",
    });
    expect(effectiveActiveScope({ kind: "library", library_id: "lib-a" }, [])).toEqual({
      kind: "empty",
    });
  });

  it("honours an explicit empty scope even if a stale library list is still present", () => {
    expect(effectiveActiveScope({ kind: "empty" }, [alpha, beta])).toEqual({ kind: "empty" });
  });
});

describe("buildLibraryBadgeNames", () => {
  it("uses unique names verbatim and disambiguates duplicate names with stable short ids", () => {
    const alpha = makeLibrary("abcdefgh1111", "Research");
    const beta = makeLibrary("abcdefgh2222", "Research");
    const gamma = makeLibrary("zzzzzzzz9999", "Signals");
    const names = buildLibraryBadgeNames([alpha, beta, gamma]);
    expect(names[gamma.id]).toBe("Signals");
    expect(names[alpha.id]).toBe("Research (abcdefgh1)");
    expect(names[beta.id]).toBe("Research (abcdefgh2)");
    expect(names[alpha.id]).not.toBe(names[beta.id]);
  });

  it("extends the short id prefix when duplicate-named libraries share it", () => {
    const alpha = makeLibrary("abcdefgh1111", "Research");
    const beta = makeLibrary("abcdefgh1222", "Research");
    const names = buildLibraryBadgeNames([alpha, beta]);
    expect(names[alpha.id]).toBe("Research (abcdefgh11)");
    expect(names[beta.id]).toBe("Research (abcdefgh12)");
    expect(names[alpha.id]).not.toBe(names[beta.id]);
  });
});

describe("resolveCombinedOverview", () => {
  it("returns the backend combined overview verbatim when present", () => {
    const overview: CombinedOverview = {
      memberLibraryIds: ["lib-a", "lib-b"],
      libraryCount: 2,
      searchableDocuments: 3,
      sourceRegistrations: 2,
      distinctSourcePaths: 1,
      pathFallbackDocuments: 0,
      coverage: { ...emptyCoverage, searchable: 3, totalDocuments: 3, totalLocations: 4, totalBytes: 99 },
      mixedStatuses: [],
    };
    const alpha = makeLibrary("lib-a", "Alpha");
    expect(resolveCombinedOverview(overview, [alpha])).toBe(overview);
  });

  it("synthesizes a truthful member summary only when no overview was supplied", () => {
    const alpha = makeLibrary("lib-a", "Alpha", {
      sourceCount: 2,
      coverage: { ...emptyCoverage, searchable: 2, pending: 1, totalDocuments: 4, totalLocations: 3, totalBytes: 50 },
    });
    const beta = makeLibrary("lib-b", "Beta", {
      sourceCount: 1,
      coverage: { ...emptyCoverage, searchable: 1, changed: 2, totalDocuments: 3, totalLocations: 2, totalBytes: 25 },
    });
    const overview = resolveCombinedOverview(null, [alpha, beta]);
    expect(overview.libraryCount).toBe(2);
    expect(overview.memberLibraryIds).toEqual(["lib-a", "lib-b"]);
    expect(overview.searchableDocuments).toBe(3);
    expect(overview.coverage.searchable).toBe(3);
    expect(overview.coverage.pending).toBe(1);
    expect(overview.coverage.changed).toBe(2);
    expect(overview.coverage.totalDocuments).toBe(7);
    expect(overview.coverage.totalLocations).toBe(5);
    expect(overview.coverage.totalBytes).toBe(75);
    expect(overview.sourceRegistrations).toBe(3);
    expect(overview.mixedStatuses).toEqual([]);
  });

  it("derives the pinned nav summary from the same overview", () => {
    const alpha = makeLibrary("lib-a", "Alpha", { coverage: { ...emptyCoverage, searchable: 4 } });
    const beta = makeLibrary("lib-b", "Beta", { coverage: { ...emptyCoverage, searchable: 4 } });
    const overview: CombinedOverview = {
      memberLibraryIds: ["lib-a", "lib-b"],
      libraryCount: 2,
      searchableDocuments: 6,
      sourceRegistrations: 2,
      distinctSourcePaths: 2,
      pathFallbackDocuments: 0,
      coverage: { ...emptyCoverage, searchable: 6 },
      mixedStatuses: [],
    };
    expect(combinedNavSummary(overview, [alpha, beta])).toEqual({
      libraryCount: 2,
      searchableDocuments: 6,
    });
  });
});

describe("saved-search scoping", () => {
  it("groups combined summaries separately from each member's own saved searches", () => {
    const combined = makeSummary("inv-all", null, "all_libraries", "Combined tree");
    const alphaOne = makeSummary("inv-a1", "lib-a", "library", "Alpha one");
    const betaOne = makeSummary("inv-b1", "lib-b", "library", "Beta one");
    const all = [combined, alphaOne, betaOne];
    expect(combinedInvestigations(all).map((item) => item.id)).toEqual(["inv-all"]);
    expect(libraryInvestigations(all, "lib-a").map((item) => item.id)).toEqual(["inv-a1"]);
    expect(libraryInvestigations(all, "lib-b").map((item) => item.id)).toEqual(["inv-b1"]);
    expect(isCombinedInvestigation(combined)).toBe(true);
    expect(isCombinedInvestigation(alphaOne)).toBe(false);
    // A combined summary is identified by owner kind even though libraryId is null.
    expect(isCombinedInvestigation(makeSummary("inv-x", null, "all_libraries"))).toBe(true);
  });
});
