import { CircleStop, Pause, Play, RefreshCw } from "lucide-react";
import type {
  CombinedRefreshMember,
  CombinedRefreshState,
} from "../combinedRefresh";
import { plural } from "../utils";
import "../styles/combined.css";

interface CombinedRefreshPanelProps {
  state: CombinedRefreshState;
  onPause: () => void;
  onResume: () => void;
  onCancel: () => void;
  onRetry: () => void;
  onDismiss: () => void;
}

function phaseTitle(state: CombinedRefreshState): string {
  switch (state.phase) {
    case "running":
      return "Refreshing All libraries";
    case "paused":
      return "Refresh paused";
    case "completed":
      return "Refreshing All libraries finished";
    case "failed":
      return "Refresh stopped";
    default:
      return "Refresh cancelled";
  }
}

function memberStatusText(member: CombinedRefreshMember): string {
  switch (member.status) {
    case "queued":
      return "Waiting";
    case "current":
      if (member.progress && member.progress.total > 0) {
        return `Refreshing · ${member.progress.completed} of ${member.progress.total} files`;
      }
      return member.progress?.phase === "paused" ? "Paused" : "Refreshing";
    case "completed":
      return "Refreshed";
    case "failed":
      return "Failed";
    case "cancelled":
      return "Cancelled";
    default:
      return "Skipped";
  }
}

export function CombinedRefreshPanel({
  state,
  onPause,
  onResume,
  onCancel,
  onRetry,
  onDismiss,
}: CombinedRefreshPanelProps) {
  const { aggregate, phase } = state;
  const active = phase === "running" || phase === "paused";
  const total = aggregate.totalMembers;
  const settledPercent =
    aggregate.filesTotal > 0
      ? Math.round((aggregate.filesCompleted / aggregate.filesTotal) * 100)
      : total > 0
        ? Math.round(
            ((aggregate.completedMembers + aggregate.skippedMembers + aggregate.failedMembers) /
              total) *
              100,
          )
        : 0;
  const completed = Math.max(0, Math.min(100, settledPercent));
  const countParts = [
    `${aggregate.completedMembers} of ${total} ${total === 1 ? "library" : "libraries"} refreshed`,
  ];
  if (aggregate.failedMembers > 0) countParts.push(`${aggregate.failedMembers} failed`);
  if (aggregate.skippedMembers > 0) countParts.push(`${aggregate.skippedMembers} skipped`);
  if (aggregate.cancelledMembers > 0) countParts.push(`${aggregate.cancelledMembers} cancelled`);
  const currentMember = state.members.find((member) => member.libraryId === state.currentLibraryId);
  const positionPrefix = currentMember
    ? `Member ${currentMember.position} of ${total}: ${currentMember.name} · `
    : "";

  return (
    <section
      className={`combined-refresh-panel refresh-${phase}`}
      aria-label="Refresh All libraries"
      data-testid="combined-refresh-panel"
      data-phase={phase}
    >
      <div className="combined-refresh-head">
        <div className="combined-refresh-titles">
          <span className="eyebrow">All libraries</span>
          <strong data-testid="combined-refresh-title">{phaseTitle(state)}</strong>
          <span className="combined-refresh-count" data-testid="combined-refresh-count">
            {positionPrefix}
            {countParts.join(" · ")}
          </span>
        </div>
        <div className="combined-refresh-controls">
          {phase === "running" && (
            <button
              type="button"
              className="button button-quiet button-small"
              onClick={onPause}
            >
              <Pause size={14} /> Pause
            </button>
          )}
          {phase === "paused" && (
            <button
              type="button"
              className="button button-quiet button-small"
              onClick={onResume}
            >
              <Play size={14} /> Resume
            </button>
          )}
          {active && (
            <button
              type="button"
              className="button button-quiet button-small"
              onClick={onCancel}
            >
              <CircleStop size={14} /> Cancel
            </button>
          )}
          {phase === "failed" && (
            <button
              type="button"
              className="button button-secondary button-small"
              onClick={onRetry}
            >
              <RefreshCw size={14} /> Retry failed
            </button>
          )}
          {!active && (
            <button
              type="button"
              className="button button-quiet button-small"
              onClick={onDismiss}
            >
              Dismiss
            </button>
          )}
        </div>
      </div>

      {state.message && (
        <p className="combined-refresh-message" role="status">
          {state.message}
        </p>
      )}

      <div
        className="combined-refresh-bar"
        role="progressbar"
        aria-label="All libraries refresh progress"
        aria-valuemin={0}
        aria-valuemax={100}
        aria-valuenow={completed}
        aria-valuetext={countParts.join(", ")}
      >
        <div className="combined-refresh-bar-fill" style={{ width: `${completed}%` }} />
      </div>

      <ol className="combined-refresh-members" aria-label="Libraries in this refresh">
        {state.members.map((member) => (
          <li
            key={member.libraryId}
            data-library-id={member.libraryId}
            data-status={member.status}
            data-testid="combined-refresh-member"
          >
            <span className="combined-refresh-member-position">{member.position}.</span>
            <span className="combined-refresh-member-name">{member.name}</span>
            <span className="combined-refresh-member-status">{memberStatusText(member)}</span>
            {member.error && (
              <span className="combined-refresh-member-error">{member.error}</span>
            )}
          </li>
        ))}
      </ol>

      {state.currentProgress && currentMember && (
        <p className="combined-refresh-current">
          {plural(state.currentProgress.total, "file")} in this library ·{" "}
          {state.currentProgress.completed} checked
        </p>
      )}
    </section>
  );
}
