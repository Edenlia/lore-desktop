// SPDX-FileCopyrightText: 2026 Epic Games, Inc.
// SPDX-License-Identifier: MIT

import { LoreRepositoryInstanceVfs } from "@lore-vcs/sdk/types/enums";
import { describe, expect, it } from "vitest";

import { selectPersistableState } from "./selectPersistableState";

import type { SliceRepository } from "./slices/repositoriesSlice";
import type { RootState } from "./store";

const REPO_KEY = "repo-key";

function stateWithRepo(repo: Partial<SliceRepository>): RootState {
  return {
    global: {},
    auth: {},
    users: {},
    branches: { list: {} },
    revisions: { list: {} },
    servers: { list: {}, repositoriesCache: {} },
    repositories: {
      list: { [REPO_KEY]: repo as SliceRepository },
      lastLoadedRepositoryHash: REPO_KEY,
      currentUserOrgName: "epic",
      repoLastUpdated: {},
    },
  } as unknown as RootState;
}

describe("selectPersistableState", () => {
  // Each reader loads history from Lore when the cache is empty, and saving
  // it made every write large enough to freeze main.
  it("never persists the revisions cache", () => {
    const state = stateWithRepo({ repositoryPath: "/repo" });
    (state as unknown as { revisions: unknown }).revisions = {
      list: { "repo-1": { main: { abc: { revision: "abc" } } } },
    };

    expect(selectPersistableState(state)).not.toHaveProperty("revisions");
  });

  // scanCommandId points at a live command in this session's worker, so a
  // restored one is always dead. Persisting it would let the banner render a
  // Stop bound to a command that no longer exists, which cancels nothing.
  it("never persists scanCommandId", () => {
    const persisted = selectPersistableState(
      stateWithRepo({
        repositoryPath: "/repo",
        scanState: "scanning",
        scanCommandId: "req-1",
        statusFiles: [],
        ignoredPaths: [],
      })
    );

    const repo = persisted.repositories.list[REPO_KEY];
    expect(repo).not.toHaveProperty("scanCommandId");
  });

  it("[open-scan] never persists openScanLoadRequestId", () => {
    const persisted = selectPersistableState(
      stateWithRepo({
        repositoryPath: "/repo",
        scanState: "scanned",
        openScanLoadRequestId: "req-1",
        statusFiles: [],
        ignoredPaths: [],
      })
    );

    const repo = persisted.repositories.list[REPO_KEY];
    expect(repo).not.toHaveProperty("openScanLoadRequestId");
  });

  it("still persists the durable scan fields and strips scanStartedAt and scanEstimatedDurationMs", () => {
    const persisted = selectPersistableState(
      stateWithRepo({
        repositoryPath: "/repo",
        scanState: "scanned",
        lastScannedAt: 1_700_000_000_000,
        lastScanDurationMs: 18_500,
        lastFolderScanDuration: { scopeKey: "Content", durationMs: 2_000 },
        scanStartedAt: 1_700_000_005_000,
        scanEstimatedDurationMs: 18_500,
        fileCount: 42,
        statusFiles: [],
        ignoredPaths: [],
      })
    );

    const repo = persisted.repositories.list[REPO_KEY];
    expect(repo).toMatchObject({
      scanState: "scanned",
      lastScannedAt: 1_700_000_000_000,
      lastScanDurationMs: 18_500,
      lastFolderScanDuration: { scopeKey: "Content", durationMs: 2_000 },
      fileCount: 42,
    });
    expect(repo).not.toHaveProperty("scanStartedAt");
    expect(repo).not.toHaveProperty("scanEstimatedDurationMs");
  });

  it("drops the recomputed status arrays", () => {
    const persisted = selectPersistableState(
      stateWithRepo({
        repositoryPath: "/repo",
        statusFiles: [{ path: "a.txt" }] as SliceRepository["statusFiles"],
        ignoredPaths: ["node_modules"],
        outOfViewPaths: ["out-of-view-dir"],
      })
    );

    expect(persisted.repositories.list[REPO_KEY]).toMatchObject({
      statusFiles: [],
      ignoredPaths: [],
      outOfViewPaths: [],
    });
  });

  it("drops activeViewRules, which a later CLI sync can make stale", () => {
    const persisted = selectPersistableState(
      stateWithRepo({
        repositoryPath: "/repo",
        statusFiles: [],
        ignoredPaths: [],
        activeViewRules: ["/Audio"],
      })
    );

    expect(persisted.repositories.list[REPO_KEY]).not.toHaveProperty(
      "activeViewRules"
    );
  });

  it("drops vfsType, which describes the current mount and is read again on load", () => {
    const persisted = selectPersistableState(
      stateWithRepo({
        repositoryPath: "/repo",
        statusFiles: [],
        ignoredPaths: [],
        vfsType: LoreRepositoryInstanceVfs.SWFS,
      })
    );

    expect(persisted.repositories.list[REPO_KEY]).not.toHaveProperty("vfsType");
  });

  // From main: the list sorts on this at first paint. A timestamp belongs to a
  // revision so it can't go stale, but an unresolved (null) entry must not be
  // persisted or it would never be retried.
  it("persists resolved repoLastUpdated entries and drops unresolved ones", () => {
    const state = stateWithRepo({
      repositoryPath: "/repo",
      statusFiles: [],
      ignoredPaths: [],
    });
    state.repositories.repoLastUpdated = {
      resolved: { timestamp: 1_700_000_000_000, revision: "abc" },
      unresolved: { timestamp: null, revision: "" },
    };

    const persisted = selectPersistableState(state);

    expect(persisted.repositories.repoLastUpdated).toEqual({
      resolved: { timestamp: 1_700_000_000_000, revision: "abc" },
    });
  });

  // Like scanCommandId, both branch-list command-id maps point at this
  // session's streams. A restored owner would drop entries from a fresh stream
  // whose BEGIN was missed, defeating the fold's accept-when-unclaimed
  // fallback; a restored active id would be a stream nothing can retire,
  // leaving isListingBranches stuck for good; a restored pending id is a
  // command that can never settle, and its map would drop every event.
  it("never persists any branch-list command-id map but keeps the branch fold", () => {
    const state = stateWithRepo({
      repositoryPath: "/repo",
      statusFiles: [],
      ignoredPaths: [],
    });
    state.branches.list = {
      "repo-1": {
        local: {},
        remote: {},
        isListingBranches: false,
        lastFetchedBranchesIds: { local: ["b1"], remote: [] },
        branchListCommandIds: { local: "cmd-1" },
        activeBranchListCommandIds: { local: "cmd-1" },
        pendingBranchListCommandIds: { "cmd-1": true },
        listStatus: { local: { listing: true }, remote: { listing: false } },
        recentRemoteIds: { b1: 1 },
        recentlyArchivedRemoteIds: { b1: 1 },
        savedRemoteListIsBaseline: true,
      },
    } as unknown as RootState["branches"]["list"];

    const persisted = selectPersistableState(state);

    const repo = persisted.branches.list["repo-1"];
    expect(repo).not.toHaveProperty("branchListCommandIds");
    expect(repo).not.toHaveProperty("activeBranchListCommandIds");
    expect(repo).not.toHaveProperty("pendingBranchListCommandIds");
    expect(repo).not.toHaveProperty("listStatus");
    expect(repo).not.toHaveProperty("recentRemoteIds");
    expect(repo).not.toHaveProperty("recentlyArchivedRemoteIds");
    expect(repo).not.toHaveProperty("savedRemoteListIsBaseline");
    expect(repo.lastFetchedBranchesIds).toEqual({ local: ["b1"], remote: [] });
  });

  it("f26626-1: saves only each branch's immediate parent when it is saved, and every other field unchanged", () => {
    const state = stateWithRepo({
      repositoryPath: "/repo",
      statusFiles: [],
      ignoredPaths: [],
    });
    const entry = {
      id: "b1",
      name: "feature/x",
      location: 0,
      category: "feature",
      latest: "rev-latest",
      stack: [
        { branch: "parent", revision: "rev-1" },
        { branch: "grandparent", revision: "rev-2" },
        { branch: "main", revision: "rev-3" },
      ],
      creator: "user-hash",
      created: 1_728_900_000_000,
      isCurrent: true,
    };
    state.branches.list = {
      "repo-1": {
        local: { b1: entry, parent: { id: "parent", name: "parent" } },
        remote: { b1: { ...entry, location: 1, source: "mine" } },
        isListingBranches: false,
        hasCompletedBranchList: true,
      },
    } as unknown as RootState["branches"]["list"];

    const persisted = selectPersistableState(state).branches.list["repo-1"];

    const { stack: _stack, ...rest } = entry;
    expect(persisted.local.b1).toEqual({
      ...rest,
      stack: [{ branch: "parent", revision: "rev-1" }],
    });
    expect(persisted.remote.b1).toEqual({
      ...rest,
      location: 1,
      source: "mine",
      stack: [{ branch: "parent", revision: "rev-1" }],
    });
    expect(persisted.hasCompletedBranchList).toBe(true);
    // The live slice keeps the whole chain.
    expect(state.branches.list["repo-1"].local.b1.stack).toHaveLength(3);
  });

  it("[mine-scope] saves only remote entries tagged mine", () => {
    const state = stateWithRepo({ repositoryPath: "/repo", statusFiles: [] });
    const remoteEntry = (id: string, source?: "mine" | "all") => ({
      id,
      name: id,
      location: 1,
      stack: [],
      ...(source && { source }),
    });
    state.branches.list = {
      "repo-1": {
        local: {},
        remote: {
          a: remoteEntry("a", "mine"),
          b: remoteEntry("b", "all"),
          c: remoteEntry("c"),
        },
        lastFetchedBranchesIds: { local: [], remote: ["a", "b", "c"] },
        isListingBranches: false,
      },
    } as unknown as RootState["branches"]["list"];

    const persisted = selectPersistableState(state).branches.list["repo-1"];
    expect(Object.keys(persisted.remote)).toEqual(["a"]);
    expect(persisted.lastFetchedBranchesIds?.remote).toEqual(["a"]);
  });

  it("f26626-1: saves an empty stack for an entry that has none", () => {
    const state = stateWithRepo({
      repositoryPath: "/repo",
      statusFiles: [],
      ignoredPaths: [],
    });
    state.branches.list = {
      "repo-1": {
        local: { b1: { id: "b1", name: "main" } },
        remote: {},
        isListingBranches: false,
      },
    } as unknown as RootState["branches"]["list"];

    const persisted = selectPersistableState(state).branches.list["repo-1"];

    expect(persisted.local.b1).toEqual({ id: "b1", name: "main", stack: [] });
  });

  const persistedStackOf = (
    local: Record<string, unknown>,
    remote: Record<string, unknown>,
    loc: "local" | "remote",
    id: string
  ) => {
    const state = stateWithRepo({
      repositoryPath: "/repo",
      statusFiles: [],
      ignoredPaths: [],
    });
    state.branches.list = {
      "repo-1": { local, remote, isListingBranches: false },
    } as unknown as RootState["branches"]["list"];
    return selectPersistableState(state).branches.list["repo-1"][loc][id].stack;
  };

  it("f26626-1: keeps the chain up to the nearest saved ancestor when the parent is not saved", () => {
    // B is archived, so only main and C (stacked on B) are saved.
    const stack = [
      { branch: "B", revision: "rev-b" },
      { branch: "main", revision: "rev-main" },
    ];
    const local = {
      main: { id: "main", name: "main", stack: [] },
      C: { id: "C", name: "C", stack },
    };

    expect(persistedStackOf(local, {}, "local", "C")).toEqual(stack);
  });

  it("f26626-1: stops at the nearest saved ancestor, dropping the ancestors above it", () => {
    const stack = [
      { branch: "B", revision: "rev-b" },
      { branch: "main", revision: "rev-main" },
      { branch: "root", revision: "rev-root" },
    ];
    const local = {
      main: { id: "main", name: "main", stack: [] },
      root: { id: "root", name: "root", stack: [] },
      C: { id: "C", name: "C", stack },
    };

    expect(persistedStackOf(local, {}, "local", "C")).toEqual(
      stack.slice(0, 2)
    );
  });

  it("f26626-1: keeps the whole chain when no ancestor is saved", () => {
    const stack = [
      { branch: "B", revision: "rev-b" },
      { branch: "main", revision: "rev-main" },
    ];
    const local = { C: { id: "C", name: "C", stack } };

    expect(persistedStackOf(local, {}, "local", "C")).toEqual(stack);
  });

  it("f26626-1: counts a parent saved only in the other location as saved", () => {
    const stack = [
      { branch: "B", revision: "rev-b" },
      { branch: "main", revision: "rev-main" },
    ];
    const savedRemotely = {
      local: { C: { id: "C", name: "C", stack } },
      remote: {
        B: { id: "B", name: "B", location: 1, stack: [], source: "mine" },
      },
    };
    const savedLocally = {
      local: { B: { id: "B", name: "B", stack: [] } },
      remote: { C: { id: "C", name: "C", location: 1, stack, source: "mine" } },
    };

    expect(
      persistedStackOf(savedRemotely.local, savedRemotely.remote, "local", "C")
    ).toEqual([stack[0]]);
    expect(
      persistedStackOf(savedLocally.local, savedLocally.remote, "remote", "C")
    ).toEqual([stack[0]]);
  });

  it("never persists looked-up branches", () => {
    const state = stateWithRepo({
      repositoryPath: "/repo",
      statusFiles: [],
      ignoredPaths: [],
    });
    state.branches.lookedUp = { "repo-1": { b1: null } };

    expect(selectPersistableState(state).branches).not.toHaveProperty(
      "lookedUp"
    );
  });

  // The plugins screen refetches from main on every open, so a restored
  // snapshot could only ever render stale rows.
  it("never persists the plugins screen slice", () => {
    const state = stateWithRepo({
      repositoryPath: "/repo",
      statusFiles: [],
      ignoredPaths: [],
    });
    (state as unknown as Record<string, unknown>).pluginsScreen = {
      open: true,
      records: [],
    };

    expect(selectPersistableState(state)).not.toHaveProperty("pluginsScreen");
  });

  // Only a currently-active org plugin may enable these sections — it
  // re-asserts this via org.setOrganizations on eager activation. A
  // persisted `true` would show empty sections forever if the plugin was
  // uninstalled while the app was closed.
  it("never persists showOrgAndPersonalSections as true", () => {
    const state = stateWithRepo({
      repositoryPath: "/repo",
      statusFiles: [],
      ignoredPaths: [],
    });
    state.global = {
      showOrgAndPersonalSections: true,
      lastUsedRepositoryLocation: "/some/path",
    } as unknown as RootState["global"];

    const persisted = selectPersistableState(state);

    expect(persisted.global).toMatchObject({
      showOrgAndPersonalSections: false,
      lastUsedRepositoryLocation: "/some/path",
    });
  });

  // SDK has no call reporting the active view (ref 25250); must persist it.
  it("persists the repositoryView slice", () => {
    const state = stateWithRepo({
      repositoryPath: "/repo",
      statusFiles: [],
      ignoredPaths: [],
    });
    state.repositoryView = {
      byRepositoryPath: {
        "hash-1": { kind: "named", name: "art.view", rules: ["/Content"] },
      },
    };

    const persisted = selectPersistableState(state);

    expect(persisted.repositoryView).toEqual({
      byRepositoryPath: {
        "hash-1": { kind: "named", name: "art.view", rules: ["/Content"] },
      },
    });
  });
});
