// SPDX-FileCopyrightText: 2026 Epic Games, Inc.
// SPDX-License-Identifier: MIT

// Unit tests for the `mapBranch` projection helper.

import { LoreBranchLocation } from "@lore-vcs/sdk/types/enums";
import { describe, expect, it } from "vitest";

import { mapBranch } from "../repositoryProjection";

import type { LoreBranchListEntryEventData } from "@lore-vcs/sdk/types/events";

function makeBranchEntry(
  overrides: Partial<LoreBranchListEntryEventData> = {}
): LoreBranchListEntryEventData {
  return {
    id: overrides.id ?? "b1",
    name: overrides.name ?? "branch",
    location: overrides.location ?? LoreBranchLocation.LOCAL,
    ...overrides,
  } as unknown as LoreBranchListEntryEventData;
}

describe("mapBranch", () => {
  it("filters stack entries whose branch is the zero-padded placeholder", () => {
    const entry = makeBranchEntry({
      id: "b1",
      stack: [
        { branch: "real-parent", revision: "rev-1" },
        { branch: "0".repeat(64), revision: "0".repeat(64) },
        { branch: "00", revision: "abc" },
      ],
    } as Partial<LoreBranchListEntryEventData>);
    const branch = mapBranch(entry, "local", false);
    expect(branch.stack).toEqual([
      { branch: "real-parent", revision: "rev-1" },
    ]);
  });

  it("filters stack entries with zero-length branch", () => {
    const entry = makeBranchEntry({
      id: "b1",
      stack: [
        { branch: "", revision: "rev-1" },
        { branch: "real", revision: "rev-2" },
      ],
    } as Partial<LoreBranchListEntryEventData>);
    const branch = mapBranch(entry, "local", false);
    expect(branch.stack).toEqual([{ branch: "real", revision: "rev-2" }]);
  });

  it("preserves stack entries with real branch ids", () => {
    const stack = [
      { branch: "parent-a", revision: "rev-a" },
      { branch: "parent-b", revision: "rev-b" },
    ];
    const entry = makeBranchEntry({
      id: "b1",
      stack,
    } as Partial<LoreBranchListEntryEventData>);
    const branch = mapBranch(entry, "local", false);
    expect(branch.stack).toEqual(stack);
  });

  it("coerces missing or non-array stack to empty list", () => {
    const entry = makeBranchEntry({
      id: "b1",
    });
    const branch = mapBranch(entry, "local", false);
    expect(branch.stack).toEqual([]);

    const entryNonArray = makeBranchEntry({
      id: "b2",
      stack: "not-an-array",
    } as unknown as Partial<LoreBranchListEntryEventData>);
    const branchNonArray = mapBranch(entryNonArray, "local", false);
    expect(branchNonArray.stack).toEqual([]);
  });

  it("reprojects location to 'local'", () => {
    const entry = makeBranchEntry({ id: "b1" });
    const branch = mapBranch(entry, "local", false);
    expect(branch.location).toBe("local");
  });

  it("reprojects location to 'remote'", () => {
    const entry = makeBranchEntry({ id: "b1" });
    const branch = mapBranch(entry, "remote", false);
    expect(branch.location).toBe("remote");
  });

  it("computes isCurrent=true when arg is true", () => {
    const entry = makeBranchEntry({ id: "b1" });
    const branch = mapBranch(entry, "local", true);
    expect(branch.isCurrent).toBe(true);
  });

  it("computes isCurrent=false when arg is false", () => {
    const entry = makeBranchEntry({ id: "b1" });
    const branch = mapBranch(entry, "local", false);
    expect(branch.isCurrent).toBe(false);
  });

  it("spreads other upstream FFI fields verbatim", () => {
    const entry = makeBranchEntry({
      id: "b1",
      name: "feature",
      category: "personal",
      latest: "abc",
      creator: "alice",
      created: 1700000000000,
      deleted: false,
    } as Partial<LoreBranchListEntryEventData>);
    const branch = mapBranch(entry, "local", false);
    expect(branch.id).toBe("b1");
    expect(branch.name).toBe("feature");
    expect(branch.category).toBe("personal");
    expect(branch.latest).toBe("abc");
    expect(branch.creator).toBe("alice");
    expect(branch.created).toBe(1700000000000);
    expect(branch.deleted).toBe(false);
  });

  it("[mine-scope] does not expose the slice's source tag on plugin branches", () => {
    const entry = makeBranchEntry({
      id: "b1",
      name: "my-feature",
      latest: "abc",
    } as Partial<LoreBranchListEntryEventData>);
    const entryWithSource = {
      ...entry,
      source: "mine",
    } as LoreBranchListEntryEventData & {
      source?: unknown;
    };
    const branch = mapBranch(entryWithSource, "remote", false);
    expect(branch).not.toHaveProperty("source");
    expect(branch.id).toBe("b1");
    expect(branch.name).toBe("my-feature");
    expect(branch.latest).toBe("abc");
  });
});
