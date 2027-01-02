import { afterEach, describe, expect, it } from "vitest";
import "../components/ResultsList.css";

/**
 * Focused regression guard for the narrow result-pane toolbar (B4 repair):
 * at 981px with the inline tree the result pane is only ~501px wide, so the
 * toolbar and its actions must be allowed to wrap instead of overflowing and
 * clipping the segmented control. Some CSS properties (flex-wrap, min-width…)
 * are not exposed as jsdom CSSStyleDeclaration fields, so the declarations are
 * read from the parsed rule text instead.
 */
function mountToolbar() {
  document.body.innerHTML = `
    <section class="results-shell has-results">
      <div class="results-toolbar">
        <span class="results-toolbar-label">Matches by document</span>
        <span class="results-toolbar-hint">Select a passage to preview evidence</span>
        <div class="results-toolbar-actions">
          <button type="button" class="text-button">Expand all</button>
          <span aria-hidden="true">·</span>
          <button type="button" class="text-button">Collapse all</button>
          <span aria-hidden="true">·</span>
          <div class="results-view-segmented" role="group" aria-label="Result view">
            <button type="button" class="results-view-segment" aria-pressed="false">Grouped excerpts</button>
            <button type="button" class="results-view-segment" aria-pressed="true">By document</button>
          </div>
        </div>
      </div>
    </section>`;
  return {
    toolbar: document.querySelector<HTMLElement>(".results-toolbar")!,
    actions: document.querySelector<HTMLElement>(".results-toolbar-actions")!,
    label: document.querySelector<HTMLElement>(".results-toolbar-label")!,
  };
}

function topLevelStyleRules(): CSSStyleRule[] {
  const rules: CSSStyleRule[] = [];
  for (const sheet of Array.from(document.styleSheets)) {
    let cssRules: CSSRuleList | null = null;
    try {
      cssRules = sheet.cssRules;
    } catch {
      cssRules = null;
    }
    for (const rule of Array.from(cssRules ?? [])) {
      if ("selectorText" in rule) rules.push(rule as CSSStyleRule);
    }
  }
  return rules;
}

function rulesFor(selector: string): CSSStyleRule[] {
  return topLevelStyleRules().filter((rule) =>
    rule.selectorText
      ?.split(",")
      .map((part) => part.trim())
      .includes(selector),
  );
}

function declarationsOf(rule: CSSStyleRule): Map<string, string> {
  const text = rule.cssText;
  const body = text.slice(text.indexOf("{") + 1, text.lastIndexOf("}"));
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

function declarationsFor(selector: string): Map<string, string>[] {
  return rulesFor(selector).map(declarationsOf);
}

afterEach(() => {
  document.body.innerHTML = "";
});

describe("results toolbar narrow-pane CSS", () => {
  it("lets the toolbar wrap its rows and its actions wrap internally", () => {
    const { toolbar } = mountToolbar();
    const toolbarRules = declarationsFor(".results-shell .results-toolbar");
    const actionRules = declarationsFor(".results-shell .results-toolbar-actions");
    expect(toolbarRules.length).toBeGreaterThan(0);
    expect(actionRules.length).toBeGreaterThan(0);

    expect(toolbarRules.some((style) => style.get("flex-wrap") === "wrap")).toBe(true);
    expect(toolbarRules.some((style) => style.get("height") === "auto")).toBe(true);
    expect(toolbarRules.some((style) => style.get("min-height") === "40px")).toBe(true);

    expect(actionRules.some((style) => style.get("flex-wrap") === "wrap")).toBe(true);
    expect(actionRules.some((style) => style.get("margin-left") === "auto")).toBe(true);
    expect(actionRules.some((style) => style.get("max-width") === "100%")).toBe(true);
    expect(actionRules.some((style) => style.get("min-width") === "0")).toBe(true);
    expect(actionRules.some((style) => style.get("justify-content") === "flex-end")).toBe(true);

    // The DOM still contains every toolbar control the narrow layout must keep.
    expect(toolbar.querySelectorAll(".results-toolbar-actions button")).toHaveLength(4);
  });

  it("keeps the label shrinkable so the hint and actions can wrap below it", () => {
    mountToolbar();
    const labelRules = declarationsFor(".results-shell .results-toolbar-label");
    expect(labelRules.length).toBeGreaterThan(0);
    expect(labelRules.some((style) => style.get("min-width") === "0")).toBe(true);
    expect(labelRules.some((style) => style.get("flex-shrink") === "1")).toBe(true);
  });
});
