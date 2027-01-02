# v0.4.1 shell (a-shell) measurement evidence

Scope: improvements 1 and 2 — centered indexing card and selective Unslop Dashboard
treatment of the affected shell components (`Sidebar`, `WorkspaceHeader`,
`CombinedWorkspaceHeader`, `CombinedHome`, `LibraryHome`, `IndexProgressCard`).

## Method

- Synthetic fixtures only. No personal libraries, settings or app data were opened.
- The affected components were server-rendered with `react-dom/server` into static
  pages that link the real `src/styles.css`, `src/styles/combined.css` and
  `src/styles/source-flow.css`, wrapped in the real shell markup
  (`.app-shell > .sidebar + .content-shell > .center-column`).
- Pages were opened in Playwright Chromium (headless) and measured with
  `getBoundingClientRect()` / `getComputedStyle()`.
- 12 pages (single-library and All-libraries headers x preparing, running, paused,
  complete, cancelled, error) x 10 viewport widths (1920, 1440, 1280, 1100, 1024,
  900, 760, 640, 480, 360 CSS px) = 120 measurements, plus 45 Windows-scaling
  measurements (1280x720, 1440x900, 1920x1080 at deviceScaleFactor 1, 1.5, 2).
- Fixtures use a long library name, a long Unicode/space-heavy filename and long
  status messages. `measurements.json` holds every raw row.

## Centering result (indexing card vs `.center-column`, i.e. workspace minus sidebar)

| viewport | workspace width | card width | left gutter | right gutter | difference |
| --- | --- | --- | --- | --- | --- |
| 1920 | 1674 | 880 | 397 | 397 | 0 |
| 1440 | 1194 | 880 | 157 | 157 | 0 |
| 1280 | 1034 | 880 | 77 | 77 | 0 |
| 900 | 702 | 670 | 16 | 16 | 0 |
| 760 | 562 | 530 | 16 | 16 | 0 |
| 640 | 442 | 410 | 16 | 16 | 0 |
| 480 | 282 | 258 | 12 | 12 | 0 |
| 360 | 162 | 138 | 12 | 12 | 0 |

- Max card width 880 px; below that `width: min(880px, 100% - 2*gutter)` with
  gutter 24 px (>1080 viewport), 16 px (<=1080), 12 px (<=560); `margin: 8px auto 0`.
- Identical results for both workspace headers and all six states.
- Window scaling: card width/gutters unchanged at DSF 1, 1.5 and 2 (e.g. 1280x720
  combined running: 880 px, 77/77 px at every DSF).
- Text alignment: computed `text-align: left` on the card in every row.
- 0 failures across the 120 + 45 layout rows for: gap difference > 1 px, width > 880,
  card outside workspace, title/controls overlap, foot/ETA overlap, heading or
  message overflow, any descendant outside the card, or horizontal scroll overflow.
- Controls wrap below the title at 480/360 px (and in the All-libraries paused
  state at 640 px). With an injected long ETA string, the footer stays on one row
  at 1280/900 px and wraps the ETA below the elapsed meta at 760/640/480/360 px
  with no overlap and the ETA inside the card padding.

## Limitations

- Static SSR + real CSS in Chromium measures layout, not the live Tauri/WebView2
  process. The ETA string was injected into the real `.index-card-foot` markup
  because the estimator fills in after client ticks; the component's ETA logic was
  not changed or tested here.
- The screenshots here are intentionally scoped to the shell fixtures; full-app
  before/after screenshots and browser flows remain with the lead.

## Files

- `single-*.png`, `combined-*.png`, `combined-empty-1440x900.png`: state/key-size shots.
- `single-running-640x800.png`, `combined-running-640x800.png`,
  `single-running-760x800.png`: narrow windows with the real long fixture names.
- `single-running-eta-640x800.png`, `single-running-eta-360x800.png`: ETA wrap check.
- `measurements.json`: all 120 + 45 measurement rows and the zero-failure list.
