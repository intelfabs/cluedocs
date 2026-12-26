import { fireEvent, render, screen } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import { IndexProgressCard } from "../components/IndexProgressCard";
import type { IndexProgress } from "../types";

function progress(overrides: Partial<IndexProgress> = {}): IndexProgress {
  return {
    libraryId: "lib-1",
    phase: "indexing",
    total: 10,
    completed: 4,
    unchanged: 0,
    indexed: 4,
    noText: 0,
    skippedOther: 0,
    failed: 0,
    removed: 0,
    currentName: "northstar-engagement.pdf",
    elapsedMs: 4_200,
    message: null,
    ...overrides,
  };
}

function renderCard(
  value: IndexProgress,
  options: { running?: boolean; onPause?: (paused: boolean) => void; onCancel?: () => void; onDismiss?: () => void } = {},
) {
  const onPause = options.onPause ?? vi.fn();
  const onCancel = options.onCancel ?? vi.fn();
  const onDismiss = options.onDismiss ?? vi.fn();
  const result = render(
    <IndexProgressCard
      progress={value}
      running={options.running ?? true}
      onPause={onPause}
      onCancel={onCancel}
      onDismiss={onDismiss}
    />,
  );
  return { ...result, onPause, onCancel, onDismiss };
}

describe("IndexProgressCard", () => {
  it("uses an indeterminate ring while the total is unknown", () => {
    const { container } = renderCard(progress({ phase: "preparing", total: 0, completed: 0, indexed: 0 }));
    const ring = screen.getByRole("progressbar", { name: "File indexing progress" });
    expect(ring).not.toHaveAttribute("aria-valuenow");
    expect(ring).toHaveClass("is-indeterminate");
    expect(container.querySelector(".index-ring-arc")).not.toBeNull();
    expect(container.querySelector(".index-ring-progress")).toBeNull();
    expect(ring.textContent).not.toMatch(/0%/);
    expect(screen.getByText("Preparing to index")).toBeInTheDocument();
    expect(container.querySelector(".index-activity")).toHaveClass("is-active");
  });

  it("drives a real SVG ring from completed/total and never fills it before real 100%", () => {
    const { container, rerender } = renderCard(progress({ total: 1_000, completed: 999, indexed: 999 }));
    let ring = screen.getByRole("progressbar", { name: "File indexing progress" });
    expect(ring).toHaveAttribute("aria-valuenow", "99");
    expect(ring).toHaveAttribute("aria-valuetext", "999 of 1000 files checked");
    let circle = container.querySelector(".index-ring-progress") as SVGCircleElement;
    expect(Number(circle.getAttribute("stroke-dashoffset"))).toBeGreaterThan(0);
    expect(screen.getByText("999 of 1000 files checked")).toBeInTheDocument();

    rerender(
      <IndexProgressCard
        progress={progress({ phase: "complete", total: 1_000, completed: 1_000, indexed: 1_000, elapsedMs: 5_000 })}
        running={false}
        onPause={vi.fn()}
        onCancel={vi.fn()}
        onDismiss={vi.fn()}
      />,
    );
    ring = screen.getByRole("progressbar", { name: "File indexing progress" });
    expect(ring).toHaveAttribute("aria-valuenow", "100");
    expect(ring).toHaveAttribute("aria-valuetext", "1000 of 1000 files checked");
    circle = container.querySelector(".index-ring-progress") as SVGCircleElement;
    expect(Number(circle.getAttribute("stroke-dashoffset"))).toBe(0);
    expect(container.querySelector(".index-card")).toHaveClass("is-success");
    expect(screen.getByText("Index up to date")).toBeInTheDocument();
    expect(screen.getByText("1000 of 1000 files checked")).toBeInTheDocument();
    expect(container.querySelector(".index-activity")).not.toHaveClass("is-active");
  });

  it("stops motion and changes the control to Resume while paused, and removes ETA", () => {
    const onPause = vi.fn();
    const { container } = renderCard(
      progress({
        phase: "paused",
        completed: 4,
        message: "Paused. Documents already indexed stay searchable.",
      }),
      { running: true, onPause },
    );
    const ring = screen.getByRole("progressbar", { name: "File indexing progress" });
    expect(ring).toHaveAttribute("aria-valuenow", "40");
    expect(container.querySelector(".index-activity")).not.toHaveClass("is-active");
    expect(container.querySelector(".index-eta")).toBeNull();
    expect(screen.getByText("Indexing paused")).toBeInTheDocument();
    const resume = screen.getByRole("button", { name: "Resume" });
    fireEvent.click(resume);
    expect(onPause).toHaveBeenCalledWith(false);
  });

  it("shows real partial progress without a success ring for cancelled and error states", () => {
    for (const phase of ["cancelled", "error"] as const) {
      const { container, unmount } = renderCard(
        progress({
          phase,
          total: 10,
          completed: 10,
          indexed: 10,
          message: phase === "error" ? "A worker could not read one document." : "Indexing was cancelled.",
        }),
        { running: false },
      );
      const ring = screen.getByRole("progressbar", { name: "File indexing progress" });
      expect(ring).toHaveAttribute("aria-valuenow", "100");
      expect(ring).not.toHaveClass("is-complete");
      expect(container.querySelector(".index-card")).not.toHaveClass("is-success");
      expect(container.querySelector(".index-activity")).not.toHaveClass("is-active");
      expect(container.querySelector(".index-eta")).toBeNull();
      expect(screen.getByText("10 of 10 files checked")).toBeInTheDocument();
      expect(screen.queryByText("Index up to date")).toBeNull();
      unmount();
    }
  });

  it("offers pause and cancel while running, and dismiss only after it stops", () => {
    const onPause = vi.fn();
    const onCancel = vi.fn();
    const onDismiss = vi.fn();
    const first = renderCard(progress(), { running: true, onPause, onCancel, onDismiss });
    fireEvent.click(screen.getByRole("button", { name: "Pause" }));
    expect(onPause).toHaveBeenCalledWith(true);
    fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
    expect(onCancel).toHaveBeenCalledTimes(1);
    expect(screen.queryByRole("button", { name: "Dismiss index status" })).toBeNull();
    first.unmount();

    renderCard(progress({ phase: "complete", completed: 10, indexed: 10 }), {
      running: false,
      onDismiss,
    });
    fireEvent.click(screen.getByRole("button", { name: "Dismiss index status" }));
    expect(onDismiss).toHaveBeenCalledTimes(1);
  });

  it("announces meaningful phase changes, not every count tick or ETA change", () => {
    const { container, rerender } = renderCard(progress({ total: 10, completed: 2, indexed: 2 }));
    const announcer = container.querySelector(".sr-only[role='status']") as HTMLElement;
    expect(announcer.textContent).toBe("Indexing in progress.");

    rerender(
      <IndexProgressCard
        progress={progress({ total: 10, completed: 3, indexed: 3, elapsedMs: 4_800 })}
        running
        onPause={vi.fn()}
        onCancel={vi.fn()}
        onDismiss={vi.fn()}
      />,
    );
    expect(announcer.textContent).toBe("Indexing in progress.");

    rerender(
      <IndexProgressCard
        progress={progress({ phase: "complete", total: 10, completed: 10, indexed: 10 })}
        running={false}
        onPause={vi.fn()}
        onCancel={vi.fn()}
        onDismiss={vi.fn()}
      />,
    );
    expect(announcer.textContent).toBe("Index up to date. 10 of 10 files checked.");
  });
});
