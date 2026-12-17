// SPDX-FileCopyrightText: 2026 Epic Games, Inc.
// SPDX-License-Identifier: MIT

import { LoreBranchLocation } from "@lore-vcs/sdk/types/enums";
import {
  type Middleware,
  type MiddlewareAPI,
  type UnknownAction,
} from "@reduxjs/toolkit";
import { openOperation } from "@renderer/observability/operation";
import {
  fromOperationRef,
  toOperationRef,
} from "@renderer/observability/operationRefs";
import {
  branchListQueueKey,
  REMOTE_LISTING_DEFERRED,
  type BranchListLocation,
} from "@renderer/utils/branchListScope";
import { cancelReads } from "@renderer/utils/loreReadCancellation";

import {
  branchListRefreshOutcome,
  branchListRefreshRule,
  dispatchBranchListRefresh,
  dispatchCurrentBranchRefresh,
  forgetInFlightListings,
  type BranchListTrigger,
} from "./branchListRefreshRules";
import { createSessionLoadedRepository } from "./sessionLoadedRepository";
import { loreBranchArchive } from "../actions/loreBranchArchive";
import { loreBranchCreate } from "../actions/loreBranchCreate";
import {
  loreBranchList,
  remoteBranchListMineQueueKey,
} from "../actions/loreBranchList";
import { loreBranchListArchived } from "../actions/loreBranchListArchived";
import { loreBranchMerge } from "../actions/loreBranchMerge";
import { loreBranchPush } from "../actions/loreBranchPush";
import { loreBranchSwitch } from "../actions/loreBranchSwitch";
import { loreLoadRepository } from "../actions/loreLoadRepository";
import { loreResolveCurrentUser } from "../actions/loreResolveCurrentUser";
import { loreRevisionCommit } from "../actions/loreRevisionCommit";
import { loreRevisionSync } from "../actions/loreRevisionSync";
import {
  branchFilterSelector,
  isRemoteBranchListingEnabledSelector,
} from "../selectors/branchFilterSelector";
import {
  lastLoadedRepositoryIdSelector,
  lastLoadedRepositorySelector,
} from "../selectors/lastLoadedRepositorySelector";
import {
  loreBranchListEnd,
  remoteFullListingEntriesDropped,
} from "../slices/branchesSlice";
import { setBranchFilter } from "../slices/globalSlice";
import {
  getRepositoryEntryKey,
  type SliceRepository,
} from "../slices/repositoriesSlice";

import type { AppDispatch, RootState } from "../store";
import type { OperationHandle } from "@renderer/observability/operation";

function isServerOnlyBranch(
  state: RootState,
  repositoryId: string,
  name: string
): boolean {
  const repo = state.branches.list[repositoryId];
  if (!repo) return false;
  const named = (entries: Record<string, { name: string }>) =>
    Object.values(entries).some((b) => b.name === name);
  if (named(repo.local)) return false;
  // The "mine" listing omits other users' branches, so absence from the
  // remote half proves nothing there.
  return (
    named(repo.remote) || branchFilterSelector(state).remoteScope === "mine"
  );
}

// Null when there is no lastFetchedBranchesIds yet: an initial load has no
// baseline to diff against.
function liveBranchIds(
  state: RootState,
  repositoryId: string,
  location: BranchListLocation
): Set<string> | null {
  const repo = state.branches.list[repositoryId];
  if (!repo || !repo.lastFetchedBranchesIds) return null;
  return new Set(Object.keys(repo[location]));
}

function repositoryById(
  state: RootState,
  repositoryId: string
): SliceRepository | null {
  // A stale Missing clone shares its id with a live re-clone; prefer the
  // loaded entry since main refuses a branch list for any other path.
  const loaded = lastLoadedRepositorySelector(state);
  if (loaded && loaded.id === repositoryId) return loaded;
  for (const repo of Object.values(state.repositories.list)) {
    if (repo && repo.id === repositoryId) return repo;
  }
  return null;
}

type BranchListRequest = Parameters<typeof loreBranchList>[0];

function repositoryByPath(
  state: RootState,
  repositoryPath: string
): SliceRepository | undefined {
  return state.repositories.list[
    getRepositoryEntryKey({ repositoryPath } as SliceRepository)
  ];
}

// A lookup in flight may still name the user; otherwise no user is coming.
function isCurrentUserPending(repo: SliceRepository | undefined): boolean {
  return !repo?.currentUser?.id && repo?.currentUserRequestId !== undefined;
}

function refreshTrigger(
  action: UnknownAction,
  ctx: {
    isFirstLoadThisSession: boolean;
    isCommit: boolean;
    createdRepositoryId: string | null;
  }
): BranchListTrigger | null {
  if (ctx.isFirstLoadThisSession) return "firstLoad";
  if (ctx.createdRepositoryId !== null) return "create";
  if (ctx.isCommit) return "commit";
  if (loreBranchArchive.fulfilled.match(action)) return "archive";
  if (loreBranchMerge.fulfilled.match(action)) return "merge";
  if (loreBranchPush.fulfilled.match(action)) return "push";
  if (loreRevisionSync.fulfilled.match(action)) return "sync";
  return null;
}

// Only a sync, a commit and a session's first load are measured; the other
// refresh triggers stay unattributed.
function refreshOperation(
  action: UnknownAction,
  isFirstLoad: boolean
): OperationHandle | undefined {
  if (isFirstLoad) return openOperation("branchesList", "startup");
  if (
    loreRevisionSync.fulfilled.match(action) ||
    loreRevisionCommit.fulfilled.match(action)
  ) {
    // Read now: the writer settles its operation once this dispatch returns,
    // after which the ref no longer resolves.
    return openOperation("branchesList", "postWrite", {
      cause: fromOperationRef(action.meta.arg.operation),
    });
  }
  return undefined;
}

export const branchListMiddleware: Middleware = (
  storeApi: MiddlewareAPI<AppDispatch, RootState>
) => {
  // Session-scoped, not derived from the persisted repositories.list — on a
  // cold start that read every repo as already-open, so the equally-persisted
  // branch list was never reconciled.
  const refreshedRepositoryKeys: Record<string, true> = Object.create(null);
  // A switch cancels the repository's running remote listing; once the switch
  // settles that listing is relisted, since nothing else would until a sync.
  const skippedRemoteRefreshKeys: Record<string, true> = Object.create(null);
  const forcedRemoteInFlightKeys: Record<string, true> = Object.create(null);
  const switchingPaths: Record<string, true> = Object.create(null);
  const remoteCancelledBySwitch: Record<string, true> = Object.create(null);
  const sessionLoaded = createSessionLoadedRepository(storeApi.getState);
  // Mine listings deferred while the identity lookup runs, by repository path.
  const deferredMineListings: Record<string, BranchListRequest> =
    Object.create(null);
  // Repositories whose remote half was listed in full because no user is
  // signed in; once one is known they are listed as Mine.
  const fullListedWithoutUser: Record<string, true> = Object.create(null);

  // Lists the remote the way the All scope does, so the branch list settles
  // with no signed-in user, without touching the saved Mine/All choice. With
  // All saved a startup never streams the full list, so it stays Mine-only.
  const listFullRemoteWithoutUser = (request: BranchListRequest): void => {
    const state = storeApi.getState();
    const loaded = lastLoadedRepositorySelector(state);
    const filter = branchFilterSelector(state);
    if (
      sessionLoaded.isUnloaded() ||
      loaded?.repositoryPath !== request.path ||
      loaded.currentUser?.id ||
      !filter.remote ||
      filter.remoteScope !== "mine"
    ) {
      return;
    }
    fullListedWithoutUser[request.path] = true;
    storeApi.dispatch(loreBranchList({ ...request, remoteScope: "all" }));
  };

  return (next) => async (unknownAction) => {
    const action = unknownAction as UnknownAction;

    // Keyed per repo so a second repo opened this session still refreshes.
    // activate:false imports fulfil for a repo that isn't the active one, so
    // counting them would refresh an unchanged branch set.
    const loadedAction = loreLoadRepository.fulfilled.match(action)
      ? (action as ReturnType<typeof loreLoadRepository.fulfilled>)
      : null;
    const loadedRepositoryKey =
      loadedAction && loadedAction.meta.arg.activate !== false
        ? getRepositoryEntryKey(loadedAction.payload)
        : null;

    // Snapshot live branch ids before the reducer prunes. Null when the repo
    // has no prior baseline (initial load) — no diff is possible or wanted.
    let prevIds: Set<string> | null = null;
    let branchListEndRepoId: string | null = null;
    // Only the location whose END arrived is compared: the other one was not
    // re-listed, so its ids can't have shrunk.
    let endLocation: BranchListLocation = "local";
    if (loreBranchListEnd.match(action)) {
      branchListEndRepoId = action.payload.metadata.repositoryId;
      endLocation =
        action.payload.event?.data.location === LoreBranchLocation.LOCAL
          ? "local"
          : "remote";
      prevIds = liveBranchIds(
        storeApi.getState(),
        branchListEndRepoId,
        endLocation
      );
    }

    const previousFilter = setBranchFilter.match(action)
      ? branchFilterSelector(storeApi.getState())
      : null;
    const wasRemoteOn = previousFilter?.remote ?? false;

    // A server-only branch leaves no live listing (the archive drops it from remote
    // at once), so the shrink check below never sees it; reload its tombstone here.
    const serverOnlyArchive =
      loreBranchArchive.fulfilled.match(action) &&
      isServerOnlyBranch(
        storeApi.getState(),
        action.meta.arg.repositoryId,
        action.meta.arg.branch
      )
        ? action.meta.arg
        : null;

    const loadedBefore = lastLoadedRepositorySelector(storeApi.getState());

    next(action);
    sessionLoaded.observe(action);

    // The mine listing waits for the signed-in user; list once it is known.
    // A deferred one is relisted with All saved too: a first load lists Mine.
    const loadedNow = lastLoadedRepositorySelector(storeApi.getState());
    const userNow = loadedNow?.currentUser?.id;
    if (
      loadedNow &&
      userNow &&
      loadedBefore?.id === loadedNow.id &&
      !loadedBefore.currentUser?.id &&
      (branchFilterSelector(storeApi.getState()).remoteScope === "mine" ||
        deferredMineListings[loadedNow.repositoryPath]) &&
      isRemoteBranchListingEnabledSelector(storeApi.getState())
    ) {
      delete deferredMineListings[loadedNow.repositoryPath];
      const listed = dispatchBranchListRefresh(
        storeApi.dispatch,
        loadedNow,
        branchListRefreshRule("scopeMine"),
        { background: true }
      );
      if (fullListedWithoutUser[loadedNow.repositoryPath]) {
        delete fullListedWithoutUser[loadedNow.repositoryPath];
        const repositoryId = loadedNow.id;
        void Promise.resolve(listed).then(() => {
          if (branchFilterSelector(storeApi.getState()).remoteScope !== "mine")
            return;
          storeApi.dispatch(remoteFullListingEntriesDropped({ repositoryId }));
        });
      }
    }

    if (
      loreBranchList.fulfilled.match(action) &&
      action.payload === REMOTE_LISTING_DEFERRED
    ) {
      const request = action.meta.arg;
      if (
        isCurrentUserPending(
          repositoryByPath(storeApi.getState(), request.path)
        )
      ) {
        deferredMineListings[request.path] = request;
      } else {
        listFullRemoteWithoutUser(request);
      }
    }
    if (
      loreResolveCurrentUser.fulfilled.match(action) ||
      loreResolveCurrentUser.rejected.match(action)
    ) {
      const { path } = action.meta.arg;
      const deferred = deferredMineListings[path];
      const repo = repositoryByPath(storeApi.getState(), path);
      if (deferred && !isCurrentUserPending(repo)) {
        delete deferredMineListings[path];
        if (!repo?.currentUser?.id) listFullRemoteWithoutUser(deferred);
      }
    }

    // Turning Remote on lists it at once; turning it off issues nothing.
    if (
      setBranchFilter.match(action) &&
      action.payload.remote &&
      !wasRemoteOn
    ) {
      // Repos opened earlier listed local only; their next load must run
      // firstLoad again so remote is listed.
      for (const key of Object.keys(refreshedRepositoryKeys)) {
        delete refreshedRepositoryKeys[key];
      }
      const loaded = sessionLoaded.isUnloaded()
        ? undefined
        : lastLoadedRepositorySelector(storeApi.getState());
      if (loaded) {
        refreshedRepositoryKeys[getRepositoryEntryKey(loaded)] = true;
        if (isRemoteBranchListingEnabledSelector(storeApi.getState())) {
          dispatchBranchListRefresh(
            storeApi.dispatch,
            loaded,
            branchListRefreshRule("remoteEnabled"),
            { background: true }
          );
        }
      }
    }

    // The remote half is no longer shown, so a listing still running only
    // holds a queue slot; on a large repository it can run for minutes.
    if (
      setBranchFilter.match(action) &&
      wasRemoteOn &&
      !branchFilterSelector(storeApi.getState()).remote
    ) {
      const loaded = lastLoadedRepositorySelector(storeApi.getState());
      if (loaded) {
        const remoteKeys = [
          branchListQueueKey("remote", loaded.id),
          remoteBranchListMineQueueKey(loaded.id),
        ];
        cancelReads(
          "branchList",
          (read) => !!read.queueKey && remoteKeys.includes(read.queueKey)
        );
        forgetInFlightListings(loaded.repositoryPath, "remote");
      }
    }

    // All lists every remote branch at once; Mine drops a full listing still
    // running, whose entries the scope no longer shows, and lists the user's own.
    const filter = branchFilterSelector(storeApi.getState());
    if (
      previousFilter?.remote &&
      filter.remote &&
      previousFilter.remoteScope !== filter.remoteScope
    ) {
      const loaded = lastLoadedRepositorySelector(storeApi.getState());
      if (loaded && isRemoteBranchListingEnabledSelector(storeApi.getState())) {
        if (filter.remoteScope === "mine") {
          const fullKey = branchListQueueKey("remote", loaded.id);
          cancelReads("branchList", (read) => read.queueKey === fullKey);
          forgetInFlightListings(loaded.repositoryPath, "remote");
        }
        dispatchBranchListRefresh(
          storeApi.dispatch,
          loaded,
          branchListRefreshRule(
            filter.remoteScope === "all" ? "scopeAll" : "scopeMine"
          ),
          { background: true }
        );
      }
    }

    if (
      serverOnlyArchive &&
      serverOnlyArchive.repositoryId ===
        lastLoadedRepositoryIdSelector(storeApi.getState())
    ) {
      storeApi.dispatch(
        loreBranchListArchived({
          repositoryId: serverOnlyArchive.repositoryId,
          path: serverOnlyArchive.repositoryPath,
          force: true,
        })
      );
    }

    if (loreBranchSwitch.pending.match(action)) {
      switchingPaths[action.meta.arg.repositoryPath] = true;
    }
    if (
      loreBranchList.rejected.match(action) &&
      action.error?.name === "AbortError" &&
      action.meta.arg.location === "remote" &&
      switchingPaths[action.meta.arg.path]
    ) {
      remoteCancelledBySwitch[action.meta.arg.path] = true;
    }
    if (
      loreBranchSwitch.fulfilled.match(action) ||
      loreBranchSwitch.rejected.match(action)
    ) {
      const { repositoryPath, repositoryId } = action.meta.arg;
      const wasCancelled = remoteCancelledBySwitch[repositoryPath];
      delete switchingPaths[repositoryPath];
      delete remoteCancelledBySwitch[repositoryPath];
      if (wasCancelled && sessionLoaded.isUnloaded()) {
        skippedRemoteRefreshKeys[
          getRepositoryEntryKey({ repositoryPath } as SliceRepository)
        ] = true;
      }
      const target =
        wasCancelled && !sessionLoaded.isUnloaded()
          ? repositoryById(storeApi.getState(), repositoryId)
          : null;
      if (target) {
        dispatchBranchListRefresh(
          storeApi.dispatch,
          target,
          // Not scopeMine: the retry follows the scope selected now, which may
          // have changed during the checkout.
          { local: "none", remote: "force", fullRemote: "always" },
          { background: true }
        );
      }
    }

    // An aborted refresh (repo switch/close) gives the repo's turn back, or it
    // stays unreconciled all session. Genuine failures keep the marker to
    // avoid a retry loop; mutations, sync and manual Reload still refresh.
    if (
      loreBranchList.rejected.match(action) &&
      action.error?.name === "AbortError"
    ) {
      forgetInFlightListings(action.meta.arg.path, action.meta.arg.location);
      const abortedKey = getRepositoryEntryKey({
        repositoryPath: action.meta.arg.path,
      } as SliceRepository);
      delete refreshedRepositoryKeys[abortedKey];
      // A cancelled forced remote listing must not spend the marker, or a
      // later reopen reuses the cached pre-sync list.
      if (
        forcedRemoteInFlightKeys[abortedKey] &&
        action.meta.arg.location === "remote"
      ) {
        skippedRemoteRefreshKeys[abortedKey] = true;
      }
    }

    // Archived is the complement of live: whenever a branch id disappears from
    // the live set, the archived tombstone list may have gained one. This
    // single condition covers local archive, remote archive pulled by sync, and
    // third-party deletions — without enumerating every cause.
    // Only for the loaded repository: an in-flight list for the previous one
    // can end after a switch, and main refuses a branchList for any repository
    // but the loaded one. Its tombstones catch up on the next shrink seen while
    // it is loaded again, since the archived fetch returns the full list.
    if (
      prevIds &&
      branchListEndRepoId &&
      branchListEndRepoId ===
        lastLoadedRepositoryIdSelector(storeApi.getState())
    ) {
      const nextIds = liveBranchIds(
        storeApi.getState(),
        branchListEndRepoId,
        endLocation
      );
      if (nextIds) {
        let shrank = false;
        for (const id of prevIds) {
          if (!nextIds.has(id)) {
            shrank = true;
            break;
          }
        }
        if (shrank) {
          const targetRepository = repositoryById(
            storeApi.getState(),
            branchListEndRepoId
          );
          if (targetRepository) {
            storeApi.dispatch(
              loreBranchListArchived({
                repositoryId: targetRepository.id,
                path: targetRepository.repositoryPath,
                force: true,
              })
            );
          }
        }
      }
    }

    // Refresh only when a branch entry can change; a session's first load
    // reconciles a rehydrated list. Switch/fs-change/stage leave entries untouched.
    const isFirstLoadThisSession =
      loadedRepositoryKey !== null &&
      !refreshedRepositoryKeys[loadedRepositoryKey];

    // Rejected too: a failed create can still have created the branch
    // (BRANCH_CREATE lands before later steps fail). The id comes from the
    // action because the user may have switched repos while it was in flight.
    const createdRepositoryId =
      loreBranchCreate.fulfilled.match(action) ||
      loreBranchCreate.rejected.match(action)
        ? action.meta.arg.repositoryId
        : null;

    // A commit moves the branch tip (or creates the branch in an empty repo);
    // Branch Explorer only sees new revisions through the listed tip.
    const isCommit = loreRevisionCommit.fulfilled.match(action);
    const targetRepositoryId =
      isCommit || loreBranchMerge.fulfilled.match(action)
        ? action.meta.arg.repositoryId
        : createdRepositoryId;

    const trigger = refreshTrigger(action, {
      isFirstLoadThisSession,
      isCommit,
      createdRepositoryId,
    });

    // Main refuses a branch list once the route is exited; the refresh would
    // only fail into a banner.
    if (trigger && sessionLoaded.isUnloaded()) {
      const skipped = targetRepositoryId
        ? repositoryById(storeApi.getState(), targetRepositoryId)
        : lastLoadedRepositorySelector(storeApi.getState());
      // Reopening must reconcile the list this skipped refresh would have fixed.
      if (skipped) {
        const skippedKey = getRepositoryEntryKey(skipped);
        delete refreshedRepositoryKeys[skippedKey];
        // firstLoad only throttles remote, which could hit the cache and miss
        // what this refresh would have forced.
        if (branchListRefreshRule(trigger).remote === "force") {
          skippedRemoteRefreshKeys[skippedKey] = true;
        }
      }
    }
    if (trigger && !sessionLoaded.isUnloaded()) {
      const repository = targetRepositoryId
        ? repositoryById(storeApi.getState(), targetRepositoryId)
        : lastLoadedRepositorySelector(storeApi.getState());
      if (repository) {
        // Set before dispatch so a load landing mid-stream cannot start a
        // second overlapping `force` refresh.
        const repositoryKey = getRepositoryEntryKey(repository);
        refreshedRepositoryKeys[repositoryKey] = true;
        const forceRemote =
          trigger === "firstLoad" && skippedRemoteRefreshKeys[repositoryKey];
        delete skippedRemoteRefreshKeys[repositoryKey];
        if (forceRemote) forcedRemoteInFlightKeys[repositoryKey] = true;
        const operation = refreshOperation(action, isFirstLoadThisSession);
        const refresh =
          trigger === "commit" || trigger === "merge"
            ? dispatchCurrentBranchRefresh
            : dispatchBranchListRefresh;
        const listed = refresh(
          storeApi.dispatch,
          repository,
          forceRemote
            ? branchListRefreshRule("sync")
            : branchListRefreshRule(trigger),
          {
            background: true,
            ...(operation && { operation: toOperationRef(operation) }),
          }
        );
        if (forceRemote) {
          const clear = () => {
            delete forcedRemoteInFlightKeys[repositoryKey];
          };
          void Promise.resolve(listed).then(clear, clear);
        }
        if (operation) {
          // Off screen, so there is no first paint to wait for.
          void Promise.resolve(listed).then(
            (finals) => operation.settle(branchListRefreshOutcome(finals)),
            () => operation.settle("error")
          );
        }
      }
    }
  };
};
