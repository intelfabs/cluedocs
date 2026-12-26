import type { IndexProgress } from "./types";

export type IndexEtaPhase = IndexProgress["phase"];
export type IndexEtaKind = "none" | "estimating" | "seconds" | "range" | "almost";

/**
 * A timestamped progress observation. `atMs` is a monotonic wall-clock (or
 * test-controlled) timestamp; the estimator never invents elapsed work.
 */
export interface IndexEtaSnapshot {
  atMs: number;
  phase: IndexEtaPhase;
  total: number;
  completed: number;
  indexed?: number;
  noText?: number;
  failed?: number;
}

export interface IndexEtaView {
  kind: IndexEtaKind;
  text: string | null;
  lowSec: number | null;
  highSec: number | null;
  stale: boolean;
}

export interface IndexEtaSample {
  atMs: number;
  /** Files that actually needed extraction (not the initial unchanged/skipped batch). */
  workDone: number;
}

export interface IndexEtaState {
  phase: IndexEtaPhase;
  total: number;
  completed: number;
  workDone: number;
  window: IndexEtaSample[];
  lastSnapshotAtMs: number | null;
  display: IndexEtaView;
  lastNumericAtMs: number | null;
  estimateLowSec: number;
  estimateHighSec: number;
  boundLowAtMs: number | null;
  boundHighAtMs: number | null;
  boundExpiresAtMs: number | null;
  expiredCount: number;
}

export const ETA_MIN_WINDOW_MS = 1200;
export const ETA_WINDOW_MS = 6000;
export const ETA_SAMPLE_MIN_MS = 100;
export const ETA_MAX_SAMPLES = 64;
export const ETA_MIN_WORK_DELTA = 2;
export const ETA_UPDATE_INTERVAL_MS = 1000;
export const ETA_STALE_GRACE_MS = 800;
export const ETA_MAX_SECONDS = 6 * 60 * 60;
const ETA_MAX_EXPIRIES = 3;
const ALMOST_DONE_SECONDS = 1.5;

function noneView(): IndexEtaView {
  return { kind: "none", text: null, lowSec: null, highSec: null, stale: false };
}

function estimatingView(stale = false, text = "Estimating…"): IndexEtaView {
  return { kind: "estimating", text, lowSec: null, highSec: null, stale };
}

function almostView(stale = false): IndexEtaView {
  return { kind: "almost", text: "Almost done", lowSec: 1, highSec: 1, stale };
}

function cleanCount(value: number | undefined): number {
  if (typeof value !== "number" || !Number.isFinite(value) || value <= 0) return 0;
  return Math.floor(value);
}

function roundCoarse(seconds: number): number {
  if (!Number.isFinite(seconds) || seconds <= 0) return 1;
  const capped = Math.min(seconds, ETA_MAX_SECONDS);
  if (capped < 10) return Math.max(1, Math.round(capped));
  return Math.max(10, Math.round(capped / 5) * 5);
}

export function formatEtaDuration(seconds: number): string {
  const safe = Number.isFinite(seconds) ? Math.max(1, Math.round(seconds)) : 1;
  if (safe < 60) return `${safe} second${safe === 1 ? "" : "s"}`;
  if (safe < 600) {
    const minutes = Math.floor(safe / 60);
    const rest = safe % 60;
    return rest === 0 ? `${minutes} min` : `${minutes} min ${rest} s`;
  }
  if (safe >= 3600) {
    const hours = safe / 3600;
    const rounded = hours >= 10 ? Math.round(hours) : Math.round(hours * 2) / 2;
    return `${rounded} hour${rounded === 1 ? "" : "s"}`;
  }
  return `${Math.round(safe / 60)} min`;
}

function formatEtaRange(lowSec: number, highSec: number): string {
  const low = Math.max(1, Math.round(lowSec));
  const high = Math.max(low + 1, Math.round(highSec));
  if (high < 90) return `About ${low}–${high} seconds remaining`;
  const lowMin = Math.max(1, Math.round(low / 60));
  const highMin = Math.max(lowMin + 1, Math.round(high / 60));
  return `About ${lowMin}–${highMin} minutes remaining`;
}

interface NumericView {
  view: IndexEtaView;
  lowSec: number;
  highSec: number;
}

function makeSingle(rawSeconds: number, stale: boolean): NumericView {
  if (!Number.isFinite(rawSeconds) || rawSeconds <= 0) {
    return { view: almostView(stale), lowSec: 1, highSec: 1 };
  }
  if (rawSeconds > ETA_MAX_SECONDS) {
    return {
      view: {
        kind: "range",
        text: `More than ${formatEtaDuration(ETA_MAX_SECONDS)} remaining`,
        lowSec: ETA_MAX_SECONDS,
        highSec: ETA_MAX_SECONDS,
        stale,
      },
      lowSec: ETA_MAX_SECONDS,
      highSec: ETA_MAX_SECONDS,
    };
  }
  if (rawSeconds <= ALMOST_DONE_SECONDS) {
    return { view: almostView(stale), lowSec: 1, highSec: 1 };
  }
  const seconds = roundCoarse(rawSeconds);
  if (seconds <= 1) {
    return { view: almostView(stale), lowSec: 1, highSec: 1 };
  }
  return {
    view: {
      kind: "seconds",
      text: `About ${formatEtaDuration(seconds)} remaining`,
      lowSec: seconds,
      highSec: seconds,
      stale,
    },
    lowSec: seconds,
    highSec: seconds,
  };
}

function makeRange(rawLow: number, rawHigh: number, stale: boolean): NumericView {
  const highRaw = Number.isFinite(rawHigh) ? rawHigh : ETA_MAX_SECONDS;
  const safeHigh = Math.min(Math.max(highRaw, 2), ETA_MAX_SECONDS);
  const safeLow = Math.min(Math.max(Number.isFinite(rawLow) ? rawLow : 1, 0.5), safeHigh - 0.5);
  let low = roundCoarse(safeLow);
  let high = roundCoarse(safeHigh);
  if (low < 1) low = 1;
  if (high < 2) high = 2;
  if (high <= low) high = Math.min(ETA_MAX_SECONDS, low + 1);
  if (high <= low) {
    return makeSingle(high, stale);
  }
  return {
    view: {
      kind: "range",
      text: formatEtaRange(low, high),
      lowSec: low,
      highSec: high,
      stale,
    },
    lowSec: low,
    highSec: high,
  };
}

export function createIndexEtaState(): IndexEtaState {
  return {
    phase: "preparing",
    total: 0,
    completed: 0,
    workDone: 0,
    window: [],
    lastSnapshotAtMs: null,
    display: noneView(),
    lastNumericAtMs: null,
    estimateLowSec: 0,
    estimateHighSec: 0,
    boundLowAtMs: null,
    boundHighAtMs: null,
    boundExpiresAtMs: null,
    expiredCount: 0,
  };
}

export function snapshotFromProgress(progress: IndexProgress, atMs: number): IndexEtaSnapshot {
  return {
    atMs,
    phase: progress.phase,
    total: progress.total,
    completed: progress.completed,
    indexed: progress.indexed,
    noText: progress.noText,
    failed: progress.failed,
  };
}

function isNearCompletion(total: number, completed: number, workDone: number): boolean {
  if (total <= 0) return false;
  const remaining = Math.max(0, total - completed);
  if (remaining <= 0) return false;
  const ratio = completed / total;
  return workDone > 0 && ((remaining <= 2 && ratio >= 0.9) || ratio >= 0.98);
}

function resetNumeric(state: IndexEtaState): IndexEtaState {
  return {
    ...state,
    lastNumericAtMs: null,
    estimateLowSec: 0,
    estimateHighSec: 0,
    boundLowAtMs: null,
    boundHighAtMs: null,
    boundExpiresAtMs: null,
    expiredCount: 0,
  };
}

/**
 * Pure reducer: folds one timestamped progress observation into the ETA state.
 * Preparing/scanning/paused/terminal phases never learn a rate. Only files that
 * required extraction contribute to the rate window, so an initial batch of
 * unchanged or skipped files cannot masquerade as ingestion speed.
 */
export function reduceIndexEta(
  previous: IndexEtaState,
  snapshot: IndexEtaSnapshot,
): IndexEtaState {
  const rawAt =
    Number.isFinite(snapshot.atMs)
      ? snapshot.atMs
      : (previous.lastSnapshotAtMs ?? 0);
  const atMs =
    previous.lastSnapshotAtMs !== null
      ? Math.max(rawAt, previous.lastSnapshotAtMs)
      : rawAt;
  const total = cleanCount(snapshot.total);
  let completed = cleanCount(snapshot.completed);
  if (total > 0) completed = Math.min(completed, total);
  const extracted =
    cleanCount(snapshot.indexed) + cleanCount(snapshot.noText) + cleanCount(snapshot.failed);
  const workDone = Math.min(extracted, completed);
  const phase = snapshot.phase;

  const base: IndexEtaState = {
    ...previous,
    phase,
    total,
    completed,
    workDone,
    lastSnapshotAtMs: atMs,
  };

  if (phase === "complete" || phase === "cancelled" || phase === "error") {
    return resetNumeric({
      ...base,
      window: [],
      display: noneView(),
    });
  }

  if (phase !== "indexing") {
    return resetNumeric({
      ...base,
      window: [],
      display: noneView(),
    });
  }

  const resetObservation =
    previous.phase !== "indexing" ||
    previous.lastSnapshotAtMs === null ||
    workDone < previous.workDone ||
    completed < previous.completed;

  let window = resetObservation ? [] : previous.window.slice();
  const prior = resetObservation ? resetNumeric(previous) : previous;

  const sample: IndexEtaSample = { atMs, workDone };
  if (window.length === 0) {
    window = [sample];
  } else {
    const last = window[window.length - 1];
    if (atMs <= last.atMs) {
      window[window.length - 1] = {
        atMs: Math.max(atMs, last.atMs),
        workDone: Math.max(last.workDone, workDone),
      };
    } else if (atMs - last.atMs < ETA_SAMPLE_MIN_MS) {
      window[window.length - 1] = {
        atMs,
        workDone: Math.max(last.workDone, workDone),
      };
    } else {
      window.push(sample);
    }
    // Keep a bounded recent window, but retain enough samples for slow jobs to
    // still measure more than one actual extraction interval.
    while (window.length > 3 && window[1].atMs < atMs - ETA_WINDOW_MS) {
      window.shift();
    }
    while (window.length > ETA_MAX_SAMPLES) {
      window.splice(0, window.length - ETA_MAX_SAMPLES);
    }
  }

  const remaining = total > 0 ? Math.max(0, total - completed) : 0;
  const nearCompletion = isNearCompletion(total, completed, workDone);
  const workingState: IndexEtaState = {
    ...base,
    window,
    lastNumericAtMs: prior.lastNumericAtMs,
    estimateLowSec: prior.estimateLowSec,
    estimateHighSec: prior.estimateHighSec,
    boundLowAtMs: prior.boundLowAtMs,
    boundHighAtMs: prior.boundHighAtMs,
    boundExpiresAtMs: prior.boundExpiresAtMs,
    expiredCount: prior.expiredCount,
    display: prior.display,
  };

  if (total <= 0 || remaining <= 0) {
    return resetNumeric({ ...workingState, display: noneView() });
  }

  let rate: number | null = null;
  if (window.length >= 2) {
    const first = window[0];
    const last = window[window.length - 1];
    const elapsedMs = last.atMs - first.atMs;
    const workDelta = last.workDone - first.workDone;
    if (elapsedMs >= ETA_MIN_WINDOW_MS && workDelta >= ETA_MIN_WORK_DELTA) {
      rate = workDelta / (elapsedMs / 1000);
    }
  }

  if (rate === null || !Number.isFinite(rate) || rate <= 0) {
    return resetNumeric({
      ...workingState,
      display: nearCompletion ? almostView() : estimatingView(),
    });
  }

  let unstable = false;
  const intervalRates: number[] = [];
  for (let index = 1; index < window.length; index += 1) {
    const before = window[index - 1];
    const after = window[index];
    const dt = after.atMs - before.atMs;
    const dw = after.workDone - before.workDone;
    if (dt > 0 && dw > 0) intervalRates.push(dw / (dt / 1000));
  }
  if (intervalRates.length >= 2) {
    const mean =
      intervalRates.reduce((sum, value) => sum + value, 0) / intervalRates.length;
    const variance =
      intervalRates.reduce((sum, value) => sum + (value - mean) ** 2, 0) /
      intervalRates.length;
    const cv = mean > 0 ? Math.sqrt(variance) / mean : 1;
    const minRate = Math.min(...intervalRates);
    const maxRate = Math.max(...intervalRates);
    unstable = cv > 0.38 || (minRate > 0 && maxRate / minRate > 2.8);
  }

  const rawSeconds = remaining / rate;
  let computed: NumericView;
  if (!Number.isFinite(rawSeconds)) {
    computed = makeRange(ETA_MAX_SECONDS * 0.5, ETA_MAX_SECONDS, false);
  } else if (rawSeconds > ETA_MAX_SECONDS) {
    computed = makeSingle(rawSeconds, false);
  } else if (unstable) {
    const low = Math.max(1, rawSeconds * 0.62);
    const high = Math.min(ETA_MAX_SECONDS, rawSeconds * 1.58 + 2);
    computed = makeRange(low, high, false);
  } else {
    computed = makeSingle(rawSeconds, false);
  }

  const numeric = computed.view.kind === "seconds" || computed.view.kind === "range";
  const priorNumeric =
    prior.display.kind === "seconds" || prior.display.kind === "range";
  const withinThrottle =
    prior.lastNumericAtMs !== null &&
    atMs - prior.lastNumericAtMs < ETA_UPDATE_INTERVAL_MS;

  // Keep numeric estimates for ~1s at a time so reacting to every event cannot
  // visibly jitter the countdown. A fresh estimate after an expiry is allowed
  // through immediately.
  if (numeric && priorNumeric && withinThrottle && !prior.display.stale) {
    return { ...workingState, window, display: prior.display };
  }

  if (numeric) {
    const high = computed.highSec;
    const low = computed.lowSec;
    return {
      ...workingState,
      window,
      display: computed.view,
      lastNumericAtMs: atMs,
      estimateLowSec: low,
      estimateHighSec: high,
      boundLowAtMs: atMs + low * 1000,
      boundHighAtMs: atMs + high * 1000,
      boundExpiresAtMs: atMs + high * 1000 + ETA_STALE_GRACE_MS,
      expiredCount: 0,
    };
  }

  return {
    ...workingState,
    window,
    display: computed.view,
    lastNumericAtMs: atMs,
    estimateLowSec: 0,
    estimateHighSec: 0,
    boundLowAtMs: null,
    boundHighAtMs: null,
    boundExpiresAtMs: null,
    expiredCount: 0,
  };
}

/**
 * Time-only advance used by the UI ticker. It updates a visible countdown at
 * most once per second, and widens the range (or says "Almost done") if the
 * previous estimate expires while work is still running.
 */
export function tickIndexEta(state: IndexEtaState, nowMs: number): IndexEtaState {
  if (state.phase !== "indexing") return state;
  if (!Number.isFinite(nowMs)) return state;
  const now =
    state.lastSnapshotAtMs !== null
      ? Math.max(nowMs, state.lastSnapshotAtMs)
      : nowMs;
  const display = state.display;
  if (display.kind !== "seconds" && display.kind !== "range") return state;
  if (state.boundLowAtMs === null || state.boundHighAtMs === null) return state;

  const remaining = state.total > 0 ? Math.max(0, state.total - state.completed) : 0;
  if (remaining <= 0) {
    return resetNumeric({ ...state, display: noneView() });
  }
  const near = isNearCompletion(state.total, state.completed, state.workDone);

  if (state.boundExpiresAtMs !== null && now > state.boundExpiresAtMs) {
    if (near) {
      return {
        ...state,
        display: almostView(true),
        lastNumericAtMs: now,
        boundExpiresAtMs: null,
      };
    }
    const nextExpired = state.expiredCount + 1;
    if (nextExpired >= ETA_MAX_EXPIRIES) {
      return {
        ...state,
        display: estimatingView(true, "Still indexing…"),
        lastNumericAtMs: now,
        boundExpiresAtMs: null,
        expiredCount: nextExpired,
      };
    }
    const oldHigh = Math.max(state.estimateHighSec, display.highSec ?? 5, 5);
    const oldLow = Math.max(1, state.estimateLowSec || display.lowSec || 5);
    const newHigh = Math.min(ETA_MAX_SECONDS, Math.max(oldHigh + 5, oldHigh * 1.6 + 2));
    const newLow = Math.max(1, oldLow * 0.6);
    const widened = makeRange(newLow, newHigh, true);
    return {
      ...state,
      display: widened.view,
      lastNumericAtMs: now,
      estimateLowSec: widened.lowSec,
      estimateHighSec: widened.highSec,
      boundLowAtMs: now + widened.lowSec * 1000,
      boundHighAtMs: now + widened.highSec * 1000,
      boundExpiresAtMs: now + widened.highSec * 1000 + ETA_STALE_GRACE_MS,
      expiredCount: nextExpired,
    };
  }

  if (
    state.lastNumericAtMs !== null &&
    now - state.lastNumericAtMs < ETA_UPDATE_INTERVAL_MS
  ) {
    return state;
  }

  const lowRemaining = Math.max(0.5, (state.boundLowAtMs - now) / 1000);
  const highRemaining = Math.max(0, (state.boundHighAtMs - now) / 1000);
  if (highRemaining <= ALMOST_DONE_SECONDS || (near && highRemaining < 2.5)) {
    return {
      ...state,
      display: almostView(display.stale),
      lastNumericAtMs: now,
      boundLowAtMs: null,
      boundHighAtMs: null,
      boundExpiresAtMs: null,
    };
  }

  const next =
    display.kind === "range"
      ? makeRange(Math.max(1, lowRemaining), highRemaining, display.stale)
      : makeSingle(highRemaining, display.stale);
  return {
    ...state,
    display: next.view,
    lastNumericAtMs: now,
  };
}

export function presentIndexEta(state: IndexEtaState): IndexEtaView {
  return state.display;
}
