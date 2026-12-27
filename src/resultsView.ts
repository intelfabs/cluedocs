export type ResultsView = "grouped" | "by-document";

export const RESULTS_VIEW_STORAGE_KEY = "cluedocs.results.view.v1";

/**
 * Reads the explicit result-view preference. Missing, invalid, unavailable,
 * or unreadable storage all resolve to the grouped default.
 */
export function readResultsViewPreference(): ResultsView {
  if (typeof window === "undefined") return "grouped";
  try {
    return window.localStorage.getItem(RESULTS_VIEW_STORAGE_KEY) === "by-document"
      ? "by-document"
      : "grouped";
  } catch {
    return "grouped";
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
