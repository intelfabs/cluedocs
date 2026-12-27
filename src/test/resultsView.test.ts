import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  RESULTS_VIEW_STORAGE_KEY,
  readResultsViewPreference,
  writeResultsViewPreference,
} from "../resultsView";

describe("results view preference", () => {
  beforeEach(() => {
    window.localStorage.clear();
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("defaults to grouped when storage is missing or invalid", () => {
    expect(readResultsViewPreference()).toBe("grouped");
    window.localStorage.setItem(RESULTS_VIEW_STORAGE_KEY, "sideways");
    expect(readResultsViewPreference()).toBe("grouped");
    window.localStorage.setItem(RESULTS_VIEW_STORAGE_KEY, "");
    expect(readResultsViewPreference()).toBe("grouped");
  });

  it("persists and restores both explicit choices under the versioned key", () => {
    expect(RESULTS_VIEW_STORAGE_KEY).toBe("cluedocs.results.view.v1");
    writeResultsViewPreference("by-document");
    expect(window.localStorage.getItem(RESULTS_VIEW_STORAGE_KEY)).toBe("by-document");
    expect(readResultsViewPreference()).toBe("by-document");
    writeResultsViewPreference("grouped");
    expect(window.localStorage.getItem(RESULTS_VIEW_STORAGE_KEY)).toBe("grouped");
    expect(readResultsViewPreference()).toBe("grouped");
  });

  it("falls back to grouped when storage cannot be read", () => {
    vi.spyOn(Storage.prototype, "getItem").mockImplementation(() => {
      throw new DOMException("Storage is blocked", "SecurityError");
    });
    expect(readResultsViewPreference()).toBe("grouped");
  });

  it("swallows storage write errors so the caller keeps its in-memory choice", () => {
    vi.spyOn(Storage.prototype, "setItem").mockImplementation(() => {
      throw new DOMException("Quota exceeded", "QuotaExceededError");
    });
    expect(() => writeResultsViewPreference("by-document")).not.toThrow();
    expect(() => writeResultsViewPreference("grouped")).not.toThrow();
  });
});
