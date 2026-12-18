// SPDX-FileCopyrightText: 2026 Epic Games, Inc.
// SPDX-License-Identifier: MIT

import {
  EDGE_HAS_MERGE_FLAG,
  EDGE_MERGE_FLAG_TRUE,
  EDGE_SHAPE_MASK,
  NODE_FLAG_BRANCHING,
  NODE_FLAG_MERGING,
} from "./compactLayout";
import { computeLabelPlacements } from "./graphLayout";
import { laneToY } from "./laneToY";
import { GraphNodeType } from "../../types/types";

import type {
  IBranchFocusSlots,
  ICompactLayout,
  ILayoutSummary,
} from "./compactLayout";
import type { CurveShape } from "./edgePath";
import type { IBranchLanes, TLabelSourceNode } from "./graphLayout";
import type {
  IBranchRenderRecord,
  IRenderArchiveIcon,
  IRenderEdge,
  IRenderLabelPlacement,
} from "./renderTypes";
import type { IBranchListEntry } from "../../state/selectors/selectBranches";
import type { IRevisionData } from "../../state/slices/revisionsSlice";
import type { IRevisionNode, TGraphNode } from "../../types/types";

// The sender's revision table: append-only, so a view keeps resolving its own
// indices after later revisions are interned.
export interface IRevisionTable {
  revisions: IRevisionData[];
  latestIndexById: Record<string, number>;
  previousIndex: number[];
}

export type TGraphViewSource = "worker" | "thread" | "pending";

export interface IGraphView {
  version: number;
  source: TGraphViewSource;
  compact: ICompactLayout;
  summary: ILayoutSummary;
  branches: IBranchListEntry[];
  branchLanes: IBranchLanes;
  branchOrder: string[];
  branchRecords: Record<string, IBranchRenderRecord>;
  archiveIcons: IRenderArchiveIcon[];
  table: IRevisionTable | null;
  slotByRevision: Int32Array;
  labelSlotById: Record<string, number>;
  laneOfBranch: Int32Array;
  nodeCache: Record<number, TGraphNode>;
}

// Structured clone drops null prototypes; lookups use `in`.
const nullProto = <T>(record: Record<string, T>): Record<string, T> =>
  Object.assign(Object.create(null) as Record<string, T>, record);

const sameRecord = <T>(
  previous: Record<string, T>,
  next: Record<string, T>,
  sameValue: (a: T, b: T) => boolean
): boolean => {
  let count = 0;
  for (const key in next) {
    count++;
    if (!(key in previous) || !sameValue(previous[key], next[key]))
      return false;
  }
  return count === Object.keys(previous).length;
};

const sameArray = <T>(previous: readonly T[], next: readonly T[]): boolean =>
  previous.length === next.length &&
  previous.every((value, index) => value === next[index]);

const sameBranchRecord = (a: IBranchRenderRecord, b: IBranchRenderRecord) =>
  a.branchId === b.branchId && a.lane === b.lane && a.laneY === b.laneY;

const sameFocusSlots = (a: IBranchFocusSlots, b: IBranchFocusSlots) =>
  a.newest === b.newest && a.head === b.head;

// Each table holds an entry per branch, so with thousands of branches a fresh
// copy per view costs far more than comparing against the previous one.
const reuseRecord = <T>(
  previous: Record<string, T> | undefined,
  next: Record<string, T>,
  sameValue: (a: T, b: T) => boolean
): Record<string, T> =>
  previous && sameRecord(previous, next, sameValue)
    ? previous
    : nullProto(next);

const reuseArray = <T>(previous: T[] | undefined, next: T[]): T[] =>
  previous && sameArray(previous, next) ? previous : next;

const lanesOfBranches = (
  branchIds: string[],
  branchLanes: IBranchLanes,
  previous: Int32Array | undefined
): Int32Array => {
  const laneAt = (index: number) => branchLanes[branchIds[index]] ?? 0;
  if (
    previous &&
    previous.length === branchIds.length &&
    previous.every((lane, index) => lane === laneAt(index))
  ) {
    return previous;
  }
  return Int32Array.from(branchIds, (_id, index) => laneAt(index));
};

// `previous` (the view on screen) lends its per-branch tables when this
// build left them unchanged.
export const createGraphView = (
  compact: ICompactLayout,
  summary: ILayoutSummary,
  inputBranches: IBranchListEntry[],
  table: IRevisionTable | null,
  version: number,
  source: TGraphViewSource,
  previous: IGraphView | null = null
): IGraphView => {
  const branchLanes = reuseRecord(
    previous?.branchLanes,
    summary.branchLanes,
    Object.is
  );
  const branchRecords = reuseRecord(
    previous?.branchRecords,
    summary.branchRecords,
    sameBranchRecord
  );
  const branchFocus = reuseRecord(
    previous?.summary.branchFocus,
    summary.branchFocus,
    sameFocusSlots
  );
  const branchOrder = reuseArray(previous?.branchOrder, summary.branchOrder);
  const slotByRevision = new Int32Array(table?.revisions.length ?? 0).fill(-1);
  const labelSlotById: Record<string, number> = Object.create(null);
  compact.nodeRef.forEach((ref, slot) => {
    if (ref >= 0) slotByRevision[ref] = slot;
    else labelSlotById[compact.labelNodes[-1 - ref].id] = slot;
  });
  return {
    version,
    source,
    compact,
    summary: {
      ...summary,
      branchLanes,
      branchRecords,
      branchFocus,
      branchOrder,
    },
    branches:
      summary.appendedBranches.length === 0
        ? inputBranches
        : [...inputBranches, ...summary.appendedBranches],
    branchLanes,
    branchOrder,
    branchRecords,
    archiveIcons: summary.archiveIcons,
    table,
    slotByRevision,
    labelSlotById,
    laneOfBranch: lanesOfBranches(
      compact.branchIds,
      branchLanes,
      previous?.laneOfBranch
    ),
    nodeCache: Object.create(null),
  };
};

const revisionAt = (view: IGraphView, ref: number) =>
  (view.table as IRevisionTable).revisions[ref];

export const nodeIdAt = (view: IGraphView, slot: number): string => {
  const ref = view.compact.nodeRef[slot];
  return ref >= 0
    ? revisionAt(view, ref).revision
    : view.compact.labelNodes[-1 - ref].id;
};

export const nodeYAt = (view: IGraphView, slot: number): number => {
  const ref = view.compact.nodeRef[slot];
  return ref >= 0
    ? laneToY(view.laneOfBranch[view.compact.nodeBranch[slot]])
    : view.compact.labelNodes[-1 - ref].y;
};

export const nodeAt = (view: IGraphView, slot: number): TGraphNode => {
  const cached = view.nodeCache[slot];
  if (cached) return cached;
  const { compact } = view;
  const ref = compact.nodeRef[slot];
  let node: TGraphNode;
  if (ref < 0) {
    node = compact.labelNodes[-1 - ref];
  } else {
    const lane = view.laneOfBranch[compact.nodeBranch[slot]];
    const revision = revisionAt(view, ref);
    node = {
      id: revision.revision,
      type: GraphNodeType.REVISION,
      revision,
      isBranchingPoint: (compact.nodeFlags[slot] & NODE_FLAG_BRANCHING) !== 0,
      isMergingPoint: (compact.nodeFlags[slot] & NODE_FLAG_MERGING) !== 0,
      x: compact.nodeX[slot],
      y: laneToY(lane),
      lane,
      branchId: compact.branchIds[compact.nodeBranch[slot]],
    } satisfies IRevisionNode;
  }
  view.nodeCache[slot] = node;
  return node;
};

export const edgeAt = (view: IGraphView, index: number): IRenderEdge => {
  const { compact } = view;
  const from = nodeIdAt(view, compact.edgeFrom[index]);
  const to = nodeIdAt(view, compact.edgeTo[index]);
  const bits = compact.edgeBits[index];
  const extra = compact.edgeExtras[index];
  const edge: IRenderEdge = {
    id: extra?.id ?? `${from}-${to}`,
    ownerBranchId: compact.branchIds[compact.edgeOwner[index]],
    from,
    to,
    fromLane: compact.edgeFromLane[index],
    toLane: compact.edgeToLane[index],
    shape: compact.shapes[bits & EDGE_SHAPE_MASK] as CurveShape,
  };
  if (bits & EDGE_HAS_MERGE_FLAG) {
    edge.isMergeEdge = (bits & EDGE_MERGE_FLAG_TRUE) !== 0;
  }
  if (extra && "chain" in extra) edge.chain = extra.chain;
  if (extra?.openEndX !== undefined) edge.openEndX = extra.openEndX;
  return edge;
};

const slotOf = (view: IGraphView, nodeId: string): number => {
  const table = view.table;
  if (table) {
    // A revision object replaced after this build was interned under a newer
    // index; walk back to the one this layout holds.
    let index = table.latestIndexById[nodeId] ?? -1;
    while (index >= 0) {
      const slot = view.slotByRevision[index] ?? -1;
      if (slot >= 0) return slot;
      index = table.previousIndex[index];
    }
  }
  return view.labelSlotById[nodeId] ?? -1;
};

export const lookupNode = (
  view: IGraphView,
  nodeId: string
): TGraphNode | undefined => {
  const slot = slotOf(view, nodeId);
  return slot < 0 ? undefined : nodeAt(view, slot);
};

const nodeAtOrUndefined = (view: IGraphView, slot: number | undefined) =>
  slot === undefined || slot < 0 ? undefined : nodeAt(view, slot);

export const branchHeadOf = (
  view: IGraphView,
  branchId: string
): TGraphNode | undefined =>
  nodeAtOrUndefined(view, view.summary.branchFocus[branchId]?.head);

export const newestNodeOfBranch = (
  view: IGraphView,
  branchId: string
): TGraphNode | undefined =>
  nodeAtOrUndefined(view, view.summary.branchFocus[branchId]?.newest);

export const newestNode = (view: IGraphView): TGraphNode | undefined =>
  nodeAtOrUndefined(view, view.summary.newestSlot);

export const positionsOf = (view: IGraphView): Record<string, number> => {
  // Keys are revision ids or `label:`-prefixed ids, never prototype names.
  const positions: Record<string, number> = Object.create(null);
  view.compact.nodeX.forEach((x, slot) => {
    positions[nodeIdAt(view, slot)] = x;
  });
  return positions;
};

export const labelsFor = (
  view: IGraphView,
  labelInterval: number
): IRenderLabelPlacement[] => {
  if (view.summary.labelInterval === labelInterval) return view.summary.labels;
  const { compact } = view;
  const sources: TLabelSourceNode[] = [];
  compact.nodeRef.forEach((ref, slot) => {
    if (ref < 0) return;
    sources.push({
      id: revisionAt(view, ref).revision,
      type: GraphNodeType.REVISION,
      x: compact.nodeX[slot],
      branchId: compact.branchIds[compact.nodeBranch[slot]],
      isBranchingPoint: (compact.nodeFlags[slot] & NODE_FLAG_BRANCHING) !== 0,
      isMergingPoint: (compact.nodeFlags[slot] & NODE_FLAG_MERGING) !== 0,
    });
  });
  return computeLabelPlacements(
    sources,
    view.branchLanes,
    view.branches,
    labelInterval
  );
};

// Every node and edge as objects: tests and debugging only, never per frame.
export const materializeGraphView = (view: IGraphView) => {
  const nodes: Record<string, TGraphNode> = {};
  view.compact.nodeRef.forEach((_ref, slot) => {
    nodes[nodeIdAt(view, slot)] = nodeAt(view, slot);
  });
  const edges = Array.from(view.compact.edgeFrom, (_from, index) =>
    edgeAt(view, index)
  );
  return { nodes, edges };
};
