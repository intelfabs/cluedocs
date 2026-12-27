#!/usr/bin/env node
/**
 * OS-level WebView2 context-menu verification for ClueDocs.
 *
 * Playwright/CDP synthetic right-clicks verify DOM behavior but do not open
 * WebView2's native popup window. This check drives the real visible app with
 * Windows pointer input, detects the native msedgewebview2 popup window, and
 * invokes the native Paste menu item through UI Automation. It is the manual
 * WebView2 counterpart to the automated jsdom and CDP suites.
 *
 * Usage:
 *   node tests/e2e/run-native-menu-e2e.mjs [path-to-cluedocs.exe]
 *
 * Windows only. Briefly brings the isolated ClueDocs test window to the foreground.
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
const pdfiumPath = path.resolve(repoRoot, "src-tauri", "resources", "pdfium", "pdfium.dll");
if (!fs.existsSync(exePath)) throw new Error(`ClueDocs executable not found: ${exePath}`);
if (!fs.existsSync(pdfiumPath)) throw new Error(`PDFium library not found: ${pdfiumPath}`);

const runRoot = fs.mkdtempSync(path.join(os.tmpdir(), "cluedocs-native-menu-e2e-"));
const dataDir = path.join(runRoot, "data");
const corpus = path.join(runRoot, "Native Menu Corpus");
fs.mkdirSync(dataDir, { recursive: true });
fs.mkdirSync(corpus, { recursive: true });
fs.writeFileSync(path.join(corpus, "01-report.txt"), "Report on the speech and the editor's draft.\n", "utf8");
fs.writeFileSync(path.join(corpus, "02-notes.txt"), "Report notes for the speech and the appendix.\n", "utf8");

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const normalize = (text) => (text ?? "").replace(/\s+/g, " ").trim();

function assert(condition, message) {
  if (!condition) throw new Error(`ASSERTION FAILED: ${message}`);
  console.log(`  ok  ${message}`);
}

function ps(command) {
  const result = spawnSync("powershell.exe", ["-NoProfile", "-STA", "-Command", command], {
    encoding: "utf8",
    timeout: 25000,
    windowsHide: true,
  });
  if (result.error) throw result.error;
  return `${result.stdout ?? ""}${result.stderr ?? ""}`;
}

const user32Types = `
Add-Type @"
using System; using System.Runtime.InteropServices;
public class ClueNativePointer {
 [DllImport("user32.dll")] public static extern bool SetForegroundWindow(IntPtr h);
 [DllImport("user32.dll")] public static extern bool ShowWindow(IntPtr h, int n);
 [DllImport("user32.dll")] public static extern bool SetCursorPos(int x, int y);
 [DllImport("user32.dll")] public static extern void mouse_event(uint f, uint dx, uint dy, uint d, UIntPtr e);
 [DllImport("user32.dll")] public static extern bool GetWindowRect(IntPtr h, out RECT r);
 [DllImport("user32.dll")] public static extern bool GetClientRect(IntPtr h, out RECT r);
 [DllImport("user32.dll")] public static extern bool ClientToScreen(IntPtr h, ref POINT p);
 public struct RECT { public int L,T,R,B; }
 public struct POINT { public int X,Y; }
}
"@
`;

function clientOrigin(pid) {
  const output = ps(
    user32Types +
      `
$p=Get-Process -Id ${pid}; $h=$p.MainWindowHandle
$c=New-Object ClueNativePointer+RECT; $pt=New-Object ClueNativePointer+POINT
[void][ClueNativePointer]::GetClientRect($h,[ref]$c)
[void][ClueNativePointer]::ClientToScreen($h,[ref]$pt)
'CLIENT='+$pt.X+','+$pt.Y
`,
  ).trim();
  const match = output.match(/CLIENT=(-?\d+),(-?\d+)/);
  if (!match) throw new Error(`Could not read ClueDocs client origin: ${output}`);
  return { x: Number(match[1]), y: Number(match[2]) };
}

function realClick(pid, x, y, button = "right") {
  const down = button === "right" ? "0x0008" : "0x0002";
  const up = button === "right" ? "0x0010" : "0x0004";
  ps(
    user32Types +
      `
$p=Get-Process -Id ${pid}; $h=$p.MainWindowHandle
[void][ClueNativePointer]::ShowWindow($h,9)
[void][ClueNativePointer]::SetForegroundWindow($h)
Start-Sleep -Milliseconds 180
[void][ClueNativePointer]::SetCursorPos(${Math.round(x)}, ${Math.round(y)})
Start-Sleep -Milliseconds 120
[ClueNativePointer]::mouse_event(${down},0,0,0,[UIntPtr]::Zero)
[ClueNativePointer]::mouse_event(${up},0,0,0,[UIntPtr]::Zero)
Start-Sleep -Milliseconds 180
`,
  );
}

const enumWindowsCommand = `
Add-Type @"
using System; using System.Runtime.InteropServices; using System.Text; using System.Collections.Generic;
public class ClueNativeEnum {
 public delegate bool EnumProc(IntPtr h, IntPtr l);
 [DllImport("user32.dll")] public static extern bool EnumWindows(EnumProc p, IntPtr l);
 [DllImport("user32.dll", CharSet=CharSet.Unicode)] public static extern int GetClassName(IntPtr h, StringBuilder s, int n);
 [DllImport("user32.dll", CharSet=CharSet.Unicode)] public static extern int GetWindowText(IntPtr h, StringBuilder s, int n);
 [DllImport("user32.dll")] public static extern bool IsWindowVisible(IntPtr h);
 [DllImport("user32.dll")] public static extern uint GetWindowThreadProcessId(IntPtr h, out uint pid);
 [DllImport("user32.dll")] public static extern bool GetWindowRect(IntPtr h, out RECT r);
 [DllImport("user32.dll")] public static extern bool SetProcessDPIAware();
 public struct RECT { public int L,T,R,B; }
 public static List<string> Rows = new List<string>();
 public static bool Cb(IntPtr h, IntPtr l) {
   if (!IsWindowVisible(h)) return true;
   var c = new StringBuilder(256); GetClassName(h, c, 256);
   if (c.ToString() != "Chrome_WidgetWin_1") return true;
   uint pid; GetWindowThreadProcessId(h, out pid);
   string name = ""; try { name = System.Diagnostics.Process.GetProcessById((int)pid).ProcessName; } catch {}
   if (name.ToLowerInvariant() != "msedgewebview2") return true;
   RECT r; GetWindowRect(h, out r);
   var t = new StringBuilder(256); GetWindowText(h, t, 256);
   Rows.Add(h+" | "+name+" | "+c+" | "+t+" | "+r.L+","+r.T+","+r.R+","+r.B);
   return true;
 }
}
"@
[void][ClueNativeEnum]::SetProcessDPIAware()
[ClueNativeEnum]::Rows.Clear()
[void][ClueNativeEnum]::EnumWindows([ClueNativeEnum+EnumProc]{ param($h,$l) [ClueNativeEnum]::Cb($h,$l) }, [IntPtr]::Zero)
[ClueNativeEnum]::Rows -join "\`n"
`;

function webviewPopups() {
  const output = ps(enumWindowsCommand);
  return output
    .split(/\r?\n/)
    .map((line) => line.match(/^(\d+) \| msedgewebview2 \| Chrome_WidgetWin_1 \| .* \| (-?\d+),(-?\d+),(-?\d+),(-?\d+)$/))
    .filter(Boolean)
    .map((match) => ({
      hwnd: match[1],
      left: Number(match[2]),
      top: Number(match[3]),
      right: Number(match[4]),
      bottom: Number(match[5]),
    }));
}

async function waitForNewPopup(baseline, timeout = 3500) {
  const deadline = Date.now() + timeout;
  while (Date.now() < deadline) {
    const fresh = webviewPopups().filter((popup) => !baseline.has(popup.hwnd));
    if (fresh.length > 0) return fresh[0];
    await sleep(150);
  }
  return null;
}

function setClipboard(text) {
  const base64 = Buffer.from(text, "utf8").toString("base64");
  ps(
    `[Text.Encoding]::UTF8.GetString([Convert]::FromBase64String('${base64}')) | Set-Clipboard`,
  );
}

function nativeMenuItems(popupHwnd) {
  const output = ps(
    `Add-Type -AssemblyName UIAutomationClient
$root=[System.Windows.Automation.AutomationElement]::FromHandle([IntPtr]${popupHwnd})
$all=$root.FindAll([System.Windows.Automation.TreeScope]::Descendants,[System.Windows.Automation.Condition]::TrueCondition)
foreach($el in $all){
  if($el.Current.ControlType.ProgrammaticName -eq 'ControlType.MenuItem'){ $el.Current.Name+' | enabled='+$el.Current.IsEnabled }
}
`,
  );
  return output
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean);
}

function invokeNativeMenuItem(popupHwnd, name) {
  const output = ps(
    `Add-Type -AssemblyName UIAutomationClient
$root=[System.Windows.Automation.AutomationElement]::FromHandle([IntPtr]${popupHwnd})
$cond=New-Object System.Windows.Automation.PropertyCondition([System.Windows.Automation.AutomationElement]::NameProperty,'${name.replaceAll("'", "''")}')
$el=$root.FindFirst([System.Windows.Automation.TreeScope]::Descendants,$cond)
if($el -eq $null){ throw 'menu item not found: ${name.replaceAll("'", "''")}' }
$pat=$el.GetCurrentPattern([System.Windows.Automation.InvokePattern]::Pattern)
$pat.Invoke()
'invoked'
`,
  );
  return output;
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

async function waitForTreeSettle(page) {
  await page
    .waitForFunction(() => !document.querySelector(".tree-step.is-new-step, .results-layer.is-revealing"), null, {
      timeout: 3500,
    })
    .catch(() => undefined);
  await sleep(120);
}

let nextPort = 9420 + Math.floor(Math.random() * 30);
let child = null;
let browser = null;

try {
  child = spawn(exePath, [], {
    cwd: repoRoot,
    env: {
      ...process.env,
      CLUEDOCS_DATA_DIR: dataDir,
      CLUEDOCS_PDFIUM_PATH: pdfiumPath,
      WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS: `--remote-debugging-port=${nextPort++}`,
    },
    stdio: "ignore",
    windowsHide: false,
  });
  await waitForCdp(nextPort - 1, 40000);
  browser = await chromium.connectOverCDP(`http://127.0.0.1:${nextPort - 1}`);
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
  await page.waitForSelector("#root > *", { timeout: 25000 });
  await sleep(500);
  await page.evaluate(() => {
    window.__nativeCtxProbe = null;
    window.addEventListener(
      "contextmenu",
      (event) => {
        const target = event.target instanceof Element ? event.target : null;
        window.__nativeCtxProbe = {
          defaultPrevented: event.defaultPrevented,
          tag: target?.tagName ?? null,
          id: target?.id ?? null,
          type: target?.getAttribute?.("type") ?? null,
        };
      },
      false,
    );
  });

  const origin = clientOrigin(child.pid);
  const baseline = new Set(webviewPopups().map((popup) => popup.hwnd));

  async function domTarget(locator) {
    const rect = await locator.evaluate((element) => {
      const box = element.getBoundingClientRect();
      return { x: box.left + box.width / 2, y: box.top + box.height / 2 };
    });
    return { x: origin.x + rect.x, y: origin.y + rect.y };
  }

  async function rightClickDom(locator, button = "right") {
    const target = await domTarget(locator);
    realClick(child.pid, target.x, target.y, button);
    await sleep(420);
  }

  async function assertSuppressed(locator, label) {
    await rightClickDom(locator);
    const probe = await page.evaluate(() => window.__nativeCtxProbe);
    assert(probe?.defaultPrevented === true, `${label}: native WebView2 contextmenu is default-prevented`);
    const fresh = webviewPopups().filter((popup) => !baseline.has(popup.hwnd));
    assert(fresh.length === 0, `${label}: no native WebView2 popup window appeared`);
    assert((await page.locator(".context-menu").count()) === 0, `${label}: no app context menu appeared`);
  }

  async function nativePasteInto(locator, clipboard, label) {
    setClipboard(clipboard);
    await rightClickDom(locator);
    const popup = await waitForNewPopup(baseline);
    if (!popup) throw new Error(`${label}: the real native WebView2 editing popup did not appear`);
    const probe = await page.evaluate(() => window.__nativeCtxProbe);
    assert(probe?.defaultPrevented === false, `${label}: contextmenu is not default-prevented`);
    assert(popup.right - popup.left > 100 && popup.bottom - popup.top > 100, `${label}: native editing popup is a real visible window`);
    const items = nativeMenuItems(popup.hwnd);
    assert(items.some((item) => item.startsWith("Paste | enabled=True")), `${label}: native menu exposes an enabled Paste item`);
    const invoked = invokeNativeMenuItem(popup.hwnd, "Paste");
    assert(invoked.includes("invoked"), `${label}: native Paste item was invoked through UI Automation`);
    await sleep(350);
    const remaining = webviewPopups().filter((entry) => !baseline.has(entry.hwnd));
    assert(remaining.length === 0, `${label}: native popup closes after Paste`);
    const value = await locator.inputValue();
    assert(value.includes(clipboard), `${label}: right-click Paste actually inserted the clipboard text`);
    return value;
  }

  console.log("1. Fresh empty-state text field keeps the real native WebView2 editing menu and Paste works");
  await page.locator("#source-path").waitFor({ state: "visible", timeout: 10000 });
  let value = await nativePasteInto(page.locator("#source-path"), "native-paste-path", "empty-state path input");
  assert(value === "native-paste-path", "empty-state path input received the exact pasted text");
  await page.locator("#source-path").fill("");
  await assertSuppressed(page.locator(".empty-scroll"), "fresh empty-state background");

  console.log("2. Load a real library and search, then verify composer/path/rename Paste and scoped surfaces");
  await page.locator("#source-path").fill(corpus);
  await page.waitForSelector(".source-preview .preview-item", { timeout: 10000 });
  await page.getByRole("button", { name: "Add sources", exact: true }).click();
  await page.waitForSelector(".workspace-header", { timeout: 15000 });
  await page.waitForFunction(
    () => {
      const input = document.querySelector("#query-input");
      return Boolean(input && !input.disabled);
    },
    null,
    { timeout: 25000 },
  );
  const dismissIndex = page.getByRole("button", { name: "Dismiss index status" });
  if (await dismissIndex.count()) await dismissIndex.first().click().catch(() => undefined);
  await sleep(200);
  await page.locator("#query-input").fill("report");
  await page.locator(".search-submit").click();
  await page.waitForFunction(
    () =>
      document.querySelector(".stage-query")?.textContent === "report" &&
      document.querySelector('[data-testid="tree-step"][aria-current="true"]') !== null,
    null,
    { timeout: 15000 },
  );
  await waitForTreeSettle(page);

  await page.locator("#query-input").fill("");
  await nativePasteInto(page.locator("#query-input"), "pasted into composer", "composer input");
  await page.locator("#query-input").fill("");

  await page.getByRole("button", { name: "Rename search" }).click();
  await page.getByRole("dialog").waitFor({ state: "visible", timeout: 5000 });
  const renamedValue = await nativePasteInto(page.locator("#rename-input"), "nativePasteName", "rename input");
  assert(renamedValue.includes("nativePasteName"), "rename field kept its prior name and received pasted text");
  await page.getByRole("button", { name: "Close dialog" }).click();
  await page.getByRole("dialog").waitFor({ state: "detached", timeout: 5000 });

  await page.locator(".sidebar").getByRole("button", { name: "Add source" }).click();
  await page.getByRole("dialog").waitFor({ state: "visible", timeout: 5000 });
  const modalCheckbox = page.locator(".checkbox-inline input[type=checkbox]");
  const checkboxRect = await domTarget(modalCheckbox);
  realClick(child.pid, checkboxRect.x, checkboxRect.y, "right");
  await sleep(420);
  assert(
    (await page.evaluate(() => window.__nativeCtxProbe))?.defaultPrevented === true,
    "checkbox in Add sources modal prevents native contextmenu",
  );
  assert(
    webviewPopups().filter((popup) => !baseline.has(popup.hwnd)).length === 0,
    "checkbox in Add sources modal opens no native popup",
  );
  assert((await page.locator(".context-menu").count()) === 0, "checkbox in Add sources modal opens no app menu");
  const pathValue = await nativePasteInto(page.locator("#source-path"), "native-paste-modal-path", "modal path input");
  assert(pathValue === "native-paste-modal-path", "modal path input received the exact pasted text");
  await page.getByRole("button", { name: "Close dialog" }).click();
  await page.getByRole("dialog").waitFor({ state: "detached", timeout: 5000 });

  await assertSuppressed(page.locator(".tree-pane-head"), "workspace background");
  await assertSuppressed(page.locator(".result-headline"), "results text");
  await assertSuppressed(page.locator(".sidebar .library-item").first(), "sidebar library row");
  await assertSuppressed(page.locator('[data-testid="tree-document"] button').first(), "tree document leaf");
  await assertSuppressed(page.getByRole("button", { name: "Copy citations" }), "toolbar button");

  console.log("3. Real right-click on an eligible branch opens only the app menu, never a native popup");
  await rightClickDom(page.getByTestId("tree-step").first());
  assert((await page.locator(".context-menu").count()) === 1, "branch row opens one app context menu");
  assert(
    (await page.evaluate(() => window.__nativeCtxProbe))?.defaultPrevented === true,
    "branch row contextmenu is default-prevented for the native menu",
  );
  assert(
    webviewPopups().filter((popup) => !baseline.has(popup.hwnd)).length === 0,
    "real OS right-click on a branch opens no native WebView2 popup window",
  );
  await page.keyboard.press("Escape");
  await page.locator(".context-menu").waitFor({ state: "detached", timeout: 4000 });

  console.log("All OS-level WebView2 native menu suppression and right-click Paste checks passed.");
} finally {
  if (child?.pid) {
    spawnSync("taskkill", ["/PID", String(child.pid), "/T", "/F"], {
      stdio: "ignore",
      windowsHide: true,
      timeout: 15000,
    });
  }
  await sleep(1500);
  if (browser) await browser.close().catch(() => undefined);
  console.log(`Isolated test data: ${runRoot}`);
}
