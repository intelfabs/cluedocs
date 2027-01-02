import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  DEFAULT_RESULTS_VIEW,
  RESULTS_VIEW_STORAGE_KEY,
  isResultsListSnapshot,
  isResultsView,
  readResultsViewPreference,
  writeResultsViewPreference,
  type ResultsListSnapshot,
} from "../resultsView";

describe("results view preference (v0.4.1: By document default)", () => {
  beforeEach(() => {
    window.localStorage.clear();
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("defaults to By document when storage is missing, invalid or empty", () => {
    expect(DEFAULT_RESULTS_VIEW).toBe("by-document");
    expect(readResultsViewPreference()).toBe("by-document");
    window.localStorage.setItem(RESULTS_VIEW_STORAGE_KEY, "sideways");
    expect(readResultsViewPreference()).toBe("by-document");
    window.localStorage.setItem(RESULTS_VIEW_STORAGE_KEY, "");
    expect(readResultsViewPreference()).toBe("by-document");
    window.localStorage.setItem(RESULTS_VIEW_STORAGE_KEY, "grouped-ish");
    expect(readResultsViewPreference()).toBe("by-document");
    window.localStorage.setItem(RESULTS_VIEW_STORAGE_KEY, "By Document");
    expect(readResultsViewPreference()).toBe("by-document");
  });

  it("respects an explicitly saved grouped view and an explicitly saved By document view", () => {
    window.localStorage.setItem(RESULTS_VIEW_STORAGE_KEY, "grouped");
    expect(readResultsViewPreference()).toBe("grouped");
    window.localStorage.setItem(RESULTS_VIEW_STORAGE_KEY, "by-document");
    expect(readResultsViewPreference()).toBe("by-document");
  });

  it("persists and restores both explicit choices under the unchanged versioned key", () => {
    expect(RESULTS_VIEW_STORAGE_KEY).toBe("cluedocs.results.view.v1");
    writeResultsViewPreference("grouped");
    expect(window.localStorage.getItem(RESULTS_VIEW_STORAGE_KEY)).toBe("grouped");
    expect(readResultsViewPreference()).toBe("grouped");
    writeResultsViewPreference("by-document");
    expect(window.localStorage.getItem(RESULTS_VIEW_STORAGE_KEY)).toBe("by-document");
    expect(readResultsViewPreference()).toBe("by-document");
  });

  it("falls back to By document when storage cannot be read", () => {
    vi.spyOn(Storage.prototype, "getItem").mockImplementation(() => {
      throw new DOMException("Storage is blocked", "SecurityError");
    });
    expect(readResultsViewPreference()).toBe("by-document");
  });

  it("swallows storage write errors so the caller keeps its in-memory choice", () => {
    vi.spyOn(Storage.prototype, "setItem").mockImplementation(() => {
      throw new DOMException("Quota exceeded", "QuotaExceededError");
    });
    expect(() => writeResultsViewPreference("by-document")).not.toThrow();
    expect(() => writeResultsViewPreference("grouped")).not.toThrow();
  });

  it("validates view values and snapshot shapes defensively", () => {
    expect(isResultsView("grouped")).toBe(true);
    expect(isResultsView("by-document")).toBe(true);
    expect(isResultsView(null)).toBe(false);
    expect(isResultsView(1)).toBe(false);

    const snapshot: ResultsListSnapshot = {
      stageId: "stage-1",
      signature: "sig",
      expandedDocumentIds: ["doc-a"],
      expandedExcerptFileIds: ["doc-a"],
      expandedExcerptSourceKeys: ["7\u0000doc-a"],
      scrollTop: 240,
    };
    expect(isResultsListSnapshot(snapshot)).toBe(true);
    expect(isResultsListSnapshot(null)).toBe(false);
    expect(isResultsListSnapshot({ ...snapshot, expandedDocumentIds: [1] })).toBe(false);
    expect(isResultsListSnapshot({ ...snapshot, scrollTop: Number.NaN })).toBe(false);
    expect(isResultsListSnapshot({ ...snapshot, scrollTop: "240" })).toBe(false);
    expect(isResultsListSnapshot({ ...snapshot, stageId: 1 })).toBe(false);
  });
});
