// SPDX-FileCopyrightText: 2026 Epic Games, Inc.
// SPDX-License-Identifier: MIT

import { LoreBranchLocation } from "@lore-vcs/sdk/types/enums";

import type {
  LoreBranchListEntryEventData,
  LoreRevisionGraphBranchEventData,
} from "@lore-vcs/sdk/types/events";

// Only remote records are listed this way, so none is the checked-out branch.
export function revisionGraphBranchToListEntry(
  data: LoreRevisionGraphBranchEventData
): LoreBranchListEntryEventData {
  return {
    location: LoreBranchLocation.REMOTE,
    id: data.branch,
    name: data.name,
    category: data.category,
    latest: data.latest,
    stack: data.stack,
    creator: data.creator,
    created: data.created,
    isCurrent: false,
    archived: data.archived,
  };
}
