#!/usr/bin/env node
/**
 * ClueDocs desktop end-to-end verification against the real Tauri/WebView2 app.
 *
 * Usage:
 *   node tests/e2e/run-e2e.mjs <path-to-cluedocs.exe> [path-to-pdfium.dll]
 *
 * Uses fresh isolated CLUEDOCS_DATA_DIR directories every run. Native Windows
 * file/folder pickers are not automated here (they need interactive OS
 * approval); typed path entry, real indexing, search tree navigation, document
 * view filtering, embedded evidence, scope isolation, narrowing, undo, start
 * over, no-results, rename, runtime copy/export, restart/resume, Ctrl+K/Ctrl+Z,
 * large-stage disclosure, and fresh-data reset are.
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
const corpus = path.join(repoRoot, "fixtures", "synthetic-library", "Harborlight Research");
const screenshotsDir = path.join(repoRoot, "docs", "screenshots");
if (!fs.existsSync(exePath)) throw new Error(`ClueDocs executable not found: ${exePath}`);
if (!fs.existsSync(corpus)) throw new Error(`Synthetic fixtures not found: ${corpus}`);
fs.mkdirSync(screenshotsDir, { recursive: true });

function assert(condition, message) {
  if (!condition) throw new Error(`ASSERTION FAILED: ${message}`);
  console.log(`  ok  ${message}`);
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function normalize(text) {
  return (text ?? "").replace(/\s+/g, " ").trim();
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

async function launch(dataDir, port, extraEnv = {}) {
  const child = spawn(exePath, [], {
    cwd: repoRoot,
    env: {
      ...process.env,
      CLUEDOCS_DATA_DIR: dataDir,
      CLUEDOCS_PDFIUM_PATH: pdfiumPath,
      WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS: `--remote-debugging-port=${port}`,
      ...extraEnv,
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
  if (instance.child.pid) {
    // Kill the whole process tree (including WebView2 children) and wait for
    // the profile directory handles to be released before a restart test.
    spawnSync("taskkill", ["/PID", String(instance.child.pid), "/T", "/F"], {
      stdio: "ignore",
      windowsHide: true,
      timeout: 15000,
    });
  }
  await sleep(4500);
  try {
    await instance.browser.close();
  } catch {
    // Already disconnected.
  }
}

async function invoke(page, command, args = {}) {
  return page.evaluate(
    ([cmd, payload]) => window.__TAURI_INTERNALS__.invoke(cmd, payload),
    [command, args],
  );
}

async function waitForHeadline(page, fragment, timeout = 15000) {
  await page.waitForFunction(
    (text) => document.querySelector(".result-headline")?.textContent?.includes(text),
    fragment,
    { timeout },
  );
  return normalize(await page.locator(".result-headline").innerText());
}

async function activeStageDocumentNames(page) {
  const state = await invoke(page, "bootstrap");
  const stageId = state.activeInvestigation.activeStageId;
  const view = await invoke(page, "get_stage_view", { stageId });
  return view.stageResult.groups.map((group) => group.document.displayName);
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

async function dismissIndexCard(page) {
  const dismiss = page.getByRole("button", { name: "Dismiss index status" });
  if (await dismiss.count()) {
    await dismiss.first().click().catch(() => undefined);
    await page
      .waitForSelector(".index-card", { state: "detached", timeout: 3000 })
      .catch(() => undefined);
  }
}

async function dismissBanner(page) {
  const button = page.getByRole("button", { name: "Dismiss message" });
  if (await button.count()) {
    await button.first().click().catch(() => undefined);
  }
}

async function waitForTreeSettle(page) {
  await page
    .waitForFunction(
      () => !document.querySelector(".tree-step.is-new-step, .results-layer.is-revealing"),
      null,
      { timeout: 3000 },
    )
    .catch(() => undefined);
  await sleep(120);
}

async function capture(page, name) {
  await dismissToasts(page);
  await sleep(280);
  await page.screenshot({ path: path.join(screenshotsDir, name) });
  console.log(`  shot docs/screenshots/${name}`);
}

function treeStep(page, text) {
  return page.getByTestId("tree-step").filter({ hasText: text });
}

function treeDocumentButton(page, text) {
  return page.getByTestId("tree-document").filter({ hasText: text }).getByRole("button");
}

async function waitForTreeStepCount(page, count, timeout = 10000) {
  await page.waitForFunction(
    (expected) => document.querySelectorAll('[data-testid="tree-step"]').length === expected,
    count,
    { timeout },
  );
}

const runRoot = fs.mkdtempSync(path.join(os.tmpdir(), "cluedocs-e2e-"));
const dataDir = path.join(runRoot, "data");
const freshDir = path.join(runRoot, "fresh-data");
const bulkDir = path.join(runRoot, "bulk-data");
const copyDest = path.join(runRoot, "copied");
const exportDir = path.join(runRoot, "exports");
for (const directory of [dataDir, freshDir, bulkDir, copyDest, exportDir]) {
  fs.mkdirSync(directory, { recursive: true });
}
let nextPort = 9340 + Math.floor(Math.random() * 100);
let instance = null;
let exitCode = 0;

try {
  console.log("1. Fresh installation starts empty");
  instance = await launch(dataDir, nextPort++);
  let page = instance.page;
  const boot = await invoke(page, "bootstrap");
  assert(boot.libraries.length === 0 && boot.investigations.length === 0, "bootstrap reports zero libraries and investigations");
  assert(boot.activeLibrary === null && boot.activeInvestigation === null, "no active library or investigation exists");
  assert((await page.locator(".empty-card-heading h2").innerText()) === "Add your first sources", "welcoming add-sources empty state is visible");
  assert(await page.locator("#source-path").isVisible(), "typed path field is visible on the fresh empty state");
  assert((await page.getByRole("button", { name: "Choose folder…" }).count()) === 1, "Choose folder is available");
  assert((await page.getByRole("button", { name: "Choose files…" }).count()) === 1, "Choose files is available");
  assert((await page.locator("body").innerText()).includes("Search. Narrow."), "tagline is present");
  const emptySidebar = normalize(await page.locator(".sidebar").innerText());
  assert(
    emptySidebar.includes("Add source") &&
      emptySidebar.indexOf("Add source") < emptySidebar.indexOf("New search") &&
      /libraries/i.test(emptySidebar) &&
      !emptySidebar.includes("Saved searches") &&
      !/investigation/i.test(emptySidebar),
    "sidebar uses compact Add source, New search, and Libraries without a global Saved searches section",
  );
  // The sidebar's Add source action still works before any library exists,
  // and only one AddSourcesCard is mounted while the modal is open.
  await page.getByRole("button", { name: "Add source", exact: true }).click();
  await page.waitForSelector(".modal-panel", { timeout: 5000 });
  assert((await page.locator("#source-path").count()) === 1, "first-time Add source opens a modal with one live card");
  assert(
    await page.locator(".modal-panel #source-path").isVisible(),
    "the modal's folder and path controls are usable before a library exists",
  );
  await page.getByRole("button", { name: "Close dialog" }).click();
  await page.waitForSelector(".modal-panel", { state: "detached", timeout: 5000 });
  assert((await page.locator("#source-path").count()) === 1, "closing the modal restores the inline first-source card");
  await capture(page, "01-empty-state.png");

  console.log("2. Add a folder by typed path, index, and use the search tree");
  await page.locator("#source-path").fill(`"${corpus}"`);
  await page.waitForSelector(".source-preview .preview-item", { timeout: 10000 });
  const previewText = await page.locator(".source-preview").innerText();
  assert(previewText.includes("13 supported documents"), "path preview counts 13 supported documents");
  assert(previewText.includes("2 other files not searchable"), "path preview reports unsupported files separately");
  await page.getByRole("button", { name: "Add sources", exact: true }).click();
  await page.waitForSelector(".workspace-header", { timeout: 15000 });
  await page.waitForFunction(
    () => document.querySelector(".workspace-header")?.textContent?.includes("9 searchable"),
    null,
    { timeout: 25000 },
  );
  await page.waitForFunction(
    () => {
      const input = document.querySelector("#query-input");
      return Boolean(input && !input.disabled);
    },
    null,
    { timeout: 15000 },
  );
  assert(!(await page.locator("#query-input").isDisabled()), "search is unlocked after indexing finishes");
  assert(
    (await page.locator("#query-input").getAttribute("placeholder")) === "Type a word or phrase",
    "exact-phrase placeholder uses plain language with no example phrase",
  );
  await dismissIndexCard(page);
  await dismissToasts(page);
  await capture(page, "02-library-ready.png");

  await page.locator("#query-input").fill("social media post");
  await page.locator(".search-submit").click();
  await page.waitForSelector(".tree-step.is-new-step", { timeout: 10000 });
  const arrivalMotion = await page.evaluate(() => {
    const step = document.querySelector(".tree-step.is-new-step > .tree-row .tree-step-button");
    const result = document.querySelector(".results-layer.is-revealing .results-shell");
    return {
      step: step ? getComputedStyle(step).animationName : null,
      stepDuration: step ? getComputedStyle(step).animationDuration : null,
      result: result ? getComputedStyle(result).animationName : null,
      resultDuration: result ? getComputedStyle(result).animationDuration : null,
    };
  });
  assert(
    arrivalMotion.step === "tree-branch-in" &&
      arrivalMotion.result === "result-reveal" &&
      parseFloat(arrivalMotion.stepDuration) <= 0.25 &&
      parseFloat(arrivalMotion.resultDuration) <= 0.25,
    "new search arrival uses one short branch-growth and result-reveal transition",
  );
  let headline = await waitForHeadline(page, "5 documents");
  assert(headline === "5 documents · 7 matches on 7 locations", "stage 1 headline is 5 documents / 7 matches / 7 locations");
  assert((await page.locator(".trail").count()) === 0, "the old horizontal trail is not rendered in the main flow");
  assert((await page.getByTestId("tree-step").count()) === 1, "search tree starts with one step");
  let activeStep = page.locator('[data-testid="tree-step"][aria-current="true"]');
  assert((await activeStep.count()) === 1, "exactly one step is marked current");
  assert((await activeStep.getAttribute("aria-expanded")) === "true", "the active step expands automatically");
  let treeText = normalize(await page.locator(".search-tree").innerText());
  assert(treeText.includes("All documents 9") && treeText.includes("social media post"), "tree shows the root count and real query text");
  assert(treeText.includes("5 docs"), "tree shows the stage's real matched-document count");
  assert(!/Step\s+\d/i.test(treeText), "tree nodes carry no linear Step N labels");
  assert((await page.getByTestId("tree-document").count()) === 5, "small active stages expose their document leaves");
  await waitForTreeSettle(page);
  await capture(page, "03-first-search.png");
  const stage1Docs = await activeStageDocumentNames(page);
  assert(stage1Docs.length === 5 && !stage1Docs.includes("mailbox-summary.txt"), "exact singular phrase excludes plural/hyphenated decoys");

  await page.locator("#query-input").fill("letter to the editor");
  await page.getByRole("button", { name: /Find within these 5 documents/i }).click();
  headline = await waitForHeadline(page, "3 documents");
  assert(headline === "3 documents · 4 matches on 4 locations", "stage 2 searches within the 5 documents and reports 3 / 4 / 4");
  assert((await page.getByTestId("tree-step").count()) === 2, "second narrowing step appears in the tree");
  assert((await page.getByTestId("tree-document").count()) === 3, "stage 2 exposes its 3 document leaves");
  assert(!(await activeStageDocumentNames(page)).includes("media-notes.pdf"), "an excluded decoy is never re-included");

  // Selecting an earlier step keeps later saved steps intact.
  await treeStep(page, "social media post").click();
  headline = await waitForHeadline(page, "5 documents");
  assert(headline === "5 documents · 7 matches on 7 locations", "selecting an earlier step shows its saved result view");
  assert((await page.getByTestId("tree-step").count()) === 2, "viewing an earlier step does not delete later saved steps");
  treeText = normalize(await page.locator(".search-tree").innerText());
  assert(treeText.includes("social media post") && treeText.includes("letter to the editor"), "both earlier and later steps remain visible in the tree");
  assert((await page.getByRole("button", { name: /Find within these 5 documents/i }).count()) === 1, "composer scope follows the selected earlier step");
  assert(!(await page.locator("#query-input").isDisabled()), "composer input is ready after selecting an earlier step");
  await treeStep(page, "letter to the editor").click();
  await waitForHeadline(page, "3 documents");
  assert(await treeStep(page, "letter to the editor").getAttribute("aria-current") === "true", "returning to the latest step restores it as current");

  await page.locator(".composer-mode-trigger").click();
  const modeMenu = page.getByRole("dialog", { name: "Search mode and options" });
  await modeMenu.getByRole("radio", { name: "Word family" }).click();
  assert(
    (await page.locator("#query-input").getAttribute("placeholder")) === "Type a word or word start",
    "word-family placeholder uses plain language with no example phrase",
  );
  assert(
    !/e\.g\.|invit|social media post/i.test(await page.locator("#query-input").getAttribute("placeholder")),
    "word-family placeholder contains no example or sample search",
  );
  const helper = normalize(await modeMenu.innerText());
  assert(helper.includes("Matches words starting with invit"), "word family helper names the prefix plainly");
  assert(helper.includes("This is prefix matching, not AI or semantic search"), "word family helper states prefix matching is not semantic search");
  await page.locator("#query-input").fill("invit*");
  await page.getByRole("button", { name: /Find within these 3 documents/i }).click();
  headline = await waitForHeadline(page, "2 documents");
  assert(headline === "2 documents · 8 matches on 5 locations", "stage 3 returns 2 documents / 8 matches / 5 locations");
  await waitForTreeStepCount(page, 3);
  await waitForTreeSettle(page);
  treeText = normalize(await page.locator(".search-tree").innerText());
  assert(treeText.includes("letter to the editor") && treeText.includes("invit*") && treeText.includes("2 docs"), "tree preserves every step and real count");
  assert((await activeStep.getAttribute("aria-expanded")) === "true", "new active step is expanded");
  assert((await page.getByTestId("tree-document").count()) === 2, "stage 3 exposes its 2 matched documents");
  const stage3Docs = await activeStageDocumentNames(page);
  assert(stage3Docs.includes("northstar-engagement.pdf") && stage3Docs.includes("editorial-planning.docx"), "stage 3 narrowed to the PDF and DOCX only");
  await capture(page, "04-narrowed-trail.png");

  // The product now defaults to grouped excerpts. The existing end-to-end
  // document-tree, expansion, and evidence checks below exercise the preserved
  // By document presentation, so explicitly select that persistent view here.
  const viewToggle = page.getByRole("button", { name: "By document" });
  if ((await viewToggle.getAttribute("aria-pressed")) !== "true") {
    await viewToggle.click();
  }
  await page.waitForFunction(
    () =>
      document.querySelector('button.results-view-toggle')?.getAttribute("aria-pressed") === "true" &&
      document.querySelectorAll('[data-testid="result-document"]').length > 0,
    null,
    { timeout: 8000 },
  );
  assert(
    (await page.evaluate(() => localStorage.getItem("cluedocs.results.view.v1"))) === "by-document",
    "existing document-view e2e coverage explicitly selects and persists By document",
  );

  console.log("3. Tree document view filter, keyboard activation, and scope isolation");
  const beforeSelect = await invoke(page, "bootstrap");
  const stage3Id = beforeSelect.activeInvestigation.activeStageId;
  const stage3Count = beforeSelect.activeInvestigation.stages.length;
  const beforeStagesJson = JSON.stringify(beforeSelect.activeInvestigation.stages);
  const northstarDocButton = treeDocumentButton(page, "northstar-engagement.pdf");
  await northstarDocButton.focus();
  await page.keyboard.press("Enter");
  await page.waitForSelector(".document-filter-bar", { timeout: 8000 });
  const filterText = normalize(await page.locator(".document-filter-bar").innerText());
  assert(filterText.includes("Viewing matches in") && filterText.includes("northstar-engagement.pdf"), "document selection clearly labels the active view filter");
  assert(filterText.includes("Show all results for this search"), "filtered view offers a return to the whole search");
  assert(filterText.includes("Copy and export still cover the whole search"), "filtered view states that search actions still apply to the whole search");
  assert((await northstarDocButton.getAttribute("aria-current")) === "true", "selected tree document exposes aria-current");
  assert((await page.locator('[data-testid="result-document"]').count()) === 1, "right pane renders only the selected document's group");
  assert((await page.locator('[data-testid="result-document"][data-document-name="editorial-planning.docx"]').count()) === 0, "other documents are filtered out of the result pane");
  assert((await page.getByTestId("tree-step").count()) === 3, "document filtering keeps every saved step in the tree");
  const afterSelect = await invoke(page, "bootstrap");
  assert(afterSelect.activeInvestigation.activeStageId === stage3Id, "document filtering does not change the active stage");
  assert(afterSelect.activeInvestigation.stages.length === stage3Count, "document filtering does not add or remove stages");
  assert(JSON.stringify(afterSelect.activeInvestigation.stages) === beforeStagesJson, "document filtering does not mutate saved investigation records");
  assert((await page.getByRole("button", { name: /Find within these 2 documents/i }).count()) === 1, "next search scope remains the active step, not the single document");
  assert(!(await page.locator("#query-input").isDisabled()), "composer input remains ready while a document filter is active");
  await capture(page, "10-tree-document-filter.png");

  await page.getByRole("button", { name: "Show all results for this search" }).click();
  await page.waitForSelector(".document-filter-bar", { state: "detached", timeout: 5000 });
  assert((await page.locator('[data-testid="result-document"][data-document-name="editorial-planning.docx"]').count()) === 1, "Show all results restores every document in the step");
  assert((await northstarDocButton.getAttribute("aria-current")) === null, "clearing the filter clears the tree document selection");

  // With a document filter active, the next narrowing search still scopes to the whole step.
  await northstarDocButton.focus();
  await page.keyboard.press("Space");
  await page.waitForSelector(".document-filter-bar", { timeout: 5000 });
  await page.locator("#query-input").fill("community");
  await page.getByRole("button", { name: /Find within these 2 documents/i }).click();
  await waitForTreeStepCount(page, 4);
  const scopeState = await invoke(page, "bootstrap");
  const newStage = scopeState.activeInvestigation.stages.find(
    (stage) => stage.id === scopeState.activeInvestigation.activeStageId,
  );
  assert(newStage.scopeKind === "documents" && newStage.scopeDocumentCount === 2, "next search after document filtering still searches all 2 documents of the selected search");
  assert(newStage.parentStageId === stage3Id, "next search adds a child of the selected search node");
  await page.waitForSelector(".document-filter-bar", { state: "detached", timeout: 5000 });
  // Branch creation is non-destructive: selecting the old node again keeps the
  // newly added child branch visible in the tree.
  await treeStep(page, "invit*").click();
  headline = await waitForHeadline(page, "2 documents");
  assert(headline === "2 documents · 8 matches on 5 locations", "selecting invit* restores its saved results while keeping the child branch");
  await waitForTreeStepCount(page, 4);
  assert(
    normalize(await page.locator(".search-tree").innerText()).includes("community"),
    "the added child branch remains visible after selecting its parent",
  );
  await dismissBanner(page);

  console.log("4. Embedded evidence, scroll/focus return, wide layout, and pane containment");
  const resultsScroll = page.locator(".results-scroll");
  await page.locator('[data-testid=result-location][data-locator-label="PDF p.2"] .location-header').click();
  await page.waitForSelector(".result-pane .evidence-pane .evidence-text", { timeout: 10000 });
  assert((await page.locator(".content-shell.has-preview").count()) === 0, "evidence no longer uses a fourth-column has-preview layout");
  assert((await page.locator(".evidence-pane").count()) === 1, "evidence renders inside the right result pane");
  const evidence = normalize(await page.locator(".evidence-pane").innerText());
  assert(evidence.includes("PDF p.2") && evidence.includes("Open PDF p.2"), "embedded evidence keeps the physical PDF page locator and PDF-page action");
  assert((await page.locator(".evidence-text mark").allInnerTexts()).some((text) => text.toLowerCase() === "invite"), "embedded evidence highlights the matched wording");
  assert(evidence.includes("Words starting with “invit”"), "embedded evidence explains why the passage matched");
  assert(
    await page.evaluate(() => document.activeElement?.textContent?.includes("Back to results")),
    "opening evidence moves focus to the clear Back to results action",
  );
  await sleep(220);
  const paneGeometry = await page.evaluate(() => {
    const rect = (selector) => {
      const node = document.querySelector(selector);
      if (!node) return null;
      const box = node.getBoundingClientRect();
      return { x: box.x, y: box.y, top: box.top, left: box.left, width: box.width, height: box.height, right: box.right, bottom: box.bottom };
    };
    return { tree: rect(".tree-pane"), result: rect(".result-pane"), evidence: rect(".evidence-pane") };
  });
  assert(Boolean(paneGeometry.tree && paneGeometry.result && paneGeometry.evidence), "tree, result pane, and evidence all exist");
  assert(
    paneGeometry.evidence.x >= paneGeometry.result.x - 1 &&
      paneGeometry.evidence.right <= paneGeometry.result.right + 1 &&
      paneGeometry.evidence.width <= paneGeometry.result.width + 1,
    "evidence fits inside the right pane without taking a fourth column",
  );
  assert(paneGeometry.result.x >= paneGeometry.tree.right - 1, "tree and result panes sit side by side without overlapping");
  await capture(page, "05-evidence-preview.png");
  await page.getByRole("button", { name: "Back to results" }).click();
  await page.waitForSelector(".evidence-pane", { state: "detached", timeout: 5000 });
  assert(await resultsScroll.isVisible(), "Back to results restores the previous result list");

  // Scroll the result list, open evidence from a visible passage, and verify
  // both approximate result scroll and focus return.
  await resultsScroll.evaluate((element) => {
    element.scrollTop = 80;
  });
  await sleep(200);
  const scrollBefore = await resultsScroll.evaluate((element) => element.scrollTop);
  assert(scrollBefore > 0, "result list is scrollable before opening evidence");
  // Use a DOM click so Playwright's own scroll-into-view does not mask the
  // app's scroll preservation behaviour.
  await resultsScroll.evaluate((element) => {
    const target = element.querySelector(".location-header") ?? element.querySelector(".snippet-line");
    target?.click();
  });
  await page.waitForSelector(".result-pane .evidence-pane .evidence-text", { timeout: 10000 });
  const scrollAtOpen = await resultsScroll.evaluate((element) => element.scrollTop);
  assert(Math.abs(scrollAtOpen - scrollBefore) <= 1, "opening evidence leaves the hidden result list at its scroll position");
  await page.getByRole("button", { name: "Back to results" }).click();
  await page.waitForSelector(".evidence-pane", { state: "detached", timeout: 5000 });
  await sleep(250);
  const scrollAfter = await resultsScroll.evaluate((element) => element.scrollTop);
  assert(
    Math.abs(scrollAfter - scrollAtOpen) <= 6 || Math.abs(scrollAfter - scrollBefore) <= 6,
    "Back to results restores the approximate result scroll position",
  );
  assert(
    await page.evaluate(() => Boolean(document.activeElement?.closest(".results-layer"))),
    "Back to results returns focus to the initiating result surface",
  );

  await page.setViewportSize({ width: 1440, height: 900 });
  await sleep(250);
  await page.locator('[data-testid=result-location][data-locator-label="PDF p.2"] .location-header').click();
  await page.waitForSelector(".result-pane .evidence-pane .evidence-text", { timeout: 10000 });
  await sleep(220);
  const wideGeometry = await page.evaluate(() => {
    const rect = (selector) => {
      const node = document.querySelector(selector);
      if (!node) return null;
      const box = node.getBoundingClientRect();
      return { x: box.x, y: box.y, top: box.top, left: box.left, width: box.width, height: box.height, right: box.right, bottom: box.bottom };
    };
    return {
      tree: rect(".tree-pane"),
      result: rect(".result-pane"),
      evidence: rect(".evidence-pane"),
      width: window.innerWidth,
    };
  });
  assert(wideGeometry.width === 1440, "wide viewport is 1440x900");
  assert(
    Boolean(
      wideGeometry.tree &&
        wideGeometry.result &&
        wideGeometry.evidence &&
        wideGeometry.evidence.x >= wideGeometry.result.x - 1 &&
        wideGeometry.evidence.right <= wideGeometry.result.right + 1 &&
        wideGeometry.result.x >= wideGeometry.tree.right - 1,
    ),
    "at 1440x900 evidence stays embedded in the right pane with the tree visible",
  );
  await capture(page, "06-wide-evidence-pane.png");
  await page.getByRole("button", { name: "Back to results" }).click();
  await page.waitForSelector(".evidence-pane", { state: "detached", timeout: 5000 });
  await page.setViewportSize({ width: 1280, height: 800 });
  await sleep(200);

  console.log("5. Sources/coverage dialog, export menu, laptop width, and drawer");
  await page.getByRole("button", { name: "Open sources and coverage" }).click();
  await page.waitForSelector(".modal-panel", { timeout: 8000 });
  await capture(page, "07-sources-and-coverage.png");
  await page.getByRole("button", { name: "Close dialog" }).click();
  await page.waitForSelector(".modal-panel", { state: "detached", timeout: 5000 });
  await page.getByRole("button", { name: "Export", exact: true }).click();
  await page.waitForSelector(".export-menu", { timeout: 5000 });
  await capture(page, "08-export-menu.png");
  await page.keyboard.press("Escape");
  await page.waitForSelector(".export-menu", { state: "detached", timeout: 5000 });

  await dismissBanner(page);
  await page.locator(".results-scroll").evaluate((element) => {
    element.scrollTop = 0;
  });
  await page.setViewportSize({ width: 1024, height: 700 });
  await sleep(300);
  const laptopGeometry = await page.evaluate(() => {
    const rect = (selector) => {
      const node = document.querySelector(selector);
      if (!node) return null;
      const box = node.getBoundingClientRect();
      return { x: box.x, y: box.y, top: box.top, left: box.left, width: box.width, height: box.height, right: box.right, bottom: box.bottom };
    };
    return {
      sidebar: rect(".sidebar"),
      tree: rect(".tree-pane"),
      result: rect(".result-pane"),
      headline: rect(".result-headline"),
      firstDoc: rect('[data-testid="result-document"]'),
      viewport: { width: window.innerWidth, height: window.innerHeight },
      bodyWidth: document.body.scrollWidth,
      docWidth: document.documentElement.scrollWidth,
    };
  });
  assert(laptopGeometry.viewport.width === 1024 && laptopGeometry.viewport.height === 700, "laptop viewport is 1024x700");
  assert(
    Boolean(laptopGeometry.sidebar && laptopGeometry.tree && laptopGeometry.result) &&
      laptopGeometry.tree.width >= 220 &&
      laptopGeometry.result.width >= 400,
    "all three columns remain usable at 1024x700",
  );
  assert(
    laptopGeometry.sidebar.right <= laptopGeometry.tree.x + 1 &&
      laptopGeometry.tree.right <= laptopGeometry.result.x + 1 &&
      laptopGeometry.result.right <= laptopGeometry.viewport.width + 1,
    "all three columns align without overlap or horizontal clipping at 1024x700",
  );
  assert(
    Boolean(laptopGeometry.headline && laptopGeometry.firstDoc) &&
      laptopGeometry.headline.top < 700 &&
      laptopGeometry.firstDoc.top < 700,
    "first result content is visible within the 1024x700 viewport",
  );
  assert(
    laptopGeometry.bodyWidth <= 1024 && laptopGeometry.docWidth <= 1024,
    "workspace has no horizontal page overflow at 1024x700",
  );
  await capture(page, "09-laptop-width.png");

  await page.setViewportSize({ width: 900, height: 700 });
  await sleep(300);
  assert(await page.getByRole("button", { name: "Search tree" }).isVisible(), "below 980px a clearly labelled Search tree trigger is visible");
  assert(!(await page.locator(".tree-pane").isVisible()), "tree pane starts hidden off-canvas at the narrow viewport");
  assert(await page.locator(".sidebar").isVisible(), "sidebar remains visible below the drawer breakpoint");
  await page.getByRole("button", { name: "Search tree" }).click();
  await page.waitForSelector('.tree-pane[data-drawer-open="true"]', { timeout: 5000 });
  await sleep(250);
  assert(await page.locator(".tree-pane").isVisible(), "Search tree trigger opens the slide-over drawer");
  assert(await page.getByRole("button", { name: "Close search tree" }).isVisible(), "drawer has a visible close control");
  await capture(page, "11-search-tree-drawer.png");
  await page.keyboard.press("Escape");
  await page.waitForFunction(
    () => document.querySelector(".tree-pane")?.getAttribute("data-drawer-open") === "false",
    null,
    { timeout: 5000 },
  );
  await sleep(250);
  assert(
    await page.evaluate(() => document.activeElement?.textContent?.includes("Search tree")),
    "closing the drawer returns focus to the Search tree trigger",
  );
  // Opening a step from the drawer navigates and closes it so results are visible.
  await page.getByRole("button", { name: "Search tree" }).click();
  await page.waitForSelector('.tree-pane[data-drawer-open="true"]', { timeout: 5000 });
  await treeStep(page, "social media post").click();
  await waitForHeadline(page, "5 documents");
  await sleep(250);
  assert(!(await page.locator(".tree-pane").isVisible()), "selecting a step from the drawer closes it to reveal results");
  // Return to the latest step from the drawer as well.
  await page.getByRole("button", { name: "Search tree" }).click();
  await page.waitForSelector('.tree-pane[data-drawer-open="true"]', { timeout: 5000 });
  await treeStep(page, "invit*").click();
  await waitForHeadline(page, "2 documents");
  await waitForTreeStepCount(page, 4);
  await sleep(250);
  await page.setViewportSize({ width: 1280, height: 800 });
  await sleep(300);

  console.log("6. Keyboard tree traversal, persistent branches, edit/undo, rename, and no-results recovery");
  const stageButton = (id) =>
    page.locator(`[data-stage-id="${id}"] > .tree-row .tree-step-button`);
  const initialTree = await invoke(page, "bootstrap");
  const initialStages = initialTree.activeInvestigation.stages;
  assert(initialStages.length === 4, "four saved search nodes form the initial tree");
  const oldLetter = initialStages.find((item) => item.query === "letter to the editor");
  const oldInvit = initialStages.find((item) => item.query === "invit*");
  const oldCommunity = initialStages.find((item) => item.query === "community");
  assert(
    Boolean(oldLetter && oldInvit && oldCommunity) &&
      oldLetter.parentStageId === initialStages[0].id &&
      oldInvit.parentStageId === oldLetter.id &&
      oldCommunity.parentStageId === oldInvit.id,
    "the initial tree has durable parent links speech -> letter -> invit* -> community",
  );

  const step1Button = treeStep(page, "social media post");
  await step1Button.focus();
  await page.keyboard.press("Enter");
  await waitForHeadline(page, "5 documents");
  assert((await page.getByTestId("tree-step").count()) === 4, "keyboard Enter on an earlier tree node selects it without deleting later nodes");
  await treeStep(page, "invit*").focus();
  await page.keyboard.press("Space");
  await waitForHeadline(page, "2 documents");
  assert((await treeStep(page, "invit*").getAttribute("aria-current")) === "true", "keyboard Space activates the deep tree node");

  await page.getByRole("button", { name: "Rename search" }).click();
  await page.locator("#rename-input").fill("Campaign wording tree");
  await page.getByRole("button", { name: "Save name" }).click();
  await page.waitForFunction(() => document.querySelector(".investigation-name-wrap h1")?.textContent === "Campaign wording tree");
  assert((await page.locator(".investigation-name-wrap h1").innerText()) === "Campaign wording tree", "search rename is reflected immediately");
  const renamedSidebar = normalize(await page.locator(".sidebar").innerText());
  assert(renamedSidebar.includes("Campaign wording tree") && !/investigation/i.test(renamedSidebar), "renamed search appears nested under its library with plain language");

  await page.locator(".composer-mode-trigger").click();
  const exactModeMenu = page.getByRole("dialog", { name: "Search mode and options" });
  await exactModeMenu.getByRole("radio", { name: "Exact phrase" }).click();
  assert(
    (await page.locator("#query-input").getAttribute("placeholder")) === "Type a word or phrase",
    "returning to Exact phrase restores the plain placeholder",
  );
  // Search entire library from a deep node adds a new root branch; nothing in
  // the old branch is replaced or truncated.
  await page.locator("#query-input").fill("social media post");
  await page.locator(".composer-scope-trigger").click();
  await page
    .getByRole("dialog", { name: "Search scope" })
    .getByRole("button", { name: /Search entire library/ })
    .click();
  await waitForTreeStepCount(page, 5);
  headline = await waitForHeadline(page, "5 documents");
  assert(headline === "5 documents · 7 matches on 7 locations", "library-wide search from a deep node shows its full results");
  const afterDeepGlobal = await invoke(page, "bootstrap");
  const deepStages = afterDeepGlobal.activeInvestigation.stages;
  assert(deepStages.length === 5, "deep-node Search entire library adds one node instead of replacing the tree");
  const newRoot = deepStages.find((item) => item.id === afterDeepGlobal.activeInvestigation.activeStageId);
  assert(
    Boolean(newRoot) && newRoot.parentStageId === null && newRoot.scopeKind === "library",
    "the new node is a root-level branch",
  );
  for (const before of initialStages) {
    const now = deepStages.find((item) => item.id === before.id);
    assert(
      Boolean(now) && now.parentStageId === before.parentStageId && now.matchedDocumentCount === before.matchedDocumentCount,
      `existing node “${before.query}” remains intact`,
    );
  }
  assert((await treeStep(page, "social media post").count()) === 2, "both old and new root branches stay visible");
  treeText = normalize(await page.locator(".search-tree").innerText());
  assert(
    ["letter to the editor", "invit*", "community"].every((text) => treeText.includes(text)),
    "the old branch and all its descendants stay visible after a root-level search",
  );

  // Selecting All documents shows the root while every branch stays visible,
  // then another search from the root adds a second root-level branch.
  await page.getByRole("button", { name: /All documents/ }).click();
  await page.waitForSelector(".root-view", { timeout: 8000 });
  assert((await page.getByTestId("tree-step").count()) === 5, "selecting All documents keeps every branch in the tree");
  assert((await page.locator(".tree-root").getAttribute("class")).includes("is-current"), "All documents is marked current");
  assert((await page.locator('[data-testid="tree-step"][aria-current="true"]').count()) === 0, "no search node is current at the root");
  const beforeRootSearch = await invoke(page, "bootstrap");
  await page.locator("#query-input").fill("editorial");
  await page.locator(".search-submit").click();
  await waitForTreeStepCount(page, 6);
  const afterRootSearch = await invoke(page, "bootstrap");
  const editorialRoot = afterRootSearch.activeInvestigation.stages.find(
    (item) => item.id === afterRootSearch.activeInvestigation.activeStageId,
  );
  assert(
    Boolean(editorialRoot) && editorialRoot.query === "editorial" && editorialRoot.parentStageId === null && editorialRoot.scopeKind === "library",
    "searching from All documents adds another root-level branch",
  );
  assert(editorialRoot.matchedDocumentCount > 0, "the new root branch produced search results");
  await page.waitForFunction(
    (count) => document.querySelector(".result-headline")?.textContent?.includes(`${count} document`),
    editorialRoot.matchedDocumentCount,
    { timeout: 10000 },
  );
  assert(
    normalize(await page.locator('.tree-step.is-current .tree-query').innerText()) === "editorial",
    "the new root branch is selected and visible in the tree",
  );
  for (const before of beforeRootSearch.activeInvestigation.stages) {
    const now = afterRootSearch.activeInvestigation.stages.find((item) => item.id === before.id);
    assert(Boolean(now) && now.parentStageId === before.parentStageId && now.matchedDocumentCount === before.matchedDocumentCount, "searching from All documents removed nothing");
  }

  // Return to the old child node and recover from a narrow/global no-results search.
  await stageButton(oldLetter.id).click();
  headline = await waitForHeadline(page, "3 documents");
  assert(headline === "3 documents · 4 matches on 4 locations", "selecting the old nested node restores its saved results");
  await waitForTreeStepCount(page, 6);

  await page.locator("#query-input").fill("zzzznotfound");
  await page.getByRole("button", { name: /Find within these 3 documents/i }).click();
  await page.waitForSelector(".no-results", { timeout: 10000 });
  assert((await page.locator(".no-results h2").innerText()) === "No matches in these 3 documents", "narrow no-results state names the scope");
  await waitForTreeStepCount(page, 7);
  assert(await page.locator(".search-tree").isVisible(), "tree remains visible when a search node has zero matches");
  treeText = normalize(await page.locator(".search-tree").innerText());
  assert(treeText.includes("No matching documents") && treeText.includes("zzzznotfound"), "zero-match node stays visible as an empty branch");
  assert((await page.getByTestId("tree-document").count()) === 0, "zero-match node has no document leaves");
  await page.locator(".no-results").getByRole("button", { name: "Search entire library" }).click();
  await page.waitForFunction(() => document.querySelector(".no-results h2")?.textContent === "No matches in the entire library", null, { timeout: 10000 });
  await waitForTreeStepCount(page, 8);
  const afterFallback = await invoke(page, "bootstrap");
  const fallbackRoot = afterFallback.activeInvestigation.stages.find(
    (item) => item.id === afterFallback.activeInvestigation.activeStageId,
  );
  assert(
    Boolean(fallbackRoot) && fallbackRoot.parentStageId === null && fallbackRoot.query === "zzzznotfound",
    "Search entire library from no results adds a root branch which also reports no matches",
  );
  assert((await page.locator(".action-banner").count()) === 0, "adding branches shows no replacement notice");
  for (const before of beforeRootSearch.activeInvestigation.stages) {
    const now = afterFallback.activeInvestigation.stages.find((item) => item.id === before.id);
    assert(Boolean(now) && now.parentStageId === before.parentStageId, "no-results recovery kept every earlier branch");
  }

  await stageButton(oldLetter.id).click();
  headline = await waitForHeadline(page, "3 documents");
  await waitForTreeStepCount(page, 8);

  // Editing a parent keeps all descendants and node ids, recomputes the
  // descendants in order, leaves sibling branches untouched, and Undo restores.
  const preEdit = await invoke(page, "bootstrap");
  const preStages = preEdit.activeInvestigation.stages;
  assert(preEdit.activeInvestigation.activeStageId === oldLetter.id, "the old letter node is selected for editing");
  await page.getByRole("button", { name: "Edit this search", exact: true }).click();
  assert((await page.locator("#query-input").inputValue()) === "letter to the editor", "Edit this search loads the node's query");
  await page.locator("#query-input").fill("social media post");
  await page.getByRole("button", { name: "Update this search" }).click();
  headline = await waitForHeadline(page, "5 documents");
  assert(headline === "5 documents · 7 matches on 7 locations", "edited parent shows recomputed results in its original scope");
  await waitForTreeStepCount(page, 8);
  const editBanner = normalize(await page.locator(".action-banner").innerText());
  assert(editBanner.includes("Updated this search") && editBanner.includes("Undo"), "editing offers Undo without mentioning replaced steps");
  const afterEdit = await invoke(page, "bootstrap");
  const editedStages = afterEdit.activeInvestigation.stages;
  assert(editedStages.length === 8, "editing keeps all eight search nodes");
  for (const before of preStages) {
    const now = editedStages.find((item) => item.id === before.id);
    assert(Boolean(now) && now.parentStageId === before.parentStageId && now.position === before.position, `edit kept node id, parent, and position for “${before.query}”`);
  }
  const editedLetter = editedStages.find((item) => item.id === oldLetter.id);
  assert(editedLetter.query === "social media post" && editedLetter.matchedDocumentCount === 5, "edited parent recomputed to five documents");
  const editedInvit = editedStages.find((item) => item.id === oldInvit.id);
  const editedCommunity = editedStages.find((item) => item.id === oldCommunity.id);
  assert(editedInvit.scopeDocumentCount === 5, "child search was recomputed against the edited parent's updated matches");
  assert(editedCommunity.scopeDocumentCount === editedInvit.matchedDocumentCount, "grandchild was recomputed after its parent");
  for (const before of preStages) {
    if ([oldLetter.id, oldInvit.id, oldCommunity.id].includes(before.id)) continue;
    const now = editedStages.find((item) => item.id === before.id);
    assert(
      now.query === before.query && now.matchedDocumentCount === before.matchedDocumentCount && now.parentStageId === before.parentStageId,
      `sibling/other branch “${before.query}” was untouched by the edit`,
    );
  }
  await page.locator(".result-headline").click();
  await page.keyboard.press("Control+z");
  await page.waitForFunction(() => document.querySelector(".result-headline")?.textContent?.includes("3 documents"), null, { timeout: 10000 });
  await waitForTreeStepCount(page, 8);
  headline = normalize(await page.locator(".result-headline").innerText());
  assert(headline === "3 documents · 4 matches on 4 locations", "Undo restores the previous parent and results");
  const restored = await invoke(page, "bootstrap");
  for (const before of preStages) {
    const now = restored.activeInvestigation.stages.find((item) => item.id === before.id);
    assert(
      Boolean(now) && now.query === before.query && now.matchedDocumentCount === before.matchedDocumentCount && now.parentStageId === before.parentStageId,
      `Undo restored node “${before.query}” without affecting other branches`,
    );
  }
  assert(restored.activeInvestigation.stages.length === 8 && restored.activeInvestigation.undoAvailable === false, "Undo kept all nodes and consumed the edit snapshot");

  console.log("7. Runtime Rust copy/export commands (the OS save/folder pickers are interactive-only)");
  const state = await invoke(page, "bootstrap");
  const investigation = state.activeInvestigation;
  const stageId = investigation.activeStageId;
  assert(stageId === oldLetter.id, "the selected letter node is still the active search");
  const copyReport = await invoke(page, "copy_stage_documents", { stageId, destination: copyDest });
  assert(copyReport.copied.length === 3 && copyReport.copied.every((item) => item.verified), "runtime copy copies the 3 matched documents and verifies hashes");
  assert(fs.existsSync(path.join(copyDest, "northstar-engagement.pdf")), "copy preserves original filename and extension");
  const htmlReport = await invoke(page, "export_stage", { stageId, kind: "html", destination: path.join(exportDir, "report.html") });
  assert(fs.statSync(htmlReport.path).size > 5000, "runtime HTML report export writes a readable report");
  const occReport = await invoke(page, "export_stage", { stageId, kind: "occurrences_csv", destination: path.join(exportDir, "occurrences.csv") });
  assert(occReport.rows === 4, "runtime occurrences CSV has one row per occurrence at the selected search");
  const shortReport = await invoke(page, "export_stage", { stageId, kind: "shortlist_csv", destination: path.join(exportDir, "shortlist.csv") });
  assert(shortReport.rows === 3, "runtime shortlist CSV has one row per matched document");
  const citations = await invoke(page, "citations_for_stage", { stageId });
  assert(citations.includes("PDF p.3") && citations.includes("DOCX paragraph 3"), "runtime citations use format-aware locator labels");

  console.log("8. Start over, then restart/resume the saved search");
  const savedInvestigationId = restored.activeInvestigation.id;
  await page.getByRole("button", { name: "Start over" }).click();
  await page.waitForSelector(".library-home", { timeout: 8000 });
  assert((await page.locator(".sidebar").innerText()).includes("Campaign wording tree"), "Start over leaves the saved search available under its library in the sidebar");
  const reopened = await invoke(page, "bootstrap");
  assert(reopened.activeInvestigation === null, "Start over opens a fresh draft instead of mutating the saved tree");
  // Reopen the saved search so restart/resume preserves it as active.
  await invoke(page, "open_investigation", { investigationId: savedInvestigationId });
  await page.locator(".sidebar").getByRole("button", { name: /Campaign wording tree/ }).click();
  await waitForHeadline(page, "3 documents");
  await waitForTreeStepCount(page, 8);
  await stop(instance);

  instance = await launch(dataDir, nextPort++);
  page = instance.page;
  const resumed = await invoke(page, "bootstrap");
  assert(resumed.libraries.length === 1 && resumed.investigations.length === 1, "one library and one saved search persist");
  assert(resumed.activeInvestigation?.name === "Campaign wording tree", "renamed active search resumes on launch");
  assert(resumed.activeInvestigation?.stages.length === 8, "restored tree keeps all eight search nodes across restart");
  assert(resumed.activeInvestigation?.activeStageId === oldLetter.id, "selected node id survives restart");
  headline = await waitForHeadline(page, "3 documents");
  assert(headline === "3 documents · 4 matches on 4 locations", "resumed tree recomputes and shows its live results");
  await waitForTreeStepCount(page, 8);
  assert((await page.locator(".sidebar").innerText()).includes("Campaign wording tree"), "resumed search is listed in the sidebar");
  const resumedTreeText = normalize(await page.locator(".search-tree").innerText());
  assert(
    resumedTreeText.includes("letter to the editor") &&
      resumedTreeText.includes("invit*") &&
      resumedTreeText.includes("editorial") &&
      resumedTreeText.includes("zzzznotfound"),
    "resumed search rebuilds every root branch and descendant",
  );
  await page.locator("#query-input").focus();
  await page.keyboard.press("Control+k");
  assert(await page.locator("#query-input").evaluate((node) => document.activeElement === node), "Ctrl+K returns focus to search");
  await page.locator("#query-input").blur();
  await page.keyboard.press("Control+z");
  await sleep(350);
  await waitForTreeStepCount(page, 8);
  headline = normalize(await page.locator(".result-headline").innerText());
  assert(headline === "3 documents · 4 matches on 4 locations", "Ctrl+Z with no pending edit leaves the saved tree unchanged");
  await stop(instance);

  console.log("9. Cleared app data returns to the welcoming empty state");
  instance = await launch(freshDir, nextPort++);
  page = instance.page;
  const fresh = await invoke(page, "bootstrap");
  assert(fresh.libraries.length === 0 && fresh.investigations.length === 0, "fresh data directory has zero libraries/investigations");
  assert((await page.locator(".empty-card-heading h2").innerText()) === "Add your first sources", "cleared app data shows the empty state, not a sample library");
  await stop(instance);
  instance = null;

  console.log("10. Large result sets, reduced motion, long/non-Latin labels, and tree scroll preservation");
  const bulkCorpus = path.join(runRoot, "bulk-corpus");
  fs.mkdirSync(bulkCorpus, { recursive: true });
  const bulkCount = 3_000;
  for (let index = 0; index < bulkCount; index += 1) {
    const name = `record-${String(index).padStart(4, "0")}.txt`;
    fs.writeFileSync(
      path.join(bulkCorpus, name),
      `Shared evidence phrase in bulk record ${index}.\nSecond line for deterministic indexing.\n`,
      "utf8",
    );
  }
  const longName = "長い資料_証拠検索_検証レポート_2026年最終版_追加資料.txt";
  fs.writeFileSync(
    path.join(bulkCorpus, longName),
    "long-label-marker unique café evidence.\nShared evidence phrase appears here too.\n",
    "utf8",
  );
  instance = await launch(bulkDir, nextPort++);
  page = instance.page;
  await page.locator("#source-path").fill(`"${bulkCorpus}"`);
  await page.waitForSelector(".source-preview .preview-item", { timeout: 15000 });
  await page.getByRole("button", { name: "Add sources", exact: true }).click();
  await page.waitForSelector(".workspace-header", { timeout: 15000 });
  // Try to capture the live indexing card while the 3,001-file job runs.
  try {
    await page.waitForSelector('.index-card[data-phase="indexing"]', { timeout: 8000 });
    await sleep(180);
    await dismissToasts(page);
    await page.screenshot({ path: path.join(screenshotsDir, "13-index-progress.png") });
    console.log("  shot docs/screenshots/13-index-progress.png");
  } catch {
    console.log("  note  bulk indexing finished before a progress screenshot could be captured");
  }
  if (await page.locator(".index-card").count()) {
    const liveProgress = normalize(await page.locator(".index-card").innerText());
    assert(liveProgress.includes("of 3001 files checked"), "live index progress reports the real x of y files checked");
  }
  await page.waitForFunction(
    () => {
      const input = document.querySelector("#query-input");
      return Boolean(input && !input.disabled);
    },
    null,
    { timeout: 60000 },
  );
  await dismissIndexCard(page);
  await dismissToasts(page);

  await page.locator("#query-input").fill("long-label-marker");
  await page.locator(".search-submit").click();
  headline = await waitForHeadline(page, "1 document", 20000);
  assert(headline === "1 document · 1 match on 1 location", "long/non-Latin fixture searches as a single text document");
  const longDocButton = treeDocumentButton(page, longName);
  assert((await longDocButton.count()) === 1, "tree shows the long non-Latin document name");
  const longTitle = await longDocButton.getAttribute("title");
  assert(Boolean(longTitle && longTitle.includes(longName)), "truncated tree label keeps the full name available through its title");
  assert((await longDocButton.innerText()).includes(longName), "tree button text preserves the full non-Latin name for assistive tech");
  await capture(page, "14-long-nonlatin-label.png");
  await page.getByRole("button", { name: "Start over" }).click();
  await page.waitForSelector(".library-home", { timeout: 8000 });

  // Reduced motion: the new branch and result content must be immediately
  // usable with animation disabled, not held back by a transition.
  await page.emulateMedia({ reducedMotion: "reduce" });
  assert(await page.evaluate(() => window.matchMedia("(prefers-reduced-motion: reduce)").matches), "reduced-motion emulation is active");
  await page.locator("#query-input").fill("shared evidence phrase");
  await page.locator(".search-submit").click();
  await page.waitForSelector(".tree-step.is-new-step", { timeout: 20000 });
  const reducedMotionStyles = await page.evaluate(() => {
    const stepButton = document.querySelector(".tree-step.is-new-step > .tree-row .tree-step-button");
    const result = document.querySelector(".results-layer.is-revealing .results-shell");
    return {
      step: stepButton ? getComputedStyle(stepButton).animationName : null,
      result: result ? getComputedStyle(result).animationName : null,
    };
  });
  assert(reducedMotionStyles.step === "none" && reducedMotionStyles.result === "none", "reduced motion skips branch and result entrance animations");
  headline = await waitForHeadline(page, "3001 documents", 30000);
  assert(headline === "3001 documents · 3001 matches on 3001 locations", "large stage reports all 3,001 matching text documents");
  // bulkDir has a fresh WebView profile, so explicitly restore the existing
  // document presentation before exercising its large-list assertions.
  const largeViewToggle = page.getByRole("button", { name: "By document" });
  if ((await largeViewToggle.getAttribute("aria-pressed")) !== "true") {
    await largeViewToggle.click();
  }
  await page.waitForFunction(
    () =>
      document.querySelector(".results-toolbar-label")?.textContent?.includes("Matches by document") &&
      document.querySelectorAll('[data-testid="result-document"]').length > 0,
    null,
    { timeout: 10000 },
  );
  await waitForTreeStepCount(page, 1);
  const activeLargeStep = page.locator('[data-testid="tree-step"][aria-current="true"]');
  assert((await activeLargeStep.getAttribute("aria-expanded")) === "true", "large active stage expands as a stage node");
  const largeDocsRendered = await page.getByTestId("tree-document").count();
  assert(largeDocsRendered === 0, "large stage does not eagerly render one tree node per document");
  const largeBranch = page.getByRole("button", { name: /3001 matched documents/i });
  assert((await largeBranch.getAttribute("aria-expanded")) === "false", "large document branch defaults to collapsed");
  const resultGroupsAtOnce = await page.locator('[data-testid="result-document"]').count();
  assert(resultGroupsAtOnce > 0 && resultGroupsAtOnce < 60, "right pane virtualizes the large result set instead of rendering all 3,001 groups");
  await largeBranch.click();
  assert((await largeBranch.getAttribute("aria-expanded")) === "true", "large document branch can be expanded");
  assert((await page.getByTestId("tree-document").count()) === 24, "expanded large stage discloses exactly one bounded batch of 24 documents");
  assert(normalize(await page.locator(".tree-batch-note").innerText()) === "Showing 24 of 3001 documents", "large branch states exactly how many documents are currently shown");
  await page.getByRole("button", { name: "Show next 24 documents" }).click();
  assert((await page.getByTestId("tree-document").count()) === 48, "Show next 24 discloses the next bounded batch");
  assert(normalize(await page.locator(".tree-batch-note").innerText()) === "Showing 48 of 3001 documents", "batch note advances honestly with shown/total counts");
  await page.emulateMedia({ reducedMotion: "no-preference" });
  await waitForTreeSettle(page);
  await capture(page, "12-search-tree-large-stage.png");

  const treeScroll = page.locator(".search-tree-scroll");
  await treeScroll.evaluate((element) => {
    element.scrollTop = 320;
  });
  await sleep(150);
  const treeScrollBefore = await treeScroll.evaluate((element) => element.scrollTop);
  assert(treeScrollBefore > 0, "tree has an independent scroll position with a large expanded stage");
  const resultsScroll2 = page.locator(".results-scroll");
  await resultsScroll2.evaluate((element) => {
    element.scrollTop = 100;
  });
  await sleep(200);
  const resultScrollBefore = await resultsScroll2.evaluate((element) => element.scrollTop);
  assert(resultScrollBefore > 0, "large result list is scrollable before opening evidence");
  await resultsScroll2.evaluate((element) => {
    const target = element.querySelector(".location-header") ?? element.querySelector(".snippet-line");
    target?.click();
  });
  await page.waitForSelector(".result-pane .evidence-pane .evidence-text", { timeout: 10000 });
  const treeScrollDuringEvidence = await treeScroll.evaluate((element) => element.scrollTop);
  const resultScrollDuringEvidence = await resultsScroll2.evaluate((element) => element.scrollTop);
  assert(Math.abs(treeScrollDuringEvidence - treeScrollBefore) <= 1, "opening evidence preserves the tree scroll position");
  assert(
    Math.abs(resultScrollDuringEvidence - resultScrollBefore) <= 1,
    "opening evidence preserves the large result list scroll position",
  );
  await page.getByRole("button", { name: "Back to results" }).click();
  await page.waitForSelector(".evidence-pane", { state: "detached", timeout: 5000 });
  await sleep(250);
  const treeScrollAfter = await treeScroll.evaluate((element) => element.scrollTop);
  const resultScrollAfter = await resultsScroll2.evaluate((element) => element.scrollTop);
  assert(Math.abs(treeScrollAfter - treeScrollBefore) <= 1, "closing evidence preserves the tree scroll position");
  assert(
    Math.abs(resultScrollAfter - resultScrollDuringEvidence) <= 6 ||
      Math.abs(resultScrollAfter - resultScrollBefore) <= 6,
    "closing evidence restores approximate result scroll in the large result set",
  );
  await stop(instance);
  instance = null;

  console.log(JSON.stringify({
    ok: true,
    runRoot,
    screenshots: fs.readdirSync(screenshotsDir).filter((name) => name.endsWith(".png")).sort(),
    exported: fs.readdirSync(exportDir),
    copied: fs.readdirSync(copyDest),
  }, null, 2));
} catch (error) {
  exitCode = 1;
  console.error(error?.stack ?? error);
  if (instance) {
    try {
      await instance.page.screenshot({ path: path.join(runRoot, "failure.png") });
      console.error(`Failure screenshot: ${path.join(runRoot, "failure.png")}`);
      console.error((await instance.page.locator("body").innerText()).slice(0, 2400));
    } catch {
      // Ignore diagnostic failures.
    }
  }
} finally {
  if (instance) await stop(instance);
}
process.exit(exitCode);
