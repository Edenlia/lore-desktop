// SPDX-FileCopyrightText: 2026 Epic Games, Inc.
// SPDX-License-Identifier: MIT

import { GraphNodeType } from "../../../types/types";
import { isPersonal } from "../../isPersonal";
import { BASE_SCALE } from "../constants";
import { isSyncIntoPersonalBranchEdge } from "../edgeSemantics";
import { ARCHIVED_LINEAGE_HEX, REWIND_EDGE_HEX } from "../getColorFromString";
import { getDashArray } from "../getDashArray";

import type { IBranchListEntry } from "../../../state/selectors/selectBranches";
import type { TGraphNode } from "../../../types/types";
import type { HexColor } from "../getColorFromString";
import type { IRenderEdge } from "../renderTypes";
import type { LoreBranchListEntryEventData } from "@lore-vcs/sdk/types/events";

export type TTranslate = (key: string, options?: { name: string }) => string;

export interface IEdgeAppearanceContext {
  branchesWithColorById: Record<
    string,
    { branch: IBranchListEntry; color: HexColor }
  >;
  trackedBranchId: string | null;
  skippedRevisionIds: Set<string>;
  rewoundRevisionIds: Set<string>;
  revealedArchivedBranchIds: Record<string, true>;
  archivedBranches: Record<string, LoreBranchListEntryEventData>;
  otherUsersPersonalBranchIds: Record<string, true>;
  t: TTranslate;
  menuEnabled: boolean;
  switchEnabled: boolean;
  selectEnabled: boolean;
}

export interface IEdgeVars {
  "--edge-color": HexColor;
  "--edge-width": string;
  "--edge-dash"?: string;
}

export type TSemanticAttrs = Record<string, "">;

export const semanticAttrs = (
  flags: Record<string, boolean>
): TSemanticAttrs => {
  const attrs: TSemanticAttrs = {};
  for (const [name, on] of Object.entries(flags)) {
    if (on) attrs[name] = "";
  }
  return attrs;
};

export interface IEdgeAppearance {
  vars: IEdgeVars;
  attrs: TSemanticAttrs;
  color: HexColor;
  thickness: number;
  isDashed: boolean;
  isArchivedLineage: boolean;
  isSyncIntoPersonalBranch: boolean;
  tooltipBranchName: string | undefined;
  tooltipBranchNames: string[] | undefined;
  interactive: boolean;
  clickable: boolean;
}

const TRACKED_THICKNESS = 4;
const DEFAULT_THICKNESS = 2;
const THIN_THICKNESS = 1;

export const resolveEdgeAppearance = (
  edge: IRenderEdge,
  fromNode: TGraphNode,
  toNode: TGraphNode,
  ctx: IEdgeAppearanceContext
): IEdgeAppearance | null => {
  const owner = ctx.branchesWithColorById[edge.ownerBranchId];
  const fromEntry = ctx.branchesWithColorById[fromNode.branchId];
  const toEntry = ctx.branchesWithColorById[toNode.branchId];
  if (!owner || !fromEntry || !toEntry) return null;

  const isArchivedLineage = (edge.chain?.length ?? 0) > 0;
  const isOpenStart = edge.openEndX !== undefined;
  const isSameBranchEdge = fromNode.branchId === toNode.branchId;
  const isOnTrackedBranch = ctx.trackedBranchId === edge.ownerBranchId;
  const isEdgeSkipped =
    !isOpenStart &&
    isSameBranchEdge &&
    toNode.type === GraphNodeType.REVISION &&
    (ctx.skippedRevisionIds.has(edge.from) ||
      ctx.skippedRevisionIds.has(edge.to) ||
      ctx.rewoundRevisionIds.has(edge.from) ||
      ctx.rewoundRevisionIds.has(edge.to));

  const color = isArchivedLineage
    ? ARCHIVED_LINEAGE_HEX
    : isEdgeSkipped
      ? REWIND_EDGE_HEX
      : owner.color;

  const isSyncIntoPersonalBranch = isSyncIntoPersonalBranchEdge(
    edge,
    fromEntry.branch,
    toEntry.branch
  );

  let thickness = DEFAULT_THICKNESS;
  if (isArchivedLineage) {
    thickness = THIN_THICKNESS;
  } else if (isOnTrackedBranch) {
    thickness = TRACKED_THICKNESS;
  } else if (isPersonal(owner.branch)) {
    thickness = THIN_THICKNESS;
  }

  const isDashed =
    isArchivedLineage || isEdgeSkipped || isSyncIntoPersonalBranch;

  let tooltipBranchName: string | undefined = owner.branch.displayName;
  let tooltipBranchNames: string[] | undefined;
  if (isArchivedLineage && edge.chain) {
    tooltipBranchNames = edge.chain.map((id) =>
      ctx.t("archive.displayName", {
        name: ctx.archivedBranches[id]?.name ?? id,
      })
    );
    tooltipBranchName = undefined;
  } else if (edge.ownerBranchId in ctx.revealedArchivedBranchIds) {
    tooltipBranchName = ctx.t("archive.displayName", {
      name: owner.branch.name,
    });
  }
  if (isSyncIntoPersonalBranch) {
    tooltipBranchName = undefined;
  }

  const isOtherUsersPersonal =
    edge.ownerBranchId in ctx.otherUsersPersonalBranchIds;
  const interactive =
    ctx.menuEnabled && !isArchivedLineage && !isOtherUsersPersonal;
  const clickable =
    (ctx.menuEnabled || ctx.switchEnabled || ctx.selectEnabled) &&
    !isOtherUsersPersonal &&
    !isArchivedLineage;
  const isRevealedArchived =
    edge.ownerBranchId in ctx.revealedArchivedBranchIds;
  const vars: IEdgeVars = {
    "--edge-color": color,
    "--edge-width": String(thickness / BASE_SCALE),
  };
  if (isDashed) {
    vars["--edge-dash"] = getDashArray(thickness);
  }

  return {
    vars,
    attrs: semanticAttrs({
      "data-personal": isPersonal(owner.branch),
      "data-archived-lineage": isArchivedLineage,
      "data-skipped": isEdgeSkipped,
      "data-sync-into-personal": isSyncIntoPersonalBranch,
      "data-revealed-archived": isRevealedArchived,
      "data-same-branch": isSameBranchEdge,
      "data-interactive": interactive,
      "data-open-start": isOpenStart,
    }),
    color,
    thickness,
    isDashed,
    isArchivedLineage,
    isSyncIntoPersonalBranch,
    tooltipBranchName,
    tooltipBranchNames,
    interactive,
    clickable,
  };
};
