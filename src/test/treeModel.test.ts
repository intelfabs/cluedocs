import { describe, expect, it } from "vitest";
import {
  ancestorStageIds,
  buildStageTree,
  descendantStageIds,
} from "../treeModel";
import type { StageRecord } from "../types";

function stage(
  id: string,
  position: number,
  parentStageId: string | null = null,
): StageRecord {
  return {
    id,
    investigationId: "inv-1",
    position,
    query: id,
    mode: "exact",
    matchCase: false,
    scopeKind: parentStageId ? "documents" : "library",
    parentStageId,
    scopeDocumentCount: 5,
    timestamp: "2026-12-27T00:00:00.000Z",
    matchedDocumentCount: 1,
    matchedLocationCount: 1,
    totalOccurrences: 1,
    removedDocumentCount: 0,
    formatBreakdown: [],
    libraryIndexRevision: 1,
  };
}

const chain = [
  stage("report", 1),
  stage("speech", 2, "report"),
  stage("editor", 3, "speech"),
  stage("script", 4, "editor"),
  stage("draft", 5, "editor"),
  stage("notes", 6, "speech"),
  stage("appendix", 7),
];

describe("treeModel", () => {
  it("builds roots and nested children from durable parent links", () => {
    const roots = buildStageTree(chain);
    expect(roots.map((node) => node.stage.id)).toEqual(["report", "appendix"]);
    expect(roots[0].children.map((node) => node.stage.id)).toEqual(["speech"]);
    expect(roots[0].children[0].children.map((node) => node.stage.id)).toEqual([
      "editor",
      "notes",
    ]);
    expect(roots[0].children[0].children[0].children.map((node) => node.stage.id)).toEqual([
      "script",
      "draft",
    ]);
  });

  it("returns ancestors only within the branch path", () => {
    expect([...ancestorStageIds(chain, "script")]).toEqual(["editor", "speech", "report"]);
    expect([...ancestorStageIds(chain, "notes")]).toEqual(["speech", "report"]);
    expect([...ancestorStageIds(chain, "report")]).toEqual([]);
  });

  it("counts the target plus every transitive descendant without siblings", () => {
    expect([...descendantStageIds(chain, "script")]).toEqual(["script"]);
    expect([...descendantStageIds(chain, "editor")]).toEqual(["editor", "script", "draft"]);
    expect([...descendantStageIds(chain, "speech")]).toEqual([
      "speech",
      "editor",
      "script",
      "draft",
      "notes",
    ]);
    expect([...descendantStageIds(chain, "report")].sort()).toEqual([
      "draft",
      "editor",
      "notes",
      "report",
      "script",
      "speech",
    ]);
    expect([...descendantStageIds(chain, "appendix")]).toEqual(["appendix"]);
  });

  it("treats missing parents as roots and includes their children", () => {
    const stages = [
      stage("before", 1),
      stage("orphan", 2, "missing-parent"),
      stage("orphan-child", 3, "orphan"),
      stage("after", 4),
    ];
    expect([...descendantStageIds(stages, "orphan")]).toEqual(["orphan", "orphan-child"]);
    expect([...descendantStageIds(stages, "before")]).toEqual(["before"]);
    expect(buildStageTree(stages).map((node) => node.stage.id)).toEqual([
      "before",
      "orphan",
      "after",
    ]);
  });

  it("terminates deterministically for cyclic parent links", () => {
    const stages = [
      stage("a", 1, "b"),
      stage("b", 2, "a"),
      stage("root", 3),
    ];
    expect([...descendantStageIds(stages, "a")]).toEqual(["a", "b"]);
    expect([...descendantStageIds(stages, "b")]).toEqual(["b", "a"]);
    expect([...descendantStageIds(stages, "root")]).toEqual(["root"]);
    // The malformed link returns to the start; the visited guard stops it and
    // the cycle stays finite instead of looping or recursing forever.
    expect([...ancestorStageIds(stages, "a")].sort()).toEqual(["a", "b"]);
  });
});
