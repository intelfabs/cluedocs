/**
 * Shared, pure helpers for the source destination flow.
 *
 * The draft destination is always bound to a library id (never a label), so
 * renaming a library never retargets a pending draft and same-named libraries
 * stay distinguishable. Nothing here calls the backend.
 */
import type {
  AddSourcesResponse,
  LibrarySummary,
  PathPreview,
  PreviewSourcesResponse,
} from "./types";
import { fileStem, plural } from "./utils";

/** Entry context of the source flow. */
export type AddScopeKind = "library" | "new-library" | "all-libraries";

/** The destination the draft is bound to. `create` sends libraryId: null. */
export type AddDestination = { kind: "existing"; libraryId: string } | { kind: "create" };

export const MAX_LIBRARY_NAME_LENGTH = 120;

export function shortLibraryId(id: string): string {
  return id.slice(0, 8);
}

/**
 * Labels for libraries referenced by id. Unique names are used as-is; a name
 * shared by more than one library gains its searchable document count and a
 * short id so the options stay distinguishable.
 */
export function libraryDisplayLabels(libraries: LibrarySummary[]): Map<string, string> {
  const nameCounts = new Map<string, number>();
  for (const library of libraries) {
    nameCounts.set(library.name, (nameCounts.get(library.name) ?? 0) + 1);
  }
  const labels = new Map<string, string>();
  for (const library of libraries) {
    const duplicated = (nameCounts.get(library.name) ?? 0) > 1;
    labels.set(
      library.id,
      duplicated
        ? `${library.name} — ${plural(library.coverage.searchable, "searchable document")} · ${shortLibraryId(library.id)}`
        : library.name,
    );
  }
  return labels;
}

/** Resolve a label by library id, falling back to a stable short-id reference. */
export function libraryLabelForId(
  libraries: LibrarySummary[],
  libraryId: string,
  labels: Map<string, string> = libraryDisplayLabels(libraries),
): string {
  return labels.get(libraryId) ?? `Library ${shortLibraryId(libraryId)}`;
}

function baseName(path: string): string {
  const parts = path.split(/[\\/]/).filter(Boolean);
  return parts.length > 0 ? parts[parts.length - 1] : path;
}

/**
 * Proposed new-library name: the first valid chosen folder's display name,
 * otherwise the first valid file's stem. Empty when nothing valid is chosen.
 */
export function deriveProposedName(items: PathPreview[]): string {
  const valid = items.filter((item) => !item.error);
  const folder = valid.find((item) => item.kind === "folder");
  if (folder) {
    const name = (folder.displayName ?? baseName(folder.resolvedPath ?? folder.input)).trim();
    if (name) return name;
  }
  const file = valid.find((item) => item.kind === "file");
  if (file) {
    return fileStem(file.displayName ?? baseName(file.resolvedPath ?? file.input)).trim();
  }
  return "";
}

/** Validate the trimmed library name against the backend's display-name rules. */
export function validateLibraryName(raw: string): string | null {
  const trimmed = raw.trim();
  if (!trimmed) return "Enter a library name.";
  if (Array.from(trimmed).length > MAX_LIBRARY_NAME_LENGTH) {
    return `Library name must be ${MAX_LIBRARY_NAME_LENGTH} characters or fewer.`;
  }
  return null;
}

/** Preview request identity: paths, subfolder setting and bound destination. */
export function previewRequestKey(
  paths: string[],
  includeSubfolders: boolean,
  destination: AddDestination | null,
): string {
  return JSON.stringify([
    paths,
    includeSubfolders,
    destination === null
      ? "none"
      : destination.kind === "existing"
        ? `existing:${destination.libraryId}`
        : "create",
  ]);
}

/**
 * Material preview signature used to revalidate before commit. Any change to
 * what would be added (sources, discovered/new/existing documents, overlaps or
 * skipped inputs) changes the signature and requires a second confirmation.
 */
export function previewSignature(preview: PreviewSourcesResponse | null): string {
  if (!preview) return "";
  const overlaps = preview.overlaps
    .map(
      (overlap) =>
        `${overlap.libraryId}\u001f${overlap.documentId}\u001f${overlap.resolvedPath}\u001f${overlap.status}`,
    )
    .sort();
  const skipped = preview.skipped.map((skip) => `${skip.input}\u001f${skip.reason}`).sort();
  return JSON.stringify({
    addable: preview.addableCount,
    newDocuments: preview.newDocumentCount,
    existingDocuments: preview.existingDocumentCount,
    overlapDocuments: preview.overlapDocumentCount,
    overlaps,
    skipped,
  });
}

/** Outcome passed alongside the backend result when sources are committed. */
export interface AddCommitOutcome {
  created: boolean;
  libraryId: string;
  libraryName: string;
}

export function commitOutcome(result: AddSourcesResponse, created: boolean): AddCommitOutcome {
  return { created, libraryId: result.library.id, libraryName: result.library.name };
}

/** Human summary of what is about to be added, shared by button and preview. */
export function destinationActionLabel(input: {
  destination: AddDestination | null;
  firstRun: boolean;
  destinationLabel: string | null;
  libraryName: string;
  addableCount: number | null;
}): string {
  const { destination, firstRun, destinationLabel, addableCount } = input;
  const libraryName = input.libraryName.trim();
  if (!destination) return "Add sources";
  if (destination.kind === "existing") {
    const label = destinationLabel ?? "library";
    return addableCount === null
      ? `Add sources to ${label}`
      : `Add ${plural(addableCount, "source")} to ${label}`;
  }
  if (firstRun) {
    return addableCount === null
      ? "Create first library"
      : `Create first library with ${plural(addableCount, "source")}`;
  }
  if (!libraryName) return "Create library";
  return addableCount === null
    ? `Create library ${libraryName}`
    : `Create library ${libraryName} with ${plural(addableCount, "source")}`;
}
