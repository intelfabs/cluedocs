import { describe, expect, it } from "vitest";
import {
  FORMAT_LABEL,
  highlightedParts,
  modeLabel,
  plural,
  resultHeadline,
} from "../utils";

describe("ClueDocs presentation helpers", () => {
  it("uses location terminology for mixed formats and pages only for PDF-only results", () => {
    expect(
      resultHeadline({
        matchedDocumentCount: 3,
        matchedLocationCount: 2,
        totalOccurrences: 5,
        formatBreakdown: [
          { format: "pdf", documents: 1 },
          { format: "docx", documents: 2 },
        ],
      }),
    ).toBe("3 documents · 5 matches on 2 locations");
    expect(
      resultHeadline({
        matchedDocumentCount: 2,
        matchedLocationCount: 1,
        totalOccurrences: 3,
        formatBreakdown: [{ format: "pdf", documents: 2 }],
      }),
    ).toBe("2 PDFs · 3 matches on 1 page");
    expect(FORMAT_LABEL.md).toBe("MD");
    expect(modeLabel("prefix", false)).toBe("Word family");
    expect(modeLabel("exact", true)).toBe("Exact phrase · Match case");
    expect(plural(1, "match", "matches")).toBe("1 match");
    expect(plural(3, "match", "matches")).toBe("3 matches");
  });

  it("splits raw text into exact highlighted ranges without dropping characters", () => {
    const raw = "Before the invite and the invited guest.";
    const parts = highlightedParts(raw, [
      { rawStart: 11, rawEnd: 17 },
      { rawStart: 26, rawEnd: 33 },
    ]);
    expect(parts.map((part) => part.text).join("")).toBe(raw);
    expect(parts.filter((part) => part.marked).map((part) => part.text)).toEqual([
      "invite",
      "invited",
    ]);
  });

  it("merges overlapping ranges", () => {
    const parts = highlightedParts("abcdefghij", [
      { rawStart: 2, rawEnd: 5 },
      { rawStart: 4, rawEnd: 8 },
    ]);
    expect(parts).toEqual([
      { text: "ab", marked: false },
      { text: "cdefgh", marked: true },
      { text: "ij", marked: false },
    ]);
  });
});

