/**
 * Pure helpers for the explicit workspace scope (empty / physical library /
 * All libraries). Nothing here calls the backend or persists state.
 */
import type {
  ActiveScope,
  Bootstrap,
  CombinedOverview,
  CoverageSummary,
  InvestigationSummary,
  LibrarySummary,
} from "./types";

export const ALL_LIBRARIES_LABEL = "All libraries";

function emptyCoverage(): CoverageSummary {
  return {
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
}

/**
 * The explicit scope reported by bootstrap, with a conservative fallback for
 * older payloads that predate `activeScope`:
 * - an active library detail means physical library scope;
 * - zero libraries means the empty state;
 * - a combined active investigation with at least two libraries means combined;
 * - otherwise the deterministic first library (never combined from a missing id).
 */
export function normalizeActiveScope(data: Bootstrap): ActiveScope {
  const raw = data.activeScope as unknown;
  if (raw && typeof raw === "object" && "kind" in raw) {
    const candidate = raw as { kind?: unknown; library_id?: unknown };
    if (candidate.kind === "all_libraries") return { kind: "all_libraries" };
    if (candidate.kind === "empty") return { kind: "empty" };
    if (candidate.kind === "library" && typeof candidate.library_id === "string") {
      return { kind: "library", library_id: candidate.library_id };
    }
  }
  const activeLibraryId = data.activeLibrary?.library.id;
  if (activeLibraryId) return { kind: "library", library_id: activeLibraryId };
  if (data.libraries.length === 0) return { kind: "empty" };
  const activeInv = data.activeInvestigation;
  if (
    activeInv &&
    (activeInv.ownerKind === "all_libraries" || activeInv.libraryId === null) &&
    data.libraries.length >= 2
  ) {
    return { kind: "all_libraries" };
  }
  return { kind: "library", library_id: data.libraries[0].id };
}

/**
 * Reconcile the reported scope with the current library list so the UI can
 * never show a combined workspace below two real libraries or a physical
 * workspace for a library that no longer exists. Explicit `empty` stays empty.
 */
export function effectiveActiveScope(
  scope: ActiveScope,
  libraries: LibrarySummary[],
): ActiveScope {
  if (scope.kind === "empty") return scope;
  if (scope.kind === "all_libraries") {
    if (libraries.length >= 2) return scope;
    return libraries.length > 0
      ? { kind: "library", library_id: libraries[0].id }
      : { kind: "empty" };
  }
  if (libraries.some((library) => library.id === scope.library_id)) return scope;
  return libraries.length > 0
    ? { kind: "library", library_id: libraries[0].id }
    : { kind: "empty" };
}

/**
 * Labels for combined owner badges, resolved by current library id. Names are
 * used verbatim when unique; a duplicate name gains a stable short id suffix so
 * two same-named libraries never collapse into one badge label.
 */
export function buildLibraryBadgeNames(
  libraries: readonly LibrarySummary[],
): Record<string, string> {
  const nameCounts = new Map<string, number>();
  for (const library of libraries) {
    nameCounts.set(library.name, (nameCounts.get(library.name) ?? 0) + 1);
  }
  const duplicateGroups = new Map<string, string[]>();
  for (const library of libraries) {
    if ((nameCounts.get(library.name) ?? 0) < 2) continue;
    const group = duplicateGroups.get(library.name);
    if (group) group.push(library.id);
    else duplicateGroups.set(library.name, [library.id]);
  }
  const shortIds = new Map<string, string>();
  for (const ids of duplicateGroups.values()) {
    for (const id of ids) {
      let length = Math.min(8, id.length);
      while (
        length < id.length &&
        ids.some((other) => other !== id && other.slice(0, length) === id.slice(0, length))
      ) {
        length += 1;
      }
      shortIds.set(id, id.slice(0, length));
    }
  }
  const names: Record<string, string> = {};
  for (const library of libraries) {
    const short = shortIds.get(library.id);
    names[library.id] = short ? `${library.name} (${short})` : library.name;
  }
  return names;
}

function sumCoverage(libraries: readonly LibrarySummary[]): CoverageSummary {
  const total = emptyCoverage();
  for (const library of libraries) {
    const coverage = library.coverage;
    total.searchable += coverage.searchable;
    total.noText += coverage.noText;
    total.encrypted += coverage.encrypted;
    total.corrupt += coverage.corrupt;
    total.unsupported += coverage.unsupported;
    total.excluded += coverage.excluded;
    total.unavailable += coverage.unavailable;
    total.pending += coverage.pending;
    total.changed += coverage.changed;
    total.missing += coverage.missing;
    total.totalDocuments += coverage.totalDocuments;
    total.totalLocations += coverage.totalLocations;
    total.totalBytes += coverage.totalBytes;
  }
  return total;
}

/**
 * The combined overview for the active All-libraries scope. The backend
 * supplies `combined_overview` only for that scope; the synthesized fallback
 * exists solely so a degraded/older payload can still render a truthful
 * member-count summary (it cannot know overlaps, mixed statuses or path
 * fallbacks, so those stay empty/zero).
 */
export function resolveCombinedOverview(
  overview: CombinedOverview | null | undefined,
  libraries: readonly LibrarySummary[],
): CombinedOverview {
  if (overview) return overview;
  const coverage = sumCoverage(libraries);
  const sourceRegistrations = libraries.reduce((sum, library) => sum + library.sourceCount, 0);
  return {
    memberLibraryIds: libraries
      .map((library) => library.id)
      .sort((left, right) => (left < right ? -1 : left > right ? 1 : 0)),
    libraryCount: libraries.length,
    searchableDocuments: coverage.searchable,
    sourceRegistrations,
    distinctSourcePaths: sourceRegistrations,
    pathFallbackDocuments: 0,
    coverage,
    mixedStatuses: [],
  };
}

/** True for an investigation owned by the combined scope. */
export function isCombinedInvestigation(
  investigation: Pick<InvestigationSummary, "ownerKind" | "libraryId">,
): boolean {
  return investigation.ownerKind === "all_libraries" || investigation.libraryId === null;
}

/** Saved searches owned by All libraries, in backend order. */
export function combinedInvestigations(
  investigations: readonly InvestigationSummary[],
): InvestigationSummary[] {
  return investigations.filter(isCombinedInvestigation);
}

/** Saved searches owned by one physical library, in backend order. */
export function libraryInvestigations(
  investigations: readonly InvestigationSummary[],
  libraryId: string,
): InvestigationSummary[] {
  return investigations.filter(
    (investigation) =>
      !isCombinedInvestigation(investigation) && investigation.libraryId === libraryId,
  );
}

/**
 * Counts used by the pinned All-libraries sidebar row. Derived from the same
 * combined overview as the home scope so the description never double-counts
 * an overlapping document.
 */
export function combinedNavSummary(
  overview: CombinedOverview | null | undefined,
  libraries: readonly LibrarySummary[],
): { libraryCount: number; searchableDocuments: number } {
  const resolved = resolveCombinedOverview(overview, libraries);
  return {
    libraryCount: resolved.libraryCount,
    searchableDocuments: resolved.coverage.searchable,
  };
}
