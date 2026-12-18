// SPDX-FileCopyrightText: 2026 Epic Games, Inc.
// SPDX-License-Identifier: MIT

import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";

import { LoreBranchLocation } from "@lore-vcs/sdk/types/enums";
import { describe, expect, it } from "vitest";

import { selectBranches } from "../../../state/selectors/selectBranches";
import { selectRevealedArchivedBranchIds } from "../../../state/selectors/selectRevealedArchivedBranchIds";
import { selectRevisions } from "../../../state/selectors/selectRevisions";
import { selectCurrentUser } from "../../../state/selectors/selectUsers";
import { GraphNodeType } from "../../../types/types";
import { findEffectiveSyncedBranchId } from "../../findEffectiveSyncedBranchId";
import { labelKey } from "../appearance/appearanceCache";
import { cullCompactGraph } from "../compactCull";
import { BASE_SCALE, DEFAULT_LABEL_INTERVAL } from "../constants";
import { cullBoundsForViewport } from "../cullBounds";
import { buildGraphLayout } from "../graphLayout";
import { GraphLayoutEngine } from "../graphLayoutEngine";
import { GraphLayoutSession } from "../graphLayoutSession";
import {
  branchHeadOf,
  createGraphView,
  labelsFor,
  lookupNode,
  materializeGraphView,
  newestNode,
  newestNodeOfBranch,
} from "../graphView";
import {
  generateSyntheticHistory,
  streamingSteps,
} from "./graphLayoutEquivalence.fixture";
import {
  referenceBranchHead,
  referenceComputeGraphBounds,
  referenceComputeLabelPlacements,
  referenceCullGraph,
  referenceGroupNodesByDay,
  referenceLoadedRevisionXBounds,
  referencePositions,
  referenceTargetNodeForFocus,
} from "./graphLayoutEquivalence.reference";

import type { IStreamingStep } from "./graphLayoutEquivalence.fixture";
import type { IBranchListEntry } from "../../../state/selectors/selectBranches";
import type { ICurrentUser } from "../../../state/selectors/selectUsers";
import type { IRevisionData } from "../../../state/slices/revisionsSlice";
import type { RootState } from "../../../state/store";
import type { IViewportDimensions } from "../../../types/types";
import type { IViewportState } from "../../hooks/useViewport";
import type { ILayoutBuildMessage } from "../graphLayoutEngine";
import type { IGraphView } from "../graphView";
import type { LoreBranchListEntryEventData } from "@lore-vcs/sdk/types/events";

type TOldLayout = ReturnType<typeof buildGraphLayout>;

interface ILayoutInput {
  revisions: IRevisionData[];
  branches: IBranchListEntry[];
  currentUser: ICurrentUser | null;
  edgeOnlyRevisions?: Record<string, IRevisionData>;
  archivedBranches?: Record<string, LoreBranchListEntryEventData>;
  revealedArchivedBranchIds: string[];
  syncedBranchId: string | null;
  currentRevisionId: string | null;
  reuseLanes: boolean;
  anchorNodeId?: string;
}

const coloursFor = (branches: IBranchListEntry[]) => {
  const result: Record<
    string,
    { branch: IBranchListEntry; color: `#${string}` }
  > = Object.create(null);
  for (const branch of branches) result[branch.id] = { branch, color: "#000" };
  return result;
};

// What the old RevisionsGraphConnected rendered for one viewport.
const renderOld = (
  layout: TOldLayout,
  viewport: IViewportState,
  dimensions: IViewportDimensions
) => {
  const labelInterval = dimensions.width
    ? dimensions.width / BASE_SCALE
    : DEFAULT_LABEL_INTERVAL;
  const labels = referenceComputeLabelPlacements(
    layout.nodes,
    layout.branchLanes,
    layout.branches,
    labelInterval
  );
  const culled = referenceCullGraph({
    bounds: cullBoundsForViewport(viewport, dimensions),
    layout,
    labels,
    icons: layout.archiveIcons,
    branchesWithColorById: coloursFor(layout.branches),
  });
  return { culled, labels };
};

const renderNew = (
  view: IGraphView,
  viewport: IViewportState,
  dimensions: IViewportDimensions
) => {
  const labelInterval = dimensions.width
    ? dimensions.width / BASE_SCALE
    : DEFAULT_LABEL_INTERVAL;
  const labels = labelsFor(view, labelInterval);
  const result = cullCompactGraph({
    bounds: cullBoundsForViewport(viewport, dimensions),
    view,
    labels,
    branchesWithColorById: coloursFor(view.branches),
  });
  return { ...result, labels };
};

const centredOn = (
  x: number,
  y: number,
  scale: number,
  dimensions: IViewportDimensions
): IViewportState => ({
  x: dimensions.width / 2 - x * scale,
  y: dimensions.height / 2 - y * scale,
  scale,
});

const OPEN_LINE_VIEWPORT = "open-ended line left of its revision";

const viewportsFor = (layout: TOldLayout) => {
  const wide = { width: 1600, height: 900 };
  const narrow = { width: 1000, height: 700 };
  const bounds = referenceComputeGraphBounds(layout.nodes) ?? {
    minX: 0,
    maxX: 0,
    minY: 0,
    maxY: 0,
  };
  const midX = (bounds.minX + bounds.maxX) / 2;
  const midY = (bounds.minY + bounds.maxY) / 2;
  const tip = referenceTargetNodeForFocus(layout.nodes, undefined) ?? {
    x: 0,
    y: 0,
  };
  const fit = centredOn(tip.x, tip.y, BASE_SCALE, wide);
  const cases: [string, IViewportState, IViewportDimensions][] = [
    ["initial fit", fit, wide],
    [
      "newest edge zoomed in",
      centredOn(bounds.maxX, tip.y, BASE_SCALE * 1.5, wide),
      wide,
    ],
    ["middle zoomed in", centredOn(midX, midY, BASE_SCALE * 1.5, wide), wide],
    [
      "far-off region",
      centredOn(bounds.minX + 40, bounds.maxY, BASE_SCALE, wide),
      wide,
    ],
    ["minimum zoom", centredOn(midX, midY, BASE_SCALE * 0.1, wide), wide],
    ["pan across grid steps", { ...fit, x: fit.x + 437, y: fit.y - 263 }, wide],
    ["resize to a narrower label interval", fit, narrow],
    ["unmeasured container", fit, { width: 0, height: 0 }],
  ];
  const openEdge = layout.edges.find((edge) => edge.openEndX !== undefined);
  if (openEdge?.openEndX !== undefined) {
    cases.push([
      OPEN_LINE_VIEWPORT,
      centredOn(
        openEdge.openEndX + 30,
        layout.nodes[openEdge.from].y,
        50,
        wide
      ),
      wide,
    ]);
  }
  return cases;
};

const expectSameRender = (
  layout: TOldLayout,
  view: IGraphView,
  revisionById: Record<string, IRevisionData>
) => {
  const edgeById: Record<string, TOldLayout["edges"][number]> =
    Object.create(null);
  for (const edge of layout.edges) edgeById[edge.id] = edge;
  for (const [name, viewport, dimensions] of viewportsFor(layout)) {
    const old = renderOld(layout, viewport, dimensions);
    const next = renderNew(view, viewport, dimensions);
    expect(next.culled, name).toEqual(old.culled);
    if (name === OPEN_LINE_VIEWPORT) {
      const openEdge = layout.edges.find((edge) => edge.openEndX !== undefined);
      const shown = Object.values(next.culled.byBranch);
      expect(shown.flatMap(({ edgeIds }) => edgeIds)).toContain(openEdge?.id);
      expect(shown.flatMap(({ nodeIds }) => nodeIds)).toEqual([]);
    }

    const oldLabels: Record<string, unknown> = {};
    for (const label of old.labels) oldLabels[labelKey(label)] = label;
    const newLabels: Record<string, unknown> = {};
    for (const label of next.labels) newLabels[labelKey(label)] = label;

    for (const branchId of old.culled.order) {
      const branch = old.culled.byBranch[branchId];
      for (const nodeId of branch.nodeIds) {
        const node = next.nodes[nodeId];
        expect(node, `${name} node ${nodeId}`).toStrictEqual(
          layout.nodes[nodeId]
        );
        if (node.type === GraphNodeType.REVISION) {
          expect(node.revision).toBe(revisionById[nodeId]);
        }
      }
      for (const edgeId of branch.edgeIds) {
        const oldEdge = edgeById[edgeId];
        const newEdge = next.edgesById[edgeId];
        expect(newEdge, `${name} edge ${edgeId}`).toStrictEqual(oldEdge);
        expect("isMergeEdge" in newEdge).toBe("isMergeEdge" in oldEdge);
        expect("chain" in newEdge).toBe("chain" in oldEdge);
        for (const end of [oldEdge.from, oldEdge.to]) {
          const { x, y } = layout.nodes[end];
          expect(next.nodes[end]).toMatchObject({ x, y });
        }
      }
      for (const key of branch.labelKeys) {
        expect(newLabels[key], `${name} label ${key}`).toStrictEqual(
          oldLabels[key]
        );
      }
      for (const index of branch.iconIndices) {
        expect(view.archiveIcons[index]).toStrictEqual(
          layout.archiveIcons[index]
        );
      }
    }
  }
};

const expectSameSummary = (
  layout: TOldLayout,
  view: IGraphView,
  revisionById: Record<string, IRevisionData>
) => {
  // The compact form rebuilds edge ids as `${from}-${to}`; the layout never
  // emits another shape (exceptions would still round-trip via edgeExtras).
  for (const edge of layout.edges) {
    expect(edge.id).toBe(`${edge.from}-${edge.to}`);
  }
  const whole = materializeGraphView(view);
  expect(whole.nodes).toStrictEqual(layout.nodes);
  expect(Object.keys(whole.nodes)).toEqual(Object.keys(layout.nodes));
  expect(whole.edges).toStrictEqual(
    layout.edges.filter(
      (edge) => layout.nodes[edge.from] && layout.nodes[edge.to]
    )
  );
  for (const node of Object.values(whole.nodes)) {
    if (node.type === GraphNodeType.REVISION) {
      expect(node.revision).toBe(revisionById[node.id]);
    }
  }
  expect(view.branches).toStrictEqual(layout.branches);
  expect({ ...view.branchLanes }).toEqual({ ...layout.branchLanes });
  expect({ ...view.branchRecords }).toEqual({ ...layout.branchRecords });
  expect(view.branchOrder).toEqual(layout.branchOrder);
  expect(view.archiveIcons).toStrictEqual(layout.archiveIcons);
  expect(view.summary.graphBounds).toEqual(
    referenceComputeGraphBounds(layout.nodes)
  );
  expect(view.summary.revisionXBounds).toEqual(
    referenceLoadedRevisionXBounds(layout.nodes)
  );
  expect(view.summary.days).toEqual(referenceGroupNodesByDay(layout.nodes));

  expect(newestNode(view) ?? null).toStrictEqual(
    referenceTargetNodeForFocus(layout.nodes, undefined)
  );
  // The frozen helpers scan every node per call; a spread sample of branches
  // keeps the test fast.
  const sampleStep = Math.max(1, Math.floor(layout.branches.length / 120));
  for (const branch of layout.branches.filter(
    (_b, i) => i % sampleStep === 0
  )) {
    expect(newestNodeOfBranch(view, branch.id) ?? null).toStrictEqual(
      referenceTargetNodeForFocus(layout.nodes, branch)
    );
    expect(branchHeadOf(view, branch.id)).toStrictEqual(
      referenceBranchHead(layout.nodes, branch.id)
    );
  }
  // Focus can name any revision, on- or off-screen, plus ids with no node.
  for (const nodeId of Object.keys(layout.nodes)) {
    expect(lookupNode(view, nodeId)).toBe(whole.nodes[nodeId]);
  }
  for (const missing of ["no-such-revision", "toString", "__proto__"]) {
    expect(lookupNode(view, missing)).toBeUndefined();
  }
};

const cloneAcross = <T>(value: T, transfer: ArrayBuffer[] = []): T =>
  structuredClone(value, { transfer });

// Drives the new path as production does: deltas through a session, the
// engine behind a structured-clone boundary, the result transferred back.
const createNewPath = () => {
  const session = new GraphLayoutSession();
  const engine = new GraphLayoutEngine();
  let applied: IGraphView | null = null;
  let nextId = 0;
  const build = (input: ILayoutInput, labelInterval: number) => {
    const { message, table } = session.message(
      "worker",
      "source",
      input,
      {
        currentUser: input.currentUser,
        revealedArchivedBranchIds: input.revealedArchivedBranchIds,
        syncedBranchId: input.syncedBranchId,
        currentRevisionId: input.currentRevisionId,
        reuseLanes: input.reuseLanes,
        anchorNodeId: input.anchorNodeId,
        labelInterval,
      },
      applied ? { version: applied.version } : { inline: {} }
    );
    const { response, transfer } = engine.build(
      cloneAcross({ ...message, id: nextId++ } as ILayoutBuildMessage)
    );
    const received = cloneAcross(response, transfer);
    if (received.type !== "layout") throw new Error(received.type);
    applied = createGraphView(
      received.compact,
      received.summary,
      input.branches,
      table,
      received.version,
      "worker"
    );
    engine.markApplied(applied.version);
    return { view: applied, message };
  };
  return { build, engine };
};

const buildOld = (
  input: ILayoutInput,
  previousPositions: Record<string, number>
) =>
  buildGraphLayout(
    input.revisions,
    input.branches,
    input.currentUser,
    input.edgeOnlyRevisions,
    previousPositions,
    input.archivedBranches,
    input.revealedArchivedBranchIds,
    input.syncedBranchId,
    input.currentRevisionId,
    { reuseLanes: input.reuseLanes, anchorNodeId: input.anchorNodeId }
  );

const revisionIndex = (input: ILayoutInput) => {
  const index: Record<string, IRevisionData> = Object.create(null);
  for (const revision of input.revisions) index[revision.revision] = revision;
  return index;
};

const inputFor = (step: IStreamingStep, reuseLanes: boolean): ILayoutInput => ({
  ...step,
  currentUser: null,
  syncedBranchId: "main-id",
  currentRevisionId:
    step.revisions[step.revisions.length - 1]?.revision ?? null,
  reuseLanes,
});

describe("compact layout equivalence", () => {
  const history = generateSyntheticHistory({
    branchCount: 2000,
    revisionsPerBranch: 6,
    seed: 7,
  });
  const steps = streamingSteps(history, 4);

  it.each([false, true])(
    "renders what the object layout rendered at every streaming step and viewport (reuseLanes %s)",
    (reuseLanes) => {
      const newPath = createNewPath();
      let previousOld: Record<string, number> = {};
      const seen = {
        chain: false,
        merge: false,
        icons: false,
        anchor: false,
        openStart: false,
      };
      steps.forEach((step, index) => {
        const input = inputFor(step, reuseLanes);
        const old = buildOld(input, previousOld);
        previousOld = referencePositions(old.nodes);
        // Alternate the build's interval so both the worker's labels and the
        // main-thread recompute are compared.
        const { view } = newPath.build(
          input,
          index % 2 ? 1600 / BASE_SCALE : DEFAULT_LABEL_INTERVAL
        );
        const revisionById = revisionIndex(input);
        expectSameSummary(old, view, revisionById);
        expectSameRender(old, view, revisionById);
        seen.chain ||= old.edges.some((edge) => edge.chain);
        seen.merge ||= old.edges.some((edge) => edge.isMergeEdge);
        seen.icons ||= old.archiveIcons.length > 0;
        seen.anchor ||= !!input.anchorNodeId;
        seen.openStart ||= old.edges.some(
          (edge) => edge.openEndX !== undefined
        );
      });
      expect(seen).toEqual({
        chain: true,
        merge: true,
        icons: true,
        anchor: true,
        openStart: reuseLanes,
      });
      expect(history.branches.length).toBeGreaterThan(1500);
    },
    120_000
  );

  it("keeps the incremental worker state equal to a rebuild from scratch after every step, including removals", () => {
    const newPath = createNewPath();
    let previous: IGraphView | null = null;
    let sawRelease = false;
    for (const step of steps) {
      const input = inputFor(step, true);
      const positions = previous
        ? Object.fromEntries(
            Object.entries(materializeGraphView(previous).nodes).map(
              ([id, node]) => [id, node.x]
            )
          )
        : {};
      const { view, message } = newPath.build(input, DEFAULT_LABEL_INTERVAL);
      sawRelease ||= message.revisions.releases.length > 0;
      expect(message.revisions.upserts.length).toBeLessThan(
        input.revisions.length + 1
      );

      const fresh = new GraphLayoutEngine();
      const session = new GraphLayoutSession();
      const { message: reset, table } = session.message(
        "fresh",
        "source",
        input,
        {
          currentUser: null,
          revealedArchivedBranchIds: input.revealedArchivedBranchIds,
          syncedBranchId: input.syncedBranchId,
          currentRevisionId: input.currentRevisionId,
          reuseLanes: true,
          anchorNodeId: input.anchorNodeId,
          labelInterval: DEFAULT_LABEL_INTERVAL,
        },
        { inline: positions }
      );
      const rebuilt = fresh.build({ ...reset, id: 0 }).response;
      if (rebuilt.type !== "layout") throw new Error(rebuilt.type);
      const rebuiltView = createGraphView(
        rebuilt.compact,
        rebuilt.summary,
        input.branches,
        table,
        rebuilt.version,
        "thread"
      );
      expect(materializeGraphView(view)).toStrictEqual(
        materializeGraphView(rebuiltView)
      );
      // Values only: the incremental summary crossed a structured clone,
      // which drops null prototypes.
      expect(view.summary).toEqual(rebuiltView.summary);
      previous = view;
    }
    expect(sawRelease).toBe(true);
  }, 120_000);
});

const ZERO = "0".repeat(64);

const smallRevision = (
  revision: string,
  branch: string,
  timestamp: number,
  parents: [string, string],
  extra: Partial<IRevisionData["metadata"]> = {}
): IRevisionData => ({
  revision,
  revisionNumber: Number(revision),
  parent: parents,
  metadata: {
    timestamp,
    message: `Change ${revision}`,
    branch,
    "merged-by": "",
    "created-by": "someone",
    "committed-by": "someone",
    "reviewed-by": "",
    "change-request": "",
    "status-checks": "",
    ...extra,
  },
});

const smallBranch = (
  id: string,
  category: string,
  created: number | undefined,
  stack: { branch: string; revision: string }[],
  latest: string
): IBranchListEntry => {
  const entry = {
    id,
    name: `name-${id}`,
    displayName: `name-${id}`,
    location: LoreBranchLocation.REMOTE,
    category,
    latest,
    stack,
    creator: "someone",
    created,
    isCurrent: id === "1",
    archived: false,
  };
  if (created === undefined) delete entry.created;
  return entry as IBranchListEntry;
};

// Integer-like ids enumerate before string keys in a record, so node order
// is not insertion order; optional fields are absent, not undefined.
const smallHistorySteps = (): IStreamingStep[] => {
  const day = 24 * 60 * 60 * 1000;
  const t = 1_700_000_000_000;
  const r1 = smallRevision("1", "1", t, [ZERO, ZERO]);
  const r2 = smallRevision("2", "1", t + day, ["1", ZERO]);
  const r5 = smallRevision("5", "f", t + 2 * day, ["2", ZERO], {
    "restored-from": "1",
  });
  const r10 = smallRevision("10", "1", t + 3 * day, ["2", "5"]);
  const hidden = smallRevision("7", "9", t + 1.5 * day, ["2", ZERO]);
  const r11 = smallRevision("11", "g", t + 4 * day, ["7", ZERO]);
  const r12 = smallRevision("12", "f", t + 4.5 * day, ["5", ZERO]);
  const main = smallBranch("1", "default", t, [], "10");
  const feature = smallBranch(
    "f",
    "feature",
    undefined,
    [{ branch: "1", revision: "2" }],
    "12"
  );
  const viaArchived = smallBranch(
    "g",
    "feature",
    t + 3.5 * day,
    [{ branch: "9", revision: "7" }],
    "11"
  );
  const archived: Record<string, LoreBranchListEntryEventData> =
    Object.create(null);
  archived["9"] = {
    ...smallBranch(
      "9",
      "feature",
      t + day,
      [{ branch: "1", revision: "2" }],
      "7"
    ),
    archived: true,
  };
  const edgeOnly: Record<string, IRevisionData> = Object.create(null);
  edgeOnly["7"] = hidden;
  return [
    {
      revisions: [r1, r2, r5, r10],
      branches: [main, feature],
      edgeOnlyRevisions: edgeOnly,
      archivedBranches: archived,
      revealedArchivedBranchIds: [],
    },
    {
      revisions: [r1, r2, r5, r10, r11, r12],
      branches: [main, feature, viaArchived],
      edgeOnlyRevisions: edgeOnly,
      archivedBranches: archived,
      revealedArchivedBranchIds: [],
    },
  ];
};

describe("compact layout equivalence on integer-like ids and absent fields", () => {
  it.each([false, true])(
    "renders what the object layout rendered (reuseLanes %s)",
    (reuseLanes) => {
      const newPath = createNewPath();
      let previousOld: Record<string, number> = {};
      const edges: TOldLayout["edges"] = [];
      let sawIntegerLikeOrder = false;
      smallHistorySteps().forEach((step, index) => {
        const input = inputFor(step, reuseLanes);
        const old = buildOld(input, previousOld);
        previousOld = referencePositions(old.nodes);
        const { view } = newPath.build(
          input,
          index % 2 ? 1600 / BASE_SCALE : DEFAULT_LABEL_INTERVAL
        );
        const revisionById = revisionIndex(input);
        expectSameSummary(old, view, revisionById);
        expectSameRender(old, view, revisionById);
        edges.push(...old.edges);
        const keys = Object.keys(old.nodes);
        // Numeric, not insertion or string order.
        sawIntegerLikeOrder ||=
          keys.includes("10") && keys.indexOf("2") < keys.indexOf("10");
      });
      expect(sawIntegerLikeOrder).toBe(true);
      expect(edges.some((edge) => "chain" in edge)).toBe(true);
      expect(edges.some((edge) => !("chain" in edge))).toBe(true);
      expect(edges.some((edge) => "isMergeEdge" in edge)).toBe(true);
      expect(edges.some((edge) => !("isMergeEdge" in edge))).toBe(true);
    }
  );
});

// Opt-in: BRANCH_VISUALIZER_REPLAY_DUMPS names a directory of debug dumps
// (never committed: they hold real repository data).
const dumpDirectory = process.env.BRANCH_VISUALIZER_REPLAY_DUMPS;

describe.skipIf(!dumpDirectory)(
  "compact layout equivalence on debug dumps",
  () => {
    const files = dumpDirectory
      ? readdirSync(dumpDirectory).filter((file) => file.endsWith(".json"))
      : [];

    it.each(files)(
      "%s renders identically",
      (file) => {
        const dump = JSON.parse(
          readFileSync(join(dumpDirectory as string, file), "utf8")
        ) as {
          redux: RootState;
          viewport?: IViewportState & IViewportDimensions;
          props?: { reuseLanes?: boolean };
        };
        const state = dump.redux;
        const branches = selectBranches(state);
        const { archivedBranches } = state.branchesSlice;
        const input: ILayoutInput = {
          revisions: selectRevisions(state),
          branches,
          currentUser: selectCurrentUser(state),
          edgeOnlyRevisions: state.revisionsSlice.parentResolutionRevisions,
          archivedBranches,
          revealedArchivedBranchIds: selectRevealedArchivedBranchIds(state),
          syncedBranchId: findEffectiveSyncedBranchId(
            state.branchesSlice.currentBranchId,
            (id) => branches.find((b) => b.id === id) ?? archivedBranches[id]
          ),
          currentRevisionId: state.revisionsSlice.currentRevision,
          reuseLanes: dump.props?.reuseLanes ?? false,
        };
        const old = buildOld(input, {});
        const { view } = createNewPath().build(input, DEFAULT_LABEL_INTERVAL);
        const revisionById = revisionIndex(input);
        expectSameSummary(old, view, revisionById);
        expectSameRender(old, view, revisionById);
        if (dump.viewport) {
          const { width, height, ...viewport } = dump.viewport;
          const dimensions = { width, height };
          const oldRender = renderOld(old, viewport, dimensions);
          expect(renderNew(view, viewport, dimensions).culled).toEqual(
            oldRender.culled
          );
        }
      },
      600_000
    );
  }
);
