// SPDX-FileCopyrightText: 2026 Epic Games, Inc.
// SPDX-License-Identifier: MIT

import { computeGraphBounds } from "./computeGraphBounds";
import { computeLabelPlacements } from "./graphLayout";
import { groupNodesByDay } from "./groupNodesByDay";
import { GraphNodeType } from "../../types/types";

import type { buildGraphLayout, IBranchLanes } from "./graphLayout";
import type { IDayGroup } from "./groupNodesByDay";
import type {
  IBranchRenderRecord,
  IRenderArchiveIcon,
  IRenderLabelPlacement,
} from "./renderTypes";
import type { IBranchListEntry } from "../../state/selectors/selectBranches";
import type { IRevisionData } from "../../state/slices/revisionsSlice";
import type { IBranchLabelNode } from "../../types/types";
import type { IGraphBounds } from "../hooks/useViewport";

type TGraphLayout = ReturnType<typeof buildGraphLayout>;

export const NODE_FLAG_BRANCHING = 1;
export const NODE_FLAG_MERGING = 2;
export const EDGE_SHAPE_MASK = 0x0f;
export const EDGE_HAS_MERGE_FLAG = 0x10;
export const EDGE_MERGE_FLAG_TRUE = 0x20;

// Slots follow Object.values(layout.nodes) and layout.edges order: the cull's
// output order, and so the SVG paint order, depends on it.
export interface ICompactLayout {
  // >= 0: index into the sender's revision table; < 0: -1 - labelNodes index.
  nodeRef: Int32Array;
  nodeX: Float64Array;
  nodeBranch: Int32Array;
  nodeFlags: Uint8Array;
  labelNodes: IBranchLabelNode[];
  branchIds: string[];
  edgeFrom: Int32Array;
  edgeTo: Int32Array;
  edgeFromLane: Int32Array;
  edgeToLane: Int32Array;
  edgeOwner: Int32Array;
  edgeBits: Uint8Array;
  shapes: string[];
  // Sparse: only edges whose id is not `${from}-${to}` or that carry a chain.
  edgeExtras: Record<
    number,
    { id?: string; chain?: string[]; openEndX?: number }
  >;
}

export interface IBranchFocusSlots {
  // First node of the branch with the largest x, any type (targetNodeForFocus).
  newest: number;
  // branchHead: newest revision node, else the branch's last label node.
  head: number;
}

export interface ILayoutSummary {
  branchLanes: IBranchLanes;
  branchOrder: string[];
  branchRecords: Record<string, IBranchRenderRecord>;
  archiveIcons: IRenderArchiveIcon[];
  // layout.branches past the input branches (revealed archived entries).
  appendedBranches: IBranchListEntry[];
  graphBounds: IGraphBounds | null;
  revisionXBounds: { min: number; max: number } | null;
  days: IDayGroup[];
  labels: IRenderLabelPlacement[];
  labelInterval: number;
  newestSlot: number;
  branchFocus: Record<string, IBranchFocusSlots>;
}

export interface IEncodedLayout {
  compact: ICompactLayout;
  summary: ILayoutSummary;
  positions: { ids: string[]; x: Float64Array };
}

export const compactTransferList = (compact: ICompactLayout): ArrayBuffer[] =>
  [
    compact.nodeRef,
    compact.nodeX,
    compact.nodeBranch,
    compact.nodeFlags,
    compact.edgeFrom,
    compact.edgeTo,
    compact.edgeFromLane,
    compact.edgeToLane,
    compact.edgeOwner,
    compact.edgeBits,
  ].map((array) => array.buffer as ArrayBuffer);

const revisionXBoundsOf = (layout: TGraphLayout) => {
  let min = Infinity;
  let max = -Infinity;
  for (const node of Object.values(layout.nodes)) {
    if (node.type !== GraphNodeType.REVISION) continue;
    if (node.x < min) min = node.x;
    if (node.x > max) max = node.x;
  }
  if (min === Infinity || max === -Infinity) return null;
  return { min, max };
};

export const encodeLayout = (
  layout: TGraphLayout,
  revisionIndexOf: (revision: IRevisionData) => number,
  inputBranchCount: number,
  labelInterval: number
): IEncodedLayout => {
  const nodes = Object.values(layout.nodes);
  const count = nodes.length;
  const nodeRef = new Int32Array(count);
  const nodeX = new Float64Array(count);
  const nodeBranch = new Int32Array(count);
  const nodeFlags = new Uint8Array(count);
  const labelNodes: IBranchLabelNode[] = [];
  const ids: string[] = new Array(count);
  const branchIds: string[] = [];
  const branchSlotById: Record<string, number> = Object.create(null);
  const branchSlot = (branchId: string) =>
    (branchSlotById[branchId] ??= branchIds.push(branchId) - 1);
  const slotById: Record<string, number> = Object.create(null);
  const branchFocus: Record<string, IBranchFocusSlots> = Object.create(null);
  const lastLabelSlot: Record<string, number> = Object.create(null);
  let newestSlot = -1;

  nodes.forEach((node, slot) => {
    ids[slot] = node.id;
    slotById[node.id] = slot;
    nodeX[slot] = node.x;
    nodeBranch[slot] = branchSlot(node.branchId);
    if (node.type === GraphNodeType.REVISION) {
      nodeRef[slot] = revisionIndexOf(node.revision);
      nodeFlags[slot] =
        (node.isBranchingPoint ? NODE_FLAG_BRANCHING : 0) |
        (node.isMergingPoint ? NODE_FLAG_MERGING : 0);
    } else {
      nodeRef[slot] = -1 - labelNodes.length;
      labelNodes.push(node);
    }
    if (newestSlot < 0 || node.x > nodeX[newestSlot]) newestSlot = slot;
    const focus = (branchFocus[node.branchId] ??= { newest: slot, head: -1 });
    if (node.x > nodeX[focus.newest]) focus.newest = slot;
    if (node.type === GraphNodeType.BRANCH_LABEL) {
      lastLabelSlot[node.branchId] = slot;
    } else if (focus.head < 0 || node.x > nodeX[focus.head]) {
      focus.head = slot;
    }
  });
  for (const branchId in branchFocus) {
    if (branchFocus[branchId].head < 0)
      branchFocus[branchId].head = lastLabelSlot[branchId];
  }

  const edges = layout.edges.filter(
    (edge) => edge.from in slotById && edge.to in slotById
  );
  const edgeFrom = new Int32Array(edges.length);
  const edgeTo = new Int32Array(edges.length);
  const edgeFromLane = new Int32Array(edges.length);
  const edgeToLane = new Int32Array(edges.length);
  const edgeOwner = new Int32Array(edges.length);
  const edgeBits = new Uint8Array(edges.length);
  const shapes: string[] = [];
  const edgeExtras: ICompactLayout["edgeExtras"] = {};
  edges.forEach((edge, index) => {
    edgeFrom[index] = slotById[edge.from];
    edgeTo[index] = slotById[edge.to];
    edgeFromLane[index] = edge.fromLane;
    edgeToLane[index] = edge.toLane;
    edgeOwner[index] = branchSlot(edge.ownerBranchId);
    let shape = shapes.indexOf(edge.shape);
    if (shape < 0) shape = shapes.push(edge.shape) - 1;
    edgeBits[index] =
      shape |
      ("isMergeEdge" in edge ? EDGE_HAS_MERGE_FLAG : 0) |
      (edge.isMergeEdge ? EDGE_MERGE_FLAG_TRUE : 0);
    if (edge.id !== `${edge.from}-${edge.to}`) {
      (edgeExtras[index] ??= {}).id = edge.id;
    }
    if ("chain" in edge) (edgeExtras[index] ??= {}).chain = edge.chain;
    if (edge.openEndX !== undefined) {
      (edgeExtras[index] ??= {}).openEndX = edge.openEndX;
    }
  });

  return {
    compact: {
      nodeRef,
      nodeX,
      nodeBranch,
      nodeFlags,
      labelNodes,
      branchIds,
      edgeFrom,
      edgeTo,
      edgeFromLane,
      edgeToLane,
      edgeOwner,
      edgeBits,
      shapes,
      edgeExtras,
    },
    summary: {
      branchLanes: layout.branchLanes,
      branchOrder: layout.branchOrder,
      branchRecords: layout.branchRecords,
      archiveIcons: layout.archiveIcons,
      appendedBranches: layout.branches.slice(inputBranchCount),
      graphBounds: computeGraphBounds(layout.nodes),
      revisionXBounds: revisionXBoundsOf(layout),
      days: groupNodesByDay(layout.nodes),
      labels: computeLabelPlacements(
        layout.nodes,
        layout.branchLanes,
        layout.branches,
        labelInterval
      ),
      labelInterval,
      newestSlot,
      branchFocus,
    },
    positions: { ids, x: nodeX.slice() },
  };
};
