// SPDX-FileCopyrightText: 2026 Epic Games, Inc.
// SPDX-License-Identifier: MIT

import { expectTypeOf } from "vitest";

import { BASE_SCALE } from "../constants";
import { getDashArray } from "../getDashArray";
import { buildAppearanceFixture } from "./appearanceFixture";
import { resolveEdgeAppearance } from "./edgeAppearance";

import type { IExpectedEdge } from "./appearanceFixture";
import type { IEdgeAppearance, IEdgeAppearanceContext } from "./edgeAppearance";

describe("resolveEdgeAppearance", () => {
  const { layout, ctx, ctxRewound, cases, expected } = buildAppearanceFixture();
  const edgeById = Object.fromEntries(
    layout.edges.map((edge) => [edge.id, edge])
  );

  const resolve = (edgeId: string, context = ctx) => {
    const edge = edgeById[edgeId];
    return resolveEdgeAppearance(
      edge,
      layout.nodes[edge.from],
      layout.nodes[edge.to],
      context
    );
  };

  const asComparable = (appearance: IEdgeAppearance | null) =>
    appearance && {
      color: appearance.color,
      thickness: appearance.thickness,
      dash: appearance.isDashed ? getDashArray(appearance.thickness) : null,
      tooltip:
        appearance.tooltipBranchNames ?? appearance.tooltipBranchName ?? null,
      interactive: appearance.interactive,
      clickable: appearance.clickable,
    };

  const expectCase = (edgeId: string, want: IExpectedEdge, context = ctx) => {
    expect(asComparable(resolve(edgeId, context)), edgeId).toEqual(want);
  };

  it("tracked edge 4 wide and solid; tracked restored edge 4 wide with dash 4 8; archived-lineage edge on the tracked branch 1 wide; sync-into-personal edge dashed with no tooltip; the archived-chain edge not interactive while still carrying its tooltip name list, another user's personal edge not interactive; under ctxRewound the feature-t edges after the current revision are dashed rewind-coloured", () => {
    expectCase(
      cases.edges.trackedSolid,
      expected.edges[cases.edges.trackedSolid]
    );
    expect(resolve(cases.edges.trackedRestoredFrom)?.thickness).toBe(4);
    expect(resolve(cases.edges.trackedRestoredFrom)?.isDashed).toBe(true);
    expect(getDashArray(4)).toBe("4 8");
    expect(resolve(cases.edges.archivedChain)?.thickness).toBe(1);
    expect(resolve(cases.edges.archivedChain)?.interactive).toBe(false);
    expect(resolve(cases.edges.archivedChain)?.tooltipBranchNames).toEqual([
      "archived_hidden-x",
    ]);
    expect(resolve(cases.edges.syncIntoPersonal)?.isDashed).toBe(true);
    expect(
      resolve(cases.edges.syncIntoPersonal)?.tooltipBranchName
    ).toBeUndefined();
    expect(
      resolve(cases.edges.syncIntoPersonal)?.isSyncIntoPersonalBranch
    ).toBe(true);
    expect(resolve(cases.edges.otherPersonal)?.interactive).toBe(false);

    for (const [edgeId, want] of Object.entries(expected.edges)) {
      expectCase(edgeId, want);
    }
    for (const [edgeId, want] of Object.entries(expected.edgesRewound)) {
      expectCase(edgeId, want, ctxRewound);
    }
  });

  it("an open-ended edge from a rewound revision is drawn like its branch's spine edge, solid in the owner colour, with the branch name as its tooltip and a data-open-start flag", () => {
    const tip = edgeById[cases.edges.featureTip];
    const fromNode = layout.nodes[tip.from];
    const openEnded = {
      ...tip,
      id: `${tip.from}-${tip.from}`,
      to: tip.from,
      toLane: tip.fromLane,
      openEndX: fromNode.x - 200,
    };
    const spine = resolve(cases.edges.featureSpine, ctxRewound);

    const appearance = resolveEdgeAppearance(
      openEnded,
      fromNode,
      fromNode,
      ctxRewound
    );

    expect(resolve(cases.edges.featureTip, ctxRewound)?.color).not.toBe(
      spine?.color
    );
    expect(appearance?.color).toBe(spine?.color);
    expect(appearance?.thickness).toBe(spine?.thickness);
    expect(appearance?.isDashed).toBe(false);
    expect(appearance?.tooltipBranchName).toBe(spine?.tooltipBranchName);
    expect(appearance?.tooltipBranchName).toBeTruthy();
    expect(appearance?.attrs["data-open-start"]).toBe("");
  });

  it("returns null when the owner or an endpoint branch has no colour entry, as the culling filter drops it today", () => {
    const edge = edgeById[cases.edges.feature];
    const withoutFeature = {
      ...ctx,
      branchesWithColorById: Object.fromEntries(
        Object.entries(ctx.branchesWithColorById).filter(
          ([branchId]) => branchId !== "feature-t"
        )
      ),
    };
    expect(
      resolveEdgeAppearance(
        edge,
        layout.nodes[edge.from],
        layout.nodes[edge.to],
        withoutFeature
      )
    ).toBeNull();
    const withoutMenu = { ...ctx, menuEnabled: false };
    expect(resolve(cases.edges.feature, withoutMenu)?.interactive).toBe(false);
  });

  it("a lane is clickable when the host passes a menu, a switch or a select handler, and not when it passes none; the archived-chain lane and another user's personal lane are never clickable", () => {
    const none = {
      ...ctx,
      menuEnabled: false,
      switchEnabled: false,
      selectEnabled: false,
    };
    expect(resolve(cases.edges.feature, none)?.clickable).toBe(false);
    for (const only of [
      { menuEnabled: true },
      { switchEnabled: true },
      { selectEnabled: true },
    ]) {
      expect(
        resolve(cases.edges.feature, { ...none, ...only })?.clickable
      ).toBe(true);
    }
    expect(resolve(cases.edges.archivedChain)?.clickable).toBe(false);
    expect(resolve(cases.edges.otherPersonal)?.clickable).toBe(false);
  });

  it("vars equal today's stroke, width and dash for every fixture edge, including tracked restored and tracked archived-lineage; attrs carry the semantic flags", () => {
    for (const [edgeId, want] of Object.entries(expected.edges)) {
      const appearance = resolve(edgeId);
      expect(appearance?.vars["--edge-color"], edgeId).toBe(want.color);
      expect(appearance?.vars["--edge-width"], edgeId).toBe(
        String(want.thickness / BASE_SCALE)
      );
      expect(appearance?.vars["--edge-dash"], edgeId).toBe(
        want.dash ?? undefined
      );
      expect("data-interactive" in (appearance?.attrs ?? {}), edgeId).toBe(
        want.interactive
      );
    }
    const attrKeys = (edgeId: string, context = ctx) =>
      Object.keys(resolve(edgeId, context)?.attrs ?? {}).sort();
    expect(attrKeys(cases.edges.trackedSolid)).toEqual([
      "data-interactive",
      "data-same-branch",
    ]);
    expect(attrKeys(cases.edges.trackedRestoredFrom)).toEqual([
      "data-interactive",
      "data-same-branch",
      "data-skipped",
    ]);
    expect(attrKeys(cases.edges.archivedChain)).toEqual([
      "data-archived-lineage",
    ]);
    expect(attrKeys(cases.edges.syncIntoPersonal)).toEqual([
      "data-interactive",
      "data-sync-into-personal",
    ]);
    expect(attrKeys(cases.edges.otherPersonal)).toEqual([
      "data-personal",
      "data-same-branch",
    ]);
    expect(attrKeys(cases.edges.myPersonal)).toEqual([
      "data-interactive",
      "data-personal",
      "data-same-branch",
    ]);
    expect(attrKeys(cases.edges.revealedArchivedRegular)).toEqual([
      "data-interactive",
      "data-revealed-archived",
      "data-same-branch",
    ]);
    expect(attrKeys(cases.edges.featureTip, ctxRewound)).toEqual([
      "data-interactive",
      "data-same-branch",
      "data-skipped",
    ]);
    expect(resolve(cases.edges.feature)?.vars["--edge-dash"]).toBeUndefined();
    expect(resolve(cases.edges.trackedRestoredFrom)?.vars["--edge-dash"]).toBe(
      "4 8"
    );
  });

  it("id membership uses a lookup record, not an array", () => {
    expectTypeOf<
      IEdgeAppearanceContext["revealedArchivedBranchIds"]
    >().toEqualTypeOf<Record<string, true>>();
  });
});
