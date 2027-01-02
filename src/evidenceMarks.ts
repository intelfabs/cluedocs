/**
 * Evidence highlighting helpers.
 *
 * Search results carry half-open UTF-8 byte ranges relative to the raw block
 * text. JavaScript strings are UTF-16, so those byte boundaries are converted
 * once, only for slicing the exact preview text. The stored occurrences, focus
 * identity and every other contract stay in bytes.
 */

export interface ByteMarkedRange {
  start: number;
  end: number;
  focused: boolean;
}

export interface MarkedPart {
  text: string;
  marked: boolean;
  focused: boolean;
}

function utf8ScalarLength(codePoint: number): number {
  if (codePoint <= 0x7f) return 1;
  if (codePoint <= 0x7ff) return 2;
  if (codePoint <= 0xffff) return 3;
  return 4;
}

/**
 * Resolve the requested UTF-8 byte boundaries of `raw` to UTF-16 indices in a
 * single Unicode-scalar pass. Boundaries that are negative, fractional,
 * beyond the text or inside a scalar are absent from the returned map.
 */
function utf16BoundaryIndices(raw: string, boundaries: Set<number>): Map<number, number> {
  const resolved = new Map<number, number>();
  const pending = new Set(boundaries);
  if (pending.delete(0)) resolved.set(0, 0);
  let byteOffset = 0;
  let index = 0;
  while (index < raw.length && pending.size > 0) {
    const codePoint = raw.codePointAt(index) as number;
    const codeUnits = codePoint > 0xffff ? 2 : 1;
    index += codeUnits;
    byteOffset += utf8ScalarLength(codePoint);
    if (pending.delete(byteOffset)) resolved.set(byteOffset, index);
  }
  return resolved;
}

/**
 * Split `raw` into unmarked and marked pieces for byte-addressed hits. Invalid
 * ranges are rejected individually; the text and the valid ranges are kept.
 * Every returned slice ends on a scalar boundary, so surrogate pairs are never
 * split.
 */
export function markedPartsFromUtf8Bytes(
  raw: string,
  ranges: readonly ByteMarkedRange[],
): MarkedPart[] {
  const candidates = ranges.filter(
    (range) =>
      Number.isSafeInteger(range.start) &&
      Number.isSafeInteger(range.end) &&
      range.start >= 0 &&
      range.start < range.end,
  );
  const boundaries = new Set<number>();
  for (const range of candidates) {
    boundaries.add(range.start);
    boundaries.add(range.end);
  }
  const indices = utf16BoundaryIndices(raw, boundaries);
  const valid: { start: number; end: number; focused: boolean }[] = [];
  for (const range of candidates) {
    const start = indices.get(range.start);
    const end = indices.get(range.end);
    if (start === undefined || end === undefined) continue;
    valid.push({ start, end, focused: range.focused });
  }
  if (valid.length === 0) {
    return raw.length === 0 ? [] : [{ text: raw, marked: false, focused: false }];
  }
  const points = new Set<number>([0, raw.length]);
  for (const range of valid) {
    points.add(range.start);
    points.add(range.end);
  }
  const sortedPoints = Array.from(points).sort((left, right) => left - right);
  const pointIndex = new Map<number, number>();
  sortedPoints.forEach((point, index) => pointIndex.set(point, index));
  const markedDelta = new Array<number>(sortedPoints.length).fill(0);
  const focusedDelta = new Array<number>(sortedPoints.length).fill(0);
  for (const range of valid) {
    const start = pointIndex.get(range.start) as number;
    const end = pointIndex.get(range.end) as number;
    markedDelta[start] += 1;
    markedDelta[end] -= 1;
    if (range.focused) {
      focusedDelta[start] += 1;
      focusedDelta[end] -= 1;
    }
  }
  const parts: MarkedPart[] = [];
  let markedCount = 0;
  let focusedCount = 0;
  for (let index = 0; index < sortedPoints.length - 1; index += 1) {
    markedCount += markedDelta[index];
    focusedCount += focusedDelta[index];
    parts.push({
      text: raw.slice(sortedPoints[index], sortedPoints[index + 1]),
      marked: markedCount > 0,
      focused: focusedCount > 0,
    });
  }
  return parts;
}
