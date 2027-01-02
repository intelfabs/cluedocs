export type ResultsView = "grouped" | "by-document";

/**
 * Versioned storage key. It is deliberately kept at v1: a user who explicitly
 * saved "grouped" or "by-document" before v0.4.1 keeps that choice. Only an
 * absent, invalid or unreadable preference falls back to the new default.
 */
export const RESULTS_VIEW_STORAGE_KEY = "cluedocs.results.view.v1";

/** v0.4.1: a file-first list is the default; grouped excerpts is opt-in. */
export const DEFAULT_RESULTS_VIEW: ResultsView = "by-document";

export function isResultsView(value: unknown): value is ResultsView {
  return value === "grouped" || value === "by-document";
}

/**
 * Reads the explicit result-view preference. Missing, invalid, unavailable,
 * or unreadable storage all resolve to the By document default.
 */
export function readResultsViewPreference(): ResultsView {
  if (typeof window === "undefined") return DEFAULT_RESULTS_VIEW;
  try {
    const stored = window.localStorage.getItem(RESULTS_VIEW_STORAGE_KEY);
    return isResultsView(stored) ? stored : DEFAULT_RESULTS_VIEW;
  } catch {
    return DEFAULT_RESULTS_VIEW;
  }
}

/**
 * Persists an explicit toggle choice. Storage failures are deliberately
 * ignored: the caller's React state remains the in-memory preference.
 */
export function writeResultsViewPreference(view: ResultsView): void {
  if (typeof window === "undefined") return;
  try {
    window.localStorage.setItem(RESULTS_VIEW_STORAGE_KEY, view);
  } catch {
    // Keep the in-memory state chosen by the explicit toggle.
  }
}

/**
 * Presentation-only snapshot of the results list for one search stage.
 * It carries disclosure state and the scroll offset so Back/Escape (or a
 * remount of the list within the same stage) can restore the exact view the
 * reader left. It never carries search data and never triggers backend work.
 */
export interface ResultsListSnapshot {
  stageId: string;
  /** Content signature of the result this snapshot was captured against. */
  signature: string;
  /** Expanded document IDs (By document). */
  expandedDocumentIds: string[];
  /** Expanded folded file entries (Grouped excerpts; document IDs). */
  expandedExcerptFileIds: string[];
  /** Expanded source-file disclosures inside multi-file excerpt cards. */
  expandedExcerptSourceKeys: string[];
  /** Scroll offset of the results scroll container in CSS pixels. */
  scrollTop: number;
}

function stringArray(value: unknown): value is string[] {
  return Array.isArray(value) && value.every((item) => typeof item === "string");
}

/** Defensive check for snapshots that cross a component/state boundary. */
export function isResultsListSnapshot(value: unknown): value is ResultsListSnapshot {
  if (!value || typeof value !== "object") return false;
  const snapshot = value as Partial<ResultsListSnapshot>;
  return (
    typeof snapshot.stageId === "string" &&
    typeof snapshot.signature === "string" &&
    stringArray(snapshot.expandedDocumentIds) &&
    stringArray(snapshot.expandedExcerptFileIds) &&
    stringArray(snapshot.expandedExcerptSourceKeys) &&
    typeof snapshot.scrollTop === "number" &&
    Number.isFinite(snapshot.scrollTop)
  );
}
