#!/usr/bin/env node
/**
 * Real-browser verification for Grouped Excerpts (ClueDocs v0.2.3).
 *
 * Usage:
 *   node tests/e2e/run-grouped-results-e2e.mjs [path-to-cluedocs.exe] [path-to-pdfium.dll]
 *
 * Uses an isolated CLUEDOCS_DATA_DIR and a temporary corpus. Exercises the
 * default grouped layout for a single hit, a four-document duplicate excerpt,
 * punctuation non-duplicates, every duplicate source's evidence preview,
 * grouped document-tree filtering, the persisted By document view, and a
 * 95-document mixed-card virtualization pass in the real WebView2 engine.
 */
import { spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import process from "node:process";
import { fileURLToPath } from "node:url";
import { chromium } from "@playwright/test";

const here = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(here, "..", "..");
const exePath = path.resolve(process.argv[2] ?? path.join(repoRoot, "target", "release", "cluedocs.exe"));
const pdfiumPath = path.resolve(
  process.argv[3] ?? path.join(repoRoot, "src-tauri", "resources", "pdfium", "pdfium.dll"),
);
if (!fs.existsSync(exePath)) throw new Error(`ClueDocs executable not found: ${exePath}`);
if (!fs.existsSync(pdfiumPath)) throw new Error(`PDFium library not found: ${pdfiumPath}`);

const runRoot = path.join(os.tmpdir(), "cluedocs-grouped-e2e");
fs.rmSync(runRoot, { recursive: true, force: true });
const dataDir = path.join(runRoot, "data");
const corpus = path.join(runRoot, "corpus");
const screenshotDir = path.join(runRoot, "screenshots");
for (const directory of [dataDir, corpus, screenshotDir]) {
  fs.mkdirSync(directory, { recursive: true });
}

function assert(condition, message) {
  if (!condition) throw new Error(`ASSERTION FAILED: ${message}`);
  console.log(`  ok  ${message}`);
}

function check(condition, message) {
  if (!condition) throw new Error(`ASSERTION FAILED: ${message}`);
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const normalize = (text) => (text ?? "").replace(/\s+/g, " ").trim();

function writeCorpus() {
  const base =
    "We design experiments to find empirical answers. Human happiness is a major field of study for the team.";
  // Four documents with the same canonical visible excerpt: case and whitespace
  // differences only. build_context folds these while preserving punctuation.
  fs.writeFileSync(path.join(corpus, "01-copy-a.txt"), `${base}\n`, "utf8");
  fs.writeFileSync(
    path.join(corpus, "02-copy-b.txt"),
    "We   design experiments to find\nEMPIRICAL answers. Human   happiness is a major field of study for the team.\n",
    "utf8",
  );
  fs.writeFileSync(path.join(corpus, "03-copy-c.md"), `${base}\n`, "utf8");
  fs.writeFileSync(
    path.join(corpus, "04-copy-d.txt"),
    base.replace("empirical", "Empirical") + "\n",
    "utf8",
  );
  // These two are near matches: same words, but punctuation changes the
  // displayed excerpt after the highlight, so they must stay separate cards.
  fs.writeFileSync(
    path.join(corpus, "05-hyphen.txt"),
    "We design experiments to find empirical-answers. Human happiness is a major field of study for the team.\n",
    "utf8",
  );
  fs.writeFileSync(
    path.join(corpus, "06-comma.txt"),
    "We design experiments to find empirical, answers. Human happiness is a major field of study for the team.\n",
    "utf8",
  );
  fs.writeFileSync(
    path.join(corpus, "07-solo.txt"),
    "A solitary zephyr crossed the quiet margin before dawn.\n",
    "utf8",
  );

  // Long, mixed-card result set for real ResizeObserver measurement:
  // 60 singleton cards, one five-source card, and one thirty-source card.
  for (let index = 0; index < 60; index += 1) {
    const id = String(index).padStart(3, "0");
    fs.writeFileSync(
      path.join(corpus, `bulk-single-${id}.txt`),
      `Case ${id} discusses a unique marker for board review ${id} today.\n`,
      "utf8",
    );
  }
  const fiveSource =
    "Shared five-source passage: this marker appears in five documents with identical context before and after for grouping.";
  for (let index = 0; index < 5; index += 1) {
    fs.writeFileSync(path.join(corpus, `bulk-five-${index}.txt`), `${fiveSource}\n`, "utf8");
  }
  const thirtySource =
    "Shared thirty-source passage: this marker is surrounded by enough repeated wording to wrap across several lines in the grouped card, making its measured height depend on both the wording and the long list of source rows beneath it.";
  for (let index = 0; index < 30; index += 1) {
    const id = String(index).padStart(2, "0");
    fs.writeFileSync(path.join(corpus, `bulk-many-${id}.txt`), `${thirtySource}\n`, "utf8");
  }
}

async function waitForCdp(port, timeoutMs = 30000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const response = await fetch(`http://127.0.0.1:${port}/json/list`);
      if (response.ok) {
        const pages = await response.json();
        if (pages.some((page) => page.type === "page" && page.url.startsWith("http://tauri.localhost"))) {
          return pages;
        }
      }
    } catch {
      // WebView2 is still starting.
    }
    await sleep(250);
  }
  throw new Error(`WebView2 CDP did not become available on port ${port}`);
}

async function launch(port) {
  const child = spawn(exePath, [], {
    cwd: repoRoot,
    env: {
      ...process.env,
      CLUEDOCS_DATA_DIR: dataDir,
      CLUEDOCS_PDFIUM_PATH: pdfiumPath,
      WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS: `--remote-debugging-port=${port}`,
    },
    stdio: "ignore",
    windowsHide: false,
  });
  try {
    await waitForCdp(port, 40000);
    const browser = await chromium.connectOverCDP(`http://127.0.0.1:${port}`);
    const context = browser.contexts()[0];
    let page = context
      .pages()
      .find((candidate) => !candidate.isClosed() && candidate.url().startsWith("http://tauri.localhost"));
    if (!page) {
      page = await context.waitForEvent("page", {
        predicate: (candidate) => candidate.url().startsWith("http://tauri.localhost"),
        timeout: 20000,
      });
    }
    await page.setViewportSize({ width: 1280, height: 800 });
    await page.waitForSelector("#root > *", { timeout: 25000 });
    await sleep(500);
    return { child, browser, page };
  } catch (error) {
    spawnSync("taskkill", ["/PID", String(child.pid), "/T", "/F"], {
      stdio: "ignore",
      windowsHide: true,
    });
    throw error;
  }
}

async function stop(instance) {
  // Prefer a real window close so WebView2 flushes localStorage to disk; this
  // is what an ordinary app restart does. Fall back to force-kill only when
  // the graceful close does not complete.
  let closedGracefully = false;
  if (instance.child.pid && instance.child.exitCode === null) {
    // WM_CLOSE asks the top-level ClueDocs window to shut down normally. The
    // e2e capability set intentionally does not grant window-close to web JS.
    spawnSync(
      "powershell.exe",
      [
        "-NoProfile",
        "-Command",
        `$p = Get-Process -Id ${instance.child.pid} -ErrorAction SilentlyContinue; if ($p) { [void]$p.CloseMainWindow() }`,
      ],
      { stdio: "ignore", windowsHide: true, timeout: 10000 },
    );
    const deadline = Date.now() + 7000;
    while (Date.now() < deadline) {
      await sleep(150);
      if (instance.child.exitCode !== null) {
        closedGracefully = true;
        break;
      }
    }
  }
  if (instance.child.pid && !closedGracefully && instance.child.exitCode === null) {
    spawnSync("taskkill", ["/PID", String(instance.child.pid), "/T", "/F"], {
      stdio: "ignore",
      windowsHide: true,
      timeout: 15000,
    });
  }
  await sleep(closedGracefully ? 700 : 4500);
  try {
    await instance.browser.close();
  } catch {
    // Already disconnected.
  }
}

async function screenshot(page, name) {
  await sleep(250);
  await page.screenshot({ path: path.join(screenshotDir, name) });
  console.log(`  shot screenshots/${name}`);
}

async function waitForHeadline(page, fragment, timeout = 20000) {
  await page.waitForFunction(
    (text) => document.querySelector(".result-headline")?.textContent?.includes(text),
    fragment,
    { timeout },
  );
  return normalize(await page.locator(".result-headline").innerText());
}

async function dismissIndexCard(page) {
  const dismiss = page.getByRole("button", { name: "Dismiss index status" });
  if (await dismiss.count()) {
    await dismiss.first().click().catch(() => undefined);
    await page
      .waitForSelector(".index-card", { state: "detached", timeout: 3000 })
      .catch(() => undefined);
  }
}

async function dismissToasts(page) {
  const buttons = page.locator('button[aria-label="Dismiss notification"]');
  const count = await buttons.count();
  for (let index = count - 1; index >= 0; index -= 1) {
    const button = buttons.nth(index);
    if (await button.isVisible().catch(() => false)) {
      await button.click().catch(() => undefined);
    }
  }
}

async function startOver(page) {
  await page.getByRole("button", { name: "Start over" }).click();
  await page.waitForSelector(".library-home", { timeout: 10000 });
  await page.waitForFunction(
    () => {
      const input = document.querySelector("#query-input");
      return Boolean(input && !input.disabled);
    },
    null,
    { timeout: 10000 },
  );
}

async function searchFromHome(page, query) {
  await page.locator("#query-input").fill(query);
  await page.locator(".search-submit").click();
}

async function cardInfo(page) {
  return page.evaluate(() =>
    Array.from(document.querySelectorAll('[data-testid="result-excerpt"]')).map((card) => ({
      key: card.getAttribute("data-excerpt-key"),
      text: (card.querySelector(".excerpt-text")?.textContent ?? "").replace(/\s+/g, " ").trim(),
      marks: card.querySelectorAll(".excerpt-text mark").length,
      meta: Array.from(card.querySelectorAll(".excerpt-meta")).map((node) => node.textContent?.trim()),
      sources: Array.from(card.querySelectorAll('[data-testid="result-excerpt-source"]')).map((button) => ({
        name: button.getAttribute("data-document-name"),
        locator: button.getAttribute("data-locator-label"),
        format: button.querySelector(".excerpt-source-format")?.textContent?.trim() ?? null,
        formatClass: button.querySelector(".excerpt-source-format")?.getAttribute("class") ?? null,
        visibleName: button.querySelector(".excerpt-source-name")?.textContent?.trim() ?? null,
        text: (button.textContent ?? "").replace(/\s+/g, " ").trim(),
        title: button.querySelector(".excerpt-source-name")?.getAttribute("title") ?? null,
      })),
      badges: card.querySelectorAll(".format-badge").length,
      formatLabels: card.querySelectorAll(".excerpt-source-format").length,
      paths: card.querySelectorAll(".doc-group-path").length,
      snippetNumbers: card.querySelectorAll(".snippet-number").length,
    })),
  );
}

async function rowSnapshot(page) {
  return page.evaluate(() => {
    const scroller = document.querySelector(".results-scroll");
    if (!scroller) return { rows: [], metrics: null };
    const scrollerRect = scroller.getBoundingClientRect();
    const rows = Array.from(document.querySelectorAll(".result-virtual-row"))
      .map((row) => {
        const card = row.querySelector(".excerpt-card");
        if (!card) return null;
        const rect = row.getBoundingClientRect();
        return {
          key: card.getAttribute("data-excerpt-key"),
          sources: card.querySelectorAll('[data-testid="result-excerpt-source"]').length,
          marks: card.querySelectorAll(".excerpt-text mark").length,
          top: rect.top,
          bottom: rect.bottom,
          height: rect.height,
          offsetTop: rect.top - scrollerRect.top,
          scrollerHeight: scrollerRect.height,
        };
      })
      .filter(Boolean);
    return {
      rows,
      metrics: {
        scrollTop: scroller.scrollTop,
        scrollHeight: scroller.scrollHeight,
        clientHeight: scroller.clientHeight,
        top: scrollerRect.top,
        bottom: scrollerRect.bottom,
      },
      virtualHeight: document.querySelector(".results-virtual")?.getBoundingClientRect().height ?? 0,
    };
  });
}

writeCorpus();
let nextPort = 9340 + Math.floor(Math.random() * 90);
let instance = null;

try {
  console.log("1. Fresh grouped default and a single-hit search");
  instance = await launch(nextPort++);
  let page = instance.page;
  // Establish the missing-preference default deterministically even if this
  // WebView profile was used by an earlier run.
  await page.evaluate(() => localStorage.removeItem("cluedocs.results.view.v1"));
  await page.reload({ waitUntil: "domcontentloaded" });
  await page.waitForSelector("#root > *", { timeout: 25000 });
  await sleep(600);
  assert(
    (await page.evaluate(() => localStorage.getItem("cluedocs.results.view.v1"))) === null,
    "result-view preference starts missing",
  );

  await page.locator("#source-path").fill(`"${corpus}"`);
  await page.waitForSelector(".source-preview .preview-item", { timeout: 15000 });
  await page.getByRole("button", { name: "Add sources", exact: true }).click();
  await page.waitForSelector(".workspace-header", { timeout: 15000 });
  await page.waitForFunction(
    () => {
      const input = document.querySelector("#query-input");
      return Boolean(input && !input.disabled);
    },
    null,
    { timeout: 45000 },
  );
  await dismissIndexCard(page);
  await dismissToasts(page);

  await searchFromHome(page, "zephyr");
  let headline = await waitForHeadline(page, "1 document");
  assert(headline === "1 document · 1 match on 1 location", "single-hit search keeps raw 1/1/1 counts");
  await page.waitForSelector('[data-testid="result-excerpt"]', { timeout: 10000 });
  assert(
    normalize(await page.locator(".results-toolbar-label").innerText()) === "Grouped excerpts",
    "a single hit still defaults to Grouped excerpts",
  );
  assert(
    (await page.getByRole("button", { name: "By document" }).getAttribute("aria-pressed")) === "false",
    "the only new toolbar control reports its unpressed grouped state",
  );
  assert(
    (await page.getByRole("button", { name: "Expand all" }).count()) === 0 &&
      (await page.getByRole("button", { name: "Collapse all" }).count()) === 0,
    "grouped toolbar hides document-only Expand all and Collapse all",
  );
  assert(
    normalize(await page.locator(".results-toolbar-hint").innerText()) === "Select a passage to preview evidence",
    "grouped mode keeps the existing toolbar hint",
  );
  const singleCards = await cardInfo(page);
  assert(singleCards.length === 1 && singleCards[0].sources.length === 1, "single hit is one card with one source");
  assert(
    singleCards[0].meta.join("|") === "Found in 1 document|Sources (1)",
    "single-hit card uses scoped singular supporting counts",
  );
  assert(
    singleCards[0].sources[0].name === "07-solo.txt" &&
      singleCards[0].sources[0].visibleName === "07-solo" &&
      singleCards[0].sources[0].format === "TXT" &&
      singleCards[0].sources[0].formatClass.includes("format-txt") &&
      singleCards[0].sources[0].locator === "Line 1" &&
      singleCards[0].sources[0].text === "TXT 07-solo · Line 1",
    "source row is a tree-style format label plus extensionless filename and locator",
  );
  assert(
    (await page.evaluate(() => localStorage.getItem("cluedocs.results.view.v1"))) === null,
    "reading the default does not write a preference",
  );
  await screenshot(page, "grouped-single-hit.png");

  console.log("2. Four-copy duplicate excerpt, punctuation near matches, and every evidence source");
  await startOver(page);
  await searchFromHome(page, "empirical");
  headline = await waitForHeadline(page, "6 documents");
  assert(headline === "6 documents · 6 matches on 6 locations", "raw search totals are unchanged by grouping");
  await page.waitForFunction(() => document.querySelectorAll('[data-testid="result-excerpt"]').length === 3, null, {
    timeout: 10000,
  });
  await sleep(350);
  let cards = await cardInfo(page);
  assert(cards.map((card) => card.sources.length).join(",") === "4,1,1", "four canonical copies share one card; hyphen and comma near matches stay separate cards");
  const duplicateCard = cards[0];
  assert(
    duplicateCard.marks === 1 &&
      duplicateCard.text ===
        "We design experiments to find empirical answers. Human happiness is a major field of study for the team.",
    "the visible excerpt is rendered once with one highlight",
  );
  assert(duplicateCard.meta.join("|") === "Found in 4 documents|Sources (4)", "four-source card reports four documents and four sources");
  const duplicateSourceLabels = duplicateCard.sources
    .map((source) => `${source.format} ${source.visibleName} · ${source.locator}`)
    .join("|");
  assert(
    duplicateSourceLabels ===
      "TXT 01-copy-a · Line 1|TXT 02-copy-b · Lines 1–2|MD 03-copy-c · Line 1|TXT 04-copy-d · Line 1",
    `all four duplicate sources show a format label, extensionless stem, and locator in raw first-appearance order (got: ${duplicateSourceLabels})`,
  );
  assert(
    duplicateCard.sources[2].formatClass.includes("format-md") &&
      duplicateCard.sources.slice(0, 2).every((source) => source.formatClass.includes("format-txt")) &&
      duplicateCard.sources[3].formatClass.includes("format-txt"),
    "grouped source format labels use the Search tree colors for TXT and MD",
  );
  assert(
    duplicateCard.sources.every((source) => source.title === source.name),
    "each extensionless source filename exposes its full original name in title",
  );
  assert(
    duplicateCard.sources.every((source) => !/\.(txt|md|docx|pdf)\b/i.test(source.text)),
    "no grouped source filename displays its .txt/.md/.docx/.pdf extension",
  );
  assert(
    duplicateCard.badges === 0 &&
      duplicateCard.formatLabels === 4 &&
      duplicateCard.paths === 0 &&
      duplicateCard.snippetNumbers === 0,
    "grouped card uses four tree-style format labels and omits document metadata and snippet numbers",
  );
  assert(cards[1].text.includes("empirical-answers") && cards[2].text.includes("empirical, answers"), "hyphen and comma variants display their distinct surrounding excerpts");
  assert(
    normalize(await page.locator(".results-toolbar-label").innerText()) === "Grouped excerpts",
    "duplicate and singleton cards share the single grouped toolbar",
  );
  await screenshot(page, "grouped-four-copy-excerpt.png");

  const duplicateButtons = page
    .locator('[data-testid="result-excerpt"]')
    .first()
    .locator('[data-testid="result-excerpt-source"]');
  for (let index = 0; index < 4; index += 1) {
    const expectedName = duplicateCard.sources[index].name;
    const expectedLocator = duplicateCard.sources[index].locator;
    await duplicateButtons.nth(index).click();
    await page.waitForSelector(".evidence-pane .evidence-text", { timeout: 10000 });
    await sleep(180);
    const shownName = normalize(await page.locator(".evidence-pane .evidence-filename").innerText());
    const shownLocator = normalize(await page.locator(".evidence-pane .evidence-locator strong").innerText());
    const focused = normalize(await page.locator(".evidence-pane .focus-mark").innerText());
    assert(shownName === expectedName, `source ${index + 1} opens evidence for ${expectedName}`);
    assert(
      shownLocator === expectedLocator && focused.toLowerCase() === "empirical",
      `source ${index + 1} highlights its empirical occurrence at ${expectedLocator}`,
    );
    const whileOpen = await page.evaluate(() => ({
      cards: Array.from(document.querySelectorAll(".excerpt-card.is-selected")).map((card) => card.getAttribute("data-excerpt-key")),
      sources: Array.from(document.querySelectorAll(".excerpt-source.is-selected")).map((button) => button.getAttribute("data-document-name")),
    }));
    assert(whileOpen.cards.length === 1 && whileOpen.cards[0] === duplicateCard.key, `source ${index + 1} keeps selection on the containing excerpt card`);
    assert(whileOpen.sources.length === 1 && whileOpen.sources[0] === expectedName, `source ${index + 1} styling is exclusive to that exact duplicate source`);
    await page.getByRole("button", { name: "Back to results" }).click();
    await page.waitForSelector(".evidence-pane", { state: "detached", timeout: 5000 });
    await sleep(180);
    assert(
      normalize(await page.locator(".results-toolbar-label").innerText()) === "Grouped excerpts" &&
        (await page.locator('[data-testid="result-excerpt"]').count()) === 3,
      `back from ${expectedName} preserves grouped view and all three cards`,
    );
  }
  assert(
    (await page.locator(".excerpt-card.is-selected").count()) === 0 &&
      (await page.locator(".excerpt-source.is-selected").count()) === 0,
    "closing evidence clears the selected excerpt styling",
  );
  await page.locator('[data-testid="result-excerpt"]').first().locator(".excerpt-passage").click();
  await page.waitForSelector(".evidence-pane .evidence-text", { timeout: 10000 });
  assert(
    normalize(await page.locator(".evidence-pane .evidence-filename").innerText()) === "01-copy-a.txt",
    "clicking the excerpt passage previews its representative first source",
  );
  await page.getByRole("button", { name: "Back to results" }).click();
  await page.waitForSelector(".evidence-pane", { state: "detached", timeout: 5000 });
  await sleep(180);

  console.log("3. Grouped document-tree filtering and the persisted By document toggle");
  const hyphenTreeDoc = page
    .getByTestId("tree-document")
    .filter({ hasText: "05-hyphen.txt" })
    .getByRole("button");
  await hyphenTreeDoc.click();
  await page.waitForSelector(".document-filter-bar", { timeout: 8000 });
  await page.waitForFunction(
    () =>
      document.querySelectorAll('[data-testid="result-excerpt"]').length === 1 &&
      document.querySelectorAll('[data-testid="result-excerpt-source"]').length === 1,
    null,
    { timeout: 8000 },
  );
  await sleep(250);
  const filteredCards = await cardInfo(page);
  assert(
    filteredCards.length === 1 &&
      filteredCards[0].sources[0].name === "05-hyphen.txt" &&
      filteredCards[0].sources[0].visibleName === "05-hyphen" &&
      filteredCards[0].sources[0].format === "TXT",
    "grouped view with a tree document filter shows only that document's labeled, extensionless source",
  );
  assert(filteredCards[0].meta.join("|") === "Found in 1 document|Sources (1)", "filtered grouped counts describe only the displayed scope");
  assert(
    normalize(await page.locator(".result-headline").innerText()) === "6 documents · 6 matches on 6 locations",
    "filtered grouped view leaves raw headline totals unchanged",
  );
  assert(
    normalize(await page.locator(".results-toolbar-label").innerText()) === "Grouped excerpts",
    "grouped title stays Grouped excerpts while filtered",
  );
  assert(
    (await page.evaluate(() => localStorage.getItem("cluedocs.results.view.v1"))) === null,
    "applying a document filter does not write or change the view preference",
  );
  await screenshot(page, "grouped-filtered-document.png");
  await page.getByRole("button", { name: "Show all results for this search" }).click();
  await page.waitForSelector(".document-filter-bar", { state: "detached", timeout: 5000 });
  await page.waitForFunction(() => document.querySelectorAll('[data-testid="result-excerpt"]').length === 3, null, {
    timeout: 8000,
  });
  assert((await cardInfo(page))[0].sources.length === 4, "clearing the filter restores all four duplicate sources");

  const viewToggle = page.getByRole("button", { name: "By document" });
  await viewToggle.click();
  await page.waitForFunction(() => document.querySelector(".results-toolbar-label")?.textContent?.includes("Matches by document"), null, {
    timeout: 8000,
  });
  await sleep(250);
  assert((await viewToggle.getAttribute("aria-pressed")) === "true", "explicit toggle exposes pressed By document state");
  assert((await page.evaluate(() => localStorage.getItem("cluedocs.results.view.v1"))) === "by-document", "explicit toggle persists by-document under the versioned key");
  assert((await page.locator('[data-testid="result-excerpt"]').count()) === 0, "By document mode does not render grouped cards");
  assert((await page.getByRole("button", { name: "Expand all" }).count()) === 1 && (await page.getByRole("button", { name: "Collapse all" }).count()) === 1, "By document mode restores existing Expand all and Collapse all actions");
  const expandedDocs = await page.evaluate(() =>
    Array.from(document.querySelectorAll('[data-testid="result-document"]')).map((button) => ({
      name: button.getAttribute("data-document-name"),
      expanded: button.getAttribute("aria-expanded"),
    })),
  );
  assert(expandedDocs.length === 6 && expandedDocs.every((item) => item.expanded === "true"), "six-document By document view keeps existing default expansion");
  assert(normalize(await page.locator(".result-headline").innerText()) === "6 documents · 6 matches on 6 locations", "By document mode keeps raw headline totals");
  await screenshot(page, "by-document-restored-view.png");

  await stop(instance);
  instance = await launch(nextPort++);
  page = instance.page;
  headline = await waitForHeadline(page, "6 documents");
  assert(headline === "6 documents · 6 matches on 6 locations", "restart resumes the saved empirical search");
  await page.waitForSelector('[data-testid="result-document"]', { timeout: 10000 });
  const restoredToggle = page.getByRole("button", { name: "By document" });
  assert((await restoredToggle.getAttribute("aria-pressed")) === "true", "restart restores the explicit By document preference");
  assert(normalize(await page.locator(".results-toolbar-label").innerText()) === "Matches by document", "restored By document mode keeps its existing title");
  assert((await page.locator('[data-testid="result-document"]').count()) === 6 && (await page.locator('[data-testid="result-excerpt"]').count()) === 0, "restored By document mode renders the existing document rows only");

  await restoredToggle.click();
  await page.waitForFunction(() => document.querySelectorAll('[data-testid="result-excerpt"]').length === 3, null, {
    timeout: 8000,
  });
  assert((await restoredToggle.getAttribute("aria-pressed")) === "false", "toggling back restores grouped excerpts");
  assert((await page.evaluate(() => localStorage.getItem("cluedocs.results.view.v1"))) === "grouped", "toggling back writes grouped explicitly");
  await page.reload({ waitUntil: "domcontentloaded" });
  await page.waitForSelector("#root > *", { timeout: 25000 });
  await waitForHeadline(page, "6 documents");
  await page.waitForFunction(() => document.querySelectorAll('[data-testid="result-excerpt"]').length === 3, null, {
    timeout: 10000,
  });
  assert(normalize(await page.locator(".results-toolbar-label").innerText()) === "Grouped excerpts", "a reload restores the explicit grouped choice");

  console.log("4. Real-browser virtualization through singleton, several-source, and many-source cards");
  await startOver(page);
  await searchFromHome(page, "marker");
  headline = await waitForHeadline(page, "95 documents", 30000);
  assert(headline === "95 documents · 95 matches on 95 locations", "bulk search reports all 95 raw documents, matches, and locations");
  const scroller = page.locator(".results-scroll");
  await scroller.waitFor({ state: "visible", timeout: 10000 });
  await page.waitForFunction(() => document.querySelectorAll('[data-testid="result-excerpt"]').length > 0, null, {
    timeout: 10000,
  });
  await sleep(650);

  const expectedSourceCounts = new Map();
  const measuredHeights = new Map();
  let maxRendered = 0;
  let overlapChecked = 0;
  const consumeRows = (snapshot) => {
    const rows = [...snapshot.rows].sort((left, right) => left.top - right.top);
    check(rows.length > 0, "the grouped virtualizer renders at least one visible or overscan row");
    const keys = new Set(rows.map((row) => row.key));
    check(keys.size === rows.length, "no duplicate React/virtual excerpt rows are mounted at once");
    for (let index = 1; index < rows.length; index += 1) {
      check(
        rows[index].top >= rows[index - 1].bottom - 0.6,
        `measured virtual rows do not overlap (${rows[index - 1].key} -> ${rows[index].key})`,
      );
      overlapChecked += 1;
    }
    for (const row of rows) {
      check(row.height > 0 && row.marks === 1, `card ${row.key} is measurably tall and renders its excerpt once`);
      if (expectedSourceCounts.has(row.key)) {
        check(expectedSourceCounts.get(row.key) === row.sources, `revisited card ${row.key} retains its full source list`);
      } else {
        expectedSourceCounts.set(row.key, row.sources);
      }
      measuredHeights.set(row.key, Math.max(measuredHeights.get(row.key) ?? 0, row.height));
    }
    maxRendered = Math.max(maxRendered, rows.length);
  };

  let snapshot = await rowSnapshot(page);
  consumeRows(snapshot);
  const initialRendered = snapshot.rows.length;
  assert(initialRendered > 0 && initialRendered < 62, "the 62-card grouped list is virtualized rather than fully mounted");
  const initialCards = await cardInfo(page);
  assert(initialCards[0].sources.length === 5 && initialCards[1].sources.length === 30, "first mixed cards render five and thirty source rows respectively");
  assert(initialCards[1].sources.every((source) => source.title === source.name), "long mixed-card source filenames retain full-title access");
  await screenshot(page, "grouped-virtualized-top.png");

  let atBottomTicks = 0;
  for (let attempt = 0; attempt < 180; attempt += 1) {
    snapshot = await rowSnapshot(page);
    consumeRows(snapshot);
    const { scrollTop, scrollHeight, clientHeight } = snapshot.metrics;
    if (scrollTop + clientHeight >= scrollHeight - 2) {
      atBottomTicks += 1;
      if (atBottomTicks >= 4) break;
      await sleep(180);
      continue;
    }
    atBottomTicks = 0;
    const maxScroll = Math.max(0, scrollHeight - clientHeight);
    const next = Math.min(maxScroll, scrollTop + Math.max(130, Math.floor(clientHeight * 0.58)));
    await scroller.evaluate((element, target) => {
      element.scrollTop = target;
    }, next);
    await sleep(170);
  }
  const finalSnapshot = await rowSnapshot(page);
  consumeRows(finalSnapshot);
  const distribution = { 1: 0, 5: 0, 30: 0 };
  for (const count of expectedSourceCounts.values()) distribution[count] += 1;
  assert(expectedSourceCounts.size === 62, "scrolling visits all 62 distinct excerpt groups");
  assert(distribution[1] === 60 && distribution[5] === 1 && distribution[30] === 1, "visited cards cover 60 singleton, one five-source, and one thirty-source group");
  assert([...expectedSourceCounts.values()].reduce((sum, count) => sum + count, 0) === 95, "every raw occurrence is represented by exactly one visited source");
  assert(overlapChecked > 0, `${overlapChecked} adjacent measured-row pairs were geometry-checked during scrolling without overlap`);
  assert(maxRendered < 62, `the virtualizer mounted at most ${maxRendered} of 62 cards at once`);
  const keyForSources = (count) => [...expectedSourceCounts].find(([, value]) => value === count)[0];
  const singletonHeights = [...expectedSourceCounts]
    .filter(([, value]) => value === 1)
    .map(([key]) => measuredHeights.get(key));
  const maxSingletonHeight = Math.max(...singletonHeights);
  const fiveHeight = measuredHeights.get(keyForSources(5));
  const thirtyHeight = measuredHeights.get(keyForSources(30));
  assert(fiveHeight > maxSingletonHeight * 1.35, `five-source card measured ${Math.round(fiveHeight)}px, taller than every singleton card (max ${Math.round(maxSingletonHeight)}px)`);
  assert(thirtyHeight > fiveHeight * 2, `thirty-source card measured ${Math.round(thirtyHeight)}px, much taller than the five-source card (${Math.round(fiveHeight)}px)`);
  assert((await rowSnapshot(page)).metrics.scrollTop > 0, "long grouped list is scrolled well below the top before switching views");
  await screenshot(page, "grouped-virtualized-bottom.png");

  console.log("5. Fresh measurements, scroll reset, and independent expansion when switching views");
  const scrolledTopBeforeToggle = (await rowSnapshot(page)).metrics.scrollTop;
  const bulkToggle = page.getByRole("button", { name: "By document" });
  await bulkToggle.click();
  await page.waitForFunction(() => document.querySelector(".results-toolbar-label")?.textContent?.includes("Matches by document"), null, {
    timeout: 8000,
  });
  await sleep(450);
  let documentState = await page.evaluate(() => {
    const scrollerNode = document.querySelector(".results-scroll");
    const firstRow = document.querySelector(".result-virtual-row");
    const scrollerRect = scrollerNode?.getBoundingClientRect();
    const rowRect = firstRow?.getBoundingClientRect();
    return {
      scrollTop: scrollerNode?.scrollTop ?? -1,
      virtualHeight: parseFloat(document.querySelector(".results-virtual")?.style.height ?? "0"),
      documentRows: document.querySelectorAll('[data-testid="result-document"]').length,
      groupedCards: document.querySelectorAll('[data-testid="result-excerpt"]').length,
      firstRowOffset: rowRect && scrollerRect ? rowRect.top - scrollerRect.top : null,
    };
  });
  assert(scrolledTopBeforeToggle > 100, "grouped view was scrolled before the explicit toggle");
  assert(documentState.scrollTop === 0, "explicit toggle to By document returns the scroll area to the top");
  assert(documentState.groupedCards === 0 && documentState.documentRows > 0 && documentState.documentRows < 95, "By document renders a fresh virtualized document row model, not grouped rows");
  assert(documentState.virtualHeight > 0 && documentState.firstRowOffset !== null && documentState.firstRowOffset >= -1 && documentState.firstRowOffset < 20, "fresh document rows are measured at the top of the viewport");
  assert((await page.evaluate(() => localStorage.getItem("cluedocs.results.view.v1"))) === "by-document", "bulk toggle persists By document");

  const firstDocument = page.locator('[data-testid="result-document"]').first();
  assert((await firstDocument.getAttribute("aria-expanded")) === "true", "large By document view keeps existing default expansion for the first four documents");
  await firstDocument.click();
  assert((await firstDocument.getAttribute("aria-expanded")) === "false", "a document can be collapsed in By document mode");
  await sleep(300);
  await bulkToggle.click();
  await page.waitForFunction(
    () =>
      document.querySelector(".results-toolbar-label")?.textContent?.includes("Grouped excerpts") &&
      document.querySelectorAll('[data-testid="result-excerpt"]').length > 0,
    null,
    { timeout: 8000 },
  );
  await sleep(450);
  const afterGroupedReturn = await rowSnapshot(page);
  assert(afterGroupedReturn.metrics.scrollTop === 0, "explicit toggle back to grouped returns the scroll area to the top");
  assert(afterGroupedReturn.rows.length > 0 && afterGroupedReturn.rows.length < 62, "returning to grouped mounts the fresh virtualized grouped model");
  assert(
    afterGroupedReturn.rows.every((row) => row.height > 0),
    "returning to grouped produces newly measured positive-height excerpt rows",
  );
  assert((await page.locator('[data-testid="result-document"]').count()) === 0, "grouped mode does not retain any document rows");
  await bulkToggle.click();
  await page.waitForFunction(() => document.querySelectorAll('[data-testid="result-document"]').length > 0, null, {
    timeout: 8000,
  });
  await sleep(350);
  const firstDocumentAgain = page.locator('[data-testid="result-document"]').first();
  assert((await firstDocumentAgain.getAttribute("aria-expanded")) === "false", "document expansion state survives toggling away to grouped and back");
  assert(normalize(await page.locator(".result-headline").innerText()) === "95 documents · 95 matches on 95 locations", "raw 95-document totals remain unchanged throughout view switching");

  console.log("All grouped-results real-browser checks passed.");
  console.log(`Screenshots: ${screenshotDir}`);
} finally {
  if (instance) await stop(instance);
}
