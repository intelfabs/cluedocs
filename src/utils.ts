import type { DocumentStatus, Format, SearchMode, StageRecord } from "./types";

export const FORMAT_LABEL: Record<Format, string> = {
  pdf: "PDF",
  docx: "DOCX",
  txt: "TXT",
  md: "MD",
};

export const STATUS_LABEL: Record<DocumentStatus, string> = {
  pending: "Waiting to index",
  indexed: "Searchable",
  no_text: "No extractable text",
  encrypted: "Password-protected",
  corrupt: "Damaged or unreadable",
  unsupported: "Unsupported format",
  excluded: "Excluded",
  unavailable: "Unavailable",
  changed: "Changed — refresh",
  missing: "Missing",
};

export const MODE_LABEL: Record<SearchMode, string> = {
  exact: "Exact phrase",
  prefix: "Word family",
};

export function plural(count: number, singular: string, pluralForm?: string): string {
  return `${count} ${count === 1 ? singular : (pluralForm ?? singular + "s")}`;
}

export function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return "0 B";
  if (bytes < 1024) return `${Math.round(bytes)} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(bytes < 10240 ? 1 : 0)} KB`;
  if (bytes < 1024 * 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
  return `${(bytes / (1024 * 1024 * 1024)).toFixed(2)} GB`;
}

export function formatDate(iso: string | null | undefined): string {
  if (!iso) return "—";
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return iso;
  return new Intl.DateTimeFormat(undefined, {
    year: "numeric",
    month: "short",
    day: "numeric",
  }).format(date);
}

export function formatDateTime(iso: string | null | undefined): string {
  if (!iso) return "—";
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return iso;
  return new Intl.DateTimeFormat(undefined, {
    month: "short",
    day: "numeric",
    hour: "2-digit",
    minute: "2-digit",
  }).format(date);
}

export function formatElapsed(ms: number): string {
  const seconds = Math.max(0, Math.round(ms / 1000));
  if (seconds < 60) return `${seconds}s`;
  const minutes = Math.floor(seconds / 60);
  return `${minutes}m ${String(seconds % 60).padStart(2, "0")}s`;
}

export function resultHeadline(result: {
  matchedDocumentCount: number;
  matchedLocationCount: number;
  totalOccurrences: number;
  formatBreakdown: { format: Format; documents: number }[];
}): string {
  const docs = result.matchedDocumentCount;
  const occ = result.totalOccurrences;
  const locs = result.matchedLocationCount;
  const singlePdf =
    result.formatBreakdown.length === 1 && result.formatBreakdown[0].format === "pdf";
  if (singlePdf) {
    return `${plural(docs, "PDF")} · ${plural(occ, "match", "matches")} on ${plural(locs, "page")}`;
  }
  return `${plural(docs, "document")} · ${plural(occ, "match", "matches")} on ${plural(locs, "location")}`;
}

export function modeLabel(mode: SearchMode, matchCase: boolean): string {
  return `${MODE_LABEL[mode]}${matchCase ? " · Match case" : ""}`;
}

export function parentStageIdOf(
  stage: Pick<StageRecord, "parentStageId" | "scopePreviousStageId"> | null | undefined,
): string | null {
  return stage?.parentStageId ?? stage?.scopePreviousStageId ?? null;
}

export function errorMessage(error: unknown): string {
  if (typeof error === "string") return error;
  if (error && typeof error === "object" && "message" in error) {
    return String((error as { message: unknown }).message);
  }
  return "Something unexpected happened. Please try again.";
}

export function fileStem(name: string): string {
  const index = name.lastIndexOf(".");
  return index > 0 ? name.slice(0, index) : name;
}

export function slugify(value: string): string {
  const slug = value
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 40);
  return slug || "search";
}

export function dateStamp(): string {
  const now = new Date();
  return `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, "0")}-${String(
    now.getDate(),
  ).padStart(2, "0")}`;
}

export function highlightedParts(raw: string, ranges: { rawStart: number; rawEnd: number }[]) {
  const valid = ranges
    .filter((range) => range.rawStart < range.rawEnd && range.rawEnd <= raw.length)
    .sort((left, right) => left.rawStart - right.rawStart);
  const merged: { start: number; end: number }[] = [];
  for (const range of valid) {
    const last = merged[merged.length - 1];
    if (last && range.rawStart <= last.end) {
      last.end = Math.max(last.end, range.rawEnd);
    } else {
      merged.push({ start: range.rawStart, end: range.rawEnd });
    }
  }
  const parts: { text: string; marked: boolean }[] = [];
  let cursor = 0;
  for (const range of merged) {
    if (range.start > cursor) parts.push({ text: raw.slice(cursor, range.start), marked: false });
    parts.push({ text: raw.slice(range.start, range.end), marked: true });
    cursor = range.end;
  }
  if (cursor < raw.length) parts.push({ text: raw.slice(cursor), marked: false });
  return parts;
}
