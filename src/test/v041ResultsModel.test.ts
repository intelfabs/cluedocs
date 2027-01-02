import { describe, expect, it } from "vitest";
import {
  ESTIMATED_DOCUMENT_ROW_HEIGHT,
  buildFoldedExcerptEntries,
  buildResultRows,
  cloneExpansion,
  emptyExpansion,
  estimateInlineExcerptHeight,
  estimateMultiFileExcerptHeight,
  estimateRowHeight,
  excerptSourceKey,
  locationCountLabel,
  matchCountLabel,
  resultRowKey,
  resultSignature,
  restoreExpansion,
  type ResultsExpansion,
} from "../resultsRowModel";
import { projectExcerptGroups } from "../excerptGroups";
import type { ResultsListSnapshot } from "../resultsView";
import type { DocumentHitGroup, StageResult } from "../types";
import {
  makeDocument,
  makeDocumentGroup,
  makeLocation,
  makeOccurrence,
  makeStageResult,
} from "./resultFixtures";

function expansionWith(
  overrides: Partial<{
    documents: string[];
    excerptFiles: string[];
    excerptSources: string[];
  }>,
): ResultsExpansion {
  return {
    documents: new Set(overrides.documents ?? []),
    excerptFiles: new Set(overrides.excerptFiles ?? []),
    excerptSources: new Set(overrides.excerptSources ?? []),
  };
}

/** One PDF document whose only hits are pages 2, 2 and 9. */
function pagesTwoTwoNine() {
  const document = makeDocument("doc-exam", "Mock examination.pdf", {
    format: "pdf",
    extension: "pdf",
    pageCount: 12,
    relativePath: "English / Practice/Mock examination.pdf",
  });
  const page2First = makeOccurrence({
    excerptKey: 10,
    rawStart: 100,
    rawEnd: 109,
    indexAtLocation: 1,
    indexInDocument: 1,
    matchedText: "HKDSE",
    contextBefore: "… Performance Plus for the ",
    contextAfter: " syllabus …",
  });
  const page2Second = makeOccurrence({
    excerptKey: 11,
    rawStart: 400,
    rawEnd: 409,
    indexAtLocation: 2,
    indexInDocument: 2,
    matchedText: "DSE",
    contextBefore: "… held by the ",
    contextAfter: " authority …",
  });
  const page9Only = makeOccurrence({
    excerptKey: 12,
    rawStart: 900,
    rawEnd: 909,
    indexAtLocation: 1,
    indexInDocument: 3,
    matchedText: "exam",
    contextBefore: "… the ",
    contextAfter: " timetable …",
  });
  const page2 = makeLocation(201, [page2First, page2Second], {
    ordinal: 2,
    locator: { kind: "pdf_page", page: 2 },
    locatorLabel: "PDF p.2",
  });
  const page9 = makeLocation(209, [page9Only], {
    ordinal: 9,
    locator: { kind: "pdf_page", page: 9 },
    locatorLabel: "PDF p.9",
  });
  const group = makeDocumentGroup(document, [page2, page9]);
  const result = makeStageResult([group], {
    stageId: "stage-pages",
    query: "HKDSE",
    matchedDocumentCount: 1,
    matchedLocationCount: 2,
    totalOccurrences: 3,
    removedDocumentCount: 0,
    scopeDocumentCount: 1,
  });
  return { document, page2, page9, page2First, page2Second, page9Only, group, result };
}

function manyDocuments(count: number) {
  const groups: DocumentHitGroup[] = Array.from({ length: count }, (_, index) => {
    const document = makeDocument(`doc-${String(index + 1).padStart(2, "0")}`, `file-${index + 1}.pdf`, {
      format: "pdf",
      extension: "pdf",
      relativePath: `deep/folder-${index + 1}/file-${index + 1}.pdf`,
    });
    return makeDocumentGroup(document, [
      makeLocation(1000 + index, [makeOccurrence({ excerptKey: 5, rawStart: index * 10 })]),
    ]);
  });
  return makeStageResult(groups, {
    matchedDocumentCount: count,
    matchedLocationCount: count,
    totalOccurrences: count,
    removedDocumentCount: 0,
    scopeDocumentCount: count,
  });
}

function foldingFixture() {
  const alpha = makeDocument("doc-a", "alpha.docx", { relativePath: "briefings/alpha.docx" });
  const beta = makeDocument("doc-b", "beta.pdf", {
    format: "pdf",
    extension: "pdf",
    relativePath: "briefings/beta.pdf",
  });
  const gamma = makeDocument("doc-c", "gamma.txt", {
    format: "txt",
    extension: "txt",
    relativePath: "briefings/gamma.txt",
  });
  // alpha: two single-file excerpt keys (7 and 9) across two locations.
  const a7First = makeOccurrence({ excerptKey: 7, rawStart: 0, contextBefore: "alpha one " });
  const a9First = makeOccurrence({ excerptKey: 9, rawStart: 20, contextBefore: "alpha two " });
  const a7Repeat = makeOccurrence({ excerptKey: 7, rawStart: 40, contextBefore: "alpha one " });
  const a9Elsewhere = makeOccurrence({ excerptKey: 9, rawStart: 10, contextBefore: "alpha two " });
  const aLoc1 = makeLocation(101, [a7First, a9First, a7Repeat], { locatorLabel: "Paragraph 1" });
  const aLoc2 = makeLocation(103, [a9Elsewhere], { locatorLabel: "Paragraph 4" });
  // beta: participates in shared excerpt 55 (with gamma) and solo excerpt 60.
  const b55 = makeOccurrence({ excerptKey: 55, rawStart: 0, contextBefore: "shared passage " });
  const b60First = makeOccurrence({ excerptKey: 60, rawStart: 30, contextBefore: "beta only " });
  const b60Second = makeOccurrence({ excerptKey: 60, rawStart: 50, contextBefore: "beta only " });
  const bLoc1 = makeLocation(201, [b55, b60First], {
    locator: { kind: "pdf_page", page: 2 },
    locatorLabel: "PDF p.2",
  });
  const bLoc2 = makeLocation(203, [b60Second], {
    locator: { kind: "pdf_page", page: 5 },
    locatorLabel: "PDF p.5",
  });
  // gamma: shared excerpt 55 plus solo excerpt 61.
  const c55 = makeOccurrence({ excerptKey: 55, rawStart: 5, contextBefore: "shared passage " });
  const c61 = makeOccurrence({ excerptKey: 61, rawStart: 25, contextBefore: "gamma only " });
  const cLoc = makeLocation(301, [c55, c61], {
    locator: { kind: "text_lines", start_line: 3, end_line: 3 },
    locatorLabel: "Line 3",
  });
  const groups = [
    makeDocumentGroup(alpha, [aLoc1, aLoc2]),
    makeDocumentGroup(beta, [bLoc1, bLoc2]),
    makeDocumentGroup(gamma, [cLoc]),
  ];
  const result = makeStageResult(groups, {
    stageId: "stage-fold",
    query: "shared",
    matchedDocumentCount: 3,
    matchedLocationCount: 5,
    totalOccurrences: 9,
    removedDocumentCount: 0,
    scopeDocumentCount: 3,
  });
  // Make the shared excerpt's context identical across beta and gamma.
  c55.contextBefore = "shared passage ";
  return { alpha, beta, gamma, groups, result, excerpts: projectExcerptGroups(groups) };
}

describe("v0.4.1 result row model — By document", () => {
  it("starts fully collapsed for any set size (no first-four / all-small auto-expansion)", () => {
    for (const count of [1, 2, 3, 4, 5, 6, 7, 13]) {
      const result = manyDocuments(count);
      const rows = buildResultRows("by-document", result.groups, [], emptyExpansion());
      expect(rows.map((row) => row.type)).toEqual(Array.from({ length: count }, () => "group"));
      expect(rows.map((row) => resultRowKey(row))).toEqual(
        result.groups.map((group) => `group-${group.document.id}`),
      );
      expect(rows.some((row) => row.type === "location")).toBe(false);
    }
  });

  it("discloses only the expanded document's ordered locations, keyed by document ID", () => {
    const fixture = pagesTwoTwoNine();
    const result = fixture.result;
    const rows = buildResultRows(
      "by-document",
      result.groups,
      [],
      expansionWith({ documents: ["doc-exam"] }),
    );
    expect(rows.map((row) => row.type)).toEqual(["group", "location", "location"]);
    expect(rows.map(resultRowKey)).toEqual(["group-doc-exam", "location-201", "location-209"]);

    const first = rows[1];
    const second = rows[2];
    if (first.type !== "location" || second.type !== "location") throw new Error("expected locations");
    expect(first.location).toBe(fixture.page2);
    expect(second.location).toBe(fixture.page9);
    expect(first.location.occurrences.map((item) => item.matchedText)).toEqual(["HKDSE", "DSE"]);
    expect(second.location.occurrences.map((item) => item.matchedText)).toEqual(["exam"]);
    expect(first.group.document.id).toBe("doc-exam");
    expect(result.groups[0].occurrenceCount).toBe(3);
    expect(result.groups[0].locationCount).toBe(2);
  });

  it("uses returned document IDs, not names, for identity and expansion", () => {
    // Two distinct files with identical display names and folder strings.
    const first = makeDocument("doc-left", "report.pdf", {
      format: "pdf",
      extension: "pdf",
      relativePath: "term-a/report.pdf",
    });
    const second = makeDocument("doc-right", "report.pdf", {
      format: "pdf",
      extension: "pdf",
      relativePath: "term-a/report.pdf",
    });
    const groupFirst = makeDocumentGroup(first, [
      makeLocation(11, [makeOccurrence({ excerptKey: 1 })], { locatorLabel: "PDF p.1" }),
    ]);
    const groupSecond = makeDocumentGroup(second, [
      makeLocation(22, [makeOccurrence({ excerptKey: 2 })], { locatorLabel: "PDF p.1" }),
    ]);
    const result = makeStageResult([groupFirst, groupSecond], { stageId: "stage-same-name" });
    const excerpts = projectExcerptGroups(result.groups);

    const collapsed = buildResultRows("by-document", result.groups, excerpts, emptyExpansion());
    expect(collapsed.map(resultRowKey)).toEqual(["group-doc-left", "group-doc-right"]);

    // Expanding by ID discloses only the matching file's locations.
    const onlyLeft = buildResultRows(
      "by-document",
      result.groups,
      excerpts,
      expansionWith({ documents: ["doc-left"] }),
    );
    expect(onlyLeft.map(resultRowKey)).toEqual(["group-doc-left", "location-11", "group-doc-right"]);
    const onlyRight = buildResultRows(
      "by-document",
      result.groups,
      excerpts,
      expansionWith({ documents: ["doc-right"] }),
    );
    expect(onlyRight.map(resultRowKey)).toEqual(["group-doc-left", "group-doc-right", "location-22"]);

    // Grouped folding also keys the entry by document ID.
    const grouped = buildResultRows(
      "grouped",
      result.groups,
      excerpts,
      expansionWith({ excerptFiles: ["doc-right"] }),
    );
    expect(grouped.map(resultRowKey)).toEqual(["excerptfile-doc-left", "excerptfile-doc-right", "excerpt-2"]);
    const folded = grouped[1];
    if (folded.type !== "excerpt-file") throw new Error("expected folded entry");
    expect(folded.entry.document.id).toBe("doc-right");
    expect(folded.entry.document.displayName).toBe("report.pdf");
    expect(folded.entry.excerpts.map((excerpt) => excerpt.key)).toEqual([2]);
    const inline = grouped[2];
    if (inline.type !== "excerpt-card") throw new Error("expected inline excerpt");
    expect(inline.excerpt.sources[0].location.blockId).toBe(22);
  });

  it("preserves backend document order in rows and reveals targets", () => {
    const result = manyDocuments(13);
    const ids = result.groups.map((group) => group.document.id);
    const expanded = buildResultRows(
      "by-document",
      result.groups,
      [],
      expansionWith({ documents: [ids[12], ids[0], ids[6]] }),
    );
    expect(expanded.filter((row) => row.type === "group").map((row) => {
      if (row.type !== "group") return "";
      return row.group.document.id;
    })).toEqual(ids);
    // Expanded rows are attached in backend order, never in expansion order.
    expect(expanded.map(resultRowKey)).toEqual([
      "group-doc-01", "location-1000",
      "group-doc-02", "group-doc-03", "group-doc-04", "group-doc-05", "group-doc-06",
      "group-doc-07", "location-1006",
      "group-doc-08", "group-doc-09", "group-doc-10", "group-doc-11", "group-doc-12",
      "group-doc-13", "location-1012",
    ]);
  });

  it("does not mutate groups, locations or the expansion passed in", () => {
    const fixture = pagesTwoTwoNine();
    const before = JSON.stringify(fixture.result.groups);
    const expansion = expansionWith({ documents: ["doc-exam"] });
    const snapshot = [...expansion.documents];
    buildResultRows("by-document", fixture.result.groups, [], expansion);
    buildResultRows("grouped", fixture.result.groups, projectExcerptGroups(fixture.result.groups), expansion);
    expect(JSON.stringify(fixture.result.groups)).toBe(before);
    expect([...expansion.documents]).toEqual(snapshot);
  });
});

describe("v0.4.1 result row model — Grouped excerpts folding", () => {
  it("collects single-file-only excerpt cards per document and keeps multi-file groups intact", () => {
    const { excerpts, alpha, beta, gamma } = foldingFixture();
    expect(excerpts.map((excerpt) => [excerpt.key, excerpt.files.length])).toEqual([
      [7, 1],
      [9, 1],
      [55, 2],
      [60, 1],
      [61, 1],
    ]);

    const entries = buildFoldedExcerptEntries(excerpts);
    expect(entries.map((entry) => entry.document.id)).toEqual(["doc-a", "doc-b", "doc-c"]);
    expect(entries.map((entry) => entry.document)).toEqual([alpha, beta, gamma]);
    expect(entries.map((entry) => entry.excerpts.map((excerpt) => excerpt.key))).toEqual([
      [7, 9],
      [60],
      [61],
    ]);
    // alpha: key 7 twice + key 9 twice = 4 matches over locations 101 and 103.
    expect(entries[0].occurrenceCount).toBe(4);
    expect(entries[0].locationCount).toBe(2);
    // beta's solo key 60: two matches on pages 2 and 5.
    expect(entries[1].occurrenceCount).toBe(2);
    expect(entries[1].locationCount).toBe(2);
    // gamma's solo key 61: one match at line 3.
    expect(entries[2].occurrenceCount).toBe(1);
    expect(entries[2].locationCount).toBe(1);
    // The shared excerpt 55 is never folded into the file entries.
    expect(entries.flatMap((entry) => entry.excerpts.map((excerpt) => excerpt.key))).not.toContain(55);
  });

  it("builds collapsed rows in first-appearance order with file entries and multi-file groups", () => {
    const { excerpts, result } = foldingFixture();
    const rows = buildResultRows("grouped", result.groups, excerpts, emptyExpansion());
    expect(rows.map((row) => row.type)).toEqual([
      "excerpt-file",
      "excerpt",
      "excerpt-file",
      "excerpt-file",
    ]);
    expect(rows.map(resultRowKey)).toEqual([
      "excerptfile-doc-a",
      "excerpt-55",
      "excerptfile-doc-b",
      "excerptfile-doc-c",
    ]);
    const multi = rows[1];
    if (multi.type !== "excerpt") throw new Error("expected multi-file card");
    expect(multi.excerpt.key).toBe(55);
    expect(multi.excerpt.files.map((file) => file.document.id)).toEqual(["doc-b", "doc-c"]);
    expect(multi.excerpt.documentCount).toBe(2);
    // Every source file appears once in the multi-file group.
    expect(new Set(multi.excerpt.files.map((file) => file.document.id)).size).toBe(
      multi.excerpt.files.length,
    );
    // Each collected excerpt retains its original excerpt key and hits.
    const entryA = rows[0];
    if (entryA.type !== "excerpt-file") throw new Error("expected folded entry");
    expect(entryA.entry.excerpts.map((excerpt) => excerpt.key)).toEqual([7, 9]);
    const key7 = entryA.entry.excerpts[0];
    expect(key7.files[0].sources.map((source) => source.location.blockId)).toEqual([101]);
    expect(key7.files[0].occurrenceCount).toBe(2);
  });

  it("discloses collected excerpt cards beneath the file entry and keeps multi-file cards intact", () => {
    const { excerpts, result } = foldingFixture();
    const rows = buildResultRows(
      "grouped",
      result.groups,
      excerpts,
      expansionWith({ excerptFiles: ["doc-a"] }),
    );
    expect(rows.map((row) => row.type)).toEqual([
      "excerpt-file",
      "excerpt-card",
      "excerpt-card",
      "excerpt",
      "excerpt-file",
      "excerpt-file",
    ]);
    expect(rows.map(resultRowKey)).toEqual([
      "excerptfile-doc-a",
      "excerpt-7",
      "excerpt-9",
      "excerpt-55",
      "excerptfile-doc-b",
      "excerptfile-doc-c",
    ]);
    const card7 = rows[1];
    const card9 = rows[2];
    if (card7.type !== "excerpt-card" || card9.type !== "excerpt-card") throw new Error("expected cards");
    expect(card7.entryIndex).toBe(0);
    expect(card9.entryIndex).toBe(0);
    // Key 7 has two individually addressable occurrences at one location.
    expect(card7.excerpt.files[0].sources[0].occurrences).toHaveLength(2);
    expect(card7.excerpt.sources).toHaveLength(1);
    // Key 9 has one occurrence at each of two locations, both behind the entry.
    expect(card9.excerpt.files[0].sources.map((source) => source.location.blockId)).toEqual([101, 103]);
    // Multi-file card 55 stays a single card; source-file disclosures are keyed by excerpt + document ID.
    const multi = rows[3];
    if (multi.type !== "excerpt") throw new Error("expected multi-file card");
    expect(multi.excerpt.files.map((file) => file.document.id)).toEqual(["doc-b", "doc-c"]);

    const sourcesKey = excerptSourceKey(55, "doc-b");
    const detailRows = buildResultRows(
      "grouped",
      result.groups,
      excerpts,
      expansionWith({ excerptFiles: ["doc-a"], excerptSources: [sourcesKey] }),
    );
    expect(detailRows.map(resultRowKey)).toEqual(rows.map(resultRowKey));
    expect(sourcesKey).toBe("55\u0000doc-b");
  });

  it("collapses a small set too: no grouped entry or source disclosure opens by itself", () => {
    const solo = makeDocument("solo", "solo-notes.txt", { format: "txt", extension: "txt" });
    const occurrence = makeOccurrence({ excerptKey: 12, matchedText: "evidence", contextBefore: "One ", contextAfter: " is enough." });
    const group = makeDocumentGroup(solo, [makeLocation(1, [occurrence], { locatorLabel: "Line 3" })]);
    const result = makeStageResult([group]);
    const excerpts = projectExcerptGroups(result.groups);
    const rows = buildResultRows("grouped", result.groups, excerpts, emptyExpansion());
    expect(rows.map((row) => row.type)).toEqual(["excerpt-file"]);
    expect(resultRowKey(rows[0])).toBe("excerptfile-solo");

    const { excerpts: shared } = foldingFixture();
    const multiOnly = buildResultRows("grouped", [], shared.filter((excerpt) => excerpt.files.length > 1), emptyExpansion());
    expect(multiOnly.map((row) => row.type)).toEqual(["excerpt"]);
    expect(multiOnly.map(resultRowKey)).toEqual(["excerpt-55"]);
  });

  it("represents a document in both its solo entry and each distinct shared passage once", () => {
    const { excerpts } = foldingFixture();
    const entries = buildFoldedExcerptEntries(excerpts);
    const entryB = entries.find((entry) => entry.document.id === "doc-b")!;
    expect(entryB.excerpts.map((excerpt) => excerpt.key)).toEqual([60]);
    const multiForB = excerpts.filter(
      (excerpt) => excerpt.files.length > 1 && excerpt.files.some((file) => file.document.id === "doc-b"),
    );
    expect(multiForB.map((excerpt) => excerpt.key)).toEqual([55]);
    for (const excerpt of multiForB) {
      expect(excerpt.files.filter((file) => file.document.id === "doc-b")).toHaveLength(1);
    }
  });
});

describe("v0.4.1 result snapshot, signature and labels", () => {
  it("restores expansion and scroll only for the exact stage and result signature", () => {
    const fixture = pagesTwoTwoNine();
    const signature = resultSignature(fixture.result);
    const snapshot: ResultsListSnapshot = {
      stageId: "stage-pages",
      signature,
      expandedDocumentIds: ["doc-exam"],
      expandedExcerptFileIds: ["doc-exam"],
      expandedExcerptSourceKeys: ["55\u0000doc-exam"],
      scrollTop: 320,
    };
    const restored = restoreExpansion(snapshot, "stage-pages", signature);
    expect(restored).not.toBeNull();
    expect([...restored!.expansion.documents]).toEqual(["doc-exam"]);
    expect([...restored!.expansion.excerptFiles]).toEqual(["doc-exam"]);
    expect([...restored!.expansion.excerptSources]).toEqual(["55\u0000doc-exam"]);
    expect(restored!.scrollTop).toBe(320);

    // Different stage, an in-place edit (other signature), or no snapshot: nothing is restored.
    expect(restoreExpansion(snapshot, "stage-other", signature)).toBeNull();
    expect(restoreExpansion(snapshot, "stage-pages", `${signature}-edited`)).toBeNull();
    expect(restoreExpansion(null, "stage-pages", signature)).toBeNull();
    expect(restoreExpansion(undefined, "stage-pages", signature)).toBeNull();
    expect(restoreExpansion({ ...snapshot, scrollTop: -50 }, "stage-pages", signature)!.scrollTop).toBe(0);
    expect(restoreExpansion({ ...snapshot, expandedDocumentIds: "doc-exam" as unknown as string[] }, "stage-pages", signature)).toBeNull();
  });

  it("signature is content-based: survives new object identities and changes on edits", () => {
    const fixture = pagesTwoTwoNine();
    const original = resultSignature(fixture.result);
    const clone: StageResult = JSON.parse(JSON.stringify(fixture.result));
    expect(clone).not.toBe(fixture.result);
    expect(resultSignature(clone)).toBe(original);

    expect(resultSignature({ ...fixture.result, stageId: "stage-2" })).not.toBe(original);
    expect(resultSignature({ ...fixture.result, query: "other" })).not.toBe(original);
    expect(resultSignature({ ...fixture.result, mode: "prefix" })).not.toBe(original);
    expect(resultSignature({ ...fixture.result, matchCase: true })).not.toBe(original);
    expect(resultSignature({ ...fixture.result, totalOccurrences: 4 })).not.toBe(original);
    expect(
      resultSignature({ ...fixture.result, groups: [{ ...fixture.result.groups[0], document: { ...fixture.result.groups[0].document, id: "doc-renamed" } }] }),
    ).not.toBe(original);
    // A document filter is not part of the result: the signature is unchanged.
    const filtered = { ...fixture.result, groups: [fixture.result.groups[0]] };
    expect(resultSignature(filtered)).toBe(original);
  });

  it("cloneExpansion copies every set so toggles never mutate prior state", () => {
    const original = expansionWith({
      documents: ["doc-a"],
      excerptFiles: ["doc-b"],
      excerptSources: ["7\u0000doc-b"],
    });
    const clone = cloneExpansion(original);
    clone.documents.add("doc-c");
    clone.excerptFiles.delete("doc-b");
    clone.excerptSources.add("9\u0000doc-b");
    expect([...original.documents]).toEqual(["doc-a"]);
    expect([...original.excerptFiles]).toEqual(["doc-b"]);
    expect([...original.excerptSources]).toEqual(["7\u0000doc-b"]);
  });

  it("labels counts by format without changing any underlying number", () => {
    expect(matchCountLabel(1)).toBe("1 match");
    expect(matchCountLabel(3)).toBe("3 matches");
    expect(locationCountLabel("pdf", 1)).toBe("1 page");
    expect(locationCountLabel("pdf", 2)).toBe("2 pages");
    expect(locationCountLabel("docx", 1)).toBe("1 location");
    expect(locationCountLabel("docx", 4)).toBe("4 locations");
    expect(locationCountLabel("txt", 3)).toBe("3 locations");
    expect(locationCountLabel("md", 2)).toBe("2 locations");
    expect(locationCountLabel(null, 2)).toBe("2 locations");
  });

  it("row height estimates are positive, bounded for collapsed rows and monotonic in content", () => {
    expect(ESTIMATED_DOCUMENT_ROW_HEIGHT).toBeLessThanOrEqual(83);
    const fixture = pagesTwoTwoNine();
    const groupRow = buildResultRows("by-document", fixture.result.groups, [], emptyExpansion())[0];
    expect(estimateRowHeight(groupRow)).toBe(ESTIMATED_DOCUMENT_ROW_HEIGHT);
    const expandedRows = buildResultRows(
      "by-document",
      fixture.result.groups,
      [],
      expansionWith({ documents: ["doc-exam"] }),
    );
    expect(estimateRowHeight(expandedRows[1])).toBeGreaterThan(0);
    expect(estimateRowHeight(undefined)).toBe(ESTIMATED_DOCUMENT_ROW_HEIGHT);

    const { excerpts } = foldingFixture();
    const [seven, nine, multi] = [excerpts[0], excerpts[1], excerpts[2]];
    expect(estimateInlineExcerptHeight(seven)).toBeGreaterThan(0);
    const longer = {
      ...seven,
      occurrence: {
        ...seven.occurrence,
        contextBefore: "long context ".repeat(40),
        contextAfter: "long context ".repeat(40),
      },
    };
    expect(estimateInlineExcerptHeight(longer)).toBeGreaterThan(estimateInlineExcerptHeight(seven));
    expect(estimateMultiFileExcerptHeight(multi)).toBeGreaterThan(estimateInlineExcerptHeight(nine));
    const moreFiles = {
      ...multi,
      files: [...multi.files, { ...multi.files[0], document: { ...multi.files[0].document, id: "doc-extra" } }],
    };
    expect(estimateMultiFileExcerptHeight(moreFiles)).toBeGreaterThan(
      estimateMultiFileExcerptHeight(multi),
    );
    const folded = buildResultRows("grouped", fixture.result.groups, excerpts, emptyExpansion())
      .filter((row) => row.type === "excerpt-file" || row.type === "excerpt");
    for (const row of folded) expect(estimateRowHeight(row)).toBeGreaterThan(0);
  });
});
