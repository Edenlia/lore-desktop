// SPDX-FileCopyrightText: 2026 Epic Games, Inc.
// SPDX-License-Identifier: MIT

import { createSelector } from "@reduxjs/toolkit";

import { lastLoadedRepositorySelector } from "./lastLoadedRepositorySelector";
import { sanitizeBranchFilter } from "../slices/globalSlice";

import type { BranchFilter } from "../slices/globalSlice";
import type { RootState } from "../store";

const savedBranchFilter = (state: RootState): unknown =>
  state.global.branchFilter;

export const branchFilterSelector = createSelector(
  [savedBranchFilter],
  sanitizeBranchFilter
);

export const isRemoteBranchListingEnabledSelector = createSelector(
  [branchFilterSelector, lastLoadedRepositorySelector],
  (filter, repository) =>
    filter.remote && !!repository && !repository.isLocalOnly
);

// Local-only repos can't use Remote, and with Remote off Local is all there is
// to list: Local counts as on whenever Remote isn't in effect.
export const effectiveBranchFilterSelector = createSelector(
  [branchFilterSelector, isRemoteBranchListingEnabledSelector],
  (filter, remoteEnabled): BranchFilter => ({
    local: filter.local || !remoteEnabled,
    remote: remoteEnabled,
    archived: filter.archived,
    remoteScope: filter.remoteScope,
  })
);
