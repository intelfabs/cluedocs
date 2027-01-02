/**
 * Identifies one index job from the moment the UI starts it through the single
 * terminal progress event and the trailing index-finished event. The native
 * events carry only a library id, so distinct runs for the same library need
 * local lifecycle records rather than a time window.
 */

export interface IndexRun {
  readonly id: number;
  readonly libraryId: string;
  terminal: boolean;
  finished: boolean;
}

export interface IndexProgressObservation {
  run: IndexRun;
  /** False for stale/duplicate events that should not alter the workspace. */
  accepted: boolean;
  terminal: boolean;
  shouldReconcile: boolean;
}

export interface IndexFinishedObservation {
  run: IndexRun | null;
  shouldReconcile: boolean;
  settledWithoutTerminal: boolean;
}

export class IndexRunTracker {
  private nextId = 0;
  private readonly runsByLibrary = new Map<string, IndexRun[]>();

  begin(libraryId: string): IndexRun {
    const run: IndexRun = {
      id: ++this.nextId,
      libraryId,
      terminal: false,
      finished: false,
    };
    const runs = this.runs(libraryId);
    runs.push(run);
    this.prune(runs);
    return run;
  }

  /** True only while this is the newest, not-yet-settled run for its library. */
  isCurrentPending(runId: number): boolean {
    for (const runs of this.runsByLibrary.values()) {
      const latest = runs[runs.length - 1];
      if (latest?.id === runId) {
        return !latest.terminal && !latest.finished;
      }
    }
    return false;
  }

  observeProgress(libraryId: string, terminal: boolean): IndexProgressObservation {
    const runs = this.runs(libraryId);
    const latest = runs[runs.length - 1];

    if (terminal) {
      if (latest && latest.terminal && !latest.finished) {
        return { run: latest, accepted: false, terminal: true, shouldReconcile: false };
      }
      if (latest && !latest.terminal && !latest.finished) {
        latest.terminal = true;
        return { run: latest, accepted: true, terminal: true, shouldReconcile: true };
      }
      const observed = this.observed(libraryId, true, false);
      return { run: observed, accepted: true, terminal: true, shouldReconcile: true };
    }

    if (latest && !latest.finished) {
      if (latest.terminal) {
        return { run: latest, accepted: false, terminal: false, shouldReconcile: false };
      }
      return { run: latest, accepted: true, terminal: false, shouldReconcile: false };
    }

    const observed = this.observed(libraryId, false, false);
    return { run: observed, accepted: true, terminal: false, shouldReconcile: false };
  }

  observeFinished(libraryId: string): IndexFinishedObservation {
    const runs = this.runs(libraryId);
    const terminalPending = runs.find((run) => run.terminal && !run.finished);
    if (terminalPending) {
      terminalPending.finished = true;
      this.prune(runs);
      return {
        run: terminalPending,
        shouldReconcile: false,
        settledWithoutTerminal: false,
      };
    }

    const latest = runs[runs.length - 1];
    if (latest && !latest.finished) {
      latest.terminal = true;
      latest.finished = true;
      this.prune(runs);
      return { run: latest, shouldReconcile: true, settledWithoutTerminal: true };
    }

    if (latest?.finished) {
      return { run: latest, shouldReconcile: false, settledWithoutTerminal: false };
    }

    const observed = this.observed(libraryId, true, true);
    return { run: observed, shouldReconcile: true, settledWithoutTerminal: true };
  }

  /** Settles a failed start request only if that run is still the live one. */
  fail(runId: number): boolean {
    for (const runs of this.runsByLibrary.values()) {
      const latest = runs[runs.length - 1];
      if (latest?.id === runId) {
        if (latest.terminal || latest.finished) return false;
        latest.terminal = true;
        latest.finished = true;
        this.prune(runs);
        return true;
      }
    }
    return false;
  }

  private runs(libraryId: string): IndexRun[] {
    const existing = this.runsByLibrary.get(libraryId);
    if (existing) return existing;
    const created: IndexRun[] = [];
    this.runsByLibrary.set(libraryId, created);
    return created;
  }

  private observed(libraryId: string, terminal: boolean, finished: boolean): IndexRun {
    const run: IndexRun = {
      id: ++this.nextId,
      libraryId,
      terminal,
      finished,
    };
    const runs = this.runs(libraryId);
    runs.push(run);
    this.prune(runs);
    return run;
  }

  /** Retain unfinished runs and at most the newest finished record. */
  private prune(runs: IndexRun[]): void {
    const latest = runs[runs.length - 1];
    const keepFinished = latest?.finished ? latest : null;
    for (let index = runs.length - 1; index >= 0; index -= 1) {
      const run = runs[index];
      if (run.finished && run !== keepFinished) {
        runs.splice(index, 1);
      }
    }
  }
}
