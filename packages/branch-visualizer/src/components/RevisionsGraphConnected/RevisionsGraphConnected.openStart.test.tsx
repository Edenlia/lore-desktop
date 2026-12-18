// SPDX-FileCopyrightText: 2026 Epic Games, Inc.
// SPDX-License-Identifier: MIT

import { LoreBranchLocation } from "@lore-vcs/sdk/types/enums";
import { configureStore } from "@reduxjs/toolkit";
import { act, render, waitFor } from "@testing-library/react";
import { Provider } from "react-redux";
import { beforeAll, describe, expect, it, vi } from "vitest";

import { RevisionsGraphConnected } from "./RevisionsGraphConnected";
import { loreBranchListEntry } from "../../state/slices/branchesSlice";
import { loreRevisionHistoryBatch } from "../../state/slices/revisionsSlice";
import { rootReducer } from "../../state/store";
import { createBranchStateController } from "../../utils/graph/branchStateController";
import { GraphLayoutProviderConnected } from "../GraphLayoutProviderConnected/GraphLayoutProviderConnected";
import { BranchStateControllerContext } from "../GraphViewport/BranchStateControllerContext";

import type { IRevisionMetadata } from "../../state/actions/revisionHistory";
import type {
  LoreBranchListEntryEventData,
  LoreRevisionHistoryEntryEventData,
} from "@lore-vcs/sdk/types/events";

const ZERO_REVISION_ID = "0".repeat(64);

const makeRevisionEntry = (
  revision: string,
  branch: string,
  parent: string,
  timestamp: number
) => ({
  event: {
    revision,
    revisionNumber: timestamp,
    parent: [parent, ZERO_REVISION_ID],
  } as unknown as LoreRevisionHistoryEntryEventData,
  metadata: {
    branch,
    timestamp,
    "committed-by": "user-1",
  } as IRevisionMetadata,
  location: LoreBranchLocation.REMOTE,
});

const makeBranchEntry = (
  id: string,
  name: string,
  created: number,
  stack: { branch: string; revision: string }[]
) =>
  ({
    id,
    name,
    category: "",
    latest: "",
    stack,
    creator: "user-1",
    created,
    isCurrent: false,
    location: LoreBranchLocation.REMOTE,
    archived: false,
  }) as unknown as LoreBranchListEntryEventData;

const makeStore = ({ forkLoaded }: { forkLoaded: boolean }) => {
  const store = configureStore({ reducer: rootReducer });
  store.dispatch(
    loreBranchListEntry(makeBranchEntry("main-id", "main", 1000, []))
  );
  store.dispatch(
    loreBranchListEntry(
      makeBranchEntry("open-id", "open", 2000, [
        { branch: "main-id", revision: "rF" },
      ])
    )
  );
  store.dispatch(
    loreRevisionHistoryBatch({
      entries: [
        makeRevisionEntry("r1", "main-id", ZERO_REVISION_ID, 1),
        ...(forkLoaded ? [makeRevisionEntry("rF", "main-id", "r1", 2)] : []),
        makeRevisionEntry("o1", "open-id", "rF", 3),
        makeRevisionEntry("r2", "main-id", forkLoaded ? "rF" : "r1", 4),
        makeRevisionEntry("o2", "open-id", "o1", 5),
      ],
    })
  );
  return store;
};

const renderGraph = (store: ReturnType<typeof makeStore>) =>
  render(
    <Provider store={store}>
      <BranchStateControllerContext.Provider
        value={createBranchStateController()}
      >
        <GraphLayoutProviderConnected reuseLanes>
          <svg>
            <RevisionsGraphConnected
              viewportDimensions={{ width: 800, height: 600 }}
              viewport={{ x: 400, y: 300, scale: 1 }}
              fitNodesInViewport={vi.fn()}
              setGraphBounds={vi.fn()}
              onMenuTrigger={() => null}
              onMenuStateChange={vi.fn()}
            />
          </svg>
        </GraphLayoutProviderConnected>
      </BranchStateControllerContext.Provider>
    </Provider>
  );

const openStartLines = (container: HTMLElement, branchId: string) =>
  container.querySelectorAll(
    `g[data-branch-id="${branchId}"] path.edge[data-open-start]`
  );

describe("RevisionsGraphConnected open start", () => {
  beforeAll(() => {
    Object.defineProperty(SVGElement.prototype, "getComputedTextLength", {
      value: () => 40,
      configurable: true,
    });
  });

  it("draws an open-ended line in the branch's edge group while its fork revision is not loaded", () => {
    const { container } = renderGraph(makeStore({ forkLoaded: false }));

    expect(openStartLines(container, "open-id")).toHaveLength(1);
    expect(openStartLines(container, "main-id")).toHaveLength(0);
  });

  it("draws no open-ended line once the fork revision is in the store", () => {
    const { container } = renderGraph(makeStore({ forkLoaded: true }));

    expect(
      container.querySelectorAll("path.edge[data-open-start]")
    ).toHaveLength(0);
    expect(
      container.querySelectorAll('g[data-branch-id="open-id"] path.edge').length
    ).toBeGreaterThan(0);
  });

  it("replaces a drawn open-ended line with the label and its connector when the fork revision arrives", async () => {
    const store = makeStore({ forkLoaded: false });
    const { container } = renderGraph(store);
    const branchEdges = () =>
      container.querySelectorAll('g[data-branch-id="open-id"] path.edge');
    const branchLabels = () =>
      container.querySelectorAll('g[data-branch-id="open-id"] .label');

    expect(openStartLines(container, "open-id")).toHaveLength(1);
    expect(branchLabels()).toHaveLength(0);
    const edgesBefore = branchEdges().length;

    act(() => {
      store.dispatch(
        loreRevisionHistoryBatch({
          entries: [makeRevisionEntry("rF", "main-id", "r1", 2)],
        })
      );
    });

    await waitFor(() =>
      expect(openStartLines(container, "open-id")).toHaveLength(0)
    );
    expect(branchLabels().length).toBeGreaterThan(0);
    expect(branchEdges()).toHaveLength(edgesBefore + 1);
  });
});
