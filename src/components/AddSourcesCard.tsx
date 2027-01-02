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
import type { AddSourcesResponse, PathPreview, PreviewSourcesResponse } from "../types";
import type { LibrarySummary } from "../types";
import {
  type AddDestination,
  type AddScopeKind,
  deriveProposedName,
  destinationActionLabel,
  libraryDisplayLabels,
  libraryLabelForId,
  previewRequestKey,
  previewSignature,
  shortLibraryId,
  validateLibraryName,
} from "../sourceFlow";
import { errorMessage, formatBytes, plural } from "../utils";
import "../styles/source-flow.css";

const PREVIEW_DEBOUNCE_MS = 280;

interface AddSourcesCardProps {
  /** Every existing library, used for destination options, labels and overlap warnings. */
  libraries: LibrarySummary[];
  /**
   * Entry context. `library` (default) starts at `currentLibraryId`; a
   * `new-library` entry or an empty library list starts by creating a library;
   * `all-libraries` starts with no destination selected. With no libraries the
   * first-run flow creates the first library and shows no destination selector.
   */
  scopeKind?: AddScopeKind;
  /** Physical library the dialog was opened from (default in `library` context). */
  currentLibraryId?: string | null;
  autoFocus?: boolean;
  onAdded: (result: AddSourcesResponse, includeSubfolders: boolean) => void;
  onError?: (message: string) => void;
  /**
   * Reports the commit phase around the `add_sources` request itself (not
   * picking or revalidation), so the host dialog can lock dismissal once the
   * write is dispatched and release it when the request settles.
   */
  onAddingChange?: (adding: boolean) => void;
}

function zeroSupportedFolder(item: PathPreview): boolean {
  return !item.error && item.kind === "folder" && item.supportedCount === 0;
}

export function AddSourcesCard({
  libraries,
  scopeKind = "library",
  currentLibraryId = null,
  autoFocus = false,
  onAdded,
  onError,
  onAddingChange,
}: AddSourcesCardProps) {
  const firstRun = libraries.length === 0;

  const [destination, setDestination] = useState<AddDestination | null>(() => {
    if (firstRun) return { kind: "create" };
    if (scopeKind === "new-library") return { kind: "create" };
    if (scopeKind === "all-libraries") return null;
    if (currentLibraryId) return { kind: "existing", libraryId: currentLibraryId };
    return null;
  });

  const [typedPath, setTypedPath] = useState("");
  const [pickedPaths, setPickedPaths] = useState<string[]>([]);
  const [includeSubfolders, setIncludeSubfolders] = useState(true);
  const [preview, setPreview] = useState<PreviewSourcesResponse | null>(null);
  const [previewKey, setPreviewKey] = useState<string | null>(null);
  const [previewing, setPreviewing] = useState(false);
  const [previewTick, setPreviewTick] = useState(0);
  const [name, setName] = useState("");
  const [nameDirty, setNameDirty] = useState(false);
  const [nameEditCount, setNameEditCount] = useState(0);
  const [needsReconfirm, setNeedsReconfirm] = useState(false);
  const [busyAction, setBusyAction] = useState<"picking" | "checking" | "adding" | null>(null);
  const [inlineError, setInlineError] = useState<string | null>(null);
  const [dragging, setDragging] = useState(false);

  const inputRef = useRef<HTMLInputElement>(null);
  const submitLockRef = useRef(false);
  const pickerLockRef = useRef(false);
  const requestSeqRef = useRef(0);
  const nameDirtyRef = useRef(false);
  // Live/draft generation for this mounted card. Closing the dialog unmounts
  // it; nothing queued behind an await may then commit sources, start
  // indexing or report a result as if the cancelled draft were still open.
  const liveRef = useRef(true);
  const addingNotifiedRef = useRef(false);
  const onAddingChangeRef = useRef(onAddingChange);
  onAddingChangeRef.current = onAddingChange;

  const notifyAdding = useCallback((adding: boolean) => {
    if (addingNotifiedRef.current === adding) return;
    addingNotifiedRef.current = adding;
    onAddingChangeRef.current?.(adding);
  }, []);

  useEffect(() => {
    liveRef.current = true;
    return () => {
      liveRef.current = false;
      if (addingNotifiedRef.current) {
        addingNotifiedRef.current = false;
        onAddingChangeRef.current?.(false);
      }
    };
  }, []);

  const adding = busyAction === "adding";
  const checking = busyAction === "checking";
  const picking = busyAction === "picking";
  const busy = busyAction !== null;

  const labels = useMemo(() => libraryDisplayLabels(libraries), [libraries]);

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

  const destinationLibrary =
    destination?.kind === "existing"
      ? libraries.find((library) => library.id === destination.libraryId)
      : undefined;
  // Physical-library dialogs offer the destination they opened from plus
  // create; all-libraries and new-library entries offer every existing
  // library. If the bound library vanished, fall back to the full list so the
  // other libraries (or create) remain reachable.
  const optionLibraries =
    scopeKind === "library" && !firstRun && destinationLibrary
      ? [destinationLibrary]
      : libraries;
  const destinationUsable =
    destination?.kind === "create" ||
    (destination?.kind === "existing" && destinationLibrary !== undefined);

  // Identity of the preview this draft needs: resolved paths, subfolder
  // setting and the destination bound by id (never a label).
  const requestKey = previewRequestKey(paths, includeSubfolders, destination);

  // Any input, subfolder or destination change resets the reconfirm state.
  useEffect(() => {
    setNeedsReconfirm(false);
  }, [requestKey]);

  // Preview requests are keyed by paths + subfolders + bound destination. Every
  // run (and every name edit / explicit re-check) invalidates older replies so
  // a stale preview can never be displayed or committed against.
  useEffect(() => {
    requestSeqRef.current += 1;
    const seq = requestSeqRef.current;
    if (paths.length === 0 || destination === null || !destinationUsable) {
      setPreview(null);
      setPreviewKey(null);
      setPreviewing(false);
      return;
    }
    let cancelled = false;
    const snapshotPaths = paths;
    const snapshotSubfolders = includeSubfolders;
    const snapshotKey = requestKey;
    const destinationId = destination.kind === "existing" ? destination.libraryId : null;
    const createMode = destination.kind === "create";
    setPreviewing(true);
    setInlineError(null);
    const timer = window.setTimeout(async () => {
      try {
        const result = await api.previewSources(snapshotPaths, snapshotSubfolders, destinationId);
        if (cancelled || !liveRef.current || requestSeqRef.current !== seq) return;
        setPreview(result);
        setPreviewKey(snapshotKey);
        setPreviewing(false);
        if (createMode && !nameDirtyRef.current) {
          setName(deriveProposedName(result.items));
        }
      } catch (error) {
        if (cancelled || !liveRef.current || requestSeqRef.current !== seq) return;
        setPreview(null);
        setPreviewKey(null);
        setPreviewing(false);
        setInlineError(errorMessage(error));
      }
    }, PREVIEW_DEBOUNCE_MS);
    return () => {
      cancelled = true;
      window.clearTimeout(timer);
    };
    // requestKey captures paths, subfolders and destination; nameEditCount and
    // previewTick only re-check that same key.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [requestKey, destinationUsable, nameEditCount, previewTick]);

  const visiblePreview = preview !== null && previewKey === requestKey ? preview : null;
  const nameFieldShown = destination?.kind === "create" && !firstRun;
  const nameError = nameFieldShown ? validateLibraryName(name) : null;
  const destinationReady =
    destination === null
      ? false
      : destination.kind === "create"
        ? firstRun || validateLibraryName(name) === null
        : destinationLibrary !== undefined;

  const destinationText =
    destination?.kind === "existing"
      ? destinationLibrary
        ? (labels.get(destinationLibrary.id) ?? destinationLibrary.name)
        : `Unavailable library (${shortLibraryId(destination.libraryId)})`
      : null;

  const actionLabel = destinationActionLabel({
    destination,
    firstRun,
    destinationLabel: destinationText,
    libraryName: name,
    addableCount: visiblePreview ? visiblePreview.addableCount : null,
  });

  const canAdd =
    paths.length > 0 &&
    destinationReady &&
    visiblePreview !== null &&
    visiblePreview.addableCount > 0 &&
    !previewing &&
    !busy;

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

  const resetCommittedDraft = () => {
    nameDirtyRef.current = false;
    setName("");
    setNameDirty(false);
    setTypedPath("");
    setPickedPaths([]);
    setPreview(null);
    setPreviewKey(null);
    setNeedsReconfirm(false);
  };

  /**
   * The first-run native folder shortcut: the ONLY immediate-add exception.
   * It never runs once a library exists, and it always sends the first-run
   * default name (libraryName: null) so the backend derives it from the folder.
   */
  const addFirstRunImmediately = async (
    selectedPath: string,
    subfolders: boolean,
  ): Promise<boolean> => {
    if (!liveRef.current || submitLockRef.current || pickerLockRef.current) return false;
    submitLockRef.current = true;
    setBusyAction("adding");
    notifyAdding(true);
    setInlineError(null);
    try {
      const result = await api.addSources({
        libraryId: null,
        libraryName: null,
        paths: [selectedPath],
        includeSubfolders: subfolders,
      });
      // The card was cancelled/unmounted while the request was in flight:
      // never report into the closed dialog.
      if (!liveRef.current) return false;
      resetCommittedDraft();
      onAdded(result, subfolders);
      return true;
    } catch (error) {
      if (!liveRef.current) return false;
      const message = errorMessage(error);
      setInlineError(message);
      onError?.(message);
      return false;
    } finally {
      submitLockRef.current = false;
      notifyAdding(false);
      if (liveRef.current) setBusyAction(null);
    }
  };

  /**
   * Single guarded commit path for typed, pasted, dropped, chosen-file and
   * (non-first-run) chosen-folder sources. It synchronously blocks double
   * submits, then re-preflights the exact destination and paths. A changed
   * signature updates the preview and asks for a second explicit confirm
   * instead of adding; the destination is never substituted.
   */
  const commitWithRevalidation = async (): Promise<void> => {
    if (!liveRef.current || submitLockRef.current || pickerLockRef.current) return;
    if (busy || previewing) return;
    const clean = paths.map((path) => path.trim()).filter(Boolean);
    if (clean.length === 0) return;

    const destAtClick = destination;
    if (!destAtClick) {
      setInlineError("Choose an existing library or create a new one before adding sources.");
      return;
    }
    if (destAtClick.kind === "existing") {
      if (!libraries.some((library) => library.id === destAtClick.libraryId)) {
        setInlineError("The selected library is no longer available. Choose another destination.");
        return;
      }
    } else if (!firstRun) {
      const nameProblem = validateLibraryName(name);
      if (nameProblem) {
        setInlineError(nameProblem);
        return;
      }
    }
    const shown = visiblePreview;
    if (!shown || shown.addableCount === 0) {
      setInlineError(
        shown?.skipped[0]?.reason ??
          shown?.items.find((item) => item.error)?.error ??
          "There are no sources to add yet. Enter a valid folder or document path.",
      );
      return;
    }

    const subAtClick = includeSubfolders;
    const nameAtClick = name.trim();
    const destinationIdAtClick = destAtClick.kind === "existing" ? destAtClick.libraryId : null;
    submitLockRef.current = true;
    setBusyAction("checking");
    setInlineError(null);
    try {
      let fresh: PreviewSourcesResponse;
      try {
        fresh = await api.previewSources(clean, subAtClick, destinationIdAtClick);
      } catch (error) {
        if (!liveRef.current) return;
        // Destination may have disappeared or the sources became unreadable:
        // update the preview, keep the draft, and never submit.
        setPreview(null);
        setPreviewKey(null);
        setNeedsReconfirm(true);
        setInlineError(errorMessage(error));
        return;
      }
      // Cancellation boundary: closing the dialog while the revalidation
      // preview is pending must write nothing and report nothing.
      if (!liveRef.current) return;
      const freshKey = previewRequestKey(clean, subAtClick, destAtClick);
      setPreview(fresh);
      setPreviewKey(freshKey);
      if (destAtClick.kind === "create" && !firstRun && !nameDirtyRef.current) {
        setName(deriveProposedName(fresh.items));
      }
      if (previewSignature(fresh) !== previewSignature(shown)) {
        setNeedsReconfirm(true);
        return;
      }
      setNeedsReconfirm(false);
      if (!liveRef.current) return;
      setBusyAction("adding");
      // From this synchronous point the add request is dispatched: the host
      // may lock dialog dismissal until the request settles and reports.
      notifyAdding(true);
      const result = await api.addSources(
        destAtClick.kind === "existing"
          ? {
              libraryId: destAtClick.libraryId,
              libraryName: null,
              paths: clean,
              includeSubfolders: subAtClick,
            }
          : {
              libraryId: null,
              libraryName: firstRun ? null : nameAtClick,
              paths: clean,
              includeSubfolders: subAtClick,
          },
      );
      if (!liveRef.current) return;
      resetCommittedDraft();
      onAdded(result, subAtClick);
    } catch (error) {
      if (!liveRef.current) return;
      const message = errorMessage(error);
      setInlineError(message);
      onError?.(message);
    } finally {
      submitLockRef.current = false;
      notifyAdding(false);
      if (liveRef.current) setBusyAction(null);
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
      if (liveRef.current) {
        setBusyAction(null);
        setInlineError(errorMessage(error));
      }
      return;
    }
    pickerLockRef.current = false;
    if (!liveRef.current) return;
    setBusyAction(null);
    if (!selected) {
      // Cancelling the native picker is a no-op and writes nothing.
      return;
    }
    setInlineError(null);
    setNeedsReconfirm(false);
    if (firstRun) {
      await addFirstRunImmediately(selected, includeSubfolders);
      return;
    }
    // Every other entry context only selects the folder; the preview below and
    // an explicit confirmation decide whether it is added.
    setTypedPath("");
    setPickedPaths([selected]);
  };

  const chooseFiles = async () => {
    if (pickerLockRef.current || submitLockRef.current) return;
    pickerLockRef.current = true;
    setBusyAction("picking");
    try {
      const selected = await pickFiles();
      pickerLockRef.current = false;
      if (!liveRef.current) return;
      if (selected.length > 0) {
        setTypedPath("");
        setPickedPaths(selected);
        setInlineError(null);
        setNeedsReconfirm(false);
      }
      setBusyAction(null);
    } catch (error) {
      pickerLockRef.current = false;
      if (!liveRef.current) return;
      setBusyAction(null);
      setInlineError(errorMessage(error));
    }
  };

  const handleNameChange = (value: string) => {
    if (busy) return;
    nameDirtyRef.current = true;
    setNameDirty(true);
    setName(value);
    setNeedsReconfirm(false);
    setInlineError(null);
    // Invalidates any in-flight preview reply and re-checks the same preview
    // key without replacing the typed name.
    setNameEditCount((count) => count + 1);
  };

  const chooseDestination = (next: AddDestination | null) => {
    if (busy) return;
    setDestination(next);
    setNeedsReconfirm(false);
    setInlineError(null);
  };

  const checkAgain = () => {
    if (busy) return;
    setNeedsReconfirm(false);
    setInlineError(null);
    setPreviewTick((tick) => tick + 1);
  };

  const validItems = visiblePreview?.items.filter((item) => !item.error) ?? [];
  const invalidItems = visiblePreview?.items.filter((item) => item.error) ?? [];
  const invalidInputs = new Set(invalidItems.map((item) => item.input));
  const skippedItems = visiblePreview?.skipped.filter((skip) => !invalidInputs.has(skip.input)) ?? [];
  const zeroSupportedFolders = validItems.filter(zeroSupportedFolder);
  const overlapGroups = useMemo(() => {
    const groups = new Map<string, { libraryId: string; label: string; documents: string[] }>();
    for (const overlap of visiblePreview?.overlaps ?? []) {
      let group = groups.get(overlap.libraryId);
      if (!group) {
        group = {
          libraryId: overlap.libraryId,
          label: libraryLabelForId(libraries, overlap.libraryId, labels),
          documents: [],
        };
        groups.set(overlap.libraryId, group);
      }
      group.documents.push(overlap.displayName);
    }
    return Array.from(groups.values());
  }, [visiblePreview, libraries, labels]);

  const existingDestinationPhrase =
    destination?.kind === "existing" && destinationText
      ? `“${destinationText}”`
      : "this new library";

  const privacyDestination =
    destination === null
      ? "Choose a destination before adding sources. "
      : destination.kind === "existing"
        ? destinationLibrary
          ? `These sources are added to “${destinationText}”. `
          : "The selected destination is unavailable. "
        : firstRun
          ? "These sources create your first library. "
          : "These sources create a new library. ";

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
      {!firstRun && (
        <fieldset className="destination-picker" disabled={busy}>
          <legend className="field-label">Destination</legend>
          <div className="destination-options">
            {optionLibraries.map((library) => {
              const label = labels.get(library.id) ?? library.name;
              const selected =
                destination?.kind === "existing" && destination.libraryId === library.id;
              return (
                <label
                  key={library.id}
                  className={`destination-option${selected ? " is-selected" : ""}`}
                >
                  <input
                    type="radio"
                    name="source-destination"
                    value={library.id}
                    checked={selected}
                    aria-label={`Add to ${label}`}
                    disabled={busy}
                    onChange={() => chooseDestination({ kind: "existing", libraryId: library.id })}
                  />
                  <span className="destination-option-text">
                    <span className="destination-option-title">{`Add to ${label}`}</span>
                    <span className="destination-option-meta">
                      {plural(library.coverage.searchable, "searchable document")}
                    </span>
                  </span>
                </label>
              );
            })}
            <label
              className={`destination-option${
                destination?.kind === "create" ? " is-selected" : ""
              }`}
            >
              <input
                type="radio"
                name="source-destination"
                value="__create__"
                checked={destination?.kind === "create"}
                aria-label="Create a new library"
                disabled={busy}
                onChange={() => chooseDestination({ kind: "create" })}
              />
              <span className="destination-option-text">
                <span className="destination-option-title">Create a new library</span>
                <span className="destination-option-meta">
                  Its own searches, sources and index
                </span>
              </span>
            </label>
          </div>
          {destination === null && (
            <p className="field-help destination-hint" role="note">
              Choose an existing library or create a new one before adding sources.
            </p>
          )}
          {destination?.kind === "existing" && destinationLibrary === undefined && (
            <div className="inline-note note-warning" role="note">
              <TriangleAlert size={15} />
              <span>
                The selected library is no longer available. Choose another destination.
              </span>
            </div>
          )}
          {nameFieldShown && (
            <div className="destination-name-field">
              <label className="field-label" htmlFor="new-library-name">
                New library name
              </label>
              <input
                id="new-library-name"
                className="text-input"
                type="text"
                value={name}
                disabled={busy}
                onChange={(event) => handleNameChange(event.target.value)}
                placeholder="Name this library"
                autoComplete="off"
                spellCheck={false}
                aria-invalid={nameError ? true : undefined}
                aria-describedby="new-library-name-help"
              />
              <p
                id="new-library-name-help"
                className={`field-help${nameError ? " destination-name-error" : ""}`}
              >
                {nameError ??
                  (nameDirty
                    ? "This name will be used for the new library."
                    : "Suggested from the first chosen folder or file. Type to change it.")}
              </p>
            </div>
          )}
        </fieldset>
      )}
      {firstRun && (
        <p className="source-first-run-note">
          This creates your first library. Choosing a folder adds it right away; other inputs
          preview before you confirm.
        </p>
      )}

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
                void commitWithRevalidation();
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
                setPreviewKey(null);
                setInlineError(null);
                setNeedsReconfirm(false);
                inputRef.current?.focus();
              }}
            >
              <X size={15} />
            </button>
          )}
        </div>
        <button
          className="button button-primary add-button"
          onClick={() => void commitWithRevalidation()}
          disabled={!canAdd}
        >
          {adding ? <LoaderCircle size={17} className="spin" /> : <FilePlus2 size={17} />}
          {adding ? "Adding…" : actionLabel}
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
            onChange={(event) => {
              setIncludeSubfolders(event.target.checked);
              setNeedsReconfirm(false);
            }}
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
        {firstRun
          ? "Choosing a folder adds it right away and creates your first library. Typed or pasted paths, dropped items, and chosen files preview before you confirm."
          : "Choose a folder or files, type or paste a path, or drop items. Nothing is added until you review the preview and confirm the destination."}
      </p>

      {busy && (
        <div className="source-preview preview-loading" role="status">
          <LoaderCircle size={16} className="spin" />
          {picking
            ? "Waiting for the native picker…"
            : adding
              ? destination?.kind === "create"
                ? "Creating the library and adding its sources…"
                : "Adding the sources to the library…"
              : "Checking the destination and your sources again…"}
        </div>
      )}

      {previewing && paths.length > 0 && (
        <div className="source-preview preview-loading" role="status">
          <LoaderCircle size={16} className="spin" /> Checking path and counting documents…
        </div>
      )}

      {visiblePreview && (
        <div className="source-preview" aria-live="polite">
          {validItems.map((item, index) => (
            <div className="preview-item" key={`${item.input}-${index}`}>
              <div className="preview-item-head">
                <span className="status-dot success" aria-hidden="true">
                  <Check size={13} />
                </span>
                <div className="preview-path">
                  <span className="eyebrow">Resolved path</span>
                  <code title={item.resolvedPath ?? item.input}>
                    {item.resolvedPath ?? item.input}
                  </code>
                </div>
                <span className="kind-badge">
                  {item.kind === "folder" ? "Folder" : "Document"}
                </span>
              </div>
              <div className="preview-meta">
                {zeroSupportedFolder(item) ? (
                  <>
                    <strong>No supported documents found yet</strong>
                    {item.unsupportedCount > 0 && (
                      <span> · {plural(item.unsupportedCount, "other file")} not searchable</span>
                    )}
                  </>
                ) : item.kind === "folder" ? (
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
          {zeroSupportedFolders.length > 0 && (
            <div className="inline-note note-info source-result-note">
              <TriangleAlert size={15} />
              <span>
                This folder is valid but contains no supported documents yet. It can still be
                added as a source and will be picked up when documents appear.
              </span>
            </div>
          )}
          <div className="preview-total">
            <div className="preview-summary-line">
              <strong>{plural(visiblePreview.addableCount, "source")} to add</strong>
              <span> · {plural(visiblePreview.validCount, "valid source")}</span>
              <span> · {plural(visiblePreview.totalSupported, "supported document")} discovered</span>
              <span> · {plural(visiblePreview.newDocumentCount, "new document")}</span>
            </div>
            <div className="preview-summary-line">
              <span>
                {plural(visiblePreview.existingDocumentCount, "existing document")} already in{" "}
                {existingDestinationPhrase}
              </span>
              {visiblePreview.totalUnsupported > 0 && (
                <span>
                  {" "}
                  · {plural(visiblePreview.totalUnsupported, "unsupported file")} not searchable
                </span>
              )}
            </div>
          </div>
          {visiblePreview.overlapDocumentCount > 0 && (
            <div className="inline-note note-warning overlap-warning" role="note">
              <TriangleAlert size={15} />
              <div>
                <strong>
                  {plural(visiblePreview.overlapDocumentCount, "document")} also in another library.
                </strong>{" "}
                Adding these sources will not change the other libraries.
                {overlapGroups.length > 0 && (
                  <ul className="overlap-list">
                    {overlapGroups.map((group) => (
                      <li key={group.libraryId}>
                        <span className="overlap-library">{group.label}</span>:{" "}
                        {group.documents.join(", ")}
                      </li>
                    ))}
                  </ul>
                )}
              </div>
            </div>
          )}
          {skippedItems.length > 0 && (
            <div className="skipped-list">
              <div className="skipped-title">{plural(skippedItems.length, "source")} skipped</div>
              {skippedItems.map((skip, index) => (
                <div className="inline-note note-muted" key={`${skip.input}-${index}`}>
                  <TriangleAlert size={15} />
                  <span>
                    <code>{skip.input}</code> — {skip.reason}
                  </span>
                </div>
              ))}
            </div>
          )}
          {visiblePreview.addableCount === 0 && (
            <div className="inline-note note-info">
              <TriangleAlert size={15} />
              <span>
                {visiblePreview.validCount === 0
                  ? "Nothing can be added yet: this is not a valid folder or supported document."
                  : "Nothing new to add: every valid source is already in this library or duplicated in this selection."}
              </span>
            </div>
          )}
          {invalidItems.map((item, index) => (
            <div className="inline-note note-error" key={`${item.input}-${index}`} role="alert">
              <TriangleAlert size={15} />
              <span>{item.error}</span>
            </div>
          ))}
        </div>
      )}

      {needsReconfirm && (
        <div className="inline-note note-warning source-reconfirm" role="status">
          <TriangleAlert size={15} />
          <span>
            Sources or destination changed — review and confirm again. Nothing has been added yet.
            {!visiblePreview && (
              <button
                type="button"
                className="button button-quiet button-small source-recheck"
                onClick={checkAgain}
                disabled={busy}
              >
                Check again
              </button>
            )}
          </span>
        </div>
      )}

      {inlineError && (
        <div className="inline-note note-error" role="alert">
          <TriangleAlert size={15} />
          <span>{inlineError}</span>
        </div>
      )}

      <p className="source-privacy-line">
        {privacyDestination}Originals stay untouched. Nothing is uploaded and nothing is scanned
        until you add a source.
      </p>
    </div>
  );
}
