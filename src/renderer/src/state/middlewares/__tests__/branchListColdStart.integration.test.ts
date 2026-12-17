// SPDX-FileCopyrightText: 2026 Epic Games, Inc.
// SPDX-License-Identifier: MIT

// Real reducers, selectors and middleware — only the lore call is mocked. The
// unit tests mock the selectors and the repositories slice, so only this catches
// the two halves of the cold start failing to meet: a refresh that never fires,
// or a current branch resolved against the stale list.
//
// @vitest-environment jsdom

import { configureStore } from "@reduxjs/toolkit";
import globalReducer, {
  initialState as globalInitialState,
} from "@renderer/state/slices/globalSlice";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { loreBranchList } from "../../actions/loreBranchList";
import { loreLoadRepository } from "../../actions/loreLoadRepository";
import { lastLoadedRepositorySelectedBranchSelector } from "../../selectors/lastLoadedRepositorySelectedBranchSelector";
import branchesReducer, {
  initialState as branchesInitialState,
} from "../../slices/branchesSlice";
import repositoriesReducer, {
  getRepositoryEntryKey,
  initialState as repositoriesInitialState,
} from "../../slices/repositoriesSlice";
import { branchListMiddleware } from "../branchListMiddleware";

import type * as LoreBranchListModule from "../../actions/loreBranchList";
import type * as LoreBranchListArchivedModule from "../../actions/loreBranchListArchived";
import type { SliceRepository } from "../../slices/repositoriesSlice";
import type { RootState } from "../../store";

// Stub the dispatch but keep the thunk's .pending/.fulfilled statics: the real
// branches slice matches on them, so a bare vi.fn() would break store creation.
vi.mock("../../actions/loreBranchList", async (importOriginal) => {
  const actual = await importOriginal<typeof LoreBranchListModule>();
  return {
    ...actual,
    loreBranchList: Object.assign(
      vi.fn((arg) => ({ type: "lore/branchList/mock", arg })),
      actual.loreBranchList
    ),
  };
});

vi.mock("../../actions/loreBranchListArchived", async (importOriginal) => {
  const actual = await importOriginal<typeof LoreBranchListArchivedModule>();
  return {
    loreBranchListArchived: Object.assign(
      vi.fn((arg) => ({ type: "lore/branchListArchived/mock", arg })),
      actual.loreBranchListArchived
    ),
  };
});

const REPO_ID = "repo-1";
const REPO_PATH = "/repo";
const REPO_KEY = getRepositoryEntryKey({
  repositoryPath: REPO_PATH,
} as SliceRepository);

// The branch the app was on when it was last closed.
const PREVIOUS_BRANCH = { id: "main-id", name: "main", isCurrent: true };
// Created + switched to via the CLI while the app was closed, so it is absent
// from everything that was persisted.
const CLI_BRANCH = { id: "mytest3-id", name: "mytest3" };

function makeStore() {
  return configureStore({
    reducer: {
      global: globalReducer,
      repositories: repositoriesReducer,
      branches: branchesReducer,
    },
    preloadedState: {
      global: {
        ...globalInitialState,
        branchFilter: { local: true, remote: true, archived: false },
      },
      repositories: {
        ...repositoriesInitialState,
        list: {
          [REPO_KEY]: {
            id: REPO_ID,
            repositoryPath: REPO_PATH,
            repositoryName: "repo",
            statusRevision: {
              branch: PREVIOUS_BRANCH.id,
              branchName: PREVIOUS_BRANCH.name,
            },
            statusFiles: [],
            ignoredPaths: [],
            outOfViewPaths: [],
          },
        },
        lastLoadedRepositoryHash: REPO_KEY,
      },
      branches: {
        ...branchesInitialState,
        list: {
          [REPO_ID]: {
            local: { [PREVIOUS_BRANCH.id]: PREVIOUS_BRANCH },
            remote: {},
            isListingBranches: false,
            hasCompletedBranchList: true,
            lastFetchedBranchesIds: {
              local: [PREVIOUS_BRANCH.id],
              remote: [],
            },
          },
        },
        selectedBranchId: PREVIOUS_BRANCH.id,
        defaultBranchName: "main",
      },
    } as unknown as RootState,
    middleware: (getDefaultMiddleware) =>
      getDefaultMiddleware({ serializableCheck: false }).concat(
        branchListMiddleware
      ),
  });
}

// What startup dispatches once lore has read the repository.
function loadRepositoryFulfilled() {
  return loreLoadRepository.fulfilled(
    {
      id: REPO_ID,
      repositoryPath: REPO_PATH,
      repositoryName: "repo",
      statusRevision: {
        repository: REPO_ID,
        branch: CLI_BRANCH.id,
        branchName: CLI_BRANCH.name,
      },
      statusFiles: [],
      ignoredPaths: [],
      outOfViewPaths: [],
    } as unknown as SliceRepository,
    "req-cold-start",
    { path: REPO_PATH, statusArgs: { staged: true, checkDirty: true } }
  );
}

beforeEach(() => {
  vi.clearAllMocks();
});

describe("branch list cold start (wired)", () => {
  it("reconciles the rehydrated list against lore on the first load", () => {
    const store = makeStore();

    store.dispatch(loadRepositoryFulfilled());

    expect(loreBranchList).toHaveBeenCalledWith({
      repositoryId: REPO_ID,
      path: REPO_PATH,
      force: true,
      background: true,
      location: "local",
      operation: expect.any(String),
    });
    expect(loreBranchList).toHaveBeenCalledWith({
      repositoryId: REPO_ID,
      path: REPO_PATH,
      force: false,
      location: "remote",
      remoteScope: "mine",
      operation: expect.any(String),
      showDeferredProgress: true,
    });
  });

  it("names the branch lore reports, not the one the rehydrated list flags", () => {
    const store = makeStore();

    // Before the load, the stale list is all there is.
    expect(
      lastLoadedRepositorySelectedBranchSelector(store.getState())?.name
    ).toBe(PREVIOUS_BRANCH.name);

    store.dispatch(loadRepositoryFulfilled());

    // Resolved from the status revision alone — the refresh has not landed yet,
    // so the list still holds only the previous session's branch.
    expect(
      lastLoadedRepositorySelectedBranchSelector(store.getState())?.name
    ).toBe(CLI_BRANCH.name);
  });

  it("refreshes once per session, not on every subsequent load", () => {
    const store = makeStore();

    store.dispatch(loadRepositoryFulfilled());
    vi.mocked(loreBranchList).mockClear();
    store.dispatch(loadRepositoryFulfilled());

    expect(loreBranchList).not.toHaveBeenCalled();
  });
});
