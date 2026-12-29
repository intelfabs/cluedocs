import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { AddSourcesResponse, PreviewSourcesResponse } from "../types";

const mocks = vi.hoisted(() => ({
  pickFolder: vi.fn(),
  pickFiles: vi.fn(),
  previewSources: vi.fn(),
  addSources: vi.fn(),
}));

vi.mock("../api", () => ({
  api: {
    previewSources: mocks.previewSources,
    addSources: mocks.addSources,
  },
  isTauriRuntime: () => false,
  pickFolder: mocks.pickFolder,
  pickFiles: mocks.pickFiles,
}));

import { AddSourcesCard } from "../components/AddSourcesCard";

function previewResponse(
  paths: string[],
  kind: "folder" | "file" = "folder",
): PreviewSourcesResponse {
  return {
    items: paths.map((input) => ({
      input,
      resolvedPath: input,
      kind,
      displayName: input.split(/[\\/]/).pop() ?? input,
      isNetwork: false,
      format: kind === "file" ? "pdf" : null,
      supportedCount: kind === "file" ? 1 : 3,
      unsupportedCount: 0,
      totalBytes: 512,
      warning: null,
      error: null,
    })),
    totalSupported: kind === "file" ? paths.length : 3,
    totalUnsupported: 0,
    validCount: paths.length,
  };
}

function addResponse(overrides: Partial<AddSourcesResponse> = {}): AddSourcesResponse {
  return {
    library: {
      id: "lib-1",
      name: "Research",
      createdAt: "2026-12-27T00:00:00.000Z",
      updatedAt: "2026-12-27T00:00:00.000Z",
      indexRevision: 0,
      sourceCount: 1,
      lastIndexedAt: null,
      coverage: {
        searchable: 0,
        noText: 0,
        encrypted: 0,
        corrupt: 0,
        unsupported: 0,
        excluded: 0,
        unavailable: 0,
        pending: 3,
        changed: 0,
        missing: 0,
        totalDocuments: 3,
        totalLocations: 0,
        totalBytes: 512,
      },
    },
    addedSources: [
      {
        id: "source-1",
        libraryId: "lib-1",
        kind: "folder",
        path: "C:\\Docs\\Research",
        displayName: "Research",
        includeSubfolders: true,
        isNetwork: false,
        lastStatus: "available",
        lastCheckedAt: null,
        lastError: null,
        createdAt: "2026-12-27T00:00:00.000Z",
      },
    ],
    skipped: [],
    totalAddedDocuments: 3,
    needsIndexing: true,
    ...overrides,
  };
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

describe("AddSourcesCard folder picker auto-add", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.pickFolder.mockResolvedValue(null);
    mocks.pickFiles.mockResolvedValue([]);
    mocks.previewSources.mockImplementation(async (paths: string[], includeSubfolders: boolean) => {
      void includeSubfolders;
      return previewResponse(paths, "folder");
    });
    mocks.addSources.mockResolvedValue(addResponse());
  });

  it("adds the chosen folder immediately using the current Include subfolders setting", async () => {
    mocks.pickFolder.mockResolvedValue("C:\\Docs\\Research");
    mocks.addSources.mockResolvedValue(addResponse());
    const onAdded = vi.fn();
    render(
      <AddSourcesCard libraryId="lib-1" libraryName="Research" onAdded={onAdded} />,
    );

    fireEvent.click(screen.getByRole("checkbox", { name: /Include subfolders/i }));
    expect(screen.getByRole("checkbox", { name: /Include subfolders/i })).not.toBeChecked();

    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: /Choose folder/ }));
    });

    await waitFor(() => expect(mocks.addSources).toHaveBeenCalledTimes(1));
    expect(mocks.addSources).toHaveBeenCalledWith({
      libraryId: "lib-1",
      libraryName: null,
      paths: ["C:\\Docs\\Research"],
      includeSubfolders: false,
    });
    expect(mocks.previewSources).not.toHaveBeenCalled();
    expect(onAdded).toHaveBeenCalledTimes(1);
    expect(onAdded).toHaveBeenCalledWith(expect.objectContaining({ needsIndexing: true }), false);
  });

  it("works during first-time setup when no library exists yet", async () => {
    mocks.pickFolder.mockResolvedValue("C:\\Docs\\NewLibrary");
    const result = addResponse({ needsIndexing: true });
    mocks.addSources.mockResolvedValue(result);
    const onAdded = vi.fn();
    render(<AddSourcesCard libraryId={null} onAdded={onAdded} />);

    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: /Choose folder/ }));
    });

    await waitFor(() => expect(mocks.addSources).toHaveBeenCalledTimes(1));
    expect(mocks.addSources).toHaveBeenCalledWith({
      libraryId: null,
      libraryName: null,
      paths: ["C:\\Docs\\NewLibrary"],
      includeSubfolders: true,
    });
    expect(onAdded).toHaveBeenCalledWith(result, true);
    // No extra press of the Add sources button was needed.
    expect(screen.getByRole("button", { name: /Add sources/i })).toBeInTheDocument();
  });

  it("does nothing when the native folder picker is cancelled", async () => {
    mocks.pickFolder.mockResolvedValue(null);
    const onAdded = vi.fn();
    const onError = vi.fn();
    render(
      <AddSourcesCard libraryId="lib-1" onAdded={onAdded} onError={onError} />,
    );

    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: /Choose folder/ }));
    });

    expect(mocks.pickFolder).toHaveBeenCalledTimes(1);
    expect(mocks.addSources).not.toHaveBeenCalled();
    expect(onAdded).not.toHaveBeenCalled();
    expect(onError).not.toHaveBeenCalled();
    expect(screen.queryByRole("alert")).toBeNull();
    expect(screen.getByRole("button", { name: /Choose folder/ })).toBeEnabled();
  });

  it("shows a busy state, blocks duplicate actions, and keeps the real error inline", async () => {
    mocks.pickFolder.mockResolvedValue("C:\\Docs\\Locked");
    const pending = deferred<AddSourcesResponse>();
    mocks.addSources.mockReturnValue(pending.promise);
    const onAdded = vi.fn();
    const onError = vi.fn();
    render(
      <AddSourcesCard libraryId="lib-1" onAdded={onAdded} onError={onError} />,
    );

    fireEvent.click(screen.getByRole("button", { name: /Choose folder/ }));
    await waitFor(() => expect(mocks.addSources).toHaveBeenCalledTimes(1));

    const chooseFolder = screen.getByRole("button", { name: /Choose folder/ });
    expect(chooseFolder).toBeDisabled();
    expect(screen.getByRole("button", { name: /Adding…/ })).toBeDisabled();
    expect(screen.getByRole("checkbox", { name: /Include subfolders/i })).toBeDisabled();
    expect(screen.getByRole("status")).toHaveTextContent(/Checking the folder and adding/i);

    // Clicking/choosing again while in flight must not submit a second time.
    fireEvent.click(chooseFolder);
    fireEvent.click(screen.getByRole("button", { name: /Add sources|Adding…/ }));
    expect(mocks.pickFolder).toHaveBeenCalledTimes(1);
    expect(mocks.addSources).toHaveBeenCalledTimes(1);

    await act(async () => {
      pending.reject(new Error("Access denied: folder is not readable"));
    });

    const alert = await screen.findByRole("alert");
    expect(alert).toHaveTextContent("Access denied: folder is not readable");
    expect(onError).toHaveBeenCalledWith("Access denied: folder is not readable");
    expect(onAdded).not.toHaveBeenCalled();
    expect(mocks.addSources).toHaveBeenCalledTimes(1);
    await waitFor(() => expect(screen.getByRole("button", { name: /Choose folder/ })).toBeEnabled());
    expect(screen.getByRole("button", { name: /Choose folder/ })).toBeEnabled();
    // The inline error remains visible (not cleared by a preview refresh).
    expect(screen.getByRole("alert")).toHaveTextContent("Access denied: folder is not readable");
    expect(screen.getByLabelText(/Folder or document path/i)).toHaveValue("");
  });

  it("does not auto-add typed or pasted paths and still previews before Add sources", async () => {
    const onAdded = vi.fn();
    render(<AddSourcesCard libraryId="lib-1" onAdded={onAdded} />);
    const input = screen.getByLabelText(/Folder or document path/i);
    fireEvent.change(input, { target: { value: "C:\\Docs\\Typed" } });

    await waitFor(() => expect(mocks.previewSources).toHaveBeenCalled());
    await waitFor(() =>
      expect(screen.getByRole("button", { name: /Add sources/i })).toBeEnabled(),
    );
    expect(mocks.addSources).not.toHaveBeenCalled();
    expect(onAdded).not.toHaveBeenCalled();

    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: /Add sources/i }));
    });
    await waitFor(() => expect(mocks.addSources).toHaveBeenCalledTimes(1));
    expect(mocks.addSources).toHaveBeenCalledWith({
      libraryId: "lib-1",
      libraryName: null,
      paths: ["C:\\Docs\\Typed"],
      includeSubfolders: true,
    });
  });

  it("does not auto-add Choose files selections and waits for the explicit Add button", async () => {
    mocks.pickFiles.mockResolvedValue(["C:\\Docs\\a.pdf", "C:\\Docs\\b.txt"]);
    mocks.previewSources.mockImplementation(async (paths: string[]) =>
      previewResponse(paths, "file"),
    );
    const onAdded = vi.fn();
    render(<AddSourcesCard libraryId="lib-1" onAdded={onAdded} />);

    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: /Choose files/ }));
    });

    await waitFor(() => expect(mocks.previewSources).toHaveBeenCalled());
    await waitFor(() =>
      expect(screen.getByRole("button", { name: /Add sources/i })).toBeEnabled(),
    );
    expect(mocks.addSources).not.toHaveBeenCalled();

    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: /Add sources/i }));
    });
    await waitFor(() => expect(mocks.addSources).toHaveBeenCalledTimes(1));
    expect(mocks.addSources).toHaveBeenCalledWith({
      libraryId: "lib-1",
      libraryName: null,
      paths: ["C:\\Docs\\a.pdf", "C:\\Docs\\b.txt"],
      includeSubfolders: true,
    });
  });

  it("does not auto-add dropped paths", async () => {
    const onAdded = vi.fn();
    const { container } = render(<AddSourcesCard libraryId="lib-1" onAdded={onAdded} />);
    const droppedFile = Object.assign(new File(["x"], "drop.pdf"), { path: "C:\\Docs\\drop.pdf" });
    fireEvent.drop(container.querySelector(".source-card")!, {
      dataTransfer: { files: [droppedFile] },
    });

    await waitFor(() => expect(mocks.previewSources).toHaveBeenCalled());
    await waitFor(() =>
      expect(screen.getByRole("button", { name: /Add sources/i })).toBeEnabled(),
    );
    expect(mocks.addSources).not.toHaveBeenCalled();
    expect(onAdded).not.toHaveBeenCalled();
  });

  it("ignores a slower earlier preview and adds only from the current preview", async () => {
    const slowOld = deferred<PreviewSourcesResponse>();
    mocks.previewSources.mockImplementation((paths: string[]) =>
      paths[0] === "C:\\Docs\\Old"
        ? slowOld.promise
        : Promise.resolve(previewResponse(paths, "folder")),
    );
    const onAdded = vi.fn();
    render(<AddSourcesCard libraryId="lib-1" onAdded={onAdded} />);
    const input = screen.getByLabelText(/Folder or document path/i);

    fireEvent.change(input, { target: { value: "C:\\Docs\\Old" } });
    await waitFor(() => expect(mocks.previewSources).toHaveBeenCalledTimes(1));
    fireEvent.change(input, { target: { value: "C:\\Docs\\New" } });
    await waitFor(() => expect(mocks.previewSources).toHaveBeenCalledTimes(2));
    await waitFor(() =>
      expect(screen.getByRole("button", { name: /Add sources/i })).toBeEnabled(),
    );

    await act(async () => {
      slowOld.resolve(previewResponse(["C:\\Docs\\Old"], "folder"));
      await slowOld.promise;
    });

    expect(screen.getByText("C:\\Docs\\New")).toBeTruthy();
    expect(screen.queryByText("C:\\Docs\\Old")).toBeNull();
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: /Add sources/i }));
    });
    await waitFor(() => expect(mocks.addSources).toHaveBeenCalledTimes(1));
    expect(mocks.addSources).toHaveBeenCalledWith({
      libraryId: "lib-1",
      libraryName: null,
      paths: ["C:\\Docs\\New"],
      includeSubfolders: true,
    });
  });

  it("keeps the latest toggle request current when an older reply resolves", async () => {
    const first = deferred<PreviewSourcesResponse>();
    const second = deferred<PreviewSourcesResponse>();
    const calls: Array<{ paths: string[]; includeSubfolders: boolean }> = [];
    mocks.previewSources.mockImplementation(
      (paths: string[], includeSubfolders: boolean) => {
        calls.push({ paths, includeSubfolders });
        return calls.length === 1 ? first.promise : second.promise;
      },
    );
    render(<AddSourcesCard libraryId="lib-1" onAdded={vi.fn()} />);
    const input = screen.getByLabelText(/Folder or document path/i);

    fireEvent.change(input, { target: { value: "C:\\Docs\\Toggle" } });
    await waitFor(() => expect(calls).toHaveLength(1));
    expect(calls[0].includeSubfolders).toBe(true);

    fireEvent.click(screen.getByRole("checkbox", { name: /Include subfolders/i }));
    await waitFor(() => expect(calls).toHaveLength(2));
    expect(calls[1].includeSubfolders).toBe(false);

    await act(async () => {
      first.resolve(previewResponse(["C:\\Docs\\Toggle"], "folder"));
      await first.promise;
    });
    expect(screen.getByRole("button", { name: /Add sources/i })).toBeDisabled();
    expect(screen.queryByText(/Top-level files only/)).toBeNull();

    await act(async () => {
      second.resolve(previewResponse(["C:\\Docs\\Toggle"], "folder"));
      await second.promise;
    });
    await waitFor(() =>
      expect(screen.getByRole("button", { name: /Add sources/i })).toBeEnabled(),
    );
    expect(screen.getByText(/Top-level files only/)).toBeTruthy();
  });

  it("ignores an old reply after the path is cleared or the card unmounts", async () => {
    const cleared = deferred<PreviewSourcesResponse>();
    const unmounted = deferred<PreviewSourcesResponse>();
    let call = 0;
    mocks.previewSources.mockImplementation(() => {
      call += 1;
      return call === 1 ? cleared.promise : unmounted.promise;
    });
    const onAdded = vi.fn();
    const { unmount } = render(<AddSourcesCard libraryId="lib-1" onAdded={onAdded} />);
    const input = screen.getByLabelText(/Folder or document path/i);

    fireEvent.change(input, { target: { value: "C:\\Docs\\Cleared" } });
    await waitFor(() => expect(mocks.previewSources).toHaveBeenCalledTimes(1));
    fireEvent.change(input, { target: { value: "" } });
    await act(async () => {
      cleared.resolve(previewResponse(["C:\\Docs\\Cleared"], "folder"));
      await cleared.promise;
    });
    expect(screen.getByRole("button", { name: /Add sources/i })).toBeDisabled();
    expect(screen.queryByText("C:\\Docs\\Cleared")).toBeNull();

    fireEvent.change(input, { target: { value: "C:\\Docs\\Unmounted" } });
    await waitFor(() => expect(mocks.previewSources).toHaveBeenCalledTimes(2));
    unmount();
    await act(async () => {
      unmounted.resolve(previewResponse(["C:\\Docs\\Unmounted"], "folder"));
      await unmounted.promise;
    });
    expect(mocks.addSources).not.toHaveBeenCalled();
    expect(onAdded).not.toHaveBeenCalled();
  });

  it("coalesces a burst of typed paths into one preview for the latest path", async () => {
    render(<AddSourcesCard libraryId="lib-1" onAdded={vi.fn()} />);
    const input = screen.getByLabelText(/Folder or document path/i);

    fireEvent.change(input, { target: { value: "C:\\Docs\\A" } });
    fireEvent.change(input, { target: { value: "C:\\Docs\\AB" } });
    fireEvent.change(input, { target: { value: "C:\\Docs\\ABC" } });

    await waitFor(() => expect(mocks.previewSources).toHaveBeenCalledTimes(1));
    expect(mocks.previewSources).toHaveBeenCalledWith(["C:\\Docs\\ABC"], true);
    await waitFor(() =>
      expect(screen.getByRole("button", { name: /Add sources/i })).toBeEnabled(),
    );
    expect(screen.getByText("C:\\Docs\\ABC")).toBeTruthy();
  });
});
