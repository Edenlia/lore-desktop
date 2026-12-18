// SPDX-FileCopyrightText: 2026 Epic Games, Inc.
// SPDX-License-Identifier: MIT

// Frozen copy of the render pipeline as RevisionsGraphConnected drove it over
// the whole object layout before the layout moved to the worker. The
// equivalence tests compare the compact path against it; never refactor it to
// call production code.

import { startOfDay } from "date-fns";

import { GraphNodeType } from "../../../types/types";
import { labelKey } from "../appearance/appearanceCache";
import {
  BASE_SCALE,
  LABEL_MARGIN,
  NODE_RADIUS,
  PILL_WIDTH,
  S_SHAPE_Y_OFFSET,
} from "../constants";
import { laneToY } from "../laneToY";

import type { IBranchListEntry } from "../../../state/selectors/selectBranches";
import type {
  IBranchLabelNode,
  IRevisionNode,
  TGraphNode,
} from "../../../types/types";
import type { IGraphBounds } from "../../hooks/useViewport";
import type {
  ICullBounds,
  ICullInput,
  ICulledBranch,
  ICulledGraph,
  ICullLayout,
} from "../culling";
import type { HexColor } from "../getColorFromString";
import type { IBranchLanes } from "../graphLayout";
import type { IDayGroup } from "../groupNodesByDay";
import type {
  IRenderArchiveIcon,
  IRenderEdge,
  IRenderLabelPlacement,
} from "../renderTypes";

interface IGap {
  midX: number;
  width: number;
  labelY: number;
  leftNodeId: string;
  halfExtent: number;
}

export const referenceComputeLabelPlacements = (
  nodes: Record<string, TGraphNode>,
  branchLanes: IBranchLanes,
  branches: IBranchListEntry[],
  labelInterval: number
): IRenderLabelPlacement[] => {
  const labels: IRenderLabelPlacement[] = [];

  // Pre-group revision nodes by branchId (O(R) once, instead of O(R) per branch).
  // REVISION-only: the branchNodes.length === 0 guard below depends on it.
  const revisionNodesByBranch: Record<string, IRevisionNode[]> =
    Object.create(null);
  for (const node of Object.values(nodes)) {
    if (node.type === GraphNodeType.REVISION) {
      (revisionNodesByBranch[node.branchId] ??= []).push(node);
    }
  }

  for (const branch of branches) {
    const lane = branchLanes[branch.id];
    if (lane === undefined) continue;
    const y = laneToY(lane);

    // Collect revision nodes for this branch, sorted by X
    const branchNodes = (revisionNodesByBranch[branch.id] ?? [])
      .slice()
      .sort((a, b) => a.x - b.x);

    if (branchNodes.length === 0) continue;

    const gaps: IGap[] = [];

    // Inter-node gaps
    for (let i = 0; i < branchNodes.length - 1; i++) {
      const ax = branchNodes[i].x;
      const bx = branchNodes[i + 1].x;
      const halfExtent = Math.max(
        ...[branchNodes[i], branchNodes[i + 1]].map((n) =>
          n.isBranchingPoint && n.isMergingPoint ? PILL_WIDTH / 2 : NODE_RADIUS
        )
      );
      gaps.push({
        midX: (ax + bx) / 2,
        width: bx - ax,
        labelY: y,
        leftNodeId: branchNodes[i].id,
        halfExtent,
      });
    }

    const firstX = branchNodes[0].x;
    const selectedMidXs = new Set<number>();

    // Generate target positions at intervals
    const targets: number[] = [];
    let target = firstX + labelInterval / 2;
    const lastX = branchNodes[branchNodes.length - 1].x;
    while (target <= lastX) {
      targets.push(target);
      target += labelInterval;
    }

    // For each target, pick the widest gap within ±LABEL_INTERVAL/2
    for (const t of targets) {
      const halfInterval = labelInterval / 2;
      const candidates = gaps.filter(
        (g) => Math.abs(g.midX - t) <= halfInterval
      );
      if (candidates.length === 0) continue;
      // Pick widest, break ties by proximity to target
      candidates.sort((a, b) => {
        const widthDiff = b.width - a.width;
        if (widthDiff !== 0) return widthDiff;
        return Math.abs(a.midX - t) - Math.abs(b.midX - t);
      });
      selectedMidXs.add(candidates[0].midX);
    }

    // Keep a label near the head for scroll orientation.
    if (selectedMidXs.size > 0) {
      const lastGap = gaps[gaps.length - 1];
      if (lastGap) {
        selectedMidXs.add(lastGap.midX);
      }
    }

    for (const midX of selectedMidXs) {
      const gap = gaps.find((g) => g.midX === midX);
      if (!gap) continue;
      const maxWidth =
        gap.width * BASE_SCALE - 2 * gap.halfExtent - 2 * LABEL_MARGIN;
      if (maxWidth <= 0) continue;
      labels.push({
        branchId: branch.id,
        branchName: branch.displayName,
        x: midX,
        y: gap.labelY,
        maxWidth,
        leftNodeId: gap.leftNodeId,
      });
    }
  }

  return labels;
};

interface ICullBaseline {
  nodeIds: string[];
  edgeIds: string[];
  labelKeys: string[];
  iconIndices: number[];
}

const inBounds = (bounds: ICullBounds, x: number, y: number): boolean =>
  x >= bounds.minX && x <= bounds.maxX && y >= bounds.minY && y <= bounds.maxY;

const edgeInBounds = (
  bounds: ICullBounds,
  fromNode: TGraphNode,
  toNode: TGraphNode,
  toX: number
): boolean => {
  const edgeMinX = Math.min(fromNode.x, toX);
  const edgeMaxX = Math.max(fromNode.x, toX);
  const edgeMinY = Math.min(fromNode.y, toNode.y) - S_SHAPE_Y_OFFSET;
  const edgeMaxY = Math.max(fromNode.y, toNode.y) + S_SHAPE_Y_OFFSET;
  return (
    edgeMinX <= bounds.maxX &&
    edgeMaxX >= bounds.minX &&
    edgeMinY <= bounds.maxY &&
    edgeMaxY >= bounds.minY
  );
};

const visibleLabels = (
  bounds: ICullBounds,
  labels: IRenderLabelPlacement[],
  branchesWithColorById: Record<string, unknown>
): IRenderLabelPlacement[] =>
  labels.filter(
    (label) =>
      inBounds(bounds, label.x, label.y) &&
      !!branchesWithColorById[label.branchId]
  );

interface IBaselineElements extends ICullBaseline {
  edges: IRenderEdge[];
  labels: IRenderLabelPlacement[];
}

const baselineElements = (
  bounds: ICullBounds,
  layout: ICullLayout,
  labels: IRenderLabelPlacement[],
  icons: IRenderArchiveIcon[],
  branchesWithColorById: Record<
    string,
    { branch: IBranchListEntry; color: HexColor }
  >
): IBaselineElements => {
  const hasColour = (branchId: string) => !!branchesWithColorById[branchId];
  const nodeIds: string[] = [];
  for (const node of Object.values(layout.nodes)) {
    if (inBounds(bounds, node.x, node.y) && hasColour(node.branchId)) {
      nodeIds.push(node.id);
    }
  }

  const edges: IRenderEdge[] = [];
  for (const edge of layout.edges) {
    const fromNode = layout.nodes[edge.from];
    const toNode = layout.nodes[edge.to];
    if (!fromNode || !toNode) continue;
    if (!hasColour(fromNode.branchId) || !hasColour(toNode.branchId)) continue;
    if (edgeInBounds(bounds, fromNode, toNode, edge.openEndX ?? toNode.x)) {
      edges.push(edge);
    }
  }

  const visibleLabelList = visibleLabels(bounds, labels, branchesWithColorById);

  const iconIndices: number[] = [];
  icons.forEach((icon, index) => {
    if (inBounds(bounds, icon.x, icon.y)) iconIndices.push(index);
  });

  return {
    nodeIds,
    edgeIds: edges.map((edge) => edge.id),
    labelKeys: visibleLabelList.map(labelKey),
    iconIndices,
    edges,
    labels: visibleLabelList,
  };
};

const emptyBranch = (): ICulledBranch => ({
  edgeIds: [],
  nodeIds: [],
  labelKeys: [],
  iconIndices: [],
});

export const referenceCullGraph = ({
  bounds,
  layout,
  labels,
  icons,
  branchesWithColorById,
}: ICullInput): ICulledGraph => {
  const baseline = baselineElements(
    bounds,
    layout,
    labels,
    icons,
    branchesWithColorById
  );

  const byBranch: Record<string, ICulledBranch> = Object.create(null);
  const branchOf = (branchId: string | undefined): ICulledBranch | null => {
    if (branchId === undefined || !(branchId in layout.branchRecords))
      return null;
    return (byBranch[branchId] ??= emptyBranch());
  };
  for (const nodeId of baseline.nodeIds) {
    branchOf(layout.nodes[nodeId].branchId)?.nodeIds.push(nodeId);
  }
  for (const edge of baseline.edges) {
    branchOf(edge.ownerBranchId)?.edgeIds.push(edge.id);
  }
  for (const label of baseline.labels) {
    branchOf(label.branchId)?.labelKeys.push(labelKey(label));
  }
  for (const index of baseline.iconIndices) {
    branchOf(icons[index].anchorBranchId)?.iconIndices.push(index);
  }

  return {
    order: layout.branchOrder.filter((branchId) => branchId in byBranch),
    byBranch,
  };
};

// RevisionsGraphConnected's targetNodeForFocus body.
export const referenceTargetNodeForFocus = (
  nodes: Record<string, TGraphNode>,
  activeBranch: IBranchListEntry | undefined
): TGraphNode | null => {
  if (!activeBranch) {
    const allNodes = Object.values(nodes);
    if (allNodes.length === 0) return null;
    return allNodes.sort((a, b) => b.x - a.x)[0];
  }
  const branchNodes = Object.values(nodes).filter(
    (node) => node.branchId === activeBranch.id
  );
  if (branchNodes.length > 0) {
    return branchNodes.sort((a, b) => b.x - a.x)[0];
  }
  const branchLabelNode = Object.values(nodes).find(
    (node) =>
      node.type === GraphNodeType.BRANCH_LABEL &&
      node.branchId === activeBranch.id
  );
  return branchLabelNode || null;
};

export const referenceBranchHead = (
  nodes: Record<string, TGraphNode>,
  branchId: string
): TGraphNode | undefined => {
  let head: TGraphNode | undefined;
  let label: TGraphNode | undefined;
  for (const node of Object.values(nodes)) {
    if (node.branchId !== branchId) continue;
    if (node.type === GraphNodeType.BRANCH_LABEL) label = node;
    else if (!head || node.x > head.x) head = node;
  }
  return head ?? label;
};

// RevisionsGraphConnected's loadedRevisionXBounds body.
export const referenceLoadedRevisionXBounds = (
  nodes: Record<string, TGraphNode>
) => {
  let min = Infinity;
  let max = -Infinity;
  for (const node of Object.values(nodes)) {
    if (node.type !== GraphNodeType.REVISION) continue;
    if (node.x < min) min = node.x;
    if (node.x > max) max = node.x;
  }
  if (min === Infinity || max === -Infinity) return null;
  return { min, max };
};

// The previousPositionsRef effect of useStableGraphLayout.
export const referencePositions = (nodes: Record<string, TGraphNode>) => {
  const next: Record<string, number> = {};
  for (const node of Object.values(nodes)) next[node.id] = node.x;
  return next;
};

export function referenceComputeGraphBounds(
  nodes: Record<string, TGraphNode>
): IGraphBounds | null {
  let bounds: IGraphBounds | null = null;
  for (const id in nodes) {
    const { x, y } = nodes[id];
    if (!bounds) {
      bounds = { minX: x, maxX: x, minY: y, maxY: y };
      continue;
    }
    if (x < bounds.minX) bounds.minX = x;
    if (x > bounds.maxX) bounds.maxX = x;
    if (y < bounds.minY) bounds.minY = y;
    if (y > bounds.maxY) bounds.maxY = y;
  }
  return bounds;
}

export const referenceGroupNodesByDay = (
  nodes: Record<string, TGraphNode>
): IDayGroup[] => {
  const revisionNodes: IRevisionNode[] = [];
  const labelNodes: IBranchLabelNode[] = [];
  for (const node of Object.values(nodes)) {
    if (node.type === GraphNodeType.REVISION) {
      revisionNodes.push(node);
    } else {
      labelNodes.push(node);
    }
  }
  if (revisionNodes.length === 0) {
    return [];
  }

  const groups = new Map<number, IDayGroup>();
  const dayMsByRevisionId = new Map<string, number>();
  for (const node of revisionNodes) {
    const timestamp = node.revision.metadata.timestamp;
    if (!Number.isFinite(timestamp) || timestamp <= 0) {
      continue;
    }
    const dayMs = startOfDay(new Date(timestamp)).getTime();
    dayMsByRevisionId.set(node.id, dayMs);
    const group = groups.get(dayMs);
    if (group) {
      group.minX = Math.min(group.minX, node.x);
      group.maxX = Math.max(group.maxX, node.x);
    } else {
      groups.set(dayMs, { dayMs, minX: node.x, maxX: node.x });
    }
  }

  const newestDayMs = Math.max(...groups.keys());
  const byAscendingX = [...revisionNodes].sort((a, b) => a.x - b.x);
  for (const label of labelNodes) {
    let low = 0;
    let high = byAscendingX.length;
    while (low < high) {
      const mid = (low + high) >>> 1;
      if (byAscendingX[mid].x < label.x) {
        low = mid + 1;
      } else {
        high = mid;
      }
    }
    let group: IDayGroup | undefined;
    for (let i = low; i < byAscendingX.length && !group; i += 1) {
      const dayMs = dayMsByRevisionId.get(byAscendingX[i].id);
      group = dayMs === undefined ? undefined : groups.get(dayMs);
    }
    if (!group) {
      const created = label.branchCreated;
      if (
        created === undefined ||
        !Number.isFinite(created) ||
        created <= 0 ||
        startOfDay(new Date(created)).getTime() !== newestDayMs
      ) {
        continue;
      }
      group = groups.get(newestDayMs);
    }
    if (!group) {
      continue;
    }
    group.minX = Math.min(group.minX, label.x);
    group.maxX = Math.max(group.maxX, label.x);
  }

  return [...groups.values()].sort((a, b) => b.dayMs - a.dayMs);
};
