// SPDX-FileCopyrightText: 2026 Epic Games, Inc.
// SPDX-License-Identifier: MIT

export type BranchListLocation = "local" | "remote";

// Rollback switch: false restores the single unscoped listing, which streams
// both locations on SDKs older than build 2755.
export const BRANCH_LIST_SPLIT_ENABLED = true;

export function branchListGlobalArgs(location: BranchListLocation): {
  local: boolean;
  remote: boolean;
} {
  return { local: location === "local", remote: location === "remote" };
}

export function branchListQueueKey(
  location: BranchListLocation,
  repositoryId: string
): string {
  return `branchList:${location}:${repositoryId}`;
}

// A remote listing fulfils with this when it could not run yet, so it is not
// counted as settled.
export const REMOTE_LISTING_DEFERRED = "deferred";
