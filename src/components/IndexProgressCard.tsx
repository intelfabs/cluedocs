import { CheckCircle2, CircleStop, Pause, Play, TriangleAlert, X } from "lucide-react";
import type { IndexProgress } from "../types";
import { formatElapsed, plural } from "../utils";

interface IndexProgressCardProps {
  progress: IndexProgress;
  running: boolean;
  onPause: (paused: boolean) => void;
  onCancel: () => void;
  onDismiss: () => void;
}

const phaseTitle: Record<IndexProgress["phase"], string> = {
  preparing: "Preparing to index",
  scanning: "Checking sources",
  indexing: "Building your search index",
  paused: "Indexing paused",
  finishing: "Finishing up",
  complete: "Index up to date",
  cancelled: "Indexing cancelled",
  error: "Indexing stopped",
};

export function IndexProgressCard({
  progress,
  running,
  onPause,
  onCancel,
  onDismiss,
}: IndexProgressCardProps) {
  const terminal = ["complete", "cancelled", "error"].includes(progress.phase);
  const paused = progress.phase === "paused";
  const percent =
    progress.total > 0 ? Math.min(100, Math.round((progress.completed / progress.total) * 100)) : 0;
  const pending = Math.max(0, progress.total - progress.completed);

  const stats: string[] = [];
  if (progress.indexed > 0) stats.push(`${progress.indexed} indexed`);
  if (progress.unchanged > 0) stats.push(`${progress.unchanged} unchanged`);
  if (progress.noText > 0) stats.push(`${progress.noText} no text`);
  if (progress.skippedOther > 0) stats.push(`${progress.skippedOther} skipped`);
  if (progress.failed > 0) stats.push(`${progress.failed} unreadable`);
  if (progress.removed > 0) stats.push(`${progress.removed} missing`);

  return (
    <section
      className={`index-card index-${progress.phase}`}
      aria-label="Index progress"
      aria-live="polite"
    >
      <div className="index-card-head">
        <div className="index-card-title">
          {progress.phase === "complete" ? (
            <CheckCircle2 size={19} aria-hidden="true" />
          ) : progress.phase === "error" || progress.phase === "cancelled" ? (
            <TriangleAlert size={19} aria-hidden="true" />
          ) : (
            <span className={`index-pulse ${running && !paused ? "is-running" : ""}`} aria-hidden="true" />
          )}
          <div>
            <strong>{phaseTitle[progress.phase]}</strong>
            <span>
              {progress.total > 0
                ? `${progress.completed} of ${progress.total} files checked`
                : progress.phase === "preparing"
                  ? "Looking through your selected sources…"
                  : ""}
              {" · "}
              {formatElapsed(progress.elapsedMs)}
              {progress.total > 0 && !terminal && pending > 0
                ? ` · ${plural(pending, "file")} remaining`
                : ""}
            </span>
          </div>
        </div>
        <div className="index-card-controls">
          {running && progress.phase !== "preparing" && (
            <button
              className="button button-quiet button-small"
              onClick={() => onPause(!paused)}
            >
              {paused ? <Play size={14} /> : <Pause size={14} />}
              {paused ? "Resume" : "Pause"}
            </button>
          )}
          {running && (
            <button className="button button-quiet button-small" onClick={onCancel}>
              <CircleStop size={14} /> Cancel
            </button>
          )}
          {!running && (
            <button
              className="icon-button subtle"
              aria-label="Dismiss index status"
              title="Dismiss"
              onClick={onDismiss}
            >
              <X size={16} />
            </button>
          )}
        </div>
      </div>
      {!terminal && (
        <div
          className={`index-progress-track ${progress.total === 0 || paused ? "is-indeterminate" : ""}`}
          role="progressbar"
          aria-label="Indexing progress"
          aria-valuemin={0}
          aria-valuemax={100}
          aria-valuenow={progress.total > 0 ? percent : undefined}
        >
          <div
            className="index-progress-fill"
            style={{ width: progress.total > 0 ? `${percent}%` : "36%" }}
          />
        </div>
      )}
      {stats.length > 0 && (
        <div className="index-stats">
          {stats.map((stat) => (
            <span key={stat}>{stat}</span>
          ))}
        </div>
      )}
      {progress.message && (
        <p className="index-message">
          {progress.message}
          {progress.currentName && running && progress.phase === "indexing" && (
            <span className="index-current"> · Reading {progress.currentName}</span>
          )}
        </p>
      )}
    </section>
  );
}
