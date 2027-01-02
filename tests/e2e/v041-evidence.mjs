#!/usr/bin/env node
/**
 * ClueDocs v0.4.1 evidence harness.
 *
 * Modes:
 *   parity      Add two synthetic libraries to an isolated data dir (or reuse
 *               one), run the fixed search matrix, and write full ordered stage
 *               results to JSON for byte-for-byte before/after comparison.
 *   screenshots Capture comparable synthetic-data views at the requested sizes.
 *
 * Usage:
 *   node tests/e2e/v041-evidence.mjs parity --exe <exe> --pdfium <dll> --data-dir <dir> --out <json> [--reuse]
 *   node tests/e2e/v041-evidence.mjs screenshots --exe <exe> --pdfium <dll> --out-dir <dir> [--large-corpus <dir>]
 */
import { spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import process from "node:process";
import { fileURLToPath } from "node:url";
import { chromium } from "@playwright/test";

const here = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(here, "..", "..");
const harborlight = path.join(repoRoot, "fixtures", "synthetic-library", "Harborlight Research");
const defaultPdfium = path.join(repoRoot, "src-tauri", "resources", "pdfium", "pdfium.dll");

const args = process.argv.slice(2);
const mode = args[0];
if (!["parity", "screenshots", "ui-flow"].includes(mode)) {
  console.error("Usage: v041-evidence.mjs <parity|screenshots|ui-flow> --exe ... --pdfium ...");
  process.exit(2);
}
function option(name, fallback = null) {
  const index = args.indexOf(`--${name}`);
  if (index < 0) return fallback;
  return args[index + 1] ?? fallback;
}
function flag(name) {
  return args.includes(`--${name}`);
}
const exePath = path.resolve(option("exe", path.join(repoRoot, "target", "release", "cluedocs.exe")));
const pdfiumPath = path.resolve(option("pdfium", defaultPdfium));
if (!fs.existsSync(exePath)) throw new Error(`ClueDocs executable not found: ${exePath}`);
if (!fs.existsSync(pdfiumPath)) throw new Error(`PDFium not found: ${pdfiumPath}`);

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const normalize = (text) => (text ?? "").replace(/\s+/g, " ").trim();
let nextPort = 9460 + Math.floor(Math.random() * 180);

async function waitForCdp(port, timeoutMs = 30000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const response = await fetch(`http://127.0.0.1:${port}/json/list`);
      if (response.ok) {
        const pages = await response.json();
        if (
          pages.some(
            (page) => page.type === "page" && page.url.startsWith("http://tauri.localhost"),
          )
        ) {
          return;
        }
      }
    } catch {
      // WebView2 is still starting.
    }
    await sleep(200);
  }
  throw new Error(`WebView2 CDP did not become available on port ${port}`);
}

async function launch(dataDir, width = 1280, height = 720) {
  fs.mkdirSync(dataDir, { recursive: true });
  const port = nextPort++;
  const child = spawn(exePath, [], {
    cwd: repoRoot,
    env: {
      ...process.env,
      CLUEDOCS_DATA_DIR: dataDir,
      CLUEDOCS_PDFIUM_PATH: pdfiumPath,
      CLUEDOCS_INDEX_THREADS: "4",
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
      .find(
        (candidate) =>
          !candidate.isClosed() && candidate.url().startsWith("http://tauri.localhost"),
      );
    if (!page) {
      page = await context.waitForEvent("page", {
        predicate: (candidate) => candidate.url().startsWith("http://tauri.localhost"),
        timeout: 20000,
      });
    }
    await page.setViewportSize({ width, height });
    await page.waitForSelector("#root > *", { timeout: 30000 });
    await sleep(500);
    return { child, browser, page, port };
  } catch (error) {
    if (child.pid) {
      spawnSync("taskkill", ["/PID", String(child.pid), "/T", "/F"], {
        stdio: "ignore",
        windowsHide: true,
      });
    }
    throw error;
  }
}

async function stop(instance) {
  if (!instance) return;
  if (instance.child.pid) {
    spawnSync("taskkill", ["/PID", String(instance.child.pid), "/T", "/F"], {
      stdio: "ignore",
      windowsHide: true,
      timeout: 15000,
    });
  }
  await sleep(2500);
  try {
    await instance.browser.close();
  } catch {
    // Already disconnected.
  }
}

async function invoke(page, command, payload = {}) {
  return page.evaluate(
    ([cmd, args]) => window.__TAURI_INTERNALS__.invoke(cmd, args),
    [command, payload],
  );
}

async function waitForIndexIdle(page, timeoutMs = 120000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const status = await invoke(page, "get_index_status");
    if (!status.running) return;
    await sleep(150);
  }
  throw new Error("Timed out waiting for indexing to finish");
}

async function addAndIndex(page, libraryPath, libraryName) {
  const preview = await invoke(page, "preview_sources", {
    paths: [libraryPath],
    includeSubfolders: true,
    destinationLibraryId: null,
  });
  if (!preview.items?.[0]?.supportedCount) {
    throw new Error(`No supported documents found at ${libraryPath}`);
  }
  const added = await invoke(page, "add_sources", {
    libraryId: null,
    libraryName,
    paths: [libraryPath],
    includeSubfolders: true,
  });
  if (!added.library?.id) throw new Error("add_sources returned no library");
  if (added.needsIndexing) {
    const started = await invoke(page, "start_index", { libraryId: added.library.id });
    if (!started.started) throw new Error("start_index did not start");
    await waitForIndexIdle(page);
  }
  return added.library;
}

function writeSecondCorpus(directory) {
  fs.rmSync(directory, { recursive: true, force: true });
  fs.mkdirSync(path.join(directory, "shared"), { recursive: true });
  fs.mkdirSync(path.join(directory, "nested-a"), { recursive: true });
  fs.mkdirSync(path.join(directory, "nested-b"), { recursive: true });
  fs.copyFileSync(
    path.join(harborlight, "notes", "editorial-planning.docx"),
    path.join(directory, "shared", "editorial-planning.docx"),
  );
  fs.copyFileSync(
    path.join(harborlight, "briefings", "northstar-engagement.pdf"),
    path.join(directory, "shared", "northstar-engagement.pdf"),
  );
  fs.writeFileSync(
    path.join(directory, "nested-a", "brief.txt"),
    "Same-name sentinel alpha marks this brief. Shared overlap phrase appears here.\n",
    "utf8",
  );
  fs.writeFileSync(
    path.join(directory, "nested-b", "brief.txt"),
    "Same-name sentinel beta marks this other brief. Shared overlap phrase appears here.\n",
    "utf8",
  );
}

function makeLargeCorpus(directory, count = 2500) {
  if (fs.existsSync(directory) && fs.readdirSync(directory).length >= count) return;
  fs.rmSync(directory, { recursive: true, force: true });
  fs.mkdirSync(directory, { recursive: true });
  for (let index = 0; index < count; index += 1) {
    const id = String(index).padStart(5, "0");
    fs.writeFileSync(
      path.join(directory, `synthetic-${id}.txt`),
      `Synthetic document ${id} records a planning note for indexing throughput and feedback timing.\n`,
      "utf8",
    );
  }
}

function canonicalStage(stageResult) {
  const { stageId, investigationId, ...rest } = stageResult;
  return rest;
}

async function search(page, request) {
  const response = await invoke(page, "run_search", { request });
  return { request, result: canonicalStage(response.stageResult) };
}

async function runParity() {
  const dataDir = path.resolve(option("data-dir"));
  const outPath = path.resolve(option("out"));
  const reuse = flag("reuse");
  const workRoot = path.dirname(outPath);
  const secondCorpus = path.join(workRoot, "second-library");
  writeSecondCorpus(secondCorpus);
  fs.mkdirSync(path.dirname(outPath), { recursive: true });

  let instance = await launch(dataDir);
  let page = instance.page;
  try {
    let boot = await invoke(page, "bootstrap");
    if (!reuse || boot.libraries.length === 0) {
      if (boot.libraries.length === 0) {
        await addAndIndex(page, harborlight, "Harborlight Research");
        await addAndIndex(page, secondCorpus, "Overlap and Same Name");
      }
      boot = await invoke(page, "bootstrap");
    }
    if (boot.libraries.length !== 2) {
      throw new Error(`Expected 2 libraries, found ${boot.libraries.length}`);
    }
    const lib1 = boot.libraries.find((library) => library.name === "Harborlight Research");
    const lib2 = boot.libraries.find((library) => library.name === "Overlap and Same Name");
    if (!lib1 || !lib2) throw new Error("Expected library names were not found");

    await invoke(page, "activate_library", { libraryId: lib1.id });
    const stage1 = await invoke(page, "run_search", {
      request: {
        investigationId: null,
        ownerKind: "library",
        libraryId: lib1.id,
        query: "social media post",
        mode: "exact",
        matchCase: false,
        target: { type: "global" },
      },
    });
    const stage2 = await invoke(page, "run_search", {
      request: {
        investigationId: stage1.investigation.id,
        ownerKind: "library",
        libraryId: lib1.id,
        query: "letter to the editor",
        mode: "exact",
        matchCase: false,
        target: { type: "narrow", after_stage_id: stage1.activeStageId },
      },
    });
    const stage3 = await invoke(page, "run_search", {
      request: {
        investigationId: stage2.investigation.id,
        ownerKind: "library",
        libraryId: lib1.id,
        query: "invit*",
        mode: "prefix",
        matchCase: false,
        target: { type: "narrow", after_stage_id: stage2.activeStageId },
      },
    });

    await invoke(page, "activate_library", { libraryId: lib2.id });
    const sameNameLibrary = await invoke(page, "run_search", {
      request: {
        investigationId: null,
        ownerKind: "library",
        libraryId: lib2.id,
        query: "same-name sentinel",
        mode: "exact",
        matchCase: false,
        target: { type: "global" },
      },
    });

    await invoke(page, "activate_all_libraries");
    const combinedHarbor = await invoke(page, "run_search", {
      request: {
        investigationId: null,
        ownerKind: "all_libraries",
        libraryId: null,
        query: "social media post",
        mode: "exact",
        matchCase: false,
        target: { type: "global" },
      },
    });
    const combinedSameName = await invoke(page, "run_search", {
      request: {
        investigationId: null,
        ownerKind: "all_libraries",
        libraryId: null,
        query: "same-name sentinel",
        mode: "exact",
        matchCase: false,
        target: { type: "global" },
      },
    });

    const document = {
      schema: 1,
      appVersion: boot.appVersion,
      capturedAt: new Date().toISOString(),
      corpus: "Harborlight Research + Overlap and Same Name",
      cases: {
        harborlightStage1: {
          request: { query: "social media post", mode: "exact", matchCase: false, scope: "library" },
          result: canonicalStage(stage1.stageResult),
        },
        harborlightStage2Narrow: {
          request: {
            query: "letter to the editor",
            mode: "exact",
            matchCase: false,
            scope: "narrow after stage 1",
          },
          result: canonicalStage(stage2.stageResult),
        },
        harborlightStage3PrefixNarrow: {
          request: { query: "invit*", mode: "prefix", matchCase: false, scope: "narrow after stage 2" },
          result: canonicalStage(stage3.stageResult),
        },
        sameNameLibrary: {
          request: { query: "same-name sentinel", mode: "exact", matchCase: false, scope: "library" },
          result: canonicalStage(sameNameLibrary.stageResult),
        },
        allLibrariesHarborlightQuery: {
          request: { query: "social media post", mode: "exact", matchCase: false, scope: "all libraries" },
          result: canonicalStage(combinedHarbor.stageResult),
        },
        allLibrariesSameNameQuery: {
          request: { query: "same-name sentinel", mode: "exact", matchCase: false, scope: "all libraries" },
          result: canonicalStage(combinedSameName.stageResult),
        },
      },
    };
    fs.writeFileSync(outPath, `${JSON.stringify(document, null, 2)}\n`, "utf8");
    console.log(`Wrote parity evidence: ${outPath}`);
    for (const [name, item] of Object.entries(document.cases)) {
      const value = item.result;
      console.log(
        `${name}: ${value.matchedDocumentCount} documents, ${value.totalOccurrences} matches, ${value.matchedLocationCount} locations`,
      );
    }
  } finally {
    await stop(instance);
  }
}

async function capture(page, directory, name) {
  await sleep(300);
  const target = path.join(directory, name);
  await page.screenshot({ path: target });
  console.log(`captured ${path.relative(repoRoot, target)}`);
}

async function setSize(page, width, height) {
  await page.setViewportSize({ width, height });
  await sleep(300);
}

async function resetToLibraryHome(page) {
  const back = page.getByRole("button", { name: "Back to results" });
  if (await back.count()) await back.first().click().catch(() => undefined);
  await sleep(250);
}

async function runScreenshots() {
  const outDir = path.resolve(option("out-dir"));
  fs.mkdirSync(outDir, { recursive: true });
  const workRoot = path.resolve(option("work-dir", path.join(repoRoot, "target", "v041-evidence", "shots-data")));
  fs.mkdirSync(workRoot, { recursive: true });
  const dataDir = path.join(workRoot, "data", path.basename(outDir));
  fs.rmSync(dataDir, { recursive: true, force: true });
  fs.mkdirSync(dataDir, { recursive: true });
  const largeCorpus = path.resolve(
    option("large-corpus", path.join(repoRoot, "target", "v041-evidence", "large-corpus")),
  );
  makeLargeCorpus(largeCorpus);

  let instance = await launch(dataDir, 1280, 720);
  let page = instance.page;
  try {
    await capture(page, outDir, "01-empty-1280x720.png");

    // Seed Harborlight directly so the screenshot path is identical before and after.
    const added = await addAndIndex(page, harborlight, "Harborlight Research");
    await page.reload();
    await page.waitForSelector("#root > *", { timeout: 30000 });
    await page.waitForFunction(
      () => document.querySelector(".workspace-header")?.textContent?.includes("searchable"),
      null,
      { timeout: 30000 },
    );
    await sleep(700);
    // Dismiss any completion card/toasts without relying on labels changed by this release.
    for (const selector of [
      ".toast-close",
      ".toast button",
      'button[aria-label="Dismiss notification"]',
      'button[aria-label="Dismiss index status"]',
    ]) {
      const locator = page.locator(selector);
      for (let i = (await locator.count()) - 1; i >= 0; i -= 1) {
        if (await locator.nth(i).isVisible().catch(() => false)) {
          await locator.nth(i).click().catch(() => undefined);
        }
      }
    }
    await sleep(300);

    // Run the fixed first search through the real UI.
    await page.locator("#query-input").fill("social media post");
    await page.locator(".search-submit").click();
    await page.waitForFunction(
      () => document.querySelector(".result-headline")?.textContent?.includes("5 documents"),
      null,
      { timeout: 15000 },
    );
    await sleep(700);
    await setSize(page, 1280, 720);
    await capture(page, outDir, "02-results-1280x720.png");
    await setSize(page, 1440, 900);
    await capture(page, outDir, "03-results-1440x900.png");
    await setSize(page, 1920, 1080);
    await capture(page, outDir, "04-results-1920x1080.png");

    // Show the evidence pane through the first available result hit.
    await setSize(page, 1280, 720);
    const excerptSource = page.locator('[data-testid="result-excerpt-source"]').first();
    if (await excerptSource.count()) {
      await excerptSource.click();
    } else {
      const documentRow = page.locator('[data-testid="result-document"]').first();
      if (await documentRow.count()) await documentRow.click();
      await sleep(250);
      const firstHit = page.locator(".location-header").first();
      if (await firstHit.count()) await firstHit.click();
    }
    await page.waitForSelector(".evidence-pane", { timeout: 10000 });
    await sleep(700);
    await capture(page, outDir, "05-evidence-1280x720.png");
    await resetToLibraryHome(page);

    // Add-files dialog with a previous preview exists. The large path drives the
    // checking-feedback screenshot; no commit is performed in this dialog.
    const addButton = page
      .locator(".workspace-header button")
      .filter({ hasText: /Add (sources|files or folders)/ })
      .first();
    if (await addButton.count()) await addButton.click();
    else await page.locator(".workspace-header button").last().click();
    await page.waitForSelector('[role="dialog"]', { timeout: 10000 });
    await sleep(400);
    await capture(page, outDir, "06-add-dialog-1280x720.png");
    const pathField = page.locator('[role="dialog"] #source-path').first();
    await pathField.fill(largeCorpus);
    await sleep(120);
    await capture(page, outDir, "07-checking-1280x720.png");
    // Let the preview resolve, then close without committing.
    await sleep(4000);
    const closeButton = page.getByRole("button", { name: "Close dialog" });
    if (await closeButton.count()) await closeButton.first().click().catch(() => undefined);
    await sleep(500);

    // Create a second library and pause its index so the progress card remains
    // visible for comparable layout inspection (the card is not terminal-dismissed).
    const largeLibrary = await invoke(page, "add_sources", {
      libraryId: null,
      libraryName: "Large Synthetic Archive",
      paths: [largeCorpus],
      includeSubfolders: true,
    });
    await invoke(page, "start_index", { libraryId: largeLibrary.library.id }).catch(() => undefined);
    await sleep(350);
    await invoke(page, "pause_index", { paused: true }).catch(() => undefined);
    await sleep(500);
    await page.reload();
    await page.waitForSelector("#root > *", { timeout: 30000 });
    await sleep(1000);
    // Open the newly created library if bootstrap did not already activate it.
    const largeRow = page.locator(".sidebar-item.library-item").filter({ hasText: "Large Synthetic Archive" });
    if (await largeRow.count()) {
      const selected = await largeRow.first().evaluate((element) =>
        element.classList.contains("is-selected"),
      );
      if (!selected) await largeRow.first().click();
    }
    await page.waitForSelector(".index-card", { timeout: 15000 });
    await sleep(500);
    await setSize(page, 1920, 1080);
    await capture(page, outDir, "08-indexing-card-1920x1080.png");
    await setSize(page, 1280, 720);
    await capture(page, outDir, "09-indexing-card-1280x720.png");
    await invoke(page, "cancel_index").catch(() => undefined);
    console.log(`Screenshots complete for library ${added.id}`);
  } finally {
    await stop(instance);
  }
}

async function runUiFlow() {
  const workRoot = path.resolve(option("work-dir", path.join(repoRoot, "target", "v041-evidence", "ui-flow")));
  const dataDir = path.join(workRoot, "data");
  const outPath = path.resolve(option("out", path.join(repoRoot, "docs", "evidence", "v0.4.1", "ui-flow.json")));
  fs.rmSync(dataDir, { recursive: true, force: true });
  fs.mkdirSync(dataDir, { recursive: true });
  fs.mkdirSync(path.dirname(outPath), { recursive: true });
  const checks = {};
  const record = (name, value) => {
    checks[name] = value;
    if (!value) throw new Error(`UI flow check failed: ${name}`);
  };
  let instance = await launch(dataDir, 1280, 720);
  const page = instance.page;
  try {
    await addAndIndex(page, harborlight, "Harborlight Research");
    await page.reload();
    await page.waitForSelector("#root > *", { timeout: 30000 });
    await page.waitForFunction(
      () => document.querySelector(".workspace-header")?.textContent?.includes("searchable"),
      null,
      { timeout: 30000 },
    );
    await sleep(500);

    record(
      "sidebarFirstActionNewLibrary",
      normalize(await page.locator(".sidebar-actions .sidebar-action").nth(0).innerText()) ===
        "New library",
    );
    record(
      "sidebarSecondActionNewSearch",
      normalize(await page.locator(".sidebar-actions .sidebar-action").nth(1).innerText()) ===
        "New search",
    );
    record(
      "sidebarHasOneNewLibraryAction",
      (await page.getByRole("button", { name: "New library", exact: true }).count()) === 1,
    );
    record(
      "headerAddLabel",
      normalize(
        await page.locator(".workspace-header .workspace-actions button").first().innerText(),
      ) === "Add files or folders",
    );

    await page.locator("#query-input").fill("social media post");
    await page.locator(".search-submit").click();
    await page.waitForFunction(
      () => document.querySelector(".result-headline")?.textContent?.includes("5 documents"),
      null,
      { timeout: 15000 },
    );
    await sleep(500);
    const byDocument = page.getByRole("button", { name: "By document" });
    record("byDocumentIsDefault", (await byDocument.getAttribute("aria-pressed")) === "true");
    const docs = page.locator('[data-testid="result-document"]');
    record("fiveCollapsedDocuments", (await docs.count()) === 5);
    record(
      "noAutoExpansion",
      (await docs.evaluateAll((rows) => rows.every((row) => row.getAttribute("aria-expanded") === "false"))) &&
        (await page.locator('[data-testid="result-location"]').count()) === 0,
    );
    await docs.first().focus();
    await page.keyboard.press("Enter");
    await page.waitForSelector('[data-testid="result-location"]', { timeout: 5000 });
    const locationsAfterEnter = await page.locator('[data-testid="result-location"]').count();
    record("enterExpandsMatchingLocations", locationsAfterEnter >= 1);
    record(
      "firstRowExpanded",
      (await docs.first().getAttribute("aria-expanded")) === "true",
    );
    const firstSnippet = page.locator(".snippet-line").first();
    await firstSnippet.focus();
    await page.keyboard.press("Space");
    await page.waitForSelector(".evidence-pane", { timeout: 10000 });
    record("spaceOpensEvidence", true);
    record(
      "evidenceToolbarLabels",
      (await page.locator(".evidence-actions").innerText()).includes("Open original") &&
        (await page.getByRole("button", { name: "Show in folder" }).count()) === 1,
    );
    await page.keyboard.press("Escape");
    await page.waitForSelector(".evidence-pane", { state: "detached", timeout: 5000 });
    record(
      "escapePreservesExpansion",
      (await docs.first().getAttribute("aria-expanded")) === "true" &&
        (await page.locator('[data-testid="result-location"]').count()) === locationsAfterEnter,
    );
    await page.getByRole("button", { name: "Grouped excerpts" }).click();
    await page.waitForSelector('[data-testid="result-excerpt-file"]', { timeout: 5000 });
    record(
      "groupedFoldsSingleFileExcerpts",
      (await page.locator('[data-testid="result-excerpt-file"]').count()) === 5 &&
        (await page.locator('[data-testid="result-excerpt"]').count()) === 0,
    );
    const firstGroupedFile = page.locator('[data-testid="result-excerpt-file"]').first();
    await firstGroupedFile.focus();
    await page.keyboard.press("Enter");
    await page.waitForSelector('[data-testid="result-excerpt"]', { timeout: 5000 });
    record(
      "enterExpandsFoldedExcerpts",
      (await firstGroupedFile.getAttribute("aria-expanded")) === "true" &&
        (await page.locator('[data-testid="result-excerpt"]').count()) >= 1,
    );

    await page.getByRole("button", { name: "Add files or folders" }).first().click();
    await page.waitForSelector('[role="dialog"]', { timeout: 5000 });
    const addDialog = page.locator('[role="dialog"]');
    record(
      "addDialogCopy",
      normalize(await addDialog.locator("#modal-title").innerText()) === "Add files or folders" &&
        (await addDialog.getByRole("radio", { name: "Add to Harborlight Research" }).isChecked()) &&
        (await addDialog.getByRole("radio", { name: "Create a new library" }).count()) === 1,
    );
    await addDialog.getByRole("button", { name: "Close dialog" }).click();
    await page.waitForSelector('[role="dialog"]', { state: "detached", timeout: 5000 });

    await page.getByRole("button", { name: "New library" }).click();
    await page.waitForSelector('[role="dialog"]', { timeout: 5000 });
    const newDialog = page.locator('[role="dialog"]');
    record(
      "newLibraryDialogDefaultsToCreate",
      normalize(await newDialog.locator("#modal-title").innerText()) === "New library" &&
        (await newDialog.getByRole("radio", { name: "Create a new library" }).isChecked()),
    );
    await newDialog.getByRole("button", { name: "Close dialog" }).click();
    await page.waitForSelector('[role="dialog"]', { state: "detached", timeout: 5000 });

    const summary = {
      capturedAt: new Date().toISOString(),
      appVersion: (await invoke(page, "bootstrap")).appVersion,
      checks,
      passed: Object.values(checks).every(Boolean),
    };
    fs.writeFileSync(outPath, `${JSON.stringify(summary, null, 2)}\n`, "utf8");
    console.log(`Wrote UI flow evidence: ${outPath}`);
    for (const [name, value] of Object.entries(checks)) console.log(`${value ? "ok  " : "FAIL"} ${name}`);
  } finally {
    await stop(instance);
  }
}

if (mode === "parity") await runParity();
else if (mode === "screenshots") await runScreenshots();
else await runUiFlow();
