// SPDX-FileCopyrightText: 2026 Epic Games, Inc.
// SPDX-License-Identifier: MIT

import { LoreBranchLocation, LoreEventTag } from "@lore-vcs/sdk/types/enums";
import { createSelector } from "@reduxjs/toolkit";
import { getActiveOperation } from "@renderer/observability/activeOperations";
import { openOperation } from "@renderer/observability/operation";
import { toOperationRef } from "@renderer/observability/operationRefs";
import { loreBranchCreate } from "@renderer/state/actions/loreBranchCreate";
import { loreBranchRestore } from "@renderer/state/actions/loreBranchRestore";
import { loreBranchSwitch } from "@renderer/state/actions/loreBranchSwitch";
import { loreRevisionHistory } from "@renderer/state/actions/loreRevisionHistory";
import {
  branchListRefreshRule,
  dispatchBranchListRefresh,
} from "@renderer/state/middlewares/branchListRefreshRules";
import {
  archivedBranchesLoadedSelector,
  archivedBranchesSelector,
} from "@renderer/state/selectors/archivedBranchesSelector";
import {
  branchFilterSelector,
  isRemoteBranchListingEnabledSelector,
} from "@renderer/state/selectors/branchFilterSelector";
import { currentRevisionSelector } from "@renderer/state/selectors/currentRevisionSelector";
import { deriveRevisionTitle } from "@renderer/state/selectors/deriveRevisionTitle";
import { lastLoadedRepositoryEnabledRemoteBranchesSelector } from "@renderer/state/selectors/lastLoadedRepositoryBranchesSelectedFileSelector";
import {
  lastLoadedRepositoryBaseBranchesSelector,
  lastLoadedRepositoryCombinedBranchesSelector,
} from "@renderer/state/selectors/lastLoadedRepositoryCombinedBranches";
import {
  branchSelectorSlot,
  repositorySelectorSlot,
  selectRevisionsForBranch,
} from "@renderer/state/selectors/lastLoadedRepositoryRevisionsSelector";
import {
  lastLoadedRepositoryBranchListSelector,
  lastLoadedRepositoryBranchListStatusSelector,
  lastLoadedRepositoryIsLocalOnlySelector,
  lastLoadedRepositoryLocalBranchesSelector,
  lastLoadedRepositorySelector,
} from "@renderer/state/selectors/lastLoadedRepositorySelector";
import { setBranchFilter } from "@renderer/state/slices/globalSlice";
import { forEachBranchRevisions } from "@renderer/state/slices/revisionShards";
import {
  awaitLoreInvoke,
  isCancellation,
} from "@renderer/utils/awaitLoreInvoke";
import { branchCreateErrorMessage } from "@renderer/utils/branchCreateErrorMessage";
import { validateBranchName } from "@renderer/utils/branchNameValidation";
import i18nInstance from "@renderer/utils/i18n";
import {
  isReadScopeOpen,
  registerCancellableRead,
} from "@renderer/utils/loreReadCancellation";
import { whenRepositoryWritesIdle } from "@renderer/utils/repositoryWrites";
import { localOnlyAuthorName } from "@renderer/utils/resolveDisplayName";
import { requestUsers, splitUserIds } from "@renderer/utils/userInfoBatcher";
import {
  getErrorMessage,
  isRepositoryNotLoadedError,
} from "@shared/loreErrors";
import { ulid } from "ulid";

import { mapBranch } from "../repositoryProjection";
import {
  createBranchesUpdatedBinding,
  fileOpenedBinding,
  from,
  repositoryChangedBinding,
  repositoryClosedBinding,
  repositoryOpenedBinding,
} from "./bindings";
import { defineRendererDomain } from "./defineRendererDomain";
import {
  createRevisionsCohortBatcher,
  type RevisionsCohortBatcher,
} from "./revisionsCohortBatcher";

import type { RendererCommandHost } from "./defineRendererDomain";
import type {
  Branch,
  CommandInvocationContext,
  DataImplsFor,
  EventBindingsFor,
  HostCommandImplsFor,
  RepositoryCommands,
  RepositoryData,
  RepositoryEvents,
  Revision,
} from "@lore-vcs/desktop-plugins-sdk";
import type { LoreRevisionHistoryArgs } from "@lore-vcs/sdk/types/args";
import type { LoreRevisionHistoryEntryEventData } from "@lore-vcs/sdk/types/events";
import type { OperationHandle } from "@renderer/observability/operation";
import type { RevisionHistoryMetadata } from "@renderer/state/actions/loreRevisionHistory";
import type { BranchListRefreshRule } from "@renderer/state/middlewares/branchListRefreshRules";
import type { RootState } from "@renderer/state/store";
import type { MergedBranch } from "@renderer/utils/combineBranchListsByName";

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function activeRepoId(state: RootState): string | undefined {
  return state.repositories.list[state.repositories.lastLoadedRepositoryHash]
    ?.id;
}

// ---------------------------------------------------------------------------
// Data selector — current repository
// ---------------------------------------------------------------------------

const selectCurrentRepository = createSelector(
  [lastLoadedRepositorySelector],
  (repo): { path: string; name: string; localOnly: boolean } | null => {
    if (!repo?.repositoryPath) return null;
    return {
      path: repo.repositoryPath,
      name: repo.repositoryName ?? "",
      localOnly: Boolean(repo.isLocalOnly),
    };
  }
);

// Plucked so the selector recomputes only when the user object changes; the
// slice keeps its reference across reloads that resolve the same user. The
// value is restored from disk, so a malformed one is withheld from plugins.
const selectCurrentUser = createSelector(
  [(state: RootState) => lastLoadedRepositorySelector(state)?.currentUser],
  (user): { id: string; name: string } | null =>
    typeof user?.id === "string" && typeof user.name === "string" ? user : null
);

const selectRemoteBranchScope = (state: RootState): "mine" | "all" | null => {
  if (!isRemoteBranchListingEnabledSelector(state)) return null;
  return branchFilterSelector(state).remoteScope;
};

// ---------------------------------------------------------------------------
// Data selectors — branch count / names backed by shared selectors
// ---------------------------------------------------------------------------

// Derive count from the shared base-branches selector so the domain doesn't
// duplicate the personal-filter + merge logic.
const selectBranchCount = createSelector(
  [lastLoadedRepositoryBaseBranchesSelector],
  (branches): number => branches.length
);

// Includes personal tombstones (dropped from `repository.archivedBranches`) so a
// branch deleted before the plugin started still classifies as personal.
// Live ids publish immediately; `repository.personalBranchIdsReady` says when
// the tombstones are in.
const selectPersonalBranchIds = createSelector(
  [
    lastLoadedRepositoryLocalBranchesSelector,
    lastLoadedRepositoryEnabledRemoteBranchesSelector,
    archivedBranchesSelector,
  ],
  (local, remote, archived): string[] => {
    const ids = new Set<string>();
    for (const b of Object.values(local ?? {})) {
      if (b.category === "personal") ids.add(b.id);
    }
    for (const b of Object.values(remote ?? {})) {
      if (b.category === "personal" && !(local && Object.hasOwn(local, b.id)))
        ids.add(b.id);
    }
    for (const b of archived) {
      if (b.category === "personal") ids.add(b.id);
    }
    return [...ids];
  }
);

const selectPersonalBranchIdsReady = archivedBranchesLoadedSelector;

const selectBranchNames = createSelector(
  [lastLoadedRepositoryBaseBranchesSelector],
  (branches): string[] => branches.map((b) => b.name)
);

// ---------------------------------------------------------------------------
// Data selectors — branches / branchesWithAuthors / archivedBranches
// ---------------------------------------------------------------------------

// Primitive pluck: the repository object would recompute the branch selectors
// (and re-diff the plugin data plane) on every status read.
const selectRevisionBranchName = (state: RootState) =>
  lastLoadedRepositorySelector(state)?.statusRevision.branchName;

// Shared by both branch projections so the two cannot drift apart again.
// isCurrent comes off the persisted list and can name a branch the CLI has
// since left, so the re-read statusRevision name outranks it.
function makeIsCurrentBranch(
  branches: MergedBranch[],
  selectedBranchId: string | null,
  revisionBranchName: string | undefined
): (branch: MergedBranch) => boolean {
  const selectedMatchesAnEntry =
    selectedBranchId !== null &&
    branches.some((b) => b.id === selectedBranchId);

  return (branch) => {
    if (selectedMatchesAnEntry) return branch.id === selectedBranchId;
    if (revisionBranchName) return branch.name === revisionBranchName;
    return Boolean(branch.isCurrent);
  };
}

// Project MergedBranch[] → SDK Branch[]. Replicates the
// projectBranchesForPlugins logic from repositoryNamespace.ts but wrapped in
// createSelector so the data plane's identity-diff works.
const selectHasCompletedBranchList = createSelector(
  [lastLoadedRepositoryBranchListSelector],
  (branchList) => branchList?.hasCompletedBranchList ?? false
);

// Settled: Remote off, local-only, listed or failed, or a saved complete list
// (the last good one). Waiting longer could block the first paint.
const selectRemoteBranchListSettled = createSelector(
  [
    (state: RootState) =>
      lastLoadedRepositoryBranchListStatusSelector(state, "remote"),
    (state: RootState) => lastLoadedRepositoryIsLocalOnlySelector(state),
    lastLoadedRepositoryBranchListSelector,
    isRemoteBranchListingEnabledSelector,
  ],
  (remote, isLocalOnly, branchList, remoteEnabled) =>
    !remoteEnabled ||
    Boolean(isLocalOnly) ||
    remote.completedOnce ||
    remote.error !== null ||
    Boolean(branchList?.savedRemoteListIsBaseline) ||
    Boolean(branchList?.hasCompletedBranchList && !branchList.listStatus)
);

const selectCurrentBranchId = (state: RootState) =>
  lastLoadedRepositorySelector(state)?.statusRevision.branch;

const selectCurrentBranch = createSelector(
  [
    (state: RootState) => activeRepoId(state),
    selectCurrentBranchId,
    lastLoadedRepositoryLocalBranchesSelector,
    (state: RootState) => state.branches.selectedBranchId,
  ],
  (repoId, branchId, local, selectedBranchId): Branch | null => {
    if (!repoId || !branchId) return null;
    if (selectedBranchId !== null && selectedBranchId !== branchId) return null;
    const listed = local?.[branchId];
    if (!listed || listed.category === "personal") return null;
    return mapBranch(listed, "local", true);
  }
);

const selectBranches = createSelector(
  [
    lastLoadedRepositoryBaseBranchesSelector,
    (state: RootState) => activeRepoId(state),
    lastLoadedRepositoryLocalBranchesSelector,
    lastLoadedRepositoryEnabledRemoteBranchesSelector,
    selectHasCompletedBranchList,
    selectRemoteBranchListSettled,
    (state: RootState) => state.branches.selectedBranchId,
    selectRevisionBranchName,
  ],
  (
    baseBranches,
    repoId,
    local,
    remote,
    hasCompletedBranchList,
    remoteSettled,
    selectedBranchId,
    revisionBranchName
  ): Branch[] | undefined => {
    // undefined = not loaded yet. A cold cache would otherwise read as an
    // empty repo, and consumers would treat the arriving list as all-new.
    if (!repoId) return undefined;
    if (!hasCompletedBranchList || !remoteSettled || !local || !remote) {
      return undefined;
    }

    const isCurrentBranch = makeIsCurrentBranch(
      baseBranches,
      selectedBranchId,
      revisionBranchName
    );

    const result: Branch[] = [];

    for (const b of baseBranches) {
      const isCurrent = isCurrentBranch(b);
      const hasLocal = local[b.id] !== undefined;
      const hasRemote = remote[b.id] !== undefined;

      if (hasLocal) {
        result.push(mapBranch(b, "local", isCurrent));
      }
      if (hasRemote && !hasLocal) {
        result.push(mapBranch(b, "remote", isCurrent));
      } else if (hasRemote && hasLocal) {
        result.push(mapBranch(remote[b.id], "remote", isCurrent));
      }
    }
    return result;
  }
);

// Author-enriched branches use the combined selector which resolves
// creator-username. Same projection logic.
const selectBranchesWithAuthors = createSelector(
  [
    lastLoadedRepositoryCombinedBranchesSelector,
    (state: RootState) => activeRepoId(state),
    lastLoadedRepositoryLocalBranchesSelector,
    lastLoadedRepositoryEnabledRemoteBranchesSelector,
    (state: RootState) => state.branches.selectedBranchId,
    selectRevisionBranchName,
  ],
  (
    combinedBranches,
    repoId,
    local,
    remote,
    selectedBranchId,
    revisionBranchName
  ): Branch[] => {
    if (!repoId) return [];

    const isCurrentBranch = makeIsCurrentBranch(
      combinedBranches,
      selectedBranchId,
      revisionBranchName
    );

    const result: Branch[] = [];
    if (!local || !remote) return result;

    for (const b of combinedBranches) {
      const isCurrent = isCurrentBranch(b);
      const hasLocal = local[b.id] !== undefined;
      const hasRemote = remote[b.id] !== undefined;

      if (hasLocal) {
        result.push(mapBranch(b, "local", isCurrent));
      }
      if (hasRemote && !hasLocal) {
        result.push(mapBranch(b, "remote", isCurrent));
      } else if (hasRemote && hasLocal) {
        result.push(mapBranch(remote[b.id], "remote", isCurrent));
      }
    }
    return result;
  }
);

// Archived branches: project LoreBranchListEntryEventData → SDK Branch[].
const selectArchivedBranches = createSelector(
  [archivedBranchesSelector],
  (entries): Branch[] => {
    const result: Branch[] = [];
    for (const entry of entries) {
      if (entry.category === "personal") continue;
      const location: "local" | "remote" =
        entry.location === LoreBranchLocation.LOCAL ? "local" : "remote";
      result.push(mapBranch(entry, location, false));
    }
    return result;
  }
);

// ---------------------------------------------------------------------------
// Data selector — parameterized revisions
// ---------------------------------------------------------------------------

// LORE leaves `metadata.message` empty for merge/revert/cherry-pick
// revisions. Fill with the host's derived title (plain text).
function projectRevisionMessage(entry: Revision): Revision {
  if (!entry.metadata || entry.metadata.message) return entry;
  const title = deriveRevisionTitle(entry).title;
  if (!title) return entry;
  return {
    ...entry,
    metadata: { ...entry.metadata, message: title.replace(/<\/?strong>/g, "") },
  };
}

// Per-(repoId, branchId) selector cache so the projectRevisionMessage
// mapping is memoized at the same granularity as the upstream dedup/sort.
// Without this, `.map()` allocates a new array on every Redux dispatch,
// defeating the data plane's identity-diff.
// Cached in the branch's selector slot, released when its bucket is evicted.

function selectRevisions(
  state: RootState,
  args: { branchId: string }
): Revision[] {
  const repoId = activeRepoId(state);
  if (!repoId) return [];
  const slot = branchSelectorSlot(repoId, args.branchId);
  let selector = slot.projected;
  if (!selector) {
    selector = createSelector(
      [(s: RootState) => selectRevisionsForBranch(s, repoId, args.branchId)],
      (sorted): Revision[] => sorted.map(projectRevisionMessage)
    );
    slot.projected = selector;
  }
  return (selector as (state: RootState) => Revision[])(state);
}

// Per-repo hash → entry index over every branch bucket, including buckets for
// branches no longer in the branch list (merge-parent walks land there keyed
// by the revision's own branch). Memoized on the repo's `list` sub-tree.
function selectRevisionIndex(
  state: RootState,
  repoId: string
): Record<string, Revision> {
  const slot = repositorySelectorSlot(repoId);
  let selector = slot.index as
    | ((state: RootState) => Record<string, Revision>)
    | undefined;
  if (!selector) {
    selector = createSelector(
      [(s: RootState) => s.revisions.list[repoId]],
      (shards): Record<string, Revision> => {
        const index: Record<string, Revision> = Object.create(null);
        forEachBranchRevisions(shards, (_branchId, bucket) => {
          for (const entry of Object.values(bucket)) {
            index[entry.revision] = entry as unknown as Revision;
          }
        });
        return index;
      }
    );
    slot.index = selector;
  }
  return selector(state);
}

// Walk ancestry through the cached index from `root`, newest-first BFS over
// both parents, stopping at each miss. Mirrors the shape of a lore walk:
// `onlyBranch` keeps only revisions on the root's own branch (metadata.branch),
// like lore's only_branch. A miss is left for the caller to request (the
// visualizer re-derives missing parents from what it receives).
function walkCachedAncestry(
  index: Record<string, Revision>,
  root: string,
  limit: number,
  onlyBranch: boolean
): Revision[] {
  const out: Revision[] = [];
  const rootBranch = index[root]?.metadata?.branch;
  const seen: Record<string, true> = Object.create(null);
  const pending = [root];
  while (pending.length > 0 && out.length < limit) {
    const hash = pending.shift()!;
    if (seen[hash]) continue;
    seen[hash] = true;
    const entry = index[hash];
    if (!entry) continue;
    if (onlyBranch && entry.metadata?.branch !== rootBranch) continue;
    out.push(projectRevisionMessage(entry));
    for (const parent of entry.parent) if (parent) pending.push(parent);
  }
  return out;
}

// ---------------------------------------------------------------------------
// Command helpers
// ---------------------------------------------------------------------------

function getActiveRepo(state: RootState): {
  id: string;
  repositoryPath: string;
  isLocalOnly: boolean;
  localIdentity?: string;
} | null {
  const repo =
    state.repositories.list[state.repositories.lastLoadedRepositoryHash];
  if (!repo?.id || !repo?.repositoryPath) return null;
  return {
    id: repo.id,
    repositoryPath: repo.repositoryPath,
    isLocalOnly: !!repo.isLocalOnly,
    localIdentity: repo.localIdentity,
  };
}

// ---------------------------------------------------------------------------
// Branch Explorer operation: settled "ok" once its reads go quiet
// ---------------------------------------------------------------------------

// The graph has no paint mark and keeps fetching as it lays out, so the open
// ends when no tagged read has been in flight for this long.
const BRANCH_EXPLORER_IDLE_MS = 1000;
// The plugin bundle loads before the graph starts its first read, which can
// take seconds; an open with no read by then has nothing left to wait for.
export const BRANCH_EXPLORER_FIRST_READ_GRACE_MS = 10_000;

let explorerReads:
  | {
      operation: OperationHandle;
      inFlight: number;
      idleTimer?: ReturnType<typeof setTimeout>;
    }
  | undefined;

// The first read cancels the grace timer through beginExplorerRead, which
// shares its slot with the idle timer.
export function startBranchExplorerReads(operation: OperationHandle): void {
  clearTimeout(explorerReads?.idleTimer);
  const reads: NonNullable<typeof explorerReads> = { operation, inFlight: 0 };
  reads.idleTimer = setTimeout(() => {
    reads.idleTimer = undefined;
    operation.settle("ok");
  }, BRANCH_EXPLORER_FIRST_READ_GRACE_MS);
  explorerReads = reads;
}

export function stopBranchExplorerReads(): void {
  clearTimeout(explorerReads?.idleTimer);
  explorerReads = undefined;
}

// Tags one read with the open Branch Explorer operation, if any; call the
// returned function exactly once when the read ends.
function beginExplorerRead():
  | { operation: OperationHandle; end: () => void }
  | undefined {
  const operation = getActiveOperation("branchExplorer");
  if (!operation) return undefined;
  if (explorerReads?.operation !== operation) {
    clearTimeout(explorerReads?.idleTimer);
    explorerReads = { operation, inFlight: 0 };
  }
  const reads = explorerReads;
  reads.inFlight += 1;
  clearTimeout(reads.idleTimer);
  reads.idleTimer = undefined;
  let ended = false;
  const end = (): void => {
    if (ended) return;
    ended = true;
    reads.inFlight -= 1;
    // Stopped or replaced: the page closed, and its operation with it.
    if (reads.inFlight > 0 || explorerReads !== reads) return;
    reads.idleTimer = setTimeout(() => {
      reads.idleTimer = undefined;
      reads.operation.settle("ok");
    }, BRANCH_EXPLORER_IDLE_MS);
  };
  return { operation, end };
}

// Branch list reads the plugin triggers, tagged so they keep the open alive.
function dispatchExplorerBranchList(
  host: RendererCommandHost,
  repo: { id: string; repositoryPath: string },
  rule: BranchListRefreshRule,
  userRequested = false
): Promise<unknown> {
  const read = beginExplorerRead();
  const listed = dispatchBranchListRefresh(host.dispatch, repo, rule, {
    ...(read && { operation: toOperationRef(read.operation) }),
    ...(userRequested && { userRequested }),
  });
  if (read) listed.then(read.end, read.end);
  return listed;
}

// ---------------------------------------------------------------------------
// Module-level cohort batcher — lazily created on first streaming command
// invocation. Shared across all calls so same-tick requests coalesce.
// ---------------------------------------------------------------------------

let batcherInstance: RevisionsCohortBatcher | null = null;

function getOrCreateBatcher(host: RendererCommandHost): RevisionsCohortBatcher {
  if (!batcherInstance) {
    batcherInstance = createRevisionsCohortBatcher({
      dispatch: host.dispatch,
      getState: host.getState,
      getRepo: () => getActiveRepo(host.getState()),
      projectRevision: projectRevisionMessage,
      log: { warn: (message) => console.warn(message) },
    });
  }
  return batcherInstance;
}

// ---------------------------------------------------------------------------
// Domain definition
// ---------------------------------------------------------------------------

// Tombstones feed personalBranchIds as well as archivedBranches.
function ensureArchivedBranches(host: RendererCommandHost): void {
  const state = host.getState();
  const repo = getActiveRepo(state);
  if (!repo) return;
  // loreBranchListArchived is a lazy import to avoid pulling
  // @epicgames/eds-react CSS into the domain graph.
  import("@renderer/state/actions/loreBranchListArchived").then(
    ({ loreBranchListArchived }) => {
      const read = beginExplorerRead();
      const listed = host.dispatch(
        loreBranchListArchived({
          repositoryId: repo.id,
          path: repo.repositoryPath,
          ...(read && { operation: toOperationRef(read.operation) }),
        })
      );
      if (read) listed.then(read.end, read.end);
    }
  );
}

export const repository = defineRendererDomain({
  // Contract binding: drift against the SDK-authored contract fails compilation here.
  data: {
    "repository.current": selectCurrentRepository,
    "repository.branchCount": selectBranchCount,
    "repository.branchNames": selectBranchNames,
    "repository.personalBranchIds": {
      select: selectPersonalBranchIds,
      ensure: ensureArchivedBranches,
    },
    "repository.personalBranchIdsReady": {
      select: selectPersonalBranchIdsReady,
      ensure: ensureArchivedBranches,
    },
    "repository.remoteBranchesEnabled": isRemoteBranchListingEnabledSelector,
    "repository.remoteBranchScope": selectRemoteBranchScope,
    "repository.branches": {
      select: selectBranches,
      ensure: (host: RendererCommandHost) => {
        const state = host.getState();
        const repo = getActiveRepo(state);
        if (!repo) return;
        void dispatchExplorerBranchList(
          host,
          repo,
          branchListRefreshRule("view")
        );
      },
    },
    "repository.branchesWithAuthors": {
      select: selectBranchesWithAuthors,
      ensure: (host: RendererCommandHost) => {
        const state = host.getState();
        const repo = getActiveRepo(state);
        if (!repo) return;
        void dispatchExplorerBranchList(
          host,
          repo,
          branchListRefreshRule("view")
        );
      },
    },
    "repository.currentBranch": selectCurrentBranch,
    "repository.currentRevision": currentRevisionSelector,
    "repository.currentUser": selectCurrentUser,
    "repository.archivedBranches": {
      select: selectArchivedBranches,
      ensure: ensureArchivedBranches,
    },
    "repository.revisions": {
      select: selectRevisions,
      ensure: (host: RendererCommandHost, args?: { branchId: string }) => {
        // Cold-start warm: spine-only (onlyBranch: true) so the data key
        // populates quickly before any consumer streams full ancestry.
        if (!args?.branchId) return;
        const state = host.getState();
        const repo = getActiveRepo(state);
        if (!repo) return;
        const read = beginExplorerRead();
        const fetched = host.dispatch(
          loreRevisionHistory({
            path: repo.repositoryPath,
            repositoryId: repo.id,
            branch: args.branchId,
            branchKey: args.branchId,
            onlyBranch: true,
            surface: "branchExplorer",
            ...(read && { operation: toOperationRef(read.operation) }),
          })
        );
        if (read) fetched.then(read.end, read.end);
      },
    },
  } satisfies DataImplsFor<RepositoryData>,

  events: {
    // closed before opened: when switching repos, the old repo's close
    // event must precede the new repo's open event.
    "repository.closed": repositoryClosedBinding,
    "repository.opened": repositoryOpenedBinding,
    "repository.changed": repositoryChangedBinding,
    "file.opened": fileOpenedBinding,
    // Streamed listings only (cache hits stay silent), once the data is readable.
    "branches.updated": createBranchesUpdatedBinding({
      activeRepositoryId: activeRepoId,
      isBranchesReadable: (state) => selectBranches(state) !== undefined,
    }),
    "branch.switched": from(loreBranchSwitch.fulfilled, (a) => ({
      branch: a.meta.arg.branch,
    })),
  } satisfies EventBindingsFor<RepositoryEvents>,

  commands: {
    "repository.switch": async (
      host: RendererCommandHost,
      args: { branch: string }
    ) => {
      const operation = openOperation("switchBranch", "plugin");
      try {
        await host
          .dispatch(
            loreBranchSwitch({
              repositoryPath:
                host.getState().repositories.list[
                  host.getState().repositories.lastLoadedRepositoryHash
                ]?.repositoryPath ?? "",
              branch: args.branch,
              repositoryId:
                host.getState().repositories.list[
                  host.getState().repositories.lastLoadedRepositoryHash
                ]?.id ?? "",
              // Branch Explorer shows its own in-row busy indicator but swallows
              // the rejection, so the failure has to be reported host-side.
              showProgress: true,
              operation: toOperationRef(operation),
            })
          )
          .unwrap();
      } catch (error) {
        operation.settle(isCancellation(error) ? "cancelled" : "error");
        throw error;
      }
      operation.settle("ok");
    },

    "repository.create": async (
      host: RendererCommandHost,
      args: { branch: string; baseBranch?: string }
    ) => {
      const repo = getActiveRepo(host.getState());
      if (!repo) throw new Error("no repository loaded");
      // Plugin dialogs (e.g. Branch Explorer) can't import host utils, so the
      // naming policy is enforced here and surfaced as the thrown message.
      const nameError = validateBranchName(args.branch);
      if (nameError) throw new Error(i18nInstance.t(nameError));
      try {
        await host
          .dispatch(
            loreBranchCreate({
              repositoryId: repo.id,
              repositoryPath: repo.repositoryPath,
              branch: args.branch,
              baseBranch: args.baseBranch,
            })
          )
          .unwrap();
      } catch (error) {
        throw new Error(
          branchCreateErrorMessage(error, (key) => i18nInstance.t(key))
        );
      }
    },

    "repository.archive": async (
      host: RendererCommandHost,
      args: { branchName: string }
    ) => {
      const { confirmAndArchiveBranch } =
        await import("@renderer/state/actions/confirmAndArchiveBranch");
      await host
        .dispatch(confirmAndArchiveBranch({ branchName: args.branchName }))
        .unwrap();
    },

    "repository.restore": async (
      host: RendererCommandHost,
      args: { branchId: string }
    ) => {
      const repo = getActiveRepo(host.getState());
      if (!repo) throw new Error("no repository loaded");
      await host
        .dispatch(
          loreBranchRestore({
            repositoryId: repo.id,
            repositoryPath: repo.repositoryPath,
            branchId: args.branchId,
            showProgress: true,
          })
        )
        .unwrap();
    },

    "repository.merge": async (
      host: RendererCommandHost,
      args: { branchName: string }
    ) => {
      const { confirmAndMergeBranch } =
        await import("@renderer/state/actions/confirmAndMergeBranch");
      await host
        .dispatch(confirmAndMergeBranch({ branchName: args.branchName }))
        .unwrap();
    },

    "repository.syncToRevision": async (
      host: RendererCommandHost,
      args: {
        revision: string;
        revisionNumber?: number;
        title?: string;
        branchId?: string;
      }
    ) => {
      const needsResolution = args.revisionNumber == null || args.title == null;
      let revisionNumber = args.revisionNumber ?? 0;
      let title = args.title ?? "";
      let branchId = args.branchId;

      if (needsResolution) {
        const state = host.getState();
        const repo = getActiveRepo(state);
        if (!repo) {
          throw new Error("no repository loaded");
        }
        const { resolveRevisionForDialog } =
          await import("./resolveRevisionForDialog");
        const resolved = resolveRevisionForDialog(
          state,
          repo.id,
          args.revision
        );
        if (!resolved) {
          throw new Error(
            `revision ${args.revision} not found in loaded state`
          );
        }
        // Explicit caller-provided values win over resolution.
        revisionNumber = args.revisionNumber ?? resolved.revisionNumber;
        title = args.title ?? resolved.title;
        branchId = args.branchId ?? resolved.branchId;
      }

      const { confirmAndSyncToRevision } =
        await import("@renderer/state/actions/confirmAndSyncToRevision");
      await host
        .dispatch(
          confirmAndSyncToRevision({
            revision: args.revision,
            revisionNumber,
            title,
            branchId,
            trigger: "plugin",
          })
        )
        .unwrap();
    },

    "repository.refreshBranches": async (host: RendererCommandHost) => {
      const repo = getActiveRepo(host.getState());
      if (!repo) return;
      ensureArchivedBranches(host);
      await dispatchExplorerBranchList(
        host,
        repo,
        branchListRefreshRule("manual"),
        true
      );
    },

    "repository.setRemoteBranchesEnabled": async (
      host: RendererCommandHost,
      args: { enabled: boolean }
    ) => {
      const repo = getActiveRepo(host.getState());
      if (!repo) throw new Error("no repository loaded");
      if (repo.isLocalOnly) throw new Error("repository has no server");
      host.dispatch(setBranchFilter({ remote: args.enabled === true }));
    },

    "repository.setRemoteBranchScope": async (
      host: RendererCommandHost,
      args: { scope: "mine" | "all" }
    ) => {
      const repo = getActiveRepo(host.getState());
      if (!repo) throw new Error("no repository loaded");
      if (repo.isLocalOnly) throw new Error("repository has no server");
      const scope: unknown = args?.scope;
      if (scope !== "mine" && scope !== "all") {
        throw new Error('scope must be "mine" or "all"');
      }
      // Re-saving "mine" disowns the in-flight Mine listing, and the middleware
      // only relists on a real change, so a repeat would truncate the list.
      if (branchFilterSelector(host.getState()).remoteScope === scope) return;
      host.dispatch(setBranchFilter({ remoteScope: scope }));
    },

    "repository.users": async (
      host: RendererCommandHost,
      args: { userIds: string[] }
    ): Promise<Record<string, { name: string } | null>> => {
      const state = host.getState();
      const repo = getActiveRepo(state);
      if (!repo) return {};

      // Keys are user-controlled lore user ids — null-prototype guards
      // against prototype-name collisions (e.g. "toString", "__proto__").
      const result: Record<string, { name: string } | null> =
        Object.create(null);

      // A local-only repo has no auth endpoint, so authUserInfo never answers
      // and the batcher would mark every creator permanently unresolvable.
      // Answer locally instead, never null: the repo's own identity is "You",
      // anything else (e.g. a copied repo) its raw id — see localOnlyAuthorName.
      if (repo.isLocalOnly) {
        for (const rawId of args.userIds) {
          result[rawId] = {
            name: localOnlyAuthorName(rawId, repo.localIdentity),
          };
        }
        return result;
      }

      const cached = state.users.list[repo.id];

      const ownUser = (
        map: Record<string, { name: string }> | undefined,
        id: string
      ): { name: string } | undefined =>
        map && Object.prototype.hasOwnProperty.call(map, id)
          ? map[id]
          : undefined;

      // Metadata `*-by` values can be comma-separated lists. Resolve each part
      // separately but key the result by the raw requested id — callers cache
      // by that exact string.
      const partsOf: Record<string, string[]> = Object.create(null);
      const unresolved: string[] = [];
      const queued: Record<string, true> = Object.create(null);

      for (const rawId of args.userIds) {
        const parts = splitUserIds(rawId);
        partsOf[rawId] = parts;
        for (const id of parts) {
          if (ownUser(cached, id) || queued[id]) continue;
          queued[id] = true;
          unresolved.push(id);
        }
      }

      const fill = (
        map: Record<string, { name: string }> | undefined
      ): void => {
        for (const rawId of args.userIds) {
          let anyResolved = false;
          const names = partsOf[rawId].map((id) => {
            const entry = ownUser(map, id);
            if (!entry) return id;
            anyResolved = true;
            return entry.name;
          });
          result[rawId] = anyResolved ? { name: names.join(", ") } : null;
        }
      };

      if (unresolved.length === 0) {
        fill(cached);
        return result;
      }

      // Coalesced: the visualizer asks after every branch's revision fetch, so
      // a per-call dispatch means one authUserInfo per branch.
      await requestUsers(
        { dispatch: host.dispatch, getState: host.getState },
        repo,
        unresolved
      );

      fill(host.getState().users.list[repo.id]);
      return result;
    },

    // Streaming command: delegates to the cohort batcher so same-tick
    // calls with identical opts coalesce into one fetch per cohort.
    // Yields exactly one item per requested branchId.
    "repository.fetchRevisions": async function* (
      host: RendererCommandHost,
      args: {
        branchIds: string[];
        date?: number;
        revision?: string;
        length?: number;
        onlyBranch?: boolean;
      },
      ctx: CommandInvocationContext
    ) {
      const repo = getActiveRepo(host.getState());
      if (!repo) return;

      const batcher = getOrCreateBatcher(host);

      // Enqueue all branches into the batcher in the same microtask so
      // they coalesce into one cohort when opts match.
      const promises = args.branchIds.map((branchId) =>
        batcher.request(
          branchId,
          {
            date: args.date,
            revision: args.revision,
            length: args.length,
            onlyBranch: args.onlyBranch,
          },
          ctx.signal
        )
      );

      // Queue every settlement so a slow branch cannot block a ready one.
      type Result = Awaited<(typeof promises)[number]>;
      const settled: Array<
        { ok: true; value: Result } | { ok: false; error: unknown }
      > = [];
      let wake: (() => void) | undefined;
      for (const promise of promises) {
        promise.then(
          (value) => {
            settled.push({ ok: true, value });
            wake?.();
          },
          (error: unknown) => {
            settled.push({ ok: false, error });
            wake?.();
          }
        );
      }

      let next = 0;
      while (next < promises.length) {
        if (ctx.signal.aborted) return;
        if (next === settled.length) {
          await new Promise<void>((resolve) => {
            wake = resolve;
          });
          wake = undefined;
        }
        if (ctx.signal.aborted) return;
        const result = settled[next++];
        if (!result.ok) {
          // Any abort ends the stream, including branch/repo switches: those
          // trigger refetches from platform events, so dropped results are
          // re-requested rather than lost.
          if (
            result.error instanceof DOMException &&
            result.error.name === "AbortError"
          )
            return;
          if (
            result.error instanceof Error &&
            result.error.name === "AbortError"
          )
            return;
          throw result.error;
        }
        yield result.value;
      }
    },

    // Hash-anchored revision history: invokes lore revisionHistory
    // directly and yields assembled Revision entries without folding
    // into the per-branch revisions slice (the hash-anchored page may
    // not belong to any loaded branch).
    //
    // Entries are yielded incrementally via an async pull-queue so
    // consumers see results as they arrive. On stream failure (corrupt
    // ancestor, relay error) all entries received before the failure
    // are still delivered — the generator completes normally (fail-soft),
    // matching legacy bridge.lore behavior where partial walks were
    // usable.
    "repository.revisionHistory": async function* (
      host: RendererCommandHost,
      args: {
        revision?: string;
        branch?: string;
        date?: number;
        length?: number;
        onlyBranch?: boolean;
        stopAtKnown?: boolean;
      },
      ctx: CommandInvocationContext
    ) {
      const repo = getActiveRepo(host.getState());
      if (!repo) return;

      // Hash-only walks (merge-parent resolution) usually target revisions the
      // host already holds from an earlier walk; serve those from the store
      // instead of re-running an unbounded native walk per parent.
      if (args.revision && !args.branch && args.date === undefined) {
        const cached = walkCachedAncestry(
          selectRevisionIndex(host.getState(), repo.id),
          args.revision,
          args.length ?? Infinity,
          Boolean(args.onlyBranch)
        );
        if (cached.length > 0) {
          for (const entry of cached) {
            if (ctx.signal.aborted) return;
            yield entry;
          }
          return;
        }
      }
      // Bypasses loreQueue, so the scope is all that stands between a
      // deactivated graph and an unbounded history read.
      if (!isReadScopeOpen("branchExplorer")) return;
      // A write waiting behind this walk's worker lane would starve; the walk
      // starts once it has settled, if the graph is still open.
      await whenRepositoryWritesIdle(ctx.signal);
      if (ctx.signal.aborted || !isReadScopeOpen("branchExplorer")) return;

      // Async pull-queue: onEvent pushes finalized entries, the generator
      // drains them. A sentinel signals the stream is done.
      const DONE = Symbol("done");
      type QueueItem = Revision | typeof DONE;
      const queue: QueueItem[] = [];
      let queueResolve: (() => void) | null = null;

      function enqueue(item: QueueItem): void {
        queue.push(item);
        if (queueResolve) {
          queueResolve();
          queueResolve = null;
        }
      }

      function waitForItem(): Promise<void> {
        if (queue.length > 0) return Promise.resolve();
        return new Promise<void>((resolve) => {
          queueResolve = resolve;
        });
      }

      // Snapshot before invoking: ingestion during the walk would otherwise
      // let entries this walk itself produced count as "already known".
      const known = args.stopAtKnown
        ? selectRevisionIndex(host.getState(), repo.id)
        : null;
      let stopped = false;

      // Cancels the native walk (loreCancel) as well as releasing the
      // generator, so an abandoned or delta-stopped stream doesn't leave an
      // unbounded history walk running in the main process.
      const controller = new AbortController();
      const stopWalk = (): void => {
        controller.abort();
        enqueue(DONE);
      };
      if (ctx.signal.aborted) stopWalk();
      else ctx.signal.addEventListener("abort", stopWalk, { once: true });

      let partial: {
        event: LoreRevisionHistoryEntryEventData;
        metadata: RevisionHistoryMetadata;
      } | null = null;

      function finalizePartial(): void {
        if (partial) {
          enqueue({
            ...partial.event,
            metadata: partial.metadata,
          } as Revision);
          partial = null;
        }
      }

      const commandId = ulid();

      // Registered like the batcher's reads, so nav-away (and
      // repo-close/branch-switch) can abort this otherwise unqueued walk.
      const unregister = registerCancellableRead("revisionHistory", {
        abort: stopWalk,
        repositoryPath: repo.repositoryPath,
        surface: "branchExplorer",
      });
      // Page deactivated mid-setup; yield nothing rather than start a
      // superseded walk.
      if (!unregister) {
        ctx.signal.removeEventListener("abort", stopWalk);
        return;
      }

      const read = beginExplorerRead();

      // The invoke runs concurrently; onEvent feeds the queue.
      const invokePromise = awaitLoreInvoke<LoreRevisionHistoryArgs>({
        resolveOnComplete: true,
        signal: controller.signal,
        operation: read?.operation,
        args: {
          commandId,
          loreLibCall: "revisionHistory",
          loreLibArgs: {
            ...(args.revision ? { revision: args.revision } : {}),
            ...(args.branch ? { branch: args.branch } : {}),
            ...(args.date !== undefined ? { date: args.date } : {}),
            ...(args.onlyBranch ? { onlyBranch: true } : {}),
            // Absent length = unbounded (full history walk), matching
            // legacy behavior. Explicit length forwarded verbatim.
            ...(args.length !== undefined ? { length: args.length } : {}),
          },
          repositoryPath: repo.repositoryPath,
          metadata: { repositoryId: repo.id },
        },
        onEvent: (event) => {
          if (ctx.signal.aborted || stopped) return;
          // Assembly mirrors loreMiddleware: each REVISION_HISTORY_ENTRY
          // finalizes the previous partial, and trailing METADATA events
          // amend the current partial.
          if (event.tag === LoreEventTag.REVISION_HISTORY_ENTRY) {
            finalizePartial();
            const hash = (event.data as { revision: string }).revision;
            // Skip the anchor: it is by definition already held on a
            // paged read, so stopping on it would yield nothing new.
            if (known && hash !== args.revision && known[hash]) {
              // Yield the STORED entry rather than a partial: this entry's
              // trailing METADATA events never arrive once the abort lands.
              stopped = true;
              enqueue(projectRevisionMessage(known[hash]));
              stopWalk();
              return;
            }
            partial = {
              event: event.data as unknown as LoreRevisionHistoryEntryEventData,
              metadata: {} as unknown as RevisionHistoryMetadata,
            };
          } else if (partial && event.tag === LoreEventTag.METADATA) {
            const metaEvent = event as {
              data: { key: string; value: { data: string } };
            };
            partial = {
              event: partial.event,
              metadata: {
                ...partial.metadata,
                [metaEvent.data.key]: metaEvent.data.value.data,
              } as RevisionHistoryMetadata,
            };
          } else if (event.tag === LoreEventTag.COMPLETE) {
            // Finalize trailing partial on COMPLETE regardless of status,
            // mirroring the visualizer middleware.
            finalizePartial();
          }
        },
      });

      // On success or failure (including abort): fail-soft, deliver what
      // arrived, close the stream.
      // Main refuses the walk once the repository is unloaded; a stream that
      // looks like an empty history would be taken for the real one.
      let unloadFailure: unknown;
      const settle = () => {
        read?.end();
        unregister();
        ctx.signal.removeEventListener("abort", stopWalk);
        finalizePartial();
        enqueue(DONE);
      };
      invokePromise.then(settle, (failure: unknown) => {
        if (isRepositoryNotLoadedError(getErrorMessage(failure))) {
          unloadFailure = failure;
        }
        settle();
      });

      // Drain the queue, yielding entries as they arrive.
      while (!ctx.signal.aborted) {
        await waitForItem();
        while (queue.length > 0) {
          if (ctx.signal.aborted) return;
          const item = queue.shift()!;
          if (item === DONE) {
            if (unloadFailure !== undefined && !ctx.signal.aborted) {
              throw unloadFailure;
            }
            return;
          }
          yield item;
        }
      }
    },
  } satisfies HostCommandImplsFor<RepositoryCommands>,
});
