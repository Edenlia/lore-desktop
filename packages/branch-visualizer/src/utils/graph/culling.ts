// SPDX-FileCopyrightText: 2026 Epic Games, Inc.
// SPDX-License-Identifier: MIT

import { labelKey } from "./appearance/appearanceCache";
import { S_SHAPE_Y_OFFSET } from "./constants";

import type { HexColor } from "./getColorFromString";
import type { buildGraphLayout } from "./graphLayout";
import type {
  IRenderArchiveIcon,
  IRenderEdge,
  IRenderLabelPlacement,
} from "./renderTypes";
import type { IBranchListEntry } from "../../state/selectors/selectBranches";
import type { TGraphNode } from "../../types/types";

export interface ICullBounds {
  minX: number;
  maxX: number;
  minY: number;
  maxY: number;
}

export interface ICullLayout {
  nodes: Record<string, TGraphNode>;
  edges: IRenderEdge[];
}

export interface ICullBaseline {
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

export const cullBaseline = (
  bounds: ICullBounds,
  layout: ICullLayout,
  labels: IRenderLabelPlacement[],
  icons: IRenderArchiveIcon[],
  branchesWithColorById: Record<
    string,
    { branch: IBranchListEntry; color: HexColor }
  >
): ICullBaseline => {
  const { nodeIds, edgeIds, labelKeys, iconIndices } = baselineElements(
    bounds,
    layout,
    labels,
    icons,
    branchesWithColorById
  );
  return { nodeIds, edgeIds, labelKeys, iconIndices };
};

export interface ICullInput {
  bounds: ICullBounds;
  layout: ReturnType<typeof buildGraphLayout>;
  labels: IRenderLabelPlacement[];
  icons: IRenderArchiveIcon[];
  branchesWithColorById: Record<
    string,
    { branch: IBranchListEntry; color: HexColor }
  >;
}

export interface ICulledBranch {
  edgeIds: string[];
  nodeIds: string[];
  labelKeys: string[];
  iconIndices: number[];
}

export interface ICulledGraph {
  order: string[];
  byBranch: Record<string, ICulledBranch>;
}

export interface IFlatProjection {
  nodes: TGraphNode[];
  edges: IRenderEdge[];
  labels: IRenderLabelPlacement[];
  icons: IRenderArchiveIcon[];
}

const emptyBranch = (): ICulledBranch => ({
  edgeIds: [],
  nodeIds: [],
  labelKeys: [],
  iconIndices: [],
});

export const cullGraph = ({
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

const keptSet = (
  culled: ICulledGraph,
  pick: (branch: ICulledBranch) => string[]
) => {
  const kept: Record<string, true> = Object.create(null);
  for (const branchId of culled.order) {
    for (const id of pick(culled.byBranch[branchId])) kept[id] = true;
  }
  return kept;
};

export const flatProjection = (
  culled: ICulledGraph,
  layout: ICullLayout,
  labels: IRenderLabelPlacement[],
  icons: IRenderArchiveIcon[]
): IFlatProjection => {
  const nodeIds = keptSet(culled, (branch) => branch.nodeIds);
  const edgeIds = keptSet(culled, (branch) => branch.edgeIds);
  const labelKeys = keptSet(culled, (branch) => branch.labelKeys);
  const iconIndices: Record<number, true> = {};
  for (const branchId of culled.order) {
    for (const index of culled.byBranch[branchId].iconIndices)
      iconIndices[index] = true;
  }
  return {
    nodes: Object.values(layout.nodes).filter((node) => node.id in nodeIds),
    edges: layout.edges.filter((edge) => edge.id in edgeIds),
    labels: labels.filter((label) => labelKey(label) in labelKeys),
    icons: icons.filter((_icon, index) => iconIndices[index]),
  };
};
