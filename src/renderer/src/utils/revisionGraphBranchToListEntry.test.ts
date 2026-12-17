// SPDX-FileCopyrightText: 2026 Epic Games, Inc.
// SPDX-License-Identifier: MIT

import { LoreBranchLocation } from "@lore-vcs/sdk/types/enums";
import { describe, expect, it } from "vitest";

import { revisionGraphBranchToListEntry } from "./revisionGraphBranchToListEntry";

import type { LoreRevisionGraphBranchEventData } from "@lore-vcs/sdk/types/events";

const graphBranch = (
  overrides: Partial<LoreRevisionGraphBranchEventData> = {}
): LoreRevisionGraphBranchEventData => ({
  id: 7,
  location: LoreBranchLocation.REMOTE,
  branch: "branch-id",
  name: "feature/x",
  category: "feature",
  latest: "tip",
  stack: [{ branch: "main-id", revision: "base" }] as never,
  creator: "user-1",
  created: 1_700_000_000_000,
  protect: true,
  archived: false,
  divergent: false,
  ...overrides,
});

describe("revisionGraphBranchToListEntry", () => {
  it("[mine-scope] maps a remote graph branch to a branch-list entry", () => {
    const data = graphBranch();
    expect(revisionGraphBranchToListEntry(data)).toEqual({
      location: LoreBranchLocation.REMOTE,
      id: "branch-id",
      name: "feature/x",
      category: "feature",
      latest: "tip",
      stack: data.stack,
      creator: "user-1",
      created: 1_700_000_000_000,
      isCurrent: false,
      archived: false,
    });
  });

  it("[mine-scope] keeps the archived flag and reports remote whatever the event says", () => {
    const entry = revisionGraphBranchToListEntry(
      graphBranch({ archived: true, location: LoreBranchLocation.LOCAL })
    );
    expect(entry.archived).toBe(true);
    expect(entry.location).toBe(LoreBranchLocation.REMOTE);
  });
});
