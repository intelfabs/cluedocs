import { describe, expect, it } from "vitest";
import {
  EXTREME_FILE_NAME_LENGTH,
  compactFileName,
  folderPathLabel,
  formatTileLabel,
  isExtremeFileName,
  libraryOwnerLabels,
  shortLibraryId,
} from "../resultCards";

describe("result card file identity helpers", () => {
  it("maps each format to a fixed PDF/DOCX/TXT/MD tile label and a FILE fallback", () => {
    expect(formatTileLabel("pdf")).toBe("PDF");
    expect(formatTileLabel("docx")).toBe("DOCX");
    expect(formatTileLabel("txt")).toBe("TXT");
    expect(formatTileLabel("md")).toBe("MD");
    expect(formatTileLabel(null)).toBe("FILE");
    expect(formatTileLabel(undefined)).toBe("FILE");
  });

  it("keeps ordinary names whole and compacts only extreme names with stem and extension", () => {
    const ordinary = "SS_UTP14_P1_RP_TE.docx";
    expect(compactFileName(ordinary)).toBe(ordinary);
    expect(isExtremeFileName(ordinary)).toBe(false);

    const boundary = `${"a".repeat(EXTREME_FILE_NAME_LENGTH - 4)}.pdf`;
    expect(boundary.length).toBe(EXTREME_FILE_NAME_LENGTH);
    expect(compactFileName(boundary)).toBe(boundary);
    expect(isExtremeFileName(boundary)).toBe(false);

    const stem = `Quarterly_${"VeryLongSegment".repeat(9)}_Final`;
    const extreme = `${stem}.pdf`;
    const compact = compactFileName(extreme);
    expect(isExtremeFileName(extreme)).toBe(true);
    expect(compact).toBe(`${stem.slice(0, 24)}…${stem.slice(-10)}.pdf`);
    expect(compact.length).toBeLessThan(extreme.length);
    expect(compact.startsWith(stem.slice(0, 24))).toBe(true);
    expect(compact.endsWith("_Final.pdf")).toBe(true);
    // The extension is always preserved.
    expect(compact.endsWith(".docx")).toBe(false);

    const noExtension = "x".repeat(140);
    expect(isExtremeFileName(noExtension)).toBe(true);
    expect(compactFileName(noExtension)).toBe(`${"x".repeat(24)}…${"x".repeat(10)}`);
  });

  it("derives a quiet folder label from relative paths without the file name", () => {
    expect(folderPathLabel("briefings/internal/report.pdf", "report.pdf")).toBe(
      "briefings/internal",
    );
    expect(folderPathLabel("archive\\report.pdf", "report.pdf")).toBe("archive");
    expect(folderPathLabel("report.pdf", "report.pdf")).toBe("");
    expect(folderPathLabel("", "report.pdf")).toBe("");
    // A path that does not end in the display name is shown as supplied.
    expect(folderPathLabel("shared/alias-folder", "report.pdf")).toBe("shared/alias-folder");
  });

  it("uses a short id fallback and prefers supplied library names in owner order", () => {
    expect(shortLibraryId("lib-alpha")).toBe("lib-alpha");
    expect(shortLibraryId("lib-0123456789abcdef")).toBe("lib-0123…");
    expect(libraryOwnerLabels(undefined)).toEqual([]);
    expect(libraryOwnerLabels([])).toEqual([]);
    expect(libraryOwnerLabels(["lib-alpha", "lib-0123456789abcdef"])).toEqual([
      { id: "lib-alpha", label: "lib-alpha", named: false },
      { id: "lib-0123456789abcdef", label: "lib-0123…", named: false },
    ]);
    expect(
      libraryOwnerLabels(["lib-alpha", "lib-beta", "lib-alpha"], {
        "lib-alpha": "Harborlight",
        "lib-beta": "Signal Lab Archive",
      }),
    ).toEqual([
      { id: "lib-alpha", label: "Harborlight", named: true },
      { id: "lib-beta", label: "Signal Lab Archive", named: true },
    ]);
    expect(libraryOwnerLabels(["lib-missing"], { "lib-alpha": "Harborlight" })).toEqual([
      { id: "lib-missing", label: "lib-missing", named: false },
    ]);
  });
});
