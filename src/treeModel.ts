import type { StageRecord } from "./types";
import { parentStageIdOf } from "./utils";

export interface StageTreeNode {
  stage: StageRecord;
  children: StageTreeNode[];
}

function sortStages(stages: StageRecord[]): StageRecord[] {
  return [...stages].sort(
    (left, right) => left.position - right.position || left.id.localeCompare(right.id),
  );
}

function createsCycle(
  nodeId: string,
  parentId: string,
  nodes: Map<string, StageTreeNode>,
): boolean {
  let current = nodes.get(parentId);
  const seen = new Set<string>();
  while (current) {
    if (current.stage.id === nodeId) return true;
    if (seen.has(current.stage.id)) return true;
    seen.add(current.stage.id);
    const next = parentStageIdOf(current.stage);
    current = next ? nodes.get(next) : undefined;
  }
  return false;
}

/** Build the rendered branch tree from durable parent links, never array order. */
export function buildStageTree(stages: StageRecord[]): StageTreeNode[] {
  const sorted = sortStages(stages);
  const nodes = new Map<string, StageTreeNode>();
  for (const stage of sorted) {
    nodes.set(stage.id, { stage, children: [] });
  }
  const roots: StageTreeNode[] = [];
  for (const stage of sorted) {
    const node = nodes.get(stage.id);
    if (!node) continue;
    const parentId = parentStageIdOf(stage);
    const parent = parentId ? nodes.get(parentId) : undefined;
    if (parent && parent !== node && !createsCycle(stage.id, parentId as string, nodes)) {
      parent.children.push(node);
    } else {
      roots.push(node);
    }
  }
  return roots;
}

export function ancestorStageIds(stages: StageRecord[], stageId: string): Set<string> {
  const byId = new Map(stages.map((stage) => [stage.id, stage]));
  const ancestors = new Set<string>();
  let current = parentStageIdOf(byId.get(stageId));
  while (current && !ancestors.has(current)) {
    const parent = byId.get(current);
    if (!parent) break;
    ancestors.add(current);
    current = parentStageIdOf(parent);
  }
  return ancestors;
}

/**
 * The target branch plus every transitive descendant, using the same
 * parent-before-child traversal as the Rust deletion transaction. Malformed
 * missing parents still act as roots, and cyclic links terminate deterministically.
 */
export function descendantStageIds(stages: StageRecord[], rootStageId: string): Set<string> {
  const sorted = sortStages(stages);
  const indexById = new Map(sorted.map((stage, index) => [stage.id, index]));
  const emitted = new Array<boolean>(sorted.length).fill(false);
  const order: number[] = [];
  while (order.length < sorted.length) {
    let progressed = false;
    for (let index = 0; index < sorted.length; index += 1) {
      if (emitted[index]) continue;
      const parentId = parentStageIdOf(sorted[index]);
      const parentIndex = parentId ? indexById.get(parentId) : undefined;
      const parentReady =
        parentIndex === undefined || emitted[parentIndex] || parentIndex === index;
      if (parentReady) {
        emitted[index] = true;
        order.push(index);
        progressed = true;
      }
    }
    if (!progressed) {
      for (let index = 0; index < sorted.length; index += 1) {
        if (!emitted[index]) {
          emitted[index] = true;
          order.push(index);
        }
      }
    }
  }

  const ids = new Set<string>([rootStageId]);
  for (const index of order) {
    const parentId = parentStageIdOf(sorted[index]);
    if (parentId && ids.has(parentId)) ids.add(sorted[index].id);
  }
  return ids;
}
