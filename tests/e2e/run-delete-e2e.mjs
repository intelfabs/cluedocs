#!/usr/bin/env node
/**
 * Real Tauri/WebView2 end-to-end verification for scoped context menus,
 * branch subtree deletion, deterministic fallback views, and saved-search
 * deletion. Uses an isolated CLUEDOCS_DATA_DIR and a temporary synthetic corpus.
 *
 * Usage:
 *   node tests/e2e/run-delete-e2e.mjs [path-to-cluedocs.exe] [path-to-pdfium.dll]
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

const runRoot = fs.mkdtempSync(path.join(os.tmpdir(), "cluedocs-delete-e2e-"));
const dataDir = path.join(runRoot, "data");
const corpus = path.join(runRoot, "Branch Lab");
const screenshotsDir = path.join(runRoot, "screenshots");
for (const directory of [dataDir, corpus, screenshotsDir]) fs.mkdirSync(directory, { recursive: true });

fs.writeFileSync(
  path.join(corpus, "01-brief.txt"),
  "Report on the speech. The editor prepared the script. Add margin notes, appendix material, closing remarks, and extra context for the final review.\n",
  "utf8",
);
fs.writeFileSync(
  path.join(corpus, "02-notes.txt"),
  "Report notes: speech outline. The editor added margin notes and appendix material for review.\n",
  "utf8",
);
fs.writeFileSync(
  path.join(corpus, "03-summary.txt"),
  "Report summary with appendix and closing remarks.\n",
  "utf8",
);
fs.writeFileSync(
  path.join(corpus, "04-closing.txt"),
  "Closing remarks for the report and extra context.\n",
  "utf8",
);

function assert(condition, message) {
  if (!condition) throw new Error(`ASSERTION FAILED: ${message}`);
  console.log(`  ok  ${message}`);
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const normalize = (text) => (text ?? "").replace(/\s+/g, " ").trim();
const escapeRegex = (value) => value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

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

async function invoke(page, command, args = {}) {
  return page.evaluate(
    ([cmd, payload]) => window.__TAURI_INTERNALS__.invoke(cmd, payload),
    [command, args],
  );
}

async function backendState(page) {
  const state = await invoke(page, "bootstrap");
  const inv = state.activeInvestigation;
  let view = null;
  if (inv?.activeStageId) view = await invoke(page, "get_stage_view", { stageId: inv.activeStageId });
  return { state, inv, view };
}

async function dismissToasts(page) {
  const buttons = page.locator('button[aria-label="Dismiss notification"]');
  const count = await buttons.count();
  for (let index = count - 1; index >= 0; index -= 1) {
    const button = buttons.nth(index);
    if (await button.isVisible().catch(() => false)) await button.click().catch(() => undefined);
  }
}

async function dismissIndexCard(page) {
  const dismiss = page.getByRole("button", { name: "Dismiss index status" });
  if (await dismiss.count()) {
    await dismiss.first().click().catch(() => undefined);
    await page.waitForSelector(".index-card", { state: "detached", timeout: 3000 }).catch(() => undefined);
  }
}

async function waitForTreeSettle(page) {
  await page
    .waitForFunction(
      () => !document.querySelector(".tree-step.is-new-step, .results-layer.is-revealing"),
      null,
      { timeout: 3500 },
    )
    .catch(() => undefined);
  await sleep(100);
}

async function waitForToast(page, fragment, timeout = 10000) {
  await page.waitForFunction(
    (text) => Array.from(document.querySelectorAll(".toast")).some((toast) => toast.textContent?.includes(text)),
    fragment,
    { timeout },
  );
  const toasts = await page.locator(".toast").allInnerTexts();
  return toasts.find((toast) => toast.includes(fragment)) ?? "";
}

function treeStep(page, query) {
  return page
    .getByTestId("tree-step")
    .filter({ has: page.locator(".tree-query", { hasText: new RegExp(`^${escapeRegex(query)}$`) }) });
}

function sidebarSavedSearch(page, query) {
  return page
    .locator(".sidebar .investigation-item")
    .filter({ has: page.locator(".sidebar-item-title", { hasText: new RegExp(`^${escapeRegex(query)} ·`) }) });
}

async function stageQueries(page) {
  return page.evaluate(() =>
    Array.from(document.querySelectorAll('[data-testid="tree-step"] .tree-query')).map(
      (node) => node.textContent?.trim() ?? "",
    ),
  );
}

async function waitForActive(page, query) {
  await page.waitForFunction(
    (expected) => {
      const active = document.querySelector(
        '[data-testid="tree-step"][aria-current="true"] .tree-query',
      );
      const shown = document.querySelector(".stage-query");
      return (
        active?.textContent?.trim() === expected &&
        shown?.textContent?.trim() === expected &&
        !document.querySelector(".result-loading")
      );
    },
    query,
    { timeout: 12000 },
  );
  await waitForTreeSettle(page);
}

async function runSearch(page, query) {
  await page.locator("#query-input").fill(query);
  await page.locator(".search-submit").click();
  await waitForActive(page, query);
}

async function selectBranch(page, query) {
  const button = treeStep(page, query);
  if ((await button.getAttribute("aria-current")) !== "true") {
    await button.click();
  }
  await waitForActive(page, query);
}

async function installPageProbes(page) {
  await page.evaluate(() => {
    window.__lastCtx = null;
    window.addEventListener(
      "contextmenu",
      (event) => {
        const target = event.target instanceof Element ? event.target : null;
        window.__lastCtx = {
          defaultPrevented: event.defaultPrevented,
          tag: target?.tagName ?? null,
          id: target?.id ?? null,
          type: target?.getAttribute?.("type") ?? null,
          className: typeof target?.className === "string" ? target.className : null,
        };
      },
      false,
    );
    window.__deleteWatch = { active: false, homeSeen: false, loadingSeen: false };
    const sample = () => {
      if (!window.__deleteWatch.active) return;
      if (document.querySelector(".library-home")) window.__deleteWatch.homeSeen = true;
      if (document.querySelector(".result-loading")) window.__deleteWatch.loadingSeen = true;
    };
    new MutationObserver(sample).observe(document.body, { childList: true, subtree: true });
    window.__startDeleteWatch = () => {
      window.__deleteWatch.active = true;
      window.__deleteWatch.homeSeen = Boolean(document.querySelector(".library-home"));
      window.__deleteWatch.loadingSeen = Boolean(document.querySelector(".result-loading"));
    };
    window.__stopDeleteWatch = () => {
      window.__deleteWatch.active = false;
      return { ...window.__deleteWatch };
    };
  });
}

async function startDeleteWatch(page) {
  await page.evaluate(() => window.__startDeleteWatch());
}

async function stopDeleteWatch(page) {
  return page.evaluate(() => window.__stopDeleteWatch());
}

async function lastContext(page) {
  await sleep(90);
  return page.evaluate(() => window.__lastCtx);
}

async function assertNoContextMenu(page, label) {
  assert((await page.locator(".context-menu").count()) === 0, `${label}: no app context menu is shown`);
}

async function openBranchMenu(page, query) {
  await treeStep(page, query).click({ button: "right" });
  const menu = page.getByRole("menu", { name: "Branch actions" });
  await menu.waitFor({ state: "visible", timeout: 5000 });
  assert((await page.locator(".context-menu").count()) === 1, `right-click ${query} opens one app menu`);
  assert((await menu.getByRole("menuitem").count()) === 1, `branch menu has exactly one command`);
  assert(normalize(await menu.innerText()).includes("Delete branch…"), `branch menu says Delete branch…`);
  return menu;
}

async function openSavedSearchMenu(page, query) {
  await sidebarSavedSearch(page, query).click({ button: "right" });
  const menu = page.getByRole("menu", { name: "Saved search actions" });
  await menu.waitFor({ state: "visible", timeout: 5000 });
  assert((await page.locator(".context-menu").count()) === 1, `right-click saved search ${query} opens one app menu`);
  assert((await menu.getByRole("menuitem").count()) === 1, `saved-search menu has exactly one command`);
  assert(
    normalize(await menu.innerText()).includes("Delete saved search…"),
    `saved-search menu says Delete saved search…`,
  );
  return menu;
}

async function confirmDialog(page, label) {
  const dialog = page.getByRole("dialog");
  await dialog.getByRole("button", { name: label, exact: true }).click();
  await dialog.waitFor({ state: "detached", timeout: 15000 });
}

async function menuRect(page) {
  return page.locator(".context-menu").evaluate((node) => {
    const rect = node.getBoundingClientRect();
    const top = document.elementFromPoint(rect.left + rect.width / 2, rect.top + rect.height / 2);
    return {
      left: rect.left,
      top: rect.top,
      right: rect.right,
      bottom: rect.bottom,
      width: rect.width,
      height: rect.height,
      viewportWidth: window.innerWidth,
      viewportHeight: window.innerHeight,
      position: getComputedStyle(node).position,
      topIsMenu: Boolean(top?.closest(".context-menu")),
    };
  });
}

function assertMenuInsideViewport(rect, label) {
  assert(rect.position === "fixed", `${label}: menu uses fixed positioning`);
  assert(rect.left >= 7.5 && rect.top >= 7.5, `${label}: menu stays inside the left/top viewport gutter`);
  assert(rect.right <= rect.viewportWidth - 7.5 + 0.5, `${label}: menu stays inside the right viewport edge`);
  assert(rect.bottom <= rect.viewportHeight - 7.5 + 0.5, `${label}: menu stays inside the bottom viewport edge`);
  assert(rect.width > 0 && rect.height > 0, `${label}: menu has measured nonzero dimensions`);
  assert(rect.topIsMenu, `${label}: menu is painted above surrounding content and not clipped`);
}

let nextPort = 9380 + Math.floor(Math.random() * 80);
let instance = null;

try {
  console.log("1. Fresh library, real indexing, and the report → speech → editor → script tree");
  instance = await launch(nextPort++);
  let page = instance.page;
  await installPageProbes(page);
  await page.locator("#source-path").fill(corpus);
  await page.waitForSelector(".source-preview .preview-item", { timeout: 10000 });
  await page.getByRole("button", { name: "Add sources", exact: true }).click();
  await page.waitForSelector(".workspace-header", { timeout: 15000 });
  await page.waitForFunction(
    () => document.querySelector(".workspace-header")?.textContent?.includes("4 searchable"),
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
  await dismissIndexCard(page);
  await dismissToasts(page);
  const initialLibraryId = (await backendState(page)).state.activeLibrary.library.id;

  await runSearch(page, "report");
  await runSearch(page, "speech");
  await runSearch(page, "editor");
  await runSearch(page, "script");
  assert(
    JSON.stringify(await stageQueries(page)) === JSON.stringify(["report", "speech", "editor", "script"]),
    "first four searches form report → speech → editor → script",
  );
  await selectBranch(page, "speech");
  await runSearch(page, "margin");
  assert(
    JSON.stringify(await stageQueries(page)) ===
      JSON.stringify(["report", "speech", "editor", "script", "margin"]),
    "margin is a second child of speech, beside editor",
  );
  const initial = await backendState(page);
  const savedName = initial.inv.name;
  const stageIds = Object.fromEntries(initial.inv.stages.map((stage) => [stage.query, stage.id]));
  assert(initial.inv.stages.length === 5, "backend persisted five branches");
  assert(initial.inv.activeStageId === stageIds.margin, "margin is active after its search");
  await selectBranch(page, "script");
  const scriptBefore = await backendState(page);
  assert(scriptBefore.inv.activeStageId === stageIds.script, "script is explicitly made active before deletion");
  assert(
    scriptBefore.view.stageResult.query === "script" &&
      scriptBefore.view.stageResult.matchedDocumentCount === 1,
    "script displays its real one-document result before deletion",
  );

  console.log("2. Scoped native suppression, editable-text exception, keyboard menu, and edge clamping");
  // Keyboard invocation on the focused branch opens the same app menu and restores focus on Escape.
  await treeStep(page, "script").focus();
  await page.keyboard.press("Shift+F10");
  await page.getByRole("menu", { name: "Branch actions" }).waitFor({ state: "visible" });
  assert(
    await page.evaluate(() => document.activeElement?.getAttribute("role") === "menuitem"),
    "Shift+F10 opens the app menu on its item",
  );
  await page.keyboard.press("Escape");
  await page.locator(".context-menu").waitFor({ state: "detached" });
  await page.waitForFunction(
    () =>
      document.activeElement instanceof HTMLElement &&
      document.activeElement.querySelector(".tree-query")?.textContent === "script",
    null,
    { timeout: 5000 },
  );
  assert(true, "Escape closes the menu and restores focus to the originating branch row");

  const nonEditable = [
    ["background", page.locator(".tree-pane-head"), { x: 24, y: 10 }],
    ["results", page.locator(".results-shell"), { x: 30, y: 32 }],
    ["sidebar library row", page.locator(".sidebar .library-item").first(), { x: 24, y: 20 }],
    ["tree document leaf", page.locator('[data-testid="tree-document"] button').first(), { x: 24, y: 18 }],
    ["toolbar button", page.getByRole("button", { name: "Copy citations" }), undefined],
  ];
  for (const [label, locator, position] of nonEditable) {
    await locator.click({ button: "right", ...(position ? { position } : {}) });
    const probe = await lastContext(page);
    assert(probe?.defaultPrevented === true, `${label}: real WebView2 contextmenu is prevented`);
    await assertNoContextMenu(page, label);
  }

  // Disabled controls are not eligible for the app menu, but native fallback is still suppressed.
  const scriptButton = treeStep(page, "script");
  await scriptButton.evaluate((node) => {
    node.disabled = true;
  });
  const disabledBox = await scriptButton.boundingBox();
  await page.mouse.click(disabledBox.x + disabledBox.width / 2, disabledBox.y + disabledBox.height / 2, {
    button: "right",
  });
  const disabledProbe = await lastContext(page);
  assert(disabledProbe?.defaultPrevented === true, "disabled branch row: real WebView2 contextmenu is prevented");
  await assertNoContextMenu(page, "disabled branch row");
  await scriptButton.evaluate((node) => {
    node.disabled = false;
  });

  // Composer is a text editor and keeps WebView2's native menu.
  await page.locator("#query-input").click({ button: "right" });
  const composerProbe = await lastContext(page);
  assert(composerProbe?.defaultPrevented === false, "composer text input keeps the native editing menu");
  await assertNoContextMenu(page, "composer text input");
  await page.keyboard.press("Escape").catch(() => undefined);

  // Modal path entry: checkbox/buttons are scoped, path input is native-editable.
  await page.locator(".sidebar").getByRole("button", { name: "Add source" }).click();
  await page.getByRole("dialog").waitFor({ state: "visible", timeout: 5000 });
  const checkbox = page.locator(".checkbox-inline input[type=checkbox]");
  await checkbox.click({ button: "right" });
  const checkboxProbe = await lastContext(page);
  assert(checkboxProbe?.defaultPrevented === true, "checkbox is not an editor and its contextmenu is prevented");
  await assertNoContextMenu(page, "include-subfolders checkbox");
  await page.locator("#source-path").click({ button: "right" });
  const pathProbe = await lastContext(page);
  assert(pathProbe?.defaultPrevented === false, "path entry keeps the native editing menu");
  await assertNoContextMenu(page, "path entry");
  await page.keyboard.press("Escape").catch(() => undefined);
  if (await page.getByRole("dialog").count()) {
    await page.getByRole("button", { name: "Close dialog" }).click().catch(() => undefined);
  }
  await page.getByRole("dialog").waitFor({ state: "detached", timeout: 5000 });

  // Rename field is a text editor even while a modal is open.
  await page.getByRole("button", { name: "Rename search" }).click();
  await page.getByRole("dialog").waitFor({ state: "visible", timeout: 5000 });
  await page.locator("#rename-input").click({ button: "right" });
  const renameProbe = await lastContext(page);
  assert(renameProbe?.defaultPrevented === false, "rename field keeps the native editing menu");
  await assertNoContextMenu(page, "rename field");
  await page.keyboard.press("Escape").catch(() => undefined);
  if (await page.getByRole("dialog").count()) {
    await page.getByRole("button", { name: "Close dialog" }).click().catch(() => undefined);
  }
  await page.getByRole("dialog").waitFor({ state: "detached", timeout: 5000 });

  // Narrow drawer: the portaled menu must sit above the z-indexed drawer and be unclipped.
  await page.setViewportSize({ width: 900, height: 420 });
  await page.locator(".tree-trigger").waitFor({ state: "visible", timeout: 5000 });
  await sleep(300);
  await page.locator(".tree-trigger").click();
  await page.waitForSelector('.tree-pane[data-drawer-open="true"]', { timeout: 5000 });
  await sleep(350);
  await treeStep(page, "script").scrollIntoViewIfNeeded();
  await sleep(250);
  await openBranchMenu(page, "script");
  const drawerMenuRect = await menuRect(page);
  assertMenuInsideViewport(drawerMenuRect, "narrow drawer at 900×420");

  const treeScroll = await page.evaluate(() => {
    const node = document.querySelector(".search-tree-scroll");
    return { scrollHeight: node.scrollHeight, clientHeight: node.clientHeight, scrollTop: node.scrollTop };
  });
  assert(treeScroll.scrollHeight > treeScroll.clientHeight, "narrow tree drawer is scrollable with five branches");
  await page.evaluate(() => {
    const node = document.querySelector(".search-tree-scroll");
    node.scrollTop = node.scrollHeight;
  });
  await page.locator(".context-menu").waitFor({ state: "detached", timeout: 4000 });
  assert(true, "scrolling the tree ancestor closes the menu");

  // Pointer coordinates near the right/bottom viewport edges flip/clamp the measured menu.
  await treeStep(page, "script").click({ button: "right" });
  await page.locator(".context-menu").waitFor({ state: "visible", timeout: 4000 });
  await page.keyboard.press("Escape");
  await page.locator(".context-menu").waitFor({ state: "detached", timeout: 4000 });
  await treeStep(page, "script").evaluate((node) => {
    node.dispatchEvent(
      new MouseEvent("contextmenu", {
        bubbles: true,
        cancelable: true,
        button: 2,
        clientX: window.innerWidth - 2,
        clientY: window.innerHeight - 2,
      }),
    );
  });
  await page.locator(".context-menu").waitFor({ state: "visible", timeout: 4000 });
  const edgeMenuRect = await menuRect(page);
  assertMenuInsideViewport(edgeMenuRect, "bottom-right viewport edge at 900×420");
  await page.keyboard.press("Escape");
  await page.locator(".context-menu").waitFor({ state: "detached", timeout: 4000 });
  await page.screenshot({ path: path.join(screenshotsDir, "narrow-drawer-clamped.png") });
  await page.setViewportSize({ width: 1280, height: 800 });
  await sleep(300);
  await dismissToasts(page);
  await selectBranch(page, "script");

  console.log("3. Delete active script: editor becomes active with its real results and no home/loading flash");
  await startDeleteWatch(page);
  const scriptMenu = await openBranchMenu(page, "script");
  await scriptMenu.getByRole("menuitem", { name: "Delete branch…" }).click();
  let dialog = page.getByRole("dialog");
  await dialog.waitFor({ state: "visible", timeout: 5000 });
  assert((await page.locator(".context-menu").count()) === 0, "opening confirmation closes the menu");
  let dialogText = normalize(await dialog.innerText());
  assert(dialogText.includes("Delete this branch?"), "leaf confirmation uses the singular title");
  assert(
    dialogText.includes(`This removes “script” from the saved search “${savedName}”.`) &&
      dialogText.includes("Other branches and all indexed documents stay."),
    "leaf confirmation names script and its saved search",
  );
  assert(
    dialogText.includes("This cannot be undone.") &&
      dialogText.includes("No source documents or index entries are deleted."),
    "leaf confirmation states the deletion is irreversible and leaves sources/index alone",
  );
  assert(scriptBefore.inv.stages.length === 5, "no API call or local deletion occurred from menu click alone");
  await confirmDialog(page, "Delete branch");
  await waitForActive(page, "editor");
  let watch = await stopDeleteWatch(page);
  assert(!watch.homeSeen, "library home never appears while editor replacement exists");
  assert(!watch.loadingSeen, "fallback applies without a loading view or empty-root flash");
  assert(
    (await stageQueries(page)).join("|") === "report|speech|editor|margin",
    "only script disappeared; ancestors report/speech, editor, and sibling margin remain",
  );
  assert((await page.locator(".stage-query").innerText()).trim() === "editor", "editor query is on screen");
  const afterScript = await backendState(page);
  assert(afterScript.inv.activeStageId === stageIds.editor, "editor is persisted as active_stage_id");
  assert(
    afterScript.view.stageResult.query === "editor" &&
      afterScript.view.stageResult.matchedDocumentCount === 2 &&
      afterScript.view.stageResult.groups.length === 2,
    "backend returned editor's fresh real result set (two documents)",
  );
  assert(
    normalize(await page.locator(".result-headline").innerText()) ===
      "2 documents · 2 matches on 2 locations",
    "real editor results are visibly rendered",
  );
  assert(
    (await waitForToast(page, `Deleted “script” from “${savedName}”. Other branches and indexed documents stay.`)).length > 0,
    "success toast distinguishes the deleted branch from the saved search and documents",
  );
  assert(afterScript.state.investigations[0].searchCount === 4, "sidebar metadata reflects four remaining branches");
  await dismissToasts(page);
  await page.screenshot({ path: path.join(screenshotsDir, "editor-fallback.png") });

  console.log("4. Delete inactive sibling margin while editor is active: result and draft stay untouched");
  const editorBeforeInactiveDelete = await backendState(page);
  assert(editorBeforeInactiveDelete.inv.activeStageId === stageIds.editor, "editor is active before deleting margin");
  const headlineBefore = normalize(await page.locator(".result-headline").innerText());
  await page.locator("#query-input").fill("draft stays while inactive branch is removed");
  await startDeleteWatch(page);
  const marginMenu = await openBranchMenu(page, "margin");
  assert(
    (await page.locator('[data-testid="tree-step"][aria-current="true"] .tree-query').innerText()).trim() === "editor",
    "right-clicking margin does not select or activate it",
  );
  await marginMenu.getByRole("menuitem", { name: "Delete branch…" }).click();
  dialog = page.getByRole("dialog");
  await dialog.waitFor({ state: "visible", timeout: 5000 });
  assert(normalize(await dialog.innerText()).includes("This removes “margin”"), "margin confirmation names the right-clicked sibling");
  await confirmDialog(page, "Delete branch");
  await waitForToast(page, `Deleted “margin” from “${savedName}”. Other branches and indexed documents stay.`);
  watch = await stopDeleteWatch(page);
  assert(!watch.homeSeen && !watch.loadingSeen, "inactive deletion causes no home or loading transition");
  assert(
    (await page.locator('[data-testid="tree-step"][aria-current="true"] .tree-query').innerText()).trim() === "editor",
    "editor remains the active branch after margin deletion",
  );
  assert((await page.locator(".stage-query").innerText()).trim() === "editor", "editor result query remains on screen");
  assert(normalize(await page.locator(".result-headline").innerText()) === headlineBefore, "editor headline/counts did not change");
  assert(
    (await page.locator("#query-input").inputValue()) === "draft stays while inactive branch is removed",
    "composer draft survives inactive branch deletion",
  );
  const afterInactive = await backendState(page);
  assert(afterInactive.inv.activeStageId === stageIds.editor, "active editor branch is unchanged in persisted settings");
  assert(
    afterInactive.view.stageResult.query === "editor" &&
      afterInactive.view.stageResult.matchedDocumentCount === 2 &&
      JSON.stringify(afterInactive.inv.stages.map((stage) => stage.query)) ===
        JSON.stringify(["report", "speech", "editor"]),
    "margin row is gone while editor's result and surviving ancestors remain",
  );
  await dismissToasts(page);
  await page.locator("#query-input").fill("");

  console.log("5. Delete active editor → parent speech; delete active speech → parent report; last branch → library home");
  await openBranchMenu(page, "editor").then((menu) => menu.getByRole("menuitem", { name: "Delete branch…" }).click());
  dialog = page.getByRole("dialog");
  await dialog.waitFor({ state: "visible", timeout: 5000 });
  dialogText = normalize(await dialog.innerText());
  assert(dialogText.includes("Delete this branch?"), "editor is now a leaf because script was already deleted");
  await confirmDialog(page, "Delete branch");
  await waitForActive(page, "speech");
  assert((await stageQueries(page)).join("|") === "report|speech", "editor deletion leaves report → speech");
  let afterEditor = await backendState(page);
  assert(
    afterEditor.inv.activeStageId === stageIds.speech &&
      afterEditor.view.stageResult.query === "speech" &&
      afterEditor.view.stageResult.matchedDocumentCount === 2,
    "speech replacement has its own fresh two-document result",
  );
  assert(
    normalize(await page.locator(".result-headline").innerText()) ===
      "2 documents · 2 matches on 2 locations",
    "speech results are visibly rendered after subtree deletion",
  );
  await waitForToast(page, `Deleted “editor” from “${savedName}”.`);
  await dismissToasts(page);

  await openBranchMenu(page, "speech").then((menu) => menu.getByRole("menuitem", { name: "Delete branch…" }).click());
  dialog = page.getByRole("dialog");
  await dialog.waitFor({ state: "visible", timeout: 5000 });
  await confirmDialog(page, "Delete branch");
  await waitForActive(page, "report");
  assert((await stageQueries(page)).join("|") === "report", "only the root report branch remains");
  assert(
    (await page.locator(".library-home").count()) === 0,
    "library home still does not appear while the root report survives",
  );
  let afterSpeech = await backendState(page);
  assert(
    afterSpeech.inv.activeStageId === stageIds.report &&
      afterSpeech.view.stageResult.query === "report" &&
      afterSpeech.view.stageResult.matchedDocumentCount === 4,
    "deleting active speech selects surviving parent report and returns its four-document result",
  );
  await dismissToasts(page);

  await startDeleteWatch(page);
  const reportMenu = await openBranchMenu(page, "report");
  await reportMenu.getByRole("menuitem", { name: "Delete branch…" }).click();
  dialog = page.getByRole("dialog");
  await dialog.waitFor({ state: "visible", timeout: 5000 });
  assert(normalize(await dialog.innerText()).includes("Delete this branch?"), "sole remaining root is a leaf dialog");
  await confirmDialog(page, "Delete branch");
  await page.waitForSelector(".library-home", { timeout: 10000 });
  watch = await stopDeleteWatch(page);
  assert(watch.homeSeen, "library home appears only after the last branch is removed");
  await waitForToast(page, `Deleted the last branch “report” and removed the saved search “${savedName}”. Indexed documents stay searchable.`);
  const afterLastBranch = await backendState(page);
  assert(afterLastBranch.state.activeInvestigation === null, "no saved search or active branch remains");
  assert(afterLastBranch.state.activeLibrary.library.id === initialLibraryId, "the same library remains active on its home");
  assert(afterLastBranch.state.investigations.length === 0, "empty saved-search record was removed from the sidebar");
  assert((await page.getByTestId("tree-step").count()) === 0, "no branch rows remain in the UI");
  assert((await page.locator(".library-home").count()) === 1, "library home is now the visible workspace");
  await dismissToasts(page);
  await page.screenshot({ path: path.join(screenshotsDir, "library-home-after-last-branch.png") });

  console.log("6. Saved searches: inactive whole-tree delete preserves active workspace; active delete selects same-library fallback");
  // Re-create two saved searches in this same library after the original tree was removed.
  await runSearch(page, "report");
  const searchB = await backendState(page);
  const nameB = searchB.inv.name;
  await page.locator(".sidebar").getByRole("button", { name: "New search" }).click();
  await page.waitForSelector(".library-home", { timeout: 8000 });
  await page.waitForFunction(
    () => {
      const input = document.querySelector("#query-input");
      return Boolean(input && !input.disabled && input.value === "");
    },
    null,
    { timeout: 8000 },
  );
  await runSearch(page, "closing");
  const searchC = await backendState(page);
  const nameC = searchC.inv.name;
  await dismissToasts(page);
  const orderBeforeInactive = await page.locator(".sidebar .investigation-item .sidebar-item-title").allInnerTexts();
  assert(
    JSON.stringify(orderBeforeInactive) === JSON.stringify([nameC, nameB]),
    "sidebar orders saved searches by updated_at DESC (C above B)",
  );

  const cHeadline = normalize(await page.locator(".result-headline").innerText());
  await page.locator("#query-input").fill("C draft must survive inactive sidebar deletion");
  await openSavedSearchMenu(page, "report");
  let savedMenu = page.getByRole("menu", { name: "Saved search actions" });
  await savedMenu.getByRole("menuitem", { name: "Delete saved search…" }).click();
  dialog = page.getByRole("dialog");
  await dialog.waitFor({ state: "visible", timeout: 5000 });
  dialogText = normalize(await dialog.innerText());
  assert(dialogText.includes("Delete this saved search?"), "sidebar saved-search menu opens whole-tree confirmation");
  assert(
    dialogText.includes(`This removes the entire saved search “${nameB}” and its 1 branch`) &&
      dialogText.includes("Indexed documents stay searchable.") &&
      dialogText.includes("Your original files and index entries are not deleted."),
    "saved-search dialog names the entire saved search and protects sources/index",
  );
  assert(
    (await page.locator('[data-testid="tree-step"][aria-current="true"] .tree-query').innerText()).trim() === "closing",
    "right-clicking inactive B does not change active C",
  );
  await startDeleteWatch(page);
  await confirmDialog(page, "Delete saved search");
  await waitForToast(page, `Deleted saved search “${nameB}”. Indexed documents are still searchable.`);
  watch = await stopDeleteWatch(page);
  assert(!watch.homeSeen && !watch.loadingSeen, "inactive saved-search deletion does not reload the active workspace");
  const afterInactiveSaved = await backendState(page);
  assert(
    afterInactiveSaved.inv.id === searchC.inv.id && afterInactiveSaved.inv.activeStageId === searchC.inv.activeStageId,
    "active saved search C and its active branch remain untouched",
  );
  assert(
    (await page.locator(".stage-query").innerText()).trim() === "closing" &&
      normalize(await page.locator(".result-headline").innerText()) === cHeadline,
    "C's real query and result counts remain rendered",
  );
  assert(
    (await page.locator("#query-input").inputValue()) === "C draft must survive inactive sidebar deletion",
    "active composer draft survives inactive saved-search deletion",
  );
  assert(
    JSON.stringify(await page.locator(".sidebar .investigation-item .sidebar-item-title").allInnerTexts()) ===
      JSON.stringify([nameC]),
    "only B disappeared from the sidebar",
  );
  await dismissToasts(page);

  // D becomes the top saved search; deleting it picks C immediately below in the same library.
  await page.locator(".sidebar").getByRole("button", { name: "New search" }).click();
  await page.waitForSelector(".library-home", { timeout: 8000 });
  await page.locator("#query-input").fill("extra");
  await page.locator(".search-submit").click();
  await waitForActive(page, "extra");
  const searchD = await backendState(page);
  const nameD = searchD.inv.name;
  await dismissToasts(page);
  const orderBeforeActive = await page.locator(".sidebar .investigation-item .sidebar-item-title").allInnerTexts();
  assert(
    JSON.stringify(orderBeforeActive) === JSON.stringify([nameD, nameC]),
    "new active D is first and C is immediately below it in the same library",
  );
  assert(
    (await page.locator(".sidebar .investigation-item.is-selected .sidebar-item-title").innerText()).trim() === nameD,
    "D is the selected saved-search row",
  );
  await startDeleteWatch(page);
  await openSavedSearchMenu(page, "extra");
  savedMenu = page.getByRole("menu", { name: "Saved search actions" });
  await savedMenu.getByRole("menuitem", { name: "Delete saved search…" }).click();
  dialog = page.getByRole("dialog");
  await dialog.waitFor({ state: "visible", timeout: 5000 });
  assert(
    normalize(await dialog.innerText()).includes(`This removes the entire saved search “${nameD}”`),
    "active sidebar context menu targets D, not an implicit other row",
  );
  await confirmDialog(page, "Delete saved search");
  await page.waitForFunction(
    (expectedName) => {
      const heading = document.querySelector(".investigation-name-wrap h1")?.textContent?.trim();
      const shown = document.querySelector(".stage-query")?.textContent?.trim();
      return heading === expectedName && shown === "closing";
    },
    nameC,
    { timeout: 10000 },
  );
  await waitForTreeSettle(page);
  watch = await stopDeleteWatch(page);
  assert(!watch.homeSeen && !watch.loadingSeen, "active saved-search fallback applies directly with no home/loading flash");
  await waitForToast(page, `Deleted saved search “${nameD}”. Indexed documents are still searchable.`);
  const afterActiveSaved = await backendState(page);
  assert(
    afterActiveSaved.inv.id === searchC.inv.id &&
      afterActiveSaved.inv.activeStageId === searchC.inv.activeStageId &&
      afterActiveSaved.view.stageResult.query === "closing",
    "deleting active first-row D selects C immediately below and returns C's stored active branch/result",
  );
  assert(
    (await page.locator(".sidebar .investigation-item .sidebar-item-title").allInnerTexts()).join("|") === nameC &&
      (await page.locator(".sidebar .investigation-item.is-selected .sidebar-item-title").innerText()).trim() === nameC,
    "C remains sole saved search and is selected",
  );
  assert(
    normalize(await page.locator(".result-headline").innerText()) === cHeadline,
    "C's stored results are visibly restored immediately after D deletion",
  );
  await dismissToasts(page);
  await page.screenshot({ path: path.join(screenshotsDir, "saved-search-fallback.png") });

  console.log("7. Header trash deletes the active saved search whole-tree and returns to the same library home");
  const trash = page.getByRole("button", { name: "Delete saved search" });
  assert((await trash.getAttribute("title")) === "Delete saved search", "header trash is labelled Delete saved search");
  await trash.click();
  dialog = page.getByRole("dialog");
  await dialog.waitFor({ state: "visible", timeout: 5000 });
  dialogText = normalize(await dialog.innerText());
  assert(dialogText.includes("Delete this saved search?") && dialogText.includes(`“${nameC}”`), "header trash opens the same whole-saved-search flow");
  await confirmDialog(page, "Delete saved search");
  await page.waitForSelector(".library-home", { timeout: 10000 });
  await waitForToast(page, `Deleted saved search “${nameC}”. Indexed documents are still searchable.`);
  assert(
    normalize(await page.locator(".toast").last().innerText()).includes("Indexed documents") &&
      !/Deleted “/.test(normalize(await page.locator(".toast").last().innerText())),
    "saved-search deletion toast never claims a branch was deleted",
  );
  const finalState = await backendState(page);
  assert(finalState.state.activeInvestigation === null, "no active saved search remains after header deletion");
  assert(finalState.state.investigations.length === 0, "no saved-search rows remain in the library");
  assert(finalState.state.activeLibrary.library.id === initialLibraryId, "the deleted saved search's library stays active");
  assert(
    normalize(await page.locator(".sidebar .library-item").first().innerText()).includes("Branch Lab"),
    "the same Branch Lab library is still selected in the sidebar",
  );
  assert((await page.locator(".library-home").count()) === 1, "same-library home is shown only after the final saved search is gone");
  await dismissToasts(page);
  await page.screenshot({ path: path.join(screenshotsDir, "final-library-home.png") });

  console.log("All scoped context-menu, branch-deletion, and saved-search E2E checks passed.");
  console.log(`Screenshots: ${screenshotsDir}`);
} finally {
  if (instance) await stop(instance);
}
