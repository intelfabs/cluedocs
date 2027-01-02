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

/** Delay between a selection change and its preview request. */
export const PREVIEW_DEBOUNCE_MS = 280;

/** A wait at or beyond this shows elapsed time and the long-wait hint. */
export const LONG_WAIT_MS = 2000;

/** Extensions previewed as documents (mirrors cluedocs-core Format). */
const DOCUMENT_EXTENSION = /\.(pdf|docx|txt|md|markdown)$/i;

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

/**
 * Dialog heading copy for the two access points (Decision 3). "+ New library"
 * opens a dialog titled "New library"; both "+ Add files or folders" entry
 * points title it "Add files or folders" and name their context in the eyebrow.
 * `scopeKind="new-library"` always starts with "Create a new library" selected.
 */
export function sourceDialogCopy(input: {
  scopeKind: AddScopeKind;
  libraries: LibrarySummary[];
  currentLibraryId?: string | null;
}): { title: string; eyebrow: string; intro: string } {
  const { scopeKind, libraries } = input;
  if (scopeKind === "new-library") {
    return {
      title: "New library",
      eyebrow: "Create a library",
      intro: "Create a new library for these files or folders.",
    };
  }
  if (libraries.length === 0) {
    return {
      title: "Add files or folders",
      eyebrow: "Your first library",
      intro: "Add files or folders to your first library.",
    };
  }
  if (scopeKind === "all-libraries") {
    return {
      title: "Add files or folders",
      eyebrow: "All libraries",
      intro: "Choose the library for these files or folders. No destination is preselected.",
    };
  }
  const current = libraries.find((library) => library.id === input.currentLibraryId);
  if (!current) {
    return {
      title: "Add files or folders",
      eyebrow: "Choose a library",
      intro: "Choose the library for these files or folders. No destination is preselected.",
    };
  }
  const label = libraryDisplayLabels(libraries).get(current.id) ?? current.name;
  return {
    title: "Add files or folders",
    eyebrow: label,
    intro: `Add files or folders to “${label}” by default. You can still choose “Create a new library”.`,
  };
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

/**
 * Committed summary handed to hosts as soon as `add_sources` resolves. It is
 * derived only from the backend result (never from preview state), so a host
 * can show the committed library row by ID before any refresh or indexing.
 */
export interface AddCommitSummary {
  /** True only when this commit created the destination library. */
  created: boolean;
  libraryId: string;
  libraryName: string;
  /** False when the commit needs no indexing; the row still exists. */
  needsIndexing: boolean;
  /** Sources the backend actually registered in this commit. */
  addedSourceCount: number;
  /** Documents the commit discovered as new for the destination. */
  addedDocumentCount: number;
  skippedCount: number;
  includeSubfolders: boolean;
}

export function addCommitSummary(
  result: AddSourcesResponse,
  includeSubfolders: boolean,
  created: boolean,
): AddCommitSummary {
  return {
    created,
    libraryId: result.library.id,
    libraryName: result.library.name,
    needsIndexing: result.needsIndexing,
    addedSourceCount: result.addedSources.length,
    addedDocumentCount: result.totalAddedDocuments,
    skippedCount: result.skipped.length,
    includeSubfolders,
  };
}

/**
 * What the selected paths look like, for feedback copy only (never routing).
 * A folder picked natively is known to be a folder even when its name ends in
 * a document extension (for example `C:\Archive.pdf`).
 */
export function selectionKind(
  paths: string[],
  knownKind?: "file" | "folder" | null,
): "file" | "folder" | "mixed" {
  if (knownKind && paths.some((path) => path.trim())) return knownKind;
  let files = 0;
  let folders = 0;
  for (const raw of paths) {
    const trimmed = raw.trim();
    if (!trimmed) continue;
    if (DOCUMENT_EXTENSION.test(trimmed) && !/[\\/]$/.test(trimmed)) files += 1;
    else folders += 1;
  }
  if (files > 0 && folders === 0) return "file";
  if (files > 0) return "mixed";
  return "folder";
}

export type SourceFeedbackPhase = "idle" | "picking" | "checking" | "rechecking" | "saving";

export interface SourceFeedbackInput {
  phase: SourceFeedbackPhase;
  /** The current selection (typed, picked or dropped). */
  paths: string[];
  /** Picker-established kind for all picked paths; absent for typed/dropped input. */
  knownKind?: "file" | "folder" | null;
  /** Existing destination label for a save. */
  destinationLabel?: string | null;
  /** True when a save creates a library. */
  creating?: boolean;
  firstRun?: boolean;
  /** True when a preview for the current key is already on screen. */
  hasPreview?: boolean;
}

export interface SourceFeedbackCopy {
  phase: SourceFeedbackPhase;
  /** Busy phases own the aria-busy region; ready is a quiet static line. */
  tone: "busy" | "ready" | null;
  busy: boolean;
  /** Visible status line, or null when the reserved area is empty. */
  message: string | null;
  /** Secondary explanation, e.g. how saving relates to indexing. */
  detail: string | null;
  /** Hint shown with elapsed time on long waits. */
  longWaitHint: string | null;
  /** Polite live-region text: the current phase only, never a tick. */
  announcement: string;
}

export const SOURCE_PREVIEW_READY_MESSAGE =
  "Preview ready. Review the counts below, then add.";

/**
 * Feedback copy for the reserved status area under the path field. Phases are
 * distinguished (checking, rechecking, saving; indexing is reported by the
 * host's own index card). No percentages or invented stages are produced.
 */
export function sourceFeedbackCopy(input: SourceFeedbackInput): SourceFeedbackCopy {
  const { phase } = input;
  if (phase === "checking") {
    const kind = selectionKind(input.paths, input.knownKind);
    const count = input.paths.length;
    const message =
      kind === "file"
        ? count > 1
          ? `Checking ${count} files and counting documents…`
          : "Checking file and counting documents…"
        : kind === "mixed"
          ? "Checking folders and files and counting documents…"
          : "Checking folder and counting documents…";
    return {
      phase,
      tone: "busy",
      busy: true,
      message,
      detail: null,
      longWaitHint: "Large folders can take longer.",
      announcement: message.replace(/…$/, "."),
    };
  }
  if (phase === "rechecking") {
    return {
      phase,
      tone: "busy",
      busy: true,
      message: "Rechecking the destination and sources before saving…",
      detail: null,
      longWaitHint: "Large folders can take longer.",
      announcement: "Rechecking the destination and sources before saving.",
    };
  }
  if (phase === "saving") {
    const message =
      input.creating || input.firstRun
        ? input.firstRun
          ? "Saving your first library and its sources…"
          : "Saving the new library and its sources…"
        : input.destinationLabel
          ? `Saving the sources to ${input.destinationLabel}…`
          : "Saving the sources…";
    return {
      phase,
      tone: "busy",
      busy: true,
      message,
      detail: "Indexing starts after saving completes, when it is needed.",
      longWaitHint: "Large libraries can take longer.",
      announcement: message.replace(/…$/, "."),
    };
  }
  if (phase === "picking") {
    return {
      phase,
      tone: "busy",
      busy: true,
      message: "Waiting for the native picker…",
      detail: null,
      longWaitHint: null,
      announcement: "Waiting for the native picker.",
    };
  }
  if (input.hasPreview) {
    return {
      phase: "idle",
      tone: "ready",
      busy: false,
      message: SOURCE_PREVIEW_READY_MESSAGE,
      detail: null,
      longWaitHint: null,
      announcement: "",
    };
  }
  return {
    phase: "idle",
    tone: null,
    busy: false,
    message: null,
    detail: null,
    longWaitHint: null,
    announcement: "",
  };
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
