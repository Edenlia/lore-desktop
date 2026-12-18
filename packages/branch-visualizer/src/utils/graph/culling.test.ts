// SPDX-FileCopyrightText: 2026 Epic Games, Inc.
// SPDX-License-Identifier: MIT

import { labelKey } from "./appearance/appearanceCache";
import {
  buildAppearanceFixture,
  makeBranch,
  makeRevision,
} from "./appearance/appearanceFixture";
import { S_SHAPE_Y_OFFSET } from "./constants";
import { cullBaseline, cullGraph, flatProjection } from "./culling";
import { buildGraphLayout } from "./graphLayout";

import type {
  ICullBounds,
  ICulledBranch,
  ICulledGraph,
  ICullInput,
} from "./culling";
import type { IBranchListEntry } from "../../state/selectors/selectBranches";

const INFINITE: ICullBounds = {
  minX: -Infinity,
  maxX: Infinity,
  minY: -Infinity,
  maxY: Infinity,
};

describe("cullBaseline", () => {
  const { layout, labels, ctx, cases } = buildAppearanceFixture();
  const colours = ctx.branchesWithColorById;
  const nodes = layout.nodes;
  const around = (ids: string[]): ICullBounds => ({
    minX: Math.min(...ids.map((id) => nodes[id].x)),
    maxX: Math.max(...ids.map((id) => nodes[id].x)),
    minY: Math.min(...ids.map((id) => nodes[id].y)),
    maxY: Math.max(...ids.map((id) => nodes[id].y)),
  });
  const cull = (bounds: ICullBounds, colourMap = colours) =>
    cullBaseline(bounds, layout, labels, layout.archiveIcons, colourMap);

  it("cullBaseline equals the old node, edge, label and icon predicates at every boundary; a position-visible node or floating label whose branch has no colour entry is not in nodeIds or labelKeys (today's render-time filter moves here); an edge with a missing endpoint or an endpoint branch without a colour entry is dropped; a cross-lane edge whose owner lane is off-screen but whose far endpoint is in view is kept", () => {
    const everything = cull(INFINITE);
    expect(everything.nodeIds.sort()).toEqual(Object.keys(nodes).sort());
    expect(everything.edgeIds.sort()).toEqual(
      layout.edges.map((edge) => edge.id).sort()
    );
    expect(everything.labelKeys.sort()).toEqual(labels.map(labelKey).sort());
    expect(everything.iconIndices).toEqual([0, 1]);

    const r2 = nodes.r2;
    const onlyR2 = cull(around(["r2"]));
    expect(onlyR2.nodeIds).toEqual(["r2"]);
    const justOutside = cull({ ...around(["r2"]), maxX: r2.x - 1 });
    expect(justOutside.nodeIds).toEqual([]);
    expect(
      cull({ minX: r2.x, maxX: r2.x, minY: r2.y + 1, maxY: r2.y + 1 }).nodeIds
    ).toEqual([]);

    const r2r1 = layout.edges.find(
      (edge) => edge.id === cases.edges.trackedSolid
    );
    if (!r2r1) throw new Error("edge");
    const edgeBox = around([r2r1.from, r2r1.to]);
    const edgeBelow = {
      minX: edgeBox.minX,
      maxX: edgeBox.maxX,
      minY: edgeBox.maxY + S_SHAPE_Y_OFFSET,
      maxY: edgeBox.maxY + S_SHAPE_Y_OFFSET + 10,
    };
    expect(cull(edgeBelow).edgeIds).toContain(r2r1.id);
    expect(
      cull({ ...edgeBelow, minY: edgeBelow.minY + 1 }).edgeIds
    ).not.toContain(r2r1.id);
    expect(
      cull({ ...edgeBox, minX: edgeBox.maxX + 1, maxX: edgeBox.maxX + 10 })
        .edgeIds
    ).not.toContain(r2r1.id);

    const mainLabel = labels.find(
      (label) => labelKey(label) === cases.labels.main
    );
    if (!mainLabel) throw new Error("label");
    const labelPoint = {
      minX: mainLabel.x,
      maxX: mainLabel.x,
      minY: mainLabel.y,
      maxY: mainLabel.y,
    };
    expect(cull(labelPoint).labelKeys).toContain(cases.labels.main);
    expect(
      cull({ ...labelPoint, minX: mainLabel.x + 0.5 }).labelKeys
    ).not.toContain(cases.labels.main);

    const icon = layout.archiveIcons[1];
    const iconPoint = {
      minX: icon.x,
      maxX: icon.x,
      minY: icon.y,
      maxY: icon.y,
    };
    expect(cull(iconPoint).iconIndices).toEqual([1]);
    expect(cull({ ...iconPoint, maxY: icon.y - 1 }).iconIndices).toEqual([]);

    const withoutFeature = Object.fromEntries(
      Object.entries(colours).filter(([branchId]) => branchId !== "feature-t")
    );
    const noFeature = cull(INFINITE, withoutFeature);
    expect(noFeature.nodeIds).not.toContain("t1");
    expect(noFeature.nodeIds).not.toContain("label:feature-t");
    expect(noFeature.labelKeys).not.toContain(cases.labels.featureT);
    expect(noFeature.labelKeys).toContain(cases.labels.main);
    expect(noFeature.edgeIds).not.toContain(cases.edges.feature);
    expect(noFeature.edgeIds).not.toContain(cases.edges.mergeIntoFeature);
    expect(noFeature.edgeIds).toContain(cases.edges.trackedSolid);

    const danglingLayout = {
      nodes,
      edges: [...layout.edges, { ...r2r1, id: "r2-missing", to: "missing" }],
    };
    expect(
      cullBaseline(
        INFINITE,
        danglingLayout,
        labels,
        layout.archiveIcons,
        colours
      ).edgeIds
    ).not.toContain("r2-missing");

    const t2 = nodes.t2;
    const onlyT2 = cull({ minX: t2.x, maxX: t2.x, minY: t2.y, maxY: t2.y });
    expect(onlyT2.nodeIds).toEqual(["t2"]);
    expect(onlyT2.edgeIds).toContain(cases.edges.mergeIntoFeature);
  });
});

describe("cullGraph and flatProjection", () => {
  const { layout, labels, ctx, cases } = buildAppearanceFixture();
  const colours = ctx.branchesWithColorById;
  const nodes = layout.nodes;
  const input = (bounds: ICullBounds): ICullInput => ({
    bounds,
    layout,
    labels,
    icons: layout.archiveIcons,
    branchesWithColorById: colours,
  });

  const flattenIds = (
    culled: ICulledGraph,
    pick: (branch: ICulledBranch) => string[]
  ) =>
    culled.order.flatMap((branchId) => pick(culled.byBranch[branchId])).sort();

  it("cullGraph partitions exactly the ids cullBaseline keeps, by owner for nodes and edges, by branchId for labels and anchorBranchId for icons; a branch with one surviving cross-lane edge is in order with empty node and icon sets; order follows branchOrder for ids '2', '10', '1'; __proto__ and toString branches are independent; flatProjection equals the baseline lists in layout order", () => {
    const baseline = cullBaseline(
      INFINITE,
      layout,
      labels,
      layout.archiveIcons,
      colours
    );
    const culled = cullGraph(input(INFINITE));
    expect(flattenIds(culled, (b) => b.nodeIds)).toEqual(
      [...baseline.nodeIds].sort()
    );
    expect(flattenIds(culled, (b) => b.edgeIds)).toEqual(
      [...baseline.edgeIds].sort()
    );
    expect(flattenIds(culled, (b) => b.labelKeys)).toEqual(
      [...baseline.labelKeys].sort()
    );
    expect(
      culled.order
        .flatMap((branchId) => culled.byBranch[branchId].iconIndices)
        .sort()
    ).toEqual(baseline.iconIndices);
    expect(culled.order).toEqual(layout.branchOrder);
    expect(Object.keys(culled.byBranch).sort()).toEqual(
      [...culled.order].sort()
    );
    for (const branchId of culled.order) {
      const branch = culled.byBranch[branchId];
      for (const nodeId of branch.nodeIds) {
        expect(nodes[nodeId].branchId, nodeId).toBe(branchId);
      }
      for (const edgeId of branch.edgeIds) {
        expect(
          layout.edges.find((edge) => edge.id === edgeId)?.ownerBranchId,
          edgeId
        ).toBe(branchId);
      }
      for (const key of branch.labelKeys) {
        expect(
          labels.find((label) => labelKey(label) === key)?.branchId,
          key
        ).toBe(branchId);
      }
      for (const index of branch.iconIndices) {
        expect(layout.archiveIcons[index].anchorBranchId, String(index)).toBe(
          branchId
        );
      }
    }
    expect(culled.byBranch.main.iconIndices).toEqual([0, 1]);

    const t2 = nodes.t2;
    const onlyT2 = cullGraph(
      input({ minX: t2.x, maxX: t2.x, minY: t2.y, maxY: t2.y })
    );
    expect(onlyT2.order).toEqual(["main", "feature-t"]);
    expect(onlyT2.byBranch.main).toEqual({
      edgeIds: [cases.edges.mergeIntoFeature, cases.edges.archivedChain],
      nodeIds: [],
      labelKeys: [],
      iconIndices: [],
    });
    expect(onlyT2.byBranch["feature-t"].nodeIds).toEqual(["t2"]);

    const projected = flatProjection(
      culled,
      layout,
      labels,
      layout.archiveIcons
    );
    expect(projected.nodes.map((node) => node.id)).toEqual(
      Object.values(nodes)
        .filter((node) => baseline.nodeIds.includes(node.id))
        .map((node) => node.id)
    );
    expect(projected.edges.map((edge) => edge.id)).toEqual(
      layout.edges
        .filter((edge) => baseline.edgeIds.includes(edge.id))
        .map((e) => e.id)
    );
    expect(projected.labels.map(labelKey)).toEqual(
      labels
        .filter((label) => baseline.labelKeys.includes(labelKey(label)))
        .map(labelKey)
    );
    expect(projected.icons).toEqual(layout.archiveIcons);
    const projectedT2 = flatProjection(
      onlyT2,
      layout,
      labels,
      layout.archiveIcons
    );
    expect(projectedT2.nodes.map((node) => node.id)).toEqual(["t2"]);
    expect(projectedT2.edges.map((edge) => edge.id)).toEqual(
      layout.edges
        .map((edge) => edge.id)
        .filter((id) =>
          [
            cases.edges.feature,
            cases.edges.featureTip,
            cases.edges.mergeIntoFeature,
            cases.edges.archivedChain,
          ].includes(id)
        )
    );
    expect(projectedT2.icons).toEqual([]);

    const numeric = buildGraphLayout(
      [
        makeRevision("m1", "2", 1),
        makeRevision("a1", "10", 2, ["m1", ""]),
        makeRevision("b1", "1", 3, ["m1", ""]),
      ],
      [
        makeBranch({ id: "2", name: "main", latest: "m1", created: 1000 }),
        makeBranch({
          id: "10",
          name: "ten",
          latest: "a1",
          stack: [{ branch: "2", revision: "m1" }],
          created: 2000,
        }),
        makeBranch({
          id: "1",
          name: "one",
          latest: "b1",
          stack: [{ branch: "2", revision: "m1" }],
          created: 3000,
        }),
      ],
      null
    );
    const numericColours = Object.fromEntries(
      numeric.branches.map((branch) => [
        branch.id,
        { branch, color: "#000000" as const },
      ])
    );
    const numericCulled = cullGraph({
      bounds: INFINITE,
      layout: numeric,
      labels: [],
      icons: [],
      branchesWithColorById: numericColours,
    });
    expect(numeric.branchOrder).toEqual(["2", "10", "1"]);
    expect(numericCulled.order).toEqual(["2", "10", "1"]);

    const hostile = buildGraphLayout(
      [
        makeRevision("m1", "main", 1),
        makeRevision("x1", "__proto__", 2, ["m1", ""]),
        makeRevision("t1", "toString", 3, ["m1", ""]),
      ],
      [
        makeBranch({ id: "main", name: "main", latest: "m1", created: 1000 }),
        makeBranch({
          id: "__proto__",
          name: "p",
          latest: "x1",
          stack: [{ branch: "main", revision: "m1" }],
          created: 2000,
        }),
        makeBranch({
          id: "toString",
          name: "t",
          latest: "t1",
          stack: [{ branch: "main", revision: "m1" }],
          created: 3000,
        }),
      ],
      null
    );
    const hostileColours: Record<
      string,
      { branch: IBranchListEntry; color: "#000000" }
    > = Object.create(null);
    for (const branch of hostile.branches) {
      hostileColours[branch.id] = { branch, color: "#000000" };
    }
    const hostileCulled = cullGraph({
      bounds: INFINITE,
      layout: hostile,
      labels: [],
      icons: [],
      branchesWithColorById: hostileColours,
    });
    expect(Object.getPrototypeOf(hostileCulled.byBranch)).toBeNull();
    expect(hostileCulled.order).toEqual(["main", "__proto__", "toString"]);
    expect(hostileCulled.byBranch["__proto__"].nodeIds.sort()).toEqual([
      "label:__proto__",
      "x1",
    ]);
    const toStringKey: string = "toString";
    expect(hostileCulled.byBranch[toStringKey].nodeIds.sort()).toEqual([
      "label:toString",
      "t1",
    ]);
    expect(hostileCulled.byBranch.main.nodeIds.sort()).toEqual([
      "label:main",
      "m1",
    ]);
  });
});

describe("culling swap parity", () => {
  const { layout, labels, ctx } = buildAppearanceFixture();
  const colours = ctx.branchesWithColorById;
  const nodes = layout.nodes;

  const preSwapLists = (bounds: ICullBounds) => {
    const inRect = (x: number, y: number) =>
      x >= bounds.minX &&
      x <= bounds.maxX &&
      y >= bounds.minY &&
      y <= bounds.maxY;
    const visibleNodes = Object.values(nodes)
      .filter((node) => inRect(node.x, node.y))
      .filter((node) => colours[node.branchId]);
    const visibleEdges = layout.edges.filter((edge) => {
      const fromNode = nodes[edge.from];
      const toNode = nodes[edge.to];
      if (!fromNode || !toNode) return false;
      if (!colours[fromNode.branchId] || !colours[toNode.branchId])
        return false;
      const edgeMinX = Math.min(fromNode.x, toNode.x);
      const edgeMaxX = Math.max(fromNode.x, toNode.x);
      const edgeMinY = Math.min(fromNode.y, toNode.y) - S_SHAPE_Y_OFFSET;
      const edgeMaxY = Math.max(fromNode.y, toNode.y) + S_SHAPE_Y_OFFSET;
      return (
        edgeMinX <= bounds.maxX &&
        edgeMaxX >= bounds.minX &&
        edgeMinY <= bounds.maxY &&
        edgeMaxY >= bounds.minY
      );
    });
    const visibleLabels = labels
      .filter((label) => inRect(label.x, label.y))
      .filter((label) => colours[label.branchId]);
    const visibleIcons = layout.archiveIcons.filter((icon) =>
      inRect(icon.x, icon.y)
    );
    return { visibleNodes, visibleEdges, visibleLabels, visibleIcons };
  };

  it("flatProjection of cullGraph equals the pre-swap visible lists for the fixture at several viewports", () => {
    const xs = Object.values(nodes).map((node) => node.x);
    const ys = Object.values(nodes).map((node) => node.y);
    const minX = Math.min(...xs);
    const maxX = Math.max(...xs);
    const midX = (minX + maxX) / 2;
    const maxY = Math.max(...ys);
    const viewports: ICullBounds[] = [
      INFINITE,
      { minX, maxX, minY: 0, maxY },
      { minX, maxX: midX, minY: 0, maxY },
      { minX: midX, maxX, minY: 0, maxY },
      { minX, maxX, minY: 0, maxY: 48 },
      { minX, maxX, minY: 96, maxY },
      { minX: midX - 20, maxX: midX + 20, minY: 40, maxY: 100 },
      { minX: maxX + 500, maxX: maxX + 900, minY: 0, maxY },
    ];
    for (const bounds of viewports) {
      const expected = preSwapLists(bounds);
      const projected = flatProjection(
        cullGraph({
          bounds,
          layout,
          labels,
          icons: layout.archiveIcons,
          branchesWithColorById: colours,
        }),
        layout,
        labels,
        layout.archiveIcons
      );
      const tag = JSON.stringify(bounds);
      expect(projected.nodes, tag).toEqual(expected.visibleNodes);
      expect(projected.edges, tag).toEqual(expected.visibleEdges);
      expect(projected.labels, tag).toEqual(expected.visibleLabels);
      expect(projected.icons, tag).toEqual(expected.visibleIcons);
    }
    expect(preSwapLists(viewports[2]).visibleNodes.length).toBeGreaterThan(0);
    expect(preSwapLists(viewports[2]).visibleNodes.length).toBeLessThan(
      Object.keys(nodes).length
    );
  });
});

describe("cullBaseline open-ended edge", () => {
  const main = makeBranch({ id: "main", name: "main" });
  const open = makeBranch({
    id: "open",
    name: "open",
    created: 2000,
    stack: [{ branch: "main", revision: "unloaded" }],
  });
  const layout = buildGraphLayout(
    [
      makeRevision("m1", "main", 1),
      makeRevision("m2", "main", 2, ["m1", ""]),
      makeRevision("o1", "open", 3, ["unloaded", ""]),
      makeRevision("o2", "open", 4, ["o1", ""]),
    ],
    [main, open],
    null,
    undefined,
    undefined,
    undefined,
    undefined,
    null,
    null,
    { reuseLanes: true }
  );
  const colours: Record<
    string,
    { branch: IBranchListEntry; color: `#${string}` }
  > = Object.create(null);
  colours.main = { branch: main, color: "#111111" };
  colours.open = { branch: open, color: "#222222" };
  const openEdge = layout.edges.find((edge) => edge.openEndX !== undefined);
  if (!openEdge || openEdge.openEndX === undefined) throw new Error("edge");
  const openEndX = openEdge.openEndX;
  const o1 = layout.nodes.o1;
  const laneBand = { minY: o1.y, maxY: o1.y };
  const cull = (minX: number, maxX: number) =>
    cullBaseline({ minX, maxX, ...laneBand }, layout, [], [], colours).edgeIds;

  it("keeps the open-ended edge when only the part left of its oldest revision is in view, and drops it when the view lies wholly left of its far end", () => {
    expect(o1.x).toBeGreaterThan(openEndX);
    expect(cull(openEndX + 1, o1.x - 1)).toContain(openEdge.id);
    expect(cull(openEndX - 50, openEndX - 1)).not.toContain(openEdge.id);
  });
});
