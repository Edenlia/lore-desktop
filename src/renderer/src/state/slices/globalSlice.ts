// SPDX-FileCopyrightText: 2026 Epic Games, Inc.
// SPDX-License-Identifier: MIT

import { createSlice, type PayloadAction } from "@reduxjs/toolkit";

export type RemoteBranchScope = "mine" | "all";

export interface BranchFilter {
  local: boolean;
  remote: boolean;
  archived: boolean;
  // Listing every remote branch is slow on large repositories, so by default
  // only the signed-in user's are listed.
  remoteScope: RemoteBranchScope;
}

const DEFAULT_BRANCH_FILTER: BranchFilter = {
  local: true,
  remote: false,
  archived: false,
  remoteScope: "mine",
};

// Saved state is user-editable, so a malformed filter falls back field by
// field, and an all-off one to the default.
export function sanitizeBranchFilter(saved: unknown): BranchFilter {
  if (!saved || typeof saved !== "object") return DEFAULT_BRANCH_FILTER;
  const raw = saved as Record<string, unknown>;
  const pick = (key: "local" | "remote" | "archived") =>
    typeof raw[key] === "boolean"
      ? (raw[key] as boolean)
      : DEFAULT_BRANCH_FILTER[key];
  const filter = {
    local: pick("local"),
    remote: pick("remote"),
    archived: pick("archived"),
    remoteScope:
      raw.remoteScope === "all" || raw.remoteScope === "mine"
        ? raw.remoteScope
        : DEFAULT_BRANCH_FILTER.remoteScope,
  };
  return filter.local || filter.remote || filter.archived
    ? filter
    : DEFAULT_BRANCH_FILTER;
}

export interface IInitialStateType {
  storeInitialized: boolean;
  settings: Record<string, unknown>;
  migrationVersion: number;
  lastUsedRepositoryLocation: string | null;
  // Org/Personal are auth-only concepts, hidden by default so the public build
  // shows a flat All + Favorites sidebar. An internal plugin flips this on to
  // restore those sections for authed remotes.
  showOrgAndPersonalSections: boolean;
  // Stored once for the app. Optional so state saved before it existed
  // still type-checks; readers fall back to DEFAULT_BRANCH_FILTER.
  branchFilter?: BranchFilter;
}

export const initialState: IInitialStateType = {
  storeInitialized: false,
  settings: {},
  migrationVersion: 0,
  lastUsedRepositoryLocation: null,
  showOrgAndPersonalSections: false,
  branchFilter: DEFAULT_BRANCH_FILTER,
};

const globalSlice = createSlice({
  name: "globalSlice",
  initialState,
  reducers: {
    initStore(state) {
      state.storeInitialized = true;
    },
    setMigrationVersion(state, action: PayloadAction<number>) {
      state.migrationVersion = action.payload;
    },
    setLastUsedRepositoryLocation(state, action: PayloadAction<string>) {
      state.lastUsedRepositoryLocation = action.payload;
    },
    setShowOrgAndPersonalSections(state, action: PayloadAction<boolean>) {
      state.showOrgAndPersonalSections = action.payload;
    },
    setBranchFilter(state, action: PayloadAction<Partial<BranchFilter>>) {
      const next = {
        ...sanitizeBranchFilter(state.branchFilter),
        ...action.payload,
      };
      // Turning Remote off falls back to Local, so "Hide remote" never leaves nothing on.
      if (action.payload.remote === false && !next.local) next.local = true;
      // An empty list is never a useful view, so one location must stay on.
      if (!next.local && !next.remote && !next.archived) return;
      state.branchFilter = next;
    },
  },
});

export const {
  initStore,
  setMigrationVersion,
  setLastUsedRepositoryLocation,
  setShowOrgAndPersonalSections,
  setBranchFilter,
} = globalSlice.actions;
export default globalSlice.reducer;
