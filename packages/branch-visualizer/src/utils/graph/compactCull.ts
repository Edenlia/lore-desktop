// SPDX-FileCopyrightText: 2026 Epic Games, Inc.
// SPDX-License-Identifier: MIT

import { labelKey } from "./appearance/appearanceCache";
import { S_SHAPE_Y_OFFSET } from "./constants";
import { edgeAt, nodeAt, nodeYAt } from "./graphView";

import type { ICullBounds, ICulledBranch, ICulledGraph } from "./culling";
import type { HexColor } from "./getColorFromString";
import type { IGraphView } from "./graphView";
import type { IRenderEdge, IRenderLabelPlacement } from "./renderTypes";
import type { IBranchListEntry } from "../../state/selectors/selectBranches";
import type { TGraphNode } from "../../types/types";

export interface ICompactCullInput {
  bounds: ICullBounds;
  view: IGraphView;
  labels: IRenderLabelPlacement[];
  branchesWithColorById: Record<
    string,
    { branch: IBranchListEntry; color: HexColor }
  >;
}

export interface ICompactCullResult {
  culled: ICulledGraph;
  // Culled nodes plus both endpoints of every culled edge, which renderEdge
  // and the appearance cache read even when off-screen.
  nodes: Record<string, TGraphNode>;
  edgesById: Record<string, IRenderEdge>;
}

const emptyBranch = (): ICulledBranch => ({
  edgeIds: [],
  nodeIds: [],
  labelKeys: [],
  iconIndices: [],
});

// cullGraph over the typed arrays: same predicates, same iteration order and
// the same doubles, so the same ids in the same order.
export const cullCompactGraph = ({
  bounds,
  view,
  labels,
  branchesWithColorById,
}: ICompactCullInput): ICompactCullResult => {
  const { compact, branchRecords, archiveIcons } = view;
  const { minX, maxX, minY, maxY } = bounds;
  const coloured = Uint8Array.from(compact.branchIds, (branchId) =>
    branchesWithColorById[branchId] ? 1 : 0
  );
  const nodes: Record<string, TGraphNode> = Object.create(null);
  const edgesById: Record<string, IRenderEdge> = Object.create(null);
  const byBranch: Record<string, ICulledBranch> = Object.create(null);
  const branchOf = (branchId: string): ICulledBranch | null => {
    if (!(branchId in branchRecords)) return null;
    return (byBranch[branchId] ??= emptyBranch());
  };
  const keepNode = (slot: number) => {
    const node = nodeAt(view, slot);
    nodes[node.id] = node;
    return node;
  };

  const { nodeX, nodeBranch } = compact;
  for (let slot = 0; slot < nodeX.length; slot++) {
    const x = nodeX[slot];
    if (x < minX || x > maxX || !coloured[nodeBranch[slot]]) continue;
    const y = nodeYAt(view, slot);
    if (y < minY || y > maxY) continue;
    const node = keepNode(slot);
    branchOf(node.branchId)?.nodeIds.push(node.id);
  }

  const { edgeFrom, edgeTo, edgeOwner } = compact;
  for (let index = 0; index < edgeFrom.length; index++) {
    const from = edgeFrom[index];
    const to = edgeTo[index];
    if (!coloured[nodeBranch[from]] || !coloured[nodeBranch[to]]) continue;
    const fromX = nodeX[from];
    const toX = compact.edgeExtras[index]?.openEndX ?? nodeX[to];
    if (Math.min(fromX, toX) > maxX || Math.max(fromX, toX) < minX) continue;
    const fromY = nodeYAt(view, from);
    const toY = nodeYAt(view, to);
    if (
      Math.min(fromY, toY) - S_SHAPE_Y_OFFSET > maxY ||
      Math.max(fromY, toY) + S_SHAPE_Y_OFFSET < minY
    ) {
      continue;
    }
    const edge = edgeAt(view, index);
    edgesById[edge.id] = edge;
    keepNode(from);
    keepNode(to);
    branchOf(compact.branchIds[edgeOwner[index]])?.edgeIds.push(edge.id);
  }

  for (const label of labels) {
    if (
      label.x >= minX &&
      label.x <= maxX &&
      label.y >= minY &&
      label.y <= maxY &&
      branchesWithColorById[label.branchId]
    ) {
      branchOf(label.branchId)?.labelKeys.push(labelKey(label));
    }
  }

  archiveIcons.forEach((icon, index) => {
    if (icon.x >= minX && icon.x <= maxX && icon.y >= minY && icon.y <= maxY) {
      branchOf(icon.anchorBranchId)?.iconIndices.push(index);
    }
  });

  return {
    culled: {
      order: view.branchOrder.filter((branchId) => branchId in byBranch),
      byBranch,
    },
    nodes,
    edgesById,
  };
};
