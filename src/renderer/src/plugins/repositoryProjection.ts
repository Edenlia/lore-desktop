// SPDX-FileCopyrightText: 2026 Epic Games, Inc.
// SPDX-License-Identifier: MIT

// Branch projection helper. Maps an upstream LoreBranchListEntryEventData
// to the SDK's Branch shape: reprojects `location` from the numeric enum to
// a string, recomputes `isCurrent`, and filters sentinel stack entries.

import type { Branch, BranchLocation } from "@lore-vcs/desktop-plugins-sdk";
import type { LoreBranchListEntryEventData } from "@lore-vcs/sdk/types/events";

// Sentinel: lore emits all-zeros branch ids for root-of-tree stack entries.
const ZERO_BRANCH_RE = /^0+$/;

export function mapBranch(
  entry: LoreBranchListEntryEventData & { source?: unknown },
  location: BranchLocation,
  isCurrent: boolean
): Branch {
  const { source: _source, ...rest } = entry;
  const rawStack = Array.isArray(rest.stack) ? rest.stack : [];
  const stack = rawStack.filter(
    (s) => s.branch.length > 0 && !ZERO_BRANCH_RE.test(s.branch)
  );
  return { ...rest, location, isCurrent, stack };
}
