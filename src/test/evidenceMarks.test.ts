import { describe, expect, it } from "vitest";
import { markedPartsFromUtf8Bytes, type ByteMarkedRange } from "../evidenceMarks";

const utf8 = new TextEncoder();
const byteLength = (text: string) => utf8.encode(text).length;

function hasLoneSurrogate(text: string): boolean {
  for (let index = 0; index < text.length; index += 1) {
    const unit = text.charCodeAt(index);
    if (unit >= 0xd800 && unit <= 0xdbff) {
      const next = text.charCodeAt(index + 1);
      if (!(next >= 0xdc00 && next <= 0xdfff)) return true;
      index += 1;
    } else if (unit >= 0xdc00 && unit <= 0xdfff) {
      return true;
    }
  }
  return false;
}

describe("markedPartsFromUtf8Bytes", () => {
  it("preserves adjacent and overlapping coverage and the selected mark", () => {
    const raw = "abcdefghij";
    expect(
      markedPartsFromUtf8Bytes(raw, [
        { start: 2, end: 5, focused: false },
        { start: 4, end: 8, focused: true },
      ]),
    ).toEqual([
      { text: "ab", marked: false, focused: false },
      { text: "cd", marked: true, focused: false },
      { text: "e", marked: true, focused: true },
      { text: "fgh", marked: true, focused: true },
      { text: "ij", marked: false, focused: false },
    ]);
    expect(
      markedPartsFromUtf8Bytes(raw, [
        { start: 0, end: 2, focused: true },
        { start: 2, end: 4, focused: false },
      ]),
    ).toEqual([
      { text: "ab", marked: true, focused: true },
      { text: "cd", marked: true, focused: false },
      { text: "efghij", marked: false, focused: false },
    ]);
  });

  it("maps a UTF-8 boundary between surrogate pairs without splitting them", () => {
    const raw = "😀a😀b😀";
    const start = byteLength("😀");
    const parts = markedPartsFromUtf8Bytes(raw, [
      { start, end: start + 1, focused: true },
    ]);
    expect(parts).toEqual([
      { text: "😀", marked: false, focused: false },
      { text: "a", marked: true, focused: true },
      { text: "😀b😀", marked: false, focused: false },
    ]);
    for (const part of parts) expect(hasLoneSurrogate(part.text)).toBe(false);
  });

  it.each([
    { label: "negative", start: -1, end: 4 },
    { label: "fractional start", start: 0.5, end: 4 },
    { label: "fractional end", start: 1, end: 4.5 },
    { label: "reversed", start: 4, end: 1 },
    { label: "empty", start: 2, end: 2 },
    { label: "out-of-bounds", start: 1, end: 99 },
  ])("rejects only the invalid $label range", ({ start, end }) => {
    const raw = "é hit";
    const valid: ByteMarkedRange = {
      start: byteLength("é "),
      end: byteLength("é hit"),
      focused: true,
    };
    const invalid: ByteMarkedRange = { start, end, focused: false };
    expect(markedPartsFromUtf8Bytes(raw, [invalid])).toEqual([
      { text: raw, marked: false, focused: false },
    ]);
    expect(markedPartsFromUtf8Bytes(raw, [valid, invalid])).toEqual([
      { text: "é ", marked: false, focused: false },
      { text: "hit", marked: true, focused: true },
    ]);
  });

  it("rejects boundaries inside multi-byte scalars individually", () => {
    const raw = "é hit";
    expect(
      markedPartsFromUtf8Bytes(raw, [{ start: 0, end: 1, focused: true }]),
    ).toEqual([{ text: raw, marked: false, focused: false }]);
    expect(
      markedPartsFromUtf8Bytes(raw, [{ start: 1, end: 6, focused: true }]),
    ).toEqual([{ text: raw, marked: false, focused: false }]);
    expect(
      markedPartsFromUtf8Bytes(raw, [
        { start: 3, end: 6, focused: true },
        { start: 0, end: 1, focused: true },
      ]),
    ).toEqual([
      { text: "é ", marked: false, focused: false },
      { text: "hit", marked: true, focused: true },
    ]);
  });

  it("returns no parts for empty text and one unmarked part for invalid-only ranges", () => {
    expect(markedPartsFromUtf8Bytes("", [])).toEqual([]);
    expect(markedPartsFromUtf8Bytes("", [{ start: 0, end: 1, focused: true }])).toEqual([]);
    expect(markedPartsFromUtf8Bytes("abc", [])).toEqual([
      { text: "abc", marked: false, focused: false },
    ]);
  });
});
