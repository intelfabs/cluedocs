import { describe, expect, it, vi } from "vitest";
import {
  TREE_DOC_BATCH,
  TREE_SMALL_STAGE_LIMIT,
  clearSessionTreeViewStores,
  collapseAllTreeView,
  createTreeViewStore,
  documentDisclosure,
  getSessionTreeViewStore,
  peekSessionTreeViewStore,
  showActivePathTreeView,
  showNextDocumentBatch,
  syncTreeView,
  toggleBranchExpanded,
  toggleDocumentsOpen,
  toggleRootOpen,
  type TreeViewStore,
} from "../treeViewState";

interface SyncOptions {
  stageIds: string[];
  activeStageId?: string | null;
  ancestors?: string[];
  groups?: number | null;
}

function sync(store: TreeViewStore, options: SyncOptions) {
  return syncTreeView(store, {
    stageIds: options.stageIds,
    activeStageId: options.activeStageId ?? null,
    activeAncestorIds: new Set(options.ancestors ?? []),
    activeGroupCount: options.groups === undefined ? null : options.groups,
  });
}

describe("treeViewState store", () => {
  it("defaults the first open to root open, active ancestors expanded and unrelated branches closed", () => {
    const store = createTreeViewStore();
    const result = sync(store, {
      stageIds: ["stage-root", "stage-child", "stage-unrelated"],
      activeStageId: "stage-child",
      ancestors: ["stage-root"],
      groups: 5,
    });

    expect(result.reveal).toBe(true);
    expect(result.changed).toBe(true);
    expect(store.rootOpen).toBe(true);
    expect(Array.from(store.expandedBranches)).toEqual(["stage-root"]);
    expect(Array.from(store.knownStageIds).sort()).toEqual([
      "stage-child",
      "stage-root",
      "stage-unrelated",
    ]);
    expect(store.stages.get("stage-child")).toEqual({ docsOpen: true, docBatch: TREE_DOC_BATCH });
    expect(store.stages.has("stage-root")).toBe(false);
    expect(store.stages.has("stage-unrelated")).toBe(false);
    expect(store.lastActiveStageId).toBe("stage-child");
    expect(store.scrollRequest).toBe(1);
  });

  it("with the root active on first open expands no branches (top-level searches only)", () => {
    const store = createTreeViewStore();
    sync(store, {
      stageIds: ["stage-root", "stage-child"],
      activeStageId: null,
      groups: null,
    });
    expect(store.rootOpen).toBe(true);
    expect(store.expandedBranches.size).toBe(0);
    expect(store.lastActiveStageId).toBeNull();
  });

  it("initializes document disclosure by count: 0 empty, 1-40 open, more than 40 closed", () => {
    const zero = createTreeViewStore();
    sync(zero, { stageIds: ["stage-a"], activeStageId: "stage-a", groups: 0 });
    expect(zero.stages.get("stage-a")).toBeUndefined();
    expect(documentDisclosure(zero, "stage-a", 0)).toMatchObject({
      open: false,
      shown: 0,
      remaining: 0,
    });

    const small = createTreeViewStore();
    sync(small, {
      stageIds: ["stage-a"],
      activeStageId: "stage-a",
      groups: TREE_SMALL_STAGE_LIMIT,
    });
    expect(small.stages.get("stage-a")?.docsOpen).toBe(true);

    const large = createTreeViewStore();
    sync(large, {
      stageIds: ["stage-a"],
      activeStageId: "stage-a",
      groups: TREE_SMALL_STAGE_LIMIT + 1,
    });
    expect(large.stages.get("stage-a")?.docsOpen).toBe(false);
    expect(documentDisclosure(large, "stage-a", TREE_SMALL_STAGE_LIMIT + 1).open).toBe(false);
  });

  it("keeps first-display defaults after a zero-result stage later gains results", () => {
    const store = createTreeViewStore();
    sync(store, { stageIds: ["stage-a"], activeStageId: "stage-a", groups: 0 });
    expect(store.stages.has("stage-a")).toBe(false);
    sync(store, { stageIds: ["stage-a"], activeStageId: "stage-a", groups: 3 });
    expect(store.stages.get("stage-a")?.docsOpen).toBe(true);
  });

  it("does not reveal or reset manual choices on result refresh or count changes", () => {
    const store = createTreeViewStore();
    sync(store, {
      stageIds: ["stage-root", "stage-child"],
      activeStageId: "stage-child",
      ancestors: ["stage-root"],
      groups: 2,
    });
    toggleBranchExpanded(store, "stage-root");
    toggleDocumentsOpen(store, "stage-child", 2);
    expect(store.expandedBranches.has("stage-root")).toBe(false);
    expect(store.stages.get("stage-child")?.docsOpen).toBe(false);
    const scrollBefore = store.scrollRequest;

    const refreshed = sync(store, {
      stageIds: ["stage-root", "stage-child"],
      activeStageId: "stage-child",
      ancestors: ["stage-root"],
      groups: 65,
    });
    expect(refreshed.reveal).toBe(false);
    expect(refreshed.changed).toBe(false);
    expect(store.expandedBranches.has("stage-root")).toBe(false);
    expect(store.stages.get("stage-child")?.docsOpen).toBe(false);
    expect(store.scrollRequest).toBe(scrollBefore);
  });

  it("reveals only for a new stage id or an active navigation change", () => {
    const store = createTreeViewStore();
    sync(store, {
      stageIds: ["stage-root", "stage-child", "stage-other"],
      activeStageId: "stage-child",
      ancestors: ["stage-root"],
      groups: 1,
    });
    toggleBranchExpanded(store, "stage-root");
    expect(store.expandedBranches.has("stage-root")).toBe(false);
    const before = store.scrollRequest;

    // A genuinely new node (not a refresh) reveals the active path again.
    const added = sync(store, {
      stageIds: ["stage-root", "stage-child", "stage-other", "stage-new"],
      activeStageId: "stage-child",
      ancestors: ["stage-root"],
      groups: 1,
    });
    expect(added.reveal).toBe(true);
    expect(store.expandedBranches.has("stage-root")).toBe(true);
    expect(store.scrollRequest).toBe(before + 1);

    // Navigation to another row reveals that row's ancestry.
    const navigated = sync(store, {
      stageIds: ["stage-root", "stage-child", "stage-other", "stage-new"],
      activeStageId: "stage-new",
      ancestors: [],
      groups: 4,
    });
    expect(navigated.reveal).toBe(true);
    expect(store.lastActiveStageId).toBe("stage-new");
    expect(store.scrollRequest).toBe(before + 2);
    // The previously active stage's document preference is retained.
    expect(store.stages.get("stage-child")?.docsOpen).toBe(true);
    expect(store.stages.get("stage-new")?.docsOpen).toBe(true);
  });

  it("prunes deleted stage ids from known ids, open branches and document preferences", () => {
    const store = createTreeViewStore();
    sync(store, {
      stageIds: ["stage-root", "stage-child", "stage-gone"],
      activeStageId: "stage-child",
      ancestors: ["stage-root", "stage-gone"],
      groups: 2,
    });
    expect(store.expandedBranches.has("stage-gone")).toBe(true);
    expect(store.stages.has("stage-child")).toBe(true);

    sync(store, {
      stageIds: ["stage-root"],
      activeStageId: "stage-root",
      ancestors: [],
      groups: 1,
    });
    expect(store.knownStageIds.has("stage-gone")).toBe(false);
    expect(store.knownStageIds.has("stage-child")).toBe(false);
    expect(store.expandedBranches.has("stage-gone")).toBe(false);
    expect(store.stages.has("stage-child")).toBe(false);
    expect(store.stages.get("stage-root")?.docsOpen).toBe(true);

    // Re-adding a pruned id is a new node and reveals again.
    const readded = sync(store, {
      stageIds: ["stage-root", "stage-gone"],
      activeStageId: "stage-root",
      ancestors: [],
      groups: 1,
    });
    expect(readded.reveal).toBe(true);
  });

  it("batches expanded documents 24 at a time and clamps to the available count", () => {
    const store = createTreeViewStore();
    sync(store, { stageIds: ["stage-a"], activeStageId: "stage-a", groups: 65 });
    expect(documentDisclosure(store, "stage-a", 65)).toMatchObject({ open: false, shown: 0 });

    toggleDocumentsOpen(store, "stage-a", 65);
    expect(documentDisclosure(store, "stage-a", 65)).toMatchObject({
      open: true,
      shown: 24,
      remaining: 41,
    });

    showNextDocumentBatch(store, "stage-a", 65);
    expect(documentDisclosure(store, "stage-a", 65).shown).toBe(48);
    showNextDocumentBatch(store, "stage-a", 65);
    expect(documentDisclosure(store, "stage-a", 65).shown).toBe(65);
    expect(documentDisclosure(store, "stage-a", 65).remaining).toBe(0);
    showNextDocumentBatch(store, "stage-a", 65);
    expect(documentDisclosure(store, "stage-a", 65).shown).toBe(65);

    // Clamp when the available data shrinks below the stored batch.
    expect(documentDisclosure(store, "stage-a", 30)).toMatchObject({
      shown: 30,
      remaining: 0,
    });
    showNextDocumentBatch(store, "stage-a", 30);
    expect(documentDisclosure(store, "stage-a", 30).shown).toBe(30);

    // Reopening starts a fresh first batch.
    toggleDocumentsOpen(store, "stage-a", 65);
    toggleDocumentsOpen(store, "stage-a", 65);
    expect(store.stages.get("stage-a")?.docBatch).toBe(TREE_DOC_BATCH);
    expect(documentDisclosure(store, "stage-a", 65).shown).toBe(24);
  });

  it("clamps the 40-document boundary batch to 40 instead of 48", () => {
    const store = createTreeViewStore();
    sync(store, { stageIds: ["stage-a"], activeStageId: "stage-a", groups: 40 });
    expect(documentDisclosure(store, "stage-a", 40)).toMatchObject({
      open: true,
      shown: 24,
      remaining: 16,
    });
    showNextDocumentBatch(store, "stage-a", 40);
    expect(store.stages.get("stage-a")?.docBatch).toBe(40);
    expect(documentDisclosure(store, "stage-a", 40)).toMatchObject({
      shown: 40,
      remaining: 0,
    });
  });

  it("collapses all and shows the active path without destroying document preferences", () => {
    const store = createTreeViewStore();
    sync(store, {
      stageIds: ["stage-root", "stage-child", "stage-other", "stage-other-child"],
      activeStageId: "stage-child",
      ancestors: ["stage-root"],
      groups: 65,
    });
    toggleDocumentsOpen(store, "stage-child", 65);
    showNextDocumentBatch(store, "stage-child", 65);
    toggleBranchExpanded(store, "stage-other");
    expect(Array.from(store.expandedBranches).sort()).toEqual(["stage-other", "stage-root"]);
    const scrollBefore = store.scrollRequest;

    collapseAllTreeView(store);
    expect(store.rootOpen).toBe(false);
    expect(store.expandedBranches.size).toBe(0);
    expect(store.stages.get("stage-child")).toEqual({ docsOpen: true, docBatch: 48 });
    expect(store.scrollRequest).toBe(scrollBefore);

    // Re-syncing the already-initialized store (the remount path) neither
    // reopens the root nor requests another reveal/scroll.
    const afterCollapse = sync(store, {
      stageIds: ["stage-root", "stage-child", "stage-other", "stage-other-child"],
      activeStageId: "stage-child",
      ancestors: ["stage-root"],
      groups: 65,
    });
    expect(afterCollapse.reveal).toBe(false);
    expect(afterCollapse.changed).toBe(false);
    expect(store.rootOpen).toBe(false);
    expect(store.expandedBranches.size).toBe(0);
    expect(store.scrollRequest).toBe(scrollBefore);

    showActivePathTreeView(store, "stage-child", new Set(["stage-root"]));
    expect(store.rootOpen).toBe(true);
    expect(Array.from(store.expandedBranches)).toEqual(["stage-root"]);
    expect(store.stages.get("stage-child")).toEqual({ docsOpen: true, docBatch: 48 });
    expect(store.scrollRequest).toBe(scrollBefore + 1);

    // With the root active, only the root row/top-level searches are revealed.
    showActivePathTreeView(store, null, new Set(["stage-root"]));
    expect(store.rootOpen).toBe(true);
    expect(store.expandedBranches.size).toBe(0);
  });

  it("notifies subscribers on view-only changes", () => {
    const store = createTreeViewStore();
    const listener = vi.fn();
    const unsubscribe = store.subscribe(listener);
    toggleRootOpen(store);
    expect(store.rootOpen).toBe(false);
    toggleBranchExpanded(store, "stage-a");
    toggleDocumentsOpen(store, "stage-a", 3);
    expect(listener).toHaveBeenCalledTimes(3);
    unsubscribe();
    toggleRootOpen(store);
    expect(listener).toHaveBeenCalledTimes(3);
  });

  it("keys session state by viewKey and keeps each investigation separate", () => {
    clearSessionTreeViewStores();
    const first = getSessionTreeViewStore("lib-1:inv-1");
    const second = getSessionTreeViewStore("lib-1:inv-2");
    expect(getSessionTreeViewStore("lib-1:inv-1")).toBe(first);
    expect(first).not.toBe(second);

    sync(first, {
      stageIds: ["stage-a", "stage-b"],
      activeStageId: "stage-a",
      groups: 5,
    });
    sync(second, {
      stageIds: ["stage-x"],
      activeStageId: "stage-x",
      groups: 30,
    });
    toggleBranchExpanded(first, "stage-a");
    toggleDocumentsOpen(first, "stage-a", 5);
    expect(first.rootOpen).toBe(true);
    expect(second.rootOpen).toBe(true);
    expect(second.stages.has("stage-a")).toBe(false);
    expect(peekSessionTreeViewStore("lib-1:inv-1")).toBe(first);
    expect(second.stages.get("stage-x")?.docsOpen).toBe(true);
    expect(first.stages.get("stage-a")?.docsOpen).toBe(false);

    clearSessionTreeViewStores();
    expect(peekSessionTreeViewStore("lib-1:inv-1")).toBeUndefined();
    expect(getSessionTreeViewStore("lib-1:inv-1")).not.toBe(first);
  });
});
