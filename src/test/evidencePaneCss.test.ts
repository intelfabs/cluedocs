import { describe, expect, it } from "vitest";
import cssText from "../components/EvidencePane.css?raw";

interface CssRule {
  selectors: string[];
  declarations: Map<string, string>;
}

/** Minimal flat-rule reader; EvidencePane.css has no nested blocks. */
function parseRules(css: string): CssRule[] {
  const withoutComments = css.replace(/\/\*[\s\S]*?\*\//g, "");
  const rules: CssRule[] = [];
  const pattern = /([^{}]+)\{([^{}]*)\}/g;
  let match: RegExpExecArray | null;
  while ((match = pattern.exec(withoutComments)) !== null) {
    const selectors = match[1]
      .split(",")
      .map((selector) => selector.trim().replace(/\s+/g, " "))
      .filter(Boolean);
    const declarations = new Map<string, string>();
    for (const part of match[2].split(";")) {
      const colon = part.indexOf(":");
      if (colon < 0) continue;
      declarations.set(
        part.slice(0, colon).trim().toLowerCase(),
        part.slice(colon + 1).trim().toLowerCase(),
      );
    }
    rules.push({ selectors, declarations });
  }
  return rules;
}

const rules = parseRules(cssText as string);

function declarationsFor(selector: string): Map<string, string>[] {
  return rules.filter((rule) => rule.selectors.includes(selector)).map((rule) => rule.declarations);
}

function countsAsFlex(style: Map<string, string>, expected: string): boolean {
  if (style.get("flex") === expected) return true;
  // Some CSSOM implementations expand the shorthand; accept the longhands too.
  const [grow, shrink, basis] = expected.split(" ");
  return (
    style.get("flex-grow") === grow &&
    style.get("flex-shrink") === shrink &&
    style.get("flex-basis") === basis
  );
}

function numericValues(rulesForSelector: Map<string, string>[], property: string): number[] {
  return rulesForSelector
    .map((style) => parseFloat(style.get(property) ?? ""))
    .filter((value) => Number.isFinite(value));
}

/**
 * Decision 4 layout guard. The footer's base rules in the shared styles.css
 * still stretch both buttons (`flex: 1`); the scoped rules in EvidencePane.css
 * must override them with a more specific selector, and the new controls must
 * stay in normal flex flow so nothing can cover the last line of the passage.
 */
describe("EvidencePane decision 4 CSS", () => {
  it("sizes footer buttons to their content instead of two equal-width buttons", () => {
    // The shared stylesheet rule is `.evidence-actions .button-primary` (two
    // classes); the override below adds `.evidence-pane` (three classes).
    for (const selector of [
      ".evidence-pane .evidence-actions .button",
      ".evidence-pane .evidence-actions .button-primary",
      ".evidence-pane .evidence-actions .button-secondary",
    ]) {
      const declarations = declarationsFor(selector);
      expect(declarations.length, selector).toBeGreaterThan(0);
      expect(
        declarations.some((style) => countsAsFlex(style, "0 0 auto")),
        `${selector} must not grow`,
      ).toBe(true);
    }

    const toolbar = declarationsFor(".evidence-pane .evidence-actions");
    expect(toolbar.some((style) => style.get("flex-wrap") === "wrap")).toBe(true);
    expect(toolbar.some((style) => style.get("justify-content") === "flex-start")).toBe(true);

    const copy = declarationsFor(".evidence-pane .evidence-actions .evidence-copy");
    expect(copy.some((style) => style.get("width") === "36px")).toBe(true);
    expect(copy.some((style) => style.get("height") === "36px")).toBe(true);
    expect(copy.some((style) => countsAsFlex(style, "0 0 auto"))).toBe(true);

    // Generous click targets for the toolbar buttons and copy control.
    const buttonHeights = numericValues(
      declarationsFor(".evidence-pane .evidence-actions .button"),
      "height",
    );
    expect(buttonHeights.some((height) => height >= 34)).toBe(true);
  });

  it("puts Show in folder beside the path and lets it wrap below when space runs out", () => {
    const row = declarationsFor(".evidence-meta .evidence-path-row");
    expect(row.some((style) => style.get("display") === "flex")).toBe(true);
    expect(row.some((style) => style.get("flex-wrap") === "wrap")).toBe(true);
    expect(row.some((style) => style.get("min-width") === "0")).toBe(true);

    const path = declarationsFor(".evidence-meta .evidence-path-row .evidence-relpath");
    expect(path.length).toBeGreaterThan(0);
    expect(path.some((style) => style.get("min-width") === "0")).toBe(true);
    expect(path.some((style) => style.get("user-select") === "text")).toBe(true);
    expect(path.some((style) => /^1 1 \d/.test(style.get("flex") ?? ""))).toBe(true);

    const reveal = declarationsFor(".evidence-meta .evidence-show-in-folder");
    expect(reveal.length).toBeGreaterThan(0);
    expect(reveal.some((style) => countsAsFlex(style, "0 0 auto"))).toBe(true);
    expect(reveal.some((style) => style.get("white-space") === "nowrap")).toBe(true);
    expect(numericValues(reveal, "min-height").some((height) => height >= 28)).toBe(true);
    expect(reveal.some((style) => style.get("cursor") === "pointer")).toBe(true);
  });

  it("keeps the compact toolbar in normal flow so it never overlaps the last text line", () => {
    // The footer is a flex sibling below `.evidence-scroll`; a wrapped toolbar
    // takes height away from the scrolling region instead of covering it.
    const outOfFlow = rules.filter((rule) => {
      const position = rule.declarations.get("position");
      return position === "absolute" || position === "fixed" || position === "sticky";
    });
    expect(outOfFlow.map((rule) => rule.selectors.join(","))).toEqual([]);

    const scroll = declarationsFor(".evidence-pane .evidence-scroll");
    expect(scroll.some((style) => parseFloat(style.get("padding-bottom") ?? "0") >= 16)).toBe(true);
    expect(scroll.some((style) => style.get("padding-bottom") === "20px")).toBe(true);
  });

  it("keeps the footer in the DOM after the scrolling passage", () => {
    // Structural companion to the CSS guard: reading region first, footer last.
    // (The rendered DOM order is covered in evidencePane.test.tsx.)
    expect(rules.length).toBeGreaterThan(0);
    expect(cssText).toContain(".evidence-pane .evidence-actions");
    expect(cssText).not.toMatch(/\.evidence-text[^{]*\{[^}]*display:\s*none/);
  });
});
