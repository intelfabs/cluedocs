import type { Format } from "./types";
import { FORMAT_LABEL } from "./utils";

/**
 * Presentation-only helpers for result cards. Nothing in this module reads
 * search evidence, calls the backend or persists state.
 */

/** Names longer than this are shown as a compact stem/extension label. */
export const EXTREME_FILE_NAME_LENGTH = 64;

export interface LibraryOwnerLabel {
  id: string;
  label: string;
  /** False when the fallback short id was used because no name was supplied. */
  named: boolean;
}

/** Fixed format tile text: PDF / DOCX / TXT / MD, or FILE when unknown. */
export function formatTileLabel(format: Format | null | undefined): string {
  return format ? FORMAT_LABEL[format] : "FILE";
}

/**
 * Shortens only extreme display names. The compact form keeps a meaningful
 * head, the tail of the stem and the extension; ordinary names are returned
 * unchanged so the full name is rendered as plain text.
 */
export function compactFileName(displayName: string): string {
  if (displayName.length <= EXTREME_FILE_NAME_LENGTH) return displayName;
  const dot = displayName.lastIndexOf(".");
  const hasExtension = dot > 0 && dot < displayName.length - 1;
  const extension = hasExtension ? displayName.slice(dot) : "";
  const stem = hasExtension ? displayName.slice(0, dot) : displayName;
  const keepHead = 24;
  const keepTail = 10;
  if (stem.length <= keepHead + keepTail + 1) return displayName;
  return `${stem.slice(0, keepHead)}…${stem.slice(-keepTail)}${extension}`;
}

export function isExtremeFileName(displayName: string): boolean {
  return compactFileName(displayName) !== displayName;
}

/**
 * Quieter folder path for a document row. Returns the folder portion of the
 * relative path without the file name, or an empty label when the document
 * sits at the root or has no path to show.
 */
export function folderPathLabel(relativePath: string | null | undefined, displayName: string): string {
  const relative = (relativePath ?? "").trim();
  if (!relative || relative === displayName) return "";
  for (const separator of ["/", "\\"]) {
    const suffix = `${separator}${displayName}`;
    if (relative.endsWith(suffix)) return relative.slice(0, -suffix.length);
  }
  return relative;
}

/** Fallback owner label when no library name was supplied. */
export function shortLibraryId(libraryId: string): string {
  const trimmed = libraryId.trim();
  if (trimmed.length <= 12) return trimmed;
  return `${trimmed.slice(0, 8)}…`;
}

/**
 * Combined-scope owner labels in their original owner order, de-duplicated by
 * library id. Uses the supplied library names when available, otherwise a
 * short id so a badge is still meaningful without the names map.
 */
export function libraryOwnerLabels(
  ownerLibraryIds: readonly string[] | null | undefined,
  libraryNames?: Readonly<Record<string, string>> | null,
): LibraryOwnerLabel[] {
  if (!ownerLibraryIds || ownerLibraryIds.length === 0) return [];
  const seen = new Set<string>();
  const labels: LibraryOwnerLabel[] = [];
  for (const id of ownerLibraryIds) {
    if (seen.has(id)) continue;
    seen.add(id);
    const named = libraryNames?.[id]?.trim() ?? "";
    labels.push({ id, label: named || shortLibraryId(id), named: named.length > 0 });
  }
  return labels;
}
