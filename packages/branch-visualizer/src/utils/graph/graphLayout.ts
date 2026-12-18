// SPDX-FileCopyrightText: 2026 Epic Games, Inc.
// SPDX-License-Identifier: MIT

import { GraphNodeType } from "../../types/types";
import { isDefault } from "../isDefault";
import { isPersonal } from "../isPersonal";
import { CurveShape } from "./edgePath";
import { laneToY } from "./laneToY";
import {
  ARCHIVE_ICON_Y_OFFSET,
  BASE_SCALE,
  LABEL_MARGIN,
  LABEL_SLOTS,
  MIN_LANE_REUSE_GAP,
  NODE_DISTANCE,
  NODE_RADIUS,
  PILL_WIDTH,
} from "./layoutConstants";

import type {
  IBranchRenderRecord,
  IRenderArchiveIcon,
  IRenderEdge,
  IRenderLabelPlacement,
} from "./renderTypes";
import type { IBranchListEntry } from "../../state/selectors/selectBranches";
import type { ICurrentUser } from "../../state/selectors/selectUsers";
import type { IRevisionData } from "../../state/slices/revisionsSlice";
import type {
  IBranchLabelNode,
  IGraphEdge,
  IRevisionNode,
  TGraphNode,
} from "../../types/types";
import type { LoreBranchListEntryEventData } from "@lore-vcs/sdk/types/events";

export interface IBranchLanes {
  [branchId: string]: number | undefined;
}

interface IEdgesPerNode {
  [id: string]: { to: IGraphEdge[]; from: IGraphEdge[] };
}

interface IGap {
  midX: number;
  width: number;
  labelY: number;
  leftNodeId: string;
  halfExtent: number;
}

interface IResolvedParent {
  revisionId: string;
  // Archived branch IDs the walk skipped, in parent-to-descendant order.
  archivedChain: string[];
  // True only when every hop followed parent[0], which position cannot express.
  viaSpineOnly: boolean;
}

// Spine arrivals (parent[0]) into an already-resolved branch are dropped as
// redundant birth-point traversals; merge arrivals (parent[i>0]) are kept.
const resolveOneParentChain = (
  parentId: string,
  revisionsMap: { [id: string]: IRevisionData },
  branchesById: Record<string, IBranchListEntry>,
  archivedBranchIds: Set<string>,
  alreadyResolvedBranches: Set<string>,
  visitedRevisions: Set<string>,
  arrivedViaMergeParent: boolean,
  spineOnly: boolean
): IResolvedParent[] => {
  if (visitedRevisions.has(parentId)) {
    return [];
  }
  const parentRevision = revisionsMap[parentId];
  if (!parentRevision) {
    return [];
  }
  visitedRevisions.add(parentId);
  const nodeBranchId = parentRevision.metadata.branch;

  if (archivedBranchIds.has(nodeBranchId)) {
    const results: IResolvedParent[] = [];
    for (let i = 0; i < parentRevision.parent.length; i++) {
      const resolved = resolveOneParentChain(
        parentRevision.parent[i],
        revisionsMap,
        branchesById,
        archivedBranchIds,
        alreadyResolvedBranches,
        visitedRevisions,
        i > 0,
        spineOnly && i === 0
      );
      for (const r of resolved) {
        results.push({
          revisionId: r.revisionId,
          archivedChain: r.archivedChain.includes(nodeBranchId)
            ? r.archivedChain
            : [...r.archivedChain, nodeBranchId],
          viaSpineOnly: r.viaSpineOnly,
        });
      }
    }
    return results;
  }

  const branch = branchesById[nodeBranchId];
  if (!branch) {
    const results: IResolvedParent[] = [];
    for (let i = 0; i < parentRevision.parent.length; i++) {
      const resolved = resolveOneParentChain(
        parentRevision.parent[i],
        revisionsMap,
        branchesById,
        archivedBranchIds,
        alreadyResolvedBranches,
        visitedRevisions,
        i > 0,
        spineOnly && i === 0
      );
      results.push(...resolved);
    }
    return results;
  }
  if (alreadyResolvedBranches.has(nodeBranchId)) {
    if (!arrivedViaMergeParent) return [];
    return [
      {
        revisionId: parentRevision.revision,
        archivedChain: [],
        viaSpineOnly: spineOnly,
      },
    ];
  }
  alreadyResolvedBranches.add(nodeBranchId);
  return [
    {
      revisionId: parentRevision.revision,
      archivedChain: [],
      viaSpineOnly: spineOnly,
    },
  ];
};

// DFS emits deeper (older) merges first, so keeping the last occurrence per
// branch coalesces repeated same-branch merges to the newest.
const dedupLatestPerBranch = (
  emits: IResolvedParent[],
  revisionsMap: { [id: string]: IRevisionData }
): IResolvedParent[] => {
  if (emits.length <= 1) return emits;
  const lastIndexByBranch = new Map<string, number>();
  for (let i = 0; i < emits.length; i++) {
    const rev = revisionsMap[emits[i].revisionId];
    if (!rev) continue;
    lastIndexByBranch.set(rev.metadata.branch, i);
  }
  const kept = new Set(lastIndexByBranch.values());
  const deduped: IResolvedParent[] = [];
  for (let i = 0; i < emits.length; i++) {
    if (kept.has(i)) deduped.push(emits[i]);
  }
  return deduped;
};

// Blocks a later merge-parent walk from drawing a backward edge to a spine
// ancestor of an already-emitted revision: same branch plus its fork point.
const extendVisitedWithSameBranchAncestry = (
  startRevisionId: string,
  branchId: string,
  revisionsMap: { [id: string]: IRevisionData },
  visitedRevisions: Set<string>
): void => {
  const startRevision = revisionsMap[startRevisionId];
  if (!startRevision) return;
  let cursor = startRevision.parent[0];
  while (cursor) {
    if (visitedRevisions.has(cursor)) return;
    const revision = revisionsMap[cursor];
    if (!revision) return;
    visitedRevisions.add(cursor);
    if (revision.metadata.branch !== branchId) return;
    cursor = revision.parent[0];
  }
};

const resolveRenderableParents = (
  parentIds: string[],
  revisionsMap: { [id: string]: IRevisionData },
  branchesById: Record<string, IBranchListEntry>,
  archivedBranchIds: Set<string>
): IResolvedParent[] => {
  const resolvedBranches = new Set<string>();
  const visitedRevisions = new Set<string>();
  const resolved: IResolvedParent[] = [];
  for (let i = 0; i < parentIds.length; i++) {
    const r = resolveOneParentChain(
      parentIds[i],
      revisionsMap,
      branchesById,
      archivedBranchIds,
      resolvedBranches,
      visitedRevisions,
      i > 0,
      i === 0
    );
    const emits = i === 0 ? r : dedupLatestPerBranch(r, revisionsMap);
    resolved.push(...emits);
    for (const emit of emits) {
      const targetBranchId = revisionsMap[emit.revisionId]?.metadata.branch;
      if (targetBranchId) {
        extendVisitedWithSameBranchAncestry(
          emit.revisionId,
          targetBranchId,
          revisionsMap,
          visitedRevisions
        );
      }
    }
  }
  return resolved;
};

// The single place parents are decided: extents and edges both read this map,
// so they cannot disagree, and the walk (the layout's dominant cost) runs once
// per revision per rebuild.
export const resolveParentsByRevisionId = (
  revisionsMap: Record<string, IRevisionData>,
  branchesById: Record<string, IBranchListEntry>,
  hiddenArchivedBranchIds: Set<string>
): Map<string, IResolvedParent[]> => {
  const resolvedParentsByRevisionId = new Map<string, IResolvedParent[]>();
  for (const revision of Object.values(revisionsMap)) {
    if (!branchesById[revision.metadata.branch]) continue;
    resolvedParentsByRevisionId.set(
      revision.revision,
      resolveRenderableParents(
        revision.parent,
        revisionsMap,
        branchesById,
        hiddenArchivedBranchIds
      )
    );
  }
  return resolvedParentsByRevisionId;
};

interface IVisibleAncestorWalk {
  ancestor: IBranchListEntry | undefined;
  ancestorRevisionId: string | undefined;
  hiddenChain: string[];
}

const walkToVisibleAncestor = (
  startBranchId: string | undefined,
  startRevisionId: string | undefined,
  branchesById: Record<string, IBranchListEntry>,
  archivedBranches: Record<string, LoreBranchListEntryEventData>
): IVisibleAncestorWalk => {
  const hiddenChain: string[] = [];
  const visited = new Set<string>();
  let cursor = startBranchId;
  let cursorRevisionId = startRevisionId;
  while (cursor && !visited.has(cursor)) {
    visited.add(cursor);
    const visibleEntry = branchesById[cursor];
    if (visibleEntry) {
      return {
        ancestor: visibleEntry,
        ancestorRevisionId: cursorRevisionId,
        hiddenChain,
      };
    }
    const meta: LoreBranchListEntryEventData | undefined =
      archivedBranches[cursor];
    if (!meta) {
      return {
        ancestor: undefined,
        ancestorRevisionId: cursorRevisionId,
        hiddenChain,
      };
    }
    hiddenChain.unshift(cursor);
    cursorRevisionId = meta.stack[0]?.revision;
    cursor = meta.stack[0]?.branch;
  }
  return {
    ancestor: undefined,
    ancestorRevisionId: cursorRevisionId,
    hiddenChain,
  };
};

export interface IForkAnchor {
  anchorNodeId: string | undefined;
  hiddenChain: string[];
}

const branchLabelNodeId = (branchId: string) => `label:${branchId}`;

const findBranchLabelNode = (
  nodes: Record<string, TGraphNode>,
  branchId: string
): TGraphNode | undefined => nodes[branchLabelNodeId(branchId)];

// Fixed by the fork; never re-evaluated against the parent's current emptiness.
export const resolveForkAnchor = (
  branch: IBranchListEntry,
  nodes: Record<string, TGraphNode>,
  branchesById: Record<string, IBranchListEntry>,
  archivedBranches: Record<string, LoreBranchListEntryEventData>
): IForkAnchor => {
  const { ancestor, ancestorRevisionId, hiddenChain } = walkToVisibleAncestor(
    branch.stack[0]?.branch,
    branch.stack[0]?.revision,
    branchesById,
    archivedBranches
  );
  if (!ancestor) {
    return { anchorNodeId: undefined, hiddenChain };
  }
  const revisionNode = ancestorRevisionId
    ? nodes[ancestorRevisionId]
    : undefined;
  if (
    revisionNode?.type === GraphNodeType.REVISION &&
    revisionNode.branchId === ancestor.id
  ) {
    return { anchorNodeId: revisionNode.id, hiddenChain };
  }
  return {
    anchorNodeId: isLabelledBranchCandidate(ancestor)
      ? findBranchLabelNode(nodes, ancestor.id)?.id
      : undefined,
    hiddenChain,
  };
};

export const orderBranchesForLayout = (
  branches: IBranchListEntry[],
  currentUser: ICurrentUser | null
): IBranchListEntry[] => {
  const nonPersonalBranches: IBranchListEntry[] = [];
  const personalBranchesByParent = new Map<string, IBranchListEntry[]>();

  for (const branch of branches) {
    if (isPersonal(branch)) {
      const parentId = branch.stack[0]?.branch;
      if (parentId) {
        const siblings = personalBranchesByParent.get(parentId) ?? [];
        siblings.push(branch);
        personalBranchesByParent.set(parentId, siblings);
      }
    } else {
      nonPersonalBranches.push(branch);
    }
  }

  nonPersonalBranches.sort((a, b) => {
    if (isDefault(a)) return -1;
    if (isDefault(b)) return 1;
    return a.created - b.created;
  });

  for (const siblings of personalBranchesByParent.values()) {
    siblings.sort((a, b) => {
      if (currentUser) {
        const aIsCurrentUser = a.creator === currentUser.id;
        const bIsCurrentUser = b.creator === currentUser.id;

        if (aIsCurrentUser && !bIsCurrentUser) return -1;
        if (!aIsCurrentUser && bIsCurrentUser) return 1;
      }

      return a.created - b.created;
    });
  }

  const finalBranches: IBranchListEntry[] = [];

  for (const nonPersonalBranch of nonPersonalBranches) {
    finalBranches.push(nonPersonalBranch);

    const children = personalBranchesByParent.get(nonPersonalBranch.id);
    if (children) {
      finalBranches.push(...children);
    }
  }

  return finalBranches;
};

const hasOpenStart = (
  branch: IBranchListEntry,
  nodes: Record<string, TGraphNode>,
  branchesById: Record<string, IBranchListEntry>,
  archivedBranches: Record<string, LoreBranchListEntryEventData>
): boolean => {
  if (isDefault(branch) || nodes[branchLabelNodeId(branch.id)]) return false;
  if (!isLabelledBranchCandidate(branch)) return true;
  return !!walkToVisibleAncestor(
    branch.stack[0]?.branch,
    branch.stack[0]?.revision,
    branchesById,
    archivedBranches
  ).ancestor;
};

export interface IBranchExtent {
  minX: number;
  maxX: number;
}

export interface IBranchExtents {
  [branchId: string]: IBranchExtent | undefined;
}

export const computeBranchExtents = (
  nodes: Record<string, TGraphNode>,
  orderedBranches: IBranchListEntry[],
  revisionsMap: Record<string, IRevisionData>,
  branchesById: Record<string, IBranchListEntry>,
  archivedBranches: Record<string, LoreBranchListEntryEventData>,
  resolvedParentsByRevisionId: Map<string, IResolvedParent[]>
): IBranchExtents => {
  const extents: IBranchExtents = Object.create(null);

  const absorb = (branchId: string, x: number) => {
    const extent = extents[branchId];
    if (!extent) {
      extents[branchId] = { minX: x, maxX: x };
      return;
    }
    if (x < extent.minX) extent.minX = x;
    if (x > extent.maxX) extent.maxX = x;
  };

  // Every node in the map already belongs to a laid-out branch, by construction
  // of the node and label loops that fill it.
  for (const node of Object.values(nodes)) {
    absorb(node.branchId, node.x);
  }

  // A merge's horizontal run lies on the merged parent's lane or between lanes,
  // never on the merging child's, so only the parent's branch claims its span;
  // lane order is not known yet, so it claims it whichever lane ends up deeper.
  // Rendered revisions only. An edge-only revision has no node and getEdges
  // emits nothing for it, so its parents must not widen anyone's extent.
  for (const revision of Object.values(revisionsMap)) {
    const childNode = nodes[revision.revision];
    if (!childNode) continue;
    const branchId = childNode.branchId;
    const resolvedParents =
      resolvedParentsByRevisionId.get(revision.revision) ?? [];
    for (const { revisionId, viaSpineOnly } of resolvedParents) {
      const parentNode = nodes[revisionId];
      if (!parentNode) continue;
      const isMerge = !viaSpineOnly && parentNode.branchId !== branchId;
      if (isMerge) {
        absorb(parentNode.branchId, childNode.x);
      } else {
        absorb(branchId, parentNode.x);
      }
    }
  }

  // Via resolveForkAnchor so this matches where getEdges actually draws the
  // origin edge: when the branch point itself is not rendered the anchor is the
  // ancestor's label node, whose x a raw walkToVisibleAncestor would miss.
  for (const branch of orderedBranches) {
    const { anchorNodeId } = resolveForkAnchor(
      branch,
      nodes,
      branchesById,
      archivedBranches
    );
    const branchPointNode = anchorNodeId ? nodes[anchorNodeId] : undefined;
    if (!branchPointNode) continue;
    absorb(branch.id, branchPointNode.x);

    // The origin edge is a cross-lane connector too, so both ends claim its
    // span. When the child sits above its parent the horizontal run lies on the
    // parent's lane, from the anchor's x out to the label's. Relying on the
    // label offset being no wider than MIN_LANE_REUSE_GAP would make the
    // clearance a coincidence of two unrelated constants.
    const labelNode = nodes[branchLabelNodeId(branch.id)];
    if (labelNode && labelNode.branchId !== branchPointNode.branchId) {
      absorb(branchPointNode.branchId, labelNode.x);
    }
  }

  return extents;
};

const extendOpenStartsToLeftEdge = (
  extents: IBranchExtents,
  orderedBranches: IBranchListEntry[],
  nodes: Record<string, TGraphNode>,
  branchesById: Record<string, IBranchListEntry>,
  archivedBranches: Record<string, LoreBranchListEntryEventData>
): IBranchExtents => {
  for (const branch of orderedBranches) {
    const extent = extents[branch.id];
    if (extent && hasOpenStart(branch, nodes, branchesById, archivedBranches)) {
      extent.minX = Number.NEGATIVE_INFINITY;
    }
  }
  return extents;
};

interface IPlaceableBranch {
  branch: IBranchListEntry;
  extent: IBranchExtent;
  order: number;
}

export const assignBranchLanesByExtent = (
  orderedBranches: IBranchListEntry[],
  extents: IBranchExtents,
  branchesById: Record<string, IBranchListEntry>,
  archivedBranches: Record<string, LoreBranchListEntryEventData>
): IBranchLanes => {
  const lanes: IBranchLanes = Object.create(null);
  let placeable: IPlaceableBranch[] = [];

  for (let order = 0; order < orderedBranches.length; order++) {
    const branch = orderedBranches[order];
    const extent = extents[branch.id];
    if (extent) {
      placeable.push({ branch, extent, order });
    } else {
      lanes[branch.id] = 0;
    }
  }

  placeable.sort((a, b) =>
    a.extent.minX === b.extent.minX
      ? a.order - b.order
      : a.extent.minX - b.extent.minX
  );

  const trackedIdByPersonalId: Record<string, string> = Object.create(null);
  const personalByTrackedId: Record<string, IPlaceableBranch[][]> =
    Object.create(null);
  for (const entry of placeable) {
    if (!isPersonal(entry.branch)) continue;
    const { ancestor } = walkToVisibleAncestor(
      entry.branch.stack[0]?.branch,
      entry.branch.stack[0]?.revision,
      branchesById,
      archivedBranches
    );
    if (!ancestor || isPersonal(ancestor) || !extents[ancestor.id]) continue;
    trackedIdByPersonalId[entry.branch.id] = ancestor.id;
    const subLanes = (personalByTrackedId[ancestor.id] ??= []);
    const { minX } = entry.extent;
    const subLane =
      minX === Number.NEGATIVE_INFINITY
        ? undefined
        : subLanes.find(
            (entries) =>
              entries[entries.length - 1].extent.maxX + MIN_LANE_REUSE_GAP <
              minX
          );
    if (subLane) {
      subLane.push(entry);
    } else {
      subLanes.push([entry]);
    }
  }
  const firstOrder = (entries: IPlaceableBranch[]) =>
    Math.min(...entries.map(({ order }) => order));
  for (const subLanes of Object.values(personalByTrackedId)) {
    subLanes.sort((a, b) => firstOrder(a) - firstOrder(b));
  }
  placeable = placeable.filter(
    ({ branch }) => trackedIdByPersonalId[branch.id] === undefined
  );

  const occupantMaxX: number[] = [];
  const reservedByLane: IBranchExtent[][] = [];

  // Needs MIN_LANE_REUSE_GAP of clear space, not merely non-overlap: two
  // branches butted together on one lane render as a single track whose
  // colour changes, with nothing marking where one ends.
  const isClear = (lane: number, { minX, maxX }: IBranchExtent) =>
    (occupantMaxX[lane] === undefined ||
      occupantMaxX[lane] + MIN_LANE_REUSE_GAP < minX) &&
    !reservedByLane[lane]?.some(
      (reserved) =>
        maxX + MIN_LANE_REUSE_GAP >= reserved.minX &&
        reserved.maxX + MIN_LANE_REUSE_GAP >= minX
    );

  const personalFitsBelow = (trackedId: string, lane: number) =>
    (personalByTrackedId[trackedId] ?? []).every((entries, subLane) =>
      entries.every(({ extent }) => isClear(lane + 1 + subLane, extent))
    );

  const placePersonalBelow = (trackedId: string, lane: number) => {
    (personalByTrackedId[trackedId] ?? []).forEach((entries, subLane) => {
      for (const { branch, extent } of entries) {
        lanes[branch.id] = lane + 1 + subLane;
        (reservedByLane[lane + 1 + subLane] ??= []).push(extent);
      }
    });
  };

  // Pinned before the sweep rather than overridden after it, so the default
  // branch cannot end up sharing a lane with a branch it overlaps.
  //
  // Lane 0 is then reserved outright instead of being freed past the default
  // branch's last node. A branch packed after that node reads as a
  // continuation of the default branch — same lane, no connector when its fork
  // point is outside the loaded window — which is indistinguishable from a
  // commit on the default branch itself.
  const defaultIndex = placeable.findIndex(({ branch }) => isDefault(branch));
  if (defaultIndex >= 0) {
    const [pinned] = placeable.splice(defaultIndex, 1);
    lanes[pinned.branch.id] = 0;
    occupantMaxX[0] = Number.POSITIVE_INFINITY;
    placePersonalBelow(pinned.branch.id, 0);
  }

  const unplacedById: Record<string, IPlaceableBranch> = Object.create(null);
  for (const entry of placeable) {
    unplacedById[entry.branch.id] = entry;
  }
  const laidOutIds = new Set(
    orderedBranches.filter((b) => extents[b.id]).map((b) => b.id)
  );

  const place = ({ branch, extent }: IPlaceableBranch) => {
    // The lanes check keeps a duplicated default-branch entry off its pin.
    if (lanes[branch.id] !== undefined || !unplacedById[branch.id]) return;
    delete unplacedById[branch.id];

    const { ancestor } = walkToVisibleAncestor(
      branch.stack[0]?.branch,
      branch.stack[0]?.revision,
      branchesById,
      archivedBranches
    );
    // Child-below-parent needs the parent's lane first, and a child can sort
    // ahead of its parent (an open start sorts first). Placing out of minX order
    // is still collision-free: a lane only accepts a branch starting past
    // everything already on it.
    const pendingParent = ancestor
      ? unplacedById[trackedIdByPersonalId[ancestor.id] ?? ancestor.id]
      : undefined;
    if (pendingParent) place(pendingParent);

    // A parent with no extent renders nothing, so there is nothing to order
    // against; nor is there when the parent is not laid out at all. Both fall
    // back to the lowest free lane, as does the first branch reached in a stack
    // cycle (removal from unplacedById before recursing ends the cycle).
    const parentLane =
      ancestor && laidOutIds.has(ancestor.id) ? lanes[ancestor.id] : undefined;

    const highWater = Math.max(occupantMaxX.length, reservedByLane.length);
    let chosen = highWater;
    const scanFrom = parentLane === undefined ? 0 : parentLane + 1;
    const scanTo = extent.minX === Number.NEGATIVE_INFINITY ? 0 : highWater;
    // Strictly below the parent, then the nearest free lane to it.
    for (let lane = scanFrom; lane < scanTo; lane++) {
      if (isClear(lane, extent) && personalFitsBelow(branch.id, lane)) {
        chosen = lane;
        break;
      }
    }

    lanes[branch.id] = chosen;
    occupantMaxX[chosen] = extent.maxX;
    placePersonalBelow(branch.id, chosen);
  };

  for (const entry of placeable) {
    place(entry);
  }

  return lanes;
};

export const assignBranchLanesByOrder = (
  orderedBranches: IBranchListEntry[]
): IBranchLanes => {
  const lanes: IBranchLanes = Object.create(null);
  for (const [index, branch] of orderedBranches.entries()) {
    lanes[branch.id] = index;
  }
  return lanes;
};

// Keyed on the resolved ancestor, never raw stack[0].branch: a branch whose
// parent is a hidden archive anchors on the nearest visible ancestor's label,
// so it must be ordered after that ancestor or the label will not exist yet.
const topoSortLabelledBranches = (
  labelledBranches: IBranchListEntry[],
  branchesById: Record<string, IBranchListEntry>,
  archivedBranches: Record<string, LoreBranchListEntryEventData>
): IBranchListEntry[] => {
  const labelledIdSet = new Set(labelledBranches.map((b) => b.id));
  const sorted: IBranchListEntry[] = [];
  const processed = new Set<string>();
  let remaining = [...labelledBranches];
  const effectiveParentId = new Map<string, string | undefined>();
  for (const branch of labelledBranches) {
    const { ancestor } = walkToVisibleAncestor(
      branch.stack[0]?.branch,
      branch.stack[0]?.revision,
      branchesById,
      archivedBranches
    );
    effectiveParentId.set(branch.id, ancestor?.id);
  }

  while (remaining.length > 0) {
    const nextRemaining: IBranchListEntry[] = [];
    let progress = false;
    for (const branch of remaining) {
      const parentId = effectiveParentId.get(branch.id);
      if (
        !parentId ||
        parentId === branch.id ||
        !labelledIdSet.has(parentId) ||
        processed.has(parentId)
      ) {
        sorted.push(branch);
        processed.add(branch.id);
        progress = true;
      } else {
        nextRemaining.push(branch);
      }
    }
    remaining = nextRemaining;
    if (!progress) {
      // Cycle detected — push remaining as-is
      sorted.push(...remaining);
      break;
    }
  }
  return sorted;
};

// A self-referential stack entry is not a parent.
const isLabelledBranchCandidate = (branch: IBranchListEntry): boolean => {
  const parentBranchId = branch.stack[0]?.branch;
  return !!parentBranchId && parentBranchId !== branch.id;
};

const NO_PARENT_REVISION_ID = "0".repeat(64);

const isFirstRevision = (revision: IRevisionData) =>
  !revision.parent[0] || revision.parent[0] === NO_PARENT_REVISION_ID;

const findRootRevisionXByBranchId = (nodes: Record<string, TGraphNode>) => {
  const rootRevisionXByBranchId: Record<string, number> = Object.create(null);
  for (const node of Object.values(nodes)) {
    if (
      node.type !== GraphNodeType.REVISION ||
      !isFirstRevision(node.revision)
    ) {
      continue;
    }
    rootRevisionXByBranchId[node.branchId] = node.x;
  }
  return rootRevisionXByBranchId;
};

const assignRootBranchLabelNodes = (
  nodes: Record<string, TGraphNode>,
  laidOutBranchIds: Set<string>,
  branchesById: Record<string, IBranchListEntry>,
  rootRevisionXByBranchId: Record<string, number>
) => {
  for (const branch of Object.values(branchesById)) {
    if (isLabelledBranchCandidate(branch) || !laidOutBranchIds.has(branch.id)) {
      continue;
    }
    const rootX = rootRevisionXByBranchId[branch.id];
    if (rootX === undefined) {
      continue;
    }
    const labelNodeId = branchLabelNodeId(branch.id);
    nodes[labelNodeId] = {
      id: labelNodeId,
      branchId: branch.id,
      branchName: branch.displayName,
      branchCreated: branch.created,
      type: GraphNodeType.BRANCH_LABEL,
      lane: 0,
      y: 0,
      x: rootX - NODE_DISTANCE * Math.ceil(LABEL_SLOTS / 2),
    } as IBranchLabelNode;
  }
};

const assignBranchLabelNodes = (
  nodes: Record<string, TGraphNode>,
  laidOutBranchIds: Set<string>,
  archivedBranches: Record<string, LoreBranchListEntryEventData>,
  branchesById: Record<string, IBranchListEntry>
) => {
  const rootRevisionXByBranchId = findRootRevisionXByBranchId(nodes);
  assignRootBranchLabelNodes(
    nodes,
    laidOutBranchIds,
    branchesById,
    rootRevisionXByBranchId
  );
  const candidates = Object.values(branchesById).filter(
    isLabelledBranchCandidate
  );
  const sorted = topoSortLabelledBranches(
    candidates,
    branchesById,
    archivedBranches
  );

  for (const branch of sorted) {
    if (!laidOutBranchIds.has(branch.id)) {
      continue;
    }

    const { anchorNodeId } = resolveForkAnchor(
      branch,
      nodes,
      branchesById,
      archivedBranches
    );
    const anchorNode = anchorNodeId ? nodes[anchorNodeId] : undefined;
    if (!anchorNode) {
      continue;
    }

    const offset =
      anchorNode.type === GraphNodeType.BRANCH_LABEL
        ? NODE_DISTANCE * LABEL_SLOTS
        : NODE_DISTANCE * Math.ceil(LABEL_SLOTS / 2);
    const x = anchorNode.x + offset;
    const labelNodeId = branchLabelNodeId(branch.id);
    const branchLabelNode = {
      id: labelNodeId,
      branchId: branch.id,
      branchName: branch.displayName,
      branchCreated: branch.created,
      type: GraphNodeType.BRANCH_LABEL,
      lane: 0,
      y: 0,
      x,
    };
    nodes[branchLabelNode.id] = branchLabelNode as IBranchLabelNode;
  }
};

const getEdges = (
  revisionsMap: Record<string, IRevisionData>,
  nodes: Record<string, TGraphNode>,
  branchesById: Record<string, IBranchListEntry>,
  archivedBranches: Record<string, LoreBranchListEntryEventData>,
  resolvedParentsByRevisionId: Map<string, IResolvedParent[]>
) => {
  const edges: IRenderEdge[] = [];

  const firstRevisionNodeByBranchId = new Map<string, TGraphNode>();
  for (const node of Object.values(nodes)) {
    if (node.type === GraphNodeType.BRANCH_LABEL) {
      continue;
    }
    const leftmost = firstRevisionNodeByBranchId.get(node.branchId);
    if (!leftmost || node.x < leftmost.x) {
      firstRevisionNodeByBranchId.set(node.branchId, node);
    }
  }

  for (const revision of Object.values(revisionsMap)) {
    const branch = branchesById[revision.metadata.branch];
    if (!branch) {
      continue;
    }
    const resolvedParents =
      resolvedParentsByRevisionId.get(revision.revision) ?? [];
    for (let i = 0; i < resolvedParents.length; i++) {
      const {
        revisionId: nodeId,
        archivedChain,
        viaSpineOnly,
      } = resolvedParents[i];
      const childNode = nodes[revision.revision];
      if (!childNode) {
        continue;
      }
      const parentNode = nodes[nodeId];
      if (!parentNode) {
        continue;
      }
      const isFirstRevisionOnBranch =
        parentNode.branchId !== childNode.branchId;

      // Birth link is dropped; spine and origin edges are emitted per-branch below.
      if (isFirstRevisionOnBranch && viaSpineOnly) {
        continue;
      }

      // Keyed on the traversal, not on how many parents resolved: when the
      // spine parent is outside the loaded window only the merge parent
      // resolves, and a count-based check would call that a branch-out.
      const isMergeEdge =
        !viaSpineOnly && parentNode.branchId !== childNode.branchId;
      // Geometry derived from the semantics, never the reverse: an S-route is
      // what a merge needs when it arrives from a deeper lane.
      const isSShaped = isMergeEdge && childNode.lane > parentNode.lane;
      const edge: IRenderEdge = {
        id: `${revision.revision}-${nodeId}`,
        ownerBranchId: isMergeEdge ? parentNode.branchId : childNode.branchId,
        from: revision.revision,
        to: nodeId,
        fromLane: childNode.lane,
        toLane: parentNode.lane,
        shape: isSShaped ? CurveShape.S_SHAPE : CurveShape.L_SHAPE,
      };
      if (isMergeEdge) {
        edge.isMergeEdge = true;
      }
      if (archivedChain.length > 0) {
        edge.chain = archivedChain;
      }
      edges.push(edge);
    }
  }

  for (const node of Object.values(nodes)) {
    if (node.type !== GraphNodeType.BRANCH_LABEL) {
      continue;
    }
    const branch = branchesById[node.branchId];
    if (!branch) {
      continue;
    }
    // Belongs to the branch, not to parent resolution, which can come up empty.
    const firstRevisionNode = firstRevisionNodeByBranchId.get(node.branchId);
    if (firstRevisionNode) {
      edges.push({
        id: `${firstRevisionNode.id}-${node.id}`,
        ownerBranchId: node.branchId,
        from: firstRevisionNode.id,
        to: node.id,
        fromLane: firstRevisionNode.lane,
        toLane: node.lane,
        shape: CurveShape.L_SHAPE,
      });
    }
    if (!isLabelledBranchCandidate(branch)) {
      continue;
    }
    const { anchorNodeId, hiddenChain } = resolveForkAnchor(
      branch,
      nodes,
      branchesById,
      archivedBranches
    );
    const anchorNode = anchorNodeId ? nodes[anchorNodeId] : undefined;
    if (!anchorNode) {
      continue;
    }
    const edge: IRenderEdge = {
      id: `${node.id}-${anchorNode.id}`,
      ownerBranchId: node.branchId,
      from: node.id,
      to: anchorNode.id,
      fromLane: node.lane,
      toLane: anchorNode.lane,
      shape: CurveShape.L_SHAPE,
    };
    if (hiddenChain.length > 0) {
      edge.chain = hiddenChain;
    }
    edges.push(edge);
  }
  return edges;
};

const getOpenStartEdges = (
  nodes: Record<string, TGraphNode>,
  orderedBranches: IBranchListEntry[],
  branchesById: Record<string, IBranchListEntry>,
  archivedBranches: Record<string, LoreBranchListEntryEventData>
): IRenderEdge[] => {
  let minNodeX = Number.POSITIVE_INFINITY;
  const leftmostRevisionByBranchId: Record<string, TGraphNode> =
    Object.create(null);
  for (const node of Object.values(nodes)) {
    if (node.x < minNodeX) minNodeX = node.x;
    if (node.type !== GraphNodeType.REVISION) continue;
    const leftmost = leftmostRevisionByBranchId[node.branchId];
    if (!leftmost || node.x < leftmost.x) {
      leftmostRevisionByBranchId[node.branchId] = node;
    }
  }
  const edges: IRenderEdge[] = [];
  for (const branch of orderedBranches) {
    const leftmost = leftmostRevisionByBranchId[branch.id];
    if (
      !leftmost ||
      !hasOpenStart(branch, nodes, branchesById, archivedBranches)
    ) {
      continue;
    }
    edges.push({
      id: `${leftmost.id}-${leftmost.id}`,
      ownerBranchId: branch.id,
      from: leftmost.id,
      to: leftmost.id,
      fromLane: leftmost.lane,
      toLane: leftmost.lane,
      shape: CurveShape.L_SHAPE,
      openEndX: minNodeX - MIN_LANE_REUSE_GAP,
    });
  }
  return edges;
};

const getIsBranchingPoint = (
  node: IRevisionNode,
  branchPointRevisions: Set<string>
) => {
  return branchPointRevisions.has(node.revision.revision);
};

const isSyncNode = (
  node: IRevisionNode,
  nodeEdges: IEdgesPerNode[string],
  nodes: Record<string, TGraphNode>,
  branchesById: Record<string, IBranchListEntry>
) => {
  const nodeBranch = branchesById[node.branchId];
  if (!nodeBranch || !isPersonal(nodeBranch)) {
    return false;
  }

  const trackedBranchId = nodeBranch.stack[0]?.branch;
  if (!trackedBranchId) {
    return false;
  }

  const hasMergeFromNonTrackedBranch = nodeEdges.from.some((edge) => {
    const parentNode = nodes[edge.to];
    if (parentNode?.type !== GraphNodeType.REVISION) return false;

    const parentBranch = branchesById[parentNode.branchId];
    return (
      parentBranch &&
      !isPersonal(parentBranch) &&
      parentBranch.id !== trackedBranchId
    );
  });

  return !hasMergeFromNonTrackedBranch;
};

const getIsMergingPoint = (
  node: IRevisionNode,
  nodes: Record<string, TGraphNode>,
  edgesPerNode: IEdgesPerNode,
  branchesById: Record<string, IBranchListEntry>
) => {
  const nodeEdges = edgesPerNode[node.revision.revision];
  if (!nodeEdges || nodeEdges.from.length <= 1) {
    return false;
  }
  return !isSyncNode(node, nodeEdges, nodes, branchesById);
};
const assignBranchingNodes = (
  nodes: Record<string, TGraphNode>,
  edges: IGraphEdge[],
  branches: IBranchListEntry[],
  branchesById: Record<string, IBranchListEntry>
) => {
  const edgesPerNode: IEdgesPerNode = Object.create(null);
  const initEdgePerNode = (nodeId: string) => {
    edgesPerNode[nodeId] = edgesPerNode[nodeId] ?? { to: [], from: [] };
    return edgesPerNode[nodeId];
  };
  for (const edge of edges) {
    initEdgePerNode(edge.from).from.push(edge);
    initEdgePerNode(edge.to).to.push(edge);
  }
  // Pre-build set of branch-point revision IDs (O(B) once, instead of O(B) per node)
  const branchPointRevisions = new Set<string>();
  for (const branch of branches) {
    const rev = branch.stack[0]?.revision;
    if (rev && !isPersonal(branch)) {
      branchPointRevisions.add(rev);
    }
  }
  for (const node of Object.values(nodes)) {
    if (node.type !== GraphNodeType.REVISION) {
      continue;
    }
    node.isMergingPoint = getIsMergingPoint(
      node,
      nodes,
      edgesPerNode,
      branchesById
    );
    node.isBranchingPoint = getIsBranchingPoint(node, branchPointRevisions);
  }
};

// Only the fields read below: the main thread recomputes labels from the
// compact layout after a width change, without full revision nodes.
export type TLabelSourceNode =
  | Pick<
      IRevisionNode,
      "id" | "type" | "x" | "branchId" | "isBranchingPoint" | "isMergingPoint"
    >
  | Pick<IBranchLabelNode, "type">;

export const computeLabelPlacements = (
  nodes: Record<string, TLabelSourceNode> | TLabelSourceNode[],
  branchLanes: IBranchLanes,
  branches: IBranchListEntry[],
  labelInterval: number
): IRenderLabelPlacement[] => {
  const labels: IRenderLabelPlacement[] = [];

  // Pre-group revision nodes by branchId (O(R) once, instead of O(R) per branch).
  // REVISION-only: the branchNodes.length === 0 guard below depends on it.
  const revisionNodesByBranch: Record<
    string,
    Extract<TLabelSourceNode, { id: string }>[]
  > = Object.create(null);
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

type TAnchorInfo =
  | { kind: "revision"; revisionId: string }
  | { kind: "label"; parentBranchId: string };

// Must agree with resolveForkAnchor; edgeOnlyRevisions never become nodes.
const resolveAnchorInfo = (
  branch: IBranchListEntry,
  renderedRevisionBranchById: Map<string, string>,
  branchesById: Record<string, IBranchListEntry>,
  archivedBranches: Record<string, LoreBranchListEntryEventData>
): TAnchorInfo | undefined => {
  const { ancestor, ancestorRevisionId } = walkToVisibleAncestor(
    branch.stack[0]?.branch,
    branch.stack[0]?.revision,
    branchesById,
    archivedBranches
  );
  if (!ancestor) return undefined;
  if (
    ancestorRevisionId &&
    renderedRevisionBranchById.get(ancestorRevisionId) === ancestor.id
  ) {
    return { kind: "revision", revisionId: ancestorRevisionId };
  }
  return { kind: "label", parentBranchId: ancestor.id };
};

// Keys come from the resolved ancestor, never raw stack[0].branch. Built once
// per layout, not per revision — every input here is loop-invariant.
const buildCascadeReservationDepths = (
  labelledBranches: IBranchListEntry[],
  anchorInfoByBranchId: Map<string, TAnchorInfo>
): Map<string, number> => {
  // Array-valued: a label can have several children, and the deepest must win.
  const labelChildrenByParent = new Map<string, string[]>();
  const rootBranchIdsByRevision = new Map<string, string[]>();
  for (const b of labelledBranches) {
    const info = anchorInfoByBranchId.get(b.id);
    if (info?.kind === "label") {
      const children = labelChildrenByParent.get(info.parentBranchId) ?? [];
      children.push(b.id);
      labelChildrenByParent.set(info.parentBranchId, children);
    } else if (info?.kind === "revision") {
      const roots = rootBranchIdsByRevision.get(info.revisionId) ?? [];
      roots.push(b.id);
      rootBranchIdsByRevision.set(info.revisionId, roots);
    }
  }

  const depthByBranchId = new Map<string, number>();
  const deepestChainFrom = (branchId: string): number => {
    const cached = depthByBranchId.get(branchId);
    if (cached !== undefined) return cached;
    // Seed before recursing so a cyclic stack terminates instead of hanging.
    depthByBranchId.set(branchId, 1);
    let deepestChild = 0;
    for (const childId of labelChildrenByParent.get(branchId) ?? []) {
      deepestChild = Math.max(deepestChild, deepestChainFrom(childId));
    }
    const depth = 1 + deepestChild;
    depthByBranchId.set(branchId, depth);
    return depth;
  };

  const depths = new Map<string, number>();
  for (const [revisionId, rootIds] of rootBranchIdsByRevision) {
    let maxDepth = 0;
    for (const rootId of rootIds) {
      maxDepth = Math.max(maxDepth, deepestChainFrom(rootId));
    }
    depths.set(revisionId, maxDepth);
  }
  return depths;
};

// Shifts every node's X so a revision present in both previous and current
// builds keeps its previous X: the anchor when usable, else the newest overlap.
// Without overlap, seeds newest revision at X = 0.
const applyPositionOffset = (
  nodes: Record<string, TGraphNode>,
  revisions: IRevisionData[],
  previousPositions: Record<string, number> | undefined,
  anchorNodeId: string | undefined
) => {
  let referenceNode: TGraphNode | undefined;
  let referencePreviousX: number | undefined;

  if (
    previousPositions &&
    anchorNodeId !== undefined &&
    previousPositions[anchorNodeId] !== undefined &&
    nodes[anchorNodeId]
  ) {
    referenceNode = nodes[anchorNodeId];
    referencePreviousX = previousPositions[anchorNodeId];
  } else if (previousPositions) {
    // Last match in ascending-timestamp order = newest revision in overlap
    for (const revision of revisions) {
      const node = nodes[revision.revision];
      if (!node) continue;
      if (previousPositions[revision.revision] !== undefined) {
        referenceNode = node;
        referencePreviousX = previousPositions[revision.revision];
      }
    }
  }

  let offset: number;
  if (referenceNode !== undefined && referencePreviousX !== undefined) {
    offset = referencePreviousX - referenceNode.x;
  } else {
    let newestX = -Infinity;
    for (const revision of revisions) {
      const node = nodes[revision.revision];
      if (node && node.x > newestX) newestX = node.x;
    }
    offset = newestX === -Infinity ? 0 : -newestX;
  }

  if (offset === 0) return;
  for (const node of Object.values(nodes)) {
    node.x = node.x + offset;
  }
};

const computeArchiveIcons = (
  archivedBranches: Record<string, LoreBranchListEntryEventData>,
  nodes: Record<string, TGraphNode>,
  branchesById: Record<string, IBranchListEntry>,
  syncedBranchId: string | null,
  revealedArchivedSet: Set<string>,
  currentRevisionId: string | null
): IRenderArchiveIcon[] => {
  const archivedIds = Object.keys(archivedBranches);
  if (archivedIds.length === 0) return [];

  const groups = new Map<
    string,
    { ids: string[]; anchorNode: TGraphNode; revisionId: string }
  >();
  for (const id of archivedIds) {
    const meta = archivedBranches[id];
    if (!meta) continue;

    const immediateParentBranchId = meta.stack[0]?.branch;
    if (
      immediateParentBranchId &&
      archivedBranches[immediateParentBranchId] &&
      !branchesById[immediateParentBranchId]
    ) {
      continue;
    }

    const { anchorNodeId } = resolveForkAnchor(
      { ...meta, displayName: meta.name },
      nodes,
      branchesById,
      archivedBranches
    );
    let anchorNode = anchorNodeId ? nodes[anchorNodeId] : undefined;
    // Unlike a label, an icon still shows when the parent cannot be resolved.
    if (!anchorNode) {
      const branchPointRevisionId = meta.stack[0]?.revision;
      const revisionNode = branchPointRevisionId
        ? nodes[branchPointRevisionId]
        : undefined;
      if (revisionNode?.type === GraphNodeType.REVISION) {
        anchorNode = revisionNode;
      }
    }
    if (!anchorNode) continue;

    const groupKey = anchorNode.id;
    const existing = groups.get(groupKey);
    if (existing) {
      existing.ids.push(id);
    } else {
      groups.set(groupKey, {
        ids: [id],
        anchorNode,
        revisionId: anchorNode.id,
      });
    }
  }

  const icons: IRenderArchiveIcon[] = [];
  const syncedHidden =
    syncedBranchId !== null && !revealedArchivedSet.has(syncedBranchId);
  // Per-node dot wins when a rendered node exists; the icon only surfaces the dot when there is no node home for it.
  const currentRevisionHasNode =
    currentRevisionId !== null && nodes[currentRevisionId] !== undefined;
  // Dot lives on the topmost archive whose parent is visible — the only icon that exists when the synced branch's parent chain is also hidden.
  const syncDotTargetBranchId =
    syncedHidden && !currentRevisionHasNode
      ? (walkToVisibleAncestor(
          syncedBranchId,
          archivedBranches[syncedBranchId]?.stack[0]?.revision,
          branchesById,
          archivedBranches
        ).hiddenChain[0] ?? null)
      : null;
  for (const { ids, anchorNode, revisionId } of groups.values()) {
    ids.sort((a, b) => {
      const ca = archivedBranches[a].created;
      const cb = archivedBranches[b].created;
      if (ca !== cb) return ca - cb;
      return archivedBranches[a].name.localeCompare(archivedBranches[b].name);
    });
    icons.push({
      branchIds: ids,
      branchPointRevisionId: revisionId,
      x: anchorNode.x,
      y: anchorNode.y + ARCHIVE_ICON_Y_OFFSET,
      anchorBranchId: anchorNode.branchId,
      showSyncedDot:
        syncDotTargetBranchId !== null && ids.includes(syncDotTargetBranchId),
    });
  }
  return icons;
};

const buildBranchRecords = (
  branchOrder: string[],
  branchLanes: IBranchLanes
): Record<string, IBranchRenderRecord> => {
  const records: Record<string, IBranchRenderRecord> = Object.create(null);
  for (const branchId of branchOrder) {
    const lane = branchLanes[branchId] ?? 0;
    records[branchId] = { branchId, lane, laneY: laneToY(lane) };
  }
  return records;
};

const revealedArchivedBranchEntries = (
  revealedArchivedBranchIds: string[],
  archivedBranches: Record<string, LoreBranchListEntryEventData>,
  existingBranchIds: Set<string>
): IBranchListEntry[] => {
  const result: IBranchListEntry[] = [];
  for (const id of revealedArchivedBranchIds) {
    if (existingBranchIds.has(id)) continue;
    const meta = archivedBranches[id];
    if (!meta) continue;
    // displayName is the only field IBranchListEntry adds over the raw entry;
    // selectBranches sets it for active branches. The renderer applies the
    // archive_ prefix at the call site (Decision 6), so we keep raw `name` here.
    result.push({ ...meta, displayName: meta.name });
  }
  return result;
};

export interface IGraphLayoutOptions {
  // Branches with disjoint extents share a lane, each child below its parent.
  // Off: one lane per branch in orderBranchesForLayout order.
  reuseLanes?: boolean;
  anchorNodeId?: string;
}

export const buildGraphLayout = (
  revisions: IRevisionData[],
  branches: IBranchListEntry[],
  currentUser: ICurrentUser | null,
  edgeOnlyRevisions?: Record<string, IRevisionData>,
  previousPositions?: Record<string, number>,
  archivedBranches: Record<string, LoreBranchListEntryEventData> = {},
  revealedArchivedBranchIds: string[] = [],
  syncedBranchId: string | null = null,
  currentRevisionId: string | null = null,
  { reuseLanes = false, anchorNodeId }: IGraphLayoutOptions = {}
) => {
  const existingBranchIds = new Set(branches.map((b) => b.id));
  const revealedArchivedBranches = revealedArchivedBranchEntries(
    revealedArchivedBranchIds,
    archivedBranches,
    existingBranchIds
  );
  const allBranches: IBranchListEntry[] =
    revealedArchivedBranches.length === 0
      ? branches
      : [...branches, ...revealedArchivedBranches];

  const branchesById: Record<string, IBranchListEntry> = Object.create(null);
  for (const branch of allBranches) {
    branchesById[branch.id] = branch;
  }
  const orderedBranches = orderBranchesForLayout(allBranches, currentUser);
  const laidOutBranchIds = new Set(orderedBranches.map((b) => b.id));
  const revealedArchivedSet = new Set(revealedArchivedBranchIds);
  const hiddenArchivedBranchIds = new Set<string>();
  for (const id of Object.keys(archivedBranches)) {
    if (!revealedArchivedSet.has(id)) {
      hiddenArchivedBranchIds.add(id);
    }
  }
  const branchOrder = orderedBranches.map((branch) => branch.id);
  if (revisions.length === 0) {
    const emptyLanes = reuseLanes
      ? assignBranchLanesByExtent(
          orderedBranches,
          Object.create(null),
          branchesById,
          archivedBranches
        )
      : assignBranchLanesByOrder(orderedBranches);
    return {
      nodes: {},
      edges: [] as IRenderEdge[],
      branchLanes: emptyLanes,
      archiveIcons: [] as IRenderArchiveIcon[],
      branches: allBranches,
      branchOrder,
      branchRecords: buildBranchRecords(branchOrder, emptyLanes),
    };
  }
  const revisionsMap: { [id: string]: IRevisionData } = {
    ...edgeOnlyRevisions,
  };
  for (const revision of revisions) {
    revisionsMap[revision.revision] = { ...revision };
  }
  const resolvedParentsByRevisionId = resolveParentsByRevisionId(
    revisionsMap,
    branchesById,
    hiddenArchivedBranchIds
  );

  // Must match the node loop's filter exactly.
  const renderedRevisionBranchById = new Map<string, string>();
  for (const revision of revisions) {
    if (laidOutBranchIds.has(revision.metadata.branch)) {
      renderedRevisionBranchById.set(
        revision.revision,
        revision.metadata.branch
      );
    }
  }
  const labelledBranches = allBranches.filter(isLabelledBranchCandidate);
  const anchorInfoByBranchId = new Map<string, TAnchorInfo>();
  for (const branch of labelledBranches) {
    const info = resolveAnchorInfo(
      branch,
      renderedRevisionBranchById,
      branchesById,
      archivedBranches
    );
    if (info) {
      anchorInfoByBranchId.set(branch.id, info);
    }
  }
  const cascadeDepthByRevisionId = buildCascadeReservationDepths(
    labelledBranches,
    anchorInfoByBranchId
  );
  const nodes: Record<string, TGraphNode> = {};
  let nodeIndex = 0;
  for (const revision of revisions) {
    if (!laidOutBranchIds.has(revision.metadata.branch)) {
      continue;
    }
    const nodeId = revision.revision;
    nodes[nodeId] = {
      id: nodeId,
      revision: revision,
      y: 0,
      x: NODE_DISTANCE * nodeIndex,
      lane: 0,
      branchId: revision.metadata.branch,
      isBranchingPoint: false,
      isMergingPoint: false,
      type: GraphNodeType.REVISION,
    };
    nodeIndex = nodeIndex + 1;
    const cascadeDepth = cascadeDepthByRevisionId.get(nodeId) ?? 0;
    if (cascadeDepth > 0) {
      nodeIndex = nodeIndex + cascadeDepth * LABEL_SLOTS;
    }
  }
  assignBranchLabelNodes(
    nodes as Record<string, IRevisionNode>, // Safe casting at this point
    laidOutBranchIds,
    archivedBranches,
    branchesById
  );

  const branchLanes = reuseLanes
    ? assignBranchLanesByExtent(
        orderedBranches,
        extendOpenStartsToLeftEdge(
          computeBranchExtents(
            nodes,
            orderedBranches,
            revisionsMap,
            branchesById,
            archivedBranches,
            resolvedParentsByRevisionId
          ),
          orderedBranches,
          nodes,
          branchesById,
          archivedBranches
        ),
        branchesById,
        archivedBranches
      )
    : assignBranchLanesByOrder(orderedBranches);
  for (const node of Object.values(nodes)) {
    const lane = branchLanes[node.branchId] ?? 0;
    node.lane = lane;
    node.y = laneToY(lane);
  }

  const edges = getEdges(
    revisionsMap,
    nodes,
    branchesById,
    archivedBranches,
    resolvedParentsByRevisionId
  );
  assignBranchingNodes(nodes, edges, allBranches, branchesById);

  applyPositionOffset(nodes, revisions, previousPositions, anchorNodeId);
  if (reuseLanes) {
    edges.push(
      ...getOpenStartEdges(
        nodes,
        orderedBranches,
        branchesById,
        archivedBranches
      )
    );
  }

  const archiveIcons = computeArchiveIcons(
    archivedBranches,
    nodes,
    branchesById,
    syncedBranchId,
    revealedArchivedSet,
    currentRevisionId
  );

  return {
    edges,
    nodes,
    branchLanes,
    archiveIcons,
    branches: allBranches,
    branchOrder,
    branchRecords: buildBranchRecords(branchOrder, branchLanes),
  };
};
