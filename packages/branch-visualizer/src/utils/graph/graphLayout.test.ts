// SPDX-FileCopyrightText: 2026 Epic Games, Inc.
// SPDX-License-Identifier: MIT

import * as fs from "node:fs";
import * as path from "node:path";
import { fileURLToPath } from "node:url";

import { LoreBranchLocation } from "@lore-vcs/sdk/types/enums";
import { expectTypeOf } from "vitest";

import {
  BASE_SCALE,
  DEFAULT_LABEL_INTERVAL,
  LABEL_MARGIN,
  LABEL_SLOTS,
  MIN_LANE_REUSE_GAP,
  NODE_DISTANCE,
  NODE_RADIUS,
  PILL_WIDTH,
} from "./constants";
import { CurveShape } from "./edgePath";
import {
  assignBranchLanesByExtent,
  buildGraphLayout,
  computeBranchExtents,
  computeLabelPlacements,
  orderBranchesForLayout,
  resolveForkAnchor,
  resolveParentsByRevisionId,
} from "./graphLayout";
import { laneToY } from "./laneToY";
import { BranchCategory, GraphNodeType } from "../../types/types";

import type { IBranchExtents } from "./graphLayout";
import type { IBranchRenderRecord } from "./renderTypes";
import type { IRevisionMetadata } from "../../state/actions/revisionHistory";
import type { IBranchListEntry } from "../../state/selectors/selectBranches";
import type { ICurrentUser } from "../../state/selectors/selectUsers";
import type { IRevisionData } from "../../state/slices/revisionsSlice";
import type { TGraphNode } from "../../types/types";
import type { LoreBranchListEntryEventData } from "@lore-vcs/sdk/types/events";

const makeBranch = (
  overrides: Partial<IBranchListEntry> & { id: string; name: string }
): IBranchListEntry => ({
  location: LoreBranchLocation.LOCAL,
  category: "default",
  latest: "",
  stack: [],
  creator: "user-1",
  created: 1700000000,
  isCurrent: false,
  displayName: overrides.name,
  archived: false,
  ...overrides,
});

const makeRevision = (
  revision: string,
  branch: string,
  parent: [string, string] = ["", ""]
): IRevisionData =>
  ({
    revision,
    revisionNumber: Number(revision),
    parent,
    metadata: {
      branch,
      timestamp: 1700000000,
      message: `rev ${revision}`,
      "committed-by": "user-1",
      "created-by": "user-1",
      "reviewed-by": "",
      "merged-by": "",
      "change-request": "",
      "status-checks": "",
    } as IRevisionMetadata,
  }) as IRevisionData;

const makeArchivedEntry = (overrides: {
  id: string;
  name: string;
  branchPointRevisionId?: string;
  parentBranchId?: string;
  created?: number;
  latest?: string;
  category?: string;
}): LoreBranchListEntryEventData => ({
  location: LoreBranchLocation.REMOTE,
  id: overrides.id,
  name: overrides.name,
  category: overrides.category ?? "default",
  latest: overrides.latest ?? "",
  stack: overrides.branchPointRevisionId
    ? [
        {
          branch: overrides.parentBranchId ?? "",
          revision: overrides.branchPointRevisionId,
        },
      ]
    : [],
  creator: "user-1",
  created: overrides.created ?? 1700000000,
  isCurrent: false,
  archived: false,
});

describe("buildGraphLayout", () => {
  it("returns empty layout for no revisions", () => {
    const mainBranch = makeBranch({ id: "b1", name: "main" });
    const result = buildGraphLayout([], [mainBranch], null);
    const labels = computeLabelPlacements(
      result.nodes,
      result.branchLanes,
      [mainBranch],
      DEFAULT_LABEL_INTERVAL
    );

    expect(result.nodes).toEqual({});
    expect(result.edges).toEqual([]);
    expect(labels).toEqual([]);
    expect(result.branchLanes).toHaveProperty("b1");
  });

  it("creates nodes for revisions on a single branch", () => {
    const mainBranch = makeBranch({ id: "b1", name: "main", latest: "3" });
    const revisions = [
      makeRevision("1", "b1"),
      makeRevision("2", "b1", ["1", ""]),
      makeRevision("3", "b1", ["2", ""]),
    ];

    const result = buildGraphLayout(revisions, [mainBranch], null);

    expect(Object.keys(result.nodes).sort()).toEqual([
      "1",
      "2",
      "3",
      "label:b1",
    ]);

    // All nodes on the same lane
    expect(result.nodes["1"].lane).toBe(result.nodes["2"].lane);
    expect(result.nodes["2"].lane).toBe(result.nodes["3"].lane);
  });

  it("creates edges between parent-child revisions", () => {
    const mainBranch = makeBranch({ id: "b1", name: "main", latest: "2" });
    const revisions = [
      makeRevision("1", "b1"),
      makeRevision("2", "b1", ["1", ""]),
    ];

    const result = buildGraphLayout(revisions, [mainBranch], null);

    expect(result.edges.map((e) => `${e.from}>${e.to}`).sort()).toEqual([
      "1>label:b1",
      "2>1",
    ]);
  });

  it("assigns different lanes to different branches", () => {
    const mainBranch = makeBranch({
      id: "b1",
      name: "main",
      latest: "2",
      created: 1000,
    });
    const featureBranch = makeBranch({
      id: "b2",
      name: "feature",
      latest: "3",
      stack: [{ branch: "b1", revision: "1" }],
      created: 2000,
    });
    const revisions = [
      makeRevision("1", "b1"),
      makeRevision("2", "b1", ["1", ""]),
      makeRevision("3", "b2", ["1", ""]),
    ];

    const result = buildGraphLayout(
      revisions,
      [mainBranch, featureBranch],
      null
    );

    expect(result.nodes["1"].lane).not.toBe(result.nodes["3"].lane);
    expect(result.nodes["1"].lane).toBe(0);
  });

  it("creates merge edges for two-parent revisions", () => {
    const mainBranch = makeBranch({
      id: "b1",
      name: "main",
      latest: "4",
      created: 1000,
    });
    const featureBranch = makeBranch({
      id: "b2",
      name: "feature",
      latest: "3",
      stack: [{ branch: "b1", revision: "1" }],
      created: 2000,
    });
    const revisions = [
      makeRevision("1", "b1"),
      makeRevision("2", "b1", ["1", ""]),
      makeRevision("3", "b2", ["1", ""]),
      makeRevision("4", "b1", ["2", "3"]),
    ];

    const result = buildGraphLayout(
      revisions,
      [mainBranch, featureBranch],
      null
    );

    const edgesFrom4 = result.edges.filter((e) => e.from === "4");
    expect(edgesFrom4).toHaveLength(2);
    const parentIds = edgesFrom4.map((e) => e.to).sort();
    expect(parentIds).toEqual(["2", "3"]);
  });

  it("handles empty branches with label nodes", () => {
    const mainBranch = makeBranch({
      id: "b1",
      name: "main",
      latest: "1",
      created: 1000,
    });
    const emptyBranch = makeBranch({
      id: "b2",
      name: "empty-feature",
      latest: "1",
      stack: [{ branch: "b1", revision: "1" }],
      created: 2000,
    });
    const revisions = [makeRevision("1", "b1")];

    const result = buildGraphLayout(revisions, [mainBranch, emptyBranch], null);

    const labelNodes = Object.values(result.nodes).filter(
      (n) => n.type === GraphNodeType.BRANCH_LABEL
    );
    expect(labelNodes.map((n) => n.branchId).sort()).toEqual(["b1", "b2"]);
  });

  it("marks branching points using pre-built Set", () => {
    const mainBranch = makeBranch({
      id: "b1",
      name: "main",
      latest: "2",
      created: 1000,
    });
    const featureBranch = makeBranch({
      id: "b2",
      name: "feature",
      latest: "3",
      stack: [{ branch: "b1", revision: "1" }],
      created: 2000,
    });
    const revisions = [
      makeRevision("1", "b1"),
      makeRevision("2", "b1", ["1", ""]),
      makeRevision("3", "b2", ["1", ""]),
    ];

    const result = buildGraphLayout(
      revisions,
      [mainBranch, featureBranch],
      null
    );

    // Revision 1 is the branch point for feature branch
    const node1 = result.nodes["1"];
    const node2 = result.nodes["2"];
    expect(node1.type).toBe(GraphNodeType.REVISION);
    expect(node2.type).toBe(GraphNodeType.REVISION);
    if (
      node1.type === GraphNodeType.REVISION &&
      node2.type === GraphNodeType.REVISION
    ) {
      expect(node1.isBranchingPoint).toBe(true);
      // Revision 2 is not a branch point
      expect(node2.isBranchingPoint).toBe(false);
    }
  });

  it("produces consistent output at scale (50 branches, 500 revisions)", () => {
    const branches: IBranchListEntry[] = [];
    const revisions: IRevisionData[] = [];

    // Main branch with 10 revisions
    for (let r = 1; r <= 10; r++) {
      revisions.push(makeRevision(`${r}`, "b0", [r > 1 ? `${r - 1}` : "", ""]));
    }
    branches.push(
      makeBranch({ id: "b0", name: "main", latest: "10", created: 1000 })
    );

    // 49 feature branches, each with 10 revisions
    for (let b = 1; b < 50; b++) {
      const branchPoint = Math.min(b, 10);
      const base = 50 * 100 + b * 10;
      branches.push(
        makeBranch({
          id: `b${b}`,
          name: `feature-${b}`,
          latest: `${base + 10}`,
          stack: [{ branch: "b0", revision: `${branchPoint}` }],
          created: 1000 + b,
        })
      );
      for (let r = 1; r <= 10; r++) {
        const revNum = base + r;
        const parentRevNum = r === 1 ? `${branchPoint}` : `${revNum - 1}`;
        revisions.push(makeRevision(`${revNum}`, `b${b}`, [parentRevNum, ""]));
      }
    }

    const result = buildGraphLayout(revisions, branches, null);

    const revisionNodes = Object.values(result.nodes).filter(
      (n) => n.type === GraphNodeType.REVISION
    );
    expect(revisionNodes.length).toBeGreaterThan(0);
    expect(result.edges.length).toBeGreaterThan(0);
    // All 50 branches should have lanes assigned
    expect(Object.keys(result.branchLanes)).toHaveLength(50);
  });

  it("skips revisions on branches without assigned lanes", () => {
    const mainBranch = makeBranch({ id: "b1", name: "main", latest: "2" });
    // Revision 3 is on a branch that doesn't exist in branches list
    const revisions = [
      makeRevision("1", "b1"),
      makeRevision("2", "b1", ["1", ""]),
      makeRevision("3", "nonexistent-branch", ["2", ""]),
    ];

    const result = buildGraphLayout(revisions, [mainBranch], null);

    // Only revisions on known branches should have nodes
    expect(Object.keys(result.nodes).sort()).toEqual(["1", "2", "label:b1"]);
    expect(result.nodes["3"]).toBeUndefined();
  });

  it("reserves extra space for nested empty branches", () => {
    const mainBranch = makeBranch({
      id: "b1",
      name: "main",
      latest: "2",
      created: 1000,
    });
    // First empty branch pointing to revision 1
    const emptyBranch1 = makeBranch({
      id: "b2",
      name: "empty-1",
      latest: "1",
      stack: [{ branch: "b1", revision: "1" }],
      created: 2000,
    });
    // Second empty branch chained off the first empty branch
    const emptyBranch2 = makeBranch({
      id: "b3",
      name: "empty-2",
      latest: "1",
      stack: [{ branch: "b2", revision: "1" }],
      created: 3000,
    });
    const revisions = [
      makeRevision("1", "b1"),
      makeRevision("2", "b1", ["1", ""]),
    ];

    const result = buildGraphLayout(
      revisions,
      [mainBranch, emptyBranch1, emptyBranch2],
      null
    );

    // Should have revision nodes plus label nodes for empty branches
    const labelNodes = Object.values(result.nodes).filter(
      (n) => n.type === GraphNodeType.BRANCH_LABEL
    );
    expect(labelNodes.length).toBeGreaterThanOrEqual(1);
  });

  it("generates branch labels for long branches", () => {
    const mainBranch = makeBranch({ id: "b1", name: "main", latest: "20" });
    const revisions = [];
    for (let i = 1; i <= 20; i++) {
      revisions.push(makeRevision(`${i}`, "b1", [i > 1 ? `${i - 1}` : "", ""]));
    }

    const result = buildGraphLayout(revisions, [mainBranch], null);
    const labels = computeLabelPlacements(
      result.nodes,
      result.branchLanes,
      [mainBranch],
      DEFAULT_LABEL_INTERVAL
    );

    // Long branch should generate at least one label
    expect(labels.length).toBeGreaterThan(0);
    expect(labels[0].branchId).toBe("b1");
    expect(labels[0].branchName).toBe("main");
  });

  it("prioritizes current user's personal branches in lane ordering", () => {
    const mainBranch = makeBranch({
      id: "b1",
      name: "main",
      latest: "1",
      created: 1000,
    });
    const personalBranchOther = makeBranch({
      id: "b2",
      name: "other-personal",
      latest: "2",
      category: BranchCategory.PERSONAL,
      stack: [{ branch: "b1", revision: "1" }],
      creator: "other-user",
      created: 2000,
    });
    const personalBranchCurrent = makeBranch({
      id: "b3",
      name: "my-personal",
      latest: "3",
      category: BranchCategory.PERSONAL,
      stack: [{ branch: "b1", revision: "1" }],
      creator: "current-user",
      created: 3000,
    });
    const revisions = [
      makeRevision("1", "b1"),
      makeRevision("2", "b2", ["1", ""]),
      makeRevision("3", "b3", ["1", ""]),
    ];

    const currentUser: ICurrentUser = { id: "current-user", name: "Me" };
    const result = buildGraphLayout(
      revisions,
      [mainBranch, personalBranchOther, personalBranchCurrent],
      currentUser
    );

    // Current user's personal branch should be assigned a lower lane
    expect(result.branchLanes.b3).toBeLessThan(result.branchLanes.b2!);
  });

  it("gives a personal branch a permanent label usable for color, and no floating label when it is short", () => {
    // 9 revisions span under DEFAULT_LABEL_INTERVAL, so interval placement
    // never fires and only the permanent label remains.
    const mainBranch = makeBranch({
      id: "b1",
      name: "main",
      latest: "1",
      created: 1000,
    });
    const personalBranch = makeBranch({
      id: "b2",
      name: "my-personal",
      latest: "10",
      category: BranchCategory.PERSONAL,
      stack: [{ branch: "b1", revision: "1" }],
      created: 2000,
    });
    const revisions = [makeRevision("1", "b1")];
    for (let i = 2; i <= 10; i++) {
      revisions.push(makeRevision(`${i}`, "b2", [`${i - 1}`, ""]));
    }

    const result = buildGraphLayout(
      revisions,
      [mainBranch, personalBranch],
      null
    );
    const labels = computeLabelPlacements(
      result.nodes,
      result.branchLanes,
      [mainBranch, personalBranch],
      DEFAULT_LABEL_INTERVAL
    );

    const permanentLabel = Object.values(result.nodes).find(
      (n) => n.type === GraphNodeType.BRANCH_LABEL && n.branchId === "b2"
    );
    expect(permanentLabel).toBeDefined();
    // Carries the identifiers the renderer derives name and colour from.
    expect(permanentLabel).toMatchObject({
      branchId: "b2",
      branchName: personalBranch.displayName,
    });

    const personalFloatingLabels = labels.filter((l) => l.branchId === "b2");
    expect(personalFloatingLabels).toHaveLength(0);
  });

  it("detects sync nodes on personal branches with merge from tracked branch", () => {
    const mainBranch = makeBranch({
      id: "b1",
      name: "main",
      latest: "3",
      created: 1000,
    });
    const personalBranch = makeBranch({
      id: "b2",
      name: "my-personal",
      latest: "4",
      category: BranchCategory.PERSONAL,
      stack: [{ branch: "b1", revision: "1" }],
      created: 2000,
    });
    // Personal branch syncs with main (merge from tracked branch)
    const revisions = [
      makeRevision("1", "b1"),
      makeRevision("2", "b2", ["1", ""]),
      makeRevision("3", "b1", ["1", ""]),
      makeRevision("4", "b2", ["2", "3"]), // Sync: merge from tracked branch (main)
    ];

    const result = buildGraphLayout(
      revisions,
      [mainBranch, personalBranch],
      null
    );

    // Sync node should not be marked as a merge point
    const node4 = result.nodes["4"];
    expect(node4.type).toBe(GraphNodeType.REVISION);
    if (node4.type === GraphNodeType.REVISION) {
      expect(node4.isMergingPoint).toBe(false);
    }
  });

  it("detects merge from non-tracked branch on personal branches", () => {
    const mainBranch = makeBranch({
      id: "b1",
      name: "main",
      latest: "1",
      created: 1000,
    });
    const featureBranch = makeBranch({
      id: "b2",
      name: "feature",
      latest: "2",
      stack: [{ branch: "b1", revision: "1" }],
      created: 2000,
    });
    const personalBranch = makeBranch({
      id: "b3",
      name: "my-personal",
      latest: "4",
      category: BranchCategory.PERSONAL,
      stack: [{ branch: "b1", revision: "1" }],
      created: 3000,
    });
    // Personal branch merges from feature (non-tracked branch)
    const revisions = [
      makeRevision("1", "b1"),
      makeRevision("2", "b2", ["1", ""]),
      makeRevision("3", "b3", ["1", ""]),
      makeRevision("4", "b3", ["3", "2"]), // Merge from feature (non-tracked)
    ];

    const result = buildGraphLayout(
      revisions,
      [mainBranch, featureBranch, personalBranch],
      null
    );

    // Should be marked as a merge point (not a sync)
    const node4 = result.nodes["4"];
    expect(node4.type).toBe(GraphNodeType.REVISION);
    if (node4.type === GraphNodeType.REVISION) {
      expect(node4.isMergingPoint).toBe(true);
    }
  });

  it("walks grandparent chain when parent is on non-rendered branch", () => {
    const mainBranch = makeBranch({
      id: "b1",
      name: "main",
      latest: "3",
      created: 1000,
    });
    // Revision 2 is on a branch that is not in the branches list
    const revisions = [
      makeRevision("1", "b1"),
      makeRevision("2", "hidden-branch", ["1", ""]),
      makeRevision("3", "b1", ["2", ""]), // Parent is on hidden branch
    ];

    const result = buildGraphLayout(revisions, [mainBranch], null);

    // Should still create edge from 3 to 1 by walking the grandparent chain
    expect(result.nodes["1"]).toBeDefined();
    expect(result.nodes["3"]).toBeDefined();
    expect(result.nodes["2"]).toBeUndefined(); // hidden branch revision not rendered
  });

  describe("edgeOnlyRevisions", () => {
    it("uses edgeOnlyRevisions for edge resolution without creating nodes", () => {
      const mainBranch = makeBranch({
        id: "b1",
        name: "main",
        latest: "3",
        created: 1000,
      });
      const featureBranch = makeBranch({
        id: "b2",
        name: "feature",
        latest: "F1",
        stack: [{ branch: "b1", revision: "1" }],
        created: 2000,
      });

      // Main has revisions 1-3. Revision 3 has parent[1] = "P1" (personal branch tip)
      const revisions = [
        makeRevision("1", "b1"),
        makeRevision("2", "b1", ["1", ""]),
        makeRevision("3", "b1", ["2", "P1"]),
        makeRevision("F1", "b2", ["1", ""]),
      ];

      // Personal branch revisions (from missing parent walk) — not in main revisions array
      // P1 is on deleted personal branch, its parent[1] = F1 (feature branch)
      const edgeOnlyRevisions: Record<string, IRevisionData> = {
        P1: makeRevision("P1", "personal/alice", ["1", "F1"]),
      };

      const result = buildGraphLayout(
        revisions,
        [mainBranch, featureBranch],
        null,
        edgeOnlyRevisions
      );

      // P1 should NOT have a node (it's edge-only)
      expect(result.nodes.P1).toBeUndefined();

      // But edge from revision 3 should resolve through P1 to F1 on feature branch
      const edgesFrom3 = result.edges.filter((e) => e.from === "3");
      const edgeTargets = edgesFrom3.map((e) => e.to).sort();
      expect(edgeTargets).toContain("2"); // parent[0] edge to main
      expect(edgeTargets).toContain("F1"); // merge edge resolved through personal branch
    });

    it("does not create nodes for edgeOnlyRevisions on rendered branches", () => {
      const mainBranch = makeBranch({
        id: "b1",
        name: "main",
        latest: "2",
        created: 1000,
      });

      const revisions = [
        makeRevision("1", "b1"),
        makeRevision("2", "b1", ["1", ""]),
      ];

      // Fork point on main from a personal branch walk — should not become a node
      const edgeOnlyRevisions: Record<string, IRevisionData> = {
        "old-main-rev": makeRevision("old-main-rev", "b1", ["", ""]),
      };

      const result = buildGraphLayout(
        revisions,
        [mainBranch],
        null,
        edgeOnlyRevisions
      );

      // Only the 2 actual revisions should be nodes
      const revisionNodes = Object.values(result.nodes).filter(
        (n) => n.type === GraphNodeType.REVISION
      );
      expect(revisionNodes).toHaveLength(2);
      expect(result.nodes["old-main-rev"]).toBeUndefined();
    });

    it("works correctly when edgeOnlyRevisions is undefined (backward compatible)", () => {
      const mainBranch = makeBranch({ id: "b1", name: "main", latest: "2" });
      const revisions = [
        makeRevision("1", "b1"),
        makeRevision("2", "b1", ["1", ""]),
      ];

      // No edgeOnlyRevisions — should work exactly as before
      const result = buildGraphLayout(revisions, [mainBranch], null);

      expect(Object.keys(result.nodes).sort()).toEqual(["1", "2", "label:b1"]);
      expect(result.edges).toHaveLength(2);
    });

    it("resolves every merge parent when a personal branch bridges multiple tracked branches", () => {
      const mainBranch = makeBranch({
        id: "b1",
        name: "main",
        latest: "M2",
        created: 1000,
      });
      const dev1Branch = makeBranch({
        id: "b2",
        name: "dev1",
        latest: "D2",
        stack: [{ branch: "b1", revision: "M1" }],
        created: 2000,
      });
      const dev2Branch = makeBranch({
        id: "b3",
        name: "dev2",
        latest: "X1",
        stack: [{ branch: "b2", revision: "D1" }],
        created: 3000,
      });

      // D2 is the check-in on dev1. Its parent[1] = P2 lives on a deleted
      // personal branch that first merged main (P1) then merged dev2 (P2).
      const revisions = [
        makeRevision("M1", "b1"),
        makeRevision("M2", "b1", ["M1", ""]),
        makeRevision("D1", "b2", ["M1", ""]),
        makeRevision("X1", "b3", ["D1", ""]),
        makeRevision("D2", "b2", ["D1", "P2"]),
      ];

      const edgeOnlyRevisions: Record<string, IRevisionData> = {
        P1: makeRevision("P1", "personal-alice", ["D1", "M2"]),
        P2: makeRevision("P2", "personal-alice", ["P1", "X1"]),
      };

      const result = buildGraphLayout(
        revisions,
        [mainBranch, dev1Branch, dev2Branch],
        null,
        edgeOnlyRevisions
      );

      const edgeTargetsFromD2 = result.edges
        .filter((e) => e.from === "D2")
        .map((e) => e.to)
        .sort();

      expect(edgeTargetsFromD2).toContain("D1");
      expect(edgeTargetsFromD2).toContain("M2");
      expect(edgeTargetsFromD2).toContain("X1");
    });

    it("surfaces the merge edge when a dirty check-in bridges the branch's own parent branch", () => {
      const mainBranch = makeBranch({
        id: "b1",
        name: "main",
        latest: "M1",
        created: 1000,
      });
      const devBranch = makeBranch({
        id: "b2",
        name: "dev1",
        latest: "D1",
        stack: [{ branch: "b1", revision: "M0" }],
        created: 2000,
      });

      const revisions = [
        makeRevision("M0", "b1"),
        makeRevision("M1", "b1", ["M0", ""]),
        makeRevision("D1", "b2", ["M0", "P2"]),
      ];

      const edgeOnlyRevisions: Record<string, IRevisionData> = {
        P1: makeRevision("P1", "personal-alice", ["M0", ""]),
        P2: makeRevision("P2", "personal-alice", ["P1", "M1"]),
      };

      const result = buildGraphLayout(
        revisions,
        [mainBranch, devBranch],
        null,
        edgeOnlyRevisions
      );

      const edgeTargetsFromD1 = result.edges
        .filter((e) => e.from === "D1")
        .map((e) => e.to)
        .sort();

      // M0 is reached via D1's spine edge into its own label; M1 stays direct.
      expect(edgeTargetsFromD1).toContain("label:b2");
      expect(edgeTargetsFromD1).toContain("M1");
      const labelEdge = result.edges.find((e) => e.from === "label:b2");
      expect(labelEdge?.to).toBe("M0");
    });

    it("suppresses spurious edges when a personal branch syncs the same branch it checks back into (rewind flow)", () => {
      const featureBranch = makeBranch({
        id: "b1",
        name: "feature",
        latest: "F4",
        created: 1000,
      });

      const revisions = [
        makeRevision("F1", "b1"),
        makeRevision("F2", "b1", ["F1", ""]),
        makeRevision("F3", "b1", ["F2", ""]),
        makeRevision("F4", "b1", ["F3", "P2"]),
      ];

      const edgeOnlyRevisions: Record<string, IRevisionData> = {
        P1: makeRevision("P1", "personal-alice", ["F1", ""]),
        P2: makeRevision("P2", "personal-alice", ["P1", "F3"]),
      };

      const result = buildGraphLayout(
        revisions,
        [featureBranch],
        null,
        edgeOnlyRevisions
      );

      const edgeTargetsFromF4 = result.edges
        .filter((e) => e.from === "F4")
        .map((e) => e.to);

      expect(edgeTargetsFromF4).toEqual(["F3"]);
    });

    it("suppresses the fork-point merge edge when a check-in made from the fork point lands after another user's check-in", () => {
      const mainBranch = makeBranch({
        id: "b1",
        name: "main",
        latest: "M1",
        created: 1000,
      });
      const twoUsersBranch = makeBranch({
        id: "b2",
        name: "two-users",
        latest: "T2",
        stack: [{ branch: "b1", revision: "M1" }],
        created: 2000,
      });

      const revisions = [
        makeRevision("M1", "b1"),
        makeRevision("T1", "b2", ["M1", "A1"]),
        makeRevision("T2", "b2", ["T1", "B2"]),
      ];

      // Both personal branches fork at M1; B never synced to T1 before check-in.
      const edgeOnlyRevisions: Record<string, IRevisionData> = {
        A1: makeRevision("A1", "personal-alice", ["M1", ""]),
        B1: makeRevision("B1", "personal-bob", ["M1", ""]),
        B2: makeRevision("B2", "personal-bob", ["B1", "T1"]),
      };

      const result = buildGraphLayout(
        revisions,
        [mainBranch, twoUsersBranch],
        null,
        edgeOnlyRevisions
      );

      const edgeTargetsFromT2 = result.edges
        .filter((e) => e.from === "T2")
        .map((e) => e.to);

      expect(edgeTargetsFromT2).toEqual(["T1"]);
      const t2 = result.nodes.T2;
      expect(t2.type === GraphNodeType.REVISION && t2.isMergingPoint).toBe(
        false
      );
    });

    it("draws direct merge edges when a first child-branch revision merges from its own parent branch (direct merge without an intermediate personal branch)", () => {
      const mainBranch = makeBranch({
        id: "b1",
        name: "main",
        latest: "M1",
        created: 1000,
      });
      const devBranch = makeBranch({
        id: "b2",
        name: "dev1",
        latest: "D1",
        stack: [{ branch: "b1", revision: "M0" }],
        created: 2000,
      });

      const revisions = [
        makeRevision("M0", "b1"),
        makeRevision("M1", "b1", ["M0", ""]),
        makeRevision("D1", "b2", ["M0", "M1"]),
      ];

      const result = buildGraphLayout(revisions, [mainBranch, devBranch], null);

      const edgeTargetsFromD1 = result.edges
        .filter((e) => e.from === "D1")
        .map((e) => e.to)
        .sort();

      // M0 is reached via the spine edge into D1's own label.
      expect(edgeTargetsFromD1).toContain("label:b2");
      expect(edgeTargetsFromD1).toContain("M1");
      const labelEdge = result.edges.find((e) => e.from === "label:b2");
      expect(labelEdge?.to).toBe("M0");
    });

    it("surfaces the merge edge when a dirty check-in bridges the branch's own parent branch through an archived bridge", () => {
      const mainBranch = makeBranch({
        id: "b1",
        name: "main",
        latest: "M1",
        created: 1000,
      });
      const devBranch = makeBranch({
        id: "b2",
        name: "dev1",
        latest: "D1",
        stack: [{ branch: "b1", revision: "M0" }],
        created: 2000,
      });

      const revisions = [
        makeRevision("M0", "b1"),
        makeRevision("M1", "b1", ["M0", ""]),
        makeRevision("A1", "arch-bridge", ["M0", ""]),
        makeRevision("A2", "arch-bridge", ["A1", "M1"]),
        makeRevision("D1", "b2", ["M0", "A2"]),
      ];

      const archivedBranches = {
        "arch-bridge": makeArchivedEntry({
          id: "arch-bridge",
          name: "arch-bridge",
          branchPointRevisionId: "M0",
          parentBranchId: "b1",
          latest: "A2",
        }),
      };

      const result = buildGraphLayout(
        revisions,
        [mainBranch, devBranch],
        null,
        undefined,
        undefined,
        archivedBranches
      );

      const edgeTargetsFromD1 = result.edges
        .filter((e) => e.from === "D1")
        .map((e) => e.to)
        .sort();

      // M0 goes via D1's own label; M1, through the archived bridge, is direct.
      expect(edgeTargetsFromD1).toContain("label:b2");
      expect(edgeTargetsFromD1).toContain("M1");
      const labelEdge = result.edges.find((e) => e.from === "label:b2");
      expect(labelEdge?.to).toBe("M0");
    });

    it("coalesces repeated same-branch merges in a single personal chain to the newest", () => {
      const mainBranch = makeBranch({
        id: "b1",
        name: "main",
        latest: "M2",
        created: 1000,
      });
      const devBranch = makeBranch({
        id: "b2",
        name: "dev1",
        latest: "D1",
        stack: [{ branch: "b1", revision: "M0" }],
        created: 2000,
      });

      const revisions = [
        makeRevision("M0", "b1"),
        makeRevision("M1", "b1", ["M0", ""]),
        makeRevision("M2", "b1", ["M1", ""]),
        makeRevision("D1", "b2", ["M0", "P4"]),
      ];

      const edgeOnlyRevisions: Record<string, IRevisionData> = {
        P1: makeRevision("P1", "personal-alice", ["M0", ""]),
        P2: makeRevision("P2", "personal-alice", ["P1", "M1"]),
        P3: makeRevision("P3", "personal-alice", ["P2", ""]),
        P4: makeRevision("P4", "personal-alice", ["P3", "M2"]),
      };

      const result = buildGraphLayout(
        revisions,
        [mainBranch, devBranch],
        null,
        edgeOnlyRevisions
      );

      const edgeTargetsFromD1 = result.edges
        .filter((e) => e.from === "D1")
        .map((e) => e.to)
        .sort();

      // M0 goes via D1's own label; the coalesced merge target M2 is direct.
      expect(edgeTargetsFromD1).toEqual(["M2", "label:b2"]);
      const labelEdge = result.edges.find((e) => e.from === "label:b2");
      expect(labelEdge?.to).toBe("M0");
    });

    it("skips backward merge edge when the personal chain merged an ancestor of the check-in's parent[0] (multi-user race)", () => {
      const mainBranch = makeBranch({
        id: "b1",
        name: "main",
        latest: "M0",
        created: 1000,
      });
      const devBranch = makeBranch({
        id: "b2",
        name: "dev1",
        latest: "R4",
        stack: [{ branch: "b1", revision: "M0" }],
        created: 2000,
      });

      const revisions = [
        makeRevision("M0", "b1"),
        makeRevision("R1", "b2", ["M0", ""]),
        makeRevision("R2", "b2", ["R1", ""]),
        makeRevision("R3", "b2", ["R2", ""]),
        makeRevision("R4", "b2", ["R3", "P2"]),
      ];

      const edgeOnlyRevisions: Record<string, IRevisionData> = {
        P1: makeRevision("P1", "personal-alice", ["R1", ""]),
        P2: makeRevision("P2", "personal-alice", ["P1", "R2"]),
      };

      const result = buildGraphLayout(
        revisions,
        [mainBranch, devBranch],
        null,
        edgeOnlyRevisions
      );

      const edgeTargetsFromR4 = result.edges
        .filter((e) => e.from === "R4")
        .map((e) => e.to);

      expect(edgeTargetsFromR4).toEqual(["R3"]);
    });
  });

  describe("previousPositions (position preservation)", () => {
    it("first build: seeds newest revision at X = 0 when previousPositions is undefined", () => {
      const mainBranch = makeBranch({ id: "b1", name: "main", latest: "3" });
      const revisions = [
        makeRevision("1", "b1"),
        makeRevision("2", "b1", ["1", ""]),
        makeRevision("3", "b1", ["2", ""]),
      ];

      const result = buildGraphLayout(revisions, [mainBranch], null);

      // Newest revision (last in ascending timestamp order) is "3" — lands at X = 0.
      // Older revisions extend into negative X, NODE_DISTANCE apart.
      expect(result.nodes["3"].x).toBe(0);
      expect(result.nodes["2"].x).toBe(-NODE_DISTANCE);
      expect(result.nodes["1"].x).toBe(-2 * NODE_DISTANCE);
    });

    describe("reveal and hide of an archived branch", () => {
      const mainBranch = makeBranch({ id: "b1", name: "main", latest: "3" });
      const archivedBranches = {
        "arch-1": makeArchivedEntry({
          id: "arch-1",
          name: "feature-x",
          branchPointRevisionId: "2",
          parentBranchId: "b1",
          latest: "11",
        }),
      };
      const hiddenRevisions = [
        makeRevision("1", "b1"),
        makeRevision("2", "b1", ["1", ""]),
        makeRevision("3", "b1", ["2", ""]),
      ];
      const revealedRevisions = [
        makeRevision("1", "b1"),
        makeRevision("2", "b1", ["1", ""]),
        makeRevision("10", "arch-1", ["2", ""]),
        makeRevision("11", "arch-1", ["10", ""]),
        makeRevision("3", "b1", ["2", ""]),
      ];

      const positionsOf = (result: ReturnType<typeof buildGraphLayout>) => {
        const positions: Record<string, number> = {};
        for (const node of Object.values(result.nodes)) {
          if (node.type === GraphNodeType.REVISION) positions[node.id] = node.x;
        }
        return positions;
      };

      const build = (
        revisions: IRevisionData[],
        revealed: string[],
        previousPositions?: Record<string, number>,
        anchorNodeId?: string
      ) =>
        buildGraphLayout(
          revisions,
          [mainBranch],
          null,
          undefined,
          previousPositions,
          archivedBranches,
          revealed,
          null,
          null,
          { anchorNodeId }
        );

      it("reveal with the branch point as anchor keeps the branch point x and moves the newest revision", () => {
        const hidden = positionsOf(build(hiddenRevisions, []));
        const revealed = build(revealedRevisions, ["arch-1"], hidden, "2");

        expect(revealed.nodes["2"].x).toBe(hidden["2"]);
        expect(revealed.nodes["3"].x).not.toBe(hidden["3"]);
      });

      it("reveal without an anchor keeps the newest overlapping revision x", () => {
        const hidden = positionsOf(build(hiddenRevisions, []));
        const revealed = build(revealedRevisions, ["arch-1"], hidden);

        expect(revealed.nodes["3"].x).toBe(hidden["3"]);
        expect(revealed.nodes["2"].x).not.toBe(hidden["2"]);
      });

      it("hide with the branch point as anchor keeps the branch point x", () => {
        const revealed = positionsOf(
          build(revealedRevisions, ["arch-1"], undefined)
        );
        const hidden = build(hiddenRevisions, [], revealed, "2");

        expect(hidden.nodes["2"].x).toBe(revealed["2"]);
        expect(hidden.nodes["3"].x).not.toBe(revealed["3"]);
      });

      it.each(["label:arch-1", "evicted"])(
        "anchor %s that is not a laid-out revision falls back to the newest overlapping revision",
        (anchorNodeId) => {
          const hidden = positionsOf(build(hiddenRevisions, []));
          const revealed = build(
            revealedRevisions,
            ["arch-1"],
            hidden,
            anchorNodeId
          );

          expect(revealed.nodes["3"].x).toBe(hidden["3"]);
        }
      );
    });

    it("empty-branch label nodes shift together with their parent revision across rebuilds", () => {
      const mainBranch = makeBranch({ id: "b1", name: "main", latest: "3" });
      const emptyBranch = makeBranch({
        id: "e1",
        name: "empty-feature",
        latest: "2",
        stack: [{ branch: "b1", revision: "2" }],
        created: 1800000000,
      });
      const initialRevisions = [
        makeRevision("1", "b1"),
        makeRevision("2", "b1", ["1", ""]),
        makeRevision("3", "b1", ["2", ""]),
      ];

      const firstBuild = buildGraphLayout(
        initialRevisions,
        [mainBranch, emptyBranch],
        null
      );

      const labelNode = Object.values(firstBuild.nodes).find(
        (n) => n.type === GraphNodeType.BRANCH_LABEL && n.branchId === "e1"
      );
      expect(labelNode).toBeDefined();

      // Relative offset between label and its parent revision
      const parentRevisionX = firstBuild.nodes["2"].x;
      const labelRelativeOffset = labelNode!.x - parentRevisionX;

      const previousPositions: Record<string, number> = {};
      for (const node of Object.values(firstBuild.nodes)) {
        if (node.type === GraphNodeType.REVISION) {
          previousPositions[node.id] = node.x;
        }
      }

      // Second build: prepend older revision
      const expandedRevisions = [makeRevision("0", "b1"), ...initialRevisions];
      const secondBuild = buildGraphLayout(
        expandedRevisions,
        [mainBranch, emptyBranch],
        null,
        undefined,
        previousPositions
      );

      const newLabelNode = Object.values(secondBuild.nodes).find(
        (n) => n.type === GraphNodeType.BRANCH_LABEL && n.branchId === "e1"
      );
      expect(newLabelNode).toBeDefined();

      // Label stays at the same relative offset from its (preserved) parent
      expect(newLabelNode!.x - secondBuild.nodes["2"].x).toBe(
        labelRelativeOffset
      );
    });

    it("filter intercalation: newest-of-overlap preserves position, older revisions shift by NODE_DISTANCE", () => {
      const mainBranch = makeBranch({ id: "b1", name: "main", latest: "3" });
      const featureBranch = makeBranch({
        id: "b2",
        name: "feature",
        latest: "F1",
        stack: [{ branch: "b1", revision: "1" }],
        created: 2000,
      });

      const initialRevisions = [
        makeRevision("1", "b1"),
        makeRevision("2", "b1", ["1", ""]),
        makeRevision("3", "b1", ["2", ""]),
      ];
      const firstBuild = buildGraphLayout(initialRevisions, [mainBranch], null);
      const previousPositions: Record<string, number> = {};
      for (const node of Object.values(firstBuild.nodes)) {
        if (node.type === GraphNodeType.REVISION) {
          previousPositions[node.id] = node.x;
        }
      }

      // Filter-in: feature branch becomes visible with a revision intercalated
      // between "2" and "3" in timestamp order
      const intercalatedRevisions = [
        makeRevision("1", "b1"),
        makeRevision("2", "b1", ["1", ""]),
        makeRevision("F1", "b2", ["2", ""]),
        makeRevision("3", "b1", ["2", ""]),
      ];
      const secondBuild = buildGraphLayout(
        intercalatedRevisions,
        [mainBranch, featureBranch],
        null,
        undefined,
        previousPositions
      );

      // Newest of overlap ("3") preserves position
      expect(secondBuild.nodes["3"].x).toBe(previousPositions["3"]);
      // Older revisions shift left by exactly one NODE_DISTANCE (one intercalated rev)
      expect(secondBuild.nodes["2"].x).toBe(
        previousPositions["2"] - NODE_DISTANCE
      );
      // "1" roots a depth-1 reservation, so it shifts left by that gap while
      // nodes after it are absorbed by the newest-overlap pin.
      expect(secondBuild.nodes["1"].x).toBe(
        previousPositions["1"] - NODE_DISTANCE * (1 + LABEL_SLOTS)
      );
      // Intercalated revision lands between "2"'s new position and "3"
      expect(secondBuild.nodes.F1.x).toBe(
        previousPositions["3"] - NODE_DISTANCE
      );
    });

    it("full eviction: re-seeds newest at X = 0 when previousPositions has no overlap with current revisions", () => {
      const mainBranch = makeBranch({ id: "b1", name: "main", latest: "3" });
      const revisions = [
        makeRevision("a", "b1"),
        makeRevision("b", "b1", ["a", ""]),
        makeRevision("c", "b1", ["b", ""]),
      ];

      // previousPositions from a completely different session — no revision IDs match
      const previousPositions = {
        "stale-1": -200,
        "stale-2": -100,
        "stale-3": 0,
      };

      const result = buildGraphLayout(
        revisions,
        [mainBranch],
        null,
        undefined,
        previousPositions
      );

      // Fresh seed: newest revision ("c") lands at X = 0 despite stale previousPositions
      expect(result.nodes.c.x).toBe(0);
      expect(result.nodes.b.x).toBe(-NODE_DISTANCE);
      expect(result.nodes.a.x).toBe(-2 * NODE_DISTANCE);
    });

    it("archiving: preserves surviving revision positions when some revisions are removed", () => {
      const mainBranch = makeBranch({ id: "b1", name: "main", latest: "4" });
      const initialRevisions = [
        makeRevision("1", "b1"),
        makeRevision("2", "b1", ["1", ""]),
        makeRevision("3", "b1", ["2", ""]),
        makeRevision("4", "b1", ["3", ""]),
      ];
      const firstBuild = buildGraphLayout(initialRevisions, [mainBranch], null);
      const previousPositions: Record<string, number> = {};
      for (const node of Object.values(firstBuild.nodes)) {
        if (node.type === GraphNodeType.REVISION) {
          previousPositions[node.id] = node.x;
        }
      }

      // Archive-equivalent: revisions "1" and "2" dropped from input
      const survivingRevisions = [
        makeRevision("3", "b1", ["2", ""]),
        makeRevision("4", "b1", ["3", ""]),
      ];
      const secondBuild = buildGraphLayout(
        survivingRevisions,
        [mainBranch],
        null,
        undefined,
        previousPositions
      );

      expect(secondBuild.nodes["3"].x).toBe(previousPositions["3"]);
      expect(secondBuild.nodes["4"].x).toBe(previousPositions["4"]);
    });

    it("progressive load: preserves existing revision positions when older revisions are prepended", () => {
      const mainBranch = makeBranch({ id: "b1", name: "main", latest: "3" });

      // First build
      const initialRevisions = [
        makeRevision("1", "b1"),
        makeRevision("2", "b1", ["1", ""]),
        makeRevision("3", "b1", ["2", ""]),
      ];
      const firstBuild = buildGraphLayout(initialRevisions, [mainBranch], null);

      const previousPositions: Record<string, number> = {};
      for (const node of Object.values(firstBuild.nodes)) {
        if (node.type === GraphNodeType.REVISION) {
          previousPositions[node.id] = node.x;
        }
      }

      // Second build: older revision "0" prepended
      const expandedRevisions = [makeRevision("0", "b1"), ...initialRevisions];
      const secondBuild = buildGraphLayout(
        expandedRevisions,
        [mainBranch],
        null,
        undefined,
        previousPositions
      );

      // Existing positions preserved exactly
      expect(secondBuild.nodes["1"].x).toBe(previousPositions["1"]);
      expect(secondBuild.nodes["2"].x).toBe(previousPositions["2"]);
      expect(secondBuild.nodes["3"].x).toBe(previousPositions["3"]);
      // New older revision extends further left
      expect(secondBuild.nodes["0"].x).toBe(
        previousPositions["1"] - NODE_DISTANCE
      );
    });
  });

  describe("archived branches", () => {
    const mainBranch = makeBranch({ id: "main", name: "main" });

    it("emits empty archiveIcons when no archived branches", () => {
      const revisions = [makeRevision("1", "main")];
      const result = buildGraphLayout(revisions, [mainBranch], null);
      expect(result.archiveIcons).toEqual([]);
    });

    it("emits one archive icon per shared branch-point revision on an active branch", () => {
      const revisions = [
        makeRevision("1", "main"),
        makeRevision("2", "main", ["1", ""]),
      ];
      const archivedBranches = {
        "archived-leaf": makeArchivedEntry({
          id: "archived-leaf",
          name: "feature-x",
          branchPointRevisionId: "2",
          parentBranchId: "main",
          latest: "10",
        }),
      };
      const result = buildGraphLayout(
        revisions,
        [mainBranch],
        null,
        undefined,
        undefined,
        archivedBranches
      );
      expect(result.archiveIcons).toHaveLength(1);
      expect(result.archiveIcons[0].branchIds).toEqual(["archived-leaf"]);
      expect(result.archiveIcons[0].branchPointRevisionId).toBe("2");
      expect(result.archiveIcons[0].y).toBeGreaterThan(result.nodes["2"].y);
    });

    it("groups multiple archives sharing a branch-point into one icon (sibling case)", () => {
      const revisions = [
        makeRevision("1", "main"),
        makeRevision("2", "main", ["1", ""]),
      ];
      const archivedBranches = {
        "sib-a": makeArchivedEntry({
          id: "sib-a",
          name: "sibling-a",
          branchPointRevisionId: "2",
          parentBranchId: "main",
          created: 1700000001,
          latest: "10",
        }),
        "sib-b": makeArchivedEntry({
          id: "sib-b",
          name: "sibling-b",
          branchPointRevisionId: "2",
          parentBranchId: "main",
          created: 1700000002,
          latest: "11",
        }),
      };
      const result = buildGraphLayout(
        revisions,
        [mainBranch],
        null,
        undefined,
        undefined,
        archivedBranches
      );
      expect(result.archiveIcons).toHaveLength(1);
      // Sorted by created ascending.
      expect(result.archiveIcons[0].branchIds).toEqual(["sib-a", "sib-b"]);
    });

    it("skips icon emission when the anchor revision is not on a currently-visible branch (drill-down rule)", () => {
      const revisions = [makeRevision("1", "main")];
      const archivedBranches = {
        // anchor not in rendered nodes
        orphan: makeArchivedEntry({
          id: "orphan",
          name: "orphan",
          branchPointRevisionId: "unknown-rev",
          latest: "10",
        }),
      };
      const result = buildGraphLayout(
        revisions,
        [mainBranch],
        null,
        undefined,
        undefined,
        archivedBranches
      );
      expect(result.archiveIcons).toEqual([]);
    });

    it("emits an archived-lineage edge with chain when resolving past a hidden archived branch", () => {
      const descendantBranch = makeBranch({
        id: "descendant",
        name: "descendant",
        stack: [{ branch: "archived-intermediate", revision: "2" }],
      });
      const revisions = [
        makeRevision("1", "main"),
        makeRevision("2", "archived-intermediate", ["1", ""]),
        makeRevision("3", "descendant", ["2", ""]),
      ];
      const archivedBranches = {
        "archived-intermediate": makeArchivedEntry({
          id: "archived-intermediate",
          name: "intermediate",
          branchPointRevisionId: "1",
          parentBranchId: "main",
          latest: "2",
        }),
      };
      const result = buildGraphLayout(
        revisions,
        [mainBranch, descendantBranch],
        null,
        undefined,
        undefined,
        archivedBranches
      );
      // "3" is descendant's first revision, so the chain lives on its label's
      // origin edge, not on the revision's spine edge.
      expect(
        result.edges.some((e) => e.from === "3" && e.to === "label:descendant")
      ).toBe(true);
      const lineageEdge = result.edges.find((e) => (e.chain?.length ?? 0) > 0);
      expect(lineageEdge).toBeDefined();
      expect(lineageEdge?.chain).toEqual(["archived-intermediate"]);
      expect(lineageEdge?.from).toBe("label:descendant");
      expect(lineageEdge?.to).toBe("1");
    });

    it("sets showSyncedDot=true when icon represents the synced branch and synced branch is hidden", () => {
      const revisions = [
        makeRevision("1", "main"),
        makeRevision("2", "main", ["1", ""]),
      ];
      const archivedBranches = {
        "archived-leaf": makeArchivedEntry({
          id: "archived-leaf",
          name: "feature-x",
          branchPointRevisionId: "2",
          parentBranchId: "main",
          latest: "10",
        }),
      };
      const result = buildGraphLayout(
        revisions,
        [mainBranch],
        null,
        undefined,
        undefined,
        archivedBranches,
        [],
        "archived-leaf"
      );
      expect(result.archiveIcons).toHaveLength(1);
      expect(result.archiveIcons[0].showSyncedDot).toBe(true);
    });

    it("sets showSyncedDot=false when icon represents the synced branch but it is revealed", () => {
      const revisions = [
        makeRevision("1", "main"),
        makeRevision("2", "main", ["1", ""]),
        makeRevision("10", "archived-leaf", ["2", ""]),
      ];
      const archivedBranches = {
        "archived-leaf": makeArchivedEntry({
          id: "archived-leaf",
          name: "feature-x",
          branchPointRevisionId: "2",
          parentBranchId: "main",
          latest: "10",
        }),
      };
      const result = buildGraphLayout(
        revisions,
        [mainBranch],
        null,
        undefined,
        undefined,
        archivedBranches,
        ["archived-leaf"],
        "archived-leaf"
      );
      expect(result.archiveIcons).toHaveLength(1);
      expect(result.archiveIcons[0].showSyncedDot).toBe(false);
    });

    it("sets showSyncedDot=false on icons whose branchIds do not include the synced branch", () => {
      const revisions = [
        makeRevision("1", "main"),
        makeRevision("2", "main", ["1", ""]),
      ];
      const archivedBranches = {
        "archived-other": makeArchivedEntry({
          id: "archived-other",
          name: "other",
          branchPointRevisionId: "2",
          parentBranchId: "main",
          latest: "10",
        }),
      };
      const result = buildGraphLayout(
        revisions,
        [mainBranch],
        null,
        undefined,
        undefined,
        archivedBranches,
        [],
        "different-branch"
      );
      expect(result.archiveIcons).toHaveLength(1);
      expect(result.archiveIcons[0].showSyncedDot).toBe(false);
    });

    it("sets showSyncedDot=false when syncedBranchId is null", () => {
      const revisions = [
        makeRevision("1", "main"),
        makeRevision("2", "main", ["1", ""]),
      ];
      const archivedBranches = {
        "archived-leaf": makeArchivedEntry({
          id: "archived-leaf",
          name: "feature-x",
          branchPointRevisionId: "2",
          parentBranchId: "main",
          latest: "10",
        }),
      };
      const result = buildGraphLayout(
        revisions,
        [mainBranch],
        null,
        undefined,
        undefined,
        archivedBranches
      );
      expect(result.archiveIcons).toHaveLength(1);
      expect(result.archiveIcons[0].showSyncedDot).toBe(false);
    });
  });

  describe("revealed archived branches (revealedArchivedBranchIds)", () => {
    const mainBranch = makeBranch({
      id: "main",
      name: "main",
      created: 1000,
    });

    it("still emits an archive icon when the branch is revealed (always-emit rule)", () => {
      const revisions = [
        makeRevision("1", "main"),
        makeRevision("2", "main", ["1", ""]),
        makeRevision("10", "archived-leaf", ["2", ""]),
      ];
      const archivedBranches = {
        "archived-leaf": makeArchivedEntry({
          id: "archived-leaf",
          name: "feature-x",
          branchPointRevisionId: "2",
          parentBranchId: "main",
          latest: "10",
        }),
      };
      const result = buildGraphLayout(
        revisions,
        [mainBranch],
        null,
        undefined,
        undefined,
        archivedBranches,
        ["archived-leaf"]
      );
      expect(result.archiveIcons).toHaveLength(1);
      expect(result.archiveIcons[0].branchIds).toEqual(["archived-leaf"]);
    });

    it("synthesizes a lane for a revealed archived branch and assigns its revisions", () => {
      const archivedBranches = {
        "archived-leaf": makeArchivedEntry({
          id: "archived-leaf",
          name: "feature-x",
          branchPointRevisionId: "2",
          created: 1700000500,
          latest: "10",
        }),
      };
      const revisions = [
        makeRevision("1", "main"),
        makeRevision("2", "main", ["1", ""]),
        makeRevision("10", "archived-leaf", ["2", ""]),
      ];
      const result = buildGraphLayout(
        revisions,
        [mainBranch],
        null,
        undefined,
        undefined,
        archivedBranches,
        ["archived-leaf"]
      );
      expect(result.branchLanes["archived-leaf"]).toBeDefined();
      expect(result.nodes["10"]).toBeDefined();
      expect(result.nodes["10"].branchId).toBe("archived-leaf");
      expect(result.branches.map((b) => b.id)).toContain("archived-leaf");
    });

    it("interleaves a revealed archived branch by `created` alongside active non-personal branches", () => {
      const olderActive = makeBranch({
        id: "older",
        name: "older",
        created: 500,
      });
      const newerActive = makeBranch({
        id: "newer",
        name: "newer",
        created: 2000,
      });
      const archivedBranches = {
        "archived-mid": makeArchivedEntry({
          id: "archived-mid",
          name: "mid",
          branchPointRevisionId: "1",
          created: 1500,
          latest: "20",
        }),
      };
      const revisions = [
        makeRevision("1", "main"),
        makeRevision("o1", "older", ["1", ""]),
        makeRevision("n1", "newer", ["1", ""]),
        makeRevision("20", "archived-mid", ["1", ""]),
      ];
      const result = buildGraphLayout(
        revisions,
        [mainBranch, olderActive, newerActive],
        null,
        undefined,
        undefined,
        archivedBranches,
        ["archived-mid"]
      );
      expect(result.branchLanes.main).toBe(0);
      expect(result.branchLanes.older).toBe(1);
      expect(result.branchLanes["archived-mid"]).toBe(2);
      expect(result.branchLanes.newer).toBe(3);
    });

    it("removes the archived-lineage edge when the chain member is revealed", () => {
      const descendantBranch = makeBranch({
        id: "descendant",
        name: "descendant",
        stack: [{ branch: "archived-intermediate", revision: "2" }],
      });
      const revisions = [
        makeRevision("1", "main"),
        makeRevision("2", "archived-intermediate", ["1", ""]),
        makeRevision("3", "descendant", ["2", ""]),
      ];
      const archivedBranches = {
        "archived-intermediate": makeArchivedEntry({
          id: "archived-intermediate",
          name: "intermediate",
          branchPointRevisionId: "1",
          parentBranchId: "main",
          latest: "2",
        }),
      };
      const hidden = buildGraphLayout(
        revisions,
        [mainBranch, descendantBranch],
        null,
        undefined,
        undefined,
        archivedBranches,
        []
      );
      expect(
        hidden.edges.find((e) => (e.chain?.length ?? 0) > 0)
      ).toBeDefined();
      const shown = buildGraphLayout(
        revisions,
        [mainBranch, descendantBranch],
        null,
        undefined,
        undefined,
        archivedBranches,
        ["archived-intermediate"]
      );
      expect(
        shown.edges.find((e) => (e.chain?.length ?? 0) > 0)
      ).toBeUndefined();
    });

    it("falls back to original behavior when revealedArchivedBranchIds is empty", () => {
      const revisions = [
        makeRevision("1", "main"),
        makeRevision("2", "main", ["1", ""]),
      ];
      const archivedBranches = {
        "archived-leaf": makeArchivedEntry({
          id: "archived-leaf",
          name: "feature-x",
          branchPointRevisionId: "2",
          parentBranchId: "main",
          latest: "10",
        }),
      };
      const result = buildGraphLayout(
        revisions,
        [mainBranch],
        null,
        undefined,
        undefined,
        archivedBranches,
        []
      );
      expect(result.archiveIcons).toHaveLength(1);
      expect(result.archiveIcons[0].branchIds).toEqual(["archived-leaf"]);
    });
  });

  describe("multi-archive chains and sibling groups", () => {
    const mainBranch = makeBranch({ id: "main", name: "main", created: 1000 });

    it("emits a length-2 archived-lineage edge in parent-to-descendant order when the walk crosses two hidden archives", () => {
      const descendantBranch = makeBranch({
        id: "descendant",
        name: "descendant",
        stack: [{ branch: "archive-b", revision: "b-rev" }],
      });
      const revisions = [
        makeRevision("1", "main"),
        makeRevision("a-rev", "archive-a", ["1", ""]),
        makeRevision("b-rev", "archive-b", ["a-rev", ""]),
        makeRevision("d-rev", "descendant", ["b-rev", ""]),
      ];
      const archivedBranches = {
        "archive-a": makeArchivedEntry({
          id: "archive-a",
          name: "feat-a",
          branchPointRevisionId: "1",
          parentBranchId: "main",
          latest: "a-rev",
        }),
        "archive-b": makeArchivedEntry({
          id: "archive-b",
          name: "feat-b",
          branchPointRevisionId: "a-rev",
          parentBranchId: "archive-a",
          latest: "b-rev",
        }),
      };
      const result = buildGraphLayout(
        revisions,
        [mainBranch, descendantBranch],
        null,
        undefined,
        undefined,
        archivedBranches
      );
      const lineageEdge = result.edges.find((e) => (e.chain?.length ?? 0) >= 2);
      expect(lineageEdge).toBeDefined();
      expect(lineageEdge?.chain).toEqual(["archive-a", "archive-b"]);
      expect(lineageEdge?.from).toBe("label:descendant");
      expect(lineageEdge?.to).toBe("1");
    });

    it("renders only the outermost archive's icon for a length-2 chain (primary-only drill-down)", () => {
      const descendantBranch = makeBranch({
        id: "descendant",
        name: "descendant",
        stack: [{ branch: "main", revision: "1" }],
      });
      const revisions = [
        makeRevision("1", "main"),
        makeRevision("a-rev", "archive-a", ["1", ""]),
        makeRevision("b-rev", "archive-b", ["a-rev", ""]),
        makeRevision("d-rev", "descendant", ["b-rev", ""]),
      ];
      const archivedBranches = {
        "archive-a": makeArchivedEntry({
          id: "archive-a",
          name: "feat-a",
          branchPointRevisionId: "1",
          parentBranchId: "main",
          latest: "a-rev",
        }),
        "archive-b": makeArchivedEntry({
          id: "archive-b",
          name: "feat-b",
          branchPointRevisionId: "a-rev",
          parentBranchId: "archive-a",
          latest: "b-rev",
        }),
      };
      const result = buildGraphLayout(
        revisions,
        [mainBranch, descendantBranch],
        null,
        undefined,
        undefined,
        archivedBranches
      );
      expect(result.archiveIcons).toHaveLength(1);
      expect(result.archiveIcons[0].branchIds).toEqual(["archive-a"]);
    });

    it("exposes the deeper archive's icon after the outermost is revealed (drill-down step)", () => {
      const descendantBranch = makeBranch({
        id: "descendant",
        name: "descendant",
        stack: [{ branch: "main", revision: "1" }],
      });
      const revisions = [
        makeRevision("1", "main"),
        makeRevision("a-rev", "archive-a", ["1", ""]),
        makeRevision("b-rev", "archive-b", ["a-rev", ""]),
        makeRevision("d-rev", "descendant", ["b-rev", ""]),
      ];
      const archivedBranches = {
        "archive-a": makeArchivedEntry({
          id: "archive-a",
          name: "feat-a",
          branchPointRevisionId: "1",
          parentBranchId: "main",
          latest: "a-rev",
        }),
        "archive-b": makeArchivedEntry({
          id: "archive-b",
          name: "feat-b",
          branchPointRevisionId: "a-rev",
          parentBranchId: "archive-a",
          latest: "b-rev",
        }),
      };
      const result = buildGraphLayout(
        revisions,
        [mainBranch, descendantBranch],
        null,
        undefined,
        undefined,
        archivedBranches,
        ["archive-a"]
      );
      const icons = result.archiveIcons.map((i) => i.branchIds);
      expect(icons).toEqual(
        expect.arrayContaining([["archive-a"], ["archive-b"]])
      );
      expect(icons).toHaveLength(2);
    });

    it("groups three siblings sharing one branch-point into a single icon with badge-count 3", () => {
      const revisions = [
        makeRevision("1", "main"),
        makeRevision("2", "main", ["1", ""]),
      ];
      const archivedBranches = {
        "sib-a": makeArchivedEntry({
          id: "sib-a",
          name: "sibling-a",
          branchPointRevisionId: "2",
          parentBranchId: "main",
          created: 1700000001,
          latest: "10",
        }),
        "sib-b": makeArchivedEntry({
          id: "sib-b",
          name: "sibling-b",
          branchPointRevisionId: "2",
          parentBranchId: "main",
          created: 1700000002,
          latest: "11",
        }),
        "sib-c": makeArchivedEntry({
          id: "sib-c",
          name: "sibling-c",
          branchPointRevisionId: "2",
          parentBranchId: "main",
          created: 1700000003,
          latest: "12",
        }),
      };
      const result = buildGraphLayout(
        revisions,
        [mainBranch],
        null,
        undefined,
        undefined,
        archivedBranches
      );
      expect(result.archiveIcons).toHaveLength(1);
      expect(result.archiveIcons[0].branchIds).toEqual([
        "sib-a",
        "sib-b",
        "sib-c",
      ]);
    });

    it("tree-shaped chain: two archived children grouped under a single icon at the parent's tip after the parent is revealed", () => {
      const childOneActive = makeBranch({
        id: "active-c1",
        name: "active-c1",
        stack: [{ branch: "archive-b1", revision: "b1-rev" }],
      });
      const childTwoActive = makeBranch({
        id: "active-c2",
        name: "active-c2",
        stack: [{ branch: "archive-b2", revision: "b2-rev" }],
      });
      const revisions = [
        makeRevision("1", "main"),
        makeRevision("a-rev", "archive-a", ["1", ""]),
        makeRevision("b1-rev", "archive-b1", ["a-rev", ""]),
        makeRevision("b2-rev", "archive-b2", ["a-rev", ""]),
        makeRevision("c1-rev", "active-c1", ["b1-rev", ""]),
        makeRevision("c2-rev", "active-c2", ["b2-rev", ""]),
      ];
      const archivedBranches = {
        "archive-a": makeArchivedEntry({
          id: "archive-a",
          name: "feat-a",
          branchPointRevisionId: "1",
          parentBranchId: "main",
          latest: "a-rev",
        }),
        "archive-b1": makeArchivedEntry({
          id: "archive-b1",
          name: "feat-b1",
          branchPointRevisionId: "a-rev",
          parentBranchId: "archive-a",
          created: 1700000010,
          latest: "b1-rev",
        }),
        "archive-b2": makeArchivedEntry({
          id: "archive-b2",
          name: "feat-b2",
          branchPointRevisionId: "a-rev",
          parentBranchId: "archive-a",
          created: 1700000020,
          latest: "b2-rev",
        }),
      };
      const initial = buildGraphLayout(
        revisions,
        [mainBranch, childOneActive, childTwoActive],
        null,
        undefined,
        undefined,
        archivedBranches
      );
      expect(initial.archiveIcons).toHaveLength(1);
      expect(initial.archiveIcons[0].branchIds).toEqual(["archive-a"]);

      const revealed = buildGraphLayout(
        revisions,
        [mainBranch, childOneActive, childTwoActive],
        null,
        undefined,
        undefined,
        archivedBranches,
        ["archive-a"]
      );
      const siblingIcon = revealed.archiveIcons.find(
        (i) => i.branchIds.length === 2
      );
      expect(siblingIcon).toBeDefined();
      expect(siblingIcon?.branchIds).toEqual(["archive-b1", "archive-b2"]);
    });

    it("interleaves revealed chain members by `created` alongside active non-personal branches", () => {
      const earlyActive = makeBranch({
        id: "early-active",
        name: "early",
        created: 500,
      });
      const lateActive = makeBranch({
        id: "late-active",
        name: "late",
        created: 3000,
      });
      const archivedBranches = {
        "chain-mid-a": makeArchivedEntry({
          id: "chain-mid-a",
          name: "mid-a",
          branchPointRevisionId: "1",
          parentBranchId: "main",
          created: 1500,
          latest: "ma-rev",
        }),
        "chain-mid-b": makeArchivedEntry({
          id: "chain-mid-b",
          name: "mid-b",
          branchPointRevisionId: "ma-rev",
          parentBranchId: "chain-mid-a",
          created: 2500,
          latest: "mb-rev",
        }),
      };
      const revisions = [
        makeRevision("1", "main"),
        makeRevision("e-rev", "early-active", ["1", ""]),
        makeRevision("l-rev", "late-active", ["1", ""]),
        makeRevision("ma-rev", "chain-mid-a", ["1", ""]),
        makeRevision("mb-rev", "chain-mid-b", ["ma-rev", ""]),
      ];
      const result = buildGraphLayout(
        revisions,
        [mainBranch, earlyActive, lateActive],
        null,
        undefined,
        undefined,
        archivedBranches,
        ["chain-mid-a", "chain-mid-b"]
      );
      expect(result.branchLanes.main).toBe(0);
      expect(result.branchLanes["early-active"]).toBe(1);
      expect(result.branchLanes["chain-mid-a"]).toBe(2);
      expect(result.branchLanes["chain-mid-b"]).toBe(3);
      expect(result.branchLanes["late-active"]).toBe(4);
    });

    it("packs revealed chain members with reuseLanes, each below its parent", () => {
      const earlyActive = makeBranch({
        id: "early-active",
        name: "early",
        created: 500,
      });
      const lateActive = makeBranch({
        id: "late-active",
        name: "late",
        created: 3000,
      });
      const archivedBranches = {
        "chain-mid-a": makeArchivedEntry({
          id: "chain-mid-a",
          name: "mid-a",
          branchPointRevisionId: "1",
          parentBranchId: "main",
          created: 1500,
          latest: "ma-rev",
        }),
        "chain-mid-b": makeArchivedEntry({
          id: "chain-mid-b",
          name: "mid-b",
          branchPointRevisionId: "ma-rev",
          parentBranchId: "chain-mid-a",
          created: 2500,
          latest: "mb-rev",
        }),
      };
      const revisions = [
        makeRevision("1", "main"),
        makeRevision("e-rev", "early-active", ["1", ""]),
        makeRevision("l-rev", "late-active", ["1", ""]),
        makeRevision("ma-rev", "chain-mid-a", ["1", ""]),
        makeRevision("mb-rev", "chain-mid-b", ["ma-rev", ""]),
      ];
      const result = buildGraphLayout(
        revisions,
        [mainBranch, earlyActive, lateActive],
        null,
        undefined,
        undefined,
        archivedBranches,
        ["chain-mid-a", "chain-mid-b"],
        null,
        null,
        { reuseLanes: true }
      );

      const ordered = orderBranchesForLayout(
        [
          mainBranch,
          earlyActive,
          lateActive,
          { ...archivedBranches["chain-mid-a"], displayName: "mid-a" },
          { ...archivedBranches["chain-mid-b"], displayName: "mid-b" },
        ],
        null
      );
      expect(ordered.map((b) => b.id)).toEqual([
        "main",
        "early-active",
        "chain-mid-a",
        "chain-mid-b",
        "late-active",
      ]);

      expect(result.branchLanes.main).toBe(0);
      // main, early, chain-mid-a and late all span x = 0, so none can share.
      expect(
        new Set([
          result.branchLanes.main,
          result.branchLanes["early-active"],
          result.branchLanes["chain-mid-a"],
          result.branchLanes["late-active"],
        ]).size
      ).toBe(4);
      // chain-mid-b forks past early-active's last revision, but only by one
      // node gap — short of MIN_LANE_REUSE_GAP — so it takes a lane of its own
      // rather than butting up against early-active on a shared one.
      expect(result.branchLanes["chain-mid-b"]).not.toBe(
        result.branchLanes["early-active"]
      );
      expect(result.branchLanes["chain-mid-b"]).toBeGreaterThan(
        result.branchLanes["chain-mid-a"] ?? Number.POSITIVE_INFINITY
      );
    });
  });

  describe("archived empty branches", () => {
    const mainBranch = makeBranch({ id: "main", name: "main", created: 1000 });

    it("suppresses nested-archive icon when immediate parent is also a hidden archive (primary-only rule)", () => {
      const revisions = [
        makeRevision("1", "main"),
        makeRevision("2", "main", ["1", ""]),
      ];
      const archivedBranches = {
        "primary-archive": makeArchivedEntry({
          id: "primary-archive",
          name: "primary",
          branchPointRevisionId: "2",
          parentBranchId: "main",
          latest: "2",
        }),
        "nested-archive": makeArchivedEntry({
          id: "nested-archive",
          name: "nested",
          branchPointRevisionId: "2",
          parentBranchId: "primary-archive",
          latest: "2",
        }),
      };
      const result = buildGraphLayout(
        revisions,
        [mainBranch],
        null,
        undefined,
        undefined,
        archivedBranches
      );
      expect(result.archiveIcons).toHaveLength(1);
      expect(result.archiveIcons[0].branchIds).toEqual(["primary-archive"]);
    });

    it("keeps icon sync dot off for chained empty hidden archive when the parent branching revision is rendered (dot lives on that revision node)", () => {
      const revisions = [
        makeRevision("1", "main"),
        makeRevision("2", "main", ["1", ""]),
      ];
      const archivedBranches = {
        "empty-a": makeArchivedEntry({
          id: "empty-a",
          name: "empty-a",
          branchPointRevisionId: "2",
          parentBranchId: "main",
          latest: "2",
        }),
        "empty-b": makeArchivedEntry({
          id: "empty-b",
          name: "empty-b",
          branchPointRevisionId: "2",
          parentBranchId: "empty-a",
          latest: "2",
        }),
      };
      const result = buildGraphLayout(
        revisions,
        [mainBranch],
        null,
        undefined,
        undefined,
        archivedBranches,
        [],
        "empty-b",
        "2"
      );
      expect(result.archiveIcons).toHaveLength(1);
      expect(result.archiveIcons[0].branchIds).toEqual(["empty-a"]);
      expect(result.archiveIcons[0].showSyncedDot).toBe(false);
    });

    it("places sync dot on the topmost archive icon when synced via a personal branch off a hidden empty chain (personal lane collapses, no node home)", () => {
      const personalX = makeBranch({
        id: "personal-x",
        name: "personal-x",
        category: BranchCategory.PERSONAL,
        latest: "100",
        stack: [{ branch: "empty-b", revision: "2" }],
        created: 4000,
      });
      const revisions = [
        makeRevision("1", "main"),
        makeRevision("2", "main", ["1", ""]),
        makeRevision("100", "personal-x", ["2", ""]),
      ];
      const archivedBranches = {
        "empty-a": makeArchivedEntry({
          id: "empty-a",
          name: "empty-a",
          branchPointRevisionId: "2",
          parentBranchId: "main",
          latest: "2",
        }),
        "empty-b": makeArchivedEntry({
          id: "empty-b",
          name: "empty-b",
          branchPointRevisionId: "2",
          parentBranchId: "empty-a",
          latest: "2",
        }),
      };
      const result = buildGraphLayout(
        revisions,
        [mainBranch, personalX],
        null,
        undefined,
        undefined,
        archivedBranches,
        [],
        "empty-b",
        "100"
      );
      expect(result.nodes["100"]).toBeUndefined();
      expect(result.archiveIcons).toHaveLength(1);
      expect(result.archiveIcons[0].branchIds).toEqual(["empty-a"]);
      expect(result.archiveIcons[0].showSyncedDot).toBe(true);
    });

    it("keeps icon sync dot off when the personal branch lane is rendered (auto-revealed parent surfaces P_rev as the dot home)", () => {
      const personalX = makeBranch({
        id: "personal-x",
        name: "personal-x",
        category: BranchCategory.PERSONAL,
        latest: "100",
        stack: [{ branch: "empty-a", revision: "2" }],
        created: 4000,
      });
      const revisions = [
        makeRevision("1", "main"),
        makeRevision("2", "main", ["1", ""]),
        makeRevision("100", "personal-x", ["2", ""]),
      ];
      const archivedBranches = {
        "empty-a": makeArchivedEntry({
          id: "empty-a",
          name: "empty-a",
          branchPointRevisionId: "2",
          parentBranchId: "main",
          latest: "2",
        }),
      };
      const result = buildGraphLayout(
        revisions,
        [mainBranch, personalX],
        null,
        undefined,
        undefined,
        archivedBranches,
        ["empty-a"],
        "empty-a",
        "100"
      );
      expect(result.nodes["100"]).toBeDefined();
      for (const icon of result.archiveIcons) {
        expect(icon.showSyncedDot).toBe(false);
      }
    });

    it("anchors icon on a visible empty parent's label", () => {
      const visibleEmpty = makeBranch({
        id: "visible-empty",
        name: "visible-empty",
        latest: "2",
        stack: [{ branch: "main", revision: "2" }],
      });
      const revisions = [
        makeRevision("1", "main"),
        makeRevision("2", "main", ["1", ""]),
      ];
      const archivedBranches = {
        "nested-archive": makeArchivedEntry({
          id: "nested-archive",
          name: "nested",
          branchPointRevisionId: "2",
          parentBranchId: "visible-empty",
          latest: "2",
        }),
      };
      const result = buildGraphLayout(
        revisions,
        [mainBranch, visibleEmpty],
        null,
        undefined,
        undefined,
        archivedBranches
      );
      expect(result.archiveIcons).toHaveLength(1);
      const labelNode = Object.values(result.nodes).find(
        (n) =>
          n.type === GraphNodeType.BRANCH_LABEL &&
          n.branchId === visibleEmpty.id
      );
      expect(labelNode).toBeDefined();
      expect(result.archiveIcons[0].x).toBe(labelNode!.x);
      expect(result.archiveIcons[0].branchIds).toEqual(["nested-archive"]);
    });

    it("routes a leaf edge through the visible empty ancestor's label, skipping hidden archive in between", () => {
      const visibleEmpty = makeBranch({
        id: "visible-empty",
        name: "visible-empty",
        latest: "2",
        stack: [{ branch: "main", revision: "2" }],
      });
      const descendant = makeBranch({
        id: "descendant",
        name: "descendant",
        latest: "10",
        stack: [{ branch: "hidden-archive", revision: "2" }],
      });
      const revisions = [
        makeRevision("1", "main"),
        makeRevision("2", "main", ["1", ""]),
        makeRevision("10", "descendant", ["2", ""]),
      ];
      const archivedBranches = {
        "hidden-archive": makeArchivedEntry({
          id: "hidden-archive",
          name: "hidden",
          branchPointRevisionId: "2",
          parentBranchId: "visible-empty",
          latest: "2",
        }),
      };
      const result = buildGraphLayout(
        revisions,
        [mainBranch, visibleEmpty, descendant],
        null,
        undefined,
        undefined,
        archivedBranches
      );
      const labelNode = Object.values(result.nodes).find(
        (n) =>
          n.type === GraphNodeType.BRANCH_LABEL &&
          n.branchId === visibleEmpty.id
      );
      expect(labelNode).toBeDefined();
      // "10" is descendant's first revision, so the chain lives on its label's
      // origin edge to visible-empty's label.
      expect(
        result.edges.some((e) => e.from === "10" && e.to === "label:descendant")
      ).toBe(true);
      const labelEdge = result.edges.find(
        (e) => e.from === "label:descendant" && e.to === labelNode!.id
      );
      expect(labelEdge).toBeDefined();
      expect(labelEdge?.chain).toEqual(["hidden-archive"]);
    });

    it("positions an active empty branch label when its parent is a hidden archive (effective branch-point reservation)", () => {
      const activeEmpty = makeBranch({
        id: "active-empty",
        name: "active-empty",
        latest: "2",
        stack: [{ branch: "hidden-non-empty", revision: "2" }],
      });
      const descendant = makeBranch({
        id: "descendant",
        name: "descendant",
        latest: "10",
        stack: [{ branch: "active-empty", revision: "2" }],
      });
      const revisions = [
        makeRevision("1", "main"),
        makeRevision("2", "main", ["1", ""]),
        makeRevision("10", "descendant", ["2", ""]),
      ];
      const archivedBranches = {
        "hidden-non-empty": makeArchivedEntry({
          id: "hidden-non-empty",
          name: "hidden",
          branchPointRevisionId: "2",
          parentBranchId: "main",
          latest: "2",
        }),
      };
      const result = buildGraphLayout(
        revisions,
        [mainBranch, activeEmpty, descendant],
        null,
        undefined,
        undefined,
        archivedBranches
      );
      const labelNode = Object.values(result.nodes).find(
        (n) =>
          n.type === GraphNodeType.BRANCH_LABEL && n.branchId === activeEmpty.id
      );
      expect(labelNode).toBeDefined();
      const descendantNode = result.nodes["10"];
      expect(descendantNode).toBeDefined();
      expect(labelNode!.x).toBeLessThan(descendantNode.x);
      const labelParentEdge = result.edges.find(
        (e) => e.from === labelNode!.id
      );
      expect(labelParentEdge).toBeDefined();
      expect(labelParentEdge?.chain).toEqual(["hidden-non-empty"]);
    });

    const reservedGap = (depth: number) =>
      NODE_DISTANCE * (1 + depth * LABEL_SLOTS);

    const findLabelNode = (
      result: ReturnType<typeof buildGraphLayout>,
      branchId: string
    ) =>
      Object.values(result.nodes).find(
        (n) => n.type === GraphNodeType.BRANCH_LABEL && n.branchId === branchId
      );

    // Scoped to topologies with no non-empty branch forking anywhere, so
    // every-fork-point reservation cannot legitimately move these.
    describe("invariant", () => {
      it("reserves a depth-1 gap for a single empty branch (no archive involved)", () => {
        const a = makeBranch({
          id: "A",
          name: "A",
          latest: "2",
          stack: [{ branch: "main", revision: "2" }],
          created: 2000,
        });
        const revisions = [
          makeRevision("1", "main"),
          makeRevision("2", "main", ["1", ""]),
          makeRevision("3", "main", ["2", ""]),
        ];
        const result = buildGraphLayout(revisions, [mainBranch, a], null);
        expect(result.nodes["3"].x - result.nodes["2"].x).toBe(reservedGap(1));
      });

      it("reserves a depth-2 gap for a pure two-deep empty chain (no archive involved)", () => {
        const a = makeBranch({
          id: "A",
          name: "A",
          latest: "2",
          stack: [{ branch: "main", revision: "2" }],
          created: 2000,
        });
        const b = makeBranch({
          id: "B",
          name: "B",
          latest: "2",
          stack: [{ branch: "A", revision: "2" }],
          created: 3000,
        });
        const revisions = [
          makeRevision("1", "main"),
          makeRevision("2", "main", ["1", ""]),
          makeRevision("3", "main", ["2", ""]),
        ];
        const result = buildGraphLayout(revisions, [mainBranch, a, b], null);
        expect(result.nodes["3"].x - result.nodes["2"].x).toBe(reservedGap(2));
      });

      it("reserves a depth-3 gap for a pure three-deep empty chain (no archive involved)", () => {
        const a = makeBranch({
          id: "A",
          name: "A",
          latest: "2",
          stack: [{ branch: "main", revision: "2" }],
          created: 2000,
        });
        const b = makeBranch({
          id: "B",
          name: "B",
          latest: "2",
          stack: [{ branch: "A", revision: "2" }],
          created: 3000,
        });
        const c = makeBranch({
          id: "C",
          name: "C",
          latest: "2",
          stack: [{ branch: "B", revision: "2" }],
          created: 4000,
        });
        const revisions = [
          makeRevision("1", "main"),
          makeRevision("2", "main", ["1", ""]),
          makeRevision("3", "main", ["2", ""]),
        ];
        const result = buildGraphLayout(revisions, [mainBranch, a, b, c], null);
        expect(result.nodes["3"].x - result.nodes["2"].x).toBe(reservedGap(3));
      });

      it("reserves the correct cascade depth when the chain's root fork sits on a hidden archived branch (depth 2)", () => {
        // main -> H (hidden archived) -> A(empty) -> B(empty). Only the root
        // hop is hidden; A -> B links empty branch to empty branch directly.
        const archivedBranches = {
          H: makeArchivedEntry({
            id: "H",
            name: "H",
            branchPointRevisionId: "2",
            parentBranchId: "main",
            latest: "2",
          }),
        };
        const a = makeBranch({
          id: "A",
          name: "A",
          latest: "2",
          stack: [{ branch: "H", revision: "2" }],
          created: 2000,
        });
        const b = makeBranch({
          id: "B",
          name: "B",
          latest: "2",
          stack: [{ branch: "A", revision: "2" }],
          created: 3000,
        });
        const revisions = [
          makeRevision("1", "main"),
          makeRevision("2", "main", ["1", ""]),
          makeRevision("3", "main", ["2", ""]),
        ];
        const result = buildGraphLayout(
          revisions,
          [mainBranch, a, b],
          null,
          undefined,
          undefined,
          archivedBranches
        );
        expect(result.nodes["3"].x - result.nodes["2"].x).toBe(reservedGap(2));
        const aLabel = findLabelNode(result, "A");
        const bLabel = findLabelNode(result, "B");
        expect(aLabel).toBeDefined();
        expect(bLabel).toBeDefined();
        expect(aLabel!.x).toBeGreaterThan(result.nodes["2"].x);
        expect(bLabel!.x).toBeGreaterThan(aLabel!.x);
        expect(bLabel!.x).toBeLessThan(result.nodes["3"].x);
        const aOriginEdge = result.edges.find((e) => e.from === aLabel!.id);
        expect(aOriginEdge?.chain).toEqual(["H"]);
      });

      it("reserves the correct cascade depth when the chain's root fork sits on a hidden archived branch (depth 3)", () => {
        // main -> H (hidden archived) -> A -> B -> C, all empty past the root.
        const archivedBranches = {
          H: makeArchivedEntry({
            id: "H",
            name: "H",
            branchPointRevisionId: "2",
            parentBranchId: "main",
            latest: "2",
          }),
        };
        const a = makeBranch({
          id: "A",
          name: "A",
          latest: "2",
          stack: [{ branch: "H", revision: "2" }],
          created: 2000,
        });
        const b = makeBranch({
          id: "B",
          name: "B",
          latest: "2",
          stack: [{ branch: "A", revision: "2" }],
          created: 3000,
        });
        const c = makeBranch({
          id: "C",
          name: "C",
          latest: "2",
          stack: [{ branch: "B", revision: "2" }],
          created: 4000,
        });
        const revisions = [
          makeRevision("1", "main"),
          makeRevision("2", "main", ["1", ""]),
          makeRevision("3", "main", ["2", ""]),
        ];
        const result = buildGraphLayout(
          revisions,
          [mainBranch, a, b, c],
          null,
          undefined,
          undefined,
          archivedBranches
        );
        expect(result.nodes["3"].x - result.nodes["2"].x).toBe(reservedGap(3));
        const xs = ["A", "B", "C"].map((id) => {
          const label = findLabelNode(result, id);
          expect(label).toBeDefined();
          return label!.x;
        });
        expect(xs[0]).toBeGreaterThan(result.nodes["2"].x);
        expect(xs[1]).toBeGreaterThan(xs[0]);
        expect(xs[2]).toBeGreaterThan(xs[1]);
        expect(new Set(xs).size).toBe(3);
      });
    });

    describe("archive icon anchoring", () => {
      it("still emits an icon when the archived branch's parent branch cannot be resolved at all", () => {
        // A deleted or not-yet-streamed parent is neither visible nor
        // archived, so the walk yields no ancestor. A label stays absent in
        // that state; an icon must not.
        const result = buildGraphLayout(
          [makeRevision("1", "b1"), makeRevision("2", "b1", ["1", ""])],
          [makeBranch({ id: "b1", name: "main", latest: "2" })],
          null,
          undefined,
          undefined,
          {
            orphaned: makeArchivedEntry({
              id: "orphaned",
              name: "orphaned",
              branchPointRevisionId: "2",
              parentBranchId: "deleted-personal-branch",
              latest: "x1",
            }),
          }
        );

        expect(result.archiveIcons).toHaveLength(1);
        expect(result.archiveIcons[0].branchIds).toEqual(["orphaned"]);
        expect(result.archiveIcons[0].x).toBe(result.nodes["2"].x);
      });

      it("collapses sibling archived branches onto their hidden-archived parent's own icon (primary-only rule, 2 siblings)", () => {
        // main -> H(hidden archived) -> { S1(archived), S2(archived) }. Both
        // siblings' parent is itself hidden, so only H's own icon renders.
        const archivedBranches = {
          H: makeArchivedEntry({
            id: "H",
            name: "H",
            branchPointRevisionId: "2",
            parentBranchId: "main",
            latest: "2",
          }),
          S1: makeArchivedEntry({
            id: "S1",
            name: "S1",
            branchPointRevisionId: "2",
            parentBranchId: "H",
            latest: "2",
            created: 1800,
          }),
          S2: makeArchivedEntry({
            id: "S2",
            name: "S2",
            branchPointRevisionId: "2",
            parentBranchId: "H",
            latest: "2",
            created: 1900,
          }),
        };
        const revisions = [
          makeRevision("1", "main"),
          makeRevision("2", "main", ["1", ""]),
        ];
        const result = buildGraphLayout(
          revisions,
          [mainBranch],
          null,
          undefined,
          undefined,
          archivedBranches
        );
        expect(result.archiveIcons).toHaveLength(1);
        expect(result.archiveIcons[0].branchIds).toEqual(["H"]);
        const allGroupedIds = result.archiveIcons.flatMap((i) => i.branchIds);
        expect(allGroupedIds).not.toContain("S1");
        expect(allGroupedIds).not.toContain("S2");
      });

      it("anchors an archived branch's icon on its empty parent's label while the parent is empty, then jumps to the ancestor revision once the parent gains its first revision", () => {
        // main -> A(empty) -> S(archived), across A's first revision.
        const branchA = (latest: string) =>
          makeBranch({
            id: "A",
            name: "A",
            latest,
            stack: [{ branch: "main", revision: "2" }],
            created: 2000,
          });
        const archivedBranches = {
          S: makeArchivedEntry({
            id: "S",
            name: "S",
            branchPointRevisionId: "2",
            parentBranchId: "A",
            latest: "2",
          }),
        };

        const before = buildGraphLayout(
          [makeRevision("1", "main"), makeRevision("2", "main", ["1", ""])],
          [mainBranch, branchA("2")],
          null,
          undefined,
          undefined,
          archivedBranches
        );
        const aLabelBefore = findLabelNode(before, "A");
        expect(aLabelBefore).toBeDefined();
        expect(before.archiveIcons).toHaveLength(1);
        expect(before.archiveIcons[0].x).toBe(aLabelBefore!.x);

        const previousPositions: Record<string, number> = {};
        for (const node of Object.values(before.nodes)) {
          previousPositions[node.id] = node.x;
        }

        const after = buildGraphLayout(
          [
            makeRevision("1", "main"),
            makeRevision("2", "main", ["1", ""]),
            makeRevision("a1", "A", ["2", ""]),
          ],
          [mainBranch, branchA("a1")],
          null,
          undefined,
          previousPositions,
          archivedBranches
        );
        // A is empty, so S's branchpoint is not on A's own lane; the anchor
        // must stay A's label even after A commits.
        const aLabelAfter = findLabelNode(after, "A");
        expect(aLabelAfter).toBeDefined();
        expect(after.archiveIcons).toHaveLength(1);
        expect(after.archiveIcons[0].x).toBe(aLabelAfter!.x);
      });
    });

    describe("cascade reservation", () => {
      it("under-reserves when a hidden-archived branch sits between two visible empty branches in the chain", () => {
        // main -> A(empty) -> H(hidden archived) -> B(empty). B nests under
        // A at depth 2: the hidden hop is traversed, not counted.
        const a = makeBranch({
          id: "A",
          name: "A",
          latest: "2",
          stack: [{ branch: "main", revision: "2" }],
          created: 2000,
        });
        const archivedBranches = {
          H: makeArchivedEntry({
            id: "H",
            name: "H",
            branchPointRevisionId: "2",
            parentBranchId: "A",
            latest: "2",
          }),
        };
        const b = makeBranch({
          id: "B",
          name: "B",
          latest: "2",
          stack: [{ branch: "H", revision: "2" }],
          created: 3000,
        });
        const revisions = [
          makeRevision("1", "main"),
          makeRevision("2", "main", ["1", ""]),
          makeRevision("3", "main", ["2", ""]),
        ];
        const result = buildGraphLayout(
          revisions,
          [mainBranch, a, b],
          null,
          undefined,
          undefined,
          archivedBranches
        );
        expect(result.nodes["3"].x - result.nodes["2"].x).toBe(reservedGap(2));
      });
    });
  });

  describe("synced-in-middle", () => {
    // main → mid-A → mid-B (synced) → mid-C → active-D
    const mainBranch = makeBranch({ id: "main", name: "main", created: 1000 });
    const activeD = makeBranch({
      id: "active-D",
      name: "active-D",
      created: 2000,
      stack: [{ branch: "mid-C", revision: "midC-rev" }],
    });
    const archivedBranches = {
      "mid-A": makeArchivedEntry({
        id: "mid-A",
        name: "mid-A",
        branchPointRevisionId: "rev1",
        parentBranchId: "main",
        created: 1100,
        latest: "midA-rev",
      }),
      "mid-B": makeArchivedEntry({
        id: "mid-B",
        name: "mid-B",
        branchPointRevisionId: "midA-rev",
        parentBranchId: "mid-A",
        created: 1200,
        latest: "midB-rev",
      }),
      "mid-C": makeArchivedEntry({
        id: "mid-C",
        name: "mid-C",
        branchPointRevisionId: "midB-rev",
        parentBranchId: "mid-B",
        created: 1300,
        latest: "midC-rev",
      }),
    };
    const revisions = [
      makeRevision("rev1", "main"),
      makeRevision("midA-rev", "mid-A", ["rev1", ""]),
      makeRevision("midB-rev", "mid-B", ["midA-rev", ""]),
      makeRevision("midC-rev", "mid-C", ["midB-rev", ""]),
      makeRevision("activeD-rev", "active-D", ["midC-rev", ""]),
    ];

    it("default state (synced auto-revealed) emits two icons and two archived-lineage edges, sync dot stays off icons", () => {
      const result = buildGraphLayout(
        revisions,
        [mainBranch, activeD],
        null,
        undefined,
        undefined,
        archivedBranches,
        ["mid-B"],
        "mid-B"
      );
      expect(result.archiveIcons).toHaveLength(2);
      const upperIcon = result.archiveIcons.find((i) =>
        i.branchIds.includes("mid-A")
      );
      const lowerIcon = result.archiveIcons.find((i) =>
        i.branchIds.includes("mid-C")
      );
      expect(upperIcon?.branchIds).toEqual(["mid-A"]);
      expect(lowerIcon?.branchIds).toEqual(["mid-C"]);
      expect(upperIcon?.showSyncedDot).toBe(false);
      expect(lowerIcon?.showSyncedDot).toBe(false);
      const dashed = result.edges.filter((e) => (e.chain?.length ?? 0) > 0);
      expect(dashed).toHaveLength(2);
      // Both are first revisions, so the chain lives on the label's origin edge.
      const upper = dashed.find((e) => e.from === "label:mid-B");
      const lower = dashed.find((e) => e.from === "label:active-D");
      expect(upper?.chain).toEqual(["mid-A"]);
      expect(upper?.to).toBe("rev1");
      expect(lower?.chain).toEqual(["mid-C"]);
      expect(lower?.to).toBe("midB-rev");
    });

    it("drill-down upper: revealing mid-A removes the upper archived-lineage edge and emits an icon for mid-B", () => {
      const result = buildGraphLayout(
        revisions,
        [mainBranch, activeD],
        null,
        undefined,
        undefined,
        archivedBranches,
        ["mid-A", "mid-B"],
        "mid-B"
      );
      expect(result.archiveIcons).toHaveLength(3);
      const branchIdsByIcon = result.archiveIcons
        .map((i) => i.branchIds)
        .sort((a, b) => a[0].localeCompare(b[0]));
      expect(branchIdsByIcon).toEqual([["mid-A"], ["mid-B"], ["mid-C"]]);
      const dashed = result.edges.filter((e) => (e.chain?.length ?? 0) > 0);
      const dashedFromMidB = dashed.find((e) => e.from === "label:mid-B");
      expect(dashedFromMidB).toBeUndefined();
      const dashedFromActiveD = dashed.find((e) => e.from === "label:active-D");
      expect(dashedFromActiveD?.chain).toEqual(["mid-C"]);
    });

    it("drill-down lower: revealing mid-C removes the lower archived-lineage edge", () => {
      const result = buildGraphLayout(
        revisions,
        [mainBranch, activeD],
        null,
        undefined,
        undefined,
        archivedBranches,
        ["mid-B", "mid-C"],
        "mid-B"
      );
      const dashed = result.edges.filter((e) => (e.chain?.length ?? 0) > 0);
      expect(dashed).toHaveLength(1);
      expect(dashed[0].from).toBe("label:mid-B");
      expect(dashed[0].chain).toEqual(["mid-A"]);
      const dashedFromActiveD = dashed.find((e) => e.from === "label:active-D");
      expect(dashedFromActiveD).toBeUndefined();
    });

    it("multiple-icon reveal exposes every chain member with no archived-lineage edges", () => {
      const result = buildGraphLayout(
        revisions,
        [mainBranch, activeD],
        null,
        undefined,
        undefined,
        archivedBranches,
        ["mid-A", "mid-B", "mid-C"],
        "mid-B"
      );
      const dashed = result.edges.filter((e) => (e.chain?.length ?? 0) > 0);
      expect(dashed).toHaveLength(0);
      for (const icon of result.archiveIcons) {
        expect(icon.showSyncedDot).toBe(false);
      }
    });

    it("hide-synced with mid-A hidden: dot relocates to the topmost icon (mid-A's icon)", () => {
      const result = buildGraphLayout(
        revisions,
        [mainBranch, activeD],
        null,
        undefined,
        undefined,
        archivedBranches,
        [],
        "mid-B"
      );
      expect(result.archiveIcons).toHaveLength(1);
      expect(result.archiveIcons[0].branchIds).toEqual(["mid-A"]);
      expect(result.archiveIcons[0].showSyncedDot).toBe(true);
    });

    it("hide-synced with mid-A revealed: dot lives on mid-B's icon (its parent mid-A is now visible)", () => {
      const result = buildGraphLayout(
        revisions,
        [mainBranch, activeD],
        null,
        undefined,
        undefined,
        archivedBranches,
        ["mid-A"],
        "mid-B"
      );
      const upperIcon = result.archiveIcons.find((i) =>
        i.branchIds.includes("mid-A")
      );
      const syncedIcon = result.archiveIcons.find((i) =>
        i.branchIds.includes("mid-B")
      );
      expect(upperIcon).toBeDefined();
      expect(syncedIcon).toBeDefined();
      expect(upperIcon?.showSyncedDot).toBe(false);
      expect(syncedIcon?.showSyncedDot).toBe(true);
    });
  });

  describe("restore-one-of-N siblings", () => {
    const mainBranch = makeBranch({ id: "main", name: "main", created: 1000 });
    const revisions = [
      makeRevision("rev1", "main"),
      makeRevision("rev2", "main", ["rev1", ""]),
    ];

    it("shrinks branchIds to N-1 when one sibling is restored (badge length crosses the >1 threshold)", () => {
      const before = buildGraphLayout(
        revisions,
        [mainBranch],
        null,
        undefined,
        undefined,
        {
          "sib-a": makeArchivedEntry({
            id: "sib-a",
            name: "sib-a",
            branchPointRevisionId: "rev2",
            parentBranchId: "main",
            created: 1100,
            latest: "rev2",
          }),
          "sib-b": makeArchivedEntry({
            id: "sib-b",
            name: "sib-b",
            branchPointRevisionId: "rev2",
            parentBranchId: "main",
            created: 1200,
            latest: "rev2",
          }),
        }
      );
      expect(before.archiveIcons).toHaveLength(1);
      expect(before.archiveIcons[0].branchIds).toEqual(["sib-a", "sib-b"]);

      const after = buildGraphLayout(
        revisions,
        [mainBranch],
        null,
        undefined,
        undefined,
        {
          "sib-b": makeArchivedEntry({
            id: "sib-b",
            name: "sib-b",
            branchPointRevisionId: "rev2",
            parentBranchId: "main",
            created: 1200,
            latest: "rev2",
          }),
        }
      );
      expect(after.archiveIcons).toHaveLength(1);
      expect(after.archiveIcons[0].branchIds).toEqual(["sib-b"]);
    });
  });
});

describe("universal branch labels", () => {
  const labelFor = (
    result: ReturnType<typeof buildGraphLayout>,
    branchId: string
  ) =>
    Object.values(result.nodes).find(
      (n) => n.type === GraphNodeType.BRANCH_LABEL && n.branchId === branchId
    );

  const revisionPositions = (result: ReturnType<typeof buildGraphLayout>) => {
    const positions: Record<string, number> = {};
    for (const node of Object.values(result.nodes)) {
      if (node.type === GraphNodeType.REVISION) positions[node.id] = node.x;
    }
    return positions;
  };

  const reservedGap = (levels: number) =>
    NODE_DISTANCE * (1 + levels * LABEL_SLOTS);

  const mainBranch = makeBranch({ id: "main", name: "main", latest: "r2" });
  const mainRevisions = () => [
    makeRevision("r1", "main"),
    makeRevision("r2", "main", ["r1", ""]),
  ];

  describe("Failure 1 — branch forked from a chain of empty branches", () => {
    // main -> A(empty) -> P(non-empty). P forked while A was empty, so
    // P.stack[0].revision points at r2 on main, not at a revision A owns.
    const depth2 = () => {
      const a = makeBranch({
        id: "A",
        name: "A",
        latest: "r2",
        stack: [{ branch: "main", revision: "r2" }],
        created: 2000,
      });
      const p = makeBranch({
        id: "P",
        name: "P",
        latest: "p1",
        stack: [{ branch: "A", revision: "r2" }],
        created: 3000,
      });
      return buildGraphLayout(
        [...mainRevisions(), makeRevision("p1", "P", ["r2", ""])],
        [mainBranch, a, p],
        null
      );
    };

    // main -> A(empty) -> B(empty) -> P(non-empty).
    const depth3 = () => {
      const a = makeBranch({
        id: "A",
        name: "A",
        latest: "r2",
        stack: [{ branch: "main", revision: "r2" }],
        created: 2000,
      });
      const b = makeBranch({
        id: "B",
        name: "B",
        latest: "r2",
        stack: [{ branch: "A", revision: "r2" }],
        created: 3000,
      });
      const p = makeBranch({
        id: "P",
        name: "P",
        latest: "p1",
        stack: [{ branch: "B", revision: "r2" }],
        created: 4000,
      });
      return buildGraphLayout(
        [...mainRevisions(), makeRevision("p1", "P", ["r2", ""])],
        [mainBranch, a, b, p],
        null
      );
    };

    it("reserves a cascade slot for the non-empty terminal branch (depth 2)", () => {
      const result = depth2();
      // Cascade is A (level 1) then P (level 2) — two label slots.
      expect(result.nodes.p1.x - result.nodes.r2.x).toBe(reservedGap(2));
    });

    it("reserves a cascade slot for the non-empty terminal branch (depth 3)", () => {
      const result = depth3();
      // Cascade is A, B, then P — three label slots.
      expect(result.nodes.p1.x - result.nodes.r2.x).toBe(reservedGap(3));
    });

    it("places the non-empty branch's label right of its anchor and left of its first revision (depth 3)", () => {
      const result = depth3();
      const pLabel = labelFor(result, "P");
      const bLabel = labelFor(result, "B");

      expect(pLabel).toBeDefined();
      expect(bLabel).toBeDefined();
      // Anchored on B's label, so strictly right of it.
      expect(pLabel!.x).toBeGreaterThan(bLabel!.x);
      // ...and still the leftmost element of its own lane.
      expect(pLabel!.x).toBeLessThan(result.nodes.p1.x);
    });

    it("gives every branch in the cascade a distinct X, each right of its anchor (depth 3)", () => {
      const result = depth3();
      const xs = ["A", "B", "P"].map((id) => {
        const label = labelFor(result, id);
        expect(label).toBeDefined();
        return label!.x;
      });

      expect(xs[0]).toBeGreaterThan(result.nodes.r2.x);
      expect(xs[1]).toBeGreaterThan(xs[0]);
      expect(xs[2]).toBeGreaterThan(xs[1]);
      expect(new Set(xs).size).toBe(3);
    });

    it("counts the deepest empty sub-chain when one empty parent has two empty children", () => {
      // main -> A -> { C -> C2, D }, all empty. D is listed after C, so the
      // parent-keyed emptyChildByParent map drops C and the A->C->C2 chain
      // (depth 3) is never walked. Independent of the non-empty-terminal bug.
      const a = makeBranch({
        id: "A",
        name: "A",
        latest: "r2",
        stack: [{ branch: "main", revision: "r2" }],
        created: 2000,
      });
      const c = makeBranch({
        id: "C",
        name: "C",
        latest: "r2",
        stack: [{ branch: "A", revision: "r2" }],
        created: 3000,
      });
      const c2 = makeBranch({
        id: "C2",
        name: "C2",
        latest: "r2",
        stack: [{ branch: "C", revision: "r2" }],
        created: 3500,
      });
      const d = makeBranch({
        id: "D",
        name: "D",
        latest: "r2",
        stack: [{ branch: "A", revision: "r2" }],
        created: 4000,
      });
      const result = buildGraphLayout(
        [...mainRevisions(), makeRevision("z1", "main", ["r2", ""])],
        [mainBranch, a, c, c2, d],
        null
      );

      expect(result.nodes.z1.x - result.nodes.r2.x).toBe(reservedGap(3));
      // The deepest label must stay inside the reserved band.
      expect(labelFor(result, "C2")!.x).toBeLessThan(result.nodes.z1.x);
    });
  });

  describe("root branches — the labelled-iff predicate", () => {
    it("labels a parentless branch left of its first revision, whatever it is named", () => {
      const trunk = makeBranch({ id: "trunk", name: "trunk", latest: "t2" });
      const result = buildGraphLayout(
        [makeRevision("t1", "trunk"), makeRevision("t2", "trunk", ["t1", ""])],
        [trunk],
        null
      );

      expect(labelFor(result, "trunk")!.x).toBeLessThan(result.nodes.t1.x);
      expect(Object.keys(result.nodes).sort()).toStrictEqual([
        "label:trunk",
        "t1",
        "t2",
      ]);
    });

    it("treats a branch whose stack points at itself as a root with no origin edge", () => {
      const trunk = makeBranch({
        id: "trunk",
        name: "trunk",
        latest: "t2",
        stack: [{ branch: "trunk", revision: "t1" }],
      });
      const result = buildGraphLayout(
        [makeRevision("t1", "trunk"), makeRevision("t2", "trunk", ["t1", ""])],
        [trunk],
        null
      );

      expect(labelFor(result, "trunk")!.x).toBeLessThan(result.nodes.t1.x);
      expect(result.edges.some((e) => e.from === "label:trunk")).toBe(false);
    });

    it("renders a label for a branch whose stack points at a real parent", () => {
      const main = makeBranch({ id: "main", name: "main", latest: "r2" });
      const child = makeBranch({
        id: "C",
        name: "C",
        latest: "c1",
        stack: [{ branch: "main", revision: "r2" }],
        created: 2000,
      });
      const result = buildGraphLayout(
        [...mainRevisions(), makeRevision("c1", "C", ["r2", ""])],
        [main, child],
        null
      );

      const label = labelFor(result, "C");
      expect(label).toBeDefined();
      expect(label!.x).toBeGreaterThan(result.nodes.r2.x);
      expect(label!.x).toBeLessThan(result.nodes.c1.x);
    });
  });

  describe("root branch label node", () => {
    it("places a permanent label left of the first revision, joined by a spine edge", () => {
      const main = makeBranch({ id: "main", name: "main", latest: "m2" });
      const result = buildGraphLayout(
        [makeRevision("m1", "main"), makeRevision("m2", "main", ["m1", ""])],
        [main],
        null
      );

      const labels = Object.values(result.nodes).filter(
        (n) => n.type === GraphNodeType.BRANCH_LABEL
      );
      expect(labels).toHaveLength(1);
      const label = labels[0];
      expect(label.id).toBe("label:main");
      expect(label.branchId).toBe("main");
      expect(label.x).toBe(
        result.nodes.m1.x - NODE_DISTANCE * Math.ceil(LABEL_SLOTS / 2)
      );
      expect(label.lane).toBe(result.nodes.m1.lane);
      expect(result.edges.map((e) => `${e.from}>${e.to}`)).toContain(
        "m1>label:main"
      );
      expect(result.edges.some((e) => e.from === "label:main")).toBe(false);
    });

    it("keeps a child's label anchored at its fork revision", () => {
      const main = makeBranch({ id: "main", name: "main", latest: "m2" });
      const b2 = makeBranch({
        id: "b2",
        name: "b2",
        latest: "b21",
        stack: [{ branch: "main", revision: "m1" }],
        created: 2000,
      });
      const result = buildGraphLayout(
        [
          makeRevision("m1", "main"),
          makeRevision("m2", "main", ["m1", ""]),
          makeRevision("b21", "b2", ["m1", ""]),
        ],
        [main, b2],
        null
      );

      const labels = Object.values(result.nodes).filter(
        (n) => n.type === GraphNodeType.BRANCH_LABEL
      );
      expect(labels).toHaveLength(2);
      expect(labelFor(result, "b2")!.x).toBe(
        result.nodes.m1.x + NODE_DISTANCE * Math.ceil(LABEL_SLOTS / 2)
      );
      expect(result.edges.map((e) => `${e.from}>${e.to}`)).toContain(
        "label:b2>m1"
      );
    });

    it("gives a child no label when its fork revision is not loaded, even though the root has one", () => {
      const main = makeBranch({ id: "main", name: "main", latest: "m2" });
      const b2 = makeBranch({
        id: "b2",
        name: "b2",
        latest: "b21",
        stack: [{ branch: "main", revision: "m0" }],
        created: 2000,
      });
      const result = buildGraphLayout(
        [
          makeRevision("m1", "main"),
          makeRevision("m2", "main", ["m1", ""]),
          makeRevision("b21", "b2", ["m0", ""]),
        ],
        [main, b2],
        null
      );

      expect(labelFor(result, "main")).toBeDefined();
      expect(labelFor(result, "b2")).toBeUndefined();
      expect(result.edges.some((e) => e.to === "label:main")).toBe(true);
      expect(
        result.edges.filter((e) => e.to === "label:main").map((e) => e.from)
      ).toEqual(["m1"]);
    });

    it("treats Lore's all-zero parent id as the first revision", () => {
      const main = makeBranch({ id: "main", name: "main", latest: "m2" });
      const result = buildGraphLayout(
        [
          makeRevision("m1", "main", ["0".repeat(64), "0".repeat(64)]),
          makeRevision("m2", "main", ["m1", ""]),
        ],
        [main],
        null
      );

      expect(labelFor(result, "main")!.x).toBe(
        result.nodes.m1.x - NODE_DISTANCE * Math.ceil(LABEL_SLOTS / 2)
      );
    });

    it("renders no label while the root branch's first revision is not loaded", () => {
      const main = makeBranch({ id: "main", name: "main", latest: "m3" });
      const result = buildGraphLayout(
        [
          makeRevision("m2", "main", ["m1", ""]),
          makeRevision("m3", "main", ["m2", ""]),
        ],
        [main],
        null
      );

      expect(labelFor(result, "main")).toBeUndefined();
      expect(
        Object.values(result.nodes).some(
          (n) => n.type === GraphNodeType.BRANCH_LABEL
        )
      ).toBe(false);
    });

    it("renders no label for a root branch with no rendered revisions", () => {
      const main = makeBranch({ id: "main", name: "main", latest: "" });
      const result = buildGraphLayout([], [main], null);

      expect(labelFor(result, "main")).toBeUndefined();
    });
  });

  describe("Failure 2 — empty parent gaining its first revision", () => {
    // main -> A(empty) -> B(non-empty). B forked while A was empty.
    const branchA = (latest: string) =>
      makeBranch({
        id: "A",
        name: "A",
        latest,
        stack: [{ branch: "main", revision: "r2" }],
        created: 2000,
      });
    const branchB = makeBranch({
      id: "B",
      name: "B",
      latest: "b1",
      stack: [{ branch: "A", revision: "r2" }],
      created: 3000,
    });

    const buildBefore = () =>
      buildGraphLayout(
        [...mainRevisions(), makeRevision("b1", "B", ["r2", ""])],
        [mainBranch, branchA("r2"), branchB],
        null
      );

    const buildAfter = (previousPositions: Record<string, number>) =>
      buildGraphLayout(
        [
          ...mainRevisions(),
          makeRevision("b1", "B", ["r2", ""]),
          makeRevision("a1", "A", ["r2", ""]),
        ],
        [mainBranch, branchA("a1"), branchB],
        null,
        undefined,
        previousPositions
      );

    it("keeps the parent's label node, with the same identity and anchor offset", () => {
      const before = buildBefore();
      const beforeLabel = labelFor(before, "A");
      expect(beforeLabel).toBeDefined();

      const after = buildAfter(revisionPositions(before));
      const afterLabel = labelFor(after, "A");

      expect(afterLabel).toBeDefined();
      // Identity must survive the branch tip moving from r2 to a1.
      expect(afterLabel!.id).toBe(beforeLabel!.id);
      expect(afterLabel!.x - after.nodes.r2.x).toBe(
        beforeLabel!.x - before.nodes.r2.x
      );
    });

    it("does not reparent the child's origin edge onto the grandparent's revision", () => {
      const before = buildBefore();
      const beforeLabel = labelFor(before, "A");
      const beforeBLabel = labelFor(before, "B");
      // b1's fork link is the spine edge into B's own label; the origin edge
      // carries the hop onward to A's label.
      expect(
        before.edges.some((e) => e.from === "b1" && e.to === beforeBLabel!.id)
      ).toBe(true);
      expect(
        before.edges.some(
          (e) => e.from === beforeBLabel!.id && e.to === beforeLabel!.id
        )
      ).toBe(true);

      const after = buildAfter(revisionPositions(before));
      const bLabel = labelFor(after, "B");
      expect(bLabel).toBeDefined();

      // B's origin edge must terminate on A's label, never on main's r2.
      const originEdge = after.edges.find((e) => e.from === bLabel!.id);
      expect(originEdge).toBeDefined();
      expect(originEdge!.to).toBe(labelFor(after, "A")!.id);
      expect(after.edges.some((e) => e.from === "b1" && e.to === "r2")).toBe(
        false
      );
    });

    it("does not converge the parent's and child's labels on one X", () => {
      const before = buildBefore();
      const after = buildAfter(revisionPositions(before));

      const aLabel = labelFor(after, "A");
      const bLabel = labelFor(after, "B");
      expect(aLabel).toBeDefined();
      expect(bLabel).toBeDefined();
      expect(bLabel!.x).toBeGreaterThan(aLabel!.x);
    });
  });

  describe("resolveForkAnchor", () => {
    it("anchors on the branchpoint revision when it is on the parent's own lane", () => {
      const child = makeBranch({
        id: "C",
        name: "C",
        latest: "c1",
        stack: [{ branch: "main", revision: "r2" }],
        created: 2000,
      });
      const result = buildGraphLayout(
        [...mainRevisions(), makeRevision("c1", "C", ["r2", ""])],
        [mainBranch, child],
        null
      );
      const branchesById = { main: mainBranch, C: child };

      const anchor = resolveForkAnchor(child, result.nodes, branchesById, {});

      expect(anchor.anchorNodeId).toBe("r2");
      expect(anchor.hiddenChain).toEqual([]);
    });

    it("anchors on the parent's label when the branchpoint revision sits on a grandparent's lane", () => {
      // main -> A(empty) -> P. P.stack[0].revision is r2, which main owns,
      // not A — A never committed a revision of its own before P forked.
      const a = makeBranch({
        id: "A",
        name: "A",
        latest: "r2",
        stack: [{ branch: "main", revision: "r2" }],
        created: 2000,
      });
      const p = makeBranch({
        id: "P",
        name: "P",
        latest: "p1",
        stack: [{ branch: "A", revision: "r2" }],
        created: 3000,
      });
      const result = buildGraphLayout(
        [...mainRevisions(), makeRevision("p1", "P", ["r2", ""])],
        [mainBranch, a, p],
        null
      );
      const branchesById = { main: mainBranch, A: a, P: p };
      const aLabel = labelFor(result, "A");
      expect(aLabel).toBeDefined();

      const anchor = resolveForkAnchor(p, result.nodes, branchesById, {});

      expect(anchor.anchorNodeId).toBe(aLabel!.id);
      expect(anchor.hiddenChain).toEqual([]);
    });

    it("walks through a chain of hidden archived branches and anchors on the resolved ancestor's own revision", () => {
      // main(r2) -> H1(hidden) -> H2(hidden) -> D. Neither H1 nor H2 ever
      // committed, so the walk lands back on main's r2 — on main's own lane.
      const d = makeBranch({
        id: "D",
        name: "D",
        latest: "d1",
        stack: [{ branch: "H2", revision: "r2" }],
        created: 3000,
      });
      const archivedBranches = {
        H1: makeArchivedEntry({
          id: "H1",
          name: "H1",
          branchPointRevisionId: "r2",
          parentBranchId: "main",
          latest: "r2",
        }),
        H2: makeArchivedEntry({
          id: "H2",
          name: "H2",
          branchPointRevisionId: "r2",
          parentBranchId: "H1",
          latest: "r2",
        }),
      };
      const result = buildGraphLayout(
        [...mainRevisions(), makeRevision("d1", "D", ["r2", ""])],
        [mainBranch, d],
        null,
        undefined,
        undefined,
        archivedBranches
      );
      const branchesById = { main: mainBranch, D: d };

      const anchor = resolveForkAnchor(
        d,
        result.nodes,
        branchesById,
        archivedBranches
      );

      expect(anchor.anchorNodeId).toBe("r2");
      // Parent-to-descendant order: H1 is further from D than H2.
      expect(anchor.hiddenChain).toEqual(["H1", "H2"]);
    });

    it("walks through a hidden archived branch and anchors on the visible ancestor's label when its own lane is empty", () => {
      // main -> visible-empty(empty) -> hidden(hidden archived) -> D. The
      // walk resolves to visible-empty, whose own lane has no revision yet.
      const visibleEmpty = makeBranch({
        id: "visible-empty",
        name: "visible-empty",
        latest: "r2",
        stack: [{ branch: "main", revision: "r2" }],
        created: 2000,
      });
      const d = makeBranch({
        id: "D",
        name: "D",
        latest: "d1",
        stack: [{ branch: "hidden", revision: "r2" }],
        created: 3000,
      });
      const archivedBranches = {
        hidden: makeArchivedEntry({
          id: "hidden",
          name: "hidden",
          branchPointRevisionId: "r2",
          parentBranchId: "visible-empty",
          latest: "r2",
        }),
      };
      const result = buildGraphLayout(
        [...mainRevisions(), makeRevision("d1", "D", ["r2", ""])],
        [mainBranch, visibleEmpty, d],
        null,
        undefined,
        undefined,
        archivedBranches
      );
      const branchesById = {
        main: mainBranch,
        "visible-empty": visibleEmpty,
        D: d,
      };
      const emptyLabel = labelFor(result, "visible-empty");
      expect(emptyLabel).toBeDefined();

      const anchor = resolveForkAnchor(
        d,
        result.nodes,
        branchesById,
        archivedBranches
      );

      expect(anchor.anchorNodeId).toBe(emptyLabel!.id);
      expect(anchor.hiddenChain).toEqual(["hidden"]);
    });

    it("resolves no anchor when the parent branch is not loaded at all", () => {
      const orphan = makeBranch({
        id: "orphan",
        name: "orphan",
        latest: "o1",
        stack: [{ branch: "not-loaded", revision: "r99" }],
        created: 3000,
      });
      const result = buildGraphLayout(
        [makeRevision("o1", "orphan")],
        [orphan],
        null
      );
      const branchesById = { orphan };

      const anchor = resolveForkAnchor(orphan, result.nodes, branchesById, {});

      expect(anchor.anchorNodeId).toBeUndefined();
      expect(anchor.hiddenChain).toEqual([]);
    });

    it("keeps anchoring the fork to the identical label node id before and after the parent gains its first revision", () => {
      // main -> A -> B, B forked while A was empty: the anchor choice must not
      // change once A commits its own first revision.
      const branchA = (latest: string) =>
        makeBranch({
          id: "A",
          name: "A",
          latest,
          stack: [{ branch: "main", revision: "r2" }],
          created: 2000,
        });
      const branchB = makeBranch({
        id: "B",
        name: "B",
        latest: "b1",
        stack: [{ branch: "A", revision: "r2" }],
        created: 3000,
      });

      const before = buildGraphLayout(
        [...mainRevisions(), makeRevision("b1", "B", ["r2", ""])],
        [mainBranch, branchA("r2"), branchB],
        null
      );
      const beforeAnchor = resolveForkAnchor(
        branchB,
        before.nodes,
        { main: mainBranch, A: branchA("r2"), B: branchB },
        {}
      );

      const previousPositions = revisionPositions(before);
      const after = buildGraphLayout(
        [
          ...mainRevisions(),
          makeRevision("b1", "B", ["r2", ""]),
          makeRevision("a1", "A", ["r2", ""]),
        ],
        [mainBranch, branchA("a1"), branchB],
        null,
        undefined,
        previousPositions
      );
      const afterAnchor = resolveForkAnchor(
        branchB,
        after.nodes,
        { main: mainBranch, A: branchA("a1"), B: branchB },
        {}
      );

      expect(beforeAnchor.anchorNodeId).toBeDefined();
      expect(afterAnchor.anchorNodeId).toBe(beforeAnchor.anchorNodeId);
      expect(afterAnchor.anchorNodeId).toBe("label:A");
    });
  });

  describe("spine and origin edges", () => {
    it("labels a branch whose anchor resolves through a hidden archive, whatever order the branches arrive in", () => {
      // keeper -> holder(empty) -> D(hidden archive) -> survivor. survivor's
      // anchor resolves past D onto holder's label, so ordering by raw
      // stack[0].branch let survivor be placed before holder's label existed,
      // leaving it with no label, no spine edge and no dashed origin edge.
      const keeper = makeBranch({
        id: "K",
        name: "keeper",
        latest: "k1",
        stack: [{ branch: "main", revision: "r2" }],
        created: 2000,
      });
      const holder = makeBranch({
        id: "Ho",
        name: "holder",
        latest: "k1",
        stack: [{ branch: "K", revision: "k1" }],
        created: 3000,
      });
      const survivor = makeBranch({
        id: "S",
        name: "survivor",
        latest: "s1",
        stack: [{ branch: "D", revision: "d1" }],
        created: 5000,
      });
      const archivedBranches = {
        D: makeArchivedEntry({
          id: "D",
          name: "doomed",
          branchPointRevisionId: "k1",
          parentBranchId: "Ho",
          latest: "d1",
          created: 4000,
        }),
      };
      const revisions = [
        ...mainRevisions(),
        makeRevision("k1", "K", ["r2", ""]),
        makeRevision("s1", "S", ["d1", ""]),
      ];

      for (const order of [
        [mainBranch, survivor, holder, keeper],
        [mainBranch, keeper, holder, survivor],
        [mainBranch, holder, survivor, keeper],
      ]) {
        const result = buildGraphLayout(
          revisions,
          order,
          null,
          undefined,
          undefined,
          archivedBranches
        );
        expect(labelFor(result, "S")).toBeDefined();
        expect(
          result.edges.some((e) => e.from === "s1" && e.to === "label:S")
        ).toBe(true);
        const origin = result.edges.find((e) => e.from === "label:S");
        expect(origin?.to).toBe("label:Ho");
        expect(origin?.chain).toEqual(["D"]);
      }
    });

    it("draws the dashed lineage edge to a child of a just-archived branch whose revisions were deleted", () => {
      // branchArchived also drops the branch's revisions, so the fork hop must
      // come from stack + archivedBranches, which it does not touch.
      const child = makeBranch({
        id: "C",
        name: "C",
        latest: "c1",
        stack: [{ branch: "H", revision: "h1" }],
        created: 3000,
      });
      const result = buildGraphLayout(
        [...mainRevisions(), makeRevision("c1", "C", ["h1", ""])],
        [mainBranch, child],
        null,
        undefined,
        undefined,
        {
          H: makeArchivedEntry({
            id: "H",
            name: "H",
            branchPointRevisionId: "r2",
            parentBranchId: "main",
            latest: "h1",
            created: 2000,
          }),
        }
      );

      const chained = result.edges.filter((e) => (e.chain?.length ?? 0) > 0);
      expect(chained).toHaveLength(1);
      expect(chained[0].chain).toEqual(["H"]);
      expect(chained[0].from).toBe("label:C");
      expect(chained[0].to).toBe("r2");
    });

    it("connects a first revision to its own label even when the branchpoint revision never loaded", () => {
      // a1 may be absent entirely, so the parent walk yields nothing while B
      // still gets a label off A's — the spine edge must survive that.
      const a = makeBranch({
        id: "A",
        name: "A",
        latest: "a9",
        stack: [{ branch: "main", revision: "r2" }],
        created: 2000,
      });
      const b = makeBranch({
        id: "B",
        name: "B",
        latest: "b1",
        stack: [{ branch: "A", revision: "a1" }],
        created: 3000,
      });
      const result = buildGraphLayout(
        [
          ...mainRevisions(),
          makeRevision("a9", "A", ["a1", ""]),
          makeRevision("b1", "B", ["a1", ""]),
        ],
        [mainBranch, a, b],
        null
      );

      const bLabel = labelFor(result, "B");
      expect(bLabel).toBeDefined();
      expect(
        result.edges.some((e) => e.from === "b1" && e.to === bLabel!.id)
      ).toBe(true);
    });
  });

  describe("cascade reservation and label footprint", () => {
    it("reserves the cascade level for a fork whose branchpoint revision is edge-only, matching where the label is placed", () => {
      // edgeOnlyRevisions never become nodes, so reservation and placement must
      // both treat a branchpoint living only there as label-anchored.
      // main(r1,r2) -> A(a1 edge-only, a2 rendered) -> C forked at a1.
      const a = makeBranch({
        id: "A",
        name: "A",
        latest: "a2",
        stack: [{ branch: "main", revision: "r2" }],
        created: 2000,
      });
      const c = makeBranch({
        id: "C",
        name: "C",
        latest: "c1",
        stack: [{ branch: "A", revision: "a1" }],
        created: 3000,
      });
      const result = buildGraphLayout(
        [
          ...mainRevisions(),
          makeRevision("a2", "A", ["a1", ""]),
          makeRevision("c1", "C", ["a1", ""]),
        ],
        [mainBranch, a, c],
        null,
        { a1: makeRevision("a1", "A", ["r2", ""]) }
      );

      const positions = revisionPositions(result);
      expect(positions.a1).toBeUndefined();

      // C label-anchors on A's label, so the chain rooted at r2 is two deep.
      expect(labelFor(result, "C")!.x).toBeGreaterThan(
        labelFor(result, "A")!.x
      );
      expect(positions.a2 - positions.r2).toBe(reservedGap(2));
    });

    it("reserves the identical slot budget for a one-character name and a name past the width cap", () => {
      // Layout reserves the worst case and never reads branch.displayName /
      // .name when sizing the reservation band, so a single character and a
      // name far past the rendered width cap must consume the same budget.
      const short = makeBranch({
        id: "A",
        name: "A",
        latest: "r2",
        stack: [{ branch: "main", revision: "r2" }],
        created: 2000,
      });
      const long = makeBranch({
        id: "A",
        name: "a-branch-name-far-longer-than-the-88px-rendered-width-cap-could-ever-show",
        latest: "r2",
        stack: [{ branch: "main", revision: "r2" }],
        created: 2000,
      });

      const shortResult = buildGraphLayout(
        [...mainRevisions(), makeRevision("z1", "main", ["r2", ""])],
        [mainBranch, short],
        null
      );
      const longResult = buildGraphLayout(
        [...mainRevisions(), makeRevision("z1", "main", ["r2", ""])],
        [mainBranch, long],
        null
      );

      expect(shortResult.nodes.z1.x - shortResult.nodes.r2.x).toBe(
        reservedGap(1)
      );
      expect(longResult.nodes.z1.x - longResult.nodes.r2.x).toBe(
        reservedGap(1)
      );
      expect(labelFor(shortResult, "A")!.x).toBe(labelFor(longResult, "A")!.x);
    });

    it("does not use branch creation timestamp as an input to label X", () => {
      // Same topology, same anchors — only A's `created` value differs, by
      // five orders of magnitude. Label X must be unchanged; only Y (lane
      // order) is allowed to move.
      const branchWithCreated = (created: number) =>
        makeBranch({
          id: "A",
          name: "A",
          latest: "a1",
          stack: [{ branch: "main", revision: "r2" }],
          created,
        });
      const revisions = [
        ...mainRevisions(),
        makeRevision("a1", "A", ["r2", ""]),
      ];

      const early = buildGraphLayout(
        revisions,
        [mainBranch, branchWithCreated(1)],
        null
      );
      const late = buildGraphLayout(
        revisions,
        [mainBranch, branchWithCreated(9_000_000_000)],
        null
      );

      expect(labelFor(late, "A")!.x).toBe(labelFor(early, "A")!.x);
      expect(late.nodes.a1.x).toBe(early.nodes.a1.x);
    });

    it("produces identical BRANCH_LABEL node positions across two computeLabelPlacements calls differing only in labelInterval", () => {
      // buildGraphLayout never takes labelInterval, so permanent labels cannot
      // depend on it and computeLabelPlacements must not mutate them.
      const child = makeBranch({
        id: "C",
        name: "C",
        latest: "c3",
        stack: [{ branch: "main", revision: "r2" }],
        created: 2000,
      });
      const result = buildGraphLayout(
        [
          ...mainRevisions(),
          makeRevision("c1", "C", ["r2", ""]),
          makeRevision("c2", "C", ["c1", ""]),
          makeRevision("c3", "C", ["c2", ""]),
        ],
        [mainBranch, child],
        null
      );
      const labelXBefore = labelFor(result, "C")!.x;

      computeLabelPlacements(
        result.nodes,
        result.branchLanes,
        [mainBranch, child],
        DEFAULT_LABEL_INTERVAL
      );
      computeLabelPlacements(
        result.nodes,
        result.branchLanes,
        [mainBranch, child],
        DEFAULT_LABEL_INTERVAL * 5
      );

      expect(labelFor(result, "C")!.x).toBe(labelXBefore);
    });
  });

  describe("floating label placement", () => {
    it("renders exactly one label for a branch shorter than the floating-label interval — the permanent one, no floating fallback", () => {
      const a = makeBranch({
        id: "A",
        name: "A",
        latest: "a3",
        stack: [{ branch: "main", revision: "r2" }],
        created: 2000,
      });
      const result = buildGraphLayout(
        [
          ...mainRevisions(),
          makeRevision("a1", "A", ["r2", ""]),
          makeRevision("a2", "A", ["a1", ""]),
          makeRevision("a3", "A", ["a2", ""]),
        ],
        [mainBranch, a],
        null
      );
      const labels = computeLabelPlacements(
        result.nodes,
        result.branchLanes,
        [mainBranch, a],
        DEFAULT_LABEL_INTERVAL
      );

      expect(labelFor(result, "A")).toBeDefined();
      expect(labels.filter((l) => l.branchId === "A")).toHaveLength(0);
    });

    describe("clearance from a pill node", () => {
      const a = makeBranch({
        id: "A",
        name: "A",
        latest: "a6",
        stack: [{ branch: "main", revision: "r2" }],
        created: 2000,
      });
      const gapWidth = 240;
      const maxWidthInGap = (pillNodeId: string | null) => {
        const revisions = [...mainRevisions()];
        for (let i = 1; i <= 6; i++) {
          revisions.push(
            makeRevision(`a${i}`, "A", [i === 1 ? "r2" : `a${i - 1}`, ""])
          );
        }
        const result = buildGraphLayout(revisions, [mainBranch, a], null);
        const nodes: Record<string, TGraphNode> = { ...result.nodes };
        for (const id of ["a4", "a5", "a6"]) {
          nodes[id] = {
            ...nodes[id],
            x: nodes[id].x + gapWidth - NODE_DISTANCE,
          };
        }
        if (pillNodeId) {
          nodes[pillNodeId] = {
            ...nodes[pillNodeId],
            isBranchingPoint: true,
            isMergingPoint: true,
          } as TGraphNode;
        }
        return computeLabelPlacements(
          nodes,
          result.branchLanes,
          [mainBranch, a],
          100
        ).find((l) => l.leftNodeId === "a3")!.maxWidth;
      };

      it("reserves the same width for a gap between two round nodes", () => {
        expect(maxWidthInGap(null)).toBe(
          gapWidth * BASE_SCALE - 2 * NODE_RADIUS - 2 * LABEL_MARGIN
        );
      });

      it.each(["a3", "a4"])(
        "shrinks the budget by the pill's extra half width when %s is a pill",
        (pillNodeId) => {
          expect(maxWidthInGap(pillNodeId)).toBe(
            maxWidthInGap(null) - 2 * (PILL_WIDTH / 2 - NODE_RADIUS)
          );
        }
      );
    });

    it("keeps a head label on a long branch and places every floating label in an inter-node gap", () => {
      const a = makeBranch({
        id: "A",
        name: "A",
        latest: "a40",
        stack: [{ branch: "main", revision: "r2" }],
        created: 2000,
      });
      const revisions = [...mainRevisions()];
      for (let i = 1; i <= 40; i++) {
        revisions.push(
          makeRevision(`a${i}`, "A", [i === 1 ? "r2" : `a${i - 1}`, ""])
        );
      }
      const result = buildGraphLayout(revisions, [mainBranch, a], null);
      const labels = computeLabelPlacements(
        result.nodes,
        result.branchLanes,
        [mainBranch, a],
        DEFAULT_LABEL_INTERVAL
      );
      const aLabels = labels.filter((l) => l.branchId === "A");
      expect(aLabels.length).toBeGreaterThan(1);

      // Every floating label sits strictly between two of the branch's own
      // revisions. None is anchored left of the branch's own first revision,
      // which is where the now-removed incoming-edge candidate would have
      // placed one.
      const firstX = result.nodes.a1.x;
      const lastX = result.nodes.a40.x;
      for (const label of aLabels) {
        expect(label.x).toBeGreaterThan(firstX);
        expect(label.x).toBeLessThan(lastX);
      }
    });

    it("places no floating label derived from a merge edge on the branch's first revision", () => {
      // With no birth edge left, the removed incoming-edge candidate would have
      // matched this merge instead and sized a label off the unrelated D.
      const d = makeBranch({
        id: "D",
        name: "D",
        latest: "d1",
        stack: [{ branch: "main", revision: "r1" }],
        created: 1500,
      });
      const c = makeBranch({
        id: "C",
        name: "C",
        latest: "c1",
        stack: [{ branch: "main", revision: "r2" }],
        created: 2000,
      });
      const result = buildGraphLayout(
        [
          ...mainRevisions(),
          makeRevision("d1", "D", ["r1", ""]),
          makeRevision("c1", "C", ["r2", "d1"]),
        ],
        [mainBranch, d, c],
        null
      );

      // Confirm the fixture reproduces the mis-match scenario: c1 carries a
      // cross-lane edge to d1, matching the removed candidate's predicate.
      const mergeEdge = result.edges.find(
        (e) => e.from === "c1" && e.to === "d1"
      );
      expect(mergeEdge).toBeDefined();
      expect(mergeEdge!.fromLane).not.toBe(mergeEdge!.toLane);

      const labels = computeLabelPlacements(
        result.nodes,
        result.branchLanes,
        [mainBranch, d, c],
        DEFAULT_LABEL_INTERVAL
      );
      expect(labels.filter((l) => l.branchId === "C")).toHaveLength(0);
    });

    it("computes floating-label maxWidth from the unchanged inter-node-gap formula", () => {
      const a = makeBranch({
        id: "A",
        name: "A",
        latest: "a40",
        stack: [{ branch: "main", revision: "r2" }],
        created: 2000,
      });
      const revisions = [...mainRevisions()];
      for (let i = 1; i <= 40; i++) {
        revisions.push(
          makeRevision(`a${i}`, "A", [i === 1 ? "r2" : `a${i - 1}`, ""])
        );
      }
      const result = buildGraphLayout(revisions, [mainBranch, a], null);
      const labels = computeLabelPlacements(
        result.nodes,
        result.branchLanes,
        [mainBranch, a],
        DEFAULT_LABEL_INTERVAL
      );
      const aLabels = labels.filter((l) => l.branchId === "A");
      expect(aLabels.length).toBeGreaterThan(0);

      // Adjacent same-branch nodes sit NODE_DISTANCE apart; this branch has
      // no cascade reservations mid-run, so every inter-node gap is uniform.
      const expectedWidth =
        NODE_DISTANCE * BASE_SCALE - 2 * NODE_RADIUS - 2 * LABEL_MARGIN;
      for (const label of aLabels) {
        expect(label.maxWidth).toBe(expectedWidth);
      }
    });
  });
});

const makeRevisionNode = (
  id: string,
  branchId: string,
  x: number
): TGraphNode =>
  ({
    id,
    revision: makeRevision(id, branchId),
    x,
    y: 0,
    lane: 0,
    branchId,
    isBranchingPoint: false,
    isMergingPoint: false,
    type: GraphNodeType.REVISION,
  }) as TGraphNode;

const makeLabelNode = (branchId: string, x: number): TGraphNode =>
  ({
    id: `label:${branchId}`,
    branchId,
    branchName: branchId,
    x,
    y: 0,
    lane: 0,
    type: GraphNodeType.BRANCH_LABEL,
  }) as TGraphNode;

const nodesById = (list: TGraphNode[]): Record<string, TGraphNode> => {
  const result: Record<string, TGraphNode> = {};
  for (const node of list) result[node.id] = node;
  return result;
};

const revisionsById = (
  list: IRevisionData[]
): Record<string, IRevisionData> => {
  const result: Record<string, IRevisionData> = {};
  for (const revision of list) result[revision.revision] = revision;
  return result;
};

const branchesById = (
  list: IBranchListEntry[]
): Record<string, IBranchListEntry> => {
  const result: Record<string, IBranchListEntry> = {};
  for (const branch of list) result[branch.id] = branch;
  return result;
};

describe("orderBranchesForLayout", () => {
  it("puts the default branch first however late it was created", () => {
    const feature = makeBranch({ id: "b2", name: "feature", created: 100 });
    const main = makeBranch({ id: "b1", name: "main", created: 9000 });

    const ordered = orderBranchesForLayout([feature, main], null);

    expect(ordered.map((b) => b.id)).toEqual(["b1", "b2"]);
  });

  it("silently drops a personal branch with no stack parent", () => {
    const main = makeBranch({ id: "b1", name: "main", created: 100 });
    const orphanPersonal = makeBranch({
      id: "b2",
      name: "orphan",
      category: BranchCategory.PERSONAL,
      created: 200,
    });
    const parentedPersonal = makeBranch({
      id: "b3",
      name: "parented",
      category: BranchCategory.PERSONAL,
      stack: [{ branch: "b1", revision: "1" }],
      created: 300,
    });

    const ordered = orderBranchesForLayout(
      [main, orphanPersonal, parentedPersonal],
      null
    );

    expect(ordered.map((b) => b.id)).toEqual(["b1", "b3"]);
  });
});

describe("resolveParentsByRevisionId", () => {
  const main = makeBranch({ id: "main", name: "main" });
  const feature = makeBranch({
    id: "feature",
    name: "feature",
    stack: [{ branch: "main", revision: "r1" }],
  });
  const revisions = revisionsById([
    makeRevision("r1", "main"),
    makeRevision("r2", "main", ["r1", ""]),
    makeRevision("r3", "main", ["r2", "bridge-2"]),
    makeRevision("f1", "feature", ["r1", ""]),
    makeRevision("bridge-2", "deleted-personal", ["bridge-1", "f1"]),
    makeRevision("bridge-1", "deleted-personal", ["r1", ""]),
  ]);
  const byId = branchesById([main, feature]);

  it("resolves parents only for revisions on listed branches", () => {
    const resolved = resolveParentsByRevisionId(revisions, byId, new Set());

    expect([...resolved.keys()].sort()).toEqual(["f1", "r1", "r2", "r3"]);
  });

  it("still walks through unlisted-branch revisions to the rendered ancestor", () => {
    const resolved = resolveParentsByRevisionId(revisions, byId, new Set());

    expect(resolved.get("r3")?.map((parent) => parent.revisionId)).toEqual([
      "r2",
      "f1",
    ]);
  });
});

describe.each([false, true])(
  "buildGraphLayout merge through a multi-hop edge-only bridge (reuseLanes=%s)",
  (reuseLanes) => {
    const main = makeBranch({ id: "main", name: "main", created: 100 });
    const feature = makeBranch({
      id: "feature",
      name: "feature",
      stack: [{ branch: "main", revision: "r1" }],
      created: 200,
    });
    const revisions = [
      makeRevision("r1", "main"),
      makeRevision("r2", "main", ["r1", ""]),
      makeRevision("f1", "feature", ["r1", ""]),
      makeRevision("f2", "feature", ["f1", ""]),
      makeRevision("r3", "main", ["r2", "bridge-2"]),
    ];
    const edgeOnlyRevisions: Record<string, IRevisionData> = {
      "bridge-2": makeRevision("bridge-2", "deleted-personal", [
        "bridge-1",
        "f2",
      ]),
      "bridge-1": makeRevision("bridge-1", "deleted-personal", ["r2", ""]),
    };

    const layout = () =>
      buildGraphLayout(
        revisions,
        [main, feature],
        null,
        edgeOnlyRevisions,
        undefined,
        {},
        [],
        null,
        null,
        { reuseLanes }
      );

    it("draws the merge edge from the merging revision to the feature tip", () => {
      const { edges } = layout();

      const merge = edges.find((e) => e.from === "r3" && e.to === "f2");
      expect(merge).toBeDefined();
      expect(merge?.isMergeEdge).toBe(true);
    });

    it("creates no node for the bridge revisions", () => {
      const { nodes } = layout();

      expect(nodes["bridge-1"]).toBeUndefined();
      expect(nodes["bridge-2"]).toBeUndefined();
    });

    it("keeps the merge edge's lanes in step with the assigned branch lanes", () => {
      const { edges, branchLanes } = layout();

      const merge = edges.find((e) => e.from === "r3" && e.to === "f2");
      expect(merge?.fromLane).toBe(branchLanes.main);
      expect(merge?.toLane).toBe(branchLanes.feature);
    });
  }
);

describe("computeBranchExtents", () => {
  const extentsOf = (
    nodes: Record<string, TGraphNode>,
    orderedBranches: IBranchListEntry[],
    revisions: IRevisionData[],
    archivedBranches: Record<string, LoreBranchListEntryEventData> = {},
    hiddenArchivedBranchIds = new Set<string>()
  ) => {
    const revisionsMap = revisionsById(revisions);
    const byId = branchesById(orderedBranches);
    return computeBranchExtents(
      nodes,
      orderedBranches,
      revisionsMap,
      byId,
      archivedBranches,
      resolveParentsByRevisionId(revisionsMap, byId, hiddenArchivedBranchIds)
    );
  };

  it("spans a revision-only branch from its first to its last node", () => {
    const main = makeBranch({ id: "main", name: "main" });
    const revisions = [
      makeRevision("r1", "main"),
      makeRevision("r2", "main", ["r1", ""]),
      makeRevision("r3", "main", ["r2", ""]),
    ];
    const nodes = nodesById([
      makeRevisionNode("r1", "main", 0),
      makeRevisionNode("r2", "main", 40),
      makeRevisionNode("r3", "main", 80),
    ]);

    const extents = extentsOf(nodes, [main], revisions);

    expect(extents.main).toEqual({ minX: 0, maxX: 80 });
  });

  it("widens minX to the parent revision's x when the fork lies left of the branch's own first revision", () => {
    const main = makeBranch({ id: "main", name: "main" });
    // No stack, so only the resolved revision parent can supply the fork x.
    const feature = makeBranch({ id: "feature", name: "feature" });
    const revisions = [
      makeRevision("r1", "main"),
      makeRevision("r2", "main", ["r1", ""]),
      makeRevision("f1", "feature", ["r1", ""]),
    ];
    const nodes = nodesById([
      makeRevisionNode("r1", "main", 0),
      makeRevisionNode("r2", "main", 40),
      makeRevisionNode("f1", "feature", 120),
    ]);

    const extents = extentsOf(nodes, [main, feature], revisions);

    expect(extents.feature).toEqual({ minX: 0, maxX: 120 });
  });

  it("spans a branch that owns only a label node back to its branch point", () => {
    const main = makeBranch({ id: "main", name: "main" });
    const empty = makeBranch({
      id: "empty",
      name: "empty",
      stack: [{ branch: "main", revision: "r1" }],
    });
    const revisions = [
      makeRevision("r1", "main"),
      makeRevision("r2", "main", ["r1", ""]),
    ];
    const nodes = nodesById([
      makeRevisionNode("r1", "main", 0),
      makeRevisionNode("r2", "main", 40),
      makeLabelNode("empty", 80),
    ]);

    const extents = extentsOf(nodes, [main, empty], revisions);

    expect(extents.empty).toEqual({ minX: 0, maxX: 80 });
  });

  it("claims the origin connector's span on the parent's branch as well as the child's", () => {
    const main = makeBranch({ id: "main", name: "main" });
    const child = makeBranch({
      id: "child",
      name: "child",
      stack: [{ branch: "main", revision: "r1" }],
    });
    const revisions = [makeRevision("r1", "main")];
    const nodes = nodesById([
      // main ends at 0, so without the parent-side claim its extent stops there
      // and the lane past it looks free — even though the origin connector's
      // horizontal run lies on main's lane out to the label at 120.
      makeRevisionNode("r1", "main", 0),
      makeLabelNode("child", 120),
    ]);

    const extents = extentsOf(nodes, [main, child], revisions);

    expect(extents.main).toEqual({ minX: 0, maxX: 120 });
  });

  it("resolves a fork through a hidden archived branch onto the visible ancestor's x", () => {
    const main = makeBranch({ id: "main", name: "main" });
    // No stack: the leftward span can only come from resolving `ar1`, whose
    // branch is archived and hidden, back down onto main's r1.
    const child = makeBranch({ id: "child", name: "child" });
    const archivedBranches = {
      arch: makeArchivedEntry({
        id: "arch",
        name: "arch",
        branchPointRevisionId: "r1",
        parentBranchId: "main",
      }),
    };
    const revisions = [
      makeRevision("r1", "main"),
      makeRevision("r2", "main", ["r1", ""]),
      makeRevision("ar1", "arch", ["r1", ""]),
      makeRevision("c1", "child", ["ar1", ""]),
    ];
    const nodes = nodesById([
      makeRevisionNode("r1", "main", 0),
      makeRevisionNode("r2", "main", 40),
      makeRevisionNode("c1", "child", 80),
    ]);

    const extents = extentsOf(
      nodes,
      [main, child],
      revisions,
      archivedBranches,
      new Set(["arch"])
    );

    expect(extents.child).toEqual({ minX: 0, maxX: 80 });
  });

  it("claims a cross-branch merge connector's span on the merged-from branch only, never on the merging child's", () => {
    const main = makeBranch({ id: "main", name: "main" });
    const feature = makeBranch({ id: "feature", name: "feature" });
    const revisions = [
      makeRevision("r1", "main"),
      makeRevision("r2", "main", ["r1", ""]),
      makeRevision("f1", "feature"),
      makeRevision("r3", "main", ["r2", "f1"]),
    ];
    const nodes = nodesById([
      makeRevisionNode("r1", "main", 0),
      makeRevisionNode("r2", "main", 40),
      makeRevisionNode("r3", "main", 80),
      makeRevisionNode("f1", "feature", 200),
    ]);

    const extents = extentsOf(nodes, [main, feature], revisions);

    expect(extents.main).toEqual({ minX: 0, maxX: 80 });
    expect(extents.feature).toEqual({ minX: 80, maxX: 200 });
  });

  it("keeps a merge target's extent at its own nodes and fork anchor while the merged-from branch reaches the merge revision", () => {
    const main = makeBranch({ id: "main", name: "main" });
    const source = makeBranch({
      id: "source",
      name: "source",
      stack: [{ branch: "main", revision: "r1" }],
    });
    const target = makeBranch({
      id: "target",
      name: "target",
      stack: [{ branch: "main", revision: "r2" }],
    });
    const revisions = [
      makeRevision("r1", "main"),
      makeRevision("s1", "source", ["r1", ""]),
      makeRevision("r2", "main", ["r1", ""]),
      makeRevision("t1", "target", ["r2", ""]),
      makeRevision("t2", "target", ["t1", "s1"]),
    ];
    const nodes = nodesById([
      makeRevisionNode("r1", "main", 0),
      makeRevisionNode("s1", "source", 40),
      makeRevisionNode("r2", "main", 120),
      makeRevisionNode("t1", "target", 200),
      makeRevisionNode("t2", "target", 240),
    ]);

    const extents = extentsOf(nodes, [main, source, target], revisions);

    expect(extents.target).toEqual({ minX: 120, maxX: 240 });
    expect(extents.source).toEqual({ minX: 0, maxX: 240 });
  });

  it("leaves a branch with no x source out of the result entirely", () => {
    const main = makeBranch({ id: "main", name: "main" });
    const ghost = makeBranch({ id: "ghost", name: "ghost" });
    const revisions = [makeRevision("r1", "main")];
    const nodes = nodesById([makeRevisionNode("r1", "main", 0)]);

    const extents = extentsOf(nodes, [main, ghost], revisions);

    expect(extents.ghost).toBeUndefined();
    expect(Object.keys(extents)).toEqual(["main"]);
  });
});

describe("assignBranchLanesByExtent", () => {
  const laneFixture = (
    spec: Array<{
      id: string;
      name?: string;
      parent?: string;
      extent?: { minX: number; maxX: number };
    }>
  ) => {
    const branches = spec.map(({ id, name, parent }) =>
      makeBranch({
        id,
        name: name ?? id,
        stack: parent ? [{ branch: parent, revision: `${parent}-rev` }] : [],
      })
    );
    const extents: IBranchExtents = Object.create(null);
    for (const { id, extent } of spec) {
      if (extent) extents[id] = { ...extent };
    }
    return assignBranchLanesByExtent(
      branches,
      extents,
      branchesById(branches),
      {}
    );
  };

  it("shares one lane between disjoint extents", () => {
    const lanes = laneFixture([
      { id: "a", extent: { minX: 0, maxX: 40 } },
      // Clear of MIN_LANE_REUSE_GAP past a's maxX.
      { id: "b", extent: { minX: 200, maxX: 240 } },
    ]);

    expect(lanes.a).toBe(0);
    expect(lanes.b).toBe(0);
  });

  it("refuses to share a lane when the gap is narrower than MIN_LANE_REUSE_GAP", () => {
    const lanes = laneFixture([
      { id: "a", extent: { minX: 0, maxX: 100 } },
      // Disjoint, but butted up close: on one lane these render as a single
      // track whose colour changes partway along.
      { id: "b", extent: { minX: 100 + MIN_LANE_REUSE_GAP - 1, maxX: 400 } },
    ]);

    expect(lanes.a).toBe(0);
    expect(lanes.b).toBe(1);
  });

  it("shares a lane once the gap reaches MIN_LANE_REUSE_GAP", () => {
    const lanes = laneFixture([
      { id: "a", extent: { minX: 0, maxX: 100 } },
      { id: "b", extent: { minX: 101 + MIN_LANE_REUSE_GAP, maxX: 400 } },
    ]);

    expect(lanes.a).toBe(0);
    expect(lanes.b).toBe(0);
  });

  it("refuses to share a lane between overlapping extents", () => {
    const lanes = laneFixture([
      { id: "a", extent: { minX: 0, maxX: 100 } },
      { id: "b", extent: { minX: 50, maxX: 150 } },
    ]);

    expect(lanes.a).toBe(0);
    expect(lanes.b).toBe(1);
  });

  it("refuses to share a lane when one extent ends exactly where the next begins", () => {
    const lanes = laneFixture([
      { id: "a", extent: { minX: 0, maxX: 100 } },
      { id: "b", extent: { minX: 100, maxX: 200 } },
    ]);

    expect(lanes.a).toBe(0);
    expect(lanes.b).toBe(1);
  });

  it("pins the default branch to lane 0 even when its minX is not the smallest", () => {
    const lanes = laneFixture([
      { id: "a", extent: { minX: 0, maxX: 40 } },
      { id: "main", name: "main", extent: { minX: 200, maxX: 300 } },
    ]);

    expect(lanes.main).toBe(0);
    expect(lanes.a).toBe(1);
  });

  it("reserves lane 0 for the default branch instead of recycling it past its last node", () => {
    const lanes = laneFixture([
      { id: "main", name: "main", extent: { minX: 0, maxX: 100 } },
      { id: "later", extent: { minX: 200, maxX: 300 } },
    ]);

    expect(lanes.main).toBe(0);
    // Sharing here is indistinguishable from a commit on the default branch:
    // same lane, and no connector when the fork point is out of the window.
    expect(lanes.later).toBe(1);
  });

  it("places a child below its parent even when a free lane above is equally near", () => {
    const lanes = laneFixture([
      { id: "a", extent: { minX: 0, maxX: 100 } },
      { id: "b", extent: { minX: 0, maxX: 100 } },
      { id: "c", extent: { minX: 0, maxX: 400 } },
      { id: "d", extent: { minX: 0, maxX: 100 } },
      { id: "child", parent: "c", extent: { minX: 300, maxX: 400 } },
    ]);

    expect([lanes.a, lanes.b, lanes.c, lanes.d]).toEqual([0, 1, 2, 3]);
    // Lanes 1 and 3 are both free and one hop from the parent's lane 2.
    expect(lanes.child).toBe(3);
  });

  it("takes the nearest free lane below the parent, skipping busy ones", () => {
    const lanes = laneFixture([
      { id: "a", extent: { minX: 0, maxX: 100 } },
      { id: "p", extent: { minX: 0, maxX: 600 } },
      { id: "busy", extent: { minX: 0, maxX: 600 } },
      { id: "c", extent: { minX: 0, maxX: 100 } },
      { id: "child", parent: "p", extent: { minX: 300, maxX: 400 } },
    ]);

    expect([lanes.a, lanes.p, lanes.busy, lanes.c]).toEqual([0, 1, 2, 3]);
    // Lane 0 is free and nearer the parent, but above it.
    expect(lanes.child).toBe(3);
  });

  it("opens a new lane when nothing below the parent is free", () => {
    const lanes = laneFixture([
      { id: "a", extent: { minX: 0, maxX: 100 } },
      { id: "p", extent: { minX: 0, maxX: 600 } },
      { id: "child", parent: "p", extent: { minX: 300, maxX: 400 } },
    ]);

    expect([lanes.a, lanes.p]).toEqual([0, 1]);
    expect(lanes.child).toBe(2);
  });

  it("places a parent first when its child sorts ahead of it by minX", () => {
    const lanes = laneFixture([
      { id: "a", extent: { minX: 0, maxX: 1000 } },
      // A merge the child absorbs lies left of the parent's first node.
      { id: "child", parent: "p", extent: { minX: 100, maxX: 300 } },
      { id: "p", extent: { minX: 200, maxX: 900 } },
    ]);

    expect(lanes.child).toBeGreaterThan(lanes.p ?? Number.POSITIVE_INFINITY);
  });

  // Nothing to order against, so these may sit above whatever they forked from.
  it("falls back to the lowest free lane when the parent is not laid out", () => {
    const lanes = laneFixture([
      { id: "a", extent: { minX: 0, maxX: 100 } },
      { id: "b", extent: { minX: 0, maxX: 500 } },
      { id: "c", extent: { minX: 0, maxX: 100 } },
      { id: "child", parent: "nowhere", extent: { minX: 300, maxX: 400 } },
    ]);

    expect([lanes.a, lanes.b, lanes.c]).toEqual([0, 1, 2]);
    expect(lanes.child).toBe(0);
  });

  it("falls back to the lowest free lane when the parent has no extent", () => {
    const lanes = laneFixture([
      { id: "a", extent: { minX: 0, maxX: 100 } },
      { id: "b", extent: { minX: 0, maxX: 500 } },
      { id: "renders-nothing" },
      {
        id: "child",
        parent: "renders-nothing",
        extent: { minX: 300, maxX: 400 },
      },
    ]);

    expect(lanes.child).toBe(0);
  });

  it("keeps the default branch on lane 0 when it appears twice in the list", () => {
    const branches = [
      makeBranch({ id: "main", name: "main" }),
      makeBranch({ id: "a", name: "a" }),
      makeBranch({ id: "main", name: "main" }),
    ];
    const extents: IBranchExtents = Object.create(null);
    extents.main = { minX: 0, maxX: 400 };
    extents.a = { minX: 0, maxX: 400 };

    const lanes = assignBranchLanesByExtent(
      branches,
      extents,
      branchesById(branches),
      {}
    );

    expect(lanes.main).toBe(0);
    expect(lanes.a).toBe(1);
  });

  it("terminates on a cycle in the stack data", () => {
    const lanes = laneFixture([
      { id: "x", parent: "y", extent: { minX: 0, maxX: 100 } },
      { id: "y", parent: "x", extent: { minX: 0, maxX: 100 } },
    ]);

    expect(new Set([lanes.x, lanes.y]).size).toBe(2);
  });

  it("gives a branch with no extent lane 0 and reserves nothing for it", () => {
    const lanes = laneFixture([
      { id: "ghost" },
      { id: "a", extent: { minX: 0, maxX: 100 } },
    ]);

    expect(lanes.ghost).toBe(0);
    expect(lanes.a).toBe(0);
  });

  it("returns a prototype-less record", () => {
    const lanes = laneFixture([{ id: "a", extent: { minX: 0, maxX: 40 } }]);

    expect(Object.getPrototypeOf(lanes)).toBeNull();
    expect(lanes.toString).toBeUndefined();
  });

  it("bounds lane count by peak concurrency, not branch count", () => {
    const STAIRCASES = 5;
    const STEPS = 20;
    // Pitch minus width must exceed MIN_LANE_REUSE_GAP, or no lane is reusable.
    const STEP_PITCH = 300;
    const STEP_WIDTH = 90;

    // Siblings off main, not a nested chain: nesting costs a lane per level
    // (pinned separately below), which would swamp the concurrency bound.
    const spec: Array<{
      id: string;
      name?: string;
      parent?: string;
      extent: { minX: number; maxX: number };
    }> = [
      {
        id: "main",
        name: "main",
        extent: { minX: 0, maxX: STEPS * STEP_PITCH },
      },
    ];
    for (let step = 0; step < STEPS; step++) {
      for (let staircase = 0; staircase < STAIRCASES; staircase++) {
        spec.push({
          id: `s${staircase}-${step}`,
          parent: "main",
          extent: {
            minX: step * STEP_PITCH,
            maxX: step * STEP_PITCH + STEP_WIDTH,
          },
        });
      }
    }
    expect(spec).toHaveLength(101);

    const lanes = laneFixture(spec);

    expect(new Set(Object.values(lanes)).size).toBeLessThanOrEqual(
      STAIRCASES + 1
    );

    // The bound alone is satisfied by collapsing everything onto lane 0, so
    // assert the branches alive at each column really are pulled apart.
    for (let step = 0; step < STEPS; step++) {
      const concurrent = new Set<number | undefined>();
      for (let staircase = 0; staircase < STAIRCASES; staircase++) {
        concurrent.add(lanes[`s${staircase}-${step}`]);
      }
      expect(concurrent.size).toBe(STAIRCASES);
    }
  });

  it("gives a chain of nested branches one lane per level, even when disjoint", () => {
    const lanes = laneFixture([
      { id: "l0", extent: { minX: 0, maxX: 100 } },
      { id: "l1", parent: "l0", extent: { minX: 1000, maxX: 1100 } },
      { id: "l2", parent: "l1", extent: { minX: 2000, maxX: 2100 } },
    ]);

    expect([lanes.l0, lanes.l1, lanes.l2]).toEqual([0, 1, 2]);
  });
});

describe("isMergeEdge", () => {
  const main = makeBranch({ id: "main", name: "main", created: 1000 });
  const feature = makeBranch({
    id: "feature",
    name: "feature",
    stack: [{ branch: "main", revision: "r1" }],
    created: 2000,
  });
  const revisions = [
    makeRevision("r1", "main"),
    makeRevision("r2", "main", ["r1", ""]),
    makeRevision("f1", "feature", ["r1", ""]),
    makeRevision("r3", "main", ["r2", "f1"]),
  ];

  it("marks the cross-branch arrival of a merge", () => {
    const result = buildGraphLayout(revisions, [main, feature], null);

    const mergeEdge = result.edges.find(
      (e) => e.from === "r3" && e.to === "f1"
    );
    expect(mergeEdge).toBeDefined();
    expect(mergeEdge?.isMergeEdge).toBe(true);
  });

  it("leaves a branch-out edge unmarked", () => {
    const result = buildGraphLayout(revisions, [main, feature], null);

    const branchOutEdge = result.edges.find(
      (e) => e.from === "label:feature" && e.to === "r1"
    );
    expect(branchOutEdge).toBeDefined();
    expect(branchOutEdge?.isMergeEdge).toBeFalsy();
  });

  it("leaves the same-branch parent edge of a multi-parent revision unmarked", () => {
    const result = buildGraphLayout(revisions, [main, feature], null);

    const spineEdge = result.edges.find(
      (e) => e.from === "r3" && e.to === "r2"
    );
    expect(spineEdge).toBeDefined();
    expect(spineEdge?.isMergeEdge).toBeFalsy();
  });

  // The editor shape: the spine parent often sits on a deleted personal branch
  // and falls outside the loaded window, leaving the merge arrival as the only
  // parent that resolves.
  // A branch forking after a merge must not be packed into the span the merge
  // connector occupies on the merged-from branch's lane, or the connector is
  // drawn straight through its nodes in the wrong branch's colour.
  it("keeps a branch forked after a merge off the merged-from branch's lane", () => {
    const mainBranch = makeBranch({ id: "main", name: "main" });
    const featureBranch = makeBranch({
      id: "feature",
      name: "feature",
      stack: [{ branch: "main", revision: "m1" }],
    });
    const laterBranch = makeBranch({
      id: "later",
      name: "later",
      stack: [{ branch: "main", revision: "m2" }],
    });

    // feature's last node is at m1+1, but main merges it at m3 — so the
    // connector runs along feature's lane from f1 all the way to m3, and
    // `later` forks inside that span.
    const revisions = [
      makeRevision("m1", "main"),
      makeRevision("f1", "feature", ["m1", ""]),
      makeRevision("m2", "main", ["m1", ""]),
      makeRevision("l1", "later", ["m2", ""]),
      makeRevision("m3", "main", ["m2", "f1"]),
    ];

    const result = buildGraphLayout(
      revisions,
      [mainBranch, featureBranch, laterBranch],
      null
    );

    expect(result.branchLanes.main).toBe(0);
    expect(result.branchLanes.feature).not.toBe(result.branchLanes.later);
  });

  it("marks the merge arrival when the spine parent is outside the loaded set", () => {
    const partialRevisions = [
      makeRevision("r1", "main"),
      makeRevision("f1", "feature", ["r1", ""]),
      makeRevision("r3", "main", ["r2-never-loaded", "f1"]),
    ];

    const result = buildGraphLayout(partialRevisions, [main, feature], null);

    const mergeEdge = result.edges.find(
      (e) => e.from === "r3" && e.to === "f1"
    );
    expect(mergeEdge).toBeDefined();
    expect(mergeEdge?.isMergeEdge).toBe(true);
  });
});

describe("reuseLanes", () => {
  const main = makeBranch({ id: "main", name: "main", created: 1000 });
  // A personal branch off a non-default branch, forking after a lane above its
  // tracked branch has come free: the shape that inverted on a real project.
  const early = makeBranch({
    id: "early",
    name: "early",
    created: 2000,
    stack: [{ branch: "main", revision: "m1" }],
  });
  const tracked = makeBranch({
    id: "tracked",
    name: "tracked",
    created: 3000,
    stack: [{ branch: "main", revision: "m1" }],
  });
  const personal = makeBranch({
    id: "personal",
    name: "personal",
    category: BranchCategory.PERSONAL,
    created: 4000,
    stack: [{ branch: "tracked", revision: "t2" }],
  });
  const branches = [main, early, tracked, personal];
  const revisions = [
    makeRevision("m1", "main"),
    makeRevision("e1", "early", ["m1", ""]),
    makeRevision("t1", "tracked", ["m1", ""]),
    makeRevision("m2", "main", ["m1", "e1"]),
    makeRevision("m3", "main", ["m2", ""]),
    makeRevision("m4", "main", ["m3", ""]),
    makeRevision("m5", "main", ["m4", ""]),
    makeRevision("t2", "tracked", ["t1", ""]),
    makeRevision("p1", "personal", ["t2", ""]),
    makeRevision("t3", "tracked", ["t2", ""]),
  ];

  const build = (reuseLanes?: boolean) =>
    buildGraphLayout(
      revisions,
      branches,
      null,
      undefined,
      undefined,
      undefined,
      undefined,
      null,
      null,
      reuseLanes === undefined ? undefined : { reuseLanes }
    );

  it.each([
    ["omitted", undefined],
    ["false", false],
  ])(
    "gives every branch its orderBranchesForLayout index when reuseLanes is %s",
    (_label, reuseLanes) => {
      const result = build(reuseLanes);

      const ordered = orderBranchesForLayout(branches, null);
      expect(ordered.length).toBe(branches.length);
      for (const [index, branch] of ordered.entries()) {
        expect(result.branchLanes[branch.id]).toBe(index);
      }
      for (const node of Object.values(result.nodes)) {
        expect(node.lane).toBe(result.branchLanes[node.branchId]);
      }
    }
  );

  it("sets isMergeEdge identically in both modes", () => {
    const mergeFlags = (reuseLanes: boolean) =>
      Object.fromEntries(
        build(reuseLanes).edges.map((e) => [
          `${e.from}->${e.to}`,
          !!e.isMergeEdge,
        ])
      );

    const off = mergeFlags(false);
    expect(Object.values(off)).toContain(true);
    expect(mergeFlags(true)).toEqual(off);
  });

  it("keeps a personal branch below the non-default branch it tracks", () => {
    const result = build(true);

    expect(result.branchLanes.main).toBe(0);
    expect(result.branchLanes.early).toBe(1);
    expect(result.branchLanes.tracked).toBe(2);
    // Lane 1 has come free by p1's fork and is as near the tracked branch as
    // lane 3, but it is above it.
    expect(result.branchLanes.personal).toBe(3);
  });

  it("keeps a child below its parent when an open start puts it ahead of the parent by minX", () => {
    const root = makeBranch({ id: "root", name: "root", created: 3000 });
    const child = makeBranch({
      id: "child",
      name: "child",
      created: 4000,
      stack: [{ branch: "root", revision: "r0-not-loaded" }],
    });
    const result = buildGraphLayout(
      [
        makeRevision("m1", "main"),
        makeRevision("r1", "root"),
        makeRevision("m2", "main", ["m1", ""]),
        makeRevision("m3", "main", ["m2", ""]),
        makeRevision("r2", "root", ["r1", ""]),
        makeRevision("c1", "child", ["r0-not-loaded", ""]),
      ],
      [main, root, child],
      null,
      undefined,
      undefined,
      undefined,
      undefined,
      null,
      null,
      { reuseLanes: true }
    );

    expect(result.nodes["label:child"]).toBeUndefined();
    expect(result.branchLanes.child).toBeGreaterThan(
      result.branchLanes.root ?? Number.POSITIVE_INFINITY
    );
  });

  describe("merge into a branch from a source far to its left", () => {
    const source = makeBranch({
      id: "source",
      name: "source",
      created: 2000,
      stack: [{ branch: "main", revision: "m1" }],
    });
    const before = makeBranch({
      id: "before",
      name: "before",
      created: 3000,
      stack: [{ branch: "main", revision: "m2" }],
    });
    const target = makeBranch({
      id: "target",
      name: "target",
      created: 4000,
      stack: [{ branch: "main", revision: "m8" }],
    });
    const mergeLayout = (mergeParent: string) =>
      buildGraphLayout(
        [
          makeRevision("m1", "main"),
          makeRevision("s1", "source", ["m1", ""]),
          makeRevision("m2", "main", ["m1", ""]),
          makeRevision("b1", "before", ["m2", ""]),
          makeRevision("b2", "before", ["b1", ""]),
          makeRevision("m3", "main", ["m2", ""]),
          makeRevision("m4", "main", ["m3", ""]),
          makeRevision("m5", "main", ["m4", ""]),
          makeRevision("m6", "main", ["m5", ""]),
          makeRevision("m7", "main", ["m6", ""]),
          makeRevision("m8", "main", ["m7", ""]),
          makeRevision("s2", "source", ["s1", ""]),
          makeRevision("t1", "target", ["m8", ""]),
          makeRevision("m9", "main", ["m8", ""]),
          makeRevision("t2", "target", ["t1", mergeParent]),
        ],
        [main, source, before, target],
        null,
        undefined,
        undefined,
        undefined,
        undefined,
        null,
        null,
        { reuseLanes: true }
      );

    it("shares the target's lane with a branch that lies between the merged revision and the target's start", () => {
      const result = mergeLayout("s1");

      expect(result.nodes.s1.x).toBeLessThan(result.nodes.b1.x);
      expect(result.branchLanes.target).toBe(result.branchLanes.before);
      expect(result.branchLanes.source).not.toBe(result.branchLanes.target);
    });

    it("leaves every branch on the target's lane where it was when the merge parent resolves late", () => {
      const unresolved = mergeLayout("s1-not-loaded");
      const resolved = mergeLayout("s1");

      expect(resolved.edges.some((e) => e.isMergeEdge && e.to === "s1")).toBe(
        true
      );
      expect(unresolved.branchLanes.target).toBe(unresolved.branchLanes.before);
      expect(resolved.branchLanes.target).toBe(unresolved.branchLanes.target);
      expect(resolved.branchLanes.before).toBe(unresolved.branchLanes.before);
    });
  });

  it("places every branch below its parent across a generated graph", () => {
    // Deterministic LCG so a failure reproduces.
    let seed = 7;
    const random = () => {
      seed = (seed * 1103515245 + 12345) % 2147483648;
      return seed / 2147483648;
    };
    const pick = <T>(list: T[]): T => list[Math.floor(random() * list.length)];

    const genBranches: IBranchListEntry[] = [
      makeBranch({ id: "main", name: "main", created: 0 }),
    ];
    const tips: Record<string, string> = { main: "main-0" };
    const revisionsOf: Record<string, string[]> = { main: ["main-0"] };
    const genRevisions: IRevisionData[] = [makeRevision("main-0", "main")];
    let counter = 0;

    const commit = (branchId: string, parents: [string, string]) => {
      const id = `${branchId}-${++counter}`;
      genRevisions.push(makeRevision(id, branchId, parents));
      tips[branchId] = id;
      revisionsOf[branchId].push(id);
    };

    for (let step = 0; step < 300; step++) {
      const roll = random();
      if (roll < 0.15 && genBranches.length < 40) {
        const parent = pick(
          genBranches.filter((b) => b.category !== BranchCategory.PERSONAL)
        );
        const forkRevision = pick(revisionsOf[parent.id]);
        const id = `br${genBranches.length}`;
        genBranches.push(
          makeBranch({
            id,
            name: id,
            created: genBranches.length,
            category: random() < 0.3 ? BranchCategory.PERSONAL : "default",
            stack: [{ branch: parent.id, revision: forkRevision }],
          })
        );
        revisionsOf[id] = [];
        commit(id, [forkRevision, ""]);
      } else if (roll < 0.25 && genBranches.length > 1) {
        const source = pick(genBranches.slice(1));
        commit("main", [tips.main, tips[source.id]]);
      } else {
        const branch = pick(genBranches);
        commit(branch.id, [tips[branch.id], ""]);
      }
    }

    const result = buildGraphLayout(
      genRevisions,
      genBranches,
      null,
      undefined,
      undefined,
      undefined,
      undefined,
      null,
      null,
      { reuseLanes: true }
    );

    let checked = 0;
    for (const branch of genBranches) {
      const parentId = branch.stack[0]?.branch;
      if (!parentId) continue;
      expect(result.branchLanes[branch.id]).toBeGreaterThan(
        result.branchLanes[parentId] ?? Number.POSITIVE_INFINITY
      );
      checked++;
    }
    expect(checked).toBeGreaterThan(20);
    // Packing still happens: fewer lanes than branches.
    expect(new Set(Object.values(result.branchLanes)).size).toBeLessThan(
      genBranches.length
    );
  });
});

describe("open start with reuseLanes", () => {
  const main = makeBranch({ id: "main", name: "main", created: 1000 });
  const early = makeBranch({
    id: "early",
    name: "early",
    created: 2000,
    stack: [{ branch: "main", revision: "m1" }],
  });
  const open = makeBranch({
    id: "open",
    name: "open",
    created: 3000,
    stack: [{ branch: "main", revision: "mF" }],
  });
  const late = makeBranch({
    id: "late",
    name: "late",
    created: 4000,
    stack: [{ branch: "main", revision: "mC" }],
  });
  const branches = [main, early, open, late];
  const forkRevision = makeRevision("mF", "main");

  const revisionsWithFork = (position: "none" | "oldest" | "middle") => [
    ...(position === "oldest" ? [forkRevision] : []),
    makeRevision("m1", "main", position === "oldest" ? ["mF", ""] : ["", ""]),
    makeRevision("e1", "early", ["m1", ""]),
    makeRevision("m2", "main", ["m1", ""]),
    makeRevision("m3", "main", ["m2", ""]),
    makeRevision("m4", "main", ["m3", ""]),
    ...(position === "middle" ? [forkRevision] : []),
    makeRevision("m5", "main", ["m4", ""]),
    makeRevision("o1", "open", ["mF", ""]),
    makeRevision("m6", "main", ["m5", ""]),
    makeRevision("m7", "main", ["m6", ""]),
    makeRevision("m8", "main", ["m7", ""]),
    makeRevision("mC", "main", ["m8", ""]),
    makeRevision("l1", "late", ["mC", ""]),
  ];

  const build = (
    revisions: IRevisionData[],
    reuseLanes = true,
    layoutBranches = branches
  ) =>
    buildGraphLayout(
      revisions,
      layoutBranches,
      null,
      undefined,
      undefined,
      undefined,
      undefined,
      null,
      null,
      { reuseLanes }
    );

  it("does not pack a branch whose fork revision is not loaded after an earlier branch, and does once it is", () => {
    const unloaded = build(revisionsWithFork("none")).branchLanes;
    const loaded = build(revisionsWithFork("middle")).branchLanes;

    expect(unloaded.main).toBe(0);
    expect(unloaded.open).not.toBe(unloaded.early);
    expect(loaded.main).toBe(0);
    expect(loaded.open).toBe(loaded.early);
  });

  it("treats a branch whose parent branch is not known as a normal branch: no open-ended line, and it shares a lane", () => {
    const orphan = { ...open, stack: [{ branch: "gone", revision: "g1" }] };
    const revisions = revisionsWithFork("none").map((revision) =>
      revision.revision === "o1"
        ? makeRevision("o1", "open", ["g1", ""])
        : revision
    );

    const layout = build(revisions, true, [main, early, orphan, late]);

    expect(layout.edges.filter((edge) => edge.openEndX !== undefined)).toEqual(
      []
    );
    expect(layout.branchLanes.open).toBe(layout.branchLanes.early);
  });

  it("keeps every other branch on its lane when the open-start branch's fork revision loads left of them", () => {
    const before = build(revisionsWithFork("none")).branchLanes;
    const after = build(revisionsWithFork("oldest")).branchLanes;

    expect(after.main).toBe(before.main);
    expect(after.early).toBe(before.early);
    expect(after.late).toBe(before.late);
  });

  it("lets a later branch follow an open-start branch on its lane", () => {
    const lanes = build(revisionsWithFork("none")).branchLanes;

    expect(lanes.late).toBe(lanes.open);
  });

  it("keeps child-below-parent for an open-start branch", () => {
    const child = makeBranch({
      id: "child",
      name: "child",
      created: 5000,
      stack: [{ branch: "open", revision: "o1" }],
    });
    const lanes = build(
      [...revisionsWithFork("none"), makeRevision("c1", "child", ["o1", ""])],
      true,
      [...branches, child]
    ).branchLanes;

    expect(lanes.child).toBeGreaterThan(lanes.open ?? Infinity);
  });

  const openEndedEdges = (result: ReturnType<typeof build>) =>
    result.edges.filter((edge) => edge.openEndX !== undefined);

  it("emits one open-ended edge from the open-start branch's oldest revision to one gap left of every node", () => {
    const result = build(revisionsWithFork("none"));
    const minNodeX = Math.min(
      ...Object.values(result.nodes).map((node) => node.x)
    );

    expect(openEndedEdges(result)).toEqual([
      {
        id: "o1-o1",
        ownerBranchId: "open",
        from: "o1",
        to: "o1",
        fromLane: result.branchLanes.open,
        toLane: result.branchLanes.open,
        shape: CurveShape.L_SHAPE,
        openEndX: minNodeX - MIN_LANE_REUSE_GAP,
      },
    ]);
  });

  it("treats a non-default root branch whose empty-parent revision is not loaded as open start", () => {
    const root = makeBranch({ id: "root", name: "root", created: 2500 });
    const withRoot = (rootLoaded: boolean) => [
      makeRevision("m1", "main"),
      makeRevision("e1", "early", ["m1", ""]),
      ...(rootLoaded ? [makeRevision("r1", "root")] : []),
      makeRevision("r2", "root", ["r1", ""]),
      makeRevision("m2", "main", ["m1", ""]),
      makeRevision("m3", "main", ["m2", ""]),
    ];
    const rootBranches = [main, early, root];

    const unloaded = build(withRoot(false), true, rootBranches);
    const loaded = build(withRoot(true), true, rootBranches);

    expect(unloaded.branchLanes.root).not.toBe(unloaded.branchLanes.early);
    expect(openEndedEdges(unloaded).map((edge) => edge.ownerBranchId)).toEqual([
      "root",
    ]);
    expect(
      Object.values(loaded.nodes).some(
        (n) => n.type === GraphNodeType.BRANCH_LABEL && n.branchId === "root"
      )
    ).toBe(true);
    expect(openEndedEdges(loaded)).toEqual([]);
  });

  it("does not let the open-ended edge mark its revision as a merging point", () => {
    const result = build(
      revisionsWithFork("none").map((revision) =>
        revision.revision === "o1"
          ? makeRevision("o1", "open", ["mF", "e1"])
          : revision
      )
    );
    const node = result.nodes.o1;

    expect(node.type === GraphNodeType.REVISION && node.isMergingPoint).toBe(
      false
    );
  });

  it("drops the open-ended edge once the fork revision loads", () => {
    expect(openEndedEdges(build(revisionsWithFork("middle")))).toEqual([]);
  });

  it("never emits an open-ended edge for the default branch", () => {
    const revisions = revisionsWithFork("none").map((revision) =>
      revision.revision === "m1"
        ? makeRevision("m1", "main", ["m0", ""])
        : revision
    );

    const owners = openEndedEdges(build(revisions)).map(
      (edge) => edge.ownerBranchId
    );

    expect(owners).not.toContain("main");
  });

  it("leaves lanes and edges as before when reuseLanes is off", () => {
    const result = build(revisionsWithFork("none"), false);

    const ordered = orderBranchesForLayout(branches, null);
    for (const [index, branch] of ordered.entries()) {
      expect(result.branchLanes[branch.id]).toBe(index);
    }
    expect(openEndedEdges(result)).toEqual([]);
    expect(result.edges.map((edge) => edge.id).sort()).toEqual(
      [
        "e1-label:early",
        "l1-label:late",
        "label:early-m1",
        "label:late-mC",
        "m1-label:main",
        "m2-m1",
        "m3-m2",
        "m4-m3",
        "m5-m4",
        "m6-m5",
        "m7-m6",
        "m8-m7",
        "mC-m8",
      ].sort()
    );
  });

  describe("lane search", () => {
    const run = (
      spec: Array<{
        id: string;
        parent?: string;
        personal?: boolean;
        minX: number;
        maxX: number;
      }>,
      onMinXRead?: () => void
    ) => {
      const list = spec.map(({ id, parent, personal }) =>
        makeBranch({
          id,
          name: id,
          category: personal ? BranchCategory.PERSONAL : "default",
          stack: parent ? [{ branch: parent, revision: `${parent}-rev` }] : [],
        })
      );
      const extents: IBranchExtents = Object.create(null);
      for (const { id, minX, maxX } of spec) {
        extents[id] = {
          get minX() {
            onMinXRead?.();
            return minX;
          },
          maxX,
        } as IBranchExtents[string];
      }
      return assignBranchLanesByExtent(list, extents, branchesById(list), {});
    };

    it("places open starts without scanning occupied lanes", () => {
      const count = 3000;
      let reads = 0;
      const spec = Array.from({ length: count }, (_, i) => ({
        id: `b${i}`,
        minX: Number.NEGATIVE_INFINITY,
        maxX: i,
      }));

      const lanes = run(spec, () => reads++);

      expect(Object.keys(lanes)).toHaveLength(count);
      expect(reads).toBeLessThan(count * 50);
    });

    it("places open-start personal branches of one tracked branch without scanning their lanes", () => {
      const count = 3000;
      let reads = 0;
      const spec = [
        { id: "main", minX: 0, maxX: count },
        ...Array.from({ length: count }, (_, i) => ({
          id: `p${i}`,
          parent: "main",
          personal: true,
          minX: Number.NEGATIVE_INFINITY,
          maxX: i,
        })),
      ];

      const lanes = run(spec, () => reads++);

      expect(new Set(Object.values(lanes)).size).toBe(count + 1);
      expect(reads).toBeLessThan(count * 50);
    });

    it("checks each occupied lane at most once per branch when short branches follow many open starts", () => {
      const count = 300;
      let reads = 0;
      const spec = [
        { id: "main", minX: 0, maxX: count * 1000 },
        ...Array.from({ length: count }, (_, i) => ({
          id: `open${i}`,
          parent: "main",
          minX: Number.NEGATIVE_INFINITY,
          maxX: count * 1000 + i,
        })),
        ...Array.from({ length: count }, (_, i) => ({
          id: `short${i}`,
          parent: "main",
          minX: i * 1000,
          maxX: i * 1000 + 100,
        })),
      ];

      const lanes = run(spec, () => reads++);

      const shortLanes = new Set(
        Array.from({ length: count }, (_, i) => lanes[`short${i}`])
      );
      expect([...shortLanes]).toEqual([count + 1]);
      expect(reads).toBeLessThan(count * count * 2);
    });

    it("keeps the lanes of a mixed input", () => {
      const lanes = run([
        { id: "main", minX: 0, maxX: 1000 },
        { id: "a", parent: "main", minX: 0, maxX: 100 },
        { id: "b", parent: "main", minX: 300, maxX: 400 },
        { id: "o1", parent: "a", minX: Number.NEGATIVE_INFINITY, maxX: 150 },
        { id: "o2", minX: Number.NEGATIVE_INFINITY, maxX: 50 },
        { id: "c", parent: "o1", minX: 600, maxX: 700 },
        { id: "d", parent: "o2", minX: 80, maxX: 120 },
        { id: "e", parent: "main", minX: 500, maxX: 900 },
      ]);

      expect({ ...lanes }).toEqual({
        main: 0,
        a: 1,
        b: 1,
        c: 3,
        d: 4,
        e: 2,
        o1: 2,
        o2: 3,
      });
    });
  });
});

describe("laneToY", () => {
  const main = makeBranch({ id: "main", name: "main", latest: "r6" });
  const a = makeBranch({
    id: "A",
    name: "A",
    latest: "a4",
    stack: [{ branch: "main", revision: "r1" }],
    created: 2000,
  });
  const b = makeBranch({
    id: "B",
    name: "B",
    latest: "b4",
    stack: [{ branch: "main", revision: "r2" }],
    created: 3000,
  });
  const chain = (prefix: string, branch: string, count: number, fork: string) =>
    Array.from({ length: count }, (_, i) =>
      makeRevision(`${prefix}${i + 1}`, branch, [
        i === 0 ? fork : `${prefix}${i}`,
        "",
      ])
    );
  const revisions = [
    ...chain("r", "main", 6, ""),
    ...chain("a", "A", 4, "r1"),
    ...chain("b", "B", 4, "r2"),
  ];

  it("every node y and every label placement y equals laneToY of its lane; the lane product appears in no file but laneToY.ts", () => {
    const result = buildGraphLayout(revisions, [main, a, b], null);
    expect(result.branchLanes).toEqual({ main: 0, A: 1, B: 2 });

    const nodes = Object.values(result.nodes);
    expect(nodes.length).toBeGreaterThan(0);
    for (const node of nodes) {
      expect(node.y).toBe(laneToY(node.lane));
    }
    expect(result.nodes.r1.y).toBe(0);
    expect(result.nodes.a1.y).toBe(48);
    expect(result.nodes.b1.y).toBe(96);

    const labels = computeLabelPlacements(
      result.nodes,
      result.branchLanes,
      [main, a, b],
      NODE_DISTANCE
    );
    expect(labels.length).toBeGreaterThan(0);
    for (const label of labels) {
      expect(label.y).toBe(laneToY(result.branchLanes[label.branchId] ?? 0));
    }

    const graphDir = path.dirname(fileURLToPath(import.meta.url));
    const filesWithProduct = fs
      .readdirSync(graphDir)
      .filter((file) => /\.tsx?$/.test(file) && !/\.test\.tsx?$/.test(file))
      .filter((file) =>
        /NODE_DISTANCE\s*\*\s*Y_AXIS_SCALING_COEFF/.test(
          fs.readFileSync(path.join(graphDir, file), "utf8")
        )
      );
    expect(filesWithProduct).toEqual(["laneToY.ts"]);
  });
});

describe("edge identity and owner", () => {
  const main = makeBranch({ id: "main", name: "main", latest: "r3" });
  const featureA = makeBranch({
    id: "A",
    name: "A",
    latest: "a3",
    stack: [{ branch: "main", revision: "r1" }],
    created: 2000,
  });
  const personal = makeBranch({
    id: "P",
    name: "P",
    category: BranchCategory.PERSONAL,
    latest: "p2",
    stack: [{ branch: "main", revision: "r2" }],
    created: 3000,
  });
  const hidden = {
    H: makeArchivedEntry({
      id: "H",
      name: "H",
      branchPointRevisionId: "r2",
      parentBranchId: "main",
      latest: "h1",
    }),
  };
  const revisions = [
    makeRevision("r1", "main"),
    makeRevision("r2", "main", ["r1", ""]),
    makeRevision("r3", "main", ["r2", ""]),
    makeRevision("a1", "A", ["r1", ""]),
    makeRevision("a2", "A", ["a1", "r3"]),
    makeRevision("h1", "H", ["r2", ""]),
    makeRevision("a3", "A", ["a2", "h1"]),
    makeRevision("p1", "P", ["r2", ""]),
    makeRevision("p2", "P", ["p1", "r3"]),
  ];

  it("owner per case: spine edge by its branch, origin edge (the branch-out from the label node) by the label's branch, merge and sync-into-personal edges by the merged parent's branch, a chained merge edge through a hidden archived branch by the branch its resolved parent sits on", () => {
    const result = buildGraphLayout(
      revisions,
      [main, featureA, personal],
      null,
      undefined,
      undefined,
      hidden
    );

    for (const edge of result.edges) {
      expect(edge.id).toBe(`${edge.from}-${edge.to}`);
    }
    const owners = Object.fromEntries(
      result.edges.map((edge) => [edge.id, edge.ownerBranchId])
    );
    expect(owners["r2-r1"]).toBe("main");
    expect(owners["a2-a1"]).toBe("A");
    expect(owners["a1-label:A"]).toBe("A");
    expect(owners["label:A-r1"]).toBe("A");
    expect(owners["p1-label:P"]).toBe("P");
    expect(owners["label:P-r2"]).toBe("P");
    expect(owners["a2-r3"]).toBe("main");
    expect(owners["p2-r3"]).toBe("main");
    expect(owners["a3-r2"]).toBe("main");
    expect(result.edges.find((edge) => edge.id === "a3-r2")?.chain).toEqual([
      "H",
    ]);
    expect(Object.keys(owners)).toHaveLength(result.edges.length);
  });
});

describe("branch records", () => {
  const main = makeBranch({ id: "main", name: "main", latest: "r3" });
  const featureA = makeBranch({
    id: "A",
    name: "A",
    latest: "a3",
    stack: [{ branch: "main", revision: "r1" }],
    created: 2000,
  });
  const personal = makeBranch({
    id: "P",
    name: "P",
    category: BranchCategory.PERSONAL,
    latest: "p2",
    stack: [{ branch: "main", revision: "r2" }],
    created: 3000,
  });
  const hidden = {
    H: makeArchivedEntry({
      id: "H",
      name: "H",
      branchPointRevisionId: "r2",
      parentBranchId: "main",
      latest: "h1",
    }),
  };
  const revisions = [
    makeRevision("r1", "main"),
    makeRevision("r2", "main", ["r1", ""]),
    makeRevision("r3", "main", ["r2", ""]),
    makeRevision("a1", "A", ["r1", ""]),
    makeRevision("a2", "A", ["a1", "r3"]),
    makeRevision("h1", "H", ["r2", ""]),
    makeRevision("a3", "A", ["a2", "h1"]),
    makeRevision("p1", "P", ["r2", ""]),
    makeRevision("p2", "P", ["p1", "r3"]),
  ];
  const branches = [main, featureA, personal];

  it("a branch record carries branchId, lane and laneY only; every node.branchId and edge.ownerBranchId is a record key; a branch named __proto__ gets a lane, a label node and a label placement without throwing and toString is independent; icons carry the anchor node's branch; a placement keeps its leftNodeId when another is inserted", () => {
    const result = buildGraphLayout(
      revisions,
      branches,
      null,
      undefined,
      undefined,
      hidden
    );

    expect([...result.branchOrder].sort()).toEqual(["A", "P", "main"]);
    result.branchOrder.forEach((branchId, index) => {
      expect(result.branchLanes[branchId]).toBe(index);
    });
    expect(Object.keys(result.branchRecords).sort()).toEqual([
      "A",
      "P",
      "main",
    ]);

    expectTypeOf<keyof IBranchRenderRecord>().toEqualTypeOf<
      "branchId" | "lane" | "laneY"
    >();
    for (const record of Object.values(result.branchRecords)) {
      expect(Object.keys(record).sort()).toEqual(["branchId", "lane", "laneY"]);
      expect(record.lane).toBe(result.branchLanes[record.branchId]);
      expect(record.laneY).toBe(laneToY(record.lane));
    }
    for (const node of Object.values(result.nodes)) {
      expect(result.branchRecords[node.branchId], node.id).toBeDefined();
    }
    for (const edge of result.edges) {
      expect(result.branchRecords[edge.ownerBranchId], edge.id).toBeDefined();
    }

    expect(result.archiveIcons).toHaveLength(1);
    expect(result.archiveIcons[0].branchIds).toEqual(["H"]);
    expect(result.archiveIcons[0].branchPointRevisionId).toBe("r2");
    expect(result.archiveIcons[0].anchorBranchId).toBe("main");

    const labels = computeLabelPlacements(
      result.nodes,
      result.branchLanes,
      branches,
      NODE_DISTANCE
    );
    const aLabel = labels.find((label) => label.leftNodeId === "a1");
    expect(aLabel?.branchId).toBe("A");
    expect(aLabel?.x).toBe((result.nodes.a1.x + result.nodes.a2.x) / 2);

    const inserted = buildGraphLayout(
      [...revisions, makeRevision("a4", "A", ["a3", ""])],
      [main, { ...featureA, latest: "a4" }, personal],
      null,
      undefined,
      undefined,
      hidden
    );
    const insertedLabels = computeLabelPlacements(
      inserted.nodes,
      inserted.branchLanes,
      branches,
      NODE_DISTANCE
    );
    const keptLabel = insertedLabels.find((label) => label.leftNodeId === "a1");
    expect(keptLabel?.branchId).toBe("A");
    expect(keptLabel?.x).toBe((inserted.nodes.a1.x + inserted.nodes.a2.x) / 2);
    expect(insertedLabels.some((label) => label.leftNodeId === "a3")).toBe(
      true
    );

    const proto = makeBranch({
      id: "__proto__",
      name: "__proto__",
      latest: "x3",
      stack: [{ branch: "main", revision: "r1" }],
      created: 4000,
    });
    const toString = makeBranch({
      id: "toString",
      name: "toString",
      latest: "t1",
      stack: [{ branch: "main", revision: "r1" }],
      created: 5000,
    });
    const hostile = buildGraphLayout(
      [
        makeRevision("r1", "main"),
        makeRevision("r2", "main", ["r1", ""]),
        makeRevision("x1", "__proto__", ["r1", ""]),
        makeRevision("x2", "__proto__", ["x1", ""]),
        makeRevision("x3", "__proto__", ["x2", ""]),
        makeRevision("t1", "toString", ["r1", ""]),
      ],
      [main, proto, toString],
      null
    );
    expect(Object.getPrototypeOf(hostile.branchRecords)).toBeNull();
    expect(hostile.branchLanes["__proto__"]).toBe(1);
    expect(hostile.branchLanes.toString).toBe(2);
    expect(hostile.nodes.x1.y).toBe(laneToY(1));
    expect(hostile.nodes["label:__proto__"]?.branchId).toBe("__proto__");
    expect(hostile.nodes["label:toString"]?.branchId).toBe("toString");
    expect(hostile.branchRecords["__proto__"].lane).toBe(1);
    expect(hostile.branchRecords["__proto__"].laneY).toBe(laneToY(1));
    const toStringKey: string = "toString";
    expect(hostile.branchRecords[toStringKey].lane).toBe(2);
    expect(hostile.branchRecords[toStringKey].laneY).toBe(laneToY(2));
    for (const id of ["x1", "x2", "x3", "label:__proto__"]) {
      expect(hostile.nodes[id].branchId).toBe("__proto__");
    }
    for (const id of ["t1", "label:toString"]) {
      expect(hostile.nodes[id].branchId).toBe("toString");
    }
    const hostileLabels = computeLabelPlacements(
      hostile.nodes,
      hostile.branchLanes,
      [main, proto, toString],
      NODE_DISTANCE
    );
    expect(
      hostileLabels.filter((label) => label.branchId === "__proto__").length
    ).toBeGreaterThan(0);
    expect(
      hostileLabels.filter((label) => label.branchId === "toString")
    ).toHaveLength(0);
  });
});

describe("graph utils layering", () => {
  it("no module under src/utils/graph imports a runtime value from src/components", () => {
    const graphDir = path.dirname(fileURLToPath(import.meta.url));
    const componentsDir = path.resolve(graphDir, "../../components");
    const collect = (dir: string): string[] =>
      fs.readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
        const full = path.join(dir, entry.name);
        if (entry.isDirectory()) return collect(full);
        return /\.tsx?$/.test(entry.name) && !/\.test\.tsx?$/.test(entry.name)
          ? [full]
          : [];
      });
    const importPattern = /^import\s+(?!type\b)[^;]*?from\s+["']([^"']+)["']/gm;
    const offenders = collect(graphDir).flatMap((file) => {
      const source = fs.readFileSync(file, "utf8");
      return [...source.matchAll(importPattern)]
        .map((match) => match[1])
        .filter((specifier) => specifier.startsWith("."))
        .filter((specifier) => {
          const resolved = path.resolve(path.dirname(file), specifier);
          return (
            resolved === componentsDir ||
            resolved.startsWith(componentsDir + path.sep)
          );
        })
        .map((specifier) => `${path.relative(graphDir, file)} -> ${specifier}`);
    });
    expect(offenders).toEqual([]);
  });
});

describe("branch whose first revision comes long after its fork, with reuseLanes", () => {
  const branches = [
    makeBranch({ id: "main", name: "main", created: 1000 }),
    makeBranch({
      id: "parent",
      name: "parent",
      created: 2000,
      stack: [{ branch: "main", revision: "m1" }],
    }),
    makeBranch({
      id: "child",
      name: "child",
      created: 3000,
      stack: [{ branch: "parent", revision: "p1" }],
    }),
    makeBranch({
      id: "later",
      name: "later",
      created: 4000,
      stack: [{ branch: "main", revision: "m9" }],
    }),
  ];
  const mainRevisions = [2, 3, 4, 5, 6, 7, 8, 9].map((n) =>
    makeRevision(`m${n}`, "main", [`m${n - 1}`, ""])
  );
  const revisions = [
    makeRevision("m1", "main"),
    makeRevision("p1", "parent", ["m1", ""]),
    ...mainRevisions,
    makeRevision("l1", "later", ["m9", ""]),
    makeRevision("c1", "child", ["p1", ""]),
  ];

  it("does not hold the parent's lane out to the child's first revision, where nothing is drawn on it", () => {
    const { branchLanes, nodes } = buildGraphLayout(
      revisions,
      branches,
      null,
      undefined,
      undefined,
      undefined,
      undefined,
      null,
      null,
      { reuseLanes: true }
    );

    expect(nodes.c1.x).toBeGreaterThan(nodes.l1.x);
    expect(branchLanes.later).toBe(branchLanes.parent);
    expect(branchLanes.child).toBeGreaterThan(
      branchLanes.parent ?? Number.POSITIVE_INFINITY
    );
  });
});

describe("personal branches with reuseLanes", () => {
  const user = { id: "user-1", name: "User" } as ICurrentUser;
  const main = makeBranch({ id: "main", name: "main", created: 1000 });
  const tracked = makeBranch({
    id: "tracked",
    name: "tracked",
    created: 2000,
    stack: [{ branch: "main", revision: "m1" }],
  });
  const filler = makeBranch({
    id: "filler",
    name: "filler",
    created: 3000,
    stack: [{ branch: "main", revision: "m2" }],
  });
  const ofTracked = makeBranch({
    id: "of-tracked",
    name: "of-tracked",
    created: 4000,
    category: BranchCategory.PERSONAL,
    stack: [{ branch: "tracked", revision: "t1" }],
  });
  const ofMain = makeBranch({
    id: "of-main",
    name: "of-main",
    created: 5000,
    category: BranchCategory.PERSONAL,
    stack: [{ branch: "main", revision: "m3" }],
  });
  const revisions = [
    makeRevision("m1", "main"),
    makeRevision("t1", "tracked", ["m1", ""]),
    makeRevision("m2", "main", ["m1", ""]),
    makeRevision("f1", "filler", ["m2", ""]),
    makeRevision("m3", "main", ["m2", ""]),
    makeRevision("t2", "tracked", ["t1", ""]),
    makeRevision("f2", "filler", ["f1", ""]),
    makeRevision("pt1", "of-tracked", ["t1", ""]),
    makeRevision("pm1", "of-main", ["m3", ""]),
  ];
  const lanesOf = (branches: IBranchListEntry[]) =>
    buildGraphLayout(
      revisions,
      branches,
      user,
      undefined,
      undefined,
      undefined,
      undefined,
      null,
      null,
      { reuseLanes: true }
    ).branchLanes;

  it("puts a personal branch on the lane right below the branch it tracks and moves the branches that were there down", () => {
    const without = lanesOf([main, tracked, filler]);
    const lanes = lanesOf([main, tracked, filler, ofTracked]);

    expect(without).toMatchObject({ main: 0, tracked: 1, filler: 2 });
    expect(lanes).toMatchObject({
      main: 0,
      tracked: 1,
      "of-tracked": 2,
      filler: 3,
    });
  });

  it("lets a personal branch share the lane below its tracked branch with a branch that ended well before it", () => {
    const early = makeBranch({
      id: "early",
      name: "early",
      created: 1500,
      stack: [{ branch: "main", revision: "m1" }],
    });
    const mains = [2, 3, 4, 5, 6, 7, 8, 9].map((n) =>
      makeRevision(`m${n}`, "main", [`m${n - 1}`, ""])
    );
    const { branchLanes, nodes } = buildGraphLayout(
      [
        makeRevision("m1", "main"),
        makeRevision("e1", "early", ["m1", ""]),
        ...mains,
        makeRevision("pm1", "of-main", ["m9", ""]),
      ],
      [main, early, { ...ofMain, stack: [{ branch: "main", revision: "m9" }] }],
      user,
      undefined,
      undefined,
      undefined,
      undefined,
      null,
      null,
      { reuseLanes: true }
    );

    expect(nodes.pm1.x).toBeGreaterThan(nodes.e1.x);
    expect(branchLanes).toMatchObject({ main: 0, early: 1, "of-main": 1 });
  });

  it("keeps a personal branch whose fork is not loaded on the lane below its tracked branch, from the left edge", () => {
    const early = makeBranch({
      id: "early",
      name: "early",
      created: 1500,
      stack: [{ branch: "main", revision: "m1" }],
    });
    const { branchLanes, edges } = buildGraphLayout(
      [
        makeRevision("m1", "main"),
        makeRevision("e1", "early", ["m1", ""]),
        makeRevision("m2", "main", ["m1", ""]),
        makeRevision("pm1", "of-main", ["m0-not-loaded", ""]),
      ],
      [
        main,
        early,
        { ...ofMain, stack: [{ branch: "main", revision: "m0-not-loaded" }] },
      ],
      user,
      undefined,
      undefined,
      undefined,
      undefined,
      null,
      null,
      { reuseLanes: true }
    );

    expect(branchLanes).toMatchObject({ main: 0, "of-main": 1, early: 2 });
    expect(
      edges.some(
        (e) => e.ownerBranchId === "of-main" && e.openEndX !== undefined
      )
    ).toBe(true);
  });

  it("gives the current user's personal branch the lane right below the tracked branch when another user's overlaps it and forked earlier", () => {
    const theirs = makeBranch({
      id: "theirs",
      name: "theirs",
      created: 4500,
      creator: "user-2",
      category: BranchCategory.PERSONAL,
      stack: [{ branch: "main", revision: "m1" }],
    });
    const lanes = buildGraphLayout(
      [
        makeRevision("m1", "main"),
        makeRevision("m2", "main", ["m1", ""]),
        makeRevision("m3", "main", ["m2", ""]),
        makeRevision("th1", "theirs", ["m1", ""]),
        makeRevision("pm1", "of-main", ["m3", ""]),
        makeRevision("th2", "theirs", ["th1", ""]),
      ],
      [main, theirs, ofMain],
      user,
      undefined,
      undefined,
      undefined,
      undefined,
      null,
      null,
      { reuseLanes: true }
    ).branchLanes;

    expect(lanes).toMatchObject({ main: 0, "of-main": 1, theirs: 2 });
  });

  it("puts the default branch's personal branch on the second lane, above every other branch", () => {
    const lanes = lanesOf([main, tracked, filler, ofTracked, ofMain]);

    expect(lanes).toMatchObject({
      main: 0,
      "of-main": 1,
      tracked: 2,
      "of-tracked": 3,
      filler: 4,
    });
  });
});
