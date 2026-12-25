// SPDX-FileCopyrightText: 2026 Epic Games, Inc.
// SPDX-License-Identifier: MIT

// @vitest-environment jsdom

import { LoreFileAction, LoreNodeType } from "@lore-vcs/sdk/types/enums";
import { configureStore } from "@reduxjs/toolkit";
import { loreLoadRepository } from "@renderer/state/actions/loreLoadRepository";
import branchesReducer from "@renderer/state/slices/branchesSlice";
import filesTreeReducer, {
  setDirectoryListings,
} from "@renderer/state/slices/filesTreeSlice";
import repositoriesReducer from "@renderer/state/slices/repositoriesSlice";
import revisionsReducer from "@renderer/state/slices/revisionsSlice";
import submitFlowReducer from "@renderer/state/slices/submitFlowSlice";
import i18n from "@renderer/utils/i18n";
import { fireEvent, render, screen } from "@testing-library/react";
import { act } from "react";
import { Provider } from "react-redux";
import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

import type { UnknownAction } from "@reduxjs/toolkit";
import type { SliceRepository } from "@renderer/state/slices/repositoriesSlice";
import type { FsNode } from "@shared/fs";

const capturedTree: Array<Record<string, unknown>> = [];

vi.mock("../../../FilesTree", () => ({
  FilesTree: (props: Record<string, unknown>) => {
    capturedTree.push(props);
    return null;
  },
}));

vi.mock("../../FilesTreeContextMenuConnected", () => ({
  FilesTreeContextMenuConnected: () => null,
}));

const { SubmitFlowFilesTreeConnected, __resetSubmitFlowLoadGuardForTests } =
  await import("../SubmitFlowFilesTreeConnected");

const REPO_PATH = "/repos/view-guard";
const REPO_ID = "repo-view-guard";
const REV = "rev-1";

const makeStatus = (path: string, action: LoreFileAction, type: LoreNodeType) =>
  ({
    path,
    size: 0,
    action,
    type,
    flagStaged: 0,
    flagMerged: 0,
    flagConflict: 0,
    flagConflictUnresolved: 0,
    flagConflictAutomerged: 0,
    flagConflictMine: 0,
    flagConflictTheirs: 0,
    flagDirty: 1,
    fromPath: "",
  }) as unknown as SliceRepository["statusFiles"][number];

let recorded: UnknownAction[] = [];

const makeStore = () =>
  configureStore({
    reducer: {
      repositories: repositoriesReducer,
      revisions: revisionsReducer,
      filesTree: filesTreeReducer,
      submitFlow: submitFlowReducer,
      branches: branchesReducer,
      router: () => ({ location: { pathname: "/" } }),
    },
    middleware: (getDefault) =>
      getDefault({ serializableCheck: false, immutableCheck: false }).concat(
        () => (next) => (action) => {
          recorded.push(action as UnknownAction);
          return next(action);
        }
      ),
  });

const collectPaths = (nodes: FsNode[]): string[] =>
  nodes.flatMap((n) => [
    n.relativePath,
    ...(n.children ? collectPaths(n.children) : []),
  ]);

describe("SubmitFlowFilesTreeConnected view-emptied deleted directory guard", () => {
  beforeAll(async () => {
    await i18n.init();
  });

  beforeEach(() => {
    capturedTree.length = 0;
    recorded = [];
    __resetSubmitFlowLoadGuardForTests();
  });

  it("omits view-emptied deleted directories from the submit tree and Stage all", async () => {
    const store = makeStore();
    act(() => {
      store.dispatch(
        loreLoadRepository.fulfilled(
          {
            id: REPO_ID,
            repositoryPath: REPO_PATH,
            repositoryName: "view-guard",
            statusRevision: {
              repository: REPO_ID,
              branch: "b1",
              branchName: "main",
              revision: REV,
              revisionNumber: 1,
              revisionLocal: REV,
              revisionLocalNumber: 1,
            },
            statusFiles: [
              makeStatus(
                "Included/app.ts",
                LoreFileAction.MODIFY,
                LoreNodeType.FILE
              ),
              makeStatus(
                "ExcludedDir",
                LoreFileAction.DELETE,
                LoreNodeType.DIRECTORY
              ),
            ],
            ignoredPaths: [],
            outOfViewPaths: [],
            activeViewRules: ["**", "!/Included"],
            orgName: null,
            serverUrl: null,
          } as unknown as SliceRepository,
          "req",
          { path: REPO_PATH }
        )
      );
      store.dispatch(
        setDirectoryListings({
          hashId: REV,
          listings: [
            {
              path: "/",
              nodes: [
                {
                  name: "Included",
                  relativePath: "Included",
                  fullPath: `${REPO_PATH}/Included`,
                  type: "directory",
                },
              ],
            },
            {
              path: "/Included",
              nodes: [
                {
                  name: "app.ts",
                  relativePath: "Included/app.ts",
                  fullPath: `${REPO_PATH}/Included/app.ts`,
                  type: "file",
                },
              ],
            },
          ],
        })
      );
    });

    render(
      <Provider store={store}>
        <SubmitFlowFilesTreeConnected />
      </Provider>
    );
    await act(async () => {});

    const treeNodes = capturedTree[capturedTree.length - 1]?.tree as FsNode[];
    expect(collectPaths(treeNodes)).toEqual(["Included", "Included/app.ts"]);

    fireEvent.click(
      screen.getByRole("button", { name: i18n.t("submit.stage.all") })
    );

    const bulk = recorded.find(
      (a) => a.type === "submitFlow/setOptimisticStagingBulk"
    ) as { payload: { entries: Record<string, boolean> } } | undefined;
    expect(bulk?.payload.entries).toEqual({ "Included/app.ts": true });
  });
});
