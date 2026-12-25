// SPDX-FileCopyrightText: 2026 Epic Games, Inc.
// SPDX-License-Identifier: MIT

// @vitest-environment jsdom

import { configureStore } from "@reduxjs/toolkit";
import { loreLoadRepository } from "@renderer/state/actions/loreLoadRepository";
import branchesReducer from "@renderer/state/slices/branchesSlice";
import filesTreeReducer from "@renderer/state/slices/filesTreeSlice";
import repositoriesReducer from "@renderer/state/slices/repositoriesSlice";
import revisionsReducer from "@renderer/state/slices/revisionsSlice";
import submitFlowReducer, {
  setConflictResolution,
  setOptimisticStaging,
} from "@renderer/state/slices/submitFlowSlice";
import i18n from "@renderer/utils/i18n";
import { ConflictResolutionSide } from "@shared/conflicts";
import { fireEvent, render, screen } from "@testing-library/react";
import { act } from "react";
import { Provider } from "react-redux";
import { beforeEach, describe, expect, it, vi } from "vitest";

import type { UnknownAction } from "@reduxjs/toolkit";
import type { SliceRepository } from "@renderer/state/slices/repositoriesSlice";

const captured: Array<Record<string, unknown>> = [];

vi.mock("../../../FilesTree", () => ({
  FilesTree: (props: Record<string, unknown>) => {
    captured.push(props);
    return null;
  },
}));

vi.mock("../../FilesTreeContextMenuConnected", () => ({
  FilesTreeContextMenuConnected: () => null,
}));

const { SubmitFlowFilesTreeConnected, __resetSubmitFlowLoadGuardForTests } =
  await import("../SubmitFlowFilesTreeConnected");

const REPO_PATH = "/repos/submit-identity";
const REPO_ID = "repo-submit-identity";

const makeFile = (path: string, flagStaged = 0) =>
  ({
    path,
    size: 1,
    action: 2,
    type: 1,
    flagStaged,
    flagMerged: 0,
    flagConflict: 0,
    flagConflictUnresolved: 0,
    flagConflictAutomerged: 0,
    flagConflictMine: 0,
    flagConflictTheirs: 0,
    flagDirty: 1,
    fromPath: "",
  }) as unknown as SliceRepository["statusFiles"][number];

const statusRead = (statusFiles: SliceRepository["statusFiles"]) =>
  loreLoadRepository.fulfilled(
    {
      id: REPO_ID,
      repositoryPath: REPO_PATH,
      repositoryName: "submit-identity",
      statusRevision: {
        repository: REPO_ID,
        branch: "b1",
        branchName: "main",
        revision: "rev-1",
        revisionNumber: 1,
        revisionLocal: "rev-1",
        revisionLocalNumber: 1,
      },
      statusFiles,
      ignoredPaths: [],
      orgName: null,
      serverUrl: null,
    } as unknown as SliceRepository,
    "req",
    { path: REPO_PATH }
  );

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
      getDefault({ serializableCheck: false, immutableCheck: false }),
  });

// The component suspends on the staged-directory load, and the guard re-arms
// whenever the listings it guards are absent — which every fresh store is. Flush
// the load before asserting, or nothing has rendered yet.
async function mountLoaded(store: ReturnType<typeof makeStore>) {
  const view = render(
    <Provider store={store}>
      <SubmitFlowFilesTreeConnected />
    </Provider>
  );
  await act(async () => {});
  return view;
}

describe("SubmitFlowFilesTreeConnected callback identity", () => {
  beforeEach(() => {
    __resetSubmitFlowLoadGuardForTests();
    captured.length = 0;

    // The component suspends on a staged-directory load that reads through the
    // preload bridge, which jsdom has no equivalent for. Unstubbed it rejects,
    // and the component then never renders.
    (window as unknown as { api: unknown }).api = {
      getRepositoryFs: vi.fn(async (_depth: number, path: string) => {
        const names = path.endsWith("src")
          ? ["src/a.ts", "src/b.ts", "src/c.ts", "src/conflict.ts"]
          : ["src"];
        return {
          entries: names.map((relativePath) => ({
            name: relativePath.split("/").pop(),
            relativePath,
            fullPath: REPO_PATH + "/" + relativePath,
            type: relativePath === "src" ? "directory" : "file",
          })),
          totalCount: names.length,
        };
      }),
    };
  });

  it("does not re-render at all on a byte-identical status read", async () => {
    const store = makeStore();
    act(() => {
      store.dispatch(statusRead([makeFile("src/a.ts")]));
    });
    await mountLoaded(store);

    const rendersBefore = captured.length;

    act(() => {
      store.dispatch(statusRead([makeFile("src/a.ts")]));
    });

    expect(captured.length).toBe(rendersBefore);
  });

  it("keeps every row callback stable when the file list changes", async () => {
    const store = makeStore();
    act(() => {
      store.dispatch(statusRead([makeFile("src/a.ts")]));
    });
    await mountLoaded(store);

    const first = captured[captured.length - 1];
    const rendersBefore = captured.length;

    act(() => {
      store.dispatch(statusRead([makeFile("src/a.ts"), makeFile("src/c.ts")]));
    });

    expect(captured.length).toBeGreaterThan(rendersBefore);
    const last = captured[captured.length - 1];

    expect(last.onFileClick).toBe(first.onFileClick);
    expect(last.changeActions).toBeDefined();
  });

  it("keeps preview stable across a staging toggle", async () => {
    const store = makeStore();
    act(() => {
      store.dispatch(statusRead([makeFile("src/a.ts"), makeFile("src/b.ts")]));
    });
    await mountLoaded(store);

    const first = captured[captured.length - 1];
    const rendersBefore = captured.length;

    // What a checkbox click does. immer gives optimisticStaging[repoId] a new
    // identity, which must not reach the row callbacks the comparator compares.
    act(() => {
      store.dispatch(
        setOptimisticStaging({
          repositoryId: REPO_ID,
          filePath: "src/a.ts",
          isStaged: true,
        })
      );
    });

    expect(captured.length).toBeGreaterThan(rendersBefore);
    expect(captured[captured.length - 1].onFileClick).toBe(first.onFileClick);
  });

  it("keeps preview stable even when the file set itself changes", async () => {
    const store = makeStore();
    act(() => {
      store.dispatch(statusRead([makeFile("src/a.ts")]));
    });
    await mountLoaded(store);

    const first = captured[captured.length - 1];
    const rendersBefore = captured.length;

    act(() => {
      store.dispatch(
        statusRead([makeFile("src/a.ts"), makeFile("src/b.ts", 1)])
      );
    });

    expect(captured.length).toBeGreaterThan(rendersBefore);

    expect(captured[captured.length - 1].onFileClick).toBe(first.onFileClick);
  });

  it("deselect-all keeps resolved conflict paths staged", async () => {
    const recorded: UnknownAction[] = [];
    const store = configureStore({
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

    const conflictFile = (path: string) =>
      ({
        path,
        size: 1,
        action: 2,
        type: 1,
        flagStaged: 1,
        flagMerged: 0,
        flagConflict: 1,
        flagConflictUnresolved: 1,
        flagConflictAutomerged: 0,
        flagConflictMine: 0,
        flagConflictTheirs: 0,
        flagDirty: 1,
        fromPath: "",
      }) as unknown as SliceRepository["statusFiles"][number];

    act(() => {
      store.dispatch(
        statusRead([makeFile("src/a.ts", 1), conflictFile("src/conflict.ts")])
      );
      // Mark the conflict as resolved in-memory
      store.dispatch(
        setConflictResolution({
          repositoryId: REPO_ID,
          filePath: "src/conflict.ts",
          resolution: ConflictResolutionSide.OURS,
        })
      );
    });

    await mountLoaded(store);

    recorded.length = 0;

    fireEvent.click(
      screen.getByRole("button", { name: i18n.t("submit.unstage.all") })
    );

    const bulkActions = recorded.filter(
      (a) => a.type === "submitFlow/setOptimisticStagingBulk"
    );

    // Should have dispatched a bulk action
    expect(bulkActions).toHaveLength(1);
    const entries = (
      bulkActions[0] as UnknownAction & {
        payload: { entries: Record<string, boolean> };
      }
    ).payload.entries;

    // The resolved conflict path must NOT be in the deselect entries
    expect(entries).not.toHaveProperty("src/conflict.ts");
    // The normal file should be deselected
    expect(entries["src/a.ts"]).toBe(false);
  });
});
