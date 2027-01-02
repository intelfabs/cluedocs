import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { listen } from "@tauri-apps/api/event";
import {
  AlertCircle,
  Check,
  ChevronDown,
  Copy,
  Download,
  FileCode2,
  FileSpreadsheet,
  FileText,
  Info,
  ListTree,
  LoaderCircle,
  Pencil,
  RotateCcw,
  Trash2,
  Undo2,
  X,
} from "lucide-react";
import {
  api,
  copyToClipboard,
  isTauriRuntime,
  pickCopyDestination,
  pickFileForRelink,
  pickFolderForRelink,
  pickSaveDestination,
} from "./api";
import { AddSourcesCard } from "./components/AddSourcesCard";
import { CombinedHome } from "./components/CombinedHome";
import { CombinedRefreshPanel } from "./components/CombinedRefreshPanel";
import { CombinedWorkspaceHeader } from "./components/CombinedWorkspaceHeader";
import { ContextMenu } from "./components/ContextMenu";
import { ConfirmDialog, Modal } from "./components/Modal";
import { CoverageModal } from "./components/CoverageModal";
import { EmptyState } from "./components/EmptyState";
import { EvidencePane, type SelectedHit } from "./components/EvidencePane";
import { IndexProgressCard } from "./components/IndexProgressCard";
import { LibraryHome } from "./components/LibraryHome";
import { RenameDialog } from "./components/RenameDialog";
import { ResultsList } from "./components/ResultsList";
import { SearchComposer, type SearchComposerScope } from "./components/SearchComposer";
import { SearchTree } from "./components/SearchTree";
import { Sidebar } from "./components/Sidebar";
import { ToastStack, type ToastMessage } from "./components/Toast";
import { WorkspaceHeader } from "./components/WorkspaceHeader";
import bootMarkUrl from "../src-tauri/icons/128x128.png";
import {
  anchorContextMenuToTrigger,
  isEditableTextTarget,
  resolveContextMenuTrigger,
  type ContextMenuModel,
} from "./contextMenu";
import { descendantStageIds } from "./treeModel";
import { IndexRunTracker } from "./indexLifecycle";
import { sourceDialogCopy, type AddScopeKind } from "./sourceFlow";
import type { ResultsListSnapshot } from "./resultsView";
import { clearSessionTreeViewStores } from "./treeViewState";
import "./styles/source-flow.css";
import "./styles/combined.css";
import {
  buildLibraryBadgeNames,
  combinedNavSummary,
  effectiveActiveScope,
  normalizeActiveScope,
  resolveCombinedOverview,
} from "./combinedScope";
import {
  CombinedRefreshQueue,
  type CombinedRefreshState,
} from "./combinedRefresh";
import { libraryOwnerLabels } from "./resultCards";
import type {
  ActiveScope,
  AddSourcesResponse,
  BlockPreview,
  Bootstrap,
  CombinedOverview,
  DocumentHitGroup,
  DocumentSummary,
  ExportKind,
  IndexProgress,
  IndexStatus,
  InvestigationDetail,
  LibraryDetail,
  LibrarySummary,
  SearchMode,
  SearchRequest,
  SearchTarget,
  Source,
  StageResult,
} from "./types";
import {
  dateStamp,
  errorMessage,
  formatBytes,
  formatDate,
  modeLabel,
  plural,
  slugify,
} from "./utils";

type Banner = { text: string; tone: "info" | "notice" } | null;
type ConfirmState =
  | { kind: "delete-library" }
  | {
      kind: "delete-branch";
      investigationId: string;
      stageId: string;
      query: string;
      branchCount: number;
      remainingBranchCount: number;
      investigationName: string;
    }
  | {
      kind: "delete-investigation";
      investigationId: string;
      name: string;
      branchCount: number;
    }
  | { kind: "remove-source"; source: Source }
  | null;
type RenameTarget =
  | { kind: "library"; id: string; name: string }
  | { kind: "investigation"; id: string; name: string }
  | null;

type AddDialogKind = "add-source" | "new-library";
type AddDialogState = {
  /** Remount key: every open is a fresh draft. */
  key: number;
  kind: AddDialogKind;
  scopeKind: AddScopeKind;
  /** Physical library the dialog was opened from (default in `library` context). */
  libraryId: string | null;
};
type WaitingIndex = {
  libraryId: string;
  libraryName: string;
  /**
   * Attempt sequence at the moment the notice was raised. Attempts already in
   * flight then (including a pre-existing run for this destination) are not
   * "new runs"; only a start accepted after this sequence clears the notice.
   */
  baselineAttemptSeq: number;
};

const EMPTY_INDEX_STATUS: IndexStatus = { running: false, libraryId: null, lastProgress: null };

/** Successful confirmations and completed index runs leave after three seconds. */
export const SUCCESS_DISMISS_MS = 3000;
const INFO_TOAST_MS = 4800;
const ERROR_TOAST_MS = 9000;

function toastTimeoutMs(tone: ToastMessage["tone"]): number {
  if (tone === "success") return SUCCESS_DISMISS_MS;
  if (tone === "error") return ERROR_TOAST_MS;
  return INFO_TOAST_MS;
}

/** Insert or replace one committed library summary by id, never by name. */
function upsertLibrarySummary(
  libraries: readonly LibrarySummary[],
  committed: LibrarySummary,
): LibrarySummary[] {
  if (!libraries.some((library) => library.id === committed.id)) {
    return [...libraries, committed];
  }
  return libraries.map((library) => (library.id === committed.id ? committed : library));
}

function progressInitial(libraryId: string): IndexProgress {
  return {
    libraryId,
    phase: "preparing",
    total: 0,
    completed: 0,
    unchanged: 0,
    indexed: 0,
    noText: 0,
    skippedOther: 0,
    failed: 0,
    removed: 0,
    currentName: null,
    elapsedMs: 0,
    message: "Checking your sources…",
  };
}

function terminalPhase(phase: IndexProgress["phase"]): boolean {
  return phase === "complete" || phase === "cancelled" || phase === "error";
}

function narrowButtonLabel(count: number): string {
  if (count === 1) return "Find within this 1 document";
  return `Find within these ${count} documents`;
}

function nestedBranchPhrase(count: number): string {
  return count === 1 ? "its 1 nested branch" : `its ${count} nested branches`;
}

function branchDeletedToast(target: {
  query: string;
  investigationName: string;
  branchCount: number;
  remainingBranchCount: number;
}): string {
  if (target.remainingBranchCount <= 0) {
    if (target.branchCount === 1) {
      return `Deleted the last branch “${target.query}” and removed the saved search “${target.investigationName}”. Indexed documents stay searchable.`;
    }
    return `Deleted “${target.query}” and ${nestedBranchPhrase(
      target.branchCount - 1,
    )}, and removed the now-empty saved search “${
      target.investigationName
    }”. Indexed documents stay searchable.`;
  }
  if (target.branchCount === 1) {
    return `Deleted “${target.query}” from “${target.investigationName}”. Other branches and indexed documents stay.`;
  }
  return `Deleted “${target.query}” and ${nestedBranchPhrase(
    target.branchCount - 1,
  )} from “${target.investigationName}”. Other branches and indexed documents stay.`;
}

function useMediaQuery(query: string): boolean {
  const read = () =>
    typeof window !== "undefined" && typeof window.matchMedia === "function"
      ? window.matchMedia(query).matches
      : false;
  const [matches, setMatches] = useState(read);
  useEffect(() => {
    if (typeof window === "undefined" || typeof window.matchMedia !== "function") return;
    const media = window.matchMedia(query);
    const onChange = () => setMatches(media.matches);
    onChange();
    media.addEventListener("change", onChange);
    return () => media.removeEventListener("change", onChange);
  }, [query]);
  return matches;
}

function prefersReducedMotion(): boolean {
  return (
    typeof window !== "undefined" &&
    typeof window.matchMedia === "function" &&
    window.matchMedia("(prefers-reduced-motion: reduce)").matches
  );
}

export default function App() {
  const [booting, setBooting] = useState(true);
  const [bootError, setBootError] = useState<string | null>(null);
  const [appVersion, setAppVersion] = useState("0.4.1");
  const [pdfiumAvailable, setPdfiumAvailable] = useState(true);
  const [pdfiumMessage, setPdfiumMessage] = useState("");
  const [libraries, setLibraries] = useState<LibrarySummary[]>([]);
  /** One-shot request to bring a just-committed destination row into view. */
  const [revealLibrary, setRevealLibrary] = useState<{ id: string; nonce: number } | null>(null);
  const [investigations, setInvestigations] = useState<Bootstrap["investigations"]>([]);
  const [activeLibrary, setActiveLibrary] = useState<LibraryDetail | null>(null);
  /** Explicit workspace scope reported by bootstrap; never inferred from a null library. */
  const [activeScope, setActiveScope] = useState<ActiveScope>({ kind: "empty" });
  const [combinedOverview, setCombinedOverview] = useState<CombinedOverview | null>(null);
  const [combinedRefresh, setCombinedRefresh] = useState<CombinedRefreshState | null>(null);
  const [activeInv, setActiveInv] = useState<InvestigationDetail | null>(null);
  const [stageResult, setStageResult] = useState<StageResult | null>(null);
  const [activeStageId, setActiveStageId] = useState<string | null>(null);
  const [loadingStage, setLoadingStage] = useState(false);

  const [query, setQuery] = useState("");
  const [mode, setMode] = useState<SearchMode>("exact");
  const [matchCase, setMatchCase] = useState(false);
  const [editing, setEditing] = useState(false);
  const [searchBusy, setSearchBusy] = useState(false);
  const [globalBusy, setGlobalBusy] = useState(false);

  const [indexStatus, setIndexStatus] = useState<IndexStatus>(EMPTY_INDEX_STATUS);
  const [progress, setProgress] = useState<IndexProgress | null>(null);
  const [progressVisible, setProgressVisible] = useState(false);
  const [startingIndex, setStartingIndex] = useState<string | null>(null);
  const indexBusyRef = useRef(false);

  const [addDialog, setAddDialog] = useState<AddDialogState | null>(null);
  // True only while an add_sources request is in flight. The dialog cannot be
  // dismissed in that window, so the committed result always reaches the app
  // (refresh, indexing/waiting and reporting).
  const [addCommitting, setAddCommitting] = useState(false);
  const [waitingIndex, setWaitingIndex] = useState<WaitingIndex | null>(null);
  const [acceptedIndexStart, setAcceptedIndexStart] = useState<{
    attemptSeq: number;
    libraryId: string;
  } | null>(null);
  const addingOpen = addDialog !== null;
  const [detailsOpen, setDetailsOpen] = useState(false);
  const [issues, setIssues] = useState<DocumentSummary[]>([]);
  const [issuesLoading, setIssuesLoading] = useState(false);
  const [banner, setBanner] = useState<Banner>(null);
  const [toasts, setToasts] = useState<ToastMessage[]>([]);
  const [confirm, setConfirm] = useState<ConfirmState>(null);
  const [confirmBusy, setConfirmBusy] = useState(false);
  const [renameTarget, setRenameTarget] = useState<RenameTarget>(null);
  const [contextMenu, setContextMenu] = useState<ContextMenuModel | null>(null);

  const [selectedHit, setSelectedHit] = useState<SelectedHit | null>(null);
  const [evidenceClosing, setEvidenceClosing] = useState(false);
  const [selectedTreeDocumentId, setSelectedTreeDocumentId] = useState<string | null>(null);
  const [newStepArrival, setNewStepArrival] = useState<{ stageId: string; nonce: number } | null>(
    null,
  );
  const [treeDrawerOpen, setTreeDrawerOpen] = useState(false);
  const [preview, setPreview] = useState<BlockPreview | null>(null);
  const [previewLoading, setPreviewLoading] = useState(false);
  const [previewError, setPreviewError] = useState<string | null>(null);
  const [exportOpen, setExportOpen] = useState(false);
  const [exportBusy, setExportBusy] = useState(false);
  const [copyBusy, setCopyBusy] = useState(false);
  const [citationsBusy, setCitationsBusy] = useState(false);

  const searchInputRef = useRef<HTMLInputElement>(null);
  const treeTriggerRef = useRef<HTMLButtonElement>(null);
  const previewRequestRef = useRef(0);
  const closePreviewRef = useRef<() => void>(() => undefined);
  const resultsListSnapshotsRef = useRef<Map<string, ResultsListSnapshot>>(new Map());
  const evidenceCloseTimerRef = useRef<number | null>(null);
  const evidenceOpenerRef = useRef<HTMLElement | null>(null);
  const evidenceFocusTokenRef = useRef(0);
  const evidenceFocusCancelRef = useRef<(() => void) | null>(null);
  const newStepNonceRef = useRef(0);
  const toastIdRef = useRef(0);
  const toastTimersRef = useRef(new Map<number, number>());
  const indexRunsRef = useRef(new IndexRunTracker());
  const startAttemptSeqRef = useRef(0);
  const refreshRequestRef = useRef(0);
  /**
   * Orders every library-list response, across bootstrap, sidebar sync and an
   * optimistic commit. A response started before a newer commit or sync must
   * never replace the newer list, even if it finishes last.
   */
  const libraryListRequestRef = useRef(0);
  const libraryListAppliedRef = useRef(0);
  const revealLibraryNonceRef = useRef(0);
  const mountedRef = useRef(true);
  /** Selection/scope epoch: any newer scope or investigation invalidates older async replies. */
  const selectionEpochRef = useRef(0);
  /** Monotonic token for stage-view loads; a newer load or scope switch invalidates older ones. */
  const stageLoadSeqRef = useRef(0);
  /** Serializes scope/investigation activations so backend order matches click order. */
  const selectionChainRef = useRef<Promise<void>>(Promise.resolve());
  const librariesRef = useRef<LibrarySummary[]>([]);
  const activeScopeRef = useRef<ActiveScope>({ kind: "empty" });
  const startIndexNowRef = useRef<
    (libraryId: string, fromQueue?: boolean) => Promise<boolean>
  >(async () => false);
  const combinedSettledRef = useRef<(state: CombinedRefreshState) => void>(() => undefined);
  /** Library whose cancelled native job may still emit a trailing terminal event. */
  const cancelledJobRef = useRef<string | null>(null);
  const combinedQueueRef = useRef<CombinedRefreshQueue | null>(null);
  if (combinedQueueRef.current === null) {
    // Built once. Every callback reads the latest app functions through refs, so
    // the queue can live for the whole component lifetime without re-subscribing.
    combinedQueueRef.current = new CombinedRefreshQueue({
      startMember: (libraryId) => startIndexNowRef.current(libraryId, true),
      pauseMember: async (paused) => {
        await api.pauseIndex(paused);
      },
      cancelMember: async () => {
        await api.cancelIndex();
      },
      memberName: (libraryId) => {
        const found = librariesRef.current.find((library) => library.id === libraryId);
        return found ? found.name : null;
      },
      publish: (state) => {
        if (mountedRef.current) setCombinedRefresh(state);
      },
      onSettled: (state) => combinedSettledRef.current(state),
    });
  }
  const addDialogNonceRef = useRef(0);
  const contextMenuRef = useRef<ContextMenuModel | null>(null);
  const contextMenuNonceRef = useRef(0);
  const isNarrow = useMediaQuery("(max-width: 980px)");

  // Derived explicit scope. A combined workspace exists only with at least two
  // real member libraries; empty stays empty; a missing library id never means
  // combined.
  const effectiveScope = useMemo(
    () => effectiveActiveScope(activeScope, libraries),
    [activeScope, libraries],
  );
  const isCombined = effectiveScope.kind === "all_libraries";
  const activeLibraryId = effectiveScope.kind === "library" ? effectiveScope.library_id : null;
  const scopedLibrary =
    activeLibrary && activeLibraryId && activeLibrary.library.id === activeLibraryId
      ? activeLibrary
      : null;
  const overviewResolved = useMemo(
    () => (isCombined ? resolveCombinedOverview(combinedOverview, libraries) : null),
    [combinedOverview, isCombined, libraries],
  );
  const libraryBadgeNames = useMemo(() => buildLibraryBadgeNames(libraries), [libraries]);

  const cancelEvidenceFocusRestore = useCallback(() => {
    evidenceFocusTokenRef.current += 1;
    const cancel = evidenceFocusCancelRef.current;
    evidenceFocusCancelRef.current = null;
    if (cancel) cancel();
  }, []);

  const clearEvidence = useCallback(() => {
    previewRequestRef.current += 1;
    if (evidenceCloseTimerRef.current !== null) {
      window.clearTimeout(evidenceCloseTimerRef.current);
      evidenceCloseTimerRef.current = null;
    }
    cancelEvidenceFocusRestore();
    setEvidenceClosing(false);
    evidenceOpenerRef.current = null;
    setSelectedHit(null);
    setPreview(null);
    setPreviewLoading(false);
    setPreviewError(null);
  }, [cancelEvidenceFocusRestore]);

  // Keep refs current for async/queue callbacks that outlive a render.
  useEffect(() => {
    librariesRef.current = libraries;
  }, [libraries]);

  useEffect(() => {
    activeScopeRef.current = activeScope;
  }, [activeScope]);

  /**
   * A newer scope or investigation selection invalidates every older async
   * reply: bootstrap/refreshAll (request id + epoch), stage views (sequence +
   * epoch), searches, undo and delete responses all capture the epoch.
   */
  const invalidateSelections = useCallback(() => {
    selectionEpochRef.current += 1;
    stageLoadSeqRef.current += 1;
    refreshRequestRef.current += 1;
    setLoadingStage(false);
    return selectionEpochRef.current;
  }, []);

  const enqueueSelection = useCallback((task: () => Promise<void>) => {
    const run = selectionChainRef.current.then(task, task);
    selectionChainRef.current = run.catch(() => undefined);
    return run;
  }, []);

  const closeContextMenu = useCallback((restoreFocus = true) => {
    const current = contextMenuRef.current;
    contextMenuRef.current = null;
    setContextMenu(null);
    if (restoreFocus && current?.restoreFocus?.isConnected) {
      const target = current.restoreFocus;
      window.requestAnimationFrame(() => {
        if (!contextMenuRef.current && target.isConnected) {
          target.focus({ preventScroll: true });
        }
      });
    }
  }, []);

  const applyReplacementView = useCallback(
    (
      investigation: InvestigationDetail | null,
      nextStageId: string | null,
      nextStageResult: StageResult | null,
    ) => {
      closeContextMenu(false);
      setActiveInv(investigation);
      setActiveStageId(nextStageId);
      setStageResult(nextStageResult);
      setSelectedTreeDocumentId(null);
      setNewStepArrival(null);
      setEditing(false);
      setQuery("");
      setExportOpen(false);
      setBanner(
        investigation?.refreshNote
          ? { text: investigation.refreshNote, tone: "info" }
          : null,
      );
      clearEvidence();
    },
    [clearEvidence, closeContextMenu],
  );

  const closeTreeDrawer = useCallback((restoreFocus = true) => {
    setTreeDrawerOpen(false);
    if (restoreFocus) {
      window.requestAnimationFrame(() => treeTriggerRef.current?.focus({ preventScroll: true }));
    }
  }, []);

  useEffect(() => {
    if (!isNarrow) setTreeDrawerOpen(false);
  }, [isNarrow]);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      refreshRequestRef.current += 1;
      if (evidenceCloseTimerRef.current !== null) {
        window.clearTimeout(evidenceCloseTimerRef.current);
      }
      cancelEvidenceFocusRestore();
      for (const handle of toastTimersRef.current.values()) {
        window.clearTimeout(handle);
      }
      toastTimersRef.current.clear();
      // Search-tree disclosure preferences are session-only (in-memory) view
      // state for this mounted workspace. When the app itself unmounts the
      // session is over, so nothing may leak into a later mount.
      clearSessionTreeViewStores();
    };
  }, [cancelEvidenceFocusRestore]);

  useEffect(() => {
    if (!newStepArrival) return;
    const arrival = newStepArrival;
    const handle = window.setTimeout(() => {
      setNewStepArrival((current) =>
        current && current.nonce === arrival.nonce ? null : current,
      );
    }, 420);
    return () => window.clearTimeout(handle);
  }, [newStepArrival]);

  const clearToastTimer = useCallback((id: number) => {
    const handle = toastTimersRef.current.get(id);
    if (handle !== undefined) {
      window.clearTimeout(handle);
      toastTimersRef.current.delete(id);
    }
  }, []);

  const dismissToast = useCallback(
    (id: number) => {
      clearToastTimer(id);
      setToasts((previous) => previous.filter((toast) => toast.id !== id));
    },
    [clearToastTimer],
  );

  const addToast = useCallback(
    (message: string, tone: ToastMessage["tone"] = "info") => {
      const id = ++toastIdRef.current;
      const toast: ToastMessage = { id, message, tone };
      setToasts((previous) => {
        const next = [...previous.slice(-3), toast];
        // The visible queue is capped at four; clear timers for evicted toasts.
        for (const removed of previous) {
          if (!next.some((item) => item.id === removed.id)) {
            clearToastTimer(removed.id);
          }
        }
        return next;
      });
      const handle = window.setTimeout(() => {
        toastTimersRef.current.delete(id);
        setToasts((previous) => previous.filter((item) => item.id !== id));
      }, toastTimeoutMs(tone));
      toastTimersRef.current.set(id, handle);
    },
    [clearToastTimer],
  );

  const refreshAll = useCallback(async (preserveDraft: boolean) => {
    const requestId = ++refreshRequestRef.current;
    const libraryListRequest = ++libraryListRequestRef.current;
    const epochAtStart = selectionEpochRef.current;
    if (!mountedRef.current) return;
    const isCurrentRequest = () =>
      mountedRef.current &&
      refreshRequestRef.current === requestId &&
      selectionEpochRef.current === epochAtStart;

    let data: Bootstrap;
    try {
      data = await api.bootstrap();
    } catch (error) {
      if (isCurrentRequest()) throw error;
      return;
    }
    if (
      !isCurrentRequest() ||
      libraryListRequest < libraryListAppliedRef.current
    ) {
      return;
    }
    libraryListAppliedRef.current = libraryListRequest;

    setAppVersion(data.appVersion);
    setPdfiumAvailable(data.pdfiumAvailable);
    setPdfiumMessage(data.pdfiumMessage);
    setLibraries(data.libraries);
    librariesRef.current = data.libraries;
    setInvestigations(data.investigations);
    const scope = normalizeActiveScope(data);
    setActiveScope(scope);
    activeScopeRef.current = scope;
    setCombinedOverview(data.combinedOverview ?? null);
    setActiveLibrary(data.activeLibrary);
    setIndexStatus(data.indexStatus);
    if (data.indexStatus.lastProgress) setProgress(data.indexStatus.lastProgress);
    if (data.indexStatus.running) setProgressVisible(true);
    if (data.activeInvestigation && data.activeInvestigation.stages.length > 0) {
      const inv = data.activeInvestigation;
      const storedActive =
        inv.activeStageId && inv.stages.some((stage) => stage.id === inv.activeStageId)
          ? inv.activeStageId
          : null;
      setActiveInv(inv);
      setActiveStageId(storedActive);
      setSelectedTreeDocumentId(null);
      setNewStepArrival(null);
      if (!preserveDraft) {
        setEditing(false);
        setQuery("");
      }
      clearEvidence();
      setExportOpen(false);
      if (storedActive) {
        setLoadingStage(true);
        try {
          const view = await api.getStageView(storedActive);
          if (!isCurrentRequest()) return;
          setActiveInv(view.investigation);
          setStageResult(view.stageResult);
          setActiveStageId(view.investigation.activeStageId ?? storedActive);
          const note = view.notice ?? view.investigation.refreshNote;
          setBanner(note ? { text: note, tone: "info" } : null);
          setLoadingStage(false);
        } catch (error) {
          if (!isCurrentRequest()) return;
          setLoadingStage(false);
          throw error;
        }
      } else {
        setStageResult(null);
        setLoadingStage(false);
        setBanner(inv.refreshNote ? { text: inv.refreshNote, tone: "info" } : null);
      }
    } else {
      setActiveInv(null);
      setStageResult(null);
      setActiveStageId(null);
      setSelectedTreeDocumentId(null);
      setNewStepArrival(null);
      clearEvidence();
      if (!preserveDraft) {
        setEditing(false);
        setQuery("");
      }
    }
  }, [clearEvidence]);

  const syncSidebar = useCallback(async () => {
    const epoch = selectionEpochRef.current;
    const libraryListRequest = ++libraryListRequestRef.current;
    // A commit or a newer list request may land while this bootstrap is in
    // flight. Its stale reply must not overwrite that newer authoritative or
    // optimistic library state.
    const isStaleList = () => libraryListRequest < libraryListAppliedRef.current;
    try {
      const data = await api.bootstrap();
      if (!mountedRef.current || epoch !== selectionEpochRef.current || isStaleList()) return;
      libraryListAppliedRef.current = libraryListRequest;
      setLibraries(data.libraries);
      librariesRef.current = data.libraries;
      setInvestigations(data.investigations);
      // Only refresh the physical detail while the app is still in that same
      // library scope; a combined or newer scope must never be overwritten.
      const currentScope = activeScopeRef.current;
      if (
        data.activeLibrary &&
        currentScope.kind === "library" &&
        data.activeScope?.kind === "library" &&
        data.activeScope.library_id === currentScope.library_id
      ) {
        setActiveLibrary(data.activeLibrary);
      }
    } catch {
      // Sidebar sync errors should never interrupt the active investigation.
    }
  }, []);

  useEffect(() => {
    let alive = true;
    (async () => {
      try {
        await refreshAll(false);
      } catch (error) {
        if (alive) setBootError(errorMessage(error));
      } finally {
        if (alive) setBooting(false);
      }
    })();
    return () => {
      alive = false;
    };
  }, [refreshAll]);

  useEffect(() => {
    indexBusyRef.current = Boolean(startingIndex) || indexStatus.running;
  }, [startingIndex, indexStatus.running]);

  const reconcileAfterIndexRun = useCallback(() => {
    void refreshAll(true).catch((error) => {
      if (mountedRef.current) addToast(errorMessage(error), "error");
    });
  }, [refreshAll, addToast]);

  // The combined refresh queue settles exactly once per run (completed, failed
  // or cancelled). Only then does the workspace reconcile against committed
  // state; member terminal events in between never publish a partly refreshed
  // combined tree as final.
  useEffect(() => {
    combinedSettledRef.current = (state) => {
      if (!mountedRef.current) return;
      if (state.phase === "completed") {
        addToast(state.message ?? "All libraries refreshed.", "success");
      } else if (state.phase === "failed") {
        addToast(state.message ?? "Refreshing All libraries stopped.", "error");
      } else {
        addToast(state.message ?? "Refreshing All libraries cancelled.", "info");
      }
      reconcileAfterIndexRun();
    };
  }, [addToast, reconcileAfterIndexRun]);

  useEffect(() => {
    if (!isTauriRuntime()) return;
    let disposed = false;
    let unlistenProgress: (() => void) | undefined;
    let unlistenFinished: (() => void) | undefined;
    Promise.all([
      listen<IndexProgress>("index-progress", (event) => {
        const update = event.payload;
        const queueActive = combinedQueueRef.current?.isActive() ?? false;
        const queueState = combinedQueueRef.current?.getState() ?? null;
        // A cancelled queue stays active until the native worker reports that
        // member's terminal state, so that terminal is fed to the queue and its
        // settle reconcile runs once against committed state. Only a duplicate
        // or trailing terminal arriving after the queue has settled reaches
        // this suppression, and it must not trigger a second reconcile.
        const lateCancelledMember =
          !queueActive &&
          update.libraryId === cancelledJobRef.current &&
          queueState?.phase === "cancelled" &&
          queueState.members.some(
            (member) =>
              member.libraryId === update.libraryId && member.status === "cancelled",
          );
        const observation = indexRunsRef.current.observeProgress(
          update.libraryId,
          terminalPhase(update.phase),
        );
        if (!observation.accepted) return;
        refreshRequestRef.current += 1;
        setProgress(update);
        setProgressVisible(true);
        if (observation.terminal) {
          if (lateCancelledMember) cancelledJobRef.current = null;
          indexBusyRef.current = false;
          setIndexStatus({ running: false, libraryId: update.libraryId, lastProgress: update });
          setStartingIndex((current) => (current === update.libraryId ? null : current));
          if (queueActive) {
            // A combined queue member's terminal event must never trigger a
            // mid-queue workspace reconciliation: the queue reconciles once,
            // against committed state, after it completes/cancels/fails.
            combinedQueueRef.current?.observeProgress(update);
          } else if (observation.shouldReconcile && !lateCancelledMember) {
            reconcileAfterIndexRun();
          }
        } else {
          setStartingIndex((current) => (current === update.libraryId ? null : current));
          setIndexStatus({
            running: true,
            libraryId: update.libraryId,
            lastProgress: update,
          });
          if (queueActive) combinedQueueRef.current?.observeProgress(update);
        }
      }),
      listen<string>("index-finished", (event) => {
        const queueWasActive = combinedQueueRef.current?.isActive() ?? false;
        const queueState = combinedQueueRef.current?.getState() ?? null;
        const lateCancelledMember =
          event.payload === cancelledJobRef.current &&
          queueState?.phase === "cancelled" &&
          queueState.members.some(
            (member) => member.libraryId === event.payload && member.status === "cancelled",
          );
        const observation = indexRunsRef.current.observeFinished(event.payload);
        if (observation.settledWithoutTerminal) {
          refreshRequestRef.current += 1;
          indexBusyRef.current = false;
          setIndexStatus((current) =>
            current.libraryId === event.payload && current.running
              ? { ...current, running: false }
              : current,
          );
          setStartingIndex((current) => (current === event.payload ? null : current));
        }
        // Feed only a finish that actually settled an unterminated run to the
        // queue. A trailing finish for a run whose terminal progress was
        // already handled must not be mistaken for a newer run of the same
        // library (rapid retry or consecutive queue) finishing.
        if (queueWasActive && observation.settledWithoutTerminal) {
          combinedQueueRef.current?.observeFinished(event.payload);
        } else if (observation.shouldReconcile && !lateCancelledMember) {
          reconcileAfterIndexRun();
        }
        if (lateCancelledMember) cancelledJobRef.current = null;
      }),
    ])
      .then(([stopProgress, stopFinished]) => {
        if (disposed) {
          stopProgress();
          stopFinished();
        } else {
          unlistenProgress = stopProgress;
          unlistenFinished = stopFinished;
        }
      })
      .catch(() => undefined);
    return () => {
      disposed = true;
      unlistenProgress?.();
      unlistenFinished?.();
    };
  }, [reconcileAfterIndexRun]);

  // Load non-searchable file rows whenever the coverage dialog is open and
  // the library's index revision changes.
  useEffect(() => {
    if (!detailsOpen || !scopedLibrary) return;
    let cancelled = false;
    setIssuesLoading(true);
    api
      .listNonSearchable(scopedLibrary.library.id)
      .then((items) => {
        if (!cancelled) setIssues(items);
      })
      .catch((error) => {
        if (!cancelled) addToast(errorMessage(error), "error");
      })
      .finally(() => {
        if (!cancelled) setIssuesLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [detailsOpen, scopedLibrary?.library.id, scopedLibrary?.library.indexRevision, addToast]);

  const startIndexNow = useCallback(
    async (libraryId: string, fromQueue = false): Promise<boolean> => {
      if (!fromQueue && combinedQueueRef.current?.isActive()) {
        addToast(
          "Refreshing All libraries is in progress. Wait for it to finish or cancel it first.",
          "info",
        );
        return false;
      }
      if (indexBusyRef.current) {
        addToast("Indexing is already running. Wait for it to finish or cancel it first.", "info");
        return false;
      }
      // A fresh job for this library supersedes any late cancellation event
      // suppression left over from an earlier cancelled run.
      if (cancelledJobRef.current === libraryId) cancelledJobRef.current = null;
      closeContextMenu(false);
      // Every start attempt gets a sequence number at dispatch. The waiting
      // notice only clears on an ACCEPTED start whose sequence is newer than
      // the notice, so a failed retry or a pre-existing run cannot clear it.
      const attemptSeq = ++startAttemptSeqRef.current;
      const run = indexRunsRef.current.begin(libraryId);
      refreshRequestRef.current += 1;
      indexBusyRef.current = true;
      setStartingIndex(libraryId);
      setProgress(progressInitial(libraryId));
      setProgressVisible(true);
      try {
        await api.startIndex(libraryId);
        if (mountedRef.current) {
          setAcceptedIndexStart({ attemptSeq, libraryId });
        }
        if (!indexRunsRef.current.isCurrentPending(run.id)) return true;
        if (!mountedRef.current) return false;
        setIndexStatus({ running: true, libraryId, lastProgress: null });
        return true;
      } catch (error) {
        const wasCurrent = indexRunsRef.current.fail(run.id);
        if (!wasCurrent || !mountedRef.current) return false;
        setStartingIndex(null);
        indexBusyRef.current = false;
        setProgressVisible(false);
        addToast(errorMessage(error), "error");
        return false;
      }
    },
    [addToast, closeContextMenu],
  );

  useEffect(() => {
    startIndexNowRef.current = startIndexNow;
  }, [startIndexNow]);

  const handleSourcesAdded = useCallback(
    async (result: AddSourcesResponse) => {
      setAddDialog(null);
      const destinationName = result.library.name;
      // A library id that was not in the pre-add list means the backend created
      // it and already selected it; an existing destination never retargets
      // the workspace.
      const created = !librariesRef.current.some((library) => library.id === result.library.id);
      // The commit is authoritative and already durable. Surface it by id now,
      // before any bootstrap/index work, and invalidate every list request that
      // started earlier. Later authoritative refreshes still reconcile normally.
      const commitListRequest = ++libraryListRequestRef.current;
      libraryListAppliedRef.current = commitListRequest;
      setLibraries((current) => {
        const next = upsertLibrarySummary(current, result.library);
        librariesRef.current = next;
        return next;
      });
      revealLibraryNonceRef.current += 1;
      setRevealLibrary({ id: result.library.id, nonce: revealLibraryNonceRef.current });
      // From here the sources are committed. Preserve the actual result and
      // make the destination retriable with Retry indexing BEFORE any fallible
      // refresh: a failed bootstrap must never lose the committed counts, the
      // destination or the waiting/Retry state, and must never re-submit.
      if (result.needsIndexing) {
        setWaitingIndex({
          libraryId: result.library.id,
          libraryName: destinationName,
          baselineAttemptSeq: startAttemptSeqRef.current,
        });
      }
      let refreshError: unknown = null;
      try {
        await refreshAll(true);
      } catch (error) {
        // The commit succeeded; a refresh failure is reported separately and
        // never aborts indexing, waiting or the committed-result toast.
        refreshError = error;
      }
      let started = false;
      if (result.needsIndexing) {
        started = await startIndexNow(result.library.id);
        if (!started) {
          // The sources are committed. If the single index slot is busy or
          // start failed, keep the destination waiting with an explicit retry
          // that only starts indexing (never re-submits sources). The baseline
          // includes this failed/busy attempt and any still-in-flight
          // pre-existing run, so only a later accepted start clears it.
          setWaitingIndex({
            libraryId: result.library.id,
            libraryName: destinationName,
            baselineAttemptSeq: startAttemptSeqRef.current,
          });
        } else {
          setWaitingIndex((current) =>
            current && current.libraryId === result.library.id ? null : current,
          );
        }
      }
      const pieces = [
        created
          ? `Created library “${destinationName}” with ${plural(result.addedSources.length, "source")}`
          : `Added ${plural(result.addedSources.length, "source")} to “${destinationName}”`,
        `${plural(result.totalAddedDocuments, "document")} discovered`,
      ];
      if (result.skipped.length > 0) {
        pieces.push(`${plural(result.skipped.length, "selected path")} skipped`);
      }
      if (started) pieces.push("indexing started");
      else if (result.needsIndexing) pieces.push("indexing waiting to start");
      else if (result.totalAddedDocuments === 0) pieces.push("no new documents added");
      else pieces.push("no new text to index");
      addToast(pieces.join(" · "), "success");
      if (result.skipped.length > 0) {
        addToast(
          `${plural(result.skipped.length, "selected path")} skipped: ${result.skipped[0].reason}`,
          "info",
        );
      }
      if (refreshError) {
        addToast(
          `Committed to “${destinationName}”, but the workspace could not be refreshed: ${errorMessage(refreshError)}`,
          "error",
        );
      }
    },
    [refreshAll, startIndexNow, addToast],
  );

  /**
   * Clear transient view state that belongs to the previous scope/selection.
   * Durable saved searches, drafts in other scopes and library state stay put.
   */
  const resetViewForSelection = useCallback(() => {
    setActiveInv(null);
    setStageResult(null);
    setActiveStageId(null);
    setSelectedTreeDocumentId(null);
    setNewStepArrival(null);
    clearEvidence();
    setEditing(false);
    setQuery("");
    setBanner(null);
    setExportOpen(false);
  }, [clearEvidence]);

  const handleSelectLibrary = useCallback(
    (libraryId: string) => {
      closeContextMenu(false);
      const epoch = invalidateSelections();
      void enqueueSelection(async () => {
        if (epoch !== selectionEpochRef.current) return;
        try {
          await api.activateLibrary(libraryId);
        } catch (error) {
          if (epoch === selectionEpochRef.current) addToast(errorMessage(error), "error");
          return;
        }
        if (!mountedRef.current || epoch !== selectionEpochRef.current) return;
        resetViewForSelection();
        // Refresh outside the serialized activation chain: a slow bootstrap or
        // stage load for this scope must never block a newer scope selection.
        void refreshAll(true).catch((error) => {
          if (epoch === selectionEpochRef.current) addToast(errorMessage(error), "error");
        });
      });
    },
    [addToast, closeContextMenu, enqueueSelection, invalidateSelections, refreshAll, resetViewForSelection],
  );

  const handleSelectAllLibraries = useCallback(() => {
    closeContextMenu(false);
    if (libraries.length < 2) return;
    const epoch = invalidateSelections();
    void enqueueSelection(async () => {
      if (epoch !== selectionEpochRef.current) return;
      try {
        const overview = await api.activateAllLibraries();
        if (epoch !== selectionEpochRef.current) return;
        if (mountedRef.current) setCombinedOverview(overview ?? null);
      } catch (error) {
        if (epoch === selectionEpochRef.current) addToast(errorMessage(error), "error");
        return;
      }
      if (!mountedRef.current || epoch !== selectionEpochRef.current) return;
      resetViewForSelection();
      void refreshAll(true).catch((error) => {
        if (epoch === selectionEpochRef.current) addToast(errorMessage(error), "error");
      });
    });
  }, [
    addToast,
    closeContextMenu,
    enqueueSelection,
    invalidateSelections,
    libraries.length,
    refreshAll,
    resetViewForSelection,
  ]);

  const handleSelectInvestigation = useCallback(
    (investigationId: string) => {
      closeContextMenu(false);
      const epoch = invalidateSelections();
      void enqueueSelection(async () => {
        if (epoch !== selectionEpochRef.current) return;
        try {
          await api.openInvestigation(investigationId);
        } catch (error) {
          if (epoch === selectionEpochRef.current) addToast(errorMessage(error), "error");
          return;
        }
        if (!mountedRef.current || epoch !== selectionEpochRef.current) return;
        setEditing(false);
        setQuery("");
        setBanner(null);
        setSelectedTreeDocumentId(null);
        setNewStepArrival(null);
        clearEvidence();
        void refreshAll(true).catch((error) => {
          if (epoch === selectionEpochRef.current) addToast(errorMessage(error), "error");
        });
      });
    },
    [addToast, clearEvidence, closeContextMenu, enqueueSelection, invalidateSelections, refreshAll],
  );

  const handleNewInvestigation = useCallback(() => {
    closeContextMenu(false);
    const epoch = invalidateSelections();
    void enqueueSelection(async () => {
      if (epoch !== selectionEpochRef.current) return;
      try {
        await api.newInvestigationDraft();
      } catch (error) {
        if (epoch === selectionEpochRef.current) addToast(errorMessage(error), "error");
        return;
      }
      if (!mountedRef.current || epoch !== selectionEpochRef.current) return;
      resetViewForSelection();
      setDetailsOpen(false);
    });
  }, [
    addToast,
    closeContextMenu,
    enqueueSelection,
    invalidateSelections,
    resetViewForSelection,
  ]);

  const loadStage = useCallback(
    async (stageId: string) => {
      closeContextMenu(false);
      const seq = ++stageLoadSeqRef.current;
      const epoch = selectionEpochRef.current;
      const isCurrentLoad = () =>
        mountedRef.current && seq === stageLoadSeqRef.current && epoch === selectionEpochRef.current;
      setLoadingStage(true);
      setSelectedTreeDocumentId(null);
      setNewStepArrival(null);
      clearEvidence();
      setExportOpen(false);
      try {
        const view = await api.getStageView(stageId);
        if (!isCurrentLoad()) return;
        setActiveInv(view.investigation);
        setStageResult(view.stageResult);
        setActiveStageId(view.investigation.activeStageId ?? stageId);
        const note = view.notice ?? view.investigation.refreshNote;
        setBanner(note ? { text: note, tone: "info" } : null);
      } catch (error) {
        if (isCurrentLoad()) addToast(errorMessage(error), "error");
      } finally {
        if (isCurrentLoad()) setLoadingStage(false);
      }
    },
    [addToast, clearEvidence, closeContextMenu],
  );

  const handleSelectTreeStage = useCallback(
    (stageId: string) => {
      if (loadingStage || !activeInv) return;
      const stage = activeInv.stages.find((item) => item.id === stageId);
      if (!stage) return;
      setEditing(false);
      setQuery("");
      setExportOpen(false);
      setNewStepArrival(null);
      clearEvidence();
      setSelectedTreeDocumentId(null);
      void loadStage(stage.id);
      if (isNarrow) closeTreeDrawer(true);
    },
    [activeInv, clearEvidence, closeTreeDrawer, isNarrow, loadStage, loadingStage],
  );

  const handleSelectTreeRoot = useCallback(() => {
    if (loadingStage || !activeInv) return;
    closeContextMenu(false);
    setEditing(false);
    setQuery("");
    setExportOpen(false);
    setNewStepArrival(null);
    clearEvidence();
    setSelectedTreeDocumentId(null);
    setActiveStageId(null);
    setStageResult(null);
    const investigationId = activeInv.id;
    const epoch = selectionEpochRef.current;
    setActiveInv((previous) =>
      previous && previous.id === investigationId
        ? { ...previous, activeStageId: null }
        : previous,
    );
    void api
      .setActiveStage(investigationId, null)
      .then((updated) => {
        if (!mountedRef.current || epoch !== selectionEpochRef.current) return;
        setActiveInv((previous) =>
          previous && previous.id === updated.id ? updated : previous,
        );
      })
      .catch((error) => {
        if (mountedRef.current && epoch === selectionEpochRef.current) {
          addToast(errorMessage(error), "error");
        }
      });
    if (isNarrow) closeTreeDrawer(true);
  }, [
    activeInv,
    addToast,
    clearEvidence,
    closeContextMenu,
    closeTreeDrawer,
    isNarrow,
    loadingStage,
  ]);

  // Selecting a document is a local view filter only: no search, stage,
  // extraction, reconciliation, or saved-investigation mutation happens here.
  const handleSelectTreeDocument = useCallback(
    (group: DocumentHitGroup) => {
      closeContextMenu(false);
      clearEvidence();
      setSelectedTreeDocumentId(group.document.id);
      if (isNarrow) closeTreeDrawer(true);
    },
    [clearEvidence, closeContextMenu, closeTreeDrawer, isNarrow],
  );

  const handleEditStep = useCallback(() => {
    if (!activeInv || !activeStageId) return;
    const stage = activeInv.stages.find((item) => item.id === activeStageId);
    if (!stage) return;
    closeContextMenu(false);
    setQuery(stage.query);
    setMode(stage.mode);
    setMatchCase(stage.matchCase);
    setEditing(true);
    clearEvidence();
    setNewStepArrival(null);
    setExportOpen(false);
    window.setTimeout(() => {
      searchInputRef.current?.focus();
      searchInputRef.current?.select();
    }, 40);
  }, [activeInv, activeStageId, clearEvidence, closeContextMenu]);

  const runSearch = useCallback(
    async (
      target: SearchTarget,
      override?: { query?: string; mode?: SearchMode; matchCase?: boolean },
      fromNoResults = false,
    ) => {
      if (effectiveScope.kind === "empty" || searchBusy) return;
      if (!isCombined && !scopedLibrary) return;
      const chosenQuery = (override?.query ?? query).trim();
      const chosenMode = override?.mode ?? mode;
      const chosenCase = override?.matchCase ?? matchCase;
      if (!chosenQuery) {
        addToast("Enter a word or phrase to search for.", "info");
        return;
      }
      closeContextMenu(false);
      setSearchBusy(true);
      setNewStepArrival(null);
      if (fromNoResults) setGlobalBusy(true);
      const epochAtStart = selectionEpochRef.current;
      // The request owner always comes from the explicit current scope. An
      // existing investigation's stored owner is validated by the backend.
      const request: SearchRequest = {
        investigationId: activeInv?.id ?? null,
        ownerKind: isCombined ? "all_libraries" : "library",
        libraryId: isCombined ? null : activeLibraryId,
        query: chosenQuery,
        mode: chosenMode,
        matchCase: chosenCase,
        target,
      };
      try {
        const response = await api.runSearch(request);
        if (!mountedRef.current || epochAtStart !== selectionEpochRef.current) return;
        // Apply against the selection this search started from; invalidate any
        // older stage/refresh replies that may still be in flight.
        selectionEpochRef.current += 1;
        stageLoadSeqRef.current += 1;
        refreshRequestRef.current += 1;
        setActiveInv(response.investigation);
        setStageResult(response.stageResult);
        setActiveStageId(response.activeStageId);
        setEditing(false);
        setQuery("");
        setSelectedTreeDocumentId(null);
        clearEvidence();
        setExportOpen(false);
        setNewStepArrival({ stageId: response.activeStageId, nonce: ++newStepNonceRef.current });
        setBanner(
          response.notice ? { text: response.notice, tone: "notice" } : null,
        );
        await syncSidebar();
      } catch (error) {
        if (epochAtStart === selectionEpochRef.current) {
          addToast(errorMessage(error), "error");
        }
      } finally {
        setSearchBusy(false);
        setGlobalBusy(false);
      }
    },
    [
      activeLibraryId,
      activeInv?.id,
      addToast,
      clearEvidence,
      closeContextMenu,
      effectiveScope.kind,
      isCombined,
      matchCase,
      mode,
      query,
      scopedLibrary,
      searchBusy,
      syncSidebar,
    ],
  );

  const handleUndo = useCallback(async () => {
    if (!activeInv || searchBusy) return;
    closeContextMenu(false);
    setSearchBusy(true);
    setExportOpen(false);
    const epoch = selectionEpochRef.current;
    const investigationId = activeInv.id;
    try {
      const response = await api.undoLastAction(investigationId);
      if (!mountedRef.current || epoch !== selectionEpochRef.current) return;
      selectionEpochRef.current += 1;
      stageLoadSeqRef.current += 1;
      setActiveInv(response.investigation);
      setStageResult(response.stageResult);
      setActiveStageId(response.activeStageId);
      setEditing(false);
      setQuery("");
      setSelectedTreeDocumentId(null);
      setNewStepArrival(null);
      clearEvidence();
      setBanner(response.notice ? { text: response.notice, tone: "notice" } : null);
      await syncSidebar();
    } catch (error) {
      if (epoch === selectionEpochRef.current) addToast(errorMessage(error), "error");
    } finally {
      setSearchBusy(false);
    }
  }, [activeInv, addToast, clearEvidence, closeContextMenu, searchBusy, syncSidebar]);

  // Keyboard shortcuts: Ctrl+K / Ctrl+F focus search, Ctrl+Z undoes narrowing
  // when focus is not in an editable control, Esc closes the export menu.
  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      const key = event.key.toLowerCase();
      const modifier = event.ctrlKey || event.metaKey;
      const dialogOpen = Boolean(confirm || renameTarget || addingOpen || detailsOpen);
      if (modifier && (key === "k" || key === "f")) {
        if (!dialogOpen) {
          event.preventDefault();
          closeContextMenu(false);
          searchInputRef.current?.focus();
          searchInputRef.current?.select();
        }
        return;
      }
      if (event.key === "Escape") {
        if (treeDrawerOpen) {
          event.preventDefault();
          closeTreeDrawer(true);
          return;
        }
        if (exportOpen) {
          event.preventDefault();
          setExportOpen(false);
          return;
        }
        if (!dialogOpen && selectedHit) {
          event.preventDefault();
          closePreviewRef.current();
        }
        return;
      }
      if (modifier && !event.shiftKey && key === "z" && !dialogOpen) {
        const target = event.target as HTMLElement | null;
        const editable =
          !!target &&
          (target.tagName === "INPUT" ||
            target.tagName === "TEXTAREA" ||
            target.tagName === "SELECT" ||
            target.isContentEditable);
        if (!editable && activeInv?.undoAvailable && !searchBusy) {
          event.preventDefault();
          void handleUndo();
        }
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [
    activeInv?.undoAvailable,
    addingOpen,
    confirm,
    closeContextMenu,
    closeTreeDrawer,
    detailsOpen,
    exportOpen,
    handleUndo,
    renameTarget,
    selectedHit,
    searchBusy,
    treeDrawerOpen,
  ]);

  useEffect(() => {
    if (!treeDrawerOpen) return;
    const frame = window.requestAnimationFrame(() => {
      const drawer = document.getElementById("search-tree-pane");
      const target = drawer?.querySelector<HTMLElement>(".tree-drawer-close, .tree-button");
      target?.focus({ preventScroll: true });
    });
    return () => window.cancelAnimationFrame(frame);
  }, [treeDrawerOpen]);

  const handleToggleIndexPause = useCallback(
    async (paused: boolean) => {
      try {
        await api.pauseIndex(paused);
      } catch (error) {
        addToast(errorMessage(error), "error");
      }
    },
    [addToast],
  );

  const handleCancelIndex = useCallback(async () => {
    try {
      await api.cancelIndex();
    } catch (error) {
      addToast(errorMessage(error), "error");
    }
  }, [addToast]);

  const openAddDialog = useCallback(
    (kind: AddDialogKind) => {
      closeContextMenu(false);
      setExportOpen(false);
      setAddCommitting(false);
      addDialogNonceRef.current += 1;
      const scopeKind: AddScopeKind =
        kind === "new-library"
          ? "new-library"
          : isCombined || (!activeLibraryId && libraries.length > 0)
            ? "all-libraries"
            : "library";
      setAddDialog({
        key: addDialogNonceRef.current,
        kind,
        scopeKind,
        libraryId: kind === "new-library" ? null : activeLibraryId,
      });
    },
    [activeLibraryId, closeContextMenu, isCombined, libraries.length],
  );

  // Drop the waiting notice once a start for the committed destination is
  // ACCEPTED after the notice was raised. Attempts already in flight when the
  // notice appeared (including a pre-existing active run) carry an older
  // sequence and never clear it; after that run ends, a later start through
  // Retry or the normal Refresh index action clears it.
  useEffect(() => {
    if (!waitingIndex || !acceptedIndexStart) return;
    if (
      acceptedIndexStart.libraryId === waitingIndex.libraryId &&
      acceptedIndexStart.attemptSeq > waitingIndex.baselineAttemptSeq
    ) {
      setWaitingIndex(null);
    }
  }, [waitingIndex, acceptedIndexStart]);

  const retryWaitingIndex = useCallback(async () => {
    if (!waitingIndex) return;
    if (indexBusyRef.current) {
      addToast("Indexing is already running. Wait for it to finish or cancel it first.", "info");
      return;
    }
    const started = await startIndexNow(waitingIndex.libraryId);
    if (started) {
      setWaitingIndex((current) =>
        current && current.libraryId === waitingIndex.libraryId ? null : current,
      );
    }
  }, [waitingIndex, startIndexNow, addToast]);

  /**
   * Snapshot the current members (sorted by library id) and refresh them one
   * at a time through the single native indexing slot. The queue never starts
   * two jobs concurrently and never starts while any other job is running.
   */
  const handleRefreshAllLibraries = useCallback(() => {
    closeContextMenu(false);
    if (libraries.length < 2) return;
    if (combinedQueueRef.current?.isActive()) return;
    if (indexBusyRef.current || indexStatus.running || startingIndex !== null) {
      addToast("Indexing is already running. Wait for it to finish or cancel it first.", "info");
      return;
    }
    const snapshot = [...libraries]
      .sort((left, right) => (left.id < right.id ? -1 : left.id > right.id ? 1 : 0))
      .map((library) => ({ libraryId: library.id, name: library.name }));
    cancelledJobRef.current = null;
    setProgressVisible(true);
    combinedQueueRef.current?.start(snapshot);
  }, [addToast, closeContextMenu, indexStatus.running, libraries, startingIndex]);

  const handleCombinedPause = useCallback(() => {
    void combinedQueueRef.current?.pause();
  }, []);

  const handleCombinedResume = useCallback(() => {
    void combinedQueueRef.current?.resume();
  }, []);

  const handleCombinedCancel = useCallback(() => {
    cancelledJobRef.current = combinedQueueRef.current?.activeMemberLibraryId() ?? null;
    void combinedQueueRef.current?.cancel();
  }, []);

  const handleCombinedRetry = useCallback(() => {
    combinedQueueRef.current?.retry();
  }, []);

  const handleCombinedDismiss = useCallback(() => {
    combinedQueueRef.current?.dismiss();
  }, []);

  const indexingThisLibrary =
    activeLibraryId !== null &&
    ((indexStatus.running && indexStatus.libraryId === activeLibraryId) ||
      startingIndex === activeLibraryId);
  const combinedRefreshActive =
    combinedRefresh?.phase === "running" || combinedRefresh?.phase === "paused";
  const anyIndexing = startingIndex !== null || indexStatus.running || combinedRefreshActive;
  // Combined scope includes every member, so any running/starting job (or an
  // active refresh queue) locks it. A physical library keeps its existing rule:
  // only its own job locks it, so another member's progress never blocks it.
  const indexingRelevant = isCombined ? anyIndexing : indexingThisLibrary;
  const searchLocked = indexingRelevant || loadingStage;
  const searchDisabledReason = loadingStage
    ? "Loading this search’s results…"
    : indexingRelevant
      ? isCombined
        ? "A library is indexing. Search over All libraries becomes available as soon as this refresh finishes."
        : "Indexing is in progress. Search becomes available as soon as this refresh finishes."
      : undefined;
  const contextMenusBlocked =
    searchBusy ||
    loadingStage ||
    confirmBusy ||
    addingOpen ||
    detailsOpen ||
    renameTarget !== null ||
    confirm !== null ||
    anyIndexing ||
    exportBusy ||
    copyBusy ||
    citationsBusy;

  useEffect(() => {
    if (contextMenusBlocked) closeContextMenu(false);
  }, [contextMenusBlocked, closeContextMenu]);

  useEffect(() => {
    closeContextMenu(false);
  }, [activeLibraryId, activeInv?.id, activeStageId, closeContextMenu]);

  useEffect(() => {
    const dismissMenu = () => {
      if (!contextMenuRef.current) return;
      contextMenuRef.current = null;
      setContextMenu(null);
    };
    const openForTrigger = (
      target: NonNullable<ReturnType<typeof resolveContextMenuTrigger>>,
      x: number,
      y: number,
    ) => {
      if (contextMenusBlocked) {
        dismissMenu();
        return;
      }
      let investigationId: string | undefined;
      if (target.kind === "branch") {
        if (!activeInv || !activeInv.stages.some((stage) => stage.id === target.id)) {
          dismissMenu();
          return;
        }
        investigationId = activeInv.id;
      } else {
        investigationId = target.investigationId;
        if (
          !investigationId ||
          !investigations.some((investigation) => investigation.id === investigationId)
        ) {
          dismissMenu();
          return;
        }
      }
      const menu: ContextMenuModel = {
        key: ++contextMenuNonceRef.current,
        kind: target.kind,
        investigationId,
        stageId: target.kind === "branch" ? target.id : undefined,
        x,
        y,
        restoreFocus: target.restoreFocus,
      };
      contextMenuRef.current = menu;
      setContextMenu(menu);
      setExportOpen(false);
    };

    const onContextMenu = (event: MouseEvent) => {
      if (isEditableTextTarget(event.target)) {
        // Leave WebView2's native Cut/Copy/Paste/Select All menu available.
        dismissMenu();
        return;
      }
      event.preventDefault();
      if (contextMenusBlocked) {
        dismissMenu();
        return;
      }
      const target = resolveContextMenuTrigger(event.target);
      if (!target) {
        dismissMenu();
        return;
      }
      const anchor =
        event.button === 2
          ? { x: event.clientX, y: event.clientY }
          : anchorContextMenuToTrigger(target.trigger);
      openForTrigger(target, anchor.x, anchor.y);
    };

    const onKeyboardContextMenu = (event: KeyboardEvent) => {
      const requested =
        event.key === "ContextMenu" ||
        event.key === "Apps" ||
        (event.shiftKey && event.key === "F10");
      if (!requested) return;
      if (isEditableTextTarget(event.target)) {
        dismissMenu();
        return;
      }
      event.preventDefault();
      if (contextMenusBlocked) {
        dismissMenu();
        return;
      }
      const target = resolveContextMenuTrigger(event.target);
      if (!target) {
        dismissMenu();
        return;
      }
      const anchor = anchorContextMenuToTrigger(target.trigger);
      openForTrigger(target, anchor.x, anchor.y);
    };

    document.addEventListener("contextmenu", onContextMenu);
    document.addEventListener("keydown", onKeyboardContextMenu, true);
    return () => {
      document.removeEventListener("contextmenu", onContextMenu);
      document.removeEventListener("keydown", onKeyboardContextMenu, true);
    };
  }, [activeInv, investigations, contextMenusBlocked]);

  const handleIndexRefresh = useCallback(() => {
    if (!activeLibraryId) return;
    void startIndexNow(activeLibraryId);
  }, [activeLibraryId, startIndexNow]);

  const handleSelectHit = useCallback(
    async (hit: SelectedHit) => {
      closeContextMenu(false);
      if (evidenceCloseTimerRef.current !== null) {
        window.clearTimeout(evidenceCloseTimerRef.current);
        evidenceCloseTimerRef.current = null;
      }
      cancelEvidenceFocusRestore();
      const opener = document.activeElement;
      evidenceOpenerRef.current =
        opener instanceof HTMLElement && opener !== document.body ? opener : null;
      setEvidenceClosing(false);
      setSelectedHit(hit);
      setPreview(null);
      setPreviewError(null);
      setPreviewLoading(true);
      const requestId = ++previewRequestRef.current;
      try {
        const result = await api.getBlockPreview(hit.blockId);
        if (requestId === previewRequestRef.current) {
          setPreview(result);
        }
      } catch (error) {
        if (requestId === previewRequestRef.current) {
          setPreviewError(errorMessage(error));
        }
      } finally {
        if (requestId === previewRequestRef.current) setPreviewLoading(false);
      }
    },
    [cancelEvidenceFocusRestore, closeContextMenu],
  );

  const handleClosePreview = useCallback(() => {
    if (!selectedHit) return;
    previewRequestRef.current += 1;
    if (evidenceCloseTimerRef.current !== null) {
      window.clearTimeout(evidenceCloseTimerRef.current);
      evidenceCloseTimerRef.current = null;
    }
    cancelEvidenceFocusRestore();
    setPreviewLoading(false);
    setPreviewError(null);
    const restoreOpenerFocus = () => {
      const opener = evidenceOpenerRef.current;
      evidenceOpenerRef.current = null;
      if (!opener) return;
      const token = ++evidenceFocusTokenRef.current;
      let attempts = 0;
      const maxAttempts = 30;
      const isFocusable = () => {
        if (!opener.isConnected) return false;
        if ((opener as HTMLButtonElement).disabled === true) return false;
        const view = opener.ownerDocument?.defaultView ?? window;
        if (typeof view.getComputedStyle !== "function") return true;
        const ownStyle = view.getComputedStyle(opener);
        if (
          ownStyle.display === "none" ||
          ownStyle.visibility === "hidden" ||
          ownStyle.visibility === "collapse"
        ) {
          return false;
        }
        // Ancestor layers (e.g. .results-layer) may still be visibility:hidden
        // while the reduced-motion transition settles; visibility is inherited
        // but display:none is not, so check both along the chain.
        for (
          let ancestor = opener.parentElement;
          ancestor && ancestor !== opener.ownerDocument?.documentElement;
          ancestor = ancestor.parentElement
        ) {
          const style = view.getComputedStyle(ancestor);
          if (
            style.display === "none" ||
            style.visibility === "hidden" ||
            style.visibility === "collapse"
          ) {
            return false;
          }
        }
        return true;
      };
      const attempt = () => {
        if (evidenceFocusTokenRef.current !== token) return;
        evidenceFocusCancelRef.current = null;
        if (!opener.isConnected) return;
        if (isFocusable()) {
          opener.focus({ preventScroll: true });
          if (opener.ownerDocument?.activeElement === opener) return;
        }
        attempts += 1;
        if (attempts >= maxAttempts) return;
        scheduleNext();
      };
      const scheduleNext = () => {
        if (typeof window.requestAnimationFrame === "function") {
          const frame = window.requestAnimationFrame(attempt);
          evidenceFocusCancelRef.current = () => {
            if (typeof window.cancelAnimationFrame === "function") {
              window.cancelAnimationFrame(frame);
            }
          };
        } else {
          const handle = window.setTimeout(attempt, 0);
          evidenceFocusCancelRef.current = () => window.clearTimeout(handle);
        }
      };
      if (!opener.isConnected) return;
      scheduleNext();
    };
    if (prefersReducedMotion()) {
      setEvidenceClosing(false);
      setSelectedHit(null);
      setPreview(null);
      restoreOpenerFocus();
      return;
    }
    setEvidenceClosing(true);
    evidenceCloseTimerRef.current = window.setTimeout(() => {
      evidenceCloseTimerRef.current = null;
      setEvidenceClosing(false);
      setSelectedHit(null);
      setPreview(null);
      setPreviewLoading(false);
      setPreviewError(null);
      restoreOpenerFocus();
    }, 170);
  }, [cancelEvidenceFocusRestore, selectedHit]);

  useEffect(() => {
    closePreviewRef.current = handleClosePreview;
  }, [handleClosePreview]);

  const handleOpenOriginal = useCallback(
    async (documentId: string) => {
      try {
        await api.openOriginal(documentId);
      } catch (error) {
        addToast(errorMessage(error), "error");
      }
    },
    [addToast],
  );

  const handleRevealOriginal = useCallback(
    async (documentId: string) => {
      try {
        await api.revealInFolder(documentId);
      } catch (error) {
        addToast(errorMessage(error), "error");
      }
    },
    [addToast],
  );

  const handleOpenPdfPage = useCallback(
    async (documentId: string, page: number) => {
      try {
        await api.openPdfPage(documentId, page);
      } catch (error) {
        addToast(errorMessage(error), "error");
      }
    },
    [addToast],
  );

  const handleCopyCitation = useCallback(async () => {
    if (!selectedHit) return;
    const ownerLabels = libraryOwnerLabels(
      selectedHit.ownerLibraryIds,
      libraryBadgeNames,
    ).map((owner) => owner.label);
    const locator = preview?.locatorLabel ?? selectedHit.locatorLabel;
    // Combined single-hit citations name every owning library, matching the
    // backend's combined stage citations. Physical citations keep their shape.
    const citation =
      ownerLabels.length > 0
        ? `${ownerLabels.join("; ")} — ${selectedHit.document.relativePath} — ${locator}`
        : `${selectedHit.document.relativePath} — ${locator}`;
    try {
      await copyToClipboard(citation);
      addToast("Citation copied to clipboard.", "success");
    } catch (error) {
      addToast(`Couldn't copy the citation: ${errorMessage(error)}`, "error");
    }
  }, [addToast, libraryBadgeNames, preview?.locatorLabel, selectedHit]);

  const handleCopyAllCitations = useCallback(async () => {
    const stageId = stageResult?.stageId;
    if (!stageId || citationsBusy) return;
    setCitationsBusy(true);
    setExportOpen(false);
    try {
      const text = await api.citationsForStage(stageId);
      if (!text.trim()) {
        addToast("There are no matched locations to cite for this search.", "info");
        return;
      }
      const count = text.split("\n").length;
      await copyToClipboard(text);
      addToast(`${plural(count, "citation")} copied to clipboard.`, "success");
    } catch (error) {
      addToast(`Couldn't copy citations: ${errorMessage(error)}`, "error");
    } finally {
      setCitationsBusy(false);
    }
  }, [addToast, citationsBusy, stageResult?.stageId]);

  const handleCopyDocuments = useCallback(async () => {
    const stageId = stageResult?.stageId;
    if (!stageId || copyBusy) return;
    if (!stageResult || stageResult.matchedDocumentCount === 0) return;
    let destination: string | null = null;
    try {
      destination = await pickCopyDestination();
    } catch (error) {
      addToast(errorMessage(error), "error");
      return;
    }
    if (!destination) return;
    setCopyBusy(true);
    setExportOpen(false);
    try {
      const report = await api.copyStageDocuments(stageId, destination);
      const problems = [...report.errors, ...report.skipped];
      if (problems.length > 0) {
        addToast(
          `Copied ${report.copied.length} · skipped ${report.skipped.length} · errors ${report.errors.length}. ${problems[0].name}: ${problems[0].reason}`,
          report.copied.length === 0 ? "error" : "info",
        );
      } else if (report.copied.length > 0) {
        addToast(
          `Copied ${plural(report.copied.length, "document")} (${formatBytes(report.totalBytes)}) · SHA-256 verified · originals untouched.`,
          "success",
        );
      } else {
        addToast("Nothing was copied.", "info");
      }
    } catch (error) {
      addToast(errorMessage(error), "error");
    } finally {
      setCopyBusy(false);
    }
  }, [addToast, copyBusy, stageResult]);

  const handleExport = useCallback(
    async (kind: ExportKind) => {
      const stageId = stageResult?.stageId;
      if (!stageId || !activeInv || exportBusy) return;
      setExportOpen(false);
      const stage = activeInv.stages.find((item) => item.id === stageId);
      const base = `cluedocs-${slugify(activeInv.name)}-${slugify(stage?.query ?? "search")}-${dateStamp()}`;
      const config: Record<ExportKind, { name: string; label: string; ext: string }> = {
        html: { name: `${base}-report.html`, label: "Evidence report (HTML)", ext: "html" },
        occurrences_csv: {
          name: `${base}-occurrences.csv`,
          label: "Occurrences table (CSV)",
          ext: "csv",
        },
        shortlist_csv: {
          name: `${base}-shortlist.csv`,
          label: "Document shortlist (CSV)",
          ext: "csv",
        },
      };
      let destination: string | null = null;
      try {
        destination = await pickSaveDestination(
          config[kind].name,
          config[kind].label,
          config[kind].ext,
        );
      } catch (error) {
        addToast(errorMessage(error), "error");
        return;
      }
      if (!destination) return;
      setExportBusy(true);
      try {
        const report = await api.exportStage(stageId, kind, destination);
        const rowText = report.rows !== null ? ` · ${plural(report.rows, "row")}` : "";
        addToast(
          `Exported ${config[kind].label} (${formatBytes(report.bytes)}${rowText}). Saved to ${report.path}`,
          "success",
        );
      } catch (error) {
        addToast(errorMessage(error), "error");
      } finally {
        setExportBusy(false);
      }
    },
    [activeInv, addToast, exportBusy, stageResult?.stageId],
  );

  const handleRelink = useCallback(
    async (source: Source) => {
      let chosen: string | null = null;
      try {
        chosen =
          source.kind === "folder"
            ? await pickFolderForRelink(`Relink folder: ${source.displayName}`)
            : await pickFileForRelink(`Relink document: ${source.displayName}`);
      } catch (error) {
        addToast(errorMessage(error), "error");
        return;
      }
      if (!chosen || !scopedLibrary) return;
      try {
        await api.relinkSource(source.id, chosen, null);
        setDetailsOpen(false);
        await refreshAll(true);
        const started = await startIndexNow(scopedLibrary.library.id);
        addToast(
          started
            ? "Source relinked. Rebuilding its index now."
            : "Source relinked. Refresh the index when you’re ready.",
          "success",
        );
      } catch (error) {
        addToast(errorMessage(error), "error");
      }
    },
    [scopedLibrary, addToast, refreshAll, startIndexNow],
  );

  const handleContextMenuAction = useCallback(() => {
    const menu = contextMenuRef.current;
    if (!menu) return;
    closeContextMenu(false);
    if (menu.kind === "branch") {
      if (!activeInv || activeInv.id !== menu.investigationId || !menu.stageId) return;
      const stage = activeInv.stages.find((candidate) => candidate.id === menu.stageId);
      if (!stage) return;
      const branchCount = descendantStageIds(activeInv.stages, stage.id).size;
      setConfirm({
        kind: "delete-branch",
        investigationId: activeInv.id,
        stageId: stage.id,
        query: stage.query,
        branchCount,
        remainingBranchCount: Math.max(0, activeInv.stages.length - branchCount),
        investigationName: activeInv.name,
      });
      return;
    }
    const summary = investigations.find(
      (investigation) => investigation.id === menu.investigationId,
    );
    if (!summary) return;
    setConfirm({
      kind: "delete-investigation",
      investigationId: summary.id,
      name: summary.name,
      branchCount: summary.searchCount,
    });
  }, [activeInv, closeContextMenu, investigations]);

  const performConfirm = useCallback(async () => {
    if (!confirm || confirmBusy) return;
    const target = confirm;
    closeContextMenu(false);
    setConfirmBusy(true);
    // A delete response may only replace the view it was raised from. If the
    // user moved to another scope/investigation meanwhile, its reply must not
    // overwrite the newer selection; only committed state is refreshed.
    const epoch = invalidateSelections();
    const stillCurrent = () => mountedRef.current && epoch === selectionEpochRef.current;
    try {
      if (target.kind === "delete-library" && scopedLibrary) {
        const name = scopedLibrary.library.name;
        await api.deleteLibrary(scopedLibrary.library.id);
        const stale = !stillCurrent();
        setConfirm(null);
        if (!stale) {
          setDetailsOpen(false);
          clearEvidence();
          setBanner(null);
        }
        await refreshAll(stale);
        addToast(`Deleted library “${name}”. Original files were not touched.`, "success");
      } else if (target.kind === "delete-branch") {
        const response = await api.deleteStage(target.stageId);
        setConfirm(null);
        if (stillCurrent()) {
          if (!response.investigation) {
            applyReplacementView(null, null, null);
            await refreshAll(false);
            await syncSidebar();
          } else if (response.activeChanged) {
            applyReplacementView(
              response.investigation,
              response.activeStageId ?? response.investigation.activeStageId ?? null,
              response.stageResult,
            );
            await syncSidebar();
          } else {
            setActiveInv(response.investigation);
            setBanner(null);
            await syncSidebar();
          }
        } else {
          await refreshAll(true);
        }
        addToast(
          branchDeletedToast({
            query: target.query,
            investigationName: target.investigationName,
            branchCount: target.branchCount,
            remainingBranchCount: response.investigation ? target.remainingBranchCount : 0,
          }),
          "success",
        );
      } else if (target.kind === "delete-investigation") {
        const response = await api.deleteInvestigation(target.investigationId);
        setConfirm(null);
        if (stillCurrent()) {
          if (!response.activeChanged) {
            await syncSidebar();
          } else if (response.activeInvestigation) {
            applyReplacementView(
              response.activeInvestigation,
              response.activeStageId ?? response.activeInvestigation.activeStageId ?? null,
              response.stageResult,
            );
            await syncSidebar();
          } else {
            applyReplacementView(null, null, null);
            await refreshAll(false);
            await syncSidebar();
          }
        } else {
          await refreshAll(true);
        }
        addToast(
          `Deleted saved search “${target.name}”. Indexed documents are still searchable.`,
          "success",
        );
      } else if (target.kind === "remove-source") {
        const sourceName = target.source.displayName;
        const updated = await api.removeSource(target.source.id);
        setConfirm(null);
        if (stillCurrent()) {
          setActiveLibrary(updated);
          await refreshAll(true);
        } else {
          await refreshAll(true);
        }
        addToast(`Removed source “${sourceName}” from the library. The original was not changed.`, "success");
      }
    } catch (error) {
      setConfirm(null);
      addToast(errorMessage(error), "error");
      if (target.kind === "delete-branch" || target.kind === "delete-investigation") {
        try {
          await refreshAll(!stillCurrent());
        } catch (refreshError) {
          addToast(errorMessage(refreshError), "error");
        }
      }
    } finally {
      setConfirmBusy(false);
    }
  }, [
    addToast,
    applyReplacementView,
    clearEvidence,
    closeContextMenu,
    confirm,
    confirmBusy,
    invalidateSelections,
    refreshAll,
    scopedLibrary,
    syncSidebar,
  ]);

  const handleRenameSave = useCallback(
    async (name: string) => {
      if (!renameTarget) return;
      if (renameTarget.kind === "library") {
        const updated = await api.renameLibrary(renameTarget.id, name);
        setActiveLibrary((previous) =>
          previous && previous.library.id === updated.id
            ? { ...previous, library: updated, coverage: updated.coverage }
            : previous,
        );
        await syncSidebar();
        addToast(`Library renamed to “${updated.name}”.`, "success");
      } else {
        const updated = await api.renameInvestigation(renameTarget.id, name);
        setActiveInv((previous) => (previous?.id === updated.id ? updated : previous));
        await syncSidebar();
        addToast(`Search renamed to “${updated.name}”.`, "success");
      }
      setRenameTarget(null);
    },
    [addToast, renameTarget, syncSidebar],
  );

  // Derived saved-search view values. Selection is always identified by node
  // id; null means the "All documents" root.
  const stages = activeInv?.stages ?? [];
  const selectedStage =
    activeInv && activeStageId
      ? (stages.find((stage) => stage.id === activeStageId) ?? null)
      : null;
  const editingStage = editing && selectedStage ? selectedStage : null;
  const activeStage = activeInv ? selectedStage : null;
  const activeResult =
    activeStage && stageResult && stageResult.stageId === activeStage.id ? stageResult : null;
  const searchableCount = isCombined
    ? (overviewResolved?.coverage.searchable ?? 0)
    : (scopedLibrary?.coverage.searchable ?? 0);
  const hasWorkspace = isCombined || scopedLibrary !== null;

  const selectedTreeDocumentGroup = useMemo(() => {
    if (!selectedTreeDocumentId || !stageResult) return null;
    return stageResult.groups.find((group) => group.document.id === selectedTreeDocumentId) ?? null;
  }, [selectedTreeDocumentId, stageResult]);
  const revealNewStage = Boolean(
    newStepArrival &&
      stageResult &&
      newStepArrival.stageId === stageResult.stageId &&
      !selectedHit,
  );

  useEffect(() => {
    setSelectedTreeDocumentId(null);
  }, [stageResult?.stageId]);

  const scope = useMemo<SearchComposerScope>(() => {
    if (!hasWorkspace) {
      return { kind: "global", searchable: 0 };
    }
    const searchable = searchableCount;
    const ownerLabel = isCombined ? "All libraries" : undefined;
    if (editingStage) {
      return { kind: "editing", count: editingStage.scopeDocumentCount, ownerLabel };
    }
    if (activeInv && selectedStage) {
      const count = selectedStage.matchedDocumentCount;
      return {
        kind: "documents",
        count,
        query: selectedStage.query,
        searchable,
        ownerLabel,
      };
    }
    return { kind: "global", searchable, ownerLabel };
  }, [activeInv, editingStage, hasWorkspace, isCombined, searchableCount, selectedStage]);

  const primaryLabel =
    scope.kind === "editing"
      ? "Update this search"
      : scope.kind === "documents"
        ? scope.count > 0
          ? narrowButtonLabel(scope.count)
          : "No documents to narrow inside"
        : "Find in all indexed documents";

  const submitPrimary = useCallback(() => {
    if (!hasWorkspace) return;
    if (editingStage) {
      void runSearch({ type: "edit", stage_id: editingStage.id });
    } else if (activeInv && selectedStage) {
      if (selectedStage.matchedDocumentCount === 0) return;
      void runSearch({ type: "narrow", after_stage_id: selectedStage.id });
    } else {
      void runSearch({ type: "global" });
    }
  }, [hasWorkspace, activeInv, editingStage, runSearch, selectedStage]);

  const submitGlobal = useCallback(() => {
    void runSearch({ type: "global" });
  }, [runSearch]);

  const handleNoResultsGlobal = useCallback(() => {
    if (!stageResult || globalBusy) return;
    void runSearch(
      { type: "global" },
      { query: stageResult.query, mode: stageResult.mode, matchCase: stageResult.matchCase },
      true,
    );
  }, [globalBusy, runSearch, stageResult]);

  const openDetails = useCallback(() => {
    closeContextMenu(false);
    setExportOpen(false);
    setDetailsOpen(true);
  }, [closeContextMenu]);

  const canSearch = hasWorkspace && searchableCount > 0;
  const composerDisabled = !canSearch || searchLocked || searchBusy;
  const waitingFiles = isCombined
    ? (overviewResolved
        ? overviewResolved.coverage.pending + overviewResolved.coverage.changed
        : 0)
    : scopedLibrary
      ? scopedLibrary.coverage.pending + scopedLibrary.coverage.changed
      : 0;
  const disabledMessage = !hasWorkspace
    ? undefined
    : !canSearch
      ? waitingFiles > 0
        ? isCombined
          ? "Files in All libraries are waiting to be indexed. Refresh All libraries to start searching."
          : "This library has files waiting to be indexed. Build the index to start searching."
        : isCombined
          ? "There are no searchable documents in All libraries yet."
          : "There are no searchable documents in this library yet."
      : searchDisabledReason;

  const showProgressCard = Boolean(
    progress &&
      progressVisible &&
      (isCombined
        ? !combinedRefresh && libraries.some((library) => library.id === progress.libraryId)
        : scopedLibrary && progress.libraryId === scopedLibrary.library.id),
  );
  const displayedProgressRunning = Boolean(
    progress &&
      (progress.libraryId === startingIndex ||
        (indexStatus.running && indexStatus.libraryId === progress.libraryId)),
  );

  // A completed run is dismissed three seconds after it becomes the displayed,
  // stopped card. Only its stable completion state is tracked here, so a
  // bootstrap refresh with a fresh progress object neither re-shows the card nor
  // restarts its timer. Any new run changes the phase and cancels this timeout.
  useEffect(() => {
    if (
      !showProgressCard ||
      !progress ||
      progress.phase !== "complete" ||
      displayedProgressRunning
    ) {
      return;
    }
    const handle = window.setTimeout(() => {
      setProgressVisible(false);
    }, SUCCESS_DISMISS_MS);
    return () => window.clearTimeout(handle);
  }, [showProgressCard, progress?.phase, progress?.libraryId, displayedProgressRunning]);
  const stageIdForActions = stageResult?.stageId ?? null;
  const hasMatches = Boolean(stageResult && stageResult.matchedDocumentCount > 0);
  const recentInvestigations = useMemo(
    () => investigations,
    [investigations],
  );

  const investigationView =
    activeInv && stages.length > 0 ? (
                <div className="investigation-view">
                  <div className="investigation-title-row">
                    <div className="investigation-title">
                      <div className="investigation-name-wrap">
                        <h1 title={activeInv.name}>{activeInv.name}</h1>
                        <button
                          className="icon-button subtle"
                          aria-label="Rename search"
                          title="Rename search"
                          onClick={() =>
                            setRenameTarget({
                              kind: "investigation",
                              id: activeInv.id,
                              name: activeInv.name,
                            })
                          }
                        >
                          <Pencil size={14} />
                        </button>
                        <span className="saved-indicator">
                          <Check size={12} /> Saved locally
                        </span>
                      </div>
                    </div>
                    <div className="investigation-actions">
                      <button
                        ref={treeTriggerRef}
                        type="button"
                        className="tree-trigger button button-secondary button-small"
                        aria-expanded={treeDrawerOpen}
                        aria-controls="search-tree-pane"
                        title="Open the search tree"
                        onClick={() => setTreeDrawerOpen(true)}
                      >
                        <ListTree size={15} aria-hidden="true" /> Search tree
                      </button>
                      <button
                        className="button button-secondary button-small"
                        onClick={() => void handleCopyDocuments()}
                        disabled={!hasMatches || copyBusy || Boolean(anyIndexing)}
                        title="Copy all documents matched by this search. Never moves or overwrites."
                      >
                        {copyBusy ? (
                          <LoaderCircle size={15} className="spin" />
                        ) : (
                          <Copy size={15} />
                        )}
                        {copyBusy ? "Copying…" : "Copy documents"}
                      </button>
                      <button
                        className="button button-secondary button-small"
                        onClick={() => void handleCopyAllCitations()}
                        disabled={!hasMatches || citationsBusy}
                        title="Copy a relative path and locator for every matched location"
                      >
                        {citationsBusy ? (
                          <LoaderCircle size={15} className="spin" />
                        ) : (
                          <FileText size={15} />
                        )}
                        Copy citations
                      </button>
                      <div className="export-menu-wrap">
                        <button
                          className="button button-secondary button-small"
                          onClick={() => setExportOpen((open) => !open)}
                          disabled={!stageResult || exportBusy}
                          aria-haspopup="menu"
                          aria-expanded={exportOpen}
                        >
                          {exportBusy ? (
                            <LoaderCircle size={15} className="spin" />
                          ) : (
                            <Download size={15} />
                          )}
                          {exportBusy ? "Exporting…" : "Export"}
                          <ChevronDown size={13} />
                        </button>
                        {exportOpen && (
                          <>
                            <div
                              className="menu-scrim"
                              onClick={() => setExportOpen(false)}
                            />
                            <div className="export-menu" role="menu" aria-label="Export options">
                              <button role="menuitem" onClick={() => void handleExport("html")}>
                                <FileCode2 size={17} />
                                <span>
                                  <strong>Evidence report</strong>
                                  <small>Readable HTML with highlights and search path</small>
                                </span>
                                <span className="menu-ext">.html</span>
                              </button>
                              <button
                                role="menuitem"
                                onClick={() => void handleExport("occurrences_csv")}
                              >
                                <FileSpreadsheet size={17} />
                                <span>
                                  <strong>Occurrences table</strong>
                                  <small>One CSV row per match</small>
                                </span>
                                <span className="menu-ext">.csv</span>
                              </button>
                              <button
                                role="menuitem"
                                onClick={() => void handleExport("shortlist_csv")}
                              >
                                <FileSpreadsheet size={17} />
                                <span>
                                  <strong>Document shortlist</strong>
                                  <small>One CSV row per document for this search</small>
                                </span>
                                <span className="menu-ext">.csv</span>
                              </button>
                            </div>
                          </>
                        )}
                      </div>
                      <button
                        className="icon-button subtle danger-hover"
                        aria-label="Delete saved search"
                        title="Delete saved search"
                        onClick={() => {
                          closeContextMenu(false);
                          setConfirm({
                            kind: "delete-investigation",
                            investigationId: activeInv.id,
                            name: activeInv.name,
                            branchCount: activeInv.stages.length,
                          });
                        }}
                      >
                        <Trash2 size={16} />
                      </button>
                    </div>
                  </div>

                  {banner && (
                    <div className={`action-banner banner-${banner.tone}`} role="status">
                      <Info size={16} aria-hidden="true" />
                      <span>{banner.text}</span>
                      {activeInv.undoAvailable && banner.text.toLowerCase().includes("undo") && (
                        <button
                          className="button button-secondary button-small"
                          onClick={() => void handleUndo()}
                          disabled={searchBusy}
                        >
                          <Undo2 size={14} /> Undo
                        </button>
                      )}
                      <button
                        className="icon-button subtle"
                        aria-label="Dismiss message"
                        onClick={() => setBanner(null)}
                      >
                        <X size={15} />
                      </button>
                    </div>
                  )}

                  <div className="composer-wrap">
                    <SearchComposer
                      query={query}
                      onQueryChange={setQuery}
                      mode={mode}
                      onModeChange={setMode}
                      matchCase={matchCase}
                      onMatchCaseChange={setMatchCase}
                      onSubmit={submitPrimary}
                      globalActionLabel={isCombined ? "Search All libraries" : undefined}
                      onGlobalSubmit={
                        scope.kind === "documents" ? submitGlobal : undefined
                      }
                      primaryLabel={primaryLabel}
                      scope={scope}
                      onCancelEdit={
                        editingStage
                          ? () => {
                              setEditing(false);
                              setQuery("");
                            }
                          : undefined
                      }
                      disabled={composerDisabled}
                      disabledMessage={disabledMessage}
                      busy={searchBusy}
                      inputRef={searchInputRef}
                    />
                  </div>

                  <div className="workspace-columns">
                    <aside
                      id="search-tree-pane"
                      className="tree-pane"
                      aria-label="Search tree"
                      data-drawer-open={treeDrawerOpen ? "true" : "false"}
                      aria-hidden={isNarrow && !treeDrawerOpen ? true : undefined}
                    >
                      <div className="tree-pane-head">
                        <span className="tree-pane-title">Search tree</span>
                        <button
                          type="button"
                          className="icon-button subtle tree-drawer-close"
                          aria-label="Close search tree"
                          onClick={() => closeTreeDrawer(true)}
                        >
                          <X size={16} />
                        </button>
                      </div>
                      <SearchTree
                        viewKey={
                          isCombined
                            ? `all_libraries:${activeInv.id}`
                            : `library:${activeLibraryId ?? ""}:${activeInv.id}`
                        }
                        scopeLabel={isCombined ? "All libraries" : "this library"}
                        libraryNames={libraryBadgeNames}
                        stages={stages}
                        allCount={searchableCount}
                        activeStageId={activeStageId}
                        activeResult={activeResult}
                        loading={loadingStage}
                        selectedDocumentId={selectedTreeDocumentGroup?.document.id ?? null}
                        newStepId={newStepArrival?.stageId ?? null}
                        newStepNonce={newStepArrival?.nonce ?? 0}
                        disabled={loadingStage || searchBusy}
                        onSelectRoot={handleSelectTreeRoot}
                        onSelectStage={handleSelectTreeStage}
                        onSelectDocument={handleSelectTreeDocument}
                      />
                      <div className="tree-controls">
                        <button
                          type="button"
                          className="button button-quiet button-small"
                          onClick={() => void handleUndo()}
                          disabled={!activeInv.undoAvailable || searchBusy}
                          title="Undo the last search edit"
                        >
                          <Undo2 size={14} /> Undo edit
                        </button>
                        <button
                          type="button"
                          className="button button-quiet button-small"
                          onClick={() => void handleNewInvestigation()}
                          title="Start a new saved search. This search tree stays under its library in the sidebar."
                        >
                          <RotateCcw size={14} /> Start over
                        </button>
                      </div>
                    </aside>

                    {isNarrow && treeDrawerOpen && (
                      <div
                        className="tree-drawer-scrim"
                        aria-hidden="true"
                        onClick={() => closeTreeDrawer(true)}
                      />
                    )}

                    <div className="result-pane">
                      <div
                        className={`result-layer results-layer ${
                          selectedHit ? "is-covered" : ""
                        } ${revealNewStage ? "is-revealing" : ""}`}
                        aria-hidden={selectedHit ? true : undefined}
                      >
                        {loadingStage ? (
                          <div className="result-loading" role="status">
                            <LoaderCircle size={18} className="spin" aria-hidden="true" />
                            Loading search…
                          </div>
                        ) : activeStage && activeResult ? (
                          <ResultsList
                            result={activeResult}
                            stages={stages}
                            selectedHit={selectedHit}
                            onSelectHit={(hit) => void handleSelectHit(hit)}
                            onEditStep={handleEditStep}
                            onSearchEntireLibrary={handleNoResultsGlobal}
                            globalSearchBusy={globalBusy}
                            controlsDisabled={searchBusy || indexingThisLibrary}
                            documentFilter={selectedTreeDocumentGroup}
                            onClearDocumentFilter={() => setSelectedTreeDocumentId(null)}
                            libraryNames={libraryBadgeNames}
                            scopeLabel={isCombined ? "All libraries" : undefined}
                            resultsSnapshot={
                              resultsListSnapshotsRef.current.get(activeResult.stageId) ?? null
                            }
                            onResultsSnapshotChange={(snapshot) => {
                              resultsListSnapshotsRef.current.set(snapshot.stageId, snapshot);
                            }}
                          />
                        ) : activeStage ? (
                          <div className="result-loading" role="status">
                            This search could not be loaded. Select it again to retry.
                          </div>
                        ) : (
                          <div className="root-view">
                            <span className="root-view-icon" aria-hidden="true">
                              <FileText size={22} />
                            </span>
                            <h2>
                              All {plural(searchableCount, "searchable document")}
                              {isCombined ? " in All libraries" : ""}
                            </h2>
                            <p>
                              {isCombined
                                ? "You’re viewing All libraries. Enter a search above to add a new branch from All documents. Existing branches stay in the tree."
                                : "You’re viewing the whole library. Enter a search above to add a new branch from All documents. Existing branches stay in the tree."}
                            </p>
                            {activeInv.undoAvailable && (
                              <button
                                type="button"
                                className="button button-secondary button-small"
                                onClick={() => void handleUndo()}
                              >
                                <Undo2 size={14} /> Undo last change
                              </button>
                            )}
                          </div>
                        )}
                      </div>

                      {selectedHit && (
                        <div
                          className={`result-layer evidence-layer ${
                            evidenceClosing ? "is-closing" : ""
                          }`}
                        >
                          <EvidencePane
                            hit={selectedHit}
                            preview={preview}
                            loading={previewLoading}
                            error={previewError}
                            onClose={handleClosePreview}
                            onRetry={() => void handleSelectHit(selectedHit)}
                            onOpenOriginal={(id) => void handleOpenOriginal(id)}
                            onRevealOriginal={(id) => void handleRevealOriginal(id)}
                            onOpenPdfPage={(id, page) => void handleOpenPdfPage(id, page)}
                            onCopyCitation={() => void handleCopyCitation()}
                            libraryNames={libraryBadgeNames}
                          />
                        </div>
                      )}
                    </div>
                  </div>
                </div>
    ) : null;

  if (booting) {
    // Must stay markup-identical to the static shell in index.html (same
    // classes, image URL, text and attributes) so hydrateRoot adopts the
    // already-painted shell instead of redrawing it.
    return (
      <div className="boot-screen" role="status" aria-live="polite">
        <div className="boot-card">
          <img
            className="boot-mark"
            src={bootMarkUrl}
            alt=""
            width={46}
            height={46}
            decoding="sync"
          />
          <strong>ClueDocs</strong>
          <span>Opening your private workspace…</span>
        </div>
      </div>
    );
  }

  if (bootError) {
    return (
      <div className="boot-screen" role="alert">
        <div className="boot-card boot-error">
          <AlertCircle size={28} />
          <strong>ClueDocs couldn’t open its local workspace</strong>
          <span>{bootError}</span>
          <button className="button button-secondary" onClick={() => window.location.reload()}>
            Try again
          </button>
        </div>
      </div>
    );
  }

  const addDialogCopy = addDialog
    ? sourceDialogCopy({
        scopeKind: addDialog.scopeKind,
        libraries,
        currentLibraryId: addDialog.libraryId,
      })
    : null;

  return (
    <div className="app-shell">
      <Sidebar
        libraries={libraries}
        investigations={investigations}
        activeLibraryId={activeLibraryId}
        activeInvestigationId={activeInv?.id ?? null}
        version={appVersion}
        activeScope={effectiveScope}
        combinedSearchable={overviewResolved?.coverage.searchable}
        revealLibrary={revealLibrary}
        onNewInvestigation={() => handleNewInvestigation()}
        onNewLibrary={() => openAddDialog("new-library")}
        onSelectLibrary={(id) => handleSelectLibrary(id)}
        onSelectAllLibraries={() => handleSelectAllLibraries()}
        onSelectInvestigation={(id) => void handleSelectInvestigation(id)}
      />

      <div className="content-shell">
        <div className="center-column">
          {combinedRefresh && (
            <CombinedRefreshPanel
              state={combinedRefresh}
              onPause={handleCombinedPause}
              onResume={handleCombinedResume}
              onCancel={handleCombinedCancel}
              onRetry={handleCombinedRetry}
              onDismiss={handleCombinedDismiss}
            />
          )}
          {waitingIndex && (
            <div className="source-flow-waiting" role="status">
              <LoaderCircle size={16} className="spin" aria-hidden="true" />
              <span>
                <strong>{waitingIndex.libraryName}</strong> has committed sources waiting to be
                indexed.
              </span>
              <button
                type="button"
                className="button button-secondary button-small"
                onClick={() => void retryWaitingIndex()}
              >
                Retry indexing
              </button>
            </div>
          )}
          {effectiveScope.kind === "empty" ? (
            <div className="empty-scroll">
              <EmptyState
                libraries={libraries}
                onAdded={(result) => void handleSourcesAdded(result)}
                onError={(message) => addToast(message, "error")}
                hideAddCard={addingOpen}
              />
            </div>
          ) : isCombined && overviewResolved ? (
            <>
              <CombinedWorkspaceHeader
                overview={overviewResolved}
                busy={anyIndexing}
                refreshing={combinedRefreshActive}
                onAddSources={() => openAddDialog("add-source")}
                onRefreshAll={handleRefreshAllLibraries}
              />

              {!pdfiumAvailable && (
                <div className="pdfium-warning" role="alert">
                  <AlertCircle size={16} />
                  <span>
                    <strong>PDF search is unavailable on this installation.</strong> {pdfiumMessage}
                  </span>
                </div>
              )}

              {showProgressCard && progress && (
                <IndexProgressCard
                  progress={progress}
                  running={displayedProgressRunning}
                  onPause={(paused) => void handleToggleIndexPause(paused)}
                  onCancel={() => void handleCancelIndex()}
                  onDismiss={() => {
                    if (!indexStatus.running) setProgressVisible(false);
                  }}
                />
              )}

              {investigationView ?? (
                <div className="page-scroll">
                  <CombinedHome
                    overview={overviewResolved}
                    libraries={libraries}
                    libraryNames={libraryBadgeNames}
                    investigations={recentInvestigations}
                    composer={
                      <SearchComposer
                        query={query}
                        onQueryChange={setQuery}
                        mode={mode}
                        onModeChange={setMode}
                        matchCase={matchCase}
                        onMatchCaseChange={setMatchCase}
                        onSubmit={submitPrimary}
                        globalActionLabel="Search All libraries"
                        primaryLabel={primaryLabel}
                        scope={scope}
                        disabled={composerDisabled}
                        disabledMessage={disabledMessage}
                        busy={searchBusy}
                        inputRef={searchInputRef}
                      />
                    }
                    busy={anyIndexing || searchBusy}
                    refreshing={combinedRefreshActive}
                    onRefreshAll={handleRefreshAllLibraries}
                    onAddSources={() => openAddDialog("add-source")}
                    onOpenInvestigation={(id) => void handleSelectInvestigation(id)}
                  />
                </div>
              )}
            </>
          ) : scopedLibrary ? (
            <>
              <WorkspaceHeader
                library={scopedLibrary}
                busy={indexingThisLibrary}
                indexingThisLibrary={indexingThisLibrary}
                onAddSources={() => openAddDialog("add-source")}
                onRefresh={handleIndexRefresh}
                onOpenDetails={openDetails}
                onRename={() =>
                  setRenameTarget({
                    kind: "library",
                    id: scopedLibrary.library.id,
                    name: scopedLibrary.library.name,
                  })
                }
                onDelete={() => setConfirm({ kind: "delete-library" })}
              />

              {!pdfiumAvailable && (
                <div className="pdfium-warning" role="alert">
                  <AlertCircle size={16} />
                  <span>
                    <strong>PDF search is unavailable on this installation.</strong> {pdfiumMessage}
                  </span>
                </div>
              )}

              {showProgressCard && progress && (
                <IndexProgressCard
                  progress={progress}
                  running={displayedProgressRunning}
                  onPause={(paused) => void handleToggleIndexPause(paused)}
                  onCancel={() => void handleCancelIndex()}
                  onDismiss={() => {
                    if (!indexStatus.running) setProgressVisible(false);
                  }}
                />
              )}

              {investigationView ?? (
                <div className="page-scroll">
                  <LibraryHome
                    library={scopedLibrary}
                    investigations={recentInvestigations}
                    busy={indexingThisLibrary || searchBusy}
                    indexingThisLibrary={indexingThisLibrary}
                    onBuildIndex={handleIndexRefresh}
                    onOpenInvestigation={(id) => void handleSelectInvestigation(id)}
                    onOpenCoverage={openDetails}
                    composer={
                      <SearchComposer
                        query={query}
                        onQueryChange={setQuery}
                        mode={mode}
                        onModeChange={setMode}
                        matchCase={matchCase}
                        onMatchCaseChange={setMatchCase}
                        onSubmit={submitPrimary}
                        primaryLabel={primaryLabel}
                        scope={scope}
                        disabled={composerDisabled}
                        disabledMessage={disabledMessage}
                        busy={searchBusy}
                        inputRef={searchInputRef}
                      />
                    }
                  />
                </div>
              )}
            </>
          ) : (
            <div className="empty-scroll">
              <div className="library-loading" role="status">
                Opening this library…
              </div>
            </div>
          )}
        </div>
      </div>

      {addDialog && (
        <Modal
          title={addDialogCopy?.title ?? "Add files or folders"}
          eyebrow={addDialogCopy?.eyebrow ?? ""}
          onClose={() => {
            // Once add_sources is dispatched the dialog stays until the
            // commit resolves and its result is reported.
            if (!addCommitting) setAddDialog(null);
          }}
          dismissLocked={addCommitting}
          width="lg"
        >
          <AddSourcesCard
            key={addDialog.key}
            libraries={libraries}
            scopeKind={addDialog.scopeKind}
            currentLibraryId={addDialog.libraryId}
            autoFocus
            onAdded={(result) => void handleSourcesAdded(result)}
            onError={(message) => addToast(message, "error")}
            onAddingChange={setAddCommitting}
          />
        </Modal>
      )}

      {detailsOpen && scopedLibrary && (
        <CoverageModal
          library={scopedLibrary}
          items={issues}
          loadingItems={issuesLoading}
          busy={indexingThisLibrary}
          onClose={() => setDetailsOpen(false)}
          onRelink={(source) => void handleRelink(source)}
          onRemoveSource={(source) => setConfirm({ kind: "remove-source", source })}
          onRenameLibrary={() => {
            setDetailsOpen(false);
            setRenameTarget({
              kind: "library",
              id: scopedLibrary.library.id,
              name: scopedLibrary.library.name,
            });
          }}
          onDeleteLibrary={() => setConfirm({ kind: "delete-library" })}
          onRefresh={() => {
            setDetailsOpen(false);
            handleIndexRefresh();
          }}
        />
      )}

      {renameTarget && (
        <RenameDialog
          title={renameTarget.kind === "library" ? "Rename library" : "Rename search"}
          eyebrow={renameTarget.kind === "library" ? "Library name" : "Search name"}
          label={renameTarget.kind === "library" ? "Library name" : "Search name"}
          initialName={renameTarget.name}
          onSave={handleRenameSave}
          onClose={() => setRenameTarget(null)}
        />
      )}

      {confirm && (
        <ConfirmDialog
          title={
            confirm.kind === "delete-library"
              ? "Delete this library?"
              : confirm.kind === "delete-branch"
                ? confirm.branchCount > 1
                  ? "Delete this branch and its children?"
                  : "Delete this branch?"
                : confirm.kind === "delete-investigation"
                  ? "Delete this saved search?"
                  : "Remove this source?"
          }
          eyebrow="Please confirm"
          confirmLabel={
            confirm.kind === "delete-library"
              ? "Delete library"
              : confirm.kind === "delete-branch"
                ? confirm.branchCount > 1
                  ? `Delete ${confirm.branchCount} branches`
                  : "Delete branch"
                : confirm.kind === "delete-investigation"
                  ? "Delete saved search"
                  : "Remove source"
          }
          busy={confirmBusy}
          onCancel={() => setConfirm(null)}
          onConfirm={() => void performConfirm()}
          message={
            confirm.kind === "delete-library" && scopedLibrary ? (
              <>
                <p>
                  This removes <strong>{scopedLibrary.library.name}</strong>, its local search
                  index, source list, and saved searches from ClueDocs.
                </p>
                <p data-testid="delete-library-combined-note">
                  Saved searches under <strong>All libraries</strong> are kept, not deleted. They
                  stay dormant while fewer than two libraries remain and reappear here when two
                  libraries are available again. Overlapping files still owned by another indexed
                  library stay searchable through that owner.
                </p>
                <p className="confirm-safe">
                  <Check size={15} /> Your original folders and documents are not touched.
                </p>
              </>
            ) : confirm.kind === "delete-branch" ? (
              <>
                <p>
                  {confirm.branchCount === 1 ? (
                    <>
                      This removes <strong>“{confirm.query}”</strong> from the saved search{" "}
                      <strong>“{confirm.investigationName}”</strong>. Other branches and all
                      indexed documents stay.
                    </>
                  ) : (
                    <>
                      This removes <strong>“{confirm.query}”</strong>,{" "}
                      {nestedBranchPhrase(confirm.branchCount - 1)}, and all of their results
                      from <strong>“{confirm.investigationName}”</strong> ({confirm.branchCount}{" "}
                      branches total). Other branches and all indexed documents stay.
                    </>
                  )}
                </p>
                <p>
                  This cannot be undone. No source documents or index entries are deleted.
                </p>
              </>
            ) : confirm.kind === "delete-investigation" ? (
              <>
                <p>
                  {confirm.branchCount === 1 ? (
                    <>
                      This removes the entire saved search <strong>“{confirm.name}”</strong> and
                      its 1 branch from this computer. Indexed documents stay searchable.
                    </>
                  ) : (
                    <>
                      This removes the entire saved search <strong>“{confirm.name}”</strong> and
                      all {confirm.branchCount} branches in it from this computer. Indexed
                      documents stay searchable.
                    </>
                  )}
                </p>
                <p className="confirm-safe">
                  <Check size={15} /> Your original files and index entries are not deleted.
                </p>
              </>
            ) : confirm.kind === "remove-source" ? (
              <>
                <p>
                  Remove <strong>{confirm.source.displayName}</strong> and its indexed entries from
                  this library?
                </p>
                <p className="confirm-safe">
                  <Check size={15} /> The original files on disk are never changed.
                </p>
              </>
            ) : null
          }
        />
      )}

      {contextMenu && (
        <ContextMenu
          menu={contextMenu}
          onAction={handleContextMenuAction}
          onClose={closeContextMenu}
        />
      )}

      <ToastStack
        toasts={toasts}
        onDismiss={dismissToast}
      />
    </div>
  );
}
