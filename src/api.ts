import { invoke } from "@tauri-apps/api/core";
import { open, save } from "@tauri-apps/plugin-dialog";
import { writeText } from "@tauri-apps/plugin-clipboard-manager";
import type {
  AddSourcesResponse,
  BlockPreview,
  Bootstrap,
  CombinedOverview,
  CopyReport,
  DeleteInvestigationResponse,
  DeleteStageResponse,
  DocumentSummary,
  ExportKind,
  ExportReport,
  IndexStatus,
  InvestigationDetail,
  LibraryDetail,
  LibrarySummary,
  PreviewSourcesResponse,
  SearchRequest,
  SearchRunResponse,
  StageViewResponse,
  UndoResponse,
} from "./types";

export function isTauriRuntime(): boolean {
  return typeof window !== "undefined" && "__TAURI_INTERNALS__" in window;
}

export const api = {
  bootstrap: () => invoke<Bootstrap>("bootstrap"),
  // destinationLibraryId: null previews a new-library destination; an existing
  // library id previews against that exact library (missing id => NotFound).
  previewSources: (
    paths: string[],
    includeSubfolders: boolean,
    destinationLibraryId: string | null = null,
  ) =>
    invoke<PreviewSourcesResponse>("preview_sources", {
      paths,
      includeSubfolders,
      destinationLibraryId,
    }),
  addSources: (args: {
    libraryId: string | null;
    libraryName: string | null;
    paths: string[];
    includeSubfolders: boolean;
  }) => invoke<AddSourcesResponse>("add_sources", args),
  renameLibrary: (libraryId: string, name: string) =>
    invoke<LibrarySummary>("rename_library", { libraryId, name }),
  deleteLibrary: (libraryId: string) => invoke<void>("delete_library", { libraryId }),
  activateLibrary: (libraryId: string) =>
    invoke<LibraryDetail>("activate_library", { libraryId }),
  /** Select the All-libraries home scope (requires at least two real libraries). */
  activateAllLibraries: () => invoke<CombinedOverview>("activate_all_libraries"),
  /** Read the combined overview for the current member libraries (pure read). */
  getCombinedOverview: () => invoke<CombinedOverview>("get_combined_overview"),
  removeSource: (sourceId: string) => invoke<LibraryDetail>("remove_source", { sourceId }),
  relinkSource: (sourceId: string, rawPath: string, includeSubfolders: boolean | null) =>
    invoke<LibraryDetail>("relink_source", { sourceId, rawPath, includeSubfolders }),
  listNonSearchable: (libraryId: string) =>
    invoke<DocumentSummary[]>("list_non_searchable", { libraryId }),
  startIndex: (libraryId: string) =>
    invoke<{ libraryId: string; started: boolean }>("start_index", { libraryId }),
  pauseIndex: (paused: boolean) => invoke<void>("pause_index", { paused }),
  cancelIndex: () => invoke<void>("cancel_index"),
  getIndexStatus: () => invoke<IndexStatus>("get_index_status"),
  runSearch: (request: SearchRequest) => invoke<SearchRunResponse>("run_search", { request }),
  openInvestigation: (investigationId: string) =>
    invoke<InvestigationDetail>("open_investigation", { investigationId }),
  newInvestigationDraft: () => invoke<void>("new_investigation_draft"),
  getInvestigation: (investigationId: string) =>
    invoke<InvestigationDetail>("get_investigation", { investigationId }),
  getStageView: (stageId: string) => invoke<StageViewResponse>("get_stage_view", { stageId }),
  setActiveStage: (investigationId: string, stageId: string | null) =>
    invoke<InvestigationDetail>("set_active_stage", { investigationId, stageId }),
  renameInvestigation: (investigationId: string, name: string) =>
    invoke<InvestigationDetail>("rename_investigation", { investigationId, name }),
  deleteInvestigation: (investigationId: string) =>
    invoke<DeleteInvestigationResponse>("delete_investigation", { investigationId }),
  deleteStage: (stageId: string) =>
    invoke<DeleteStageResponse>("delete_stage", { stageId }),
  undoLastAction: (investigationId: string) =>
    invoke<UndoResponse>("undo_last_action", { investigationId }),
  getBlockPreview: (blockId: number) => invoke<BlockPreview>("get_block_preview", { blockId }),
  openOriginal: (documentId: string) =>
    invoke<{ method: string; path: string }>("open_original", { documentId }),
  openPdfPage: (documentId: string, page: number) =>
    invoke<{ method: string; path: string }>("open_pdf_page", { documentId, page }),
  /** Select the indexed original in Windows File Explorer; never launches it. */
  revealInFolder: (documentId: string) =>
    invoke<{ method: string; path: string }>("reveal_in_folder", { documentId }),
  copyStageDocuments: (stageId: string, destination: string) =>
    invoke<CopyReport>("copy_stage_documents", { stageId, destination }),
  exportStage: (stageId: string, kind: ExportKind, destination: string) =>
    invoke<ExportReport>("export_stage", { stageId, kind, destination }),
  citationsForStage: (stageId: string) => invoke<string>("citations_for_stage", { stageId }),
};

const SUPPORTED_EXTENSIONS = ["pdf", "docx", "txt", "md", "markdown"];

export async function pickFolder(): Promise<string | null> {
  const result = await open({ directory: true, multiple: false, title: "Choose a folder to add" });
  return typeof result === "string" ? result : null;
}

export async function pickFiles(): Promise<string[]> {
  const result = await open({
    directory: false,
    multiple: true,
    title: "Choose documents to add",
    filters: [{ name: "Supported documents", extensions: SUPPORTED_EXTENSIONS }],
  });
  if (!result) return [];
  return Array.isArray(result) ? result : [result];
}

export async function pickFolderForRelink(title: string): Promise<string | null> {
  const result = await open({ directory: true, multiple: false, title });
  return typeof result === "string" ? result : null;
}

export async function pickFileForRelink(title: string): Promise<string | null> {
  const result = await open({
    directory: false,
    multiple: false,
    title,
    filters: [{ name: "Supported documents", extensions: SUPPORTED_EXTENSIONS }],
  });
  return typeof result === "string" ? result : null;
}

export async function pickCopyDestination(): Promise<string | null> {
  const result = await open({
    directory: true,
    multiple: false,
    title: "Copy matching documents to…",
  });
  return typeof result === "string" ? result : null;
}

export async function pickSaveDestination(
  defaultFileName: string,
  filterName: string,
  extension: string,
): Promise<string | null> {
  const result = await save({
    title: "Export from ClueDocs",
    defaultPath: defaultFileName,
    filters: [{ name: filterName, extensions: [extension] }],
  });
  return typeof result === "string" ? result : null;
}

export async function copyToClipboard(text: string): Promise<void> {
  if (isTauriRuntime()) {
    await writeText(text);
    return;
  }
  await navigator.clipboard.writeText(text);
}
