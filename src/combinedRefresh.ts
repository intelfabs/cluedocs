/**
 * Sequential "Refresh All libraries" queue.
 *
 * The backend owns exactly one native indexing slot: `start_index` rejects a
 * second start while a job runs, clears the slot before emitting a terminal
 * `index-progress`, and then emits a trailing `index-finished`. This queue
 * snapshots the current member IDs, starts one member at a time, waits for its
 * terminal progress (or a finished event without terminal progress), and only
 * then schedules the next member. It keeps no job state in SQLite and never
 * performs a search, activation or saved-search write.
 *
 * The class is UI-agnostic: the app injects the start/pause/cancel calls and
 * receives immutable state snapshots for rendering. It can be driven directly
 * in tests with synthetic progress events.
 */
import type { IndexProgress } from "./types";

export type CombinedRefreshPhase =
  | "running"
  | "paused"
  | "completed"
  | "failed"
  | "cancelled";

export type CombinedRefreshMemberStatus =
  | "queued"
  | "current"
  | "completed"
  | "failed"
  | "cancelled"
  | "skipped";

export interface CombinedRefreshMember {
  libraryId: string;
  name: string;
  /** 1-based position in the snapshotted member order. */
  position: number;
  status: CombinedRefreshMemberStatus;
  /** Most recent progress reported for this member's run. */
  progress: IndexProgress | null;
  error: string | null;
}

export interface CombinedRefreshAggregate {
  totalMembers: number;
  completedMembers: number;
  failedMembers: number;
  skippedMembers: number;
  cancelledMembers: number;
  /** Position of the member currently indexing, or null between members. */
  currentPosition: number | null;
  filesCompleted: number;
  filesTotal: number;
}

export interface CombinedRefreshState {
  phase: CombinedRefreshPhase;
  members: CombinedRefreshMember[];
  currentLibraryId: string | null;
  currentProgress: IndexProgress | null;
  aggregate: CombinedRefreshAggregate;
  message: string | null;
}

export interface CombinedRefreshDeps {
  /** Start indexing one member. Resolves true only when the start was accepted. */
  startMember: (libraryId: string) => Promise<boolean>;
  pauseMember: (paused: boolean) => Promise<void>;
  cancelMember: () => Promise<void>;
  /** Current display name, or null when the library no longer exists. */
  memberName: (libraryId: string) => string | null;
  publish: (state: CombinedRefreshState | null) => void;
  /** Called exactly once when a run settles (completed, failed or cancelled). */
  onSettled?: (state: CombinedRefreshState) => void;
}

interface InternalMember {
  libraryId: string;
  name: string;
  position: number;
  status: CombinedRefreshMemberStatus;
  progress: IndexProgress | null;
  error: string | null;
}

interface InternalState {
  phase: CombinedRefreshPhase;
  members: InternalMember[];
  currentLibraryId: string | null;
  currentProgress: IndexProgress | null;
  message: string | null;
}

export class CombinedRefreshQueue {
  private state: InternalState | null = null;
  private starting = false;
  private settled = false;
  /**
   * Library whose cancelled native job is still running. `cancel_index` only
   * sets a flag, so the worker may still commit completed documents before it
   * emits its terminal `cancelled` progress (or a trailing `index-finished`).
   * The queue stays unsettled until that event arrives so the single
   * reconcile reads committed state instead of racing the worker.
   */
  private pendingCancelLibraryId: string | null = null;
  private readonly deps: CombinedRefreshDeps;

  constructor(deps: CombinedRefreshDeps) {
    this.deps = deps;
  }

  /**
   * True while a run is executing or paused (including between members), or
   * while a cancelled member's native job is still being awaited.
   */
  isActive(): boolean {
    const state = this.state;
    if (!state) return false;
    return (
      state.phase === "running" ||
      state.phase === "paused" ||
      (state.phase === "cancelled" && this.pendingCancelLibraryId !== null)
    );
  }

  /** Library whose indexing job is currently running, if any. */
  activeMemberLibraryId(): string | null {
    return this.state?.currentLibraryId ?? null;
  }

  getState(): CombinedRefreshState | null {
    return this.snapshot();
  }

  /**
   * Snapshot the given members (sorted by library id for a deterministic
   * order) and begin a fresh run. Refused while another run is active.
   */
  start(members: readonly { libraryId: string; name: string }[]): boolean {
    if (this.isActive()) return false;
    const sorted = [...members].sort((left, right) =>
      left.libraryId < right.libraryId ? -1 : left.libraryId > right.libraryId ? 1 : 0,
    );
    if (sorted.length === 0) return false;
    this.settled = false;
    this.starting = false;
    this.pendingCancelLibraryId = null;
    this.state = {
      phase: "running",
      members: sorted.map((member, index) => ({
        libraryId: member.libraryId,
        name: member.name,
        position: index + 1,
        status: "queued" as const,
        progress: null,
        error: null,
      })),
      currentLibraryId: null,
      currentProgress: null,
      message: null,
    };
    this.publish();
    void this.startCurrent();
    return true;
  }

  /** Feed an accepted `index-progress` event. */
  observeProgress(update: IndexProgress): void {
    const state = this.state;
    if (!state) return;
    if (state.phase === "cancelled" && this.pendingCancelLibraryId !== null) {
      // The user cancelled this run, but the native worker is still finishing
      // the active member. Keep its progress visible and settle only once its
      // terminal state arrives, after any completed documents were committed.
      if (update.libraryId !== this.pendingCancelLibraryId) return;
      const member = state.members.find((item) => item.libraryId === update.libraryId);
      if (!member) return;
      member.progress = { ...update };
      state.currentProgress = { ...update };
      if (
        update.phase === "complete" ||
        update.phase === "error" ||
        update.phase === "cancelled"
      ) {
        this.finishCancelled(state);
        return;
      }
      this.publish();
      return;
    }
    if (state.phase !== "running" && state.phase !== "paused") return;
    if (state.currentLibraryId === null || update.libraryId !== state.currentLibraryId) return;
    const member = state.members.find((item) => item.libraryId === update.libraryId);
    if (!member) return;
    member.progress = { ...update };
    state.currentProgress = { ...update };

    if (update.phase === "complete") {
      member.status = "completed";
      member.error = null;
      state.currentLibraryId = null;
      state.currentProgress = null;
      this.publish();
      // A pause between members holds the next start until explicit resume.
      if (state.phase === "paused") return;
      void this.startCurrent();
      return;
    }
    if (update.phase === "error") {
      member.status = "failed";
      member.error = update.message ?? "Indexing failed.";
      state.currentLibraryId = null;
      state.currentProgress = null;
      this.finish(state, "failed", `Refreshing “${member.name}” failed: ${member.error}`);
      return;
    }
    if (update.phase === "cancelled") {
      member.status = "cancelled";
      state.currentLibraryId = null;
      state.currentProgress = null;
      this.clearQueued(state);
      this.finish(state, "cancelled", `Refreshing “${member.name}” was cancelled.`);
      return;
    }
    this.publish();
  }

  /**
   * Feed an accepted trailing `index-finished` event. A finished event for the
   * current member without a terminal progress update still means its run
   * ended (matching IndexRunTracker's settled-without-terminal handling); a
   * trailing event for an already completed member is ignored.
   */
  observeFinished(libraryId: string): void {
    const state = this.state;
    if (!state) return;
    if (state.phase === "cancelled" && this.pendingCancelLibraryId !== null) {
      // Fallback for a cancelled job that only emits its trailing finished
      // event (or whose terminal progress was never observed).
      if (libraryId !== this.pendingCancelLibraryId) return;
      this.finishCancelled(state);
      return;
    }
    if (state.phase !== "running" && state.phase !== "paused") return;
    if (state.currentLibraryId !== libraryId) return;
    const member = state.members.find((item) => item.libraryId === libraryId);
    if (!member) return;
    member.status = "completed";
    member.error = null;
    state.currentLibraryId = null;
    state.currentProgress = null;
    this.publish();
    if (state.phase === "paused") return;
    void this.startCurrent();
  }

  /** Pause the active member (or hold before the next member). */
  async pause(): Promise<void> {
    const state = this.state;
    if (!state || state.phase !== "running") return;
    if (state.currentLibraryId !== null) {
      try {
        await this.deps.pauseMember(true);
      } catch (error) {
        if (this.state === state) {
          state.message = `Couldn’t pause indexing: ${describeError(error)}`;
          this.publish();
        }
        return;
      }
      if (this.state !== state || state.phase !== "running") return;
    }
    state.phase = "paused";
    this.publish();
  }

  /** Resume the paused member, or start the next queued member after a hold. */
  async resume(): Promise<void> {
    const state = this.state;
    if (!state || state.phase !== "paused") return;
    state.phase = "running";
    state.message = null;
    this.publish();
    if (state.currentLibraryId !== null) {
      try {
        await this.deps.pauseMember(false);
      } catch (error) {
        if (this.state === state) {
          state.message = `Couldn’t resume indexing: ${describeError(error)}`;
          this.publish();
        }
      }
      return;
    }
    void this.startCurrent();
  }

  /**
   * Cancel the active member and clear every remaining member. Members already
   * refreshed keep their completed state; the run is reported cancelled, never
   * as a completed refresh.
   *
   * The native cancel call only requests cancellation. When a member is
   * active (or its start request is still in flight), the run stays unsettled
   * until that member's terminal progress or trailing finished event arrives,
   * so `onSettled` reconciles against the worker's committed state exactly
   * once. With no active member there is nothing left to commit and the run
   * settles immediately.
   */
  async cancel(): Promise<void> {
    const state = this.state;
    if (!state) return;
    if (state.phase !== "running" && state.phase !== "paused") return;
    const hadCurrent = state.currentLibraryId !== null;
    const activeLibraryId = state.currentLibraryId;
    for (const member of state.members) {
      if (member.status === "current" || member.status === "queued") {
        member.status = "cancelled";
        member.error = null;
      }
    }
    state.phase = "cancelled";
    // Keep the cancelled active member (and its last progress) visible until
    // the native worker reports its terminal state. Members that never
    // started are cleared immediately and can never start afterwards.
    if (!hadCurrent) {
      state.currentLibraryId = null;
      state.currentProgress = null;
    }
    if (hadCurrent) this.pendingCancelLibraryId = activeLibraryId;
    state.message = "Refreshing All libraries was cancelled.";
    this.publish();
    if (hadCurrent || this.starting) {
      try {
        await this.deps.cancelMember();
      } catch {
        // The native job may already have ended; the queue state is what matters.
      }
    }
    if (this.state !== state) return;
    // No active member (cancelled between members, or the start request was
    // already refused): there is no native work left to wait for.
    if (this.pendingCancelLibraryId === null) this.settleOnce();
  }

  /**
   * Retry after a failure: the failed member and any members still queued are
   * attempted again in order. Members that were removed are skipped.
   */
  retry(): boolean {
    const state = this.state;
    if (!state || state.phase !== "failed") return false;
    for (const member of state.members) {
      if (member.status === "failed") {
        member.status = "queued";
        member.error = null;
        member.progress = null;
      }
    }
    state.phase = "running";
    state.message = null;
    state.currentLibraryId = null;
    state.currentProgress = null;
    this.settled = false;
    this.publish();
    void this.startCurrent();
    return true;
  }

  /** Clear a settled run's panel state. Refused while still active. */
  dismiss(): boolean {
    const state = this.state;
    if (
      !state ||
      state.phase === "running" ||
      state.phase === "paused" ||
      this.pendingCancelLibraryId !== null
    ) {
      return false;
    }
    this.state = null;
    this.deps.publish(null);
    return true;
  }

  private async startCurrent(): Promise<void> {
    const state = this.state;
    if (!state) return;
    if (state.phase !== "running") return;
    if (state.currentLibraryId !== null || this.starting) return;
    const next = state.members.find((member) => member.status === "queued");
    if (!next) {
      this.finish(state, "completed", this.completedMessage(state));
      return;
    }
    // A member deleted since the snapshot is skipped, never started.
    const currentName = this.deps.memberName(next.libraryId);
    if (currentName === null) {
      next.status = "skipped";
      next.error = "Library was removed before it could be refreshed.";
      this.publish();
      void this.startCurrent();
      return;
    }
    next.name = currentName;
    next.status = "current";
    next.error = null;
    state.currentLibraryId = next.libraryId;
    state.currentProgress = null;
    this.starting = true;
    this.publish();

    let started = false;
    try {
      started = await this.deps.startMember(next.libraryId);
    } catch {
      started = false;
    }
    this.starting = false;
    if (this.state !== state) return;
    // The phase may have changed while the start request was awaited (cancel).
    if ((state as InternalState).phase === "cancelled") {
      // Cancelled while the start request was in flight. If the job did come
      // up, request its cancellation and wait for its terminal/finished event.
      // If the start was refused, there is no native work left to commit.
      if (this.pendingCancelLibraryId !== next.libraryId) return;
      if (!started) {
        this.finishCancelled(state);
        return;
      }
      try {
        await this.deps.cancelMember();
      } catch {
        // The cancel request may fail if the job already ended; its terminal
        // or finished event still settles this run.
      }
      return;
    }
    if (!started) {
      if (next.status === "current") {
        next.status = "failed";
        next.error = "Couldn't start indexing this library.";
        state.currentLibraryId = null;
        state.currentProgress = null;
        this.finish(state, "failed", `Couldn't start refreshing “${next.name}”.`);
      }
      return;
    }
    // A very fast terminal event may have settled this member before the start
    // promise resolved; continue with the next queued member.
    if (this.state === state && state.phase === "running" && state.currentLibraryId === null) {
      void this.startCurrent();
    }
  }

  private clearQueued(state: InternalState): void {
    for (const member of state.members) {
      if (member.status === "queued") {
        member.status = "cancelled";
        member.error = null;
      }
    }
  }

  private completedMessage(state: InternalState): string {
    const completed = state.members.filter((member) => member.status === "completed").length;
    const skipped = state.members.filter((member) => member.status === "skipped").length;
    const total = state.members.length;
    if (skipped > 0) {
      return `Refreshed ${completed} of ${total} libraries · ${skipped} skipped because ${
        skipped === 1 ? "it was" : "they were"
      } removed.`;
    }
    return `Refreshed ${completed} of ${total} libraries.`;
  }

  private finish(state: InternalState, phase: CombinedRefreshPhase, message: string): void {
    if (this.state !== state) return;
    this.pendingCancelLibraryId = null;
    state.phase = phase;
    state.currentLibraryId = null;
    state.currentProgress = null;
    state.message = message;
    this.publish();
    this.settleOnce();
  }

  private finishCancelled(state: InternalState): void {
    this.finish(
      state,
      "cancelled",
      state.message ?? "Refreshing All libraries was cancelled.",
    );
  }

  private settleOnce(): void {
    if (this.settled) return;
    this.settled = true;
    const snapshot = this.snapshot();
    if (snapshot) this.deps.onSettled?.(snapshot);
  }

  private publish(): void {
    this.deps.publish(this.snapshot());
  }

  private snapshot(): CombinedRefreshState | null {
    const state = this.state;
    if (!state) return null;
    const members: CombinedRefreshMember[] = state.members.map((member) => ({
      ...member,
      progress: member.progress ? { ...member.progress } : null,
    }));
    let completedMembers = 0;
    let failedMembers = 0;
    let skippedMembers = 0;
    let cancelledMembers = 0;
    let filesCompleted = 0;
    let filesTotal = 0;
    for (const member of members) {
      if (member.status === "completed") completedMembers += 1;
      else if (member.status === "failed") failedMembers += 1;
      else if (member.status === "skipped") skippedMembers += 1;
      else if (member.status === "cancelled") cancelledMembers += 1;
      if (member.progress) {
        filesCompleted += member.progress.completed;
        filesTotal += member.progress.total;
      }
    }
    const current = members.find((member) => member.status === "current") ?? null;
    return {
      phase: state.phase,
      members,
      currentLibraryId: state.currentLibraryId,
      currentProgress: state.currentProgress ? { ...state.currentProgress } : null,
      message: state.message,
      aggregate: {
        totalMembers: members.length,
        completedMembers,
        failedMembers,
        skippedMembers,
        cancelledMembers,
        currentPosition: current ? current.position : null,
        filesCompleted,
        filesTotal,
      },
    };
  }
}

function describeError(error: unknown): string {
  if (typeof error === "string") return error;
  if (error && typeof error === "object" && "message" in error) {
    return String((error as { message: unknown }).message);
  }
  return "Something unexpected happened.";
}
