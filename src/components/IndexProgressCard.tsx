import { useEffect, useRef, useState } from "react";
import {
  CheckCircle2,
  CircleStop,
  Pause,
  Play,
  TriangleAlert,
  X,
} from "lucide-react";
import type { IndexProgress } from "../types";
import {
  createIndexEtaState,
  presentIndexEta,
  reduceIndexEta,
  snapshotFromProgress,
  tickIndexEta,
  type IndexEtaView,
} from "../indexEta";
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

const RING_RADIUS = 17;
const RING_CIRCUMFERENCE = 2 * Math.PI * RING_RADIUS;

function useIndexEta(progress: IndexProgress, running: boolean): IndexEtaView {
  const [state, setState] = useState(createIndexEtaState);

  useEffect(() => {
    const snapshot = snapshotFromProgress(progress, Date.now());
    setState((previous) => reduceIndexEta(previous, snapshot));
    // Only measured progress fields affect the estimator; copy/elapsed ticks do not.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [
    progress.phase,
    progress.total,
    progress.completed,
    progress.indexed,
    progress.noText,
    progress.failed,
  ]);

  const ticking = running && progress.phase === "indexing";
  useEffect(() => {
    if (!ticking) return;
    const handle = window.setInterval(() => {
      setState((previous) => tickIndexEta(previous, Date.now()));
    }, 500);
    return () => window.clearInterval(handle);
  }, [ticking]);

  return presentIndexEta(state);
}

function describePhase(progress: IndexProgress): string {
  const checked = progress.total > 0 ? ` ${progress.completed} of ${progress.total} files checked.` : "";
  switch (progress.phase) {
    case "preparing":
      return "Preparing to index your sources.";
    case "scanning":
      return "Checking your sources for documents.";
    case "indexing":
      return "Indexing in progress.";
    case "paused":
      return `Indexing paused.${checked}`;
    case "finishing":
      return "Finishing indexing.";
    case "complete":
      return `Index up to date.${checked || " All files checked."}`;
    case "cancelled":
      return `Indexing cancelled.${checked}`;
    case "error":
      return `Indexing stopped.${checked}${progress.message ? ` ${progress.message}` : ""}`;
  }
}

export function IndexProgressCard({
  progress,
  running,
  onPause,
  onCancel,
  onDismiss,
}: IndexProgressCardProps) {
  const eta = useIndexEta(progress, running);
  const phase = progress.phase;
  const terminal = phase === "complete" || phase === "cancelled" || phase === "error";
  const paused = phase === "paused";
  const complete = phase === "complete";
  const failed = phase === "error" || phase === "cancelled";

  const total = Number.isFinite(progress.total) ? Math.max(0, progress.total) : 0;
  const completed = Number.isFinite(progress.completed) ? Math.max(0, progress.completed) : 0;
  const shownCompleted = total > 0 ? Math.min(completed, total) : completed;
  const pending = Math.max(0, total - shownCompleted);

  const indeterminate =
    !terminal && (total <= 0 || phase === "preparing" || phase === "scanning");
  const rawRatio =
    total > 0
      ? Math.min(1, Math.max(0, shownCompleted / total))
      : complete
        ? 1
        : 0;
  const displayPercent = indeterminate
    ? null
    : total > 0
      ? Math.floor(rawRatio * 100)
      : complete
        ? 100
        : 0;
  const ringOffset = RING_CIRCUMFERENCE * (1 - rawRatio);
  const successRing = complete && rawRatio >= 1;

  const countText =
    total > 0
      ? `${shownCompleted} of ${total} files checked`
      : phase === "preparing"
        ? "Discovering files…"
        : phase === "scanning"
          ? "Looking through your sources…"
          : phase === "indexing"
            ? "Waiting for files…"
            : phase === "finishing"
              ? "Finalizing…"
              : phase === "complete"
                ? "All files checked"
                : failed
                  ? "Stopped before checking files"
                  : "No files checked yet";

  const stats: string[] = [];
  if (progress.indexed > 0) stats.push(`${progress.indexed} indexed`);
  if (progress.unchanged > 0) stats.push(`${progress.unchanged} unchanged`);
  if (progress.noText > 0) stats.push(`${progress.noText} no text`);
  if (progress.skippedOther > 0) stats.push(`${progress.skippedOther} skipped`);
  if (progress.failed > 0) stats.push(`${progress.failed} unreadable`);
  if (progress.removed > 0) stats.push(`${progress.removed} missing`);

  const activeWork = running && !terminal && !paused;
  const currentName = phase === "indexing" ? progress.currentName : null;
  const message =
    progress.message && progress.message !== countText ? progress.message : null;
  const statusLine =
    message || currentName
      ? [message, currentName ? `Reading ${currentName}` : null]
          .filter(Boolean)
          .join(" · ")
      : null;

  const phaseRef = useRef(progress.phase);
  const [announcement, setAnnouncement] = useState(() => describePhase(progress));
  useEffect(() => {
    if (phaseRef.current === progress.phase) return;
    phaseRef.current = progress.phase;
    setAnnouncement(describePhase(progress));
  }, [progress]);

  return (
    <section
      className={`index-card index-${phase} ${successRing ? "is-success" : ""}`}
      aria-label="Index progress"
      data-phase={phase}
    >
      <div
        className={`index-ring ${indeterminate ? "is-indeterminate" : ""} ${
          successRing ? "is-complete" : ""
        } ${paused ? "is-paused" : ""}`}
        role="progressbar"
        aria-label="File indexing progress"
        aria-valuemin={0}
        aria-valuemax={100}
        aria-valuenow={indeterminate ? undefined : displayPercent ?? undefined}
        aria-valuetext={countText}
      >
        <svg viewBox="0 0 44 44" aria-hidden="true">
          <circle
            className="index-ring-track"
            cx="22"
            cy="22"
            r={RING_RADIUS}
            fill="none"
            strokeWidth="4"
          />
          {indeterminate ? (
            <circle
              className="index-ring-arc"
              cx="22"
              cy="22"
              r={RING_RADIUS}
              fill="none"
              strokeWidth="4"
              strokeLinecap="round"
              strokeDasharray={`${RING_CIRCUMFERENCE * 0.26} ${RING_CIRCUMFERENCE * 0.74}`}
              transform="rotate(-90 22 22)"
            />
          ) : (
            <circle
              className="index-ring-progress"
              cx="22"
              cy="22"
              r={RING_RADIUS}
              fill="none"
              strokeWidth="4"
              strokeLinecap="round"
              strokeDasharray={RING_CIRCUMFERENCE}
              strokeDashoffset={ringOffset}
              transform="rotate(-90 22 22)"
            />
          )}
        </svg>
        <span className="index-ring-center" aria-hidden="true">
          {indeterminate ? null : `${displayPercent}%`}
        </span>
      </div>

      <div className="index-card-body">
        <div className="index-card-head">
          <div className="index-card-title">
            <div className="index-card-heading">
              {complete && <CheckCircle2 size={16} aria-hidden="true" />}
              {failed && <TriangleAlert size={16} aria-hidden="true" />}
              {paused && <Pause size={15} aria-hidden="true" />}
              <strong>{phaseTitle[phase]}</strong>
            </div>
            <span className="index-card-count">{countText}</span>
          </div>
          <div className="index-card-controls">
            {running && phase !== "preparing" && (
              <button
                type="button"
                className="button button-primary button-small"
                onClick={() => onPause(!paused)}
              >
                {paused ? (
                  <Play size={16} aria-hidden="true" />
                ) : (
                  <Pause size={16} aria-hidden="true" />
                )}
                {paused ? "Resume" : "Pause"}
              </button>
            )}
            {running && (
              <button
                type="button"
                className="button button-quiet button-small"
                onClick={onCancel}
              >
                <CircleStop size={16} aria-hidden="true" /> Cancel
              </button>
            )}
            {!running && (
              <button
                className="icon-button subtle"
                aria-label="Dismiss index status"
                title="Dismiss"
                onClick={onDismiss}
              >
                <X size={16} aria-hidden="true" />
              </button>
            )}
          </div>
        </div>

        {statusLine && <p className="index-message">{statusLine}</p>}

        {stats.length > 0 && (
          <div className="index-stats">
            {stats.map((stat) => (
              <span key={stat}>{stat}</span>
            ))}
          </div>
        )}

        <div className="index-card-foot">
          <span className="index-foot-meta">
            {formatElapsed(progress.elapsedMs)}
            {!terminal && total > 0 && pending > 0
              ? ` · ${plural(pending, "file")} remaining`
              : ""}
          </span>
          {eta.text && !paused && (
            <span className={`index-eta index-eta-${eta.kind} ${eta.stale ? "is-stale" : ""}`}>
              {eta.text}
            </span>
          )}
        </div>

        <div
          className={`index-activity ${activeWork ? "is-active" : ""}`}
          aria-hidden="true"
        >
          <span className="index-activity-segment" />
        </div>
      </div>

      <span className="sr-only" role="status" aria-live="polite" aria-atomic="true">
        {announcement}
      </span>
    </section>
  );
}
