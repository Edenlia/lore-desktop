// SPDX-FileCopyrightText: 2026 Epic Games, Inc.
// SPDX-License-Identifier: MIT

import { expectTypeOf } from "vitest";

import { layerGroups } from "../../../components/RevisionsGraphConnected/layerGroups";
import { GraphNodeType } from "../../../types/types";
import {
  ARCHIVE_ICON_CONNECTOR_GAP,
  ARCHIVE_ICON_CORNER_RADIUS,
  ARCHIVE_ICON_GLYPH_SIZE,
  ARCHIVE_ICON_HALF_SIZE,
  ARCHIVE_ICON_Y_OFFSET,
  BASE_SCALE,
  GRAPH_WHITE,
  NODE_RADIUS,
  SYNCED_DOT_RADIUS_ICON,
} from "../constants";
import { cullGraph } from "../culling";
import { TEXT_ON_PERSONAL_BRANCH_HEX } from "../getColorFromString";
import { createAppearanceCache, labelKey } from "./appearanceCache";
import { buildAppearanceFixture } from "./appearanceFixture";
import { relativeEdgePath, toCssPath } from "../edgePath";
import {
  ARCHIVE_CONNECTOR_STROKE_WIDTH,
  buildEdgeProps,
  buildLabelNodeProps,
  buildLabelProps,
  buildNodeProps,
  archiveIconGeometry,
  edgeCssPath,
  posTransform,
} from "./elementProps";

import type { IArchiveIconGeometry } from "./elementProps";
import type { IBranchLabelProps } from "../../../components/RevisionsGraphConnected/BranchLabel";
import type { IEdgeProps } from "../../../components/RevisionsGraphConnected/GraphEdge";
import type { IBranchLabelNode, IRevisionNode } from "../../../types/types";

const PRESENTATION_ATTRS = [
  "color",
  "thickness",
  "isDashed",
  "fill",
  "stroke",
  "strokeWidth",
  "strokeDasharray",
];

describe("elementProps", () => {
  const {
    layout,
    layoutSwapped,
    appearanceLayout,
    appearanceLayoutSwapped,
    labels,
    labelsSwapped,
    ctx,
    cases,
    expected,
  } = buildAppearanceFixture();
  const cache = createAppearanceCache(appearanceLayout, ctx);
  const edgeById = Object.fromEntries(
    layout.edges.map((edge) => [edge.id, edge])
  );

  const revisionNode = (id: string): IRevisionNode => {
    const node = layout.nodes[id];
    if (node.type !== GraphNodeType.REVISION) throw new Error(id);
    return node;
  };
  const labelNode = (id: string): IBranchLabelNode => {
    const node = layout.nodes[id];
    if (node.type !== GraphNodeType.BRANCH_LABEL) throw new Error(id);
    return node;
  };
  const edgeProps = (edgeId: string) => {
    const edge = edgeById[edgeId];
    const appearance = cache.get("edge", edgeId);
    if (!appearance) throw new Error(edgeId);
    return buildEdgeProps(
      appearance,
      edge,
      layout.nodes[edge.from],
      layout.nodes[edge.to]
    );
  };
  const nodeProps = (nodeId: string) => {
    const appearance = cache.get("node", nodeId);
    if (!appearance || !("radius" in appearance)) throw new Error(nodeId);
    return buildNodeProps(appearance, revisionNode(nodeId));
  };
  const labelProps = (key: string) => {
    const label = labels.find((candidate) => labelKey(candidate) === key);
    const appearance = cache.get("label", key);
    if (!label || !appearance) throw new Error(key);
    return buildLabelProps(appearance, label);
  };

  it("an open-ended edge's props draw a straight line on its lane from the revision to openEndX", () => {
    const tip = edgeById[cases.edges.featureTip];
    const from = layout.nodes[tip.from];
    const openEnded = {
      ...tip,
      to: tip.from,
      toLane: tip.fromLane,
      openEndX: from.x - 200,
    };
    const appearance = cache.get("edge", cases.edges.featureTip);
    if (!appearance) throw new Error("edge");

    const props = buildEdgeProps(appearance, openEnded, from, from, from.y);

    expect(edgeCssPath(props.from, props.to, openEnded.shape, from.y)).toBe(
      toCssPath(`M ${from.x},0 L ${from.x - 200},0`)
    );
  });

  it("edge and label props carry the variables and no stroke, width, dash or fill attributes; node props keep fill and stroke; every fixture element's props equal the expected table; buildNodeProps returns exactly the pinned IGraphNodeProps keys; expectTypeOf shows GraphEdge and BranchLabel props declare no color, thickness, isDashed or fill member", () => {
    for (const [edgeId, want] of Object.entries(expected.edges)) {
      const props = edgeProps(edgeId);
      expect(props.appearance.vars["--edge-color"], edgeId).toBe(want.color);
      expect(props.appearance.vars["--edge-width"], edgeId).toBe(
        String(want.thickness / BASE_SCALE)
      );
      expect(props.appearance.vars["--edge-dash"], edgeId).toBe(
        want.dash ?? undefined
      );
      expect(props.curveShape, edgeId).toBe(edgeById[edgeId].shape);
      expect(props.from.id, edgeId).toBe(edgeById[edgeId].from);
      expect(props.to.id, edgeId).toBe(edgeById[edgeId].to);
      expect(props.ownerLaneY, edgeId).toBe(0);
      for (const attr of PRESENTATION_ATTRS) {
        expect(attr in props, `${edgeId} ${attr}`).toBe(false);
      }
    }

    for (const labelId of Object.values(cases.labels)) {
      const want = expected.labels[labelId];
      const props = labelProps(labelId);
      expect(props.appearance.vars["--label-fill"], labelId).toBe(want.color);
      expect(props.appearance.vars["--label-text"], labelId).toBe(
        want.contrastText ? TEXT_ON_PERSONAL_BRANCH_HEX : GRAPH_WHITE
      );
      expect(props.appearance.displayedName, labelId).toBe(want.displayedName);
      expect(props.laneY, labelId).toBe(0);
      for (const attr of [...PRESENTATION_ATTRS, "branchName"]) {
        expect(attr in props, `${labelId} ${attr}`).toBe(false);
      }
    }

    for (const [nodeId, want] of Object.entries(expected.nodes)) {
      const props = nodeProps(nodeId);
      expect(props.color, nodeId).toBe(want.color);
      expect(props.radius, nodeId).toBe(want.radius);
      expect(props.text, nodeId).toBe(want.text);
      expect(props.innerColor, nodeId).toBe(want.innerColor);
      expect(props.isPushed, nodeId).toBe(want.isPushed);
      expect(props.showDot, nodeId).toBe(want.showDot);
      expect(props.showRewindIcon, nodeId).toBe(want.showRewindIcon);
      expect(props.selected, nodeId).toBe(want.selected);
      expect(props.shape, nodeId).toBe(want.shape);
      expect(props.node.id, nodeId).toBe(nodeId);
      expect(Object.keys(props).sort(), nodeId).toEqual([
        "color",
        "innerColor",
        "isPushed",
        "laneY",
        "node",
        "radius",
        "selected",
        "shape",
        "showDot",
        "showRewindIcon",
        "text",
      ]);
    }

    const permanent = cache.get("node", cases.permanentLabel);
    if (!permanent || !("displayedName" in permanent)) throw new Error("label");
    const permanentProps = buildLabelNodeProps(
      permanent,
      labelNode(cases.permanentLabel)
    );
    expect(permanentProps.color).toBe(
      expected.labels[cases.permanentLabel].color
    );
    expect(permanentProps.labelAppearance).toBe(permanent);
    expect(Object.keys(permanentProps).sort()).toEqual([
      "color",
      "labelAppearance",
      "laneY",
      "node",
    ]);

    expectTypeOf<IEdgeProps>().not.toHaveProperty("color");
    expectTypeOf<IEdgeProps>().not.toHaveProperty("thickness");
    expectTypeOf<IEdgeProps>().not.toHaveProperty("isDashed");
    expectTypeOf<IEdgeProps>().not.toHaveProperty("fill");
    expectTypeOf<IBranchLabelProps>().not.toHaveProperty("color");
    expectTypeOf<IBranchLabelProps>().not.toHaveProperty("fill");
    expectTypeOf<IBranchLabelProps>().not.toHaveProperty("branchName");
  });

  it("laneY plus the translate that posTransform returns reproduces today's absolute coordinates for every revision node, permanent label node and floating label of the fixture; edge d equals toCssPath of the relative path", () => {
    const parseTranslate = (transform: string) => {
      const match = /^translate\((-?[\d.]+)px, (-?[\d.]+)px\)$/.exec(transform);
      if (!match) throw new Error(`not a translate: ${transform}`);
      return { x: Number(match[1]), y: Number(match[2]) };
    };
    const laneYOf = (branchId: string) => layout.branchRecords[branchId].laneY;

    expect(Object.values(layout.nodes).length).toBeGreaterThan(0);
    for (const node of Object.values(layout.nodes)) {
      const laneY = laneYOf(node.branchId);
      const local = parseTranslate(posTransform(node.x, node.y, laneY));
      expect(local.x, node.id).toBe(node.x);
      expect(local.y + laneY, node.id).toBe(node.y);
      expect(local.y, node.id).toBe(0);
    }
    expect(labels.length).toBeGreaterThan(0);
    for (const label of labels) {
      const laneY = laneYOf(label.branchId);
      const local = parseTranslate(posTransform(label.x, label.y, laneY));
      expect(local.x, labelKey(label)).toBe(label.x);
      expect(local.y + laneY, labelKey(label)).toBe(label.y);
    }
    expect(posTransform(10, 96, 48)).toBe("translate(10px, 48px)");
    expect(posTransform(10, 96, 0)).toBe("translate(10px, 96px)");

    for (const edge of layout.edges) {
      const from = layout.nodes[edge.from];
      const to = layout.nodes[edge.to];
      const ownerLaneY = laneYOf(edge.ownerBranchId);
      expect(edgeCssPath(from, to, edge.shape, ownerLaneY), edge.id).toBe(
        toCssPath(relativeEdgePath(from, to, edge.shape, ownerLaneY))
      );
      expect(edgeCssPath(from, to, edge.shape, ownerLaneY), edge.id).toMatch(
        /^path\("M [^\n]*"\)$/
      );
    }
  });

  it("laneY plus archiveIconGeometry places a centred rounded square, a solid connector ending at its top edge, the glyph centred in it, and the synced dot and badge on its corners, for every archive icon of the fixture", () => {
    const parseTranslate = (transform: string) => {
      const match = /^translate\((-?[\d.]+)px, (-?[\d.]+)px\)$/.exec(transform);
      if (!match) throw new Error(`not a translate: ${transform}`);
      return { x: Number(match[1]), y: Number(match[2]) };
    };
    const dotOffset =
      ARCHIVE_ICON_HALF_SIZE +
      ARCHIVE_CONNECTOR_STROKE_WIDTH / 2 -
      SYNCED_DOT_RADIUS_ICON / BASE_SCALE +
      1 / BASE_SCALE;

    expect(ARCHIVE_ICON_Y_OFFSET).toBe(
      NODE_RADIUS + ARCHIVE_ICON_CONNECTOR_GAP + ARCHIVE_ICON_HALF_SIZE
    );
    expect(ARCHIVE_CONNECTOR_STROKE_WIDTH).toBe(1 / BASE_SCALE);

    expect(layout.archiveIcons.length).toBeGreaterThan(0);
    for (const icon of layout.archiveIcons) {
      const laneY = layout.branchRecords[icon.anchorBranchId].laneY;
      const geometry = archiveIconGeometry(icon, laneY);
      const origin = parseTranslate(geometry.transform);
      const absolute = (point: { x: number; y: number }) => ({
        x: origin.x + point.x,
        y: origin.y + laneY + point.y,
      });
      expect(absolute(geometry.parts.box)).toEqual({
        x: icon.x - ARCHIVE_ICON_HALF_SIZE,
        y: icon.y - ARCHIVE_ICON_HALF_SIZE,
      });
      expect(geometry.parts.box.width).toBe(ARCHIVE_ICON_HALF_SIZE * 2);
      expect(geometry.parts.box.height).toBe(ARCHIVE_ICON_HALF_SIZE * 2);
      expect(geometry.parts.box.rx).toBe(ARCHIVE_ICON_CORNER_RADIUS);
      expect(absolute(geometry.parts.connectorTop)).toEqual({
        x: icon.x,
        y: icon.y - ARCHIVE_ICON_HALF_SIZE - ARCHIVE_ICON_CONNECTOR_GAP,
      });
      expect(absolute(geometry.parts.connectorBottom)).toEqual({
        x: icon.x,
        y: icon.y - ARCHIVE_ICON_HALF_SIZE,
      });
      expect(absolute(geometry.parts.glyph)).toEqual({
        x: icon.x - ARCHIVE_ICON_GLYPH_SIZE / 2,
        y: icon.y - ARCHIVE_ICON_GLYPH_SIZE / 2,
      });
      expect(geometry.parts.glyph.size).toBe(ARCHIVE_ICON_GLYPH_SIZE);
      expect(absolute(geometry.parts.syncedDot)).toEqual({
        x: icon.x + dotOffset,
        y: icon.y + dotOffset,
      });
      expect(absolute(geometry.parts.badge)).toEqual({
        x: icon.x + ARCHIVE_ICON_HALF_SIZE,
        y: icon.y - ARCHIVE_ICON_HALF_SIZE,
      });
      expect(Object.keys(geometry.parts).sort()).toEqual([
        "badge",
        "box",
        "connectorBottom",
        "connectorTop",
        "glyph",
        "syncedDot",
      ]);
    }
    const first = layout.archiveIcons[0];
    expect(archiveIconGeometry(first, 0).transform).toBe(
      `translate(${first.x}px, ${first.y}px)`
    );
  });

  it("element attrs no longer carry tracked or current; group descriptors do; between layout and layoutSwapped only the two swapped branches' group transforms differ, every node's, label's and icon's lane-relative transform and appearance values are equal, and only edges with an endpoint on those two branches change their d", () => {
    for (const edge of layout.edges) {
      const attrs = cache.get("edge", edge.id)?.attrs ?? {};
      expect("data-tracked" in attrs, edge.id).toBe(false);
      expect("data-current" in attrs, edge.id).toBe(false);
    }
    for (const label of labels) {
      const attrs = cache.get("label", labelKey(label))?.attrs ?? {};
      expect("data-tracked" in attrs, labelKey(label)).toBe(false);
      expect("data-current" in attrs, labelKey(label)).toBe(false);
    }
    const INFINITE = {
      minX: -Infinity,
      maxX: Infinity,
      minY: -Infinity,
      maxY: Infinity,
    };
    const groups = layerGroups(
      cullGraph({
        bounds: INFINITE,
        layout,
        labels,
        icons: layout.archiveIcons,
        branchesWithColorById: ctx.branchesWithColorById,
      }),
      layout.branchRecords,
      ctx.trackedBranchId,
      ctx.currentBranchId
    );
    for (const layer of ["edges", "nodes", "overlays"] as const) {
      expect(
        groups[layer].filter((g) => g.tracked).map((g) => g.branchId)
      ).toEqual(["main"]);
      expect(
        groups[layer].filter((g) => g.current).map((g) => g.branchId)
      ).toEqual(["personal-me"]);
    }

    const swappedColours: typeof ctx.branchesWithColorById =
      Object.create(null);
    for (const branch of layoutSwapped.branches) {
      swappedColours[branch.id] = {
        branch,
        color: ctx.branchesWithColorById[branch.id].color,
      };
    }
    const cacheSwapped = createAppearanceCache(appearanceLayoutSwapped, {
      ...ctx,
      branchesWithColorById: swappedColours,
    });
    const swappedIds = ["feature-t", "feature-u"];
    for (const branchId of Object.keys(layout.branchRecords)) {
      const before = layout.branchRecords[branchId].laneY;
      const after = layoutSwapped.branchRecords[branchId].laneY;
      if (swappedIds.includes(branchId)) {
        expect(after, branchId).not.toBe(before);
      } else {
        expect(after, branchId).toBe(before);
      }
    }
    expect(layoutSwapped.branchRecords["feature-t"].laneY).toBe(
      layout.branchRecords["feature-u"].laneY
    );

    const laneYOf = (records: typeof layout.branchRecords, branchId: string) =>
      records[branchId].laneY;
    for (const node of Object.values(layout.nodes)) {
      const swapped = layoutSwapped.nodes[node.id];
      expect(
        posTransform(
          swapped.x,
          swapped.y,
          laneYOf(layoutSwapped.branchRecords, swapped.branchId)
        ),
        node.id
      ).toBe(
        posTransform(
          node.x,
          node.y,
          laneYOf(layout.branchRecords, node.branchId)
        )
      );
      expect(cacheSwapped.get("node", node.id), node.id).toEqual(
        cache.get("node", node.id)
      );
    }
    expect(labelsSwapped.map(labelKey).sort()).toEqual(
      labels.map(labelKey).sort()
    );
    for (const label of labels) {
      const swapped = labelsSwapped.find(
        (candidate) => labelKey(candidate) === labelKey(label)
      );
      if (!swapped) throw new Error(labelKey(label));
      expect(
        posTransform(
          swapped.x,
          swapped.y,
          laneYOf(layoutSwapped.branchRecords, swapped.branchId)
        ),
        labelKey(label)
      ).toBe(
        posTransform(
          label.x,
          label.y,
          laneYOf(layout.branchRecords, label.branchId)
        )
      );
      expect(
        cacheSwapped.get("label", labelKey(label)),
        labelKey(label)
      ).toEqual(cache.get("label", labelKey(label)));
    }
    layout.archiveIcons.forEach((icon, index) => {
      const swapped = layoutSwapped.archiveIcons[index];
      expect(swapped.branchIds, String(index)).toEqual(icon.branchIds);
      expect(
        archiveIconGeometry(
          swapped,
          laneYOf(layoutSwapped.branchRecords, swapped.anchorBranchId)
        ),
        String(index)
      ).toEqual(
        archiveIconGeometry(
          icon,
          laneYOf(layout.branchRecords, icon.anchorBranchId)
        )
      );
    });
    expect(layoutSwapped.edges.map((edge) => edge.id).sort()).toEqual(
      layout.edges.map((edge) => edge.id).sort()
    );
    let changed = 0;
    for (const edge of layout.edges) {
      const swapped = layoutSwapped.edges.find(
        (candidate) => candidate.id === edge.id
      );
      if (!swapped) throw new Error(edge.id);
      const before = edgeCssPath(
        layout.nodes[edge.from],
        layout.nodes[edge.to],
        edge.shape,
        laneYOf(layout.branchRecords, edge.ownerBranchId)
      );
      const after = edgeCssPath(
        layoutSwapped.nodes[swapped.from],
        layoutSwapped.nodes[swapped.to],
        swapped.shape,
        laneYOf(layoutSwapped.branchRecords, swapped.ownerBranchId)
      );
      const touchesSwapped =
        swappedIds.includes(layout.nodes[edge.from].branchId) ||
        swappedIds.includes(layout.nodes[edge.to].branchId);
      if (!touchesSwapped) {
        expect(after, edge.id).toBe(before);
      } else if (after !== before) {
        changed += 1;
      }
      expect(cacheSwapped.get("edge", edge.id), edge.id).toEqual(
        cache.get("edge", edge.id)
      );
    }
    expect(changed).toBeGreaterThan(0);
  });

  it("archive icon geometry exposes exactly the six named parts", () => {
    expectTypeOf<keyof IArchiveIconGeometry["parts"]>().toEqualTypeOf<
      | "connectorTop"
      | "connectorBottom"
      | "box"
      | "glyph"
      | "syncedDot"
      | "badge"
    >();
  });
});
