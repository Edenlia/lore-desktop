// SPDX-FileCopyrightText: 2026 Epic Games, Inc.
// SPDX-License-Identifier: MIT

import {
  branchFilterSelector,
  effectiveBranchFilterSelector,
  isRemoteBranchListingEnabledSelector,
} from "./branchFilterSelector";

import type { RootState } from "../store";

vi.mock("./lastLoadedRepositorySelector", () => ({
  lastLoadedRepositorySelector: (state: { repo: unknown }) => state.repo,
}));

const stateOf = (branchFilter: unknown, repo: unknown) =>
  ({ global: { branchFilter }, repo }) as unknown as RootState;

describe("branchFilterSelector", () => {
  it("falls back to the default when the field is missing", () => {
    expect(branchFilterSelector(stateOf(undefined, null))).toEqual({
      local: true,
      remote: false,
      archived: false,
      remoteScope: "mine",
    });
  });
});

describe("branchFilterSelector sanitizing", () => {
  it.each([
    [{ local: false, remote: false, archived: false, remoteScope: "mine" }],
    [null],
    [[]],
    ["x"],
  ])("falls back to the default for %j", (saved) => {
    expect(branchFilterSelector(stateOf(saved, null))).toEqual({
      local: true,
      remote: false,
      archived: false,
      remoteScope: "mine",
    });
  });

  it("ignores non-boolean fields", () => {
    expect(
      branchFilterSelector(stateOf({ remote: "yes", archived: true }, null))
    ).toEqual({
      local: true,
      remote: false,
      archived: true,
      remoteScope: "mine",
    });
  });
});

describe("isRemoteBranchListingEnabledSelector", () => {
  it("is false when no repository is loaded", () => {
    expect(
      isRemoteBranchListingEnabledSelector(
        stateOf(
          { local: true, remote: true, archived: false, remoteScope: "mine" },
          undefined
        )
      )
    ).toBe(false);
  });

  const on = {
    local: true,
    remote: true,
    archived: false,
    remoteScope: "mine",
  };

  it("is false while remote is off", () => {
    expect(
      isRemoteBranchListingEnabledSelector(
        stateOf({ ...on, remote: false }, { isLocalOnly: false })
      )
    ).toBe(false);
  });

  it("is false for a local-only repo even with remote on", () => {
    expect(
      isRemoteBranchListingEnabledSelector(stateOf(on, { isLocalOnly: true }))
    ).toBe(false);
  });

  it("is true with remote on and a remote repo", () => {
    expect(
      isRemoteBranchListingEnabledSelector(stateOf(on, { isLocalOnly: false }))
    ).toBe(true);
  });
});

describe("effectiveBranchFilterSelector", () => {
  const saved = {
    local: false,
    remote: true,
    archived: true,
    remoteScope: "mine",
  };

  it("keeps Local on whenever Remote is not in effect, so Archived never hides live branches", () => {
    expect(
      effectiveBranchFilterSelector(stateOf(saved, { isLocalOnly: true }))
    ).toEqual({
      local: true,
      remote: false,
      archived: true,
      remoteScope: "mine",
    });
  });

  it("follows the saved filter while Remote is in effect", () => {
    expect(
      effectiveBranchFilterSelector(stateOf(saved, { isLocalOnly: false }))
    ).toEqual(saved);
  });
});
