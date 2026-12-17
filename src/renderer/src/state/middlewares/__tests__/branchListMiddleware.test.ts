// SPDX-FileCopyrightText: 2026 Epic Games, Inc.
// SPDX-License-Identifier: MIT

// Tests for branchListMiddleware's branch-list refresh trigger.
//
// Refreshes on a session's first load, branch mutations, sync and commit, never a
// later load. "First of the session" lives in the middleware closure, not persisted state.
//
// The archived-branch tombstone list refreshes structurally: whenever a branch
// id disappears from the live set (detected by diffing state around
// loreBranchListEnd), the middleware dispatches loreBranchListArchived. This
// single rule covers local archive, remote archive pulled by sync, and
// third-party deletions.
//
// @vitest-environment jsdom

import { LoreBranchLocation, LoreEventTag } from "@lore-vcs/sdk/types/enums";
import { REMOTE_LISTING_DEFERRED } from "@renderer/utils/branchListScope";
import { registerCancellableRead } from "@renderer/utils/loreReadCancellation";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { loreBranchArchive } from "../../actions/loreBranchArchive";
import { loreBranchCreate } from "../../actions/loreBranchCreate";
import { loreBranchList } from "../../actions/loreBranchList";
import { loreBranchListArchived } from "../../actions/loreBranchListArchived";
import { loreBranchSwitch } from "../../actions/loreBranchSwitch";
import { loreLoadRepository } from "../../actions/loreLoadRepository";
import { loreResolveCurrentUser } from "../../actions/loreResolveCurrentUser";
import { loreRevisionCommit } from "../../actions/loreRevisionCommit";
import { loreRevisionSync } from "../../actions/loreRevisionSync";
import { lastLoadedRepositorySelector } from "../../selectors/lastLoadedRepositorySelector";
import {
  loreBranchListEnd,
  remoteFullListingEntriesDropped,
} from "../../slices/branchesSlice";
import { setBranchFilter } from "../../slices/globalSlice";
import { getRepositoryEntryKey } from "../../slices/repositoriesSlice";
import { branchListMiddleware } from "../branchListMiddleware";

import type * as LoreBranchListModule from "../../actions/loreBranchList";
import type { IInitialStateType } from "../../slices/branchesSlice";
import type { SliceRepository } from "../../slices/repositoriesSlice";
import type { AppDispatch, RootState } from "../../store";
import type { LoreEventTagLoreEventMap } from "@lore-vcs/sdk/types/events";
import type { MiddlewareAPI, UnknownAction } from "@reduxjs/toolkit";

// Keep the thunk's statics: the middleware matches on .rejected to give a
// cancelled refresh its turn back.
vi.mock("../../actions/loreBranchList", async (importOriginal) => {
  const actual = await importOriginal<typeof LoreBranchListModule>();
  return {
    ...actual,
    loreBranchList: Object.assign(
      vi.fn((arg) => ({ type: "lore/branchList/mock", arg })),
      actual.loreBranchList
    ),
  };
});

vi.mock("../../actions/loreBranchListArchived", () => ({
  loreBranchListArchived: vi.fn((arg) => ({
    type: "lore/branchListArchived/mock",
    arg,
  })),
}));

vi.mock("../../selectors/lastLoadedRepositorySelector", () => {
  const lastLoadedRepositorySelector = vi.fn();
  return {
    lastLoadedRepositorySelector,
    lastLoadedRepositoryIdSelector: (state: unknown) =>
      lastLoadedRepositorySelector(state)?.id,
  };
});

const repoOne = {
  id: "repo-1",
  repositoryPath: "/repo",
  statusRevision: { branch: "branch-a" },
} as unknown as SliceRepository;

const repoTwo = {
  id: "repo-2",
  repositoryPath: "/other-repo",
  statusRevision: { branch: "branch-x" },
} as unknown as SliceRepository;

// Build a repositories.list keyed exactly as the slice does, so the state the
// middleware reads matches what the real slice would hold.
function listOf(...repos: SliceRepository[]) {
  const list: Record<string, SliceRepository> = {};
  for (const repo of repos) list[getRepositoryEntryKey(repo)] = repo;
  return list;
}

const REMOTE_ON = { local: true, remote: true, archived: false };

// Runs thunks like the real store, so dispatchBranchListRefresh can read state.
function thunkAwareDispatch(getState: () => RootState) {
  const dispatch: ReturnType<typeof vi.fn> = vi.fn((action: unknown) =>
    typeof action === "function" ? action(dispatch, getState) : action
  );
  return dispatch;
}

function makeStoreApi(openRepos: SliceRepository[], branchFilter = REMOTE_ON) {
  const getState = vi.fn(
    () =>
      ({
        repositories: { list: listOf(...openRepos) },
        global: { branchFilter },
        branches: { list: {} },
      }) as unknown as RootState
  );
  const dispatch = thunkAwareDispatch(getState);
  const storeApi = {
    getState,
    dispatch,
  } as unknown as MiddlewareAPI<AppDispatch, RootState>;
  return { storeApi, dispatch };
}

// Build a storeApi whose getState flips from `before` to `after` when next()
// is called, simulating the reducer running between the two snapshots.
function makeStoreApiWithBranchDiff(
  openRepos: SliceRepository[],
  branchesBefore: IInitialStateType,
  branchesAfter: IInitialStateType
) {
  let reduced = false;
  const getState = vi.fn(() => {
    const branches = reduced ? branchesAfter : branchesBefore;
    return {
      repositories: { list: listOf(...openRepos) },
      global: { branchFilter: REMOTE_ON },
      branches,
    } as unknown as RootState;
  });
  const dispatch = thunkAwareDispatch(getState);
  const storeApi = {
    getState,
    dispatch,
  } as unknown as MiddlewareAPI<AppDispatch, RootState>;
  const next = vi.fn(() => {
    reduced = true;
  });
  return { storeApi, dispatch, next };
}

function makeBranchListEndAction(
  repositoryId: string,
  location: LoreBranchLocation
) {
  return loreBranchListEnd({
    commandId: "cmd-end",
    metadata: { repositoryId },
    event: {
      tag: LoreEventTag.BRANCH_LIST_END,
      tagName: "branchListEnd",
      userContext: 0,
      data: { location },
    } as LoreEventTagLoreEventMap[LoreEventTag.BRANCH_LIST_END],
  });
}

function loadRepositoryFulfilled(repo: SliceRepository, reqId: string) {
  return loreLoadRepository.fulfilled(repo, reqId, {
    path: repo.repositoryPath,
    statusArgs: { staged: true, checkDirty: true },
  });
}

// The import flow: refreshes the list entry without making the repo active.
function importRepositoryFulfilled(repo: SliceRepository, reqId: string) {
  return loreLoadRepository.fulfilled(repo, reqId, {
    path: repo.repositoryPath,
    activate: false,
  });
}

describe("branchListMiddleware", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("refreshes the branch list on initial repo load", () => {
    const { storeApi } = makeStoreApi([]);
    const next = vi.fn();
    vi.mocked(lastLoadedRepositorySelector).mockReturnValue(
      repoOne as unknown as ReturnType<typeof lastLoadedRepositorySelector>
    );

    branchListMiddleware(storeApi)(next)(
      loadRepositoryFulfilled(repoOne, "req-1")
    );

    expect(loreBranchList).toHaveBeenCalledWith({
      repositoryId: "repo-1",
      path: "/repo",
      force: true,
      background: true,
      location: "local",
      operation: expect.any(String),
    });
    expect(loreBranchList).toHaveBeenCalledWith({
      repositoryId: "repo-1",
      path: "/repo",
      force: false,
      location: "remote",
      remoteScope: "mine",
      operation: expect.any(String),
      showDeferredProgress: true,
    });
  });

  it("does not refresh on a later load of the same repo (switch / fs / stage / commit)", () => {
    const { storeApi } = makeStoreApi([]);
    const next = vi.fn();
    vi.mocked(lastLoadedRepositorySelector).mockReturnValue(
      repoOne as unknown as ReturnType<typeof lastLoadedRepositorySelector>
    );

    // One middleware instance = one session; the second load must be a no-op.
    const dispatchAction = branchListMiddleware(storeApi)(next);
    dispatchAction(loadRepositoryFulfilled(repoOne, "req-1"));
    vi.mocked(loreBranchList).mockClear();
    dispatchAction(loadRepositoryFulfilled(repoOne, "req-2"));

    expect(loreBranchList).not.toHaveBeenCalled();
  });

  // repositories.list is persisted, so keying "first load" off it meant the
  // refresh never ran and a CLI-created branch stayed invisible until Reload.
  it("refreshes on the first load of the session even when the repo is already in the rehydrated list", () => {
    const { storeApi } = makeStoreApi([repoOne]);
    const next = vi.fn();
    vi.mocked(lastLoadedRepositorySelector).mockReturnValue(
      repoOne as unknown as ReturnType<typeof lastLoadedRepositorySelector>
    );

    branchListMiddleware(storeApi)(next)(
      loadRepositoryFulfilled(repoOne, "req-cold-start")
    );

    expect(loreBranchList).toHaveBeenCalledWith({
      repositoryId: "repo-1",
      path: "/repo",
      force: true,
      background: true,
      location: "local",
      operation: expect.any(String),
    });
    expect(loreBranchList).toHaveBeenCalledWith({
      repositoryId: "repo-1",
      path: "/repo",
      force: false,
      location: "remote",
      remoteScope: "mine",
      operation: expect.any(String),
      showDeferredProgress: true,
    });
  });

  // An import fulfils for a repo that isn't the active one, so counting it as a
  // first load would refresh an unchanged branch set on every import.
  it("ignores a non-activating import, then refreshes that repo when it is opened", () => {
    const { storeApi } = makeStoreApi([]);
    const next = vi.fn();
    vi.mocked(lastLoadedRepositorySelector).mockReturnValue(
      repoOne as unknown as ReturnType<typeof lastLoadedRepositorySelector>
    );

    const dispatchAction = branchListMiddleware(storeApi)(next);
    dispatchAction(importRepositoryFulfilled(repoTwo, "req-import"));

    expect(loreBranchList).not.toHaveBeenCalled();

    vi.mocked(lastLoadedRepositorySelector).mockReturnValue(
      repoTwo as unknown as ReturnType<typeof lastLoadedRepositorySelector>
    );
    dispatchAction(loadRepositoryFulfilled(repoTwo, "req-open"));

    expect(loreBranchList).toHaveBeenCalledWith({
      repositoryId: "repo-2",
      path: "/other-repo",
      force: true,
      background: true,
      location: "local",
      operation: expect.any(String),
    });
    expect(loreBranchList).toHaveBeenCalledWith({
      repositoryId: "repo-2",
      path: "/other-repo",
      force: false,
      location: "remote",
      remoteScope: "mine",
      operation: expect.any(String),
      showDeferredProgress: true,
    });
  });

  // The marker is set on dispatch, so a cancelled read must hand the turn back
  // or the repo stays unreconciled all session.
  it("refreshes again after the first refresh was cancelled", () => {
    const { storeApi } = makeStoreApi([]);
    const next = vi.fn();
    vi.mocked(lastLoadedRepositorySelector).mockReturnValue(
      repoOne as unknown as ReturnType<typeof lastLoadedRepositorySelector>
    );

    const dispatchAction = branchListMiddleware(storeApi)(next);
    dispatchAction(loadRepositoryFulfilled(repoOne, "req-1"));
    dispatchAction(
      loreBranchList.rejected(
        Object.assign(new Error("aborted"), { name: "AbortError" }),
        "req-refresh",
        { repositoryId: "repo-1", path: "/repo" }
      )
    );
    vi.mocked(loreBranchList).mockClear();

    dispatchAction(loadRepositoryFulfilled(repoOne, "req-2"));

    expect(loreBranchList).toHaveBeenCalledWith({
      repositoryId: "repo-1",
      path: "/repo",
      force: true,
      background: true,
      location: "local",
      operation: expect.any(String),
    });
    expect(loreBranchList).toHaveBeenCalledWith({
      repositoryId: "repo-1",
      path: "/repo",
      force: false,
      location: "remote",
      remoteScope: "mine",
      operation: expect.any(String),
      showDeferredProgress: true,
    });
  });

  it("does not retry after a genuine refresh failure", () => {
    const { storeApi } = makeStoreApi([]);
    const next = vi.fn();
    vi.mocked(lastLoadedRepositorySelector).mockReturnValue(
      repoOne as unknown as ReturnType<typeof lastLoadedRepositorySelector>
    );

    const dispatchAction = branchListMiddleware(storeApi)(next);
    dispatchAction(loadRepositoryFulfilled(repoOne, "req-1"));
    dispatchAction(
      loreBranchList.rejected(new Error("network down"), "req-refresh", {
        repositoryId: "repo-1",
        path: "/repo",
      })
    );
    vi.mocked(loreBranchList).mockClear();

    dispatchAction(loadRepositoryFulfilled(repoOne, "req-2"));

    expect(loreBranchList).not.toHaveBeenCalled();
  });

  it("refreshes when opening a second repo while another is already loaded", () => {
    // repoOne is open; repoTwo's first load must still count as initial.
    const { storeApi } = makeStoreApi([repoOne]);
    const next = vi.fn();
    vi.mocked(lastLoadedRepositorySelector).mockReturnValue(
      repoTwo as unknown as ReturnType<typeof lastLoadedRepositorySelector>
    );

    branchListMiddleware(storeApi)(next)(
      loadRepositoryFulfilled(repoTwo, "req-multi")
    );

    expect(loreBranchList).toHaveBeenCalledWith({
      repositoryId: "repo-2",
      path: "/other-repo",
      force: true,
      background: true,
      location: "local",
      operation: expect.any(String),
    });
    expect(loreBranchList).toHaveBeenCalledWith({
      repositoryId: "repo-2",
      path: "/other-repo",
      force: false,
      location: "remote",
      remoteScope: "mine",
      operation: expect.any(String),
      showDeferredProgress: true,
    });
  });

  it("sync forces both", () => {
    const { storeApi } = makeStoreApi([repoOne]);
    vi.mocked(lastLoadedRepositorySelector).mockReturnValue(
      repoOne as unknown as ReturnType<typeof lastLoadedRepositorySelector>
    );

    branchListMiddleware(storeApi)(vi.fn())(
      loreRevisionSync.fulfilled(undefined as never, "req-s", {
        path: "/repo",
      } as never)
    );

    expect(loreBranchList).toHaveBeenCalledWith(
      expect.objectContaining({ location: "local", force: true })
    );
    expect(loreBranchList).toHaveBeenCalledWith(
      expect.objectContaining({ location: "remote", force: true })
    );
  });

  it("turning remote on forces a remote listing", () => {
    const { storeApi } = makeStoreApi([repoOne]);
    vi.mocked(lastLoadedRepositorySelector).mockReturnValue(
      repoOne as unknown as ReturnType<typeof lastLoadedRepositorySelector>
    );
    const wasOff = { local: true, remote: false, archived: false };
    vi.mocked(storeApi.getState).mockReturnValueOnce({
      repositories: { list: listOf(repoOne) },
      global: { branchFilter: wasOff },
    } as unknown as RootState);

    branchListMiddleware(storeApi)(vi.fn())(setBranchFilter({ remote: true }));

    expect(loreBranchList).toHaveBeenCalledWith(
      expect.objectContaining({
        location: "remote",
        remoteScope: "mine",
        showDeferredProgress: true,
        force: true,
      })
    );
  });

  it("turning remote on makes repos opened earlier list remote on their next load", () => {
    let branchFilter = { local: true, remote: false, archived: false };
    const getState = vi.fn(
      () =>
        ({
          repositories: { list: listOf(repoOne, repoTwo) },
          global: { branchFilter },
        }) as unknown as RootState
    );
    const dispatch = thunkAwareDispatch(getState);
    const storeApi = { getState, dispatch } as unknown as MiddlewareAPI<
      AppDispatch,
      RootState
    >;
    const next = vi.fn((action: unknown) => {
      if (setBranchFilter.match(action as never)) {
        branchFilter = { ...branchFilter, remote: true };
      }
    });
    const run = branchListMiddleware(storeApi)(next);
    const loaded = (repo: SliceRepository) =>
      vi
        .mocked(lastLoadedRepositorySelector)
        .mockReturnValue(
          repo as unknown as ReturnType<typeof lastLoadedRepositorySelector>
        );

    loaded(repoOne);
    run(loadRepositoryFulfilled(repoOne, "req-a"));
    loaded(repoTwo);
    run(loadRepositoryFulfilled(repoTwo, "req-b"));
    run(setBranchFilter({ remote: true }));
    vi.mocked(loreBranchList).mockClear();

    loaded(repoOne);
    run(loadRepositoryFulfilled(repoOne, "req-a2"));

    expect(loreBranchList).toHaveBeenCalledWith(
      expect.objectContaining({
        repositoryId: "repo-1",
        location: "remote",
        remoteScope: "mine",
        showDeferredProgress: true,
        force: false,
      })
    );
  });

  it("turning remote off issues nothing", () => {
    const { storeApi } = makeStoreApi([repoOne]);
    vi.mocked(lastLoadedRepositorySelector).mockReturnValue(
      repoOne as unknown as ReturnType<typeof lastLoadedRepositorySelector>
    );

    branchListMiddleware(storeApi)(vi.fn())(setBranchFilter({ remote: false }));

    expect(loreBranchList).not.toHaveBeenCalled();
  });

  it("turning remote off cancels the loaded repository's running remote listing only", () => {
    const off = { local: true, remote: false, archived: false };
    const { storeApi } = makeStoreApi([repoOne], off);
    vi.mocked(lastLoadedRepositorySelector).mockReturnValue(
      repoOne as unknown as ReturnType<typeof lastLoadedRepositorySelector>
    );
    vi.mocked(storeApi.getState).mockReturnValueOnce({
      repositories: { list: listOf(repoOne) },
      global: { branchFilter: REMOTE_ON },
    } as unknown as RootState);
    const abortRemote = vi.fn();
    const abortLocal = vi.fn();
    const abortOtherRepo = vi.fn();
    const unregister = [
      registerCancellableRead("branchList", {
        abort: abortRemote,
        repositoryPath: "/repo",
        queueKey: "branchList:remote:repo-1",
      }),
      registerCancellableRead("branchList", {
        abort: abortLocal,
        repositoryPath: "/repo",
        queueKey: "branchList:local:repo-1",
      }),
      registerCancellableRead("branchList", {
        abort: abortOtherRepo,
        repositoryPath: "/other-repo",
        queueKey: "branchList:remote:repo-2",
      }),
    ];

    branchListMiddleware(storeApi)(vi.fn())(setBranchFilter({ remote: false }));
    for (const u of unregister) u();

    expect(abortRemote).toHaveBeenCalledTimes(1);
    expect(abortLocal).not.toHaveBeenCalled();
    expect(abortOtherRepo).not.toHaveBeenCalled();
  });

  it("first load lists remote throttled", () => {
    const { storeApi } = makeStoreApi([repoOne]);
    vi.mocked(lastLoadedRepositorySelector).mockReturnValue(
      repoOne as unknown as ReturnType<typeof lastLoadedRepositorySelector>
    );

    branchListMiddleware(storeApi)(vi.fn())(
      loadRepositoryFulfilled(repoOne, "req-first")
    );

    expect(loreBranchList).toHaveBeenCalledWith(
      expect.objectContaining({ location: "local", force: true })
    );
    expect(loreBranchList).toHaveBeenCalledWith(
      expect.objectContaining({ location: "remote", force: false })
    );
  });

  it("commit refreshes local only", () => {
    const { storeApi } = makeStoreApi([repoOne]);
    vi.mocked(lastLoadedRepositorySelector).mockReturnValue(
      repoOne as unknown as ReturnType<typeof lastLoadedRepositorySelector>
    );

    branchListMiddleware(storeApi)(vi.fn())(
      loreRevisionCommit.fulfilled(undefined as never, "req-c", {
        repositoryId: "repo-1",
      } as never)
    );

    expect(loreBranchList).toHaveBeenCalledWith(
      expect.objectContaining({ location: "local", force: true })
    );
    expect(loreBranchList).not.toHaveBeenCalledWith(
      expect.objectContaining({ location: "remote" })
    );
  });

  it("refreshes the branch list after a sync", () => {
    const { storeApi } = makeStoreApi([repoOne]);
    const next = vi.fn();
    vi.mocked(lastLoadedRepositorySelector).mockReturnValue(
      repoOne as unknown as ReturnType<typeof lastLoadedRepositorySelector>
    );

    branchListMiddleware(storeApi)(next)(
      loreRevisionSync.fulfilled(undefined as never, "req-3", {
        path: "/repo",
      } as never)
    );

    expect(loreBranchList).toHaveBeenCalledWith({
      repositoryId: "repo-1",
      path: "/repo",
      force: true,
      background: true,
      location: "local",
      operation: expect.any(String),
    });
    expect(loreBranchList).toHaveBeenCalledWith({
      repositoryId: "repo-1",
      path: "/repo",
      force: true,
      location: "remote",
      remoteScope: "mine",
      operation: expect.any(String),
      showDeferredProgress: true,
    });
  });

  // Without this, Branch Explorer stayed stale until Reload.
  it("refreshes the committed repository after a commit, not the active one", () => {
    const { storeApi } = makeStoreApi([repoOne, repoTwo]);
    const next = vi.fn();
    vi.mocked(lastLoadedRepositorySelector).mockReturnValue(
      repoTwo as unknown as ReturnType<typeof lastLoadedRepositorySelector>
    );

    branchListMiddleware(storeApi)(next)(
      loreRevisionCommit.fulfilled(undefined, "req-commit", {
        repositoryId: "repo-1",
        repositoryPath: "/repo",
        message: "first revision",
      })
    );

    expect(loreBranchList).toHaveBeenCalledWith({
      repositoryId: "repo-1",
      path: "/repo",
      force: true,
      background: true,
      location: "local",
      operation: expect.any(String),
    });
    expect(loreBranchList).not.toHaveBeenCalledWith(
      expect.objectContaining({ location: "remote" })
    );
  });

  // Scan order would hit the stale Missing entry listed first; main refuses
  // its path and the branch list would stay stale after the commit.
  it("refreshes the loaded re-clone, not a stale Missing entry with the same id", () => {
    const staleMissing = {
      id: "repo-1",
      repositoryPath: "/repo-gone",
      isMissing: true,
    } as unknown as SliceRepository;
    const { storeApi } = makeStoreApi([staleMissing, repoOne]);
    const next = vi.fn();
    vi.mocked(lastLoadedRepositorySelector).mockReturnValue(
      repoOne as unknown as ReturnType<typeof lastLoadedRepositorySelector>
    );

    branchListMiddleware(storeApi)(next)(
      loreRevisionCommit.fulfilled(undefined, "req-commit-reclone", {
        repositoryId: "repo-1",
        repositoryPath: "/repo",
        message: "first revision",
      })
    );

    expect(loreBranchList).toHaveBeenCalledWith({
      repositoryId: "repo-1",
      path: "/repo",
      force: true,
      background: true,
      location: "local",
      operation: expect.any(String),
    });
    expect(loreBranchList).not.toHaveBeenCalledWith(
      expect.objectContaining({ location: "remote" })
    );
  });

  it("does not refresh after a failed commit", () => {
    const { storeApi } = makeStoreApi([repoOne]);
    const next = vi.fn();
    vi.mocked(lastLoadedRepositorySelector).mockReturnValue(
      repoOne as unknown as ReturnType<typeof lastLoadedRepositorySelector>
    );

    branchListMiddleware(storeApi)(next)(
      loreRevisionCommit.rejected(new Error("boom"), "req-commit-fail", {
        repositoryId: "repo-1",
        repositoryPath: "/repo",
        message: "first revision",
      })
    );

    expect(loreBranchList).not.toHaveBeenCalled();
  });

  it("refreshes the branch list on a branch-set mutation", () => {
    const { storeApi } = makeStoreApi([repoOne]);
    const next = vi.fn();
    vi.mocked(lastLoadedRepositorySelector).mockReturnValue(
      repoOne as unknown as ReturnType<typeof lastLoadedRepositorySelector>
    );

    branchListMiddleware(storeApi)(next)(
      loreBranchCreate.fulfilled(undefined, "req-4", {
        path: "/repo",
      } as never)
    );

    expect(loreBranchList).toHaveBeenCalledWith({
      repositoryId: "repo-1",
      path: "/repo",
      force: true,
      background: true,
      location: "local",
    });
    expect(loreBranchList).not.toHaveBeenCalledWith(
      expect.objectContaining({ location: "remote" })
    );
  });

  it("refreshes the branch list on a rejected branch create", () => {
    const { storeApi } = makeStoreApi([repoOne]);
    const next = vi.fn();
    vi.mocked(lastLoadedRepositorySelector).mockReturnValue(
      repoOne as unknown as ReturnType<typeof lastLoadedRepositorySelector>
    );

    branchListMiddleware(storeApi)(next)(
      loreBranchCreate.rejected(new Error("boom"), "req-5", {
        repositoryId: "repo-1",
        repositoryPath: "/repo",
      } as never)
    );

    expect(loreBranchList).toHaveBeenCalledWith({
      repositoryId: "repo-1",
      path: "/repo",
      force: true,
      background: true,
      location: "local",
    });
    expect(loreBranchList).not.toHaveBeenCalledWith(
      expect.objectContaining({ location: "remote" })
    );
  });

  // An in-flight create outlives a repo switch, so the refresh has to follow
  // the create's own repository, not whichever one is now open.
  it.each([
    [
      "fulfilled",
      () =>
        loreBranchCreate.fulfilled(undefined, "req-6", {
          repositoryId: "repo-1",
          repositoryPath: "/repo",
        } as never),
    ],
    [
      "rejected",
      () =>
        loreBranchCreate.rejected(new Error("boom"), "req-7", {
          repositoryId: "repo-1",
          repositoryPath: "/repo",
        } as never),
    ],
  ])(
    "refreshes the create's repository, not the active one (%s)",
    (_name, makeAction) => {
      const { storeApi } = makeStoreApi([repoOne, repoTwo]);
      const next = vi.fn();
      // The user opened repo-2 while the create for repo-1 was in flight.
      vi.mocked(lastLoadedRepositorySelector).mockReturnValue(
        repoTwo as unknown as ReturnType<typeof lastLoadedRepositorySelector>
      );

      branchListMiddleware(storeApi)(next)(makeAction());

      expect(loreBranchList).toHaveBeenCalledWith({
        repositoryId: "repo-1",
        path: "/repo",
        force: true,
        background: true,
        location: "local",
      });
      expect(loreBranchList).not.toHaveBeenCalledWith(
        expect.objectContaining({ location: "remote" })
      );
    }
  );

  // loreBranchArchive.fulfilled still triggers loreBranchList (the live
  // refresh), but no longer directly dispatches loreBranchListArchived. The
  // archived refresh now fires structurally when the subsequent
  // loreBranchListEnd prunes the archived branch from the live set.
  it("dispatches loreBranchList but not loreBranchListArchived directly after loreBranchArchive.fulfilled", () => {
    const { storeApi } = makeStoreApi([repoOne]);
    const next = vi.fn();
    vi.mocked(lastLoadedRepositorySelector).mockReturnValue(
      repoOne as unknown as ReturnType<typeof lastLoadedRepositorySelector>
    );

    branchListMiddleware(storeApi)(next)(
      loreBranchArchive.fulfilled(undefined as never, "req-archive", {
        repositoryPath: "/repo",
        branch: "feature-a",
        repositoryId: "repo-1",
      })
    );

    expect(loreBranchList).toHaveBeenCalledWith({
      repositoryId: "repo-1",
      path: "/repo",
      force: true,
      background: true,
      location: "local",
    });
    expect(loreBranchList).not.toHaveBeenCalledWith(
      expect.objectContaining({ location: "remote" })
    );
    // The old direct dispatch is gone; archived refresh comes from shrinkage.
    expect(loreBranchListArchived).not.toHaveBeenCalled();
  });

  it("reloads the archived list after archiving a branch that is only on the server", () => {
    const { storeApi } = makeStoreApi([repoOne]);
    vi.mocked(storeApi.getState).mockReturnValue({
      repositories: { list: listOf(repoOne) },
      global: { branchFilter: REMOTE_ON },
      branches: {
        list: {
          "repo-1": {
            local: { "b-main": { name: "main" } },
            remote: { "b-srv": { name: "server-only" } },
          },
        },
      },
    } as unknown as RootState);
    vi.mocked(lastLoadedRepositorySelector).mockReturnValue(
      repoOne as unknown as ReturnType<typeof lastLoadedRepositorySelector>
    );

    branchListMiddleware(storeApi)(vi.fn())(
      loreBranchArchive.fulfilled(undefined as never, "req-archive", {
        repositoryPath: "/repo",
        branch: "server-only",
        repositoryId: "repo-1",
      })
    );

    expect(loreBranchListArchived).toHaveBeenCalledWith({
      repositoryId: "repo-1",
      path: "/repo",
      force: true,
    });
  });

  describe("archived branch shrinkage detection", () => {
    it("dispatches loreBranchListArchived when a branch id disappears from the live set", () => {
      const before: IInitialStateType = {
        path: null,
        list: {
          "repo-1": {
            local: { "b-1": {} as never, "b-2": {} as never },
            remote: {},
            isListingBranches: false,
            lastFetchedBranchesIds: { local: ["b-1", "b-2"], remote: [] },
          },
        },
        selectedBranchId: null,
        _previousSelectedBranchId: null,
        defaultBranchName: "main",
        createBranchError: null,
        isSwitchingBranch: false,
        isMergingBranch: false,
        expectedConflictsCount: null,
        isPushingBranch: false,
        mergingFromBranchName: null,
      };
      // b-2 was pruned by the reducer
      const after: IInitialStateType = {
        ...before,
        list: {
          "repo-1": {
            local: { "b-1": {} as never },
            remote: {},
            isListingBranches: false,
            lastFetchedBranchesIds: { local: ["b-1"], remote: [] },
          },
        },
      };

      const { storeApi, dispatch, next } = makeStoreApiWithBranchDiff(
        [repoOne],
        before,
        after
      );
      vi.mocked(lastLoadedRepositorySelector).mockReturnValue(
        repoOne as unknown as ReturnType<typeof lastLoadedRepositorySelector>
      );

      branchListMiddleware(storeApi)(next)(
        makeBranchListEndAction("repo-1", LoreBranchLocation.LOCAL)
      );

      expect(loreBranchListArchived).toHaveBeenCalledWith({
        repositoryId: "repo-1",
        path: "/repo",
        force: true,
      });
      expect(dispatch).toHaveBeenCalledWith(
        expect.objectContaining({ type: "lore/branchListArchived/mock" })
      );
    });

    // Proves the local-archive flow still results in loreBranchListArchived
    // via shrinkage, even though the direct loreBranchArchive.fulfilled
    // matcher was removed. The chain: archive → loreBranchList refresh →
    // loreBranchListEnd prunes the archived branch → shrinkage detected →
    // loreBranchListArchived dispatched.
    it("covers the local-archive case via shrinkage (supersedes the old direct matcher)", () => {
      // Simulate the loreBranchListEnd that follows a local archive: the
      // archived branch "b-archived" was in the live set before, and the
      // reducer pruned it.
      const before: IInitialStateType = {
        path: null,
        list: {
          "repo-1": {
            local: {
              "b-main": {} as never,
              "b-archived": {} as never,
            },
            remote: {},
            isListingBranches: false,
            lastFetchedBranchesIds: {
              local: ["b-main", "b-archived"],
              remote: [],
            },
          },
        },
        selectedBranchId: null,
        _previousSelectedBranchId: null,
        defaultBranchName: "main",
        createBranchError: null,
        isSwitchingBranch: false,
        isMergingBranch: false,
        expectedConflictsCount: null,
        isPushingBranch: false,
        mergingFromBranchName: null,
      };
      const after: IInitialStateType = {
        ...before,
        list: {
          "repo-1": {
            local: { "b-main": {} as never },
            remote: {},
            isListingBranches: false,
            lastFetchedBranchesIds: { local: ["b-main"], remote: [] },
          },
        },
      };

      const { storeApi, next } = makeStoreApiWithBranchDiff(
        [repoOne],
        before,
        after
      );
      vi.mocked(lastLoadedRepositorySelector).mockReturnValue(
        repoOne as unknown as ReturnType<typeof lastLoadedRepositorySelector>
      );

      branchListMiddleware(storeApi)(next)(
        makeBranchListEndAction("repo-1", LoreBranchLocation.LOCAL)
      );

      expect(loreBranchListArchived).toHaveBeenCalledWith({
        repositoryId: "repo-1",
        path: "/repo",
        force: true,
      });
    });

    it("shrink check compares only the location whose END arrived", () => {
      const base = {
        path: null,
        selectedBranchId: null,
        _previousSelectedBranchId: null,
      } as unknown as IInitialStateType;
      const before = {
        ...base,
        list: {
          "repo-1": {
            local: { "b-local-only": {} as never },
            remote: { "b-remote": {} as never },
            isListingBranches: false,
            lastFetchedBranchesIds: { local: [], remote: ["b-remote"] },
          },
        },
      } as IInitialStateType;
      const after = {
        ...base,
        list: {
          "repo-1": {
            local: { "b-local-only": {} as never },
            remote: {},
            isListingBranches: false,
            lastFetchedBranchesIds: { local: [], remote: ["b-remote"] },
          },
        },
      } as IInitialStateType;
      const { storeApi, next } = makeStoreApiWithBranchDiff(
        [repoOne],
        before,
        after
      );
      vi.mocked(lastLoadedRepositorySelector).mockReturnValue(
        repoOne as unknown as ReturnType<typeof lastLoadedRepositorySelector>
      );

      branchListMiddleware(storeApi)(next)(
        makeBranchListEndAction("repo-1", LoreBranchLocation.LOCAL)
      );

      expect(loreBranchListArchived).not.toHaveBeenCalled();
    });

    it("a remote END that dropped a remote branch refreshes tombstones", () => {
      const base = {
        path: null,
        selectedBranchId: null,
        _previousSelectedBranchId: null,
      } as unknown as IInitialStateType;
      const repoState = (remote: Record<string, never>) => ({
        ...base,
        list: {
          "repo-1": {
            local: { "b-local": {} as never },
            remote,
            isListingBranches: false,
            lastFetchedBranchesIds: { local: ["b-local"], remote: [] },
          },
        },
      });
      const { storeApi, next } = makeStoreApiWithBranchDiff(
        [repoOne],
        repoState({ "b-remote": {} as never }) as IInitialStateType,
        repoState({}) as IInitialStateType
      );
      vi.mocked(lastLoadedRepositorySelector).mockReturnValue(
        repoOne as unknown as ReturnType<typeof lastLoadedRepositorySelector>
      );

      branchListMiddleware(storeApi)(next)(
        makeBranchListEndAction("repo-1", LoreBranchLocation.REMOTE)
      );

      expect(loreBranchListArchived).toHaveBeenCalledTimes(1);
    });

    it("does not dispatch loreBranchListArchived when the live set stays the same or grows", () => {
      const before: IInitialStateType = {
        path: null,
        list: {
          "repo-1": {
            local: { "b-1": {} as never },
            remote: {},
            isListingBranches: false,
            lastFetchedBranchesIds: { local: ["b-1"], remote: [] },
          },
        },
        selectedBranchId: null,
        _previousSelectedBranchId: null,
        defaultBranchName: "main",
        createBranchError: null,
        isSwitchingBranch: false,
        isMergingBranch: false,
        expectedConflictsCount: null,
        isPushingBranch: false,
        mergingFromBranchName: null,
      };
      // A new branch appeared; no shrinkage.
      const after: IInitialStateType = {
        ...before,
        list: {
          "repo-1": {
            local: { "b-1": {} as never, "b-new": {} as never },
            remote: {},
            isListingBranches: false,
            lastFetchedBranchesIds: { local: ["b-1", "b-new"], remote: [] },
          },
        },
      };

      const { storeApi, next } = makeStoreApiWithBranchDiff(
        [repoOne],
        before,
        after
      );
      vi.mocked(lastLoadedRepositorySelector).mockReturnValue(
        repoOne as unknown as ReturnType<typeof lastLoadedRepositorySelector>
      );

      branchListMiddleware(storeApi)(next)(
        makeBranchListEndAction("repo-1", LoreBranchLocation.LOCAL)
      );

      expect(loreBranchListArchived).not.toHaveBeenCalled();
    });

    // On the very first branch list fetch, lastFetchedBranchesIds is absent
    // and loreBranchListEnd returns early without pruning. The middleware must
    // not false-positive on this "empty → populated" transition.
    it("does not dispatch loreBranchListArchived on initial load (no lastFetchedBranchesIds)", () => {
      // No prior branch state for this repo — simulates the first-ever fetch.
      const before: IInitialStateType = {
        path: null,
        list: {},
        selectedBranchId: null,
        _previousSelectedBranchId: null,
        defaultBranchName: "main",
        createBranchError: null,
        isSwitchingBranch: false,
        isMergingBranch: false,
        expectedConflictsCount: null,
        isPushingBranch: false,
        mergingFromBranchName: null,
      };
      const after: IInitialStateType = {
        ...before,
        list: {
          "repo-1": {
            local: { "b-1": {} as never },
            remote: {},
            isListingBranches: false,
            lastFetchedBranchesIds: { local: ["b-1"], remote: [] },
          },
        },
      };

      const { storeApi, next } = makeStoreApiWithBranchDiff(
        [repoOne],
        before,
        after
      );
      vi.mocked(lastLoadedRepositorySelector).mockReturnValue(
        repoOne as unknown as ReturnType<typeof lastLoadedRepositorySelector>
      );

      branchListMiddleware(storeApi)(next)(
        makeBranchListEndAction("repo-1", LoreBranchLocation.LOCAL)
      );

      expect(loreBranchListArchived).not.toHaveBeenCalled();
    });

    // An in-flight loreBranchListEnd for repo A arriving after the user has
    // switched to repo B: main refuses a branchList for any repository but the
    // loaded one, so the archived fetch for A must not be sent at all — and
    // must not be redirected to B either.
    it("skips the archived fetch when shrinkage is detected for a repo that is no longer loaded", () => {
      const before: IInitialStateType = {
        path: null,
        list: {
          "repo-1": {
            local: { "b-1": {} as never, "b-2": {} as never },
            remote: {},
            isListingBranches: false,
            lastFetchedBranchesIds: { local: ["b-1", "b-2"], remote: [] },
          },
        },
        selectedBranchId: null,
        _previousSelectedBranchId: null,
        defaultBranchName: "main",
        createBranchError: null,
        isSwitchingBranch: false,
        isMergingBranch: false,
        expectedConflictsCount: null,
        isPushingBranch: false,
        mergingFromBranchName: null,
      };
      // b-2 was pruned by the reducer for repo-1
      const after: IInitialStateType = {
        ...before,
        list: {
          "repo-1": {
            local: { "b-1": {} as never },
            remote: {},
            isListingBranches: false,
            lastFetchedBranchesIds: { local: ["b-1"], remote: [] },
          },
        },
      };

      // Both repos are open, but repo-2 is the last-loaded (user switched to it).
      const { storeApi, dispatch, next } = makeStoreApiWithBranchDiff(
        [repoOne, repoTwo],
        before,
        after
      );
      // lastLoadedRepositorySelector returns repo-2, but the action is for repo-1.
      vi.mocked(lastLoadedRepositorySelector).mockReturnValue(
        repoTwo as unknown as ReturnType<typeof lastLoadedRepositorySelector>
      );

      branchListMiddleware(storeApi)(next)(
        makeBranchListEndAction("repo-1", LoreBranchLocation.LOCAL)
      );

      expect(loreBranchListArchived).not.toHaveBeenCalled();
      expect(next).toHaveBeenCalledTimes(1);
      expect(dispatch).not.toHaveBeenCalled();
    });

    it("skips the archived fetch when no repository is loaded", () => {
      const before: IInitialStateType = {
        path: null,
        list: {
          "repo-1": {
            local: { "b-1": {} as never, "b-2": {} as never },
            remote: {},
            isListingBranches: false,
            lastFetchedBranchesIds: { local: ["b-1", "b-2"], remote: [] },
          },
        },
        selectedBranchId: null,
        _previousSelectedBranchId: null,
        defaultBranchName: "main",
        createBranchError: null,
        isSwitchingBranch: false,
        isMergingBranch: false,
        expectedConflictsCount: null,
        isPushingBranch: false,
        mergingFromBranchName: null,
      };
      const after: IInitialStateType = {
        ...before,
        list: {
          "repo-1": {
            local: { "b-1": {} as never },
            remote: {},
            isListingBranches: false,
            lastFetchedBranchesIds: { local: ["b-1"], remote: [] },
          },
        },
      };

      const { storeApi, dispatch, next } = makeStoreApiWithBranchDiff(
        [repoOne],
        before,
        after
      );
      vi.mocked(lastLoadedRepositorySelector).mockReturnValue(undefined);

      branchListMiddleware(storeApi)(next)(
        makeBranchListEndAction("repo-1", LoreBranchLocation.LOCAL)
      );

      expect(loreBranchListArchived).not.toHaveBeenCalled();
      expect(dispatch).not.toHaveBeenCalled();
    });
  });
});

describe("[mine-scope] scope and identity wiring", () => {
  const repo = {
    id: "repo-1",
    repositoryPath: "/repo",
    isLocalOnly: false,
  } as unknown as SliceRepository;

  // getState returns `before` until next() runs, then `after`.
  const run = (
    action: UnknownAction,
    before: { filter: object; user?: string },
    after: { filter: object; user?: string }
  ) => {
    let reduced = false;
    const snapshot = () => (reduced ? after : before);
    const loaded = () =>
      ({
        ...repo,
        currentUser: snapshot().user ? { id: snapshot().user, name: "" } : null,
      }) as unknown as ReturnType<typeof lastLoadedRepositorySelector>;
    vi.mocked(lastLoadedRepositorySelector).mockImplementation(loaded);
    const getState = vi.fn(
      () =>
        ({
          repositories: { list: listOf(repo) },
          global: { branchFilter: snapshot().filter },
          branches: { list: {} },
        }) as unknown as RootState
    );
    const storeApi = {
      getState,
      dispatch: thunkAwareDispatch(getState),
    } as unknown as MiddlewareAPI<AppDispatch, RootState>;
    vi.mocked(loreBranchList).mockClear();
    branchListMiddleware(storeApi)(() => {
      reduced = true;
    })(action);
  };
  const mine = { ...REMOTE_ON, remoteScope: "mine" };
  const all = { ...REMOTE_ON, remoteScope: "all" };

  it("[mine-scope] Mine to All forces a full remote listing", () => {
    run(
      setBranchFilter({ remoteScope: "all" }),
      { filter: mine },
      { filter: all }
    );
    expect(loreBranchList).toHaveBeenCalledTimes(1);
    expect(loreBranchList).toHaveBeenCalledWith(
      expect.objectContaining({
        location: "remote",
        remoteScope: "all",
        force: true,
      })
    );
  });

  it("[mine-scope] All to Mine cancels the full listing's queue and lists mine", () => {
    const fullAbort = vi.fn();
    const mineAbort = vi.fn();
    const unregisterFull = registerCancellableRead("branchList", {
      abort: fullAbort,
      repositoryPath: "/repo",
      queueKey: "branchList:remote:repo-1",
    });
    const unregisterMine = registerCancellableRead("branchList", {
      abort: mineAbort,
      repositoryPath: "/repo",
      queueKey: "branchList:remote:repo-1:mine",
    });
    run(
      setBranchFilter({ remoteScope: "mine" }),
      { filter: all },
      { filter: mine }
    );
    unregisterFull();
    unregisterMine();
    expect(fullAbort).toHaveBeenCalledTimes(1);
    expect(mineAbort).not.toHaveBeenCalled();
    expect(loreBranchList).toHaveBeenCalledWith(
      expect.objectContaining({
        location: "remote",
        remoteScope: "mine",
        force: true,
      })
    );
  });

  it("[mine-scope] lists mine once the signed-in user becomes known", () => {
    run(
      { type: "test/userResolved" },
      { filter: mine },
      { filter: mine, user: "me" }
    );
    expect(loreBranchList).toHaveBeenCalledTimes(1);
    expect(loreBranchList).toHaveBeenCalledWith(
      expect.objectContaining({ location: "remote", remoteScope: "mine" })
    );
  });

  it("[mine-scope] does not relist when the user was already known or the scope is All", () => {
    run(
      { type: "test/other" },
      { filter: mine, user: "me" },
      { filter: mine, user: "me" }
    );
    run(
      { type: "test/userResolved" },
      { filter: all },
      { filter: all, user: "me" }
    );
    expect(loreBranchList).not.toHaveBeenCalled();
  });
});

describe("[mine-scope] remote listing settles with the scope selected", () => {
  const MINE = { ...REMOTE_ON, remoteScope: "mine" };
  const ALL = { ...REMOTE_ON, remoteScope: "all" };
  const arg = { path: "/repo", repositoryId: "repo-1" };
  const ME_USER = { id: "me", name: "Me" };

  // One middleware instance over mutable state, so a sequence of actions sees
  // what the reducers would have written between them.
  const setup = (
    repoFields: Partial<SliceRepository>,
    filter: object = MINE
  ) => {
    const state = {
      repo: {
        id: "repo-1",
        repositoryPath: "/repo",
        isLocalOnly: false,
        ...repoFields,
      } as SliceRepository,
      filter,
    };
    vi.mocked(lastLoadedRepositorySelector).mockImplementation(
      () => state.repo as ReturnType<typeof lastLoadedRepositorySelector>
    );
    const getState = vi.fn(
      () =>
        ({
          repositories: { list: listOf(state.repo) },
          global: { branchFilter: state.filter },
          branches: { list: {} },
        }) as unknown as RootState
    );
    const dispatch = thunkAwareDispatch(getState);
    // Applied as the reducer would, between the middleware's before/after reads.
    let reduce: (() => void) | undefined;
    const handle = branchListMiddleware({
      getState,
      dispatch,
    } as unknown as MiddlewareAPI<AppDispatch, RootState>)(() => reduce?.());
    vi.mocked(loreBranchList).mockClear();
    const send = (action: unknown, reducer?: () => void) => {
      reduce = reducer;
      handle(action as UnknownAction);
    };
    const remoteCalls = () =>
      vi
        .mocked(loreBranchList)
        .mock.calls.map(([a]) => a)
        .filter((a) => a.location === "remote");
    return { state, send, dispatch, remoteCalls };
  };

  const mineDeferred = () =>
    loreBranchList.fulfilled(REMOTE_LISTING_DEFERRED, "list-1", {
      ...arg,
      location: "remote",
      remoteScope: "mine",
      force: true,
    });

  it("waits while the identity lookup is still running", () => {
    const { send, remoteCalls } = setup({ currentUserRequestId: "who-1" });
    send(mineDeferred());
    expect(remoteCalls()).toHaveLength(0);
  });

  it("lists the full remote once the lookup fulfils with no user", () => {
    const { state, send, remoteCalls } = setup({
      currentUserRequestId: "who-1",
    });
    send(mineDeferred());
    state.repo = {
      ...state.repo,
      currentUser: null,
      currentUserRequestId: undefined,
    };
    send(loreResolveCurrentUser.fulfilled(null, "who-1", arg));
    expect(remoteCalls()).toEqual([
      expect.objectContaining({ remoteScope: "all", force: true }),
    ]);
    expect(state.filter).toBe(MINE);
  });

  it("lists the full remote once the lookup rejects", () => {
    const { state, send, remoteCalls } = setup({
      currentUserRequestId: "who-1",
    });
    send(mineDeferred());
    state.repo = { ...state.repo, currentUserRequestId: undefined };
    send(loreResolveCurrentUser.rejected(new Error("offline"), "who-1", arg));
    expect(remoteCalls()).toEqual([
      expect.objectContaining({ remoteScope: "all", force: true }),
    ]);
  });

  it("lists the full remote at once when no lookup is running", () => {
    const { send, remoteCalls } = setup({ currentUser: null });
    send(mineDeferred());
    expect(remoteCalls()).toEqual([
      expect.objectContaining({ remoteScope: "all" }),
    ]);
  });

  it("relists as Mine and drops the full-listing entries once a user is known", async () => {
    const { state, send, dispatch, remoteCalls } = setup({ currentUser: null });
    send(mineDeferred());
    vi.mocked(loreBranchList).mockClear();

    send({ type: "test/userResolved" }, () => {
      state.repo = { ...state.repo, currentUser: { id: "me", name: "Me" } };
    });
    expect(remoteCalls()).toEqual([
      expect.objectContaining({ remoteScope: "mine" }),
    ]);
    await Promise.resolve();
    await Promise.resolve();
    expect(dispatch).toHaveBeenCalledWith(
      remoteFullListingEntriesDropped({ repositoryId: "repo-1" })
    );
  });

  it("relists a deferred first-load Mine listing with All saved once the user is known", () => {
    const { state, send, remoteCalls } = setup(
      { currentUserRequestId: "who-1" },
      ALL
    );
    send(mineDeferred());
    send(loreResolveCurrentUser.fulfilled(ME_USER, "who-1", arg), () => {
      state.repo = {
        ...state.repo,
        currentUser: ME_USER,
        currentUserRequestId: undefined,
      };
    });
    expect(remoteCalls()).toEqual([
      expect.objectContaining({ remoteScope: "mine" }),
    ]);
  });

  describe("a checkout that cancels a remote listing", () => {
    const switchArg = {
      repositoryPath: "/repo",
      repositoryId: "repo-1",
      branch: "b",
    } as Parameters<typeof loreBranchSwitch>[0];
    const checkoutCancellingRemote = (send: (a: unknown) => void) => {
      send(loreBranchSwitch.pending("switch-1", switchArg));
      send(
        loreBranchList.rejected(
          Object.assign(new Error("aborted"), { name: "AbortError" }),
          "list-2",
          { ...arg, location: "remote", remoteScope: "all" }
        )
      );
    };

    it("retries as All while All is selected", () => {
      const { send, remoteCalls } = setup({ currentUser: null }, ALL);
      checkoutCancellingRemote(send);
      send(
        loreBranchSwitch.fulfilled(undefined as never, "switch-1", switchArg)
      );
      expect(remoteCalls()).toEqual([
        expect.objectContaining({ remoteScope: "all", force: true }),
      ]);
    });

    it("retries as All when the filter changed to All during the checkout", () => {
      const { state, send, remoteCalls } = setup(
        { currentUser: { id: "me", name: "Me" } },
        MINE
      );
      checkoutCancellingRemote(send);
      state.filter = ALL;
      send(
        loreBranchSwitch.fulfilled(undefined as never, "switch-1", switchArg)
      );
      expect(remoteCalls()).toEqual([
        expect.objectContaining({ remoteScope: "all", force: true }),
      ]);
    });
  });
});
