// SPDX-FileCopyrightText: 2026 Epic Games, Inc.
// SPDX-License-Identifier: MIT

// @vitest-environment jsdom

import { configureStore } from "@reduxjs/toolkit";
import { loreLoadRepository } from "@renderer/state/actions/loreLoadRepository";
import { loreRevisionCommit } from "@renderer/state/actions/loreRevisionCommit";
import branchesReducer from "@renderer/state/slices/branchesSlice";
import filesTreeReducer from "@renderer/state/slices/filesTreeSlice";
import repositoriesReducer from "@renderer/state/slices/repositoriesSlice";
import revisionsReducer from "@renderer/state/slices/revisionsSlice";
import submitFlowReducer from "@renderer/state/slices/submitFlowSlice";
import i18n from "@renderer/utils/i18n";
import { fireEvent, render, screen, within } from "@testing-library/react";
import { act } from "react";
import { Provider } from "react-redux";
import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

import type { UnknownAction } from "@reduxjs/toolkit";
import type { SliceRepository } from "@renderer/state/slices/repositoriesSlice";

vi.mock("virtua", () => ({
  Virtualizer: ({
    data,
    children,
  }: {
    data: ArrayLike<unknown>;
    children: (item: unknown, i: number) => React.ReactElement;
  }) => <>{Array.from(data, children)}</>,
}));
vi.mock("../../../plugins/OverridableSlot", () => ({
  OverridableSlot: ({ children }: { children: React.ReactNode }) => (
    <>{children}</>
  ),
}));

const { SubmitFlowFilesTreeConnected, __resetSubmitFlowLoadGuardForTests } =
  await import("../SubmitFlowFilesTreeConnected");

const REPO_PATH = "/repos/commit-lock";
const REPO_ID = "repo-commit-lock";
const COMMIT_ARGS = {
  repositoryPath: REPO_PATH,
  message: "msg",
  repositoryId: REPO_ID,
};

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
      repositoryName: "commit-lock",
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

async function mountLoaded() {
  const store = makeStore();
  act(() => {
    store.dispatch(statusRead([makeFile("src/a.ts"), makeFile("src/b.ts")]));
  });
  render(
    <Provider store={store}>
      <SubmitFlowFilesTreeConnected />
    </Provider>
  );
  await act(async () => {});
  return store;
}

const upper = () =>
  within(screen.getByRole("region", { name: i18n.t("submit.groups.changes") }));
const lower = () =>
  within(screen.getByRole("region", { name: i18n.t("submit.groups.pending") }));
const row = (name: string) => upper().getByRole("treeitem", { name });
const stage = () =>
  upper().getByRole("button", { name: i18n.t("submit.stage.all") });
const moves = () =>
  recorded.filter((a) => a.type === "submitFlow/setOptimisticStagingBulk");

describe("Changes staging panes", () => {
  beforeAll(() => {
    if (!globalThis.ResizeObserver) {
      globalThis.ResizeObserver = class {
        observe = vi.fn();
        unobserve = vi.fn();
        disconnect = vi.fn();
      } as unknown as typeof ResizeObserver;
    }
  });
  beforeEach(() => {
    __resetSubmitFlowLoadGuardForTests();
    recorded = [];
    localStorage.clear();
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

  it("replaces checkboxes with a single bulk action and supports moving back", async () => {
    const store = await mountLoaded();
    expect(screen.queryByRole("checkbox")).toBeNull();
    fireEvent.click(row("a.ts"));
    fireEvent.click(row("b.ts"), { ctrlKey: true });
    expect(moves()).toHaveLength(0);
    fireEvent.click(
      upper().getByRole("button", { name: i18n.t("submit.groups.add") })
    );
    expect(moves()).toHaveLength(1);
    expect(store.getState().submitFlow.optimisticStaging[REPO_ID]).toEqual({
      "src/a.ts": true,
      "src/b.ts": true,
    });
    fireEvent.doubleClick(lower().getByRole("treeitem", { name: "a.ts" }));
    expect(row("a.ts")).toBeTruthy();
    expect(
      store.getState().submitFlow.optimisticStaging[REPO_ID]["src/a.ts"]
    ).toBe(false);
  });

  it("prevents row and bulk moves while committing, then restores them", async () => {
    const store = await mountLoaded();
    act(() => {
      store.dispatch(loreRevisionCommit.pending("commit", COMMIT_ARGS));
    });
    expect(stage()).toHaveProperty("disabled", true);
    expect(stage().parentElement?.title).toBe(
      i18n.t("submit.stage.commitInProgress")
    );
    expect(row("a.ts").draggable).toBe(false);
    fireEvent.doubleClick(row("a.ts"));
    fireEvent.click(stage());
    expect(moves()).toHaveLength(0);
    act(() => {
      store.dispatch(
        loreRevisionCommit.rejected(new Error("failed"), "commit", COMMIT_ARGS)
      );
    });
    expect(stage()).toHaveProperty("disabled", false);
    fireEvent.doubleClick(row("src"));
    expect(moves()).toHaveLength(1);
    expect(store.getState().submitFlow.optimisticStaging[REPO_ID]).toEqual({
      "src/a.ts": true,
      "src/b.ts": true,
    });
  });
  it("locks membership even for stage all and unlocks explicitly", async () => {
    await mountLoaded();
    fireEvent.click(row("a.ts"));
    fireEvent.click(
      upper().getByRole("button", { name: i18n.t("submit.locks.lock") })
    );
    fireEvent.click(stage());
    expect(row("a.ts")).toBeTruthy();
    expect(lower().getByRole("treeitem", { name: "b.ts" })).toBeTruthy();
    fireEvent.click(row("a.ts"));
    fireEvent.click(
      upper().getByRole("button", { name: i18n.t("submit.locks.unlock") })
    );
    fireEvent.doubleClick(row("a.ts"));
    expect(lower().getByRole("treeitem", { name: "a.ts" })).toBeTruthy();
  });
  it("moves a Shift selection by drag and ignores external drops", async () => {
    await mountLoaded();
    const dest = screen.getByRole("region", {
      name: i18n.t("submit.groups.pending"),
    });
    fireEvent.drop(dest);
    expect(moves()).toHaveLength(0);
    fireEvent.click(row("a.ts"));
    fireEvent.click(row("b.ts"), { shiftKey: true });
    const item = row("b.ts");
    const capture = vi.fn();
    Object.defineProperty(item, "setPointerCapture", {
      value: capture,
      configurable: true,
    });
    const previous = Object.getOwnPropertyDescriptor(
      document,
      "elementFromPoint"
    );
    Object.defineProperty(document, "elementFromPoint", {
      value: () => dest,
      configurable: true,
    });
    const pointer = (type: string, y: number) => {
      const event = new MouseEvent(type, {
        bubbles: true,
        clientY: y,
        button: 0,
      });
      Object.defineProperty(event, "pointerId", { value: 4 });
      fireEvent(item, event);
    };
    try {
      pointer("pointerdown", 10);
      expect(capture).toHaveBeenCalledWith(4);
      pointer("pointermove", 160);
      pointer("pointercancel", 165);
      pointer("pointerup", 166);
      expect(moves()).toHaveLength(0);
      pointer("pointerdown", 10);
      pointer("pointerup", 160);
    } finally {
      if (previous)
        Object.defineProperty(document, "elementFromPoint", previous);
      else Reflect.deleteProperty(document, "elementFromPoint");
    }
    expect(moves()).toHaveLength(1);
    expect(lower().getByRole("treeitem", { name: "a.ts" })).toBeTruthy();
    expect(lower().getByRole("treeitem", { name: "b.ts" })).toBeTruthy();
  });
});
