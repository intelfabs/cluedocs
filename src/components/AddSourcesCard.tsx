import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { getCurrentWebview } from "@tauri-apps/api/webview";
import {
  Check,
  FilePlus2,
  FolderOpen,
  LoaderCircle,
  TriangleAlert,
  Upload,
  X,
} from "lucide-react";
import { api, isTauriRuntime, pickFiles, pickFolder } from "../api";
import type { AddSourcesResponse, PreviewSourcesResponse } from "../types";
import { errorMessage, formatBytes, plural } from "../utils";

interface AddSourcesCardProps {
  libraryId: string | null;
  libraryName?: string;
  autoFocus?: boolean;
  onAdded: (result: AddSourcesResponse, includeSubfolders: boolean) => void;
  onError?: (message: string) => void;
}

function looksLikeSupportedFile(path: string): boolean {
  return /\.(pdf|docx|txt|md|markdown)$/i.test(path.trim());
}

export function AddSourcesCard({
  libraryId,
  libraryName,
  autoFocus = false,
  onAdded,
  onError,
}: AddSourcesCardProps) {
  const [typedPath, setTypedPath] = useState("");
  const [pickedPaths, setPickedPaths] = useState<string[]>([]);
  const [includeSubfolders, setIncludeSubfolders] = useState(true);
  const [preview, setPreview] = useState<PreviewSourcesResponse | null>(null);
  const [previewing, setPreviewing] = useState(false);
  const [busyAction, setBusyAction] = useState<"picking" | "adding" | null>(null);
  const [inlineError, setInlineError] = useState<string | null>(null);
  const [dragging, setDragging] = useState(false);
  const inputRef = useRef<HTMLInputElement>(null);
  const submitLockRef = useRef(false);
  const pickerLockRef = useRef(false);
  const adding = busyAction === "adding";
  const picking = busyAction === "picking";
  const busy = busyAction !== null;

  useEffect(() => {
    if (autoFocus) {
      const timer = window.setTimeout(() => inputRef.current?.focus(), 80);
      return () => window.clearTimeout(timer);
    }
  }, [autoFocus]);

  const paths = useMemo(() => {
    if (pickedPaths.length > 0) return pickedPaths;
    const trimmed = typedPath.trim();
    return trimmed ? [trimmed] : [];
  }, [pickedPaths, typedPath]);
  const pathsKey = paths.join("\u0000");

  useEffect(() => {
    if (paths.length === 0) {
      setPreview(null);
      setPreviewing(false);
      return;
    }
    let cancelled = false;
    setPreviewing(true);
    setInlineError(null);
    const timer = window.setTimeout(async () => {
      try {
        const result = await api.previewSources(paths, includeSubfolders);
        if (!cancelled) {
          setPreview(result);
          setPreviewing(false);
        }
      } catch (error) {
        if (!cancelled) {
          setPreview(null);
          setPreviewing(false);
          setInlineError(errorMessage(error));
        }
      }
    }, 280);
    return () => {
      cancelled = true;
      window.clearTimeout(timer);
    };
    // pathsKey captures the meaningful identity of paths.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [pathsKey, includeSubfolders]);

  const applyDroppedPaths = useCallback((dropped: string[]) => {
    if (submitLockRef.current || pickerLockRef.current) return;
    const clean = dropped.map((item) => item.trim()).filter(Boolean);
    if (clean.length === 0) return;
    setInlineError(null);
    if (clean.length === 1) {
      setPickedPaths([]);
      setTypedPath(clean[0]);
    } else {
      setTypedPath("");
      setPickedPaths(clean);
    }
  }, []);

  useEffect(() => {
    if (!isTauriRuntime()) return;
    let unlisten: (() => void) | undefined;
    let disposed = false;
    getCurrentWebview()
      .onDragDropEvent((event) => {
        if (event.payload.type === "enter" || event.payload.type === "over") {
          setDragging(true);
        } else if (event.payload.type === "leave") {
          setDragging(false);
        } else if (event.payload.type === "drop") {
          setDragging(false);
          applyDroppedPaths(event.payload.paths);
        }
      })
      .then((dispose) => {
        if (disposed) dispose();
        else unlisten = dispose;
      })
      .catch(() => undefined);
    return () => {
      disposed = true;
      unlisten?.();
    };
  }, [applyDroppedPaths]);

  // Single guarded submission path shared by the explicit "Add sources" action
  // and the native folder picker's automatic add. The ref blocks synchronous
  // double-clicks before React has rendered the busy state.
  const submitPaths = async (
    pathsToAdd: string[],
    subfolders: boolean,
    options: { requirePreview: boolean },
  ): Promise<boolean> => {
    const clean = pathsToAdd.map((path) => path.trim()).filter(Boolean);
    if (clean.length === 0 || submitLockRef.current || pickerLockRef.current) return false;
    if (options.requirePreview) {
      if (previewing) return false;
      if (!preview || preview.validCount === 0) {
        setInlineError(
          preview?.items.find((item) => item.error)?.error ??
            "Enter a valid folder or document path before adding.",
        );
        return false;
      }
    }
    submitLockRef.current = true;
    setBusyAction("adding");
    setInlineError(null);
    try {
      const result = await api.addSources({
        libraryId,
        libraryName: null,
        paths: clean,
        includeSubfolders: subfolders,
      });
      setTypedPath("");
      setPickedPaths([]);
      setPreview(null);
      onAdded(result, subfolders);
      return true;
    } catch (error) {
      const message = errorMessage(error);
      setInlineError(message);
      onError?.(message);
      return false;
    } finally {
      submitLockRef.current = false;
      setBusyAction(null);
    }
  };

  const chooseFolder = async () => {
    if (pickerLockRef.current || submitLockRef.current) return;
    pickerLockRef.current = true;
    setBusyAction("picking");
    let selected: string | null = null;
    try {
      selected = await pickFolder();
    } catch (error) {
      pickerLockRef.current = false;
      setBusyAction(null);
      setInlineError(errorMessage(error));
      return;
    }
    pickerLockRef.current = false;
    if (!selected) {
      // Cancelling the native picker is a no-op.
      setBusyAction(null);
      return;
    }
    // Choosing a folder is the final confirmation: add it directly with the
    // current "Include subfolders" setting, including during first-time setup.
    setPickedPaths([]);
    setTypedPath("");
    setPreview(null);
    await submitPaths([selected], includeSubfolders, { requirePreview: false });
  };

  const chooseFiles = async () => {
    if (pickerLockRef.current || submitLockRef.current) return;
    pickerLockRef.current = true;
    setBusyAction("picking");
    try {
      const selected = await pickFiles();
      pickerLockRef.current = false;
      if (selected.length > 0) {
        setTypedPath("");
        setPickedPaths(selected);
        setInlineError(null);
      }
      setBusyAction(null);
    } catch (error) {
      pickerLockRef.current = false;
      setBusyAction(null);
      setInlineError(errorMessage(error));
    }
  };

  const add = async () => {
    if (paths.length === 0 || previewing || adding || picking || pickerLockRef.current) return;
    await submitPaths(paths, includeSubfolders, { requirePreview: true });
  };

  const validItems = preview?.items.filter((item) => !item.error) ?? [];
  const invalidItems = preview?.items.filter((item) => item.error) ?? [];
  const totalUnsupported = preview?.totalUnsupported ?? 0;
  const canAdd =
    paths.length > 0 && (preview?.validCount ?? 0) > 0 && !previewing && !busy;

  return (
    <div
      className={`source-card ${dragging ? "is-dragging" : ""}`}
      aria-busy={busy ? "true" : undefined}
      onDragOver={(event) => {
        if (!isTauriRuntime()) {
          event.preventDefault();
          setDragging(true);
        }
      }}
      onDragLeave={(event) => {
        if (event.currentTarget === event.target) setDragging(false);
      }}
      onDrop={(event) => {
        if (isTauriRuntime()) return;
        event.preventDefault();
        setDragging(false);
        const files = Array.from(event.dataTransfer.files) as (File & { path?: string })[];
        const dropped = files.map((file) => file.path).filter((path): path is string => !!path);
        if (dropped.length > 0) applyDroppedPaths(dropped);
      }}
    >
      <div className="source-card-top">
        <label className="field-label" htmlFor="source-path">
          Folder or document path
        </label>
        <span className="field-hint">PDF, DOCX, TXT, Markdown</span>
      </div>
      <div className="path-entry-row">
        <div className="path-input-wrap">
          <FolderOpen size={18} aria-hidden="true" />
          <input
            id="source-path"
            ref={inputRef}
            className="path-input"
            type="text"
            value={pickedPaths.length > 0 ? "" : typedPath}
            disabled={pickedPaths.length > 0 || busy}
            onChange={(event) => {
              if (busy) return;
              if (pickedPaths.length > 0) setPickedPaths([]);
              setTypedPath(event.target.value);
            }}
            onKeyDown={(event) => {
              if (event.key === "Enter") {
                event.preventDefault();
                void add();
              }
            }}
            placeholder={
              pickedPaths.length > 0
                ? `${pickedPaths.length} selected file${pickedPaths.length === 1 ? "" : "s"}`
                : "C:\\Users\\Name\\Documents\\Research"
            }
            autoComplete="off"
            spellCheck={false}
            aria-describedby="source-path-help"
          />
          {(typedPath || pickedPaths.length > 0) && (
            <button
              className="input-clear"
              aria-label="Clear selected paths"
              disabled={busy}
              onClick={() => {
                setTypedPath("");
                setPickedPaths([]);
                setPreview(null);
                setInlineError(null);
                inputRef.current?.focus();
              }}
            >
              <X size={15} />
            </button>
          )}
        </div>
        <button className="button button-primary add-button" onClick={() => void add()} disabled={!canAdd}>
          {adding ? <LoaderCircle size={17} className="spin" /> : <FilePlus2 size={17} />}
          {adding ? "Adding…" : "Add sources"}
        </button>
      </div>
      {pickedPaths.length > 0 && (
        <div className="picked-paths" aria-label="Selected files">
          {pickedPaths.slice(0, 4).map((path) => (
            <span className="picked-chip" key={path} title={path}>
              {path.split(/[\\/]/).pop()}
            </span>
          ))}
          {pickedPaths.length > 4 && <span className="picked-more">+{pickedPaths.length - 4} more</span>}
        </div>
      )}
      <div className="picker-row">
        <button
          className="button button-secondary"
          onClick={() => void chooseFolder()}
          disabled={busy}
        >
          {picking ? <LoaderCircle size={17} className="spin" /> : <FolderOpen size={17} />}{" "}
          {picking ? "Choosing…" : "Choose folder…"}
        </button>
        <button
          className="button button-secondary"
          onClick={() => void chooseFiles()}
          disabled={busy}
        >
          <FilePlus2 size={17} /> Choose files…
        </button>
        <label className="checkbox-inline">
          <input
            type="checkbox"
            checked={includeSubfolders}
            onChange={(event) => setIncludeSubfolders(event.target.checked)}
            disabled={busy}
          />
          <span>Include subfolders</span>
        </label>
      </div>
      <div className="drop-hint" aria-hidden={!dragging}>
        <Upload size={15} />
        <span>
          {dragging
            ? "Drop folders or documents to select them"
            : "…or drag and drop folders and supported documents here"}
        </span>
      </div>
      <p id="source-path-help" className="field-help">
        {pickedPaths.length > 0
          ? "You can refine this selection before adding it."
          : "Choosing a folder adds it right away. Typed or pasted paths, dropped items, and chosen files preview before you press Add sources."}
      </p>

      {busy && (
        <div className="source-preview preview-loading" role="status">
          <LoaderCircle size={16} className="spin" />
          {picking
            ? "Waiting for the native picker…"
            : "Checking the folder and adding it to your library…"}
        </div>
      )}

      {previewing && paths.length > 0 && (
        <div className="source-preview preview-loading" role="status">
          <LoaderCircle size={16} className="spin" /> Checking path and counting documents…
        </div>
      )}

      {!previewing && preview && (
        <div className="source-preview" aria-live="polite">
          {validItems.map((item) => (
            <div className="preview-item" key={item.input}>
              <div className="preview-item-head">
                <span className="status-dot success" aria-hidden="true">
                  <Check size={13} />
                </span>
                <div className="preview-path">
                  <span className="eyebrow">Resolved path</span>
                  <code title={item.resolvedPath ?? item.input}>{item.resolvedPath}</code>
                </div>
                <span className="kind-badge">
                  {item.kind === "folder" ? "Folder" : "Document"}
                </span>
              </div>
              <div className="preview-meta">
                {item.kind === "folder" ? (
                  <>
                    <strong>{plural(item.supportedCount, "supported document")}</strong>
                    {item.unsupportedCount > 0 && (
                      <span> · {plural(item.unsupportedCount, "other file")} not searchable</span>
                    )}
                    {item.totalBytes > 0 && <span> · {formatBytes(item.totalBytes)}</span>}
                  </>
                ) : (
                  <>
                    <strong>Single document</strong>
                    <span> · {formatBytes(item.totalBytes)}</span>
                  </>
                )}
                {item.kind === "folder" && !includeSubfolders && (
                  <span> · Top-level files only</span>
                )}
              </div>
              {item.warning && (
                <div className="inline-note note-warning">
                  <TriangleAlert size={15} /> {item.warning}
                </div>
              )}
            </div>
          ))}
          {validItems.length > 1 && (
            <div className="preview-total">
              {plural(preview.validCount, "source")} ready ·{" "}
              {plural(preview.totalSupported, "supported document")}
              {totalUnsupported > 0 && ` · ${plural(totalUnsupported, "unsupported file")} will be listed only`}
            </div>
          )}
          {invalidItems.map((item) => (
            <div className="inline-note note-error" key={item.input} role="alert">
              <TriangleAlert size={15} />
              <span>{item.error}</span>
            </div>
          ))}
        </div>
      )}
      {inlineError && (
        <div className="inline-note note-error" role="alert">
          <TriangleAlert size={15} />
          <span>{inlineError}</span>
        </div>
      )}
      <p className="source-privacy-line">
        {libraryName
          ? `These sources are added to “${libraryName}”. `
          : ""}
        Originals stay untouched. Nothing is uploaded and nothing is scanned until you add a source.
      </p>
    </div>
  );
}
