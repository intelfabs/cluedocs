import { describe, expect, it, vi } from "vitest";
import {
  CombinedRefreshQueue,
  type CombinedRefreshState,
} from "../combinedRefresh";
import type { IndexProgress } from "../types";

function progress(libraryId: string, phase: IndexProgress["phase"], extra: Partial<IndexProgress> = {}): IndexProgress {
  return {
    libraryId,
    phase,
    total: 4,
    completed: phase === "complete" ? 4 : 2,
    unchanged: 0,
    indexed: 0,
    noText: 0,
    skippedOther: 0,
    failed: 0,
    removed: 0,
    currentName: null,
    elapsedMs: 100,
    message: null,
    ...extra,
  };
}

async function flush(rounds = 6) {
  for (let index = 0; index < rounds; index += 1) await Promise.resolve();
}

interface Harness {
  queue: CombinedRefreshQueue;
  states: CombinedRefreshState[];
  settled: CombinedRefreshState[];
  started: string[];
  pauseCalls: boolean[];
  cancelCalls: number;
  names: Record<string, string>;
  startImpl: (libraryId: string) => Promise<boolean>;
}

function makeHarness(
  names: Record<string, string>,
  options: { startImpl?: (libraryId: string) => Promise<boolean> } = {},
): Harness {
  const states: CombinedRefreshState[] = [];
  const settled: CombinedRefreshState[] = [];
  const started: string[] = [];
  const pauseCalls: boolean[] = [];
  const harness: Harness = {
    queue: null as unknown as CombinedRefreshQueue,
    states,
    settled,
    started,
    pauseCalls,
    cancelCalls: 0,
    names,
    startImpl: options.startImpl ?? (async () => true),
  };
  harness.queue = new CombinedRefreshQueue({
    startMember: async (libraryId) => {
      started.push(libraryId);
      return harness.startImpl(libraryId);
    },
    pauseMember: async (paused) => {
      pauseCalls.push(paused);
    },
    cancelMember: async () => {
      harness.cancelCalls += 1;
    },
    memberName: (libraryId) => names[libraryId] ?? null,
    publish: (state) => {
      states.push(state as CombinedRefreshState);
    },
    onSettled: (state) => {
      settled.push(state);
    },
  });
  return harness;
}

const members = [
  { libraryId: "lib-b", name: "Beta" },
  { libraryId: "lib-a", name: "Alpha" },
  { libraryId: "lib-c", name: "Gamma" },
];

describe("CombinedRefreshQueue", () => {
  it("snapshots the sorted member order and starts exactly one member at a time", async () => {
    const h = makeHarness({ "lib-a": "Alpha", "lib-b": "Beta", "lib-c": "Gamma" });
    expect(h.queue.start(members)).toBe(true);
    await flush();
    expect(h.started).toEqual(["lib-a"]);
    const first = h.states[h.states.length - 1];
    expect(first.phase).toBe("running");
    expect(first.members.map((m) => [m.libraryId, m.position, m.status])).toEqual([
      ["lib-a", 1, "current"],
      ["lib-b", 2, "queued"],
      ["lib-c", 3, "queued"],
    ]);
    expect(first.aggregate.currentPosition).toBe(1);
    expect(first.currentLibraryId).toBe("lib-a");

    // Progress for the current member updates aggregate files but never starts the next one.
    h.queue.observeProgress(progress("lib-a", "indexing", { completed: 2, total: 4 }));
    expect(h.started).toEqual(["lib-a"]);
    expect(h.states[h.states.length - 1].aggregate.filesCompleted).toBe(2);
    expect(h.states[h.states.length - 1].aggregate.filesTotal).toBe(4);
    // A second start while active is refused.
    expect(h.queue.start(members)).toBe(false);

    h.queue.observeProgress(progress("lib-a", "complete", { completed: 4, total: 4 }));
    await flush();
    expect(h.started).toEqual(["lib-a", "lib-b"]);
    expect(h.states[h.states.length - 1].members[0].status).toBe("completed");
    expect(h.states[h.states.length - 1].members[1].status).toBe("current");

    // A trailing index-finished for the already completed member is ignored.
    h.queue.observeFinished("lib-a");
    expect(h.started).toEqual(["lib-a", "lib-b"]);
    expect(h.states[h.states.length - 1].phase).toBe("running");

    h.queue.observeProgress(progress("lib-b", "complete", { completed: 4, total: 4 }));
    await flush();
    expect(h.started).toEqual(["lib-a", "lib-b", "lib-c"]);
    h.queue.observeProgress(progress("lib-c", "complete", { completed: 4, total: 4 }));
    await flush();
    expect(h.settled).toHaveLength(1);
    expect(h.settled[0].phase).toBe("completed");
    expect(h.settled[0].message).toBe("Refreshed 3 of 3 libraries.");
    expect(h.states[h.states.length - 1].aggregate).toMatchObject({
      totalMembers: 3,
      completedMembers: 3,
      failedMembers: 0,
      currentPosition: null,
      filesCompleted: 12,
      filesTotal: 12,
    });
    // Late events after the run are ignored.
    h.queue.observeProgress(progress("lib-c", "error"));
    h.queue.observeFinished("lib-c");
    expect(h.settled).toHaveLength(1);
  });

  it("holds the next member while paused between members and resumes on demand", async () => {
    const h = makeHarness({ "lib-a": "Alpha", "lib-b": "Beta", "lib-c": "Gamma" });
    h.queue.start(members);
    await flush();
    await h.queue.pause();
    expect(h.pauseCalls).toEqual([true]);
    expect(h.states[h.states.length - 1].phase).toBe("paused");
    // Finishing the active member while paused marks it complete but does not start the next.
    h.queue.observeProgress(progress("lib-a", "complete"));
    await flush();
    expect(h.started).toEqual(["lib-a"]);
    let state = h.states[h.states.length - 1];
    expect(state.phase).toBe("paused");
    expect(state.members[0].status).toBe("completed");
    expect(state.members[1].status).toBe("queued");

    await h.queue.resume();
    await flush();
    expect(h.started).toEqual(["lib-a", "lib-b"]);
    expect(h.states[h.states.length - 1].phase).toBe("running");
    // Resuming a live active member only unpauses the native job.
    await h.queue.pause();
    expect(h.pauseCalls).toEqual([true, true]);
    await h.queue.resume();
    expect(h.pauseCalls).toEqual([true, true, false]);
    expect(h.started).toEqual(["lib-a", "lib-b"]);
  });

  it("cancels the active member, clears the remaining queue and settles cancelled only after the native terminal", async () => {
    const h = makeHarness({ "lib-a": "Alpha", "lib-b": "Beta", "lib-c": "Gamma" });
    h.queue.start(members);
    await flush();
    h.queue.observeProgress(progress("lib-a", "complete"));
    await flush();
    // lib-b is now active.
    expect(h.started).toEqual(["lib-a", "lib-b"]);
    await h.queue.cancel();
    expect(h.cancelCalls).toBe(1);
    // cancel_index only sets a flag: the worker may still commit completed
    // documents, so the queue stays active and unsettled until its terminal.
    expect(h.settled).toHaveLength(0);
    expect(h.queue.isActive()).toBe(true);
    let pending = h.states[h.states.length - 1];
    expect(pending.phase).toBe("cancelled");
    expect(pending.members.map((m) => m.status)).toEqual(["completed", "cancelled", "cancelled"]);
    expect(pending.currentLibraryId).toBe("lib-b");
    expect(h.queue.dismiss()).toBe(false);
    // Terminal events for any other library while waiting are ignored.
    h.queue.observeProgress(progress("lib-c", "complete"));
    h.queue.observeProgress(progress("lib-b", "indexing", { completed: 3, total: 4 }));
    expect(h.settled).toHaveLength(0);
    expect(h.started).toEqual(["lib-a", "lib-b"]);

    // The active member's terminal settles the run exactly once.
    h.queue.observeProgress(progress("lib-b", "cancelled"));
    expect(h.settled).toHaveLength(1);
    expect(h.settled[0].phase).toBe("cancelled");
    expect(h.settled[0].members.map((m) => m.status)).toEqual(["completed", "cancelled", "cancelled"]);
    expect(h.settled[0].aggregate.cancelledMembers).toBe(2);
    expect(h.settled[0].currentLibraryId).toBeNull();
    expect(h.settled[0].currentProgress).toBeNull();
    expect(h.queue.isActive()).toBe(false);
    // Duplicate/late events after settlement are ignored and do not re-settle.
    h.queue.observeProgress(progress("lib-b", "cancelled"));
    h.queue.observeProgress(progress("lib-b", "complete"));
    h.queue.observeProgress(progress("lib-c", "complete"));
    h.queue.observeFinished("lib-b");
    await flush();
    expect(h.started).toEqual(["lib-a", "lib-b"]);
    expect(h.settled).toHaveLength(1);
    expect(h.queue.getState()?.phase).toBe("cancelled");
    expect(h.queue.dismiss()).toBe(true);
  });

  it("cancels while the start request is still in flight and stops the job that came up", async () => {
    let resolveStart!: (value: boolean) => void;
    const h = makeHarness(
      { "lib-a": "Alpha", "lib-b": "Beta" },
      { startImpl: () => new Promise<boolean>((resolve) => { resolveStart = resolve; }) },
    );
    h.queue.start([
      { libraryId: "lib-a", name: "Alpha" },
      { libraryId: "lib-b", name: "Beta" },
    ]);
    await flush();
    expect(h.started).toEqual(["lib-a"]);
    const cancelling = h.queue.cancel();
    expect(h.states[h.states.length - 1].phase).toBe("cancelled");
    expect(h.settled).toHaveLength(0);
    resolveStart(true);
    await cancelling;
    await flush();
    expect(h.cancelCalls).toBeGreaterThanOrEqual(1);
    expect(h.started).toEqual(["lib-a"]);
    // The job came up after the cancel request; wait for its terminal.
    expect(h.settled).toHaveLength(0);
    expect(h.queue.isActive()).toBe(true);
    h.queue.observeProgress(progress("lib-a", "cancelled"));
    expect(h.settled).toHaveLength(1);
    expect(h.settled[0].phase).toBe("cancelled");
    expect(h.settled[0].members.map((m) => m.status)).toEqual(["cancelled", "cancelled"]);
    expect(h.started).toEqual(["lib-a"]);
    expect(h.queue.isActive()).toBe(false);
  });

  it("settles immediately when the in-flight start is refused after cancel", async () => {
    let resolveStart!: (value: boolean) => void;
    const h = makeHarness(
      { "lib-a": "Alpha", "lib-b": "Beta" },
      { startImpl: () => new Promise<boolean>((resolve) => { resolveStart = resolve; }) },
    );
    h.queue.start([
      { libraryId: "lib-a", name: "Alpha" },
      { libraryId: "lib-b", name: "Beta" },
    ]);
    await flush();
    const cancelling = h.queue.cancel();
    expect(h.settled).toHaveLength(0);
    resolveStart(false);
    await cancelling;
    await flush();
    // No native job exists, so there is nothing left to commit or await.
    expect(h.settled).toHaveLength(1);
    expect(h.settled[0].phase).toBe("cancelled");
    expect(h.settled[0].members.map((m) => m.status)).toEqual(["cancelled", "cancelled"]);
    expect(h.started).toEqual(["lib-a"]);
    expect(h.queue.isActive()).toBe(false);
  });

  it("settles on the trailing index-finished when a cancelled member emits no terminal progress", async () => {
    const h = makeHarness({ "lib-a": "Alpha", "lib-b": "Beta", "lib-c": "Gamma" });
    h.queue.start(members);
    await flush();
    await h.queue.cancel();
    expect(h.settled).toHaveLength(0);
    h.queue.observeFinished("lib-c");
    expect(h.settled).toHaveLength(0);
    h.queue.observeFinished("lib-a");
    expect(h.settled).toHaveLength(1);
    expect(h.settled[0].phase).toBe("cancelled");
    expect(h.settled[0].members.map((m) => m.status)).toEqual(["cancelled", "cancelled", "cancelled"]);
    expect(h.queue.isActive()).toBe(false);
    // A terminal that arrives after the fallback settlement is ignored.
    h.queue.observeProgress(progress("lib-a", "cancelled"));
    await flush();
    expect(h.settled).toHaveLength(1);
    expect(h.started).toEqual(["lib-a"]);
  });

  it("still reports a cancelled run when the active member completes after the cancel request", async () => {
    const h = makeHarness({ "lib-a": "Alpha", "lib-b": "Beta" });
    h.queue.start([
      { libraryId: "lib-a", name: "Alpha" },
      { libraryId: "lib-b", name: "Beta" },
    ]);
    await flush();
    await h.queue.cancel();
    expect(h.settled).toHaveLength(0);
    h.queue.observeProgress(progress("lib-a", "complete", { completed: 4, total: 4 }));
    await flush();
    expect(h.settled).toHaveLength(1);
    expect(h.settled[0].phase).toBe("cancelled");
    expect(h.settled[0].members.map((m) => m.status)).toEqual(["cancelled", "cancelled"]);
    // The completed terminal for the cancelled member must not start Beta.
    expect(h.started).toEqual(["lib-a"]);
  });

  it("cancels between members without any native cancel and without starting the remaining queue", async () => {
    const h = makeHarness({ "lib-a": "Alpha", "lib-b": "Beta", "lib-c": "Gamma" });
    h.queue.start(members);
    await flush();
    await h.queue.pause();
    h.queue.observeProgress(progress("lib-a", "complete", { completed: 4, total: 4 }));
    await flush();
    let state = h.states[h.states.length - 1];
    expect(state.phase).toBe("paused");
    expect(state.currentLibraryId).toBeNull();
    await h.queue.cancel();
    expect(h.cancelCalls).toBe(0);
    expect(h.settled).toHaveLength(1);
    expect(h.settled[0].phase).toBe("cancelled");
    expect(h.settled[0].members.map((m) => m.status)).toEqual(["completed", "cancelled", "cancelled"]);
    expect(h.started).toEqual(["lib-a"]);
    expect(h.queue.isActive()).toBe(false);
    h.queue.observeFinished("lib-a");
    await flush();
    expect(h.settled).toHaveLength(1);
    state = h.states[h.states.length - 1];
    expect(state.phase).toBe("cancelled");
  });

  it("allows a consecutive run after a cancelled run has settled on its terminal", async () => {
    const h = makeHarness({ "lib-a": "Alpha", "lib-b": "Beta", "lib-c": "Gamma" });
    h.queue.start(members);
    await flush();
    await h.queue.cancel();
    expect(h.settled).toHaveLength(0);
    h.queue.observeProgress(progress("lib-a", "cancelled"));
    expect(h.settled).toHaveLength(1);
    expect(h.queue.isActive()).toBe(false);

    // A fresh run is accepted immediately after settlement, with reset state.
    expect(
      h.queue.start([
        { libraryId: "lib-a", name: "Alpha" },
        { libraryId: "lib-b", name: "Beta" },
      ]),
    ).toBe(true);
    await flush();
    expect(h.started).toEqual(["lib-a", "lib-a"]);
    let state = h.states[h.states.length - 1];
    expect(state.phase).toBe("running");
    expect(state.members.map((m) => m.status)).toEqual(["current", "queued"]);
    expect(state.members.map((m) => m.progress)).toEqual([null, null]);
    h.queue.observeProgress(progress("lib-a", "complete"));
    await flush();
    expect(h.started).toEqual(["lib-a", "lib-a", "lib-b"]);
    h.queue.observeProgress(progress("lib-b", "complete"));
    await flush();
    expect(h.settled).toHaveLength(2);
    expect(h.settled[1].phase).toBe("completed");
    state = h.states[h.states.length - 1];
    expect(state.phase).toBe("completed");
    expect(state.members.map((m) => m.status)).toEqual(["completed", "completed"]);
  });

  it("stops on a member failure, keeps remaining members queued and retries only the failed work", async () => {
    const h = makeHarness({ "lib-a": "Alpha", "lib-b": "Beta", "lib-c": "Gamma" });
    h.queue.start(members);
    await flush();
    h.queue.observeProgress(progress("lib-a", "complete"));
    await flush();
    expect(h.started).toEqual(["lib-a", "lib-b"]);
    h.queue.observeProgress(progress("lib-b", "error", { message: "Disk went away" }));
    await flush();
    expect(h.settled).toHaveLength(1);
    expect(h.settled[0].phase).toBe("failed");
    expect(h.settled[0].message).toContain("Beta");
    expect(h.settled[0].message).toContain("Disk went away");
    let state = h.states[h.states.length - 1];
    expect(state.members.map((m) => m.status)).toEqual(["completed", "failed", "queued"]);
    expect(state.members[1].error).toBe("Disk went away");
    // The failed run is not reported as completed and never started Gamma.
    expect(h.started).toEqual(["lib-a", "lib-b"]);
    expect(h.queue.retry()).toBe(true);
    await flush();
    expect(h.started).toEqual(["lib-a", "lib-b", "lib-b"]);
    state = h.states[h.states.length - 1];
    expect(state.phase).toBe("running");
    expect(state.members.map((m) => m.status)).toEqual(["completed", "current", "queued"]);
    h.queue.observeProgress(progress("lib-b", "complete"));
    await flush();
    expect(h.started).toEqual(["lib-a", "lib-b", "lib-b", "lib-c"]);
    h.queue.observeProgress(progress("lib-c", "complete"));
    await flush();
    expect(h.settled).toHaveLength(2);
    expect(h.settled[1].phase).toBe("completed");
    expect(h.settled[1].aggregate.completedMembers).toBe(3);
    // Retry is only valid after a failure; a completed run refuses it.
    expect(h.queue.retry()).toBe(false);
  });

  it("identifies a start failure and allows retry", async () => {
    let allowStart = false;
    const h = makeHarness(
      { "lib-a": "Alpha", "lib-b": "Beta" },
      { startImpl: async () => allowStart },
    );
    h.queue.start([
      { libraryId: "lib-a", name: "Alpha" },
      { libraryId: "lib-b", name: "Beta" },
    ]);
    await flush();
    expect(h.settled).toHaveLength(1);
    expect(h.settled[0].phase).toBe("failed");
    expect(h.settled[0].members[0].status).toBe("failed");
    expect(h.settled[0].members[0].error).toBe("Couldn't start indexing this library.");
    expect(h.started).toEqual(["lib-a"]);
    allowStart = true;
    h.queue.retry();
    await flush();
    expect(h.started).toEqual(["lib-a", "lib-a"]);
    h.queue.observeProgress(progress("lib-a", "complete"));
    await flush();
    expect(h.started).toEqual(["lib-a", "lib-a", "lib-b"]);
    h.queue.observeProgress(progress("lib-b", "complete"));
    await flush();
    expect(h.settled).toHaveLength(2);
    expect(h.settled[1].phase).toBe("completed");
  });

  it("skips members deleted before their turn, including on retry, without failing the run", async () => {
    const names: Record<string, string> = { "lib-a": "Alpha", "lib-b": "Beta", "lib-c": "Gamma" };
    const h = makeHarness(names);
    h.queue.start(members);
    await flush();
    // Beta is deleted while Alpha is refreshing.
    delete names["lib-b"];
    h.queue.observeProgress(progress("lib-a", "complete"));
    await flush();
    expect(h.started).toEqual(["lib-a", "lib-c"]);
    const running = h.states[h.states.length - 1];
    expect(running.members[1].status).toBe("skipped");
    expect(running.members[1].error).toBe("Library was removed before it could be refreshed.");
    h.queue.observeProgress(progress("lib-c", "complete"));
    await flush();
    expect(h.settled).toHaveLength(1);
    expect(h.settled[0].phase).toBe("completed");
    expect(h.settled[0].message).toBe("Refreshed 2 of 3 libraries · 1 skipped because it was removed.");
    expect(h.settled[0].aggregate).toMatchObject({ completedMembers: 2, skippedMembers: 1 });
  });

  it("skips a deleted failed member when retrying", async () => {
    const names: Record<string, string> = { "lib-a": "Alpha", "lib-b": "Beta" };
    const h = makeHarness(names);
    h.queue.start([
      { libraryId: "lib-a", name: "Alpha" },
      { libraryId: "lib-b", name: "Beta" },
    ]);
    await flush();
    h.queue.observeProgress(progress("lib-a", "error", { message: "boom" }));
    await flush();
    expect(h.settled[0].phase).toBe("failed");
    delete names["lib-a"];
    h.queue.retry();
    await flush();
    expect(h.started).toEqual(["lib-a", "lib-b"]);
    h.queue.observeProgress(progress("lib-b", "complete"));
    await flush();
    expect(h.settled[1].phase).toBe("completed");
    expect(h.settled[1].members.map((m) => m.status)).toEqual(["skipped", "completed"]);
  });

  it("treats an index-finished without terminal progress as a completed member and continues", async () => {
    const h = makeHarness({ "lib-a": "Alpha", "lib-b": "Beta" });
    h.queue.start([
      { libraryId: "lib-a", name: "Alpha" },
      { libraryId: "lib-b", name: "Beta" },
    ]);
    await flush();
    expect(h.started).toEqual(["lib-a"]);
    h.queue.observeProgress(progress("lib-a", "indexing"));
    h.queue.observeFinished("lib-a");
    await flush();
    expect(h.started).toEqual(["lib-a", "lib-b"]);
    expect(h.states[h.states.length - 1].members[0].status).toBe("completed");
    expect(h.states[h.states.length - 1].members[1].status).toBe("current");
  });

  it("treats an externally cancelled member as a cancelled run and does not report completion", async () => {
    const h = makeHarness({ "lib-a": "Alpha", "lib-b": "Beta" });
    h.queue.start([
      { libraryId: "lib-a", name: "Alpha" },
      { libraryId: "lib-b", name: "Beta" },
    ]);
    await flush();
    h.queue.observeProgress(progress("lib-a", "cancelled"));
    await flush();
    expect(h.settled).toHaveLength(1);
    expect(h.settled[0].phase).toBe("cancelled");
    expect(h.settled[0].members.map((m) => m.status)).toEqual(["cancelled", "cancelled"]);
    expect(h.started).toEqual(["lib-a"]);
    expect(h.queue.isActive()).toBe(false);
  });

  it("keeps terminal state visible until dismissed and allows a fresh run after settling", async () => {
    const h = makeHarness({ "lib-a": "Alpha", "lib-b": "Beta" });
    h.queue.start([
      { libraryId: "lib-a", name: "Alpha" },
      { libraryId: "lib-b", name: "Beta" },
    ]);
    await flush();
    h.queue.observeProgress(progress("lib-a", "complete"));
    await flush();
    h.queue.observeProgress(progress("lib-b", "complete"));
    await flush();
    expect(h.queue.getState()?.phase).toBe("completed");
    expect(h.queue.dismiss()).toBe(true);
    expect(h.queue.getState()).toBeNull();
    expect(h.states[h.states.length - 1]).toBeNull();
    // A new snapshot starts a new run (new member set).
    h.names["lib-c"] = "Gamma";
    h.names["lib-d"] = "Delta";
    expect(
      h.queue.start([
        { libraryId: "lib-c", name: "Gamma" },
        { libraryId: "lib-d", name: "Delta" },
      ]),
    ).toBe(true);
    await flush();
    expect(h.started[h.started.length - 1]).toBe("lib-c");
  });

  it("never starts a second member while the first start promise is pending", async () => {
    const pending: Array<(value: boolean) => void> = [];
    const h = makeHarness(
      { "lib-a": "Alpha", "lib-b": "Beta" },
      { startImpl: () => new Promise<boolean>((resolve) => { pending.push(resolve); }) },
    );
    h.queue.start([
      { libraryId: "lib-a", name: "Alpha" },
      { libraryId: "lib-b", name: "Beta" },
    ]);
    await flush();
    expect(h.started).toEqual(["lib-a"]);
    // A very fast terminal event arriving before the start promise resolves must
    // not start Beta until the start call has settled.
    h.queue.observeProgress(progress("lib-a", "complete"));
    await flush();
    expect(h.started).toEqual(["lib-a"]);
    pending[0](true);
    await flush();
    expect(h.started).toEqual(["lib-a", "lib-b"]);
  });
});
