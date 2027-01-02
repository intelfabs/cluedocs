import { render, waitFor, within } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import indexHtml from "../../index.html?raw";
import stylesCss from "../styles.css?raw";
import mainSource from "../main.tsx?raw";
import bootMarkUrl from "../../src-tauri/icons/128x128.png";

const mocks = vi.hoisted(() => {
  const bootstrap = vi.fn();
  const api = {
    bootstrap,
    previewSources: vi.fn(),
    addSources: vi.fn(),
    renameLibrary: vi.fn(),
    deleteLibrary: vi.fn(),
    activateLibrary: vi.fn(),
    removeSource: vi.fn(),
    relinkSource: vi.fn(),
    listNonSearchable: vi.fn(),
    startIndex: vi.fn(),
    pauseIndex: vi.fn(),
    cancelIndex: vi.fn(),
    getIndexStatus: vi.fn(),
    runSearch: vi.fn(),
    openInvestigation: vi.fn(),
    newInvestigationDraft: vi.fn(),
    getInvestigation: vi.fn(),
    getStageView: vi.fn(),
    setActiveStage: vi.fn(),
    renameInvestigation: vi.fn(),
    deleteInvestigation: vi.fn(),
    deleteStage: vi.fn(),
    undoLastAction: vi.fn(),
    getBlockPreview: vi.fn(),
    openOriginal: vi.fn(),
    openPdfPage: vi.fn(),
    copyStageDocuments: vi.fn(),
    exportStage: vi.fn(),
    citationsForStage: vi.fn(),
  };
  return { api, bootstrap };
});

vi.mock("../api", () => ({
  api: mocks.api,
  isTauriRuntime: () => false,
  pickFolder: vi.fn(),
  pickFiles: vi.fn(),
  pickFolderForRelink: vi.fn(),
  pickFileForRelink: vi.fn(),
  pickCopyDestination: vi.fn(),
  pickSaveDestination: vi.fn(),
  copyToClipboard: vi.fn(),
}));

// The boot shell renders neither the result list nor the search tree, and both
// are edited by other workers; keep this narrow test independent of them.
vi.mock("../components/ResultsList", () => ({ ResultsList: () => null }));
vi.mock("../components/SearchTree", () => ({ SearchTree: () => null }));

import App from "../App";

const parsedShell = new DOMParser().parseFromString(indexHtml, "text/html");
const shellRoot = parsedShell.getElementById("root") as HTMLElement;
const shellMarkup = shellRoot.innerHTML;

function mountShell(): HTMLElement {
  const container = document.createElement("div");
  container.id = "root";
  container.innerHTML = shellMarkup;
  document.body.appendChild(container);
  return container;
}

function inlineStyle(): string {
  return parsedShell.querySelector("head style")?.textContent ?? "";
}

function normalizeValue(value: string, tokens: Record<string, string>): string {
  let resolved = value.trim();
  for (let pass = 0; pass < 3; pass += 1) {
    resolved = resolved.replace(/var\((--[a-z-]+)\)/gi, (match, name: string) =>
      tokens[name] ?? match,
    );
  }
  return resolved
    .replace(/\s+/g, " ")
    .replace(/\s*,\s*/g, ", ")
    .replace(/\(\s+/g, "(")
    .replace(/\s+\)/g, ")")
    .trim();
}

function customProperties(css: string): Record<string, string> {
  const root = css.match(/:root\s*\{([^}]*)\}/s)?.[1] ?? "";
  const tokens: Record<string, string> = {};
  for (const match of root.matchAll(/--([\w-]+)\s*:\s*([^;]+);/g)) {
    tokens[`--${match[1]}`] = match[2].trim();
  }
  return tokens;
}

function declarations(css: string, selector: string, tokens: Record<string, string>) {
  const escaped = selector.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const match = css.match(new RegExp(`(?:^|\\n)\\s*${escaped}\\s*\\{([^}]*)\\}`));
  if (!match) throw new Error(`Missing CSS rule for ${selector}`);
  const result: Record<string, string> = {};
  for (const part of match[1].split(";")) {
    const trimmed = part.trim();
    if (!trimmed) continue;
    const colon = trimmed.indexOf(":");
    result[trimmed.slice(0, colon).trim()] = normalizeValue(
      trimmed.slice(colon + 1),
      tokens,
    );
  }
  return result;
}

describe("opening-mark HTML shell", () => {
  it("ships the local mark, title and status before any JavaScript runs", () => {
    expect(shellRoot.children).toHaveLength(1);
    const screen = shellRoot.firstElementChild as HTMLElement;
    expect(screen.tagName).toBe("DIV");
    expect(screen.className).toBe("boot-screen");
    expect(screen.getAttribute("role")).toBe("status");
    expect(screen.getAttribute("aria-live")).toBe("polite");

    const card = screen.firstElementChild as HTMLElement;
    expect(card.className).toBe("boot-card");
    expect([...card.children].map((child) => child.tagName)).toEqual([
      "IMG",
      "STRONG",
      "SPAN",
    ]);

    const mark = card.querySelector("img.boot-mark") as HTMLImageElement;
    expect(mark.getAttribute("src")).toBe("/src-tauri/icons/128x128.png");
    expect(mark.getAttribute("alt")).toBe("");
    expect(mark.getAttribute("width")).toBe("46");
    expect(mark.getAttribute("height")).toBe("46");
    expect(mark.getAttribute("decoding")).toBe("sync");
    expect(card.querySelector("strong")?.textContent).toBe("ClueDocs");
    expect(card.querySelector("span")?.textContent).toBe(
      "Opening your private workspace…",
    );

    // One live region only, so the handoff cannot announce the status twice.
    expect(
      parsedShell.querySelectorAll('[role="status"], [aria-live]'),
    ).toHaveLength(1);
  });

  it("loads only the local module entry point, with no remote asset or timer", () => {
    const scripts = [...parsedShell.querySelectorAll("script")];
    expect(scripts).toHaveLength(1);
    expect(scripts[0].getAttribute("type")).toBe("module");
    expect(scripts[0].getAttribute("src")).toBe("/src/main.tsx");
    expect(scripts[0].textContent).toBe("");

    expect(indexHtml).not.toMatch(/https?:\/\//i);
    expect(indexHtml).not.toMatch(/(?:src|href)\s*=\s*["']\/\//i);
    expect(indexHtml).not.toMatch(/url\(\s*["']?(?:https?:)?\/\//i);
    expect(indexHtml).not.toMatch(/\b(?:setTimeout|setInterval)\b/);
    // The remote-asset ban also covers the only image reference.
    expect(markSources()).toEqual(["/src-tauri/icons/128x128.png"]);
  });

  it("keeps the inline critical rules in step with the bundled boot rules", () => {
    const inline = inlineStyle();
    const inlineTokens = customProperties(inline);
    const sheetTokens = customProperties(stylesCss);
    for (const selector of [
      "body",
      ".boot-screen",
      ".boot-card",
      ".boot-card strong",
      ".boot-mark",
    ]) {
      expect(declarations(inline, selector, inlineTokens), selector).toEqual(
        declarations(stylesCss, selector, sheetTokens),
      );
    }
    const mark = declarations(inline, ".boot-mark", inlineTokens);
    expect(mark.width).toBe("46px");
    expect(mark.height).toBe("46px");
    expect(declarations(inline, ".boot-screen", inlineTokens).height).toBe("100vh");
    expect(declarations(inline, ".boot-card", inlineTokens).background).toBe(
      "#fffdf8",
    );
  });

  it("hydrates the shell in place instead of clearing and re-rendering it", () => {
    expect(mainSource).toMatch(/hydrateRoot\(/);
    expect(mainSource).not.toMatch(/createRoot\(/);
    expect(mainSource).toContain('document.getElementById("root")');
  });
});

function markSources(): string[] {
  return [...parsedShell.querySelectorAll("img")].map(
    (img) => img.getAttribute("src") ?? "",
  );
}

describe("opening-mark hydration", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("adopts the painted boot DOM while the bootstrap request is pending", () => {
    mocks.bootstrap.mockReturnValue(new Promise(() => undefined));
    const container = mountShell();
    const before = {
      screen: container.querySelector(".boot-screen"),
      card: container.querySelector(".boot-card"),
      mark: container.querySelector("img.boot-mark"),
      title: container.querySelector("strong"),
      status: container.querySelector("span"),
    };
    // In dev/test the HTML asset URL and the imported asset URL must be the
    // same string; the production build is checked separately.
    expect(before.mark?.getAttribute("src")).toBe(bootMarkUrl);

    const recoverable: unknown[] = [];
    const consoleError = vi
      .spyOn(console, "error")
      .mockImplementation(() => undefined);
    const consoleWarn = vi
      .spyOn(console, "warn")
      .mockImplementation(() => undefined);
    try {
      const result = render(<App />, {
        container,
        hydrate: true,
        reactStrictMode: true,
        onRecoverableError: (error) => recoverable.push(error),
      });

      expect(recoverable).toEqual([]);
      expect(consoleError).not.toHaveBeenCalled();
      expect(consoleWarn).not.toHaveBeenCalled();

      // Same DOM nodes before and after hydration: no clear, no redraw, no
      // remount of the live region that would announce the status twice.
      expect(container.querySelector(".boot-screen")).toBe(before.screen);
      expect(container.querySelector(".boot-card")).toBe(before.card);
      expect(container.querySelector("img.boot-mark")).toBe(before.mark);
      expect(container.querySelector("strong")).toBe(before.title);
      expect(container.querySelector("span")).toBe(before.status);
      expect(container.querySelectorAll('[role="status"]')).toHaveLength(1);
      expect(container.querySelector(".boot-mark")?.tagName).toBe("IMG");
      expect(container.textContent).toContain("Opening your private workspace…");

      expect(mocks.bootstrap).toHaveBeenCalled();
      for (const [name, fn] of Object.entries(mocks.api)) {
        if (name === "bootstrap") continue;
        expect(fn, `unexpected startup call to api.${name}`).not.toHaveBeenCalled();
      }
      expect(result.container).toBe(container);
    } finally {
      consoleError.mockRestore();
      consoleWarn.mockRestore();
    }
  });

  it("keeps the error and retry state when bootstrap fails after hydration", async () => {
    mocks.bootstrap.mockRejectedValue(new Error("local workspace unavailable"));
    const container = mountShell();
    render(<App />, {
      container,
      hydrate: true,
      reactStrictMode: true,
    });

    await waitFor(() => {
      expect(container.querySelector('[role="alert"]')).not.toBeNull();
    });
    const alert = container.querySelector('[role="alert"]') as HTMLElement;
    expect(alert.textContent).toContain("ClueDocs couldn’t open its local workspace");
    expect(alert.textContent).toContain("local workspace unavailable");
    expect(within(alert).getByRole("button", { name: "Try again" })).toBeInTheDocument();
    expect(container.querySelector('[role="status"]')).toBeNull();
  });
});
