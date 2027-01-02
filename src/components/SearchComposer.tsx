import {
  useEffect,
  useId,
  useLayoutEffect,
  useRef,
  useState,
} from "react";
import type { CSSProperties, RefObject } from "react";
import { createPortal } from "react-dom";
import {
  ChevronDown,
  CornerDownLeft,
  Crosshair,
  Info,
  LoaderCircle,
  Search,
  X,
} from "lucide-react";
import type { SearchMode } from "../types";
import { MODE_LABEL, plural } from "../utils";

export type SearchComposerScope =
  | { kind: "global"; searchable: number; ownerLabel?: string }
  | { kind: "documents"; count: number; query: string; searchable: number; ownerLabel?: string }
  | { kind: "editing"; count: number; ownerLabel?: string };

interface SearchComposerProps {
  query: string;
  onQueryChange: (value: string) => void;
  mode: SearchMode;
  onModeChange: (mode: SearchMode) => void;
  matchCase: boolean;
  onMatchCaseChange: (value: boolean) => void;
  onSubmit: () => void;
  onGlobalSubmit?: () => void;
  /** Overrides the popover's global action label (for example "Search All libraries"). */
  globalActionLabel?: string;
  primaryLabel: string;
  scope: SearchComposerScope;
  onCancelEdit?: () => void;
  disabled?: boolean;
  disabledMessage?: string;
  busy?: boolean;
  inputRef: RefObject<HTMLInputElement>;
}

type OpenMenu = "scope" | "mode" | null;

const POPOVER_MARGIN = 8;
const POPOVER_GAP = 8;
const SCOPE_MENU_WIDTH = 350;
const MODE_MENU_WIDTH = 378;

export function SearchComposer({
  query,
  onQueryChange,
  mode,
  onModeChange,
  matchCase,
  onMatchCaseChange,
  onSubmit,
  onGlobalSubmit,
  globalActionLabel,
  primaryLabel,
  scope,
  onCancelEdit,
  disabled = false,
  disabledMessage,
  busy = false,
  inputRef,
}: SearchComposerProps) {
  const editing = scope.kind === "editing";
  const trimmed = query.trim();
  const rawPrefix = trimmed.replace(/\*+$/, "");
  const prefixOkay = rawPrefix.length > 0 && /^[\p{L}\p{N}_]+$/u.test(rawPrefix);
  const prefixExample = prefixOkay ? rawPrefix : "invit";
  const globalActionDisabled = disabled || busy || trimmed.length === 0;
  const primaryDisabled =
    globalActionDisabled || (scope.kind === "documents" && scope.count === 0);

  const [openMenu, setOpenMenu] = useState<OpenMenu>(null);
  const [inputFocused, setInputFocused] = useState(false);
  const [popoverStyle, setPopoverStyle] = useState<CSSProperties>({
    visibility: "hidden",
  });
  const scopeTriggerRef = useRef<HTMLButtonElement>(null);
  const modeTriggerRef = useRef<HTMLButtonElement>(null);
  const scopePopoverRef = useRef<HTMLDivElement>(null);
  const modePopoverRef = useRef<HTMLDivElement>(null);

  const baseId = useId();
  const scopeMenuId = `${baseId}-scope-menu`;
  const modeMenuId = `${baseId}-mode-menu`;
  const modeCaptionId = `${baseId}-mode-caption`;
  const exactTitleId = `${baseId}-exact-title`;
  const exactDescId = `${baseId}-exact-desc`;
  const prefixTitleId = `${baseId}-prefix-title`;
  const prefixDescId = `${baseId}-prefix-desc`;
  const caseTitleId = `${baseId}-case-title`;
  const caseDescId = `${baseId}-case-desc`;
  const editNoteId = `${baseId}-edit-note`;
  const disabledNoteId = `${baseId}-disabled-note`;
  const radioName = `${baseId}-search-mode`;

  const scopeKey =
    scope.kind === "documents"
      ? `documents:${scope.count}:${scope.query}:${scope.ownerLabel ?? ""}`
      : scope.kind === "editing"
        ? `editing:${scope.count}:${scope.ownerLabel ?? ""}`
        : `global:${scope.searchable}:${scope.ownerLabel ?? ""}`;

  useEffect(() => {
    if (disabled) setOpenMenu(null);
  }, [disabled]);

  // A scope change makes an open scope popover stale; close it rather than
  // leaving an action for a result set that is no longer selected.
  useEffect(() => {
    setOpenMenu(null);
  }, [scopeKey]);

  useLayoutEffect(() => {
    if (!openMenu) return;
    const isScope = openMenu === "scope";
    const trigger = isScope ? scopeTriggerRef.current : modeTriggerRef.current;
    const popover = isScope ? scopePopoverRef.current : modePopoverRef.current;
    if (!trigger || !popover) return;

    const positionPopover = () => {
      const anchor = trigger.getBoundingClientRect();
      const bar = trigger.closest<HTMLElement>(".composer-bar");
      const barRect = bar?.getBoundingClientRect() ?? anchor;
      const viewportWidth =
        window.innerWidth || document.documentElement.clientWidth || 0;
      const viewportHeight =
        window.innerHeight || document.documentElement.clientHeight || 0;
      const width =
        popover.offsetWidth || (isScope ? SCOPE_MENU_WIDTH : MODE_MENU_WIDTH);
      const height = popover.offsetHeight;

      const maxLeft = Math.max(
        POPOVER_MARGIN,
        viewportWidth - width - POPOVER_MARGIN,
      );
      const desiredLeft = isScope ? anchor.left : anchor.right - width;
      const left = Math.min(Math.max(desiredLeft, POPOVER_MARGIN), maxLeft);

      let top = barRect.bottom + POPOVER_GAP;
      if (height > 0 && top + height > viewportHeight - POPOVER_MARGIN) {
        const above = barRect.top - POPOVER_GAP - height;
        top =
          above >= POPOVER_MARGIN
            ? above
            : Math.max(POPOVER_MARGIN, viewportHeight - height - POPOVER_MARGIN);
      }
      top = Math.min(
        Math.max(top, POPOVER_MARGIN),
        Math.max(POPOVER_MARGIN, viewportHeight - height - POPOVER_MARGIN),
      );

      setPopoverStyle((previous) => {
        if (
          previous.top === top &&
          previous.left === left &&
          previous.visibility === "visible"
        ) {
          return previous;
        }
        return { top, left, visibility: "visible" };
      });
    };

    positionPopover();
    window.addEventListener("resize", positionPopover);
    window.addEventListener("scroll", positionPopover, true);
    let observer: ResizeObserver | null = null;
    if (typeof ResizeObserver !== "undefined") {
      observer = new ResizeObserver(positionPopover);
      observer.observe(trigger);
      observer.observe(popover);
    }
    return () => {
      window.removeEventListener("resize", positionPopover);
      window.removeEventListener("scroll", positionPopover, true);
      observer?.disconnect();
    };
  }, [openMenu]);

  useEffect(() => {
    if (!openMenu) return;
    const isScope = openMenu === "scope";
    const trigger = isScope ? scopeTriggerRef.current : modeTriggerRef.current;
    const popover = isScope ? scopePopoverRef.current : modePopoverRef.current;

    const handlePointerDown = (event: PointerEvent) => {
      const target = event.target;
      if (!(target instanceof Node)) return;
      if (popover?.contains(target) || trigger?.contains(target)) return;
      setOpenMenu(null);
    };
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key !== "Escape") return;
      event.preventDefault();
      event.stopPropagation();
      setOpenMenu(null);
      trigger?.focus();
    };

    document.addEventListener("pointerdown", handlePointerDown, true);
    document.addEventListener("keydown", handleKeyDown);
    return () => {
      document.removeEventListener("pointerdown", handlePointerDown, true);
      document.removeEventListener("keydown", handleKeyDown);
    };
  }, [openMenu]);

  const toggleMenu = (menu: Exclude<OpenMenu, null>) => {
    if (disabled) return;
    setPopoverStyle({ visibility: "hidden" });
    setOpenMenu((current) => (current === menu ? null : menu));
  };

  const keepCurrentScope = () => {
    setOpenMenu(null);
    scopeTriggerRef.current?.focus();
  };

  const searchEntireLibrary = () => {
    if (globalActionDisabled || !onGlobalSubmit) return;
    setOpenMenu(null);
    onGlobalSubmit();
  };

  const clearQuery = () => {
    onQueryChange("");
    inputRef.current?.focus();
  };

  const submitIfAllowed = () => {
    if (!primaryDisabled) onSubmit();
  };

  const describedBy = [
    editing ? editNoteId : null,
    disabled && disabledMessage ? disabledNoteId : null,
  ]
    .filter(Boolean)
    .join(" ");

  const staticScopeLabel =
    scope.kind === "editing"
      ? `Same scope · ${plural(scope.count, "document")}${
          scope.ownerLabel ? ` · ${scope.ownerLabel}` : ""
        }`
      : scope.kind === "global"
        ? `All ${plural(scope.searchable, "document")}${
            scope.ownerLabel ? ` · ${scope.ownerLabel}` : ""
          }`
        : "";
  const insideLabel =
    scope.kind === "documents"
      ? `Inside ${plural(scope.count, "document")}`
      : "";

  return (
    <form
      className={`composer${editing ? " is-editing" : ""}${
        inputFocused ? " is-input-focused" : ""
      }`}
      onSubmit={(event) => {
        event.preventDefault();
        submitIfAllowed();
      }}
      aria-label="Search documents"
      aria-busy={busy || undefined}
    >
      <div className="composer-bar">
        {scope.kind === "documents" ? (
          <button
            ref={scopeTriggerRef}
            type="button"
            className={`composer-scope-chip composer-scope-trigger${
              openMenu === "scope" ? " is-open" : ""
            }`}
            aria-haspopup="dialog"
            aria-expanded={openMenu === "scope"}
            aria-controls={openMenu === "scope" ? scopeMenuId : undefined}
            title="Change search scope"
            disabled={disabled}
            onClick={() => toggleMenu("scope")}
          >
            <Crosshair
              size={14}
              strokeWidth={1.9}
              className="composer-scope-icon"
              aria-hidden="true"
            />
            <span className="composer-chip-label">{insideLabel}</span>
            <ChevronDown
              size={13}
              strokeWidth={2}
              className="composer-chevron"
              aria-hidden="true"
            />
          </button>
        ) : (
          <span className="composer-scope-chip is-static" title={staticScopeLabel}>
            <Crosshair
              size={14}
              strokeWidth={1.9}
              className="composer-scope-icon"
              aria-hidden="true"
            />
            <span className="composer-chip-label">{staticScopeLabel}</span>
          </span>
        )}

        <div className="composer-input-wrap">
          <Search
            size={16}
            strokeWidth={1.9}
            className="composer-search-icon"
            aria-hidden="true"
          />
          <label className="sr-only" htmlFor="query-input">
            Search query
          </label>
          <input
            id="query-input"
            ref={inputRef}
            className="composer-input"
            type="text"
            value={query}
            onChange={(event) => onQueryChange(event.target.value)}
            onFocus={() => setInputFocused(true)}
            onBlur={() => setInputFocused(false)}
            onKeyDown={(event) => {
              if (event.key !== "Enter" || event.nativeEvent.isComposing) return;
              event.preventDefault();
              submitIfAllowed();
            }}
            placeholder={
              mode === "exact"
                ? "Type a word or phrase"
                : "Type a word or word start"
            }
            autoComplete="off"
            autoCapitalize="off"
            spellCheck={false}
            disabled={disabled}
            aria-describedby={describedBy || undefined}
          />
          {query.length > 0 && (
            <button
              type="button"
              className="composer-clear"
              aria-label="Clear search query"
              title="Clear search query"
              disabled={disabled}
              onClick={clearQuery}
            >
              <X size={15} strokeWidth={2} aria-hidden="true" />
            </button>
          )}
        </div>

        <span className="composer-divider" aria-hidden="true" />

        <button
          ref={modeTriggerRef}
          type="button"
          className={`composer-mode-trigger${openMenu === "mode" ? " is-open" : ""}`}
          aria-haspopup="dialog"
          aria-expanded={openMenu === "mode"}
          aria-controls={openMenu === "mode" ? modeMenuId : undefined}
          title={
            matchCase
              ? "Search mode and options · Match case on"
              : "Search mode and options"
          }
          disabled={disabled}
          onClick={() => toggleMenu("mode")}
        >
          <span>{MODE_LABEL[mode]}</span>
          {matchCase && (
            <>
              <span className="composer-aa" aria-hidden="true">
                Aa
              </span>
              <span className="sr-only">, match case on</span>
            </>
          )}
          <ChevronDown
            size={13}
            strokeWidth={2}
            className="composer-chevron"
            aria-hidden="true"
          />
        </button>

        <button
          className={`search-submit composer-submit${busy ? " is-busy" : ""}`}
          type="submit"
          disabled={primaryDisabled}
          aria-label={primaryLabel}
          title={primaryLabel}
        >
          {busy ? (
            <LoaderCircle size={17} className="spin" aria-hidden="true" />
          ) : (
            <CornerDownLeft size={17} strokeWidth={2.1} aria-hidden="true" />
          )}
        </button>
        <span className="sr-only" role="status" aria-live="polite">
          {busy ? "Searching…" : ""}
        </span>
      </div>

      {(editing || (disabled && disabledMessage)) && (
        <div className="composer-underbar">
          {editing && (
            <div className="composer-edit-note">
              <Info
                size={13}
                strokeWidth={2}
                className="composer-note-icon"
                aria-hidden="true"
              />
              <span className="composer-note-text" id={editNoteId}>
                Recomputes this search and its descendants. Other branches stay
                untouched, and Undo restores the previous results.
              </span>
              {onCancelEdit && (
                <button
                  type="button"
                  className="button button-quiet button-small composer-cancel-edit"
                  onClick={onCancelEdit}
                  disabled={busy}
                >
                  Cancel edit
                </button>
              )}
            </div>
          )}
          {disabled && disabledMessage && (
            <p className="composer-disabled-message" id={disabledNoteId}>
              {disabledMessage}
            </p>
          )}
        </div>
      )}

      {openMenu === "scope" &&
        scope.kind === "documents" &&
        createPortal(
          <div
            ref={scopePopoverRef}
            id={scopeMenuId}
            role="dialog"
            aria-label="Search scope"
            className="composer-popover composer-scope-menu"
            style={popoverStyle}
          >
            <button
              type="button"
              className="composer-scope-option is-selected"
              aria-current="true"
              onClick={keepCurrentScope}
            >
              <span className="composer-radio-indicator" aria-hidden="true" />
              <span className="composer-option-copy">
                <strong className="composer-option-title">{insideLabel}</strong>
                <small className="composer-option-desc">
                  Matched by “{scope.query}”
                </small>
              </span>
            </button>
            {onGlobalSubmit && (
              <button
                type="button"
                className="composer-scope-option"
                onClick={searchEntireLibrary}
                disabled={globalActionDisabled}
              >
                <span className="composer-action-icon" aria-hidden="true">
                  <Search size={15} strokeWidth={1.9} />
                </span>
                <span className="composer-option-copy">
                  <strong className="composer-option-title">
                    {globalActionLabel ?? "Search entire library"}
                  </strong>
                  <small className="composer-option-desc">
                    All {plural(scope.searchable, "searchable document")}
                    {scope.ownerLabel ? ` in ${scope.ownerLabel}` : ""}
                  </small>
                </span>
              </button>
            )}
          </div>,
          document.body,
        )}

      {openMenu === "mode" &&
        createPortal(
          <div
            ref={modePopoverRef}
            id={modeMenuId}
            role="dialog"
            aria-label="Search mode and options"
            className="composer-popover composer-mode-menu"
            style={popoverStyle}
          >
            <span className="composer-popover-caption" id={modeCaptionId}>
              Search mode
            </span>
            <div
              className="composer-mode-options"
              role="radiogroup"
              aria-labelledby={modeCaptionId}
            >
              <label
                className={`composer-mode-option${
                  mode === "exact" ? " is-selected" : ""
                }`}
              >
                <input
                  type="radio"
                  name={radioName}
                  value="exact"
                  checked={mode === "exact"}
                  onChange={() => onModeChange("exact")}
                  disabled={disabled}
                  aria-labelledby={exactTitleId}
                  aria-describedby={exactDescId}
                />
                <span className="composer-option-copy">
                  <strong className="composer-option-title" id={exactTitleId}>
                    Exact phrase
                  </strong>
                  <small className="composer-option-desc" id={exactDescId}>
                    <strong>Whole words, in order.</strong> Ignores letter case
                    and whitespace differences, but not plurals, word endings, or
                    hyphens.
                  </small>
                </span>
              </label>
              <label
                className={`composer-mode-option${
                  mode === "prefix" ? " is-selected" : ""
                }`}
              >
                <input
                  type="radio"
                  name={radioName}
                  value="prefix"
                  checked={mode === "prefix"}
                  onChange={() => onModeChange("prefix")}
                  disabled={disabled}
                  aria-labelledby={prefixTitleId}
                  aria-describedby={prefixDescId}
                />
                <span className="composer-option-copy">
                  <strong className="composer-option-title" id={prefixTitleId}>
                    Word family
                  </strong>
                  <small className="composer-option-desc" id={prefixDescId}>
                    <strong>
                      Matches words starting with <code>{prefixExample}</code>
                    </strong>{" "}
                    — for example{" "}
                    {["invite", "invited", "inviting", "invitation"].map(
                      (example, index) => (
                        <span key={example}>
                          {index > 0 && ", "}
                          <code>{example}</code>
                        </span>
                      ),
                    )}
                    . This is prefix matching, not AI or semantic search.
                  </small>
                </span>
              </label>
            </div>
            <div className="composer-popover-divider" aria-hidden="true" />
            <label className="composer-case-row">
              <input
                type="checkbox"
                checked={matchCase}
                onChange={(event) => onMatchCaseChange(event.target.checked)}
                disabled={disabled}
                aria-labelledby={caseTitleId}
                aria-describedby={caseDescId}
              />
              <span className="composer-option-copy">
                <strong className="composer-option-title" id={caseTitleId}>
                  Match case
                </strong>
                <small className="composer-option-desc" id={caseDescId}>
                  Distinguish uppercase from lowercase.
                </small>
              </span>
            </label>
          </div>,
          document.body,
        )}
    </form>
  );
}
