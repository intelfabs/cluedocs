import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  invoke: vi.fn(),
  open: vi.fn(),
  save: vi.fn(),
  writeText: vi.fn(),
}));

vi.mock("@tauri-apps/api/core", () => ({ invoke: mocks.invoke }));
vi.mock("@tauri-apps/plugin-dialog", () => ({ open: mocks.open, save: mocks.save }));
vi.mock("@tauri-apps/plugin-clipboard-manager", () => ({ writeText: mocks.writeText }));

import { api } from "../api";

beforeEach(() => {
  vi.clearAllMocks();
});

describe("api.revealInFolder", () => {
  it("invokes the narrow reveal_in_folder command with only the indexed document ID", async () => {
    mocks.invoke.mockResolvedValue({
      method: "explorer-select",
      path: "C:\\案卷\\共享, 报告 (1).pdf",
    });

    await expect(api.revealInFolder("doc-共享-1")).resolves.toEqual({
      method: "explorer-select",
      path: "C:\\案卷\\共享, 报告 (1).pdf",
    });

    expect(mocks.invoke).toHaveBeenCalledTimes(1);
    expect(mocks.invoke).toHaveBeenCalledWith("reveal_in_folder", { documentId: "doc-共享-1" });
    // Only the ID crosses the boundary: no path, name, relative path or page.
    const [, args] = mocks.invoke.mock.calls[0] as [string, Record<string, unknown>];
    expect(Object.keys(args)).toEqual(["documentId"]);
    // Revealing is not opening, dialog access, or clipboard access.
    expect(mocks.open).not.toHaveBeenCalled();
    expect(mocks.save).not.toHaveBeenCalled();
    expect(mocks.writeText).not.toHaveBeenCalled();
  });

  it("propagates missing-file and launch errors to the caller for the error toast", async () => {
    const missing =
      "Couldn't show this file in its folder: The original file is no longer at its indexed location. Refresh the index or relink its source.";
    mocks.invoke.mockRejectedValueOnce(missing);
    await expect(api.revealInFolder("doc-missing")).rejects.toBe(missing);

    const launchFailure =
      "Couldn't show this file in its folder: Windows Explorer couldn't select this file (HRESULT 0x80004005).";
    mocks.invoke.mockRejectedValueOnce(launchFailure);
    await expect(api.revealInFolder("doc-launch")).rejects.toBe(launchFailure);

    expect(mocks.invoke.mock.calls).toEqual([
      ["reveal_in_folder", { documentId: "doc-missing" }],
      ["reveal_in_folder", { documentId: "doc-launch" }],
    ]);
  });

  it("keeps the existing open commands unchanged", async () => {
    mocks.invoke.mockResolvedValue({ method: "default", path: "C:\\docs\\a.pdf" });

    await api.openOriginal("doc-1");
    await api.openPdfPage("doc-1", 12);

    expect(mocks.invoke.mock.calls).toEqual([
      ["open_original", { documentId: "doc-1" }],
      ["open_pdf_page", { documentId: "doc-1", page: 12 }],
    ]);
  });
});
