// SPDX-FileCopyrightText: 2026 Epic Games, Inc.
// SPDX-License-Identifier: MIT

import { LoreBranchLocation, LoreEventTag } from "@lore-vcs/sdk/types/enums";

import reducer, {
  initialState,
  loreBranchListBegin,
  loreBranchListEnd,
  remoteFullListingEntriesDropped,
} from "./branchesSlice";
import { loreBranchList } from "../actions/loreBranchList";
import { lastLoadedRepositoryBranchListStatusSelector } from "../selectors/lastLoadedRepositorySelector";

import type { RootState } from "../store";
import type { LoreEventTagLoreEventMap } from "@lore-vcs/sdk/types/events";
import type { BranchListLocation } from "@renderer/utils/branchListScope";

const repoId = "repo-1";
const metadata = { repositoryId: repoId };
const sdkLocation = (loc: BranchListLocation) =>
  loc === "local" ? LoreBranchLocation.LOCAL : LoreBranchLocation.REMOTE;

const pending = (requestId: string, location: BranchListLocation) => ({
  type: loreBranchList.pending.type,
  meta: { arg: { repositoryId: repoId, location }, requestId },
});
const fulfilled = (requestId: string, location: BranchListLocation) => ({
  type: loreBranchList.fulfilled.type,
  meta: { arg: { repositoryId: repoId, location }, requestId },
});
const rejected = (
  requestId: string,
  location: BranchListLocation,
  error: { name?: string; message?: string }
) => ({
  type: loreBranchList.rejected.type,
  meta: { arg: { repositoryId: repoId, location }, requestId },
  error,
});
const begin = (commandId: string, loc: BranchListLocation) =>
  loreBranchListBegin({
    commandId,
    metadata,
    event: {
      tag: LoreEventTag.BRANCH_LIST_BEGIN,
      tagName: "branchListBegin",
      userContext: 0,
      data: { location: sdkLocation(loc) },
    } as LoreEventTagLoreEventMap[LoreEventTag.BRANCH_LIST_BEGIN],
  });
const end = (commandId: string, loc: BranchListLocation) =>
  loreBranchListEnd({
    commandId,
    metadata,
    event: {
      tag: LoreEventTag.BRANCH_LIST_END,
      tagName: "branchListEnd",
      userContext: 0,
      data: { location: sdkLocation(loc) },
    } as LoreEventTagLoreEventMap[LoreEventTag.BRANCH_LIST_END],
  });

const run = (actions: { type: string }[], from = initialState) =>
  actions.reduce(
    (state, action) => reducer(state, action as Parameters<typeof reducer>[1]),
    from
  );

describe("branchesSlice per-location listStatus", () => {
  it("local END sets local.completedOnce and listedAt", () => {
    const state = run([pending("A", "local"), begin("A", "local")]);
    expect(state.list[repoId].listStatus?.local.listing).toBe(true);

    const done = run([end("A", "local")], state);

    expect(done.list[repoId].listStatus?.local).toMatchObject({
      completedOnce: true,
      listedAt: expect.any(Number),
    });
    expect(done.list[repoId].listStatus?.remote.completedOnce).toBe(false);
  });

  it("remote failure keeps list and records error", () => {
    const seeded = {
      ...initialState,
      list: {
        [repoId]: {
          local: {},
          remote: { b1: { id: "b1" } as never },
          isListingBranches: false,
        },
      },
    };
    const state = run(
      [
        pending("R0", "remote"),
        rejected("R0", "remote", { message: "offline" }),
      ],
      seeded
    );

    expect(state.list[repoId].remote).toEqual({ b1: { id: "b1" } });
    expect(state.list[repoId].listStatus?.remote).toEqual({
      listing: false,
      completedOnce: true,
      error: { message: "offline", at: expect.any(Number) },
      listedAt: null,
    });
  });

  it("an aborted remote request records no error and no completion", () => {
    const state = run([
      pending("R", "remote"),
      rejected("R", "remote", { name: "AbortError", message: "Aborted" }),
    ]);

    expect(state.list[repoId].listStatus?.remote).toMatchObject({
      listing: false,
      completedOnce: false,
      error: null,
    });
  });

  it("successful remote listing clears error", () => {
    const state = run([
      pending("R1", "remote"),
      rejected("R1", "remote", { message: "offline" }),
      pending("R2", "remote"),
      begin("R2", "remote"),
      end("R2", "remote"),
      fulfilled("R2", "remote"),
    ]);

    expect(state.list[repoId].listStatus?.remote.error).toBeNull();
    expect(state.list[repoId].listStatus?.remote.completedOnce).toBe(true);
  });

  it("a cache-served remote settle keeps the error an earlier forced listing set", () => {
    const state = run([
      pending("R1", "remote"),
      begin("R1", "remote"),
      end("R1", "remote"),
      fulfilled("R1", "remote"),
      pending("R2", "remote"),
      rejected("R2", "remote", { message: "offline" }),
      pending("R3", "remote"),
      fulfilled("R3", "remote"),
    ]);

    expect(state.list[repoId].listStatus?.remote.error).toEqual({
      message: "offline",
      at: expect.any(Number),
    });
  });

  it("a settlement resets listing for every location its stream owned", () => {
    const unscopedPending = {
      type: loreBranchList.pending.type,
      meta: { arg: { repositoryId: repoId }, requestId: "A" },
    };
    const state = run([
      unscopedPending,
      begin("A", "local"),
      begin("A", "remote"),
      fulfilled("A", "local"),
    ]);

    expect(state.list[repoId].listStatus?.remote.listing).toBe(false);
    expect(state.list[repoId].listStatus?.local.listing).toBe(false);
  });

  it("END stamps listedAt from action.meta.now", () => {
    const state = run([
      pending("A", "local"),
      begin("A", "local"),
      loreBranchListEnd(
        {
          commandId: "A",
          metadata,
          event: {
            tag: LoreEventTag.BRANCH_LIST_END,
            tagName: "branchListEnd",
            userContext: 0,
            data: { location: LoreBranchLocation.LOCAL },
          } as LoreEventTagLoreEventMap[LoreEventTag.BRANCH_LIST_END],
        },
        1234
      ),
    ]);

    expect(state.list[repoId].listStatus?.local.listedAt).toBe(1234);
  });

  it("rehydrated repo without listStatus is treated as never listed", () => {
    const rootState = {
      repositories: {
        list: { h: { id: repoId } },
        lastLoadedRepositoryHash: "h",
      },
      branches: {
        ...initialState,
        list: {
          [repoId]: {
            local: {},
            remote: {},
            isListingBranches: false,
            hasCompletedBranchList: true,
          },
        },
      },
    } as unknown as RootState;

    expect(
      lastLoadedRepositoryBranchListStatusSelector(rootState, "remote")
    ).toEqual({
      listing: false,
      completedOnce: false,
      error: null,
      listedAt: null,
    });
  });

  it("hasCompletedBranchList follows local only", () => {
    const remoteDone = run([
      pending("R", "remote"),
      begin("R", "remote"),
      end("R", "remote"),
      fulfilled("R", "remote"),
    ]);
    expect(remoteDone.list[repoId].hasCompletedBranchList).toBeUndefined();

    const localDone = run([
      pending("L", "local"),
      begin("L", "local"),
      end("L", "local"),
      fulfilled("L", "local"),
    ]);
    expect(localDone.list[repoId].hasCompletedBranchList).toBe(true);
  });

  it("remote settling before local BEGIN does not mark the list complete", () => {
    const state = run([
      pending("L", "local"),
      pending("R", "remote"),
      begin("R", "remote"),
      end("R", "remote"),
      fulfilled("R", "remote"),
    ]);

    expect(state.list[repoId].isListingBranches).toBe(true);
    expect(state.list[repoId].hasCompletedBranchList).toBeUndefined();
    expect(state.list[repoId].listStatus?.local.listing).toBe(true);
  });
});

describe("remoteFullListingEntriesDropped", () => {
  it("drops only the full-listing remote entries", () => {
    const from = {
      ...initialState,
      list: {
        [repoId]: {
          local: { l: { id: "l" } },
          remote: {
            other: { id: "other", source: "all" },
            own: { id: "own", source: "mine" },
          },
        },
      },
    } as unknown as typeof initialState;

    const state = reducer(
      from,
      remoteFullListingEntriesDropped({ repositoryId: repoId })
    );

    expect(Object.keys(state.list[repoId].remote)).toEqual(["own"]);
    expect(Object.keys(state.list[repoId].local)).toEqual(["l"]);
  });
});
