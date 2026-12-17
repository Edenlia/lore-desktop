// SPDX-FileCopyrightText: 2026 Epic Games, Inc.
// SPDX-License-Identifier: MIT

import { LoreBranchLocation, LoreEventTag } from "@lore-vcs/sdk/types/enums";
import { REMOTE_LISTING_DEFERRED } from "@renderer/utils/branchListScope";
import { describe, expect, it } from "vitest";

import {
  loreBranchList,
  loreBranchListStarted,
} from "./actions/loreBranchList";
import { loreBranchPush } from "./actions/loreBranchPush";
import { runMigrations } from "./migrations";
import reducer, {
  initialState,
  loreBranchListBegin,
  loreBranchListEnd,
  loreBranchListEntries,
  mineListingFallbackRecorded,
} from "./slices/branchesSlice";
import { sanitizeBranchFilter, setBranchFilter } from "./slices/globalSlice";

import type { BranchListMetadata } from "./actions/loreBranchList";
import type { MigrationState } from "./migrations";
import type { IInitialStateType } from "./slices/branchesSlice";
import type { LoreBranchListEntryEventData } from "@lore-vcs/sdk/types/events";

const REMOTE = LoreBranchLocation.REMOTE;
const entry = (id: string, creator: string): LoreBranchListEntryEventData =>
  ({
    location: REMOTE,
    id,
    name: id,
    category: "",
    latest: "tip",
    stack: [],
    creator,
    created: 1,
    isCurrent: false,
    archived: false,
  }) as LoreBranchListEntryEventData;

const listRemote = (
  state: IInitialStateType,
  commandId: string,
  metadata: BranchListMetadata,
  entries: LoreBranchListEntryEventData[]
): IInitialStateType => {
  let next = reducer(
    state,
    loreBranchListStarted({
      repositoryId: metadata.repositoryId,
      location: "remote",
      commandId,
    })
  );
  next = reducer(
    next,
    loreBranchListBegin({
      commandId,
      metadata,
      event: {
        tag: LoreEventTag.BRANCH_LIST_BEGIN,
        data: { location: REMOTE },
      },
    } as never)
  );
  next = reducer(
    next,
    loreBranchListEntries({
      commandId,
      metadata,
      events: entries.map((data) => ({
        tag: LoreEventTag.BRANCH_LIST_ENTRY,
        data,
      })),
    } as never)
  );
  return reducer(
    next,
    loreBranchListEnd({
      commandId,
      metadata,
      event: {
        tag: LoreEventTag.BRANCH_LIST_END,
        data: { location: REMOTE, count: entries.length },
      },
    } as never)
  );
};

const all: BranchListMetadata = {
  repositoryId: "repo-1",
  remoteSource: "all",
  currentUserId: "me",
};
const mine: BranchListMetadata = { ...all, remoteSource: "mine" };

describe("[mine-scope] remote entry sources", () => {
  it("[mine-scope] a full listing tags the user's own branches as mine", () => {
    const state = listRemote(initialState, "c1", all, [
      entry("a", "me"),
      entry("b", "them"),
    ]);
    const remote = state.list["repo-1"].remote;
    expect(remote.a.source).toBe("mine");
    expect(remote.b.source).toBe("all");
  });

  it("[mine-scope] a mine listing prunes only mine entries", () => {
    let state = listRemote(initialState, "c1", all, [
      entry("a", "me"),
      entry("gone", "me"),
      entry("b", "them"),
    ]);
    state = listRemote(state, "c2", mine, [entry("a", "me")]);
    expect(Object.keys(state.list["repo-1"].remote).sort()).toEqual(["a", "b"]);
  });

  it("[mine-scope] a full listing prunes every entry it no longer returns", () => {
    let state = listRemote(initialState, "c1", all, [
      entry("a", "me"),
      entry("b", "them"),
    ]);
    state = listRemote(state, "c2", all, [entry("a", "me")]);
    expect(Object.keys(state.list["repo-1"].remote)).toEqual(["a"]);
  });

  it("[mine-scope] switching to Mine drops entries only the full list returned", () => {
    const listed = listRemote(initialState, "c1", all, [
      entry("a", "me"),
      entry("b", "them"),
    ]);
    const state = reducer(listed, setBranchFilter({ remoteScope: "mine" }));
    expect(Object.keys(state.list["repo-1"].remote)).toEqual(["a"]);
  });

  it("[mine-scope] records and clears the fallback per user", () => {
    const listed = listRemote(initialState, "c1", mine, []);
    const recorded = reducer(
      listed,
      mineListingFallbackRecorded({
        repositoryId: "repo-1",
        userId: "me",
        since: 5,
      })
    );
    expect(recorded.list["repo-1"].mineListingFallbackSince?.me).toBe(5);
    const cleared = reducer(
      recorded,
      mineListingFallbackRecorded({
        repositoryId: "repo-1",
        userId: "me",
        since: null,
      })
    );
    expect(cleared.list["repo-1"].mineListingFallbackSince?.me).toBeUndefined();
  });
});

describe("[mine-scope] pushed branch source", () => {
  const withLocal = (
    state: IInitialStateType,
    local: LoreBranchListEntryEventData
  ) =>
    ({
      ...state,
      list: {
        ...state.list,
        "repo-1": {
          ...state.list["repo-1"],
          local: {
            [local.id]: { ...local, location: LoreBranchLocation.LOCAL },
          },
        },
      },
    }) as IInitialStateType;
  const push = (state: IInitialStateType, currentUserId?: string) =>
    reducer(
      state,
      loreBranchPush.fulfilled({ currentUserId }, "push-1", {
        repositoryPath: "/repo",
        repositoryId: "repo-1",
        branch: "a",
      })
    );

  it("[mine-scope] with no known user, a re-push keeps the existing tag", () => {
    const listed = listRemote(initialState, "c1", mine, [entry("a", "me")]);
    const state = push(withLocal(listed, entry("a", "me")));
    expect(state.list["repo-1"].remote.a.source).toBe("mine");
  });

  it("[mine-scope] with no known user, a first push stays untagged", () => {
    const listed = listRemote(initialState, "c1", mine, []);
    const state = push(withLocal(listed, entry("a", "me")));
    expect(state.list["repo-1"].remote.a.source).toBeUndefined();
  });
});

describe("[mine-scope] scope switch and deferred listings", () => {
  const event = (tag: LoreEventTag, data: unknown) => ({ tag, data });

  it("[mine-scope] a full listing still streaming after the switch to Mine adds nothing", () => {
    let state = reducer(
      initialState,
      loreBranchListStarted({
        repositoryId: "repo-1",
        location: "remote",
        commandId: "full",
      })
    );
    state = reducer(
      state,
      loreBranchListBegin({
        commandId: "full",
        metadata: all,
        event: event(LoreEventTag.BRANCH_LIST_BEGIN, { location: REMOTE }),
      } as never)
    );
    state = reducer(state, setBranchFilter({ remoteScope: "mine" }));
    state = reducer(
      state,
      loreBranchListEntries({
        commandId: "full",
        metadata: all,
        events: [event(LoreEventTag.BRANCH_LIST_ENTRY, entry("b", "them"))],
      } as never)
    );
    state = listRemote(state, "mine-1", mine, [entry("a", "me")]);
    state = reducer(
      state,
      loreBranchListEnd({
        commandId: "full",
        metadata: all,
        event: event(LoreEventTag.BRANCH_LIST_END, {
          location: REMOTE,
          count: 1,
        }),
      } as never)
    );
    const remote = state.list["repo-1"].remote;
    expect(Object.keys(remote)).toEqual(["a"]);
    expect(Object.values(remote).some((e) => e.source === "all")).toBe(false);
  });

  it("[mine-scope] a listing deferred for an unknown user does not settle the remote half", () => {
    const arg = {
      repositoryId: "repo-1",
      path: "/repo",
      location: "remote" as const,
      remoteScope: "mine" as const,
    };
    let state = reducer(initialState, loreBranchList.pending("r1", arg));
    state = reducer(
      state,
      loreBranchList.fulfilled(REMOTE_LISTING_DEFERRED, "r1", arg)
    );
    const status = state.list["repo-1"].listStatus?.remote;
    expect(status?.completedOnce).toBe(false);
    expect(status?.listing).toBe(false);
  });
});

describe("[mine-scope] persistence", () => {
  it("[mine-scope] v9 defaults the scope to mine and keeps only the user's saved remote branches", () => {
    const state = {
      global: { branchFilter: { local: true, remote: true, archived: false } },
      repositories: {
        list: { hash: { id: "repo-1", currentUser: { id: "me", name: "Me" } } },
      },
      branches: {
        list: {
          "repo-1": {
            local: {},
            remote: { a: entry("a", "me"), b: entry("b", "them") },
            lastFetchedBranchesIds: { local: [], remote: ["a", "b"] },
            isListingBranches: false,
          },
          "repo-2": {
            local: {},
            remote: { c: entry("c", "me") },
            isListingBranches: false,
          },
        },
      },
    } as unknown as MigrationState;

    const { state: migrated } = runMigrations(state, 8);
    expect(migrated.global?.branchFilter?.remoteScope).toBe("mine");
    const repo = migrated.branches!.list["repo-1"];
    expect(Object.keys(repo.remote)).toEqual(["a"]);
    expect(repo.remote.a.source).toBe("mine");
    expect(repo.lastFetchedBranchesIds?.remote).toEqual(["a"]);
    // No known user for repo-2, so nothing proves an entry is theirs.
    expect(migrated.branches!.list["repo-2"].remote).toEqual({});
    expect(runMigrations(migrated, 8).state).toEqual(migrated);
  });

  it.each([
    [{ remoteScope: "all" }, "all"],
    [{ remoteScope: "mine" }, "mine"],
    [{ remoteScope: "everything" }, "mine"],
    [{}, "mine"],
  ])("[mine-scope] sanitizes the scope %j to %s", (saved, scope) => {
    expect(sanitizeBranchFilter({ local: true, ...saved }).remoteScope).toBe(
      scope
    );
  });
});
