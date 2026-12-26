import { useEffect, useRef } from "react";
import { ChevronRight, Search } from "lucide-react";
import type { StageRecord } from "../types";

interface TrailProps {
  stages: StageRecord[];
  allCount: number;
  activeIndex: number;
  onSelect: (index: number) => void;
  onSelectRoot: () => void;
  disabled?: boolean;
}

export function Trail({
  stages,
  allCount,
  activeIndex,
  onSelect,
  onSelectRoot,
  disabled = false,
}: TrailProps) {
  const navRef = useRef<HTMLElement>(null);
  useEffect(() => {
    const nav = navRef.current;
    if (!nav) return;
    const ensureActiveVisible = () => {
      const active = nav.querySelector<HTMLElement>('[aria-current="step"]');
      if (!active) return;
      const navRect = nav.getBoundingClientRect();
      const activeRect = active.getBoundingClientRect();
      const margin = 10;
      if (activeRect.right > navRect.right - 4) {
        nav.scrollLeft += activeRect.right - navRect.right + margin;
      } else if (activeRect.left < navRect.left + 4) {
        nav.scrollLeft -= navRect.left - activeRect.left + margin;
      }
    };
    const frame = window.requestAnimationFrame(ensureActiveVisible);
    const observer = new ResizeObserver(ensureActiveVisible);
    observer.observe(nav);
    return () => {
      window.cancelAnimationFrame(frame);
      observer.disconnect();
    };
  }, [activeIndex, stages.length]);

  return (
    <nav className="trail" aria-label="Investigation trail" ref={navRef}>
      <button
        className={`trail-root ${activeIndex === -1 ? "is-active" : ""}`}
        onClick={onSelectRoot}
        aria-current={activeIndex === -1 ? "step" : undefined}
        title="Starting set: all searchable documents in this library"
        disabled={disabled}
      >
        <span className="trail-root-label">All</span>
        <span className="trail-count">{allCount}</span>
      </button>
      {stages.map((stage, index) => {
        const active = index === activeIndex;
        return (
          <span className="trail-step-wrap" key={stage.id}>
            <ChevronRight size={16} className="trail-chevron" aria-hidden="true" />
            <button
              className={`trail-step ${active ? "is-active" : ""}`}
              onClick={() => onSelect(index)}
              aria-current={active ? "step" : undefined}
              title={`${stage.query} · ${stage.mode === "exact" ? "Exact phrase" : "Word family"}${
                stage.matchCase ? " · Match case" : ""
              }`}
              disabled={disabled}
            >
              <Search size={13} className="trail-query-icon" aria-hidden="true" />
              <span className="trail-query">{stage.query}</span>
              <span className="trail-count">
                {stage.matchedDocumentCount}
                <span className="trail-count-unit">
                  {stage.matchedDocumentCount === 1 ? " doc" : " docs"}
                </span>
              </span>
            </button>
          </span>
        );
      })}
    </nav>
  );
}
