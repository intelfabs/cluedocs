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
import { ConfirmDialog, Modal } from "./components/Modal";
import { CoverageModal } from "./components/CoverageModal";
import { EmptyState } from "./components/EmptyState";
import { EvidencePane, type SelectedHit } from "./components/EvidencePane";
import { IndexProgressCard } from "./components/IndexProgressCard";
import { LibraryHome } from "./components/LibraryHome";
import { RenameDialog } from "./components/RenameDialog";
import { ResultsList } from "./components/ResultsList";
import { SearchComposer } from "./components/SearchComposer";
import { SearchTree } from "./components/SearchTree";
import { Sidebar } from "./components/Sidebar";
import { ToastStack, type ToastMessage } from "./components/Toast";
import { WorkspaceHeader } from "./components/WorkspaceHeader";
import type {
  AddSourcesResponse,
  BlockPreview,
  Bootstrap,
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
  parentStageIdOf,
  plural,
  slugify,
} from "./utils";

type Banner = { text: string; tone: "info" | "notice" } | null;
type ConfirmState =
  | { kind: "delete-library" }
  | { kind: "delete-investigation" }
  | { kind: "remove-source"; source: Source }
  | null;
type RenameTarget =
  | { kind: "library"; id: string; name: string }
  | { kind: "investigation"; id: string; name: string }
  | null;

const EMPTY_INDEX_STATUS: IndexStatus = { running: false, libraryId: null, lastProgress: null };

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
  const [appVersion, setAppVersion] = useState("0.1.2");
  const [pdfiumAvailable, setPdfiumAvailable] = useState(true);
  const [pdfiumMessage, setPdfiumMessage] = useState("");
  const [libraries, setLibraries] = useState<LibrarySummary[]>([]);
  const [investigations, setInvestigations] = useState<Bootstrap["investigations"]>([]);
  const [activeLibrary, setActiveLibrary] = useState<LibraryDetail | null>(null);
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

  const [addingOpen, setAddingOpen] = useState(false);
  const [detailsOpen, setDetailsOpen] = useState(false);
  const [issues, setIssues] = useState<DocumentSummary[]>([]);
  const [issuesLoading, setIssuesLoading] = useState(false);
  const [banner, setBanner] = useState<Banner>(null);
  const [toasts, setToasts] = useState<ToastMessage[]>([]);
  const [confirm, setConfirm] = useState<ConfirmState>(null);
  const [confirmBusy, setConfirmBusy] = useState(false);
  const [renameTarget, setRenameTarget] = useState<RenameTarget>(null);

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
  const evidenceCloseTimerRef = useRef<number | null>(null);
  const evidenceOpenerRef = useRef<HTMLElement | null>(null);
  const newStepNonceRef = useRef(0);
  const toastIdRef = useRef(0);
  const lastFinishRef = useRef<{ libraryId: string; at: number }>({ libraryId: "", at: 0 });
  const isNarrow = useMediaQuery("(max-width: 980px)");

  const clearEvidence = useCallback(() => {
    previewRequestRef.current += 1;
    if (evidenceCloseTimerRef.current !== null) {
      window.clearTimeout(evidenceCloseTimerRef.current);
      evidenceCloseTimerRef.current = null;
    }
    setEvidenceClosing(false);
    evidenceOpenerRef.current = null;
    setSelectedHit(null);
    setPreview(null);
    setPreviewLoading(false);
    setPreviewError(null);
  }, []);

  const closeTreeDrawer = useCallback((restoreFocus = true) => {
    setTreeDrawerOpen(false);
    if (restoreFocus) {
      window.requestAnimationFrame(() => treeTriggerRef.current?.focus({ preventScroll: true }));
    }
  }, []);

  useEffect(() => {
    if (!isNarrow) setTreeDrawerOpen(false);
  }, [isNarrow]);

  useEffect(
    () => () => {
      if (evidenceCloseTimerRef.current !== null) {
        window.clearTimeout(evidenceCloseTimerRef.current);
      }
    },
    [],
  );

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

  const addToast = useCallback(
    (message: string, tone: ToastMessage["tone"] = "info") => {
      const id = ++toastIdRef.current;
      setToasts((previous) => [...previous.slice(-3), { id, message, tone }]);
      window.setTimeout(
        () => setToasts((previous) => previous.filter((toast) => toast.id !== id)),
        tone === "error" ? 9000 : 4800,
      );
    },
    [],
  );

  const refreshAll = useCallback(async (preserveDraft: boolean) => {
    const data = await api.bootstrap();
    setAppVersion(data.appVersion);
    setPdfiumAvailable(data.pdfiumAvailable);
    setPdfiumMessage(data.pdfiumMessage);
    setLibraries(data.libraries);
    setInvestigations(data.investigations);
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
          setActiveInv(view.investigation);
          setStageResult(view.stageResult);
          setActiveStageId(view.investigation.activeStageId ?? storedActive);
          const note = view.notice ?? view.investigation.refreshNote;
          setBanner(note ? { text: note, tone: "info" } : null);
        } finally {
          setLoadingStage(false);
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
    try {
      const data = await api.bootstrap();
      setLibraries(data.libraries);
      setInvestigations(data.investigations);
      if (data.activeLibrary) setActiveLibrary(data.activeLibrary);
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

  const scheduleIndexFinished = useCallback(
    (libraryId: string) => {
      const now = Date.now();
      if (
        lastFinishRef.current.libraryId === libraryId &&
        now - lastFinishRef.current.at < 1400
      ) {
        return;
      }
      lastFinishRef.current = { libraryId, at: now };
      void refreshAll(true).catch((error) => {
        addToast(errorMessage(error), "error");
      });
    },
    [refreshAll, addToast],
  );

  useEffect(() => {
    if (!isTauriRuntime()) return;
    let disposed = false;
    let unlistenProgress: (() => void) | undefined;
    let unlistenFinished: (() => void) | undefined;
    Promise.all([
      listen<IndexProgress>("index-progress", (event) => {
        const update = event.payload;
        setProgress(update);
        setProgressVisible(true);
        if (terminalPhase(update.phase)) {
          setIndexStatus({ running: false, libraryId: update.libraryId, lastProgress: update });
          setStartingIndex(null);
          scheduleIndexFinished(update.libraryId);
        } else {
          setStartingIndex(null);
          setIndexStatus({
            running: true,
            libraryId: update.libraryId,
            lastProgress: update,
          });
        }
      }),
      listen<string>("index-finished", (event) => {
        setStartingIndex(null);
        scheduleIndexFinished(event.payload);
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
  }, [scheduleIndexFinished]);

  // Load non-searchable file rows whenever the coverage dialog is open and
  // the library's index revision changes.
  useEffect(() => {
    if (!detailsOpen || !activeLibrary) return;
    let cancelled = false;
    setIssuesLoading(true);
    api
      .listNonSearchable(activeLibrary.library.id)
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
  }, [detailsOpen, activeLibrary?.library.id, activeLibrary?.library.indexRevision, addToast]);

  const startIndexNow = useCallback(
    async (libraryId: string): Promise<boolean> => {
      if (indexBusyRef.current) {
        addToast("Indexing is already running. Wait for it to finish or cancel it first.", "info");
        return false;
      }
      indexBusyRef.current = true;
      setStartingIndex(libraryId);
      setProgress(progressInitial(libraryId));
      setProgressVisible(true);
      try {
        await api.startIndex(libraryId);
        setIndexStatus({ running: true, libraryId, lastProgress: null });
        return true;
      } catch (error) {
        setStartingIndex(null);
        indexBusyRef.current = false;
        setProgressVisible(false);
        addToast(errorMessage(error), "error");
        return false;
      }
    },
    [addToast],
  );

  const handleSourcesAdded = useCallback(
    async (result: AddSourcesResponse) => {
      setAddingOpen(false);
      try {
        await refreshAll(true);
        let started = false;
        if (result.needsIndexing) started = await startIndexNow(result.library.id);
        const pieces = [
          `Added ${plural(result.addedSources.length, "source")}`,
          `${plural(result.totalAddedDocuments, "document")} discovered`,
        ];
        if (started) pieces.push("indexing started");
        else if (result.totalAddedDocuments === 0) pieces.push("no supported documents found yet");
        else if (!result.needsIndexing) pieces.push("no new text to index");
        addToast(pieces.join(" · "), "success");
        if (result.skipped.length > 0) {
          addToast(
            `${plural(result.skipped.length, "selected path")} skipped: ${result.skipped[0].reason}`,
            "info",
          );
        }
      } catch (error) {
        addToast(errorMessage(error), "error");
      }
    },
    [refreshAll, startIndexNow, addToast],
  );

  const handleSelectLibrary = useCallback(
    async (libraryId: string) => {
      if (!activeLibrary || activeLibrary.library.id !== libraryId) {
        try {
          await api.activateLibrary(libraryId);
        } catch (error) {
          addToast(errorMessage(error), "error");
          return;
        }
      } else {
        try {
          await api.newInvestigationDraft();
        } catch (error) {
          addToast(errorMessage(error), "error");
          return;
        }
      }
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
      try {
        await refreshAll(true);
      } catch (error) {
        addToast(errorMessage(error), "error");
      }
    },
    [activeLibrary, refreshAll, addToast, clearEvidence],
  );

  const handleSelectInvestigation = useCallback(
    async (investigationId: string) => {
      try {
        await api.openInvestigation(investigationId);
        setEditing(false);
        setQuery("");
        setBanner(null);
        setSelectedTreeDocumentId(null);
        setNewStepArrival(null);
        clearEvidence();
        await refreshAll(true);
      } catch (error) {
        addToast(errorMessage(error), "error");
      }
    },
    [refreshAll, addToast, clearEvidence],
  );

  const handleNewInvestigation = useCallback(async () => {
    try {
      await api.newInvestigationDraft();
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
      setDetailsOpen(false);
    } catch (error) {
      addToast(errorMessage(error), "error");
    }
  }, [addToast, clearEvidence]);

  const loadStage = useCallback(
    async (stageId: string) => {
      setLoadingStage(true);
      setSelectedTreeDocumentId(null);
      setNewStepArrival(null);
      clearEvidence();
      setExportOpen(false);
      try {
        const view = await api.getStageView(stageId);
        setActiveInv(view.investigation);
        setStageResult(view.stageResult);
        setActiveStageId(view.investigation.activeStageId ?? stageId);
        const note = view.notice ?? view.investigation.refreshNote;
        setBanner(note ? { text: note, tone: "info" } : null);
      } catch (error) {
        addToast(errorMessage(error), "error");
      } finally {
        setLoadingStage(false);
      }
    },
    [addToast, clearEvidence],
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
    setEditing(false);
    setQuery("");
    setExportOpen(false);
    setNewStepArrival(null);
    clearEvidence();
    setSelectedTreeDocumentId(null);
    setActiveStageId(null);
    setStageResult(null);
    const investigationId = activeInv.id;
    setActiveInv((previous) =>
      previous && previous.id === investigationId
        ? { ...previous, activeStageId: null }
        : previous,
    );
    void api
      .setActiveStage(investigationId, null)
      .then((updated) => {
        setActiveInv((previous) =>
          previous && previous.id === updated.id ? updated : previous,
        );
      })
      .catch((error) => addToast(errorMessage(error), "error"));
    if (isNarrow) closeTreeDrawer(true);
  }, [activeInv, addToast, clearEvidence, closeTreeDrawer, isNarrow, loadingStage]);

  // Selecting a document is a local view filter only: no search, stage,
  // extraction, reconciliation, or saved-investigation mutation happens here.
  const handleSelectTreeDocument = useCallback(
    (group: DocumentHitGroup) => {
      clearEvidence();
      setSelectedTreeDocumentId(group.document.id);
      if (isNarrow) closeTreeDrawer(true);
    },
    [clearEvidence, closeTreeDrawer, isNarrow],
  );

  const handleEditStep = useCallback(() => {
    if (!activeInv || !activeStageId) return;
    const stage = activeInv.stages.find((item) => item.id === activeStageId);
    if (!stage) return;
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
  }, [activeInv, activeStageId, clearEvidence]);

  const runSearch = useCallback(
    async (
      target: SearchTarget,
      override?: { query?: string; mode?: SearchMode; matchCase?: boolean },
      fromNoResults = false,
    ) => {
      if (!activeLibrary || searchBusy) return;
      const chosenQuery = (override?.query ?? query).trim();
      const chosenMode = override?.mode ?? mode;
      const chosenCase = override?.matchCase ?? matchCase;
      if (!chosenQuery) {
        addToast("Enter a word or phrase to search for.", "info");
        return;
      }
      setSearchBusy(true);
      setNewStepArrival(null);
      if (fromNoResults) setGlobalBusy(true);
      const request: SearchRequest = {
        investigationId: activeInv?.id ?? null,
        libraryId: activeLibrary.library.id,
        query: chosenQuery,
        mode: chosenMode,
        matchCase: chosenCase,
        target,
      };
      try {
        const response = await api.runSearch(request);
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
        addToast(errorMessage(error), "error");
      } finally {
        setSearchBusy(false);
        setGlobalBusy(false);
      }
    },
    [
      activeLibrary,
      activeInv?.id,
      addToast,
      clearEvidence,
      matchCase,
      mode,
      query,
      searchBusy,
      syncSidebar,
    ],
  );

  const handleUndo = useCallback(async () => {
    if (!activeInv || searchBusy) return;
    setSearchBusy(true);
    setExportOpen(false);
    try {
      const response = await api.undoLastAction(activeInv.id);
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
      addToast(errorMessage(error), "error");
    } finally {
      setSearchBusy(false);
    }
  }, [activeInv, addToast, clearEvidence, searchBusy, syncSidebar]);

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
    closeTreeDrawer,
    detailsOpen,
    exportOpen,
    handleUndo,
    renameTarget,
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

  const activeLibraryId = activeLibrary?.library.id ?? null;
  const indexingThisLibrary =
    (indexStatus.running && indexStatus.libraryId === activeLibraryId) ||
    startingIndex === activeLibraryId;
  const anyIndexing = startingIndex !== null || indexStatus.running;
  const searchLocked = indexingThisLibrary || loadingStage;
  const searchDisabledReason = loadingStage
    ? "Loading this search’s results…"
    : indexingThisLibrary
      ? "Indexing is in progress. Search becomes available as soon as this refresh finishes."
      : undefined;

  const handleIndexRefresh = useCallback(() => {
    if (!activeLibraryId) return;
    void startIndexNow(activeLibraryId);
  }, [activeLibraryId, startIndexNow]);

  const handleSelectHit = useCallback(
    async (hit: SelectedHit) => {
      if (evidenceCloseTimerRef.current !== null) {
        window.clearTimeout(evidenceCloseTimerRef.current);
        evidenceCloseTimerRef.current = null;
      }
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
    [],
  );

  const handleClosePreview = useCallback(() => {
    if (!selectedHit) return;
    previewRequestRef.current += 1;
    if (evidenceCloseTimerRef.current !== null) {
      window.clearTimeout(evidenceCloseTimerRef.current);
      evidenceCloseTimerRef.current = null;
    }
    setPreviewLoading(false);
    setPreviewError(null);
    const restoreOpenerFocus = () => {
      const opener = evidenceOpenerRef.current;
      evidenceOpenerRef.current = null;
      if (opener && opener.isConnected) {
        window.requestAnimationFrame(() => opener.focus({ preventScroll: true }));
      }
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
  }, [selectedHit]);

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
    const citation = `${selectedHit.document.relativePath} — ${preview?.locatorLabel ?? selectedHit.locatorLabel}`;
    try {
      await copyToClipboard(citation);
      addToast("Citation copied to clipboard.", "success");
    } catch (error) {
      addToast(`Couldn't copy the citation: ${errorMessage(error)}`, "error");
    }
  }, [addToast, preview?.locatorLabel, selectedHit]);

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
      if (!chosen || !activeLibrary) return;
      try {
        await api.relinkSource(source.id, chosen, null);
        setDetailsOpen(false);
        await refreshAll(true);
        const started = await startIndexNow(activeLibrary.library.id);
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
    [activeLibrary, addToast, refreshAll, startIndexNow],
  );

  const performConfirm = useCallback(async () => {
    if (!confirm || confirmBusy) return;
    setConfirmBusy(true);
    try {
      if (confirm.kind === "delete-library" && activeLibrary) {
        const name = activeLibrary.library.name;
        await api.deleteLibrary(activeLibrary.library.id);
        setConfirm(null);
        setDetailsOpen(false);
        clearEvidence();
        setBanner(null);
        await refreshAll(false);
        addToast(`Deleted library “${name}”. Original files were not touched.`, "success");
      } else if (confirm.kind === "delete-investigation" && activeInv) {
        const name = activeInv.name;
        await api.deleteInvestigation(activeInv.id);
        setConfirm(null);
        clearEvidence();
        setBanner(null);
        await refreshAll(false);
        addToast(`Deleted search “${name}”. Indexed documents are still searchable.`, "success");
      } else if (confirm.kind === "remove-source") {
        const sourceName = confirm.source.displayName;
        const updated = await api.removeSource(confirm.source.id);
        setConfirm(null);
        setActiveLibrary(updated);
        await refreshAll(true);
        addToast(`Removed source “${sourceName}” from the library. The original was not changed.`, "success");
      }
    } catch (error) {
      addToast(errorMessage(error), "error");
      setConfirm(null);
    } finally {
      setConfirmBusy(false);
    }
  }, [activeInv, activeLibrary, addToast, clearEvidence, confirm, confirmBusy, refreshAll]);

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
  const rootSelected = Boolean(activeInv) && !selectedStage;
  const composerVisible = Boolean(activeLibrary);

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

  const scope = useMemo(() => {
    if (!activeLibrary) {
      return {
        primaryLabel: "Find in all indexed documents",
        scopeEyebrow: "First search",
        scopeTitle: "",
        scopeDetail: undefined as string | undefined,
      };
    }
    const searchable = activeLibrary.coverage.searchable;
    if (editingStage) {
      const editingParentId = parentStageIdOf(editingStage);
      const parentStage =
        editingParentId != null
          ? stages.find((stage) => stage.id === editingParentId)
          : null;
      return {
        primaryLabel: "Update this search",
        scopeEyebrow: "Editing search",
        scopeTitle:
          editingStage.scopeKind === "library"
            ? `Same scope: all ${plural(editingStage.scopeDocumentCount, "searchable document")}`
            : `Same scope: the ${plural(editingStage.scopeDocumentCount, "document")} matched by ${
                parentStage ? `“${parentStage.query}”` : "its parent search"
              }`,
        scopeDetail:
          "Recomputes this search and its descendants. Other branches stay untouched, and Undo restores the previous results.",
      };
    }
    if (activeInv && selectedStage) {
      const count = selectedStage.matchedDocumentCount;
      return {
        primaryLabel:
          count > 0 ? narrowButtonLabel(count) : "No documents to narrow inside",
        scopeEyebrow: "Inside this search",
        scopeTitle:
          count > 0
            ? `Inside ${plural(count, "document")} matched by “${selectedStage.query}”`
            : `“${selectedStage.query}” matched no documents`,
        scopeDetail:
          count > 0
            ? "Searches the full extracted content of these documents, not only the passages that matched before."
            : "Edit this search, return to All documents, or search the entire library.",
      };
    }
    return {
      primaryLabel: "Find in all indexed documents",
      scopeEyebrow: activeInv ? "All documents" : "First search",
      scopeTitle: `All ${plural(searchable, "searchable document")} in ${activeLibrary.library.name}`,
      scopeDetail:
        rootSelected && stages.length > 0
          ? "Adds a new branch from All documents. Existing branches stay in the tree."
          : "Searches the full extracted text of every indexed PDF, DOCX, TXT, and Markdown document.",
    };
  }, [activeInv, activeLibrary, editingStage, rootSelected, selectedStage, stages]);

  const submitPrimary = useCallback(() => {
    if (!activeLibrary) return;
    if (editingStage) {
      void runSearch({ type: "edit", stage_id: editingStage.id });
    } else if (activeInv && selectedStage) {
      if (selectedStage.matchedDocumentCount === 0) return;
      void runSearch({ type: "narrow", after_stage_id: selectedStage.id });
    } else {
      void runSearch({ type: "global" });
    }
  }, [activeLibrary, activeInv, editingStage, runSearch, selectedStage]);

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
    setExportOpen(false);
    setDetailsOpen(true);
  }, []);

  const canSearch = Boolean(activeLibrary && activeLibrary.coverage.searchable > 0);
  const composerDisabled = !canSearch || searchLocked || searchBusy;
  const disabledMessage = !activeLibrary
    ? undefined
    : !canSearch
      ? activeLibrary.coverage.pending + activeLibrary.coverage.changed > 0
        ? "This library has files waiting to be indexed. Build the index to start searching."
        : "There are no searchable documents in this library yet."
      : searchDisabledReason;

  const showProgressCard = Boolean(
    progress &&
      activeLibrary &&
      progress.libraryId === activeLibrary.library.id &&
      progressVisible,
  );
  const stageIdForActions = stageResult?.stageId ?? null;
  const hasMatches = Boolean(stageResult && stageResult.matchedDocumentCount > 0);
  const recentInvestigations = useMemo(
    () => investigations,
    [investigations],
  );

  if (booting) {
    return (
      <div className="boot-screen" role="status" aria-live="polite">
        <div className="boot-card">
          <div className="boot-mark" aria-hidden="true" />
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

  return (
    <div className="app-shell">
      <Sidebar
        libraries={libraries}
        investigations={investigations}
        activeLibraryId={activeLibraryId}
        activeInvestigationId={activeInv?.id ?? null}
        version={appVersion}
        onNewInvestigation={() => void handleNewInvestigation()}
        onAddSources={() => {
          setExportOpen(false);
          setAddingOpen(true);
        }}
        onSelectLibrary={(id) => void handleSelectLibrary(id)}
        onSelectInvestigation={(id) => void handleSelectInvestigation(id)}
      />

      <div className="content-shell">
        <div className="center-column">
          {!activeLibrary ? (
            <div className="empty-scroll">
              <EmptyState
                onAdded={(result) => void handleSourcesAdded(result)}
                onError={(message) => addToast(message, "error")}
                hideAddCard={addingOpen}
              />
            </div>
          ) : (
            <>
              <WorkspaceHeader
                library={activeLibrary}
                busy={indexingThisLibrary}
                indexingThisLibrary={indexingThisLibrary}
                onAddSources={() => {
                  setExportOpen(false);
                  setAddingOpen(true);
                }}
                onRefresh={handleIndexRefresh}
                onOpenDetails={openDetails}
                onRename={() =>
                  setRenameTarget({
                    kind: "library",
                    id: activeLibrary.library.id,
                    name: activeLibrary.library.name,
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
                  running={
                    progress.libraryId === startingIndex ||
                    (indexStatus.running && indexStatus.libraryId === progress.libraryId)
                  }
                  onPause={(paused) => void handleToggleIndexPause(paused)}
                  onCancel={() => void handleCancelIndex()}
                  onDismiss={() => {
                    if (!indexStatus.running) setProgressVisible(false);
                  }}
                />
              )}

              {activeInv && stages.length > 0 ? (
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
                        aria-label="Delete search"
                        title="Delete search"
                        onClick={() => setConfirm({ kind: "delete-investigation" })}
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
                      onGlobalSubmit={
                        !editingStage && activeInv && selectedStage ? submitGlobal : undefined
                      }
                      primaryLabel={scope.primaryLabel}
                      scopeEyebrow={scope.scopeEyebrow}
                      scopeTitle={scope.scopeTitle}
                      scopeDetail={scope.scopeDetail}
                      editing={Boolean(editingStage)}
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
                        stages={stages}
                        allCount={activeLibrary.coverage.searchable}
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
                          title="Start a new saved search. This search tree stays in Saved searches."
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
                              All{" "}
                              {plural(activeLibrary.coverage.searchable, "searchable document")}
                            </h2>
                            <p>
                              You’re viewing the whole library. Enter a search above to add a new
                              branch from All documents. Existing branches stay in the tree.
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
                            onOpenPdfPage={(id, page) => void handleOpenPdfPage(id, page)}
                            onCopyCitation={() => void handleCopyCitation()}
                          />
                        </div>
                      )}
                    </div>
                  </div>
                </div>
              ) : (
                <div className="page-scroll">
                  <LibraryHome
                    library={activeLibrary}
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
                        primaryLabel={scope.primaryLabel}
                        scopeEyebrow={scope.scopeEyebrow}
                        scopeTitle={scope.scopeTitle}
                        scopeDetail={scope.scopeDetail}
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
          )}
        </div>
      </div>

      {addingOpen && (
        <Modal
          title="Add sources"
          eyebrow={activeLibrary?.library.name ?? "New library"}
          onClose={() => setAddingOpen(false)}
          width="lg"
        >
          <AddSourcesCard
            libraryId={activeLibrary?.library.id ?? null}
            libraryName={activeLibrary?.library.name}
            autoFocus
            onAdded={(result) => void handleSourcesAdded(result)}
            onError={(message) => addToast(message, "error")}
          />
        </Modal>
      )}

      {detailsOpen && activeLibrary && (
        <CoverageModal
          library={activeLibrary}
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
              id: activeLibrary.library.id,
              name: activeLibrary.library.name,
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
              : confirm.kind === "delete-investigation"
                ? "Delete this search?"
                : "Remove this source?"
          }
          eyebrow="Please confirm"
          confirmLabel={
            confirm.kind === "delete-library"
              ? "Delete library"
              : confirm.kind === "delete-investigation"
                ? "Delete search"
                : "Remove source"
          }
          busy={confirmBusy}
          onCancel={() => setConfirm(null)}
          onConfirm={() => void performConfirm()}
          message={
            confirm.kind === "delete-library" && activeLibrary ? (
              <>
                <p>
                  This removes <strong>{activeLibrary.library.name}</strong>, its local search
                  index, source list, and saved searches from ClueDocs.
                </p>
                <p className="confirm-safe">
                  <Check size={15} /> Your original folders and documents are not touched.
                </p>
              </>
            ) : confirm.kind === "delete-investigation" && activeInv ? (
              <>
                <p>
                  This removes the saved search <strong>{activeInv.name}</strong> from this
                  computer. Indexed documents stay searchable.
                </p>
                <p className="confirm-safe">
                  <Check size={15} /> No source documents or index entries are deleted.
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

      <ToastStack
        toasts={toasts}
        onDismiss={(id) =>
          setToasts((previous) => previous.filter((toast) => toast.id !== id))
        }
      />
    </div>
  );
}
