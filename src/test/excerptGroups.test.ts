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

describe("projectExcerptGroups", () => {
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

describe("estimateExcerptRowHeight", () => {
  it("scales with excerpt length and the number of sources", () => {
    const occurrence = makeOccurrence({
      excerptKey: 1,
      contextBefore: "short ",
      contextAfter: " excerpt",
    });
    const placeholderSource = {} as unknown as ExcerptSource;
    const oneSource = { occurrence, sources: [placeholderSource] };
    const manySources = {
      occurrence,
      sources: Array.from({ length: 7 }, () => placeholderSource),
    };
    const longExcerpt = {
      occurrence: {
        ...occurrence,
        contextBefore: "long context ".repeat(30),
        contextAfter: "long result ".repeat(30),
      },
      sources: oneSource.sources,
    };

    expect(estimateExcerptRowHeight(oneSource)).toBeGreaterThan(0);
    expect(estimateExcerptRowHeight(manySources)).toBeGreaterThan(
      estimateExcerptRowHeight(oneSource),
    );
    expect(estimateExcerptRowHeight(longExcerpt)).toBeGreaterThan(
      estimateExcerptRowHeight(oneSource),
    );
  });
});
