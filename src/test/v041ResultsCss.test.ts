import { afterEach, describe, expect, it } from "vitest";
import "../components/ResultsList.css";

/**
 * Geometry guard for request 6: compact rows must fit at least six ordinary
 * collapsed documents in a 500 CSS px-high results area at normal scale,
 * without shrinking the reading text. The numbers come from the declarations
 * in ResultsList.css, so this test fails if padding, gaps, line-heights or
 * font sizes drift the layout back toward the old tall cards.
 */

interface StyleRuleLike {
  selectorText: string;
  declarations: Map<string, string>;
  media: string | null;
}

function collectRules(): StyleRuleLike[] {
  const collected: StyleRuleLike[] = [];
  const visit = (rules: CSSRuleList | null, media: string | null) => {
    for (const rule of Array.from(rules ?? [])) {
      if ("cssRules" in rule && "conditionText" in rule) {
        // Normalize the media condition so jsdom's whitespace/parentheses
        // formatting cannot make a selector lookup miss.
        const normalized = (rule as CSSMediaRule).conditionText
          .replace(/[()\s]/g, "")
          .toLowerCase();
        visit((rule as CSSMediaRule).cssRules, normalized);
        continue;
      }
      if (!("selectorText" in rule)) continue;
      const styleRule = rule as CSSStyleRule;
      collected.push({
        selectorText: styleRule.selectorText,
        declarations: declarationsOf(styleRule.cssText),
        media,
      });
    }
  };
  for (const sheet of Array.from(document.styleSheets)) {
    let cssRules: CSSRuleList | null = null;
    try {
      cssRules = sheet.cssRules;
    } catch {
      cssRules = null;
    }
    visit(cssRules, null);
  }
  return collected;
}

function declarationsOf(ruleText: string): Map<string, string> {
  const body = ruleText.slice(ruleText.indexOf("{") + 1, ruleText.lastIndexOf("}"));
  const declarations = new Map<string, string>();
  for (const part of body.split(";")) {
    const colon = part.indexOf(":");
    if (colon < 0) continue;
    declarations.set(
      part.slice(0, colon).trim().toLowerCase(),
      part.slice(colon + 1).trim().toLowerCase(),
    );
  }
  return declarations;
}

let cachedRules: StyleRuleLike[] | null = null;
function rules(): StyleRuleLike[] {
  if (!cachedRules) cachedRules = collectRules();
  return cachedRules;
}

function declarationsFor(selector: string, media: string | null = null): Map<string, string> {
  const merged = new Map<string, string>();
  for (const rule of rules()) {
    if (rule.media !== media) continue;
    if (rule.selectorText.split(",").map((part) => part.trim()).includes(selector)) {
      for (const [property, value] of rule.declarations) merged.set(property, value);
    }
  }
  return merged;
}

function required(selector: string, media: string | null = null): Map<string, string> {
  const declarations = declarationsFor(selector, media);
  expect(declarations.size, `missing CSS rule ${selector}`).toBeGreaterThan(0);
  return declarations;
}

function px(value: string | undefined): number {
  if (!value) throw new Error("missing length value");
  const match = /^(-?[\d.]+)px$/.exec(value.trim());
  if (!match) throw new Error(`expected px length, got ${value}`);
  return Number(match[1]);
}

/** Leading px length of a shorthand such as `1px solid var(--line)`. */
function firstPx(value: string | undefined): number {
  if (!value) throw new Error("missing length value");
  const match = /^(-?[\d.]+)px\b/.exec(value.trim());
  if (!match) throw new Error(`expected a px length, got ${value}`);
  return Number(match[1]);
}

function paddingBox(value: string | undefined): { top: number; right: number; bottom: number; left: number } {
  if (!value) throw new Error("missing padding");
  const parts = value.trim().split(/\s+/);
  if (parts.length === 1) {
    const all = px(parts[0]);
    return { top: all, right: all, bottom: all, left: all };
  }
  if (parts.length === 2) {
    const vertical = px(parts[0]);
    const horizontal = px(parts[1]);
    return { top: vertical, right: horizontal, bottom: vertical, left: horizontal };
  }
  if (parts.length === 3) {
    return { top: px(parts[0]), right: px(parts[1]), bottom: px(parts[2]), left: px(parts[1]) };
  }
  return { top: px(parts[0]), right: px(parts[1]), bottom: px(parts[2]), left: px(parts[3]) };
}

function lineHeightPx(declarations: Map<string, string>): number {
  const fontSize = px(declarations.get("font-size"));
  const lineHeight = declarations.get("line-height");
  if (!lineHeight) throw new Error("missing line-height");
  if (lineHeight.endsWith("px")) return px(lineHeight);
  const factor = Number(lineHeight);
  if (!Number.isFinite(factor)) throw new Error(`unsupported line-height ${lineHeight}`);
  return fontSize * factor;
}

/** Height of one ordinary collapsed By document row, from the CSS itself. */
function collapsedDocumentRowHeight(options: { ownerBadge?: boolean } = {}): number {
  const rowGap = px(required(".results-shell .result-virtual-row").get("padding-bottom"));
  const card = required(".results-shell .doc-group.result-file-card");
  const border = firstPx(card.get("border")); // 1px on top + 1px on bottom below
  const header = required(".results-shell .doc-group.result-file-card .compact-doc-row");
  const padding = paddingBox(header.get("padding"));
  const minHeight = px(header.get("min-height"));
  const textStack = required(".results-shell .compact-doc-row .result-file-text");
  const stackGap = px(textStack.get("gap"));
  const name = required(".results-shell .result-file-name");
  const folder = required(".results-shell .result-file-folder");
  const badge = required(".results-shell .result-owner-badge");
  const peek = required(".results-shell .doc-group.result-file-card .doc-group-peek");

  // Line 2 is the folder line; with combined-scope owners the badge line is a
  // little taller (line-height + 1px top/bottom border), still one line.
  const folderLine = lineHeightPx(folder);
  const badgeLine = lineHeightPx(badge) + 2;
  const subline = options.ownerBadge ? Math.max(folderLine, badgeLine) : folderLine;
  // Line 1 name baseline (counts sit on the same baseline) + line 2 + line 3.
  const contentHeight =
    lineHeightPx(name) +
    stackGap +
    subline +
    stackGap +
    px(peek.get("margin-top")) +
    lineHeightPx(peek);
  // box-sizing: border-box is global; the header has no border and min-height
  // 40px, so its used height is max(min-height, content + vertical padding).
  const headerHeight = Math.max(minHeight, contentHeight + padding.top + padding.bottom);
  return rowGap + border * 2 + headerHeight;
}

afterEach(() => {
  // Rules are static for this file; keep the cache for speed.
});

describe("v0.4.1 compact result rows fit six collapsed documents in 500 CSS px", () => {
  it("computes at least six ordinary collapsed rows in 500px, including the scroll padding", () => {
    const scrollPadding = px(required(".results-shell .results-scroll").get("padding-top"));
    const rowHeight = collapsedDocumentRowHeight();
    const withOwners = collapsedDocumentRowHeight({ ownerBadge: true });

    // 8px scroll padding + six rows must fit in a 500px-high results area.
    expect(scrollPadding + 6 * rowHeight).toBeLessThanOrEqual(500);
    expect(scrollPadding + 6 * withOwners).toBeLessThanOrEqual(500);
    // Sanity: the row is compact but not collapsed below readable text sizes.
    expect(rowHeight).toBeGreaterThan(60);
    expect(rowHeight).toBeLessThan(83.33);
    expect(withOwners).toBeLessThan(83.33);
    // 7 ordinary rows would not fit; six is the guaranteed target at normal scale.
    expect(scrollPadding + 7 * rowHeight).toBeGreaterThan(500);
  });

  it("keeps the reading text at full size and lets names/folders wrap at high scaling", () => {
    const name = required(".results-shell .result-file-name");
    const peek = required(".results-shell .doc-group.result-file-card .doc-group-peek");
    const folder = required(".results-shell .result-file-folder");
    const counts = required(".results-shell .doc-group-counts");

    expect(px(name.get("font-size"))).toBeGreaterThanOrEqual(13);
    expect(px(peek.get("font-size"))).toBeGreaterThanOrEqual(12);
    expect(px(folder.get("font-size"))).toBeGreaterThanOrEqual(11);
    expect(name.get("white-space")).toBe("normal");
    expect(name.get("overflow-wrap")).toBe("anywhere");
    expect(folder.get("white-space")).toBe("normal");
    expect(folder.get("overflow-wrap")).toBe("anywhere");
    // The single highlighted match line stays one line with an ellipsis; the
    // full context remains in the DOM text and is fully shown when expanded.
    expect(peek.get("white-space")).toBe("nowrap");
    expect(peek.get("overflow")).toBe("hidden");
    expect(peek.get("text-overflow")).toBe("ellipsis");
    expect(px(peek.get("font-size"))).toBeGreaterThanOrEqual(12);
    for (const countsRule of [
      counts,
      required(".results-shell .excerpt-file-counts"),
    ]) {
      const gapParts = (countsRule.get("gap") ?? "").trim().split(/\s+/);
      expect(px(gapParts[gapParts.length - 1])).toBeGreaterThanOrEqual(4);
    }
    // Counts stay on the top line; the top line and subline wrap as units.
    expect(counts.get("white-space")).toBe("nowrap");
    // The legacy `span::before` dot separator is silenced: the compact row
    // renders its own "·" separator once, so counts read "3 matches · 2 pages".
    const legacyDot = required(".results-shell .doc-group-counts > span::before");
    expect(legacyDot.get("content")).toBe("none");
    expect(legacyDot.get("margin")).toBe("0");
    expect(required(".results-shell .result-file-topline").get("flex-wrap")).toBe("wrap");
    expect(required(".results-shell .result-file-subline").get("flex-wrap")).toBe("wrap");
  });

  it("uses min-height, not a fixed height, so rows can grow with wrapping or OS text scaling", () => {
    const header = required(".results-shell .doc-group.result-file-card .compact-doc-row");
    expect(header.get("min-height")).toBe("40px");
    expect(header.has("height")).toBe(false);
    // No fixed heights on any row content container in this stylesheet.
    const rowContentSelectors = rules()
      .filter((rule) => rule.media === null)
      .filter((rule) =>
        /\.(compact-doc-row|result-file-row|result-file-text|result-file-topline|result-file-subline|doc-group-peek|excerpt-file-line|location-header|snippet-line|excerpt-passage)\b/.test(
          rule.selectorText,
        ),
      );
    expect(rowContentSelectors.length).toBeGreaterThan(0);
    for (const rule of rowContentSelectors) {
      // Small icons/tiles may have their own fixed box; text containers and
      // the row buttons must not.
      if (/doc-expand-icon|result-format-tag|result-format-tile/.test(rule.selectorText)) continue;
      expect(rule.declarations.has("height"), `${rule.selectorText} must not fix height`).toBe(false);
    }
    // No transform/zoom shrink is applied to row content to win density.
    for (const rule of rules()) {
      if (!/compact-doc-row|result-file-name|doc-group-peek/.test(rule.selectorText)) continue;
      const transform = rule.declarations.get("transform");
      if (transform) expect(transform).toBe("none");
      expect(rule.declarations.get("zoom")).toBeUndefined();
    }
  });

  it("keeps the highlight treatment on the compact match line", () => {
    const mark = required(".results-shell .doc-group-peek mark");
    expect(mark.get("background")).toBe("var(--highlight)");
    expect(mark.get("border-bottom")).toContain("var(--highlight-border)");
    expect(mark.get("font-weight")).toBe("620");
    // The same highlight tokens are kept inside excerpt cards and location rows.
    const cardMark = required(".results-shell .excerpt-card mark");
    expect(cardMark.get("background")).toBe("var(--highlight)");
    expect(cardMark.get("font-weight")).toBe("610");
  });

  it("never hides folder, filename or match context in the narrow layout", () => {
    const narrowRules = rules().filter((rule) => rule.media === "max-width:760px");
    expect(narrowRules.length).toBeGreaterThan(0);
    for (const rule of narrowRules) {
      if (rule.declarations.get("display") !== "none") continue;
      expect(rule.selectorText).not.toContain("result-file-folder");
      expect(rule.selectorText).not.toContain("result-file-name");
      expect(rule.selectorText).not.toContain("doc-group-peek");
      expect(rule.selectorText).not.toContain("doc-group-counts");
      expect(rule.selectorText).not.toContain("result-owner-badge");
      expect(rule.selectorText).not.toContain("result-version-flag");
    }
    // Narrow stacked counts: the source line wraps and counts drop beneath it.
    const narrowLine = declarationsFor(".results-shell .excerpt-file-line", "max-width:760px");
    expect(narrowLine.size).toBe(0); // base rule already wraps
    expect(required(".results-shell .excerpt-file-line").get("flex-wrap")).toBe("wrap");
    // Tiles stay a small neutral tag; no per-format colours were introduced.
    const tile = required(".results-shell .result-format-tile");
    expect(tile.get("background")).toBe("var(--surface-soft)");
    expect(tile.get("color")).toBe("var(--ink-soft)");
    for (const rule of rules()) {
      if (!rule.selectorText.includes("result-format-tile")) continue;
      expect(rule.selectorText).not.toContain("format-pdf");
      expect(rule.selectorText).not.toContain("format-docx");
    }
  });

  it("keeps disclosure controls keyboard-focusable and reduced-motion friendly", () => {
    const disclosure = required(".results-shell .excerpt-file-disclosure");
    expect(disclosure.get("cursor")).toBe("pointer");
    expect(required(".results-shell .excerpt-file-disclosure:focus-visible").get("outline")).toContain(
      "solid",
    );
    expect(required(".results-shell .result-file-row:focus-visible").get("outline")).toContain(
      "solid",
    );
    expect(required(".results-shell .excerpt-passage:focus-visible").get("outline")).toContain(
      "solid",
    );
    const reduced = rules()
      .filter((rule) => rule.media === "prefers-reduced-motion:reduce")
      .flatMap((rule) => rule.selectorText.split(",").map((part) => part.trim()));
    expect(reduced).toContain(".results-shell .excerpt-file-disclosure");
    expect(reduced).toContain(".results-shell .excerpt-card");
    const reducedRule = required(".results-shell .excerpt-file-disclosure", "prefers-reduced-motion:reduce");
    expect(reducedRule.get("transition")).toBe("none");
  });

  it("keeps location and inline excerpt reading text legible", () => {
    const snippet = required(".results-shell .location-card .snippet-text");
    expect(px(snippet.get("font-size"))).toBeGreaterThanOrEqual(13);
    const inlinePassage = required(".results-shell .excerpt-inline .excerpt-passage");
    expect(px(inlinePassage.get("font-size"))).toBeGreaterThanOrEqual(13);
    const locator = required(".results-shell .result-locator");
    expect(px(locator.get("min-height"))).toBeGreaterThanOrEqual(26);
    // PDF/DOCX inline excerpt cards sit inside the same card border and only
    // the last segment closes the bottom corners.
    expect(required(".results-shell .excerpt-card.excerpt-inline").get("border-radius")).toBe("0");
    expect(required(".results-shell .excerpt-card.excerpt-inline.is-card-end").get("border-bottom-left-radius")).toBe("11px");
    // Inline card trailing gap is carried by non-last rows; joined rows have none.
    const virtualRow = required(".results-shell .result-virtual-row");
    expect(px(virtualRow.get("padding-bottom"))).toBe(8);
    expect(required(".results-shell .result-virtual-row.is-joined").get("padding-bottom")).toBe("0");
  });
});
