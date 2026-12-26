import { describe, expect, it } from "vitest";
import {
  ETA_MAX_SECONDS,
  createIndexEtaState,
  presentIndexEta,
  reduceIndexEta,
  tickIndexEta,
  type IndexEtaPhase,
  type IndexEtaSnapshot,
} from "../indexEta";

function snap(
  atMs: number,
  phase: IndexEtaPhase,
  total: number,
  completed: number,
  workDone = completed,
): IndexEtaSnapshot {
  return {
    atMs,
    phase,
    total,
    completed,
    indexed: workDone,
  };
}

describe("index ETA estimator", () => {
  it("shows no numeric ETA when the total is unknown", () => {
    let state = createIndexEtaState();
    state = reduceIndexEta(state, snap(0, "preparing", 0, 0, 0));
    expect(presentIndexEta(state)).toMatchObject({ kind: "none", text: null });

    state = reduceIndexEta(state, snap(400, "scanning", 0, 0, 0));
    expect(presentIndexEta(state)).toMatchObject({ kind: "none", text: null });

    state = reduceIndexEta(state, snap(800, "indexing", 0, 0, 0));
    expect(presentIndexEta(state).text).toBeNull();
    expect(presentIndexEta(state).lowSec).toBeNull();
  });

  it("does not estimate during a short job", () => {
    let state = createIndexEtaState();
    state = reduceIndexEta(state, snap(0, "indexing", 4, 0, 0));
    expect(presentIndexEta(state).kind).toBe("estimating");
    expect(presentIndexEta(state).text).toBe("Estimating…");

    state = reduceIndexEta(state, snap(250, "indexing", 4, 1, 1));
    state = reduceIndexEta(state, snap(500, "indexing", 4, 2, 2));
    state = reduceIndexEta(state, snap(750, "indexing", 4, 3, 3));
    expect(presentIndexEta(state).kind).toBe("estimating");
    expect(presentIndexEta(state).text).not.toMatch(/remaining/i);

    state = reduceIndexEta(state, snap(900, "complete", 4, 4, 4));
    expect(presentIndexEta(state)).toMatchObject({ kind: "none", text: null });
  });

  it("estimates from a smoothed rate in a steady run and throttles updates to about one second", () => {
    let state = createIndexEtaState();
    state = reduceIndexEta(state, snap(0, "indexing", 100, 0, 0));
    state = reduceIndexEta(state, snap(1_000, "indexing", 100, 5, 5));
    state = reduceIndexEta(state, snap(2_000, "indexing", 100, 10, 10));
    expect(presentIndexEta(state).kind).toBe("seconds");
    expect(presentIndexEta(state).text).toBe("About 20 seconds remaining");
    expect(presentIndexEta(state).lowSec).toBe(20);

    // A new event 400 ms later updates the internal window, but not the visible number.
    state = reduceIndexEta(state, snap(2_400, "indexing", 100, 12, 12));
    expect(presentIndexEta(state).text).toBe("About 20 seconds remaining");

    // Once a second has passed, the coarse number may update.
    state = reduceIndexEta(state, snap(3_000, "indexing", 100, 15, 15));
    expect(presentIndexEta(state).text).toBe("About 15 seconds remaining");
  });

  it("does not treat an initial batch of unchanged files as per-file ingestion speed", () => {
    let state = createIndexEtaState();
    // 900 unchanged files appear instantly at indexing start; workDone is still 0.
    state = reduceIndexEta(state, snap(0, "indexing", 1_000, 900, 0));
    expect(presentIndexEta(state).kind).toBe("estimating");
    state = reduceIndexEta(state, snap(1_000, "indexing", 1_000, 910, 10));
    state = reduceIndexEta(state, snap(2_000, "indexing", 1_000, 920, 20));
    // 10 extracted documents/sec leaves 80 real files -> ~8 s (integer below 10 s).
    expect(presentIndexEta(state).text).toBe("About 8 seconds remaining");
    expect(presentIndexEta(state).lowSec).toBe(8);
  });

  it("widens into a range when throughput is jittery", () => {
    let state = createIndexEtaState();
    state = reduceIndexEta(state, snap(0, "indexing", 200, 0, 0));
    state = reduceIndexEta(state, snap(1_000, "indexing", 200, 2, 2));
    state = reduceIndexEta(state, snap(2_000, "indexing", 200, 12, 12));
    state = reduceIndexEta(state, snap(3_000, "indexing", 200, 14, 14));
    state = reduceIndexEta(state, snap(4_000, "indexing", 200, 24, 24));
    const view = presentIndexEta(state);
    expect(view.kind).toBe("range");
    expect(view.text).toMatch(/^About \d+–\d+ seconds remaining$/);
    expect(view.lowSec).toBeGreaterThanOrEqual(1);
    expect(view.highSec!).toBeGreaterThan(view.lowSec!);
  });

  it("widens a stale estimate when it expires, then becomes honest about a longer stall", () => {
    let state = createIndexEtaState();
    state = reduceIndexEta(state, snap(0, "indexing", 100, 0, 0));
    state = reduceIndexEta(state, snap(1_000, "indexing", 100, 5, 5));
    state = reduceIndexEta(state, snap(2_000, "indexing", 100, 10, 10));
    const before = presentIndexEta(state);
    expect(before.kind).toBe("seconds");
    expect(before.highSec).toBe(20);

    // No new events arrive. Once the estimate's upper bound plus grace has
    // passed, the display widens instead of silently inflating a single number.
    const expired = tickIndexEta(state, 24_000);
    const widened = presentIndexEta(expired);
    expect(widened.stale).toBe(true);
    expect(widened.kind).toBe("range");
    expect(widened.highSec!).toBeGreaterThan(before.highSec!);
    expect(widened.lowSec!).toBeGreaterThanOrEqual(1);
    expect(widened.text).toMatch(/remaining$/);

    const secondExpiry = tickIndexEta(expired, 70_000);
    expect(presentIndexEta(secondExpiry).kind).toBe("range");
    expect(presentIndexEta(secondExpiry).highSec!).toBeGreaterThan(widened.highSec!);

    const thirdExpiry = tickIndexEta(secondExpiry, 200_000);
    expect(presentIndexEta(thirdExpiry).text).toBe("Still indexing…");
    expect(presentIndexEta(thirdExpiry).stale).toBe(true);
  });

  it("says Almost done near completion without pretending to know seconds", () => {
    let state = createIndexEtaState();
    state = reduceIndexEta(state, snap(0, "indexing", 100, 97, 7));
    state = reduceIndexEta(state, snap(500, "indexing", 100, 98, 8));
    expect(presentIndexEta(state)).toMatchObject({ kind: "almost", text: "Almost done" });
  });

  it("freezes and clears ETA on pause, then rebuilds the rate window on resume", () => {
    let state = createIndexEtaState();
    state = reduceIndexEta(state, snap(0, "indexing", 60, 0, 0));
    state = reduceIndexEta(state, snap(1_000, "indexing", 60, 10, 10));
    state = reduceIndexEta(state, snap(2_000, "indexing", 60, 15, 15));
    expect(presentIndexEta(state).kind).toBe("seconds");

    state = reduceIndexEta(state, snap(4_000, "paused", 60, 15, 15));
    expect(presentIndexEta(state)).toMatchObject({ kind: "none", text: null });
    expect(state.window).toHaveLength(0);
    expect(tickIndexEta(state, 9_000).display.kind).toBe("none");

    // Resume after a 6 s pause. The paused gap is excluded from the new window.
    state = reduceIndexEta(state, snap(10_000, "indexing", 60, 15, 15));
    expect(presentIndexEta(state).kind).toBe("estimating");
    state = reduceIndexEta(state, snap(11_000, "indexing", 60, 25, 25));
    expect(presentIndexEta(state).kind).toBe("estimating");
    state = reduceIndexEta(state, snap(12_000, "indexing", 60, 35, 35));
    expect(presentIndexEta(state).kind).toBe("seconds");
    // 10 extracted documents/sec, 25 remaining -> ~3 s (not the paused-gap rate).
    expect(presentIndexEta(state).text).toBe("About 3 seconds remaining");
    expect(state.window[0].atMs).toBe(10_000);
  });

  it("removes ETA immediately on completion, cancellation, or error", () => {
    let state = createIndexEtaState();
    state = reduceIndexEta(state, snap(0, "indexing", 100, 0, 0));
    state = reduceIndexEta(state, snap(1_000, "indexing", 100, 5, 5));
    state = reduceIndexEta(state, snap(2_000, "indexing", 100, 10, 10));
    expect(presentIndexEta(state).kind).toBe("seconds");

    const completed = reduceIndexEta(state, snap(2_100, "complete", 100, 100, 100));
    expect(presentIndexEta(completed)).toMatchObject({ kind: "none", text: null });
    expect(completed.window).toHaveLength(0);
    expect(tickIndexEta(completed, 5_000).display.kind).toBe("none");

    for (const phase of ["cancelled", "error"] as const) {
      const stopped = reduceIndexEta(state, snap(2_100, phase, 100, 10, 10));
      expect(presentIndexEta(stopped)).toMatchObject({ kind: "none", text: null });
      expect(stopped.window).toHaveLength(0);
    }
  });

  it("never produces negative, NaN, or absurd ETA values", () => {
    let state = createIndexEtaState();
    state = reduceIndexEta(state, {
      atMs: Number.NaN,
      phase: "indexing",
      total: -10,
      completed: -5,
      indexed: -2,
    });
    expect(presentIndexEta(state).text).toBeNull();

    state = createIndexEtaState();
    state = reduceIndexEta(state, snap(0, "indexing", 10, 0, 0));
    state = reduceIndexEta(state, snap(2_000, "indexing", 10, 999, 999));
    expect(presentIndexEta(state).kind).toBe("none");

    state = createIndexEtaState();
    state = reduceIndexEta(state, snap(0, "indexing", 1_000_000_000_000, 0, 0));
    state = reduceIndexEta(state, snap(2_000, "indexing", 1_000_000_000_000, 2, 2));
    const capped = presentIndexEta(state);
    expect(capped.text).toBe("More than 6 hours remaining");
    expect(capped.highSec).toBe(ETA_MAX_SECONDS);
    expect(capped.text).not.toMatch(/NaN|Infinity|-\d/);

    // Backwards timestamps do not produce negative intervals.
    state = createIndexEtaState();
    state = reduceIndexEta(state, snap(5_000, "indexing", 100, 0, 0));
    state = reduceIndexEta(state, snap(1_000, "indexing", 100, 10, 10));
    expect(state.lastSnapshotAtMs).toBe(5_000);
    expect(Number.isFinite(state.display.lowSec ?? 0)).toBe(true);

    for (const badNow of [Number.NaN, -50_000, 0]) {
      const ticked = tickIndexEta(state, badNow);
      const view = presentIndexEta(ticked);
      expect(view.lowSec === null || view.lowSec >= 0).toBe(true);
      expect(view.highSec === null || view.highSec >= 0).toBe(true);
      expect(view.text ?? "").not.toMatch(/NaN|Infinity|-\d/);
    }
  });
});
