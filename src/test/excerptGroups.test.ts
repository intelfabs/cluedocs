import { describe, expect, it } from "vitest";
import {
  estimateExcerptRowHeight,
  projectExcerptGroups,
  type ExcerptSource,
} from "../excerptGroups";
import type { DocumentHitGroup } from "../types";
import {
  makeDocument,
  makeDocumentGroup,
  makeLocation,
  makeOccurrence,
} from "./resultFixtures";

function mixedFixture() {
    const alpha = makeDocument("doc-a", "alpha.docx");
    const beta = makeDocument("doc-b", "beta.pdf", { format: "pdf", extension: "pdf" });
    const gamma = makeDocument("doc-c", "gamma.txt", { format: "txt", extension: "txt" });

    // One location can contribute occurrences to more than one excerpt group.
    const aFirst = makeOccurrence({ excerptKey: 7, rawStart: 0, indexAtLocation: 1 });
    const aOtherKey = makeOccurrence({ excerptKey: 9, rawStart: 20, indexAtLocation: 2 });
    const aRepeatKey = makeOccurrence({ excerptKey: 7, rawStart: 40, indexAtLocation: 3 });

    // A second location in the same document has repeated hits of one key.
    const aSecondLocationFirst = makeOccurrence({
      excerptKey: 7,
      rawStart: 0,
      indexAtLocation: 1,
      indexInDocument: 4,
    });
    const aSecondLocationRepeat = makeOccurrence({
      excerptKey: 7,
      rawStart: 30,
      indexAtLocation: 2,
      indexInDocument: 5,
    });
    const aThirdLocation = makeOccurrence({
      excerptKey: 9,
      rawStart: 12,
      indexAtLocation: 1,
      indexInDocument: 6,
    });

    const betaOtherKey = makeOccurrence({ excerptKey: 9, rawStart: 9 });
    const betaSingleton = makeOccurrence({ excerptKey: 11, rawStart: 30 });
    const gammaKey7 = makeOccurrence({ excerptKey: 7, rawStart: 8 });
    const gammaKey9 = makeOccurrence({ excerptKey: 9, rawStart: 18 });

    const input: DocumentHitGroup[] = [
      makeDocumentGroup(alpha, [
        makeLocation(101, [aFirst, aOtherKey, aRepeatKey]),
        makeLocation(102, [aSecondLocationFirst, aSecondLocationRepeat]),
        makeLocation(103, [aThirdLocation]),
      ]),
      makeDocumentGroup(beta, [
        makeLocation(201, [betaOtherKey], {
          locator: { kind: "pdf_page", page: 2 },
          locatorLabel: "Page 2",
        }),
        makeLocation(202, [betaSingleton], {
          locator: { kind: "pdf_page", page: 4 },
          locatorLabel: "Page 4",
        }),
      ]),
      makeDocumentGroup(gamma, [
        makeLocation(301, [gammaKey7], {
          locator: { kind: "text_lines", start_line: 3, end_line: 3 },
          locatorLabel: "Line 3",
        }),
        makeLocation(302, [gammaKey9], {
          locator: { kind: "text_lines", start_line: 8, end_line: 8 },
          locatorLabel: "Line 8",
        }),
      ]),
    ];

    return {
      input,
      documents: { alpha, beta, gamma },
      occurrences: {
        aFirst,
        aOtherKey,
        aRepeatKey,
        aSecondLocationFirst,
        aSecondLocationRepeat,
        aThirdLocation,
        betaOtherKey,
        betaSingleton,
        gammaKey7,
        gammaKey9,
      },
    };
}

describe("projectExcerptGroups", () => {
  it("orders groups and sources by first appearance with distinct document counts", () => {
    const { input, documents } = mixedFixture();
    const projected = projectExcerptGroups(input);

    expect(projected.map((group) => group.key)).toEqual([7, 9, 11]);

    const [key7, key9, key11] = projected;
    expect(key7.document).toBe(documents.alpha);
    expect(key7.location.blockId).toBe(101);
    expect(key7.occurrence.rawStart).toBe(0);
    expect(key7.sources.map((source) => source.location.blockId)).toEqual([101, 102, 301]);
    expect(key7.sources.map((source) => source.document.id)).toEqual(["doc-a", "doc-a", "doc-c"]);
    expect(key7.documentCount).toBe(2);
    expect(key7.sources).toHaveLength(3);

    expect(key9.document).toBe(documents.alpha);
    expect(key9.location.blockId).toBe(101);
    expect(key9.occurrence.rawStart).toBe(20);
    expect(key9.sources.map((source) => source.location.blockId)).toEqual([101, 103, 201, 302]);
    expect(key9.sources.map((source) => source.document.id)).toEqual([
      "doc-a",
      "doc-a",
      "doc-b",
      "doc-c",
    ]);
    expect(key9.documentCount).toBe(3);
    expect(key9.sources).toHaveLength(4);

    expect(key11.document).toBe(documents.beta);
    expect(key11.sources.map((source) => source.document.id)).toEqual(["doc-b"]);
    expect(key11.documentCount).toBe(1);
    expect(key11.sources).toHaveLength(1);

    for (const group of projected) {
      expect(group.occurrence).toBe(group.sources[0].occurrence);
      expect(group.documentCount).toBe(new Set(group.sources.map((source) => source.document.id)).size);
    }
  });

  it("coalesces repeated same-group hits at one location without losing references", () => {
    const { input, occurrences } = mixedFixture();
    const projected = projectExcerptGroups(input);
    const key7 = projected.find((group) => group.key === 7)!;
    const firstSource = key7.sources[0];
    const secondSource = key7.sources[1];

    expect(firstSource.location.blockId).toBe(101);
    expect(firstSource.occurrence).toBe(occurrences.aFirst);
    expect(firstSource.occurrences).toEqual([
      occurrences.aFirst,
      occurrences.aRepeatKey,
    ]);

    expect(secondSource.location.blockId).toBe(102);
    expect(secondSource.occurrence).toBe(occurrences.aSecondLocationFirst);
    expect(secondSource.occurrences).toEqual([
      occurrences.aSecondLocationFirst,
      occurrences.aSecondLocationRepeat,
    ]);

    // The same location is independently present in the other key's group,
    // targeting that group's corresponding occurrence.
    const key9 = projected.find((group) => group.key === 9)!;
    const sourceAt101 = key9.sources.find((source) => source.location.blockId === 101)!;
    expect(sourceAt101.occurrence).toBe(occurrences.aOtherKey);
    expect(sourceAt101.occurrences).toEqual([occurrences.aOtherKey]);
    expect(sourceAt101).not.toBe(firstSource);
  });

  it("accounts for every raw occurrence exactly once and does not mutate input", () => {
    const { input } = mixedFixture();
    const rawOccurrences = input.flatMap((group) =>
      group.locations.flatMap((location) => location.occurrences),
    );
    const inputShapeBefore = input.map((group) => ({
      locations: group.locations.map((location) => location.occurrences.map((occurrence) => occurrence.excerptKey)),
      occurrenceCount: group.occurrenceCount,
    }));

    const projected = projectExcerptGroups(input);
    const projectedOccurrences = projected.flatMap((group) =>
      group.sources.flatMap((source) => source.occurrences),
    );

    expect(projectedOccurrences).toHaveLength(rawOccurrences.length);
    for (const occurrence of rawOccurrences) {
      expect(projectedOccurrences.filter((candidate) => candidate === occurrence)).toHaveLength(1);
    }
    expect(
      input.map((group) => ({
        locations: group.locations.map((location) =>
          location.occurrences.map((occurrence) => occurrence.excerptKey),
        ),
        occurrenceCount: group.occurrenceCount,
      })),
    ).toEqual(inputShapeBefore);

    for (const group of projected) {
      for (const source of group.sources) {
        expect(source.occurrence).toBe(source.occurrences[0]);
        expect(source.occurrences.every((occurrence) => occurrence.excerptKey === group.key)).toBe(true);
      }
    }
  });

  it("keeps singleton and no-duplicate searches in first-appearance order", () => {
    const first = makeDocument("one", "one.txt");
    const second = makeDocument("two", "two.md");
    const a = makeOccurrence({ excerptKey: 42, rawStart: 5 });
    const b = makeOccurrence({ excerptKey: 3, rawStart: 10 });
    const projected = projectExcerptGroups([
      makeDocumentGroup(first, [makeLocation(1, [a])]),
      makeDocumentGroup(second, [makeLocation(2, [b])]),
    ]);

    expect(projected.map((group) => group.key)).toEqual([42, 3]);
    expect(projected.map((group) => group.sources.length)).toEqual([1, 1]);
    expect(projected.map((group) => group.documentCount)).toEqual([1, 1]);
    expect(projectExcerptGroups([])).toEqual([]);
  });
});

function makeSource(
  document: ReturnType<typeof makeDocument>,
  blockId: number,
  occurrences: ReturnType<typeof makeOccurrence>[],
): ExcerptSource {
  return {
    document,
    location: makeLocation(blockId, occurrences),
    occurrence: occurrences[0],
    occurrences,
  };
}

function excerptFor(
  occurrence: ReturnType<typeof makeOccurrence>,
  sources: ExcerptSource[],
) {
  return projectExcerptGroups([
    makeDocumentGroup(sources[0].document, [sources[0].location]),
    ...sources.slice(1).map((source) => makeDocumentGroup(source.document, [source.location])),
  ]).find((group) => group.key === occurrence.excerptKey)!;
}

describe("ExcerptGroup document files", () => {
  it("groups sources into one file section per distinct document in first-appearance order", () => {
    const { input, documents } = mixedFixture();
    const projected = projectExcerptGroups(input);
    const key7 = projected.find((group) => group.key === 7)!;

    // Key 7 has three source locations across two documents (alpha twice).
    expect(key7.sources.map((source) => source.location.blockId)).toEqual([101, 102, 301]);
    expect(key7.files.map((file) => file.document.id)).toEqual(["doc-a", "doc-c"]);
    expect(key7.files.map((file) => file.document)).toEqual([documents.alpha, documents.gamma]);

    const [alphaFile, gammaFile] = key7.files;
    expect(alphaFile.sources.map((source) => source.location.blockId)).toEqual([101, 102]);
    // Every occurrence of the repeated key at a location still counts: the
    // locator opens the first and the extra occurrence has its own control.
    expect(alphaFile.sources[0].occurrences).toHaveLength(2);
    expect(alphaFile.sources[1].occurrences).toHaveLength(2);
    expect(alphaFile.occurrenceCount).toBe(4);
    expect(gammaFile.sources.map((source) => source.location.blockId)).toEqual([301]);
    expect(gammaFile.occurrenceCount).toBe(1);
    // documentCount still counts distinct documents, not source rows.
    expect(key7.documentCount).toBe(2);
    expect(key7.files).toHaveLength(key7.documentCount);

    // Key 9 spans three documents and four locations.
    const key9 = projected.find((group) => group.key === 9)!;
    expect(key9.files.map((file) => file.document.id)).toEqual(["doc-a", "doc-b", "doc-c"]);
    expect(key9.files.map((file) => file.sources.length)).toEqual([2, 1, 1]);
    expect(key9.files.map((file) => file.occurrenceCount)).toEqual([2, 1, 1]);
    expect(key9.documentCount).toBe(3);
    expect(key9.sources).toHaveLength(4);
  });

  it("carries owner metadata from the DocumentHitGroup through sources, files and group", () => {
    const alpha = makeDocument("doc-a", "alpha.docx");
    const beta = makeDocument("doc-b", "beta.docx");
    const first = makeOccurrence({ excerptKey: 5, rawStart: 0 });
    const second = makeOccurrence({ excerptKey: 5, rawStart: 20 });
    const third = makeOccurrence({ excerptKey: 5, rawStart: 40 });
    const alphaGroup = makeDocumentGroup(alpha, [
      makeLocation(1, [first, second]),
      makeLocation(2, [third]),
    ]);
    alphaGroup.ownerLibraryIds = ["lib-alpha", "lib-shared"];
    alphaGroup.versionMismatch = true;
    const betaGroup = makeDocumentGroup(beta, [makeLocation(3, [makeOccurrence({ excerptKey: 5 })])]);
    betaGroup.ownerLibraryIds = ["lib-beta"];

    const [group] = projectExcerptGroups([alphaGroup, betaGroup]);
    expect(group.ownerLibraryIds).toEqual(["lib-alpha", "lib-shared"]);
    expect(group.versionMismatch).toBe(true);
    expect(group.files.map((file) => file.ownerLibraryIds)).toEqual([
      ["lib-alpha", "lib-shared"],
      ["lib-beta"],
    ]);
    expect(group.files[0].versionMismatch).toBe(true);
    expect(group.files[1].versionMismatch).toBeUndefined();
    for (const source of group.sources) {
      expect(source.ownerLibraryIds).toBe(
        source.document.id === "doc-a" ? alphaGroup.ownerLibraryIds : betaGroup.ownerLibraryIds,
      );
    }
    // Without owner metadata nothing is invented.
    const plain = projectExcerptGroups([makeDocumentGroup(alpha, [makeLocation(1, [first])])]);
    expect(plain[0].ownerLibraryIds).toBeUndefined();
    expect(plain[0].versionMismatch).toBeUndefined();
    expect(plain[0].files[0].ownerLibraryIds).toBeUndefined();
  });

  it("projects one-document and multi-document cards from the same source model", () => {
    const solo = makeDocument("solo", "solo.txt");
    const other = makeDocument("other", "other.pdf", { format: "pdf", extension: "pdf" });
    const first = makeOccurrence({ excerptKey: 3, rawStart: 0 });
    const repeat = makeOccurrence({ excerptKey: 3, rawStart: 12 });
    const elsewhere = makeOccurrence({ excerptKey: 3, rawStart: 24 });
    const otherHit = makeOccurrence({ excerptKey: 3, rawStart: 36 });

    // One distinct document, two locations, three occurrences.
    const single = projectExcerptGroups([
      makeDocumentGroup(solo, [
        makeLocation(1, [first, repeat]),
        makeLocation(2, [elsewhere]),
      ]),
    ]);
    expect(single).toHaveLength(1);
    expect(single[0].files).toHaveLength(1);
    expect(single[0].files[0].sources).toHaveLength(2);
    expect(single[0].files[0].occurrenceCount).toBe(3);
    expect(single[0].documentCount).toBe(1);

    // Two distinct documents stay two file sections even with one shared key.
    const multiple = projectExcerptGroups([
      makeDocumentGroup(solo, [makeLocation(1, [first, repeat])]),
      makeDocumentGroup(other, [makeLocation(2, [otherHit])]),
    ]);
    expect(multiple).toHaveLength(1);
    expect(multiple[0].files.map((file) => file.document.id)).toEqual(["solo", "other"]);
    expect(multiple[0].documentCount).toBe(2);
    expect(multiple[0].files.map((file) => file.occurrenceCount)).toEqual([2, 1]);
    // Representative passage stays the first-appearing occurrence.
    expect(multiple[0].occurrence).toBe(first);
  });
});

describe("estimateExcerptRowHeight", () => {
  const document = makeDocument("doc-estimate", "estimate.txt");
  const occurrence = makeOccurrence({
    excerptKey: 1,
    contextBefore: "short ",
    contextAfter: " excerpt",
  });
  const occurrenceOf = (source: ReturnType<typeof makeSource>) => source.occurrences[0];

  it("scales with excerpt length and the number of sources", () => {
    const one = makeSource(document, 1, [occurrence]);
    const oneSource = excerptFor(one.occurrence, [one]);
    const many = Array.from({ length: 7 }, (_, index) => {
      const doc = makeDocument(`doc-${index}`, `file-${index}.docx`);
      return makeSource(doc, index + 1, [{ ...occurrenceOf(one), rawStart: index * 10 }]);
    });
    const manySources = excerptFor(one.occurrence, many);
    const longSource = makeSource(document, 2, [
      {
        ...occurrence,
        contextBefore: "long context ".repeat(30),
        contextAfter: "long result ".repeat(30),
      },
    ]);
    const longExcerpt = excerptFor(longSource.occurrence, [longSource]);

    expect(estimateExcerptRowHeight(oneSource)).toBeGreaterThan(0);
    expect(estimateExcerptRowHeight(manySources)).toBeGreaterThan(
      estimateExcerptRowHeight(oneSource),
    );
    expect(estimateExcerptRowHeight(longExcerpt)).toBeGreaterThan(
      estimateExcerptRowHeight(oneSource),
    );
  });

  it("reflects the file-row heading, extra locator occurrences and row gap of the new card", () => {
    const oneHit = makeSource(document, 1, [occurrence]);
    const single = excerptFor(oneHit.occurrence, [oneHit]);
    const repeatedAtLocation = makeSource(document, 1, [
      occurrence,
      { ...occurrence, rawStart: 30, indexAtLocation: 2 },
    ]);
    const oneFileTwoOccurrences = excerptFor(repeatedAtLocation.occurrence, [repeatedAtLocation]);
    const secondDoc = makeDocument("doc-second", "second.pdf", { format: "pdf", extension: "pdf" });
    const secondHit = makeSource(secondDoc, 2, [
      { ...occurrence, rawStart: 60, indexAtLocation: 1 },
    ]);
    const twoDocuments = excerptFor(oneHit.occurrence, [oneHit, secondHit]);
    const secondLocationSameDoc = makeSource(document, 3, [
      { ...occurrence, rawStart: 90, indexAtLocation: 1 },
    ]);
    const oneFileTwoLocations = excerptFor(oneHit.occurrence, [oneHit, secondLocationSameDoc]);

    // One file row plus one locator control is the baseline.
    expect(estimateExcerptRowHeight(single)).toBeGreaterThan(44);
    // A repeated occurrence adds its own selectable control.
    expect(estimateExcerptRowHeight(oneFileTwoOccurrences)).toBeGreaterThan(
      estimateExcerptRowHeight(single),
    );
    // Another location in the same file adds a locator under the same heading.
    expect(estimateExcerptRowHeight(oneFileTwoLocations)).toBeGreaterThan(
      estimateExcerptRowHeight(single),
    );
    // A second distinct document adds the "Same passage" heading and a file row.
    expect(estimateExcerptRowHeight(twoDocuments)).toBeGreaterThan(
      estimateExcerptRowHeight(oneFileTwoLocations),
    );

    // Exact structure of a one-document, one-location card: card padding and
    // border (22) + trailing row gap (10) + wrapped excerpt lines (23.2 each)
    // + passage padding (10) + one 44px file row, a 4px gap, one 26px locator
    // control and 4px locator padding.
    const visibleChars =
      occurrence.contextBefore.length + occurrence.matchedText.length + occurrence.contextAfter.length;
    const lines = Math.max(1, Math.ceil(visibleChars / 84));
    expect(estimateExcerptRowHeight(single)).toBeCloseTo(
      22 + 10 + lines * 23.2 + 10 + (44 + 4 + 26 + 4),
      5,
    );
  });
});
