#!/usr/bin/env node
/**
 * ClueDocs desktop end-to-end verification against the real Tauri/WebView2 app.
 *
 * Usage:
 *   node tests/e2e/run-e2e.mjs <path-to-cluedocs.exe> [path-to-pdfium.dll]
 *
 * Uses a fresh isolated CLUEDOCS_DATA_DIR every run. Native Windows file/folder
 * pickers are not automated here (they need interactive OS approval); typed
 * path entry, real indexing, narrowing, undo, no-results, rename, preview,
 * runtime copy/export commands, restart/resume, and fresh-data reset are.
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
const exePath = path.resolve(process.argv[2] ?? path.join(repoRoot, "target", "debug", "cluedocs.exe"));
const pdfiumPath = path.resolve(
  process.argv[3] ?? path.join(repoRoot, "src-tauri", "resources", "pdfium", "pdfium.dll"),
);
const corpus = path.join(repoRoot, "fixtures", "synthetic-library", "Harborlight Research");
if (!fs.existsSync(exePath)) throw new Error(`ClueDocs executable not found: ${exePath}`);
if (!fs.existsSync(corpus)) throw new Error(`Synthetic fixtures not found: ${corpus}`);

function assert(condition, message) {
  if (!condition) throw new Error(`ASSERTION FAILED: ${message}`);
  console.log(`  ok  ${message}`);
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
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
  return (await page.locator(".result-headline").innerText()).trim();
}

async function activeStageDocumentNames(page) {
  const state = await invoke(page, "bootstrap");
  const stageId = state.activeInvestigation.activeStageId;
  const view = await invoke(page, "get_stage_view", { stageId });
  return view.stageResult.groups.map((group) => group.document.displayName);
}

const runRoot = fs.mkdtempSync(path.join(os.tmpdir(), "cluedocs-e2e-"));
const dataDir = path.join(runRoot, "data");
const freshDir = path.join(runRoot, "fresh-data");
const copyDest = path.join(runRoot, "copied");
const exportDir = path.join(runRoot, "exports");
fs.mkdirSync(dataDir, { recursive: true });
fs.mkdirSync(freshDir, { recursive: true });
fs.mkdirSync(copyDest, { recursive: true });
fs.mkdirSync(exportDir, { recursive: true });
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

  console.log("2. Add a folder by typed path, index, and search");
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
  const dismiss = page.getByRole("button", { name: "Dismiss index status" });
  if (await dismiss.count()) await dismiss.click();

  await page.locator("#query-input").fill("social media post");
  await page.locator(".search-submit").click();
  let headline = await waitForHeadline(page, "5 documents");
  assert(headline === "5 documents · 7 matches on 7 locations", "stage 1 headline is 5 documents / 7 matches / 7 locations");
  let trail = (await page.locator(".trail").innerText()).replace(/\s+/g, " ");
  assert(trail.includes("All 9") && trail.includes("social media post 5 docs"), "trail begins All 9 → social media post · 5 docs");
  const stage1Docs = await activeStageDocumentNames(page);
  assert(stage1Docs.length === 5 && !stage1Docs.includes("mailbox-summary.txt"), "exact singular phrase excludes plural/hyphenated decoys");

  await page.locator("#query-input").fill("letter to the editor");
  await page.getByRole("button", { name: /Find within these 5 documents/i }).click();
  headline = await waitForHeadline(page, "3 documents");
  assert(headline === "3 documents · 4 matches on 4 locations", "stage 2 searches within the 5 documents and reports 3 / 4 / 4");
  assert(!(await activeStageDocumentNames(page)).includes("media-notes.pdf"), "an excluded decoy is never re-included");

  await page.getByRole("radio", { name: "Word family" }).click();
  const helper = await page.locator("#composer-helper").innerText();
  assert(helper.includes("Matches words starting with invit"), "word family helper names the prefix plainly");
  await page.locator("#query-input").fill("invit*");
  await page.getByRole("button", { name: /Find within these 3 documents/i }).click();
  headline = await waitForHeadline(page, "2 documents");
  assert(headline === "2 documents · 8 matches on 5 locations", "stage 3 returns 2 documents / 8 matches / 5 locations");
  trail = (await page.locator(".trail").innerText()).replace(/\s+/g, " ");
  assert(trail.includes("letter to the editor 3 docs") && trail.includes("invit* 2 docs"), "trail preserves every stage and count");
  const stage3Docs = await activeStageDocumentNames(page);
  assert(stage3Docs.includes("northstar-engagement.pdf") && stage3Docs.includes("editorial-planning.docx"), "stage 3 narrowed to the PDF and DOCX only");

  console.log("3. Preview, locators, undo, restore, and rename");
  await page.locator('[data-testid=result-location][data-locator-label="PDF p.2"] .location-header').click();
  await page.waitForSelector(".evidence-pane .evidence-text", { timeout: 10000 });
  const evidence = await page.locator(".evidence-pane").innerText();
  assert(evidence.includes("PDF p.2") && evidence.includes("Open PDF p.2"), "evidence pane uses physical PDF page locator and PDF-page action");
  assert((await page.locator(".evidence-text mark").allInnerTexts()).some((text) => text.toLowerCase() === "invite"), "evidence pane highlights the matched wording");
  assert(evidence.includes("Words starting with “invit”"), "evidence explains why the passage matched");
  await page.getByRole("button", { name: "Close evidence preview" }).click();

  await page.getByRole("button", { name: /Undo narrowing/i }).click();
  headline = await waitForHeadline(page, "3 documents");
  assert(headline === "3 documents · 4 matches on 4 locations", "Undo narrowing restores the previous candidate set");
  trail = (await page.locator(".trail").innerText()).replace(/\s+/g, " ");
  assert(trail.includes("letter to the editor 3 docs") && !trail.includes("invit*"), "undo removes the most recent step from the trail");
  assert((await page.getByRole("button", { name: /Undo narrowing/i }).isEnabled()) === true, "undo is still available for the earlier narrowing");

  await page.getByRole("button", { name: "Rename investigation" }).click();
  await page.locator("#rename-input").fill("Campaign wording trail");
  await page.getByRole("button", { name: "Save name" }).click();
  await page.waitForFunction(() => document.querySelector(".investigation-name-wrap h1")?.textContent === "Campaign wording trail");
  assert((await page.locator(".investigation-name-wrap h1").innerText()) === "Campaign wording trail", "investigation rename is reflected immediately");
  assert((await page.locator(".sidebar").innerText()).includes("Campaign wording trail"), "renamed investigation appears in the sidebar");

  console.log("4. No-results state and one-click global fallback");
  await page.locator("#query-input").fill("zzzznotfound");
  await page.getByRole("button", { name: /Find within these 3 documents/i }).click();
  await page.waitForSelector(".no-results", { timeout: 10000 });
  assert((await page.locator(".no-results h2").innerText()) === "No matches in these 3 documents", "narrow no-results state names the scope");
  await page.locator(".no-results").getByRole("button", { name: "Search entire library" }).click();
  await page.waitForFunction(() => document.querySelector(".no-results h2")?.textContent === "No matches in the entire library", null, { timeout: 10000 });
  assert((await page.locator(".no-results h2").innerText()) === "No matches in the entire library", "one-click fallback reports the global no-results scope");
  const replaceBanner = await page.locator(".action-banner").innerText();
  assert(replaceBanner.includes("replaced") && replaceBanner.includes("Undo"), "global replacement gives an explicit Undo banner");
  await page.locator(".action-banner").getByRole("button", { name: "Undo", exact: true }).click();
  await page.waitForFunction(() => document.querySelector(".no-results h2")?.textContent === "No matches in these 3 documents", null, { timeout: 10000 });
  assert((await page.locator(".trail-step").count()) === 3, "Undo restores the full trail including the no-results step");
  await page.getByRole("button", { name: /Undo narrowing/i }).click();
  headline = await waitForHeadline(page, "3 documents");
  assert(headline === "3 documents · 4 matches on 4 locations", "Undo after global replacement restores the saved narrowed trail");
  await page.getByRole("button", { name: /Undo narrowing/i }).waitFor({ state: "visible" });
  assert((await page.locator(".trail-step").count()) === 2, "a second undo removes the no-results step");

  console.log("5. Runtime Rust copy/export commands (the OS save/folder pickers are interactive-only)");
  const state = await invoke(page, "bootstrap");
  const investigation = state.activeInvestigation;
  const stageId = investigation.stages[investigation.stages.length - 1].id;
  const copyReport = await invoke(page, "copy_stage_documents", { stageId, destination: copyDest });
  assert(copyReport.copied.length === 3 && copyReport.copied.every((item) => item.verified), "runtime copy copies the 3 matched documents and verifies hashes");
  assert(fs.existsSync(path.join(copyDest, "northstar-engagement.pdf")), "copy preserves original filename and extension");
  const htmlReport = await invoke(page, "export_stage", { stageId, kind: "html", destination: path.join(exportDir, "report.html") });
  assert(fs.statSync(htmlReport.path).size > 5000, "runtime HTML report export writes a readable report");
  const occReport = await invoke(page, "export_stage", { stageId, kind: "occurrences_csv", destination: path.join(exportDir, "occurrences.csv") });
  assert(occReport.rows === 4, "runtime occurrences CSV has one row per occurrence at the selected step");
  const shortReport = await invoke(page, "export_stage", { stageId, kind: "shortlist_csv", destination: path.join(exportDir, "shortlist.csv") });
  assert(shortReport.rows === 3, "runtime shortlist CSV has one row per matched document");
  const citations = await invoke(page, "citations_for_stage", { stageId });
  assert(citations.includes("PDF p.3") && citations.includes("DOCX paragraph 3"), "runtime citations use format-aware locator labels");

  console.log("6. Restart/resume preserves the user-created library and investigation");
  await stop(instance);
  instance = await launch(dataDir, nextPort++);
  page = instance.page;
  const resumed = await invoke(page, "bootstrap");
  assert(resumed.libraries.length === 1 && resumed.investigations.length === 1, "one library and one saved investigation persist");
  assert(resumed.activeInvestigation?.name === "Campaign wording trail", "renamed active investigation resumes on launch");
  assert(resumed.activeInvestigation?.stages.length === 2, "restored trail keeps the two steps left after Undo");
  headline = await waitForHeadline(page, "3 documents");
  assert(headline === "3 documents · 4 matches on 4 locations", "resumed trail recomputes and shows its live results");
  assert((await page.locator(".sidebar").innerText()).includes("Campaign wording trail"), "resumed investigation is listed in the sidebar");
  await page.locator("#query-input").focus();
  await page.keyboard.press("Control+k");
  assert(await page.locator("#query-input").evaluate((node) => document.activeElement === node), "Ctrl+K returns focus to search");
  await page.locator("#query-input").blur();
  await page.keyboard.press("Control+z");
  await page.waitForFunction(() => document.querySelectorAll(".trail-step").length === 1, null, { timeout: 8000 });
  assert((await page.locator(".trail-step").count()) === 1, "Ctrl+Z with non-editable focus undoes the last narrowing");
  await stop(instance);

  console.log("7. Cleared app data returns to the welcoming empty state");
  instance = await launch(freshDir, nextPort++);
  page = instance.page;
  const fresh = await invoke(page, "bootstrap");
  assert(fresh.libraries.length === 0 && fresh.investigations.length === 0, "fresh data directory has zero libraries/investigations");
  assert((await page.locator(".empty-card-heading h2").innerText()) === "Add your first sources", "cleared app data shows the empty state, not a sample library");
  await stop(instance);
  instance = null;
  console.log(JSON.stringify({ ok: true, runRoot, exported: fs.readdirSync(exportDir), copied: fs.readdirSync(copyDest) }, null, 2));
} catch (error) {
  exitCode = 1;
  console.error(error?.stack ?? error);
  if (instance) {
    try {
      await instance.page.screenshot({ path: path.join(runRoot, "failure.png") });
      console.error(`Failure screenshot: ${path.join(runRoot, "failure.png")}`);
      console.error((await instance.page.locator("body").innerText()).slice(0, 1800));
    } catch {
      // Ignore diagnostic failures.
    }
  }
} finally {
  if (instance) await stop(instance);
}
process.exit(exitCode);
