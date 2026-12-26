import type { RefObject } from "react";
import {
  CaseSensitive,
  Crosshair,
  LoaderCircle,
  Search,
  TextQuote,
  WholeWord,
  X,
} from "lucide-react";
import type { SearchMode } from "../types";

interface SearchComposerProps {
  query: string;
  onQueryChange: (value: string) => void;
  mode: SearchMode;
  onModeChange: (mode: SearchMode) => void;
  matchCase: boolean;
  onMatchCaseChange: (value: boolean) => void;
  onSubmit: () => void;
  onGlobalSubmit?: () => void;
  primaryLabel: string;
  scopeEyebrow: string;
  scopeTitle: string;
  scopeDetail?: string;
  editing?: boolean;
  onCancelEdit?: () => void;
  disabled?: boolean;
  disabledMessage?: string;
  busy?: boolean;
  inputRef: RefObject<HTMLInputElement>;
}

export function SearchComposer({
  query,
  onQueryChange,
  mode,
  onModeChange,
  matchCase,
  onMatchCaseChange,
  onSubmit,
  onGlobalSubmit,
  primaryLabel,
  scopeEyebrow,
  scopeTitle,
  scopeDetail,
  editing = false,
  onCancelEdit,
  disabled = false,
  disabledMessage,
  busy = false,
  inputRef,
}: SearchComposerProps) {
  const trimmed = query.trim();
  const rawPrefix = trimmed.replace(/\*+$/, "");
  const prefixOkay = rawPrefix.length > 0 && /^[\p{L}\p{N}_]+$/u.test(rawPrefix);
  const prefixExample = prefixOkay ? rawPrefix : "invit";
  const primaryDisabled = disabled || busy || trimmed.length === 0;
  const secondaryDisabled = disabled || busy || trimmed.length === 0;

  return (
    <form
      className={`composer ${editing ? "is-editing" : ""} ${disabled ? "is-disabled" : ""}`}
      onSubmit={(event) => {
        event.preventDefault();
        if (!primaryDisabled) onSubmit();
      }}
      aria-label="Search documents"
    >
      <div className="composer-scope">
        <span className="scope-icon" aria-hidden="true">
          <Crosshair size={17} />
        </span>
        <div className="scope-copy">
          <span className="eyebrow">{scopeEyebrow}</span>
          <strong>{scopeTitle}</strong>
          {scopeDetail && <span className="scope-detail">{scopeDetail}</span>}
        </div>
      </div>

      <div className="composer-input-row">
        <div className="composer-input-wrap">
          <Search size={21} className="composer-search-icon" aria-hidden="true" />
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
            placeholder={
              mode === "exact"
                ? "Type an exact phrase, e.g. social media post"
                : "Type a word or prefix, e.g. invit or invit*"
            }
            autoComplete="off"
            autoCapitalize="off"
            spellCheck={false}
            disabled={disabled}
            aria-describedby="composer-helper"
          />
          {query.length > 0 && !disabled && (
            <button
              type="button"
              className="composer-clear"
              aria-label="Clear search query"
              onClick={() => onQueryChange("")}
            >
              <X size={16} />
            </button>
          )}
          {query.length === 0 && (
            <kbd className="composer-kbd" title="Focus the search box">
              Ctrl K
            </kbd>
          )}
        </div>
        <button className="button button-primary search-submit" type="submit" disabled={primaryDisabled}>
          {busy ? <LoaderCircle size={17} className="spin" /> : <Search size={17} />}
          {busy ? "Searching…" : primaryLabel}
        </button>
      </div>

      <div className="composer-options-row">
        <div className="composer-options">
          <div className="mode-switch" role="radiogroup" aria-label="Search mode">
            <button
              type="button"
              role="radio"
              aria-checked={mode === "exact"}
              className={`mode-option ${mode === "exact" ? "is-active" : ""}`}
              onClick={() => onModeChange("exact")}
              disabled={disabled}
            >
              <TextQuote size={16} aria-hidden="true" /> Exact phrase
            </button>
            <button
              type="button"
              role="radio"
              aria-checked={mode === "prefix"}
              className={`mode-option ${mode === "prefix" ? "is-active" : ""}`}
              onClick={() => onModeChange("prefix")}
              disabled={disabled}
            >
              <WholeWord size={16} aria-hidden="true" /> Word family
            </button>
          </div>
          <label className="checkbox-inline match-case">
            <input
              type="checkbox"
              checked={matchCase}
              onChange={(event) => onMatchCaseChange(event.target.checked)}
              disabled={disabled}
            />
            <CaseSensitive size={16} aria-hidden="true" />
            <span>Match case</span>
          </label>
        </div>
        <div
          className="composer-helper"
          id="composer-helper"
          title={
            mode === "exact"
              ? "Exact phrase: whole words, in order. Ignores letter case and whitespace differences, but not plurals, word endings, or hyphens."
              : "Word family matches words starting with your prefix — for example invite, invited, inviting, invitation. Prefix matching, not AI or semantic search."
          }
        >
          {mode === "exact" ? (
            <p>
              <strong>Whole words, in order.</strong> Ignores letter case and whitespace
              differences, but not plurals, word endings, or hyphens.
            </p>
          ) : (
            <p>
              <strong>
                Matches words starting with <code>{prefixExample}</code>
              </strong>{" "}
              — for example{" "}
              {["invite", "invited", "inviting", "invitation"].map((example, index) => (
                <span key={example}>
                  {index > 0 && ", "}
                  <code>{example}</code>
                </span>
              ))}
              . This is prefix matching, not AI or semantic search.
            </p>
          )}
          {disabled && disabledMessage && (
            <p className="composer-disabled-message">{disabledMessage}</p>
          )}
        </div>
        {!editing && onGlobalSubmit && (
          <button
            type="button"
            className="composer-scope-button"
            onClick={onGlobalSubmit}
            disabled={secondaryDisabled}
          >
            Search entire library
          </button>
        )}
        {editing && onCancelEdit && (
          <button
            type="button"
            className="button button-quiet button-small"
            onClick={onCancelEdit}
            disabled={busy}
          >
            Cancel edit
          </button>
        )}
      </div>
    </form>
  );
}
