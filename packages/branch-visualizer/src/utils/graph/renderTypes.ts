// SPDX-FileCopyrightText: 2026 Epic Games, Inc.
// SPDX-License-Identifier: MIT

import type {
  IArchiveIcon,
  IGraphEdge,
  ILabelPlacement,
} from "../../types/types";

export interface IRenderEdge extends IGraphEdge {
  id: string;
  ownerBranchId: string;
  openEndX?: number;
}

export interface IRenderArchiveIcon extends IArchiveIcon {
  anchorBranchId: string;
}

export interface IRenderLabelPlacement extends ILabelPlacement {
  leftNodeId: string;
}

export interface IBranchRenderRecord {
  branchId: string;
  lane: number;
  laneY: number;
}
