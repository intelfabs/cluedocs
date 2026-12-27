# Third-party notices for ClueDocs 0.2.4

ClueDocs' original source code, interface design, documentation, icons, and synthetic fixtures are released under the MIT License (see [`LICENSE`](LICENSE)).

This file summarizes third-party components. A complete resolved inventory with declared licences is in [`docs/DEPENDENCY_INVENTORY.md`](docs/DEPENDENCY_INVENTORY.md). PDFium’s licence texts are bundled unmodified under `src-tauri/resources/pdfium/`.

## Bundled native engine: PDFium

| Item | Detail |
|---|---|
| Component | `pdfium.dll` (Windows x64), PDFium 144.0.7543.0 |
| Source | `pdfium-binaries` release `chromium/7543`, <https://github.com/bblanchon/pdfium-binaries/releases/tag/chromium%2F7543> |
| Bundled file SHA-256 | `6B963C2BE9CACBAA0C0C7F4BF6D20D2FD16729EBDAA9989978B0F7B119C1C1CB` |
| Size | 5,787,136 bytes |
| Packaging licence | MIT (Copyright 2014–2025 Benoit Blanchon), text in `src-tauri/resources/pdfium/LICENSE` |
| PDFium project licence | BSD-3-Clause style licence plus component notices in `src-tauri/resources/pdfium/licenses/` |
| Included third-party notices | Abseil, AGG, fast_float, FreeType, ICU, Little CMS, libjpeg-turbo, OpenJPEG, libpng, libtiff, LLVM libc, zlib |
| Changes | None. The DLL is redistributed byte-for-byte from the upstream archive. |

ClueDocs uses PDFium only for in-process text extraction from user-selected PDFs. No AGPL or commercial PDF engine is bundled.

## Rust crates

Direct dependencies; exact transitive versions are in `docs/DEPENDENCY_INVENTORY.md`.

| Crate | Resolved version | Licence |
|---|---|---|
| `chardetng` | 0.1.17 | Apache-2.0 OR MIT |
| `chrono` | 0.4.46 | MIT OR Apache-2.0 |
| `csv` | 1.4.0 | Unlicense OR MIT |
| `dunce` | 1.0.5 | CC0-1.0 OR MIT-0 OR Apache-2.0 |
| `encoding_rs` | 0.8.44 | (Apache-2.0 OR MIT) AND BSD-3-Clause |
| `pdfium-render` | 0.8.37 | MIT OR Apache-2.0 |
| `quick-xml` | 0.37.5 (direct) | MIT |
| `rusqlite` | 0.32.1, `bundled` feature | MIT; bundled SQLite is public domain |
| `serde` / `serde_json` | 1.0.230 / 1.0.157 | MIT OR Apache-2.0 |
| `sha2` | 0.10.9 | MIT OR Apache-2.0 |
| `thiserror` | 2.0.24 | MIT OR Apache-2.0 |
| `url` | 2.5.9 | MIT OR Apache-2.0 |
| `uuid` | 1.30.0 | Apache-2.0 OR MIT |
| `zip` | 2.6.1 (`deflate` only) | MIT |
| `tauri`, `tauri-build` | 2.13.1 / 2.8.1 | Apache-2.0 OR MIT |
| `tauri-plugin-dialog` | 2.9.0 | Apache-2.0 OR MIT |
| `tauri-plugin-clipboard-manager` | 2.5.0 | Apache-2.0 OR MIT |
| `open` | 5.4.5 | MIT |
| `tempfile` (tests only) | 3.x | MIT OR Apache-2.0 |

Tauri's Rust graph includes Windows bindings, `wry`, `tao`, `webview2-com`, Tokio, and supporting crates; their declared licences are listed in the inventory. No Tauri trademark is used to imply endorsement.

## JavaScript packages

Bundled into the interface:

| Package | Resolved version | Licence |
|---|---|---|
| `react`, `react-dom` | 18.3.1 | MIT |
| `scheduler` | transitive | MIT |
| `lucide-react` | 0.468.0 | ISC |
| `@tanstack/react-virtual` / `@tanstack/virtual-core` | 3.15.4 | MIT |
| `@tauri-apps/api` | 2.13.0 | Apache-2.0 OR MIT |
| `@tauri-apps/plugin-dialog` | 2.9.0 | Apache-2.0 OR MIT |
| `@tauri-apps/plugin-clipboard-manager` | 2.5.0 | Apache-2.0 OR MIT |

Build/test-only tools (not bundled in the app): Vite, TypeScript, `@vitejs/plugin-react`, `@tauri-apps/cli`, Vitest, jsdom, Testing Library, Playwright, and their transitive dependencies.

## Platform and build-time components

- **Microsoft Edge WebView2 Runtime** is a Microsoft system component used by Tauri to display the interface. It is not copied into this repository. Tauri's standard WebView2 bootstrapper handles installation when the runtime is absent. Use is governed by Microsoft's terms.
- **NSIS** and Tauri's installer templates build the Windows setup executable. They are build tools, not runtime libraries.
- **Python** is not shipped. `fixtures/tools/generate_synthetic.py` and `scripts/make_benchmark_corpus.py` are development helpers only. Synthetic fixtures use Python's standard library, Pillow (MIT-CMU) for the app icon at development time, and pypdf (BSD-3-Clause) only to password-encrypt one synthetic PDF. None of these Python packages are runtime dependencies.

## Fonts, motion, and assets

- Typography uses Windows system fonts (`Segoe UI Variable`, `Segoe UI`, `Georgia` fallbacks). No font files are redistributed.
- The ClueDocs mark and interface artwork other than Lucide icons are original to this project; see `scripts/make_icons.py`.
- Motion is original CSS (stage chip entrance, evidence-pane entrance, progress feedback, dialogs/toasts). No third-party motion assets are bundled.
- Synthetic documents mention fictional organisations only. They contain no real research, third-party report text, or personal data.
