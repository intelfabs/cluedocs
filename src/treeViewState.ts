/**
 * Session-only search-tree view state.
 *
 * This state is deliberately kept outside durable investigations: disclosing a
 * branch, showing a failed search's retry path or expanding a matched-document
 * list must never mark the saved search as edited or call the backend. The
 * module-level map is keyed by the caller's view key (scope + investigation),
 * so every investigation keeps its own root openness, branch disclosure and
 * per-stage document preferences while remounting the tree.
 */

export const TREE_SMALL_STAGE_LIMIT = 40;
export const TREE_DOC_BATCH = 24;
/** Visual indentation stops accumulating after this many real tree levels. */
export const TREE_DEPTH_INDENT_CAP = 4;

export interface StageDocumentViewState {
  /**
   * undefined until the stage first displays non-empty results. The first
   * display initializes it from the matched count; later refreshes and count
   * changes retain the stored (manual or initialized) choice.
   */
  docsOpen?: boolean;
  /** Number of matched documents rendered when the disclosure is open. */
  docBatch: number;
}

export interface TreeViewSyncInput {
  /** Every stage id that currently exists for this view key. */
  stageIds: readonly string[];
  /** The active stage id, or null when the root / a missing stage is active. */
  activeStageId: string | null;
  /** Ancestors of the active stage (never the active stage itself). */
  activeAncestorIds: ReadonlySet<string>;
  /** Number of groups in the loaded active result, or null when unavailable. */
  activeGroupCount: number | null;
}

export interface TreeViewSyncResult {
  changed: boolean;
  reveal: boolean;
}

export interface DocumentDisclosureState {
  open: boolean;
  /** Batch size clamped to the available matched documents. */
  batch: number;
  /** Number of document rows that should be rendered right now. */
  shown: number;
  remaining: number;
}

export class TreeViewStore {
  rootOpen = true;
  /** Open branch ids. The active stage's own branch is independent of its docs. */
  readonly expandedBranches = new Set<string>();
  /** Stage ids seen for the current key; used to tell new nodes from refreshes. */
  readonly knownStageIds = new Set<string>();
  readonly stages = new Map<string, StageDocumentViewState>();
  /** Monotonic request counter consumed by the tree's scroll effect. */
  scrollRequest = 0;
  initialized = false;
  lastActiveStageId: string | null = null;

  private listeners = new Set<() => void>();
  private version = 0;

  readonly subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  };

  readonly getSnapshot = (): number => this.version;

  emit(): void {
    this.version += 1;
    for (const listener of Array.from(this.listeners)) listener();
  }
}

export function createTreeViewStore(): TreeViewStore {
  return new TreeViewStore();
}

const sessionStores = new Map<string, TreeViewStore>();

/** Get or create the session view state for a scope + investigation key. */
export function getSessionTreeViewStore(key: string): TreeViewStore {
  let store = sessionStores.get(key);
  if (!store) {
    store = new TreeViewStore();
    sessionStores.set(key, store);
  }
  return store;
}

export function peekSessionTreeViewStore(key: string): TreeViewStore | undefined {
  return sessionStores.get(key);
}

/** Test/teardown helper: drop every module-level session view state entry. */
export function clearSessionTreeViewStores(): void {
  sessionStores.clear();
}

function ensureStageState(store: TreeViewStore, stageId: string): StageDocumentViewState {
  let state = store.stages.get(stageId);
  if (!state) {
    state = { docBatch: TREE_DOC_BATCH };
    store.stages.set(stageId, state);
  }
  return state;
}

/**
 * Reconcile persisted view state with the current stage list and selection.
 *
 * - Deleted stage ids are pruned from known ids, open branches and document
 *   preferences.
 * - Only the first sync of a never-initialized store, a navigation to a
 *   different active row, or the arrival of a genuinely new stage id reveals
 *   (opens ancestors + scrolls) the active row. Mounting or remounting an
 *   already-initialized store never forces a reveal.
 * - Result refreshes, count changes, selection changes and edits never reveal
 *   or reset a manual disclosure choice.
 */
export function syncTreeView(
  store: TreeViewStore,
  input: TreeViewSyncInput,
): TreeViewSyncResult {
  let changed = false;
  const currentIds = new Set(input.stageIds);

  for (const id of Array.from(store.knownStageIds)) {
    if (!currentIds.has(id)) {
      store.knownStageIds.delete(id);
      changed = true;
    }
  }
  for (const id of Array.from(store.expandedBranches)) {
    if (!currentIds.has(id)) {
      store.expandedBranches.delete(id);
      changed = true;
    }
  }
  for (const id of Array.from(store.stages.keys())) {
    if (!currentIds.has(id)) {
      store.stages.delete(id);
      changed = true;
    }
  }

  let hasNewStage = false;
  for (const id of currentIds) {
    if (!store.knownStageIds.has(id)) {
      store.knownStageIds.add(id);
      hasNewStage = true;
      changed = true;
    }
  }

  const active =
    input.activeStageId && currentIds.has(input.activeStageId) ? input.activeStageId : null;

  const firstOpen = !store.initialized;
  if (firstOpen) {
    store.initialized = true;
    changed = true;
  }

  const activeChanged = store.lastActiveStageId !== active;
  const reveal = firstOpen || activeChanged || hasNewStage;
  if (reveal) {
    if (!store.rootOpen) {
      store.rootOpen = true;
      changed = true;
    }
    if (active) {
      for (const id of input.activeAncestorIds) {
        if (id !== active && currentIds.has(id) && !store.expandedBranches.has(id)) {
          store.expandedBranches.add(id);
          changed = true;
        }
      }
    }
    store.scrollRequest += 1;
    changed = true;
  }

  if (activeChanged) {
    store.lastActiveStageId = active;
    changed = true;
  }

  // First display of non-empty results for this stage chooses its document
  // disclosure default. Later refreshes and count changes never touch it.
  if (active && input.activeGroupCount !== null && input.activeGroupCount > 0) {
    const existing = store.stages.get(active);
    const before = existing?.docsOpen;
    const state = ensureStageState(store, active);
    if (!existing) changed = true;
    if (before === undefined && state.docsOpen === undefined) {
      state.docsOpen = input.activeGroupCount <= TREE_SMALL_STAGE_LIMIT;
      state.docBatch = TREE_DOC_BATCH;
      changed = true;
    }
  }

  return { changed, reveal };
}

export function toggleRootOpen(store: TreeViewStore): void {
  store.rootOpen = !store.rootOpen;
  store.emit();
}

/** Toggle child-search disclosure. Never touches documents or selection. */
export function toggleBranchExpanded(store: TreeViewStore, stageId: string): void {
  if (store.expandedBranches.has(stageId)) store.expandedBranches.delete(stageId);
  else store.expandedBranches.add(stageId);
  store.emit();
}

export function documentDisclosure(
  store: TreeViewStore,
  stageId: string,
  groupCount: number,
): DocumentDisclosureState {
  const state = store.stages.get(stageId);
  const open = state?.docsOpen ?? (groupCount > 0 && groupCount <= TREE_SMALL_STAGE_LIMIT);
  const batch = Math.max(0, Math.min(state?.docBatch ?? TREE_DOC_BATCH, groupCount));
  const shown = open ? batch : 0;
  return { open, batch, shown, remaining: Math.max(0, groupCount - shown) };
}

/** Toggle the active search's matched-document list independently of branches. */
export function toggleDocumentsOpen(
  store: TreeViewStore,
  stageId: string,
  groupCount: number,
): void {
  const state = ensureStageState(store, stageId);
  const currentlyOpen = state.docsOpen ?? (groupCount > 0 && groupCount <= TREE_SMALL_STAGE_LIMIT);
  const open = !currentlyOpen;
  state.docsOpen = open;
  if (open) state.docBatch = TREE_DOC_BATCH;
  store.emit();
}

/** Render the next 24 matched documents, clamped to what actually exists. */
export function showNextDocumentBatch(
  store: TreeViewStore,
  stageId: string,
  groupCount: number,
): void {
  const state = ensureStageState(store, stageId);
  const current = Math.min(state.docBatch ?? TREE_DOC_BATCH, groupCount);
  state.docBatch = Math.min(groupCount, current + TREE_DOC_BATCH);
  state.docsOpen = true;
  store.emit();
}

/** Secondary view control: close root + all branches, keep document preferences. */
export function collapseAllTreeView(store: TreeViewStore): void {
  const changed = store.rootOpen || store.expandedBranches.size > 0;
  store.rootOpen = false;
  store.expandedBranches.clear();
  if (changed) store.emit();
}

/**
 * Secondary view control: reveal only the active ancestry and row. Every
 * branch outside the active ancestry is closed; document preferences remain.
 */
export function showActivePathTreeView(
  store: TreeViewStore,
  activeStageId: string | null,
  ancestorIds: ReadonlySet<string>,
): void {
  store.rootOpen = true;
  store.expandedBranches.clear();
  if (activeStageId) {
    for (const id of ancestorIds) {
      if (id !== activeStageId && store.knownStageIds.has(id)) {
        store.expandedBranches.add(id);
      }
    }
  }
  store.scrollRequest += 1;
  store.emit();
}
