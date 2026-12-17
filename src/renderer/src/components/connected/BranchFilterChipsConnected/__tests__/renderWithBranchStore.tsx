// SPDX-FileCopyrightText: 2026 Epic Games, Inc.
// SPDX-License-Identifier: MIT

import { LoreBranchLocation } from "@lore-vcs/sdk/types/enums";
import { configureStore } from "@reduxjs/toolkit";
import { loreLoadRepository } from "@renderer/state/actions/loreLoadRepository";
import archivedBranchesReducer from "@renderer/state/slices/archivedBranchesSlice";
import branchesReducer, {
  initialState as branchesInitialState,
} from "@renderer/state/slices/branchesSlice";
import globalReducer, {
  initialState as globalInitialState,
} from "@renderer/state/slices/globalSlice";
import repositoriesReducer from "@renderer/state/slices/repositoriesSlice";
import usersReducer from "@renderer/state/slices/usersSlice";
import i18n from "@renderer/utils/i18n";
import { render } from "@testing-library/react";
import { act } from "react";
import { I18nextProvider } from "react-i18next";
import { Provider } from "react-redux";
import { vi } from "vitest";

import type { LoreBranchListEntryEventData } from "@lore-vcs/sdk/types/events";
import type { BranchListStatus } from "@renderer/state/slices/branchesSlice";
import type { BranchFilter } from "@renderer/state/slices/globalSlice";
import type { SliceRepository } from "@renderer/state/slices/repositoriesSlice";
import type { ReactElement } from "react";

let repoCounter = 0;

export const testBranch = (
  id: string,
  name: string,
  location: LoreBranchLocation = LoreBranchLocation.LOCAL
): LoreBranchListEntryEventData =>
  ({
    id,
    name,
    location,
    category: "feature",
    latest: "rev-1",
    stack: [],
    creator: "user-hash",
    created: 1728900000000,
    isCurrent: false,
  }) as unknown as LoreBranchListEntryEventData;

const idleStatus: BranchListStatus = {
  listing: false,
  completedOnce: true,
  error: null,
  listedAt: 1,
};

interface IRenderOptions {
  filter?: BranchFilter;
  isLocalOnly?: boolean;
  remoteStatus?: Partial<BranchListStatus>;
  // Defaults to true while remoteStatus.listing is set.
  remoteStream?: boolean;
  remote?: Record<string, LoreBranchListEntryEventData>;
  // Defaults to two local branches; pass `{}` to start with an empty list.
  local?: Record<string, LoreBranchListEntryEventData>;
}

export const renderWithBranchStore = (
  ui: ReactElement,
  {
    filter = {
      local: true,
      remote: false,
      archived: false,
      remoteScope: "mine",
    },
    isLocalOnly = false,
    remoteStatus,
    remoteStream = !!remoteStatus?.listing,
    remote = {},
    local = {
      "branch-main": testBranch("branch-main", "main"),
      "branch-dev": testBranch("branch-dev", "dev"),
    },
  }: IRenderOptions = {}
) => {
  repoCounter += 1;
  const repositoryId = `repo-filter-${repoCounter}`;
  const repositoryPath = `/repos/filter-${repoCounter}`;

  window.api = {
    loreInvoke: vi.fn(() => new Promise(() => {})),
    onLoreEvent: vi.fn(() => () => {}),
    onLoreInvokeEnd: vi.fn(() => () => {}),
    loreCancel: vi.fn(),
  } as unknown as typeof window.api;

  const store = configureStore({
    reducer: {
      global: globalReducer,
      repositories: repositoriesReducer,
      branches: branchesReducer,
      archivedBranches: archivedBranchesReducer,
      users: usersReducer,
      router: () => ({ location: { pathname: "/" } }),
    },
    preloadedState: {
      global: { ...globalInitialState, branchFilter: filter },
      branches: {
        ...branchesInitialState,
        list: {
          [repositoryId]: {
            local,
            remote,
            isListingBranches: false,
            hasCompletedBranchList: true,
            activeBranchListCommandIds: remoteStream
              ? { remote: "cmd-remote" }
              : undefined,
            listStatus: {
              local: idleStatus,
              remote: { ...idleStatus, ...remoteStatus },
            },
          },
        },
      },
    },
    middleware: (getDefaultMiddleware) =>
      getDefaultMiddleware({
        serializableCheck: false,
        immutableCheck: false,
      }),
  });

  act(() => {
    store.dispatch(
      loreLoadRepository.fulfilled(
        {
          id: repositoryId,
          repositoryPath,
          repositoryName: "filter",
          isLocalOnly,
          statusRevision: {
            repository: repositoryId,
            branch: "branch-main",
            branchName: "main",
          },
          statusFiles: [],
          ignoredPaths: [],
        } as unknown as SliceRepository,
        "req",
        { path: repositoryPath }
      )
    );
  });

  const utils = render(
    <I18nextProvider i18n={i18n}>
      <Provider store={store}>{ui}</Provider>
    </I18nextProvider>
  );

  return { store, repositoryId, repositoryPath, ...utils };
};
