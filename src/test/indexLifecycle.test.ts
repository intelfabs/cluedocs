import { describe, expect, it } from "vitest";
import { IndexRunTracker } from "../indexLifecycle";

describe("IndexRunTracker", () => {
  it("reconciles one run once for terminal progress and its trailing finish event", () => {
    const tracker = new IndexRunTracker();
    const run = tracker.begin("lib-1");

    expect(tracker.isCurrentPending(run.id)).toBe(true);
    expect(tracker.observeProgress("lib-1", false)).toMatchObject({
      accepted: true,
      terminal: false,
      shouldReconcile: false,
    });
    expect(tracker.observeProgress("lib-1", true)).toMatchObject({
      accepted: true,
      terminal: true,
      shouldReconcile: true,
      run: { id: run.id },
    });
    expect(tracker.isCurrentPending(run.id)).toBe(false);

    expect(tracker.observeProgress("lib-1", true)).toMatchObject({
      accepted: false,
      shouldReconcile: false,
    });
    expect(tracker.observeFinished("lib-1")).toMatchObject({
      shouldReconcile: false,
      settledWithoutTerminal: false,
    });
    expect(tracker.observeFinished("lib-1")).toMatchObject({
      shouldReconcile: false,
    });
  });

  it("treats every distinct run as a fresh reconciliation, even inside a millisecond", () => {
    const tracker = new IndexRunTracker();
    const first = tracker.begin("lib-1");
    expect(tracker.observeProgress("lib-1", true).shouldReconcile).toBe(true);
    expect(tracker.observeFinished("lib-1").shouldReconcile).toBe(false);

    const second = tracker.begin("lib-1");
    expect(second.id).not.toBe(first.id);
    expect(tracker.isCurrentPending(first.id)).toBe(false);
    expect(tracker.isCurrentPending(second.id)).toBe(true);
    expect(tracker.observeProgress("lib-1", true).shouldReconcile).toBe(true);
    expect(tracker.observeFinished("lib-1").shouldReconcile).toBe(false);
  });

  it("does not attribute the previous run's trailing finish to a new same-library run", () => {
    const tracker = new IndexRunTracker();
    const first = tracker.begin("lib-1");
    expect(tracker.observeProgress("lib-1", true).shouldReconcile).toBe(true);

    const second = tracker.begin("lib-1");
    const oldFinish = tracker.observeFinished("lib-1");
    expect(oldFinish).toMatchObject({
      shouldReconcile: false,
      settledWithoutTerminal: false,
      run: { id: first.id },
    });
    expect(tracker.isCurrentPending(second.id)).toBe(true);
    expect(tracker.observeProgress("lib-1", true)).toMatchObject({
      run: { id: second.id },
      shouldReconcile: true,
    });
    expect(tracker.observeFinished("lib-1")).toMatchObject({
      shouldReconcile: false,
      run: { id: second.id },
    });
  });

  it("tracks lifecycle per library and accepts a finished-only external observation once", () => {
    const tracker = new IndexRunTracker();
    const first = tracker.begin("lib-1");
    expect(tracker.observeFinished("lib-2")).toMatchObject({
      shouldReconcile: true,
      settledWithoutTerminal: true,
    });
    expect(tracker.observeFinished("lib-2").shouldReconcile).toBe(false);
    expect(tracker.isCurrentPending(first.id)).toBe(true);

    expect(tracker.observeProgress("lib-1", true).shouldReconcile).toBe(true);
    expect(tracker.observeFinished("lib-1").shouldReconcile).toBe(false);
  });

  it("settles an active run when only its finish event arrives and ignores a duplicate", () => {
    const tracker = new IndexRunTracker();
    const run = tracker.begin("lib-1");
    expect(tracker.observeFinished("lib-1")).toMatchObject({
      run: { id: run.id },
      shouldReconcile: true,
      settledWithoutTerminal: true,
    });
    expect(tracker.isCurrentPending(run.id)).toBe(false);
    expect(tracker.observeFinished("lib-1").shouldReconcile).toBe(false);
  });

  it("invalidates a late start/error path only while that run is still current", () => {
    const tracker = new IndexRunTracker();
    const run = tracker.begin("lib-1");
    expect(tracker.fail(run.id)).toBe(true);
    expect(tracker.fail(run.id)).toBe(false);
    expect(tracker.isCurrentPending(run.id)).toBe(false);

    const superseded = tracker.begin("lib-1");
    expect(tracker.observeProgress("lib-1", true).shouldReconcile).toBe(true);
    tracker.begin("lib-1");
    expect(tracker.fail(superseded.id)).toBe(false);
  });
});
