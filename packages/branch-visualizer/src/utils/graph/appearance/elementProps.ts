// SPDX-FileCopyrightText: 2026 Epic Games, Inc.
// SPDX-License-Identifier: MIT

import {
  ARCHIVE_ICON_CONNECTOR_GAP,
  ARCHIVE_ICON_CORNER_RADIUS,
  ARCHIVE_ICON_GLYPH_SIZE,
  ARCHIVE_ICON_HALF_SIZE,
  BASE_SCALE,
  SYNCED_DOT_RADIUS_ICON,
} from "../constants";
import { relativeEdgePath, toCssPath } from "../edgePath";

import type { IBranchLabelProps } from "../../../components/RevisionsGraphConnected/BranchLabel";
import type { IEdgeProps } from "../../../components/RevisionsGraphConnected/GraphEdge";
import type { IGraphNodeProps } from "../../../components/RevisionsGraphConnected/GraphNode";
import type {
  IBranchLabelNode,
  IRevisionNode,
  TGraphNode,
} from "../../../types/types";
import type { CurveShape } from "../edgePath";
import type {
  IRenderArchiveIcon,
  IRenderEdge,
  IRenderLabelPlacement,
} from "../renderTypes";
import type { IEdgeAppearance } from "./edgeAppearance";
import type { ILabelAppearance } from "./labelAppearance";
import type { INodeAppearance } from "./nodeAppearance";

export type TEdgeElementProps = Omit<IEdgeProps, "onRightClick">;
export type TLabelElementProps = Omit<
  IBranchLabelProps,
  "onClick" | "onRightClick" | "onDoubleClick"
>;

export const buildNodeProps = (
  appearance: INodeAppearance,
  node: IRevisionNode,
  laneY = 0
): IGraphNodeProps => ({
  node,
  color: appearance.color,
  radius: appearance.radius,
  text: appearance.text,
  innerColor: appearance.innerColor,
  isPushed: appearance.isPushed,
  showDot: appearance.showDot,
  showRewindIcon: appearance.showRewindIcon,
  selected: appearance.selected,
  shape: appearance.shape,
  laneY,
});

export const buildLabelNodeProps = (
  appearance: ILabelAppearance,
  node: IBranchLabelNode,
  laneY = 0
): IGraphNodeProps => ({
  node,
  color: appearance.color,
  laneY,
  labelAppearance: appearance,
});

export const buildEdgeProps = (
  appearance: IEdgeAppearance,
  edge: IRenderEdge,
  from: TGraphNode,
  to: TGraphNode,
  ownerLaneY = 0
): TEdgeElementProps => ({
  from,
  to: edge.openEndX === undefined ? to : { ...to, x: edge.openEndX },
  appearance,
  curveShape: edge.shape,
  ownerLaneY,
});

export const buildLabelProps = (
  appearance: ILabelAppearance,
  label: IRenderLabelPlacement,
  laneY = 0
): TLabelElementProps => ({
  appearance,
  x: label.x,
  y: label.y,
  maxWidth: label.maxWidth,
  laneY,
});

export const posTransform = (x: number, y: number, laneY: number): string =>
  `translate(${x}px, ${y - laneY}px)`;

export const edgeCssPath = (
  from: TGraphNode,
  to: TGraphNode,
  shape: CurveShape,
  ownerLaneY: number
): string => toCssPath(relativeEdgePath(from, to, shape, ownerLaneY));

export interface IArchiveIconGeometry {
  transform: string;
  parts: {
    connectorTop: { x: number; y: number };
    connectorBottom: { x: number; y: number };
    box: { x: number; y: number; width: number; height: number; rx: number };
    glyph: { x: number; y: number; size: number };
    syncedDot: { x: number; y: number };
    badge: { x: number; y: number };
  };
}

export const ARCHIVE_CONNECTOR_THICKNESS = 1;
export const ARCHIVE_CONNECTOR_STROKE_WIDTH =
  ARCHIVE_CONNECTOR_THICKNESS / BASE_SCALE;
const SYNCED_DOT_DIAGONAL_OFFSET = 1 / BASE_SCALE;
const SYNCED_DOT_OFFSET =
  ARCHIVE_ICON_HALF_SIZE +
  ARCHIVE_CONNECTOR_STROKE_WIDTH / 2 -
  SYNCED_DOT_RADIUS_ICON / BASE_SCALE +
  SYNCED_DOT_DIAGONAL_OFFSET;

export const archiveIconGeometry = (
  icon: IRenderArchiveIcon,
  laneY: number
): IArchiveIconGeometry => ({
  transform: posTransform(icon.x, icon.y, laneY),
  parts: {
    connectorTop: {
      x: 0,
      y: -ARCHIVE_ICON_HALF_SIZE - ARCHIVE_ICON_CONNECTOR_GAP,
    },
    connectorBottom: { x: 0, y: -ARCHIVE_ICON_HALF_SIZE },
    box: {
      x: -ARCHIVE_ICON_HALF_SIZE,
      y: -ARCHIVE_ICON_HALF_SIZE,
      width: ARCHIVE_ICON_HALF_SIZE * 2,
      height: ARCHIVE_ICON_HALF_SIZE * 2,
      rx: ARCHIVE_ICON_CORNER_RADIUS,
    },
    glyph: {
      x: -ARCHIVE_ICON_GLYPH_SIZE / 2,
      y: -ARCHIVE_ICON_GLYPH_SIZE / 2,
      size: ARCHIVE_ICON_GLYPH_SIZE,
    },
    syncedDot: { x: SYNCED_DOT_OFFSET, y: SYNCED_DOT_OFFSET },
    badge: { x: ARCHIVE_ICON_HALF_SIZE, y: -ARCHIVE_ICON_HALF_SIZE },
  },
});
