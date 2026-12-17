// SPDX-FileCopyrightText: 2026 Epic Games, Inc.
// SPDX-License-Identifier: MIT

import { LoreBranchLocation } from "@lore-vcs/sdk/types/enums";
import {
  createSlice,
  isAnyOf,
  isDraft,
  original,
  prepareAutoBatched,
} from "@reduxjs/toolkit";
import {
  BRANCH_LIST_SPLIT_ENABLED,
  REMOTE_LISTING_DEFERRED,
} from "@renderer/utils/branchListScope";
import { isEqual } from "radash";

import { setBranchFilter } from "./globalSlice";
import { loreBranchArchive } from "../actions/loreBranchArchive";
import { loreBranchCreate } from "../actions/loreBranchCreate";
import { loreBranchInfoLookup } from "../actions/loreBranchInfoLookup";
import { loreBranchInfoRefresh } from "../actions/loreBranchInfoRefresh";
import {
  loreBranchList,
  loreBranchListStarted,
} from "../actions/loreBranchList";
import { loreBranchMerge } from "../actions/loreBranchMerge";
import { loreBranchMergeAbort } from "../actions/loreBranchMergeAbort";
import { loreBranchPush } from "../actions/loreBranchPush";
import { loreBranchSwitch } from "../actions/loreBranchSwitch";
import { loreLoadRepository } from "../actions/loreLoadRepository";
import { loreRevisionCommit } from "../actions/loreRevisionCommit";
import { repositoryStateRemoved } from "../actions/repositoryState";

import type { BranchListMetadata } from "../actions/loreBranchList";
import type { LoreEventTag } from "@lore-vcs/sdk/types/enums";
import type {
  LoreBranchInfoEventData,
  LoreBranchListEntryEventData,
  LoreEventTagLoreEventMap,
} from "@lore-vcs/sdk/types/events";
import type { PayloadAction } from "@reduxjs/toolkit";
import type { BranchListLocation } from "@renderer/utils/branchListScope";
import type { CorrelatedEvent, CorrelatedEvents } from "@shared/invoke";

// The remote list lags the server: for this long a pushed branch survives listings
// that omit it, and an archived one is ignored by listings that still return it.
export const REMOTE_GRACE_MS = 120_000;

// Which remote listing last returned an entry: "mine" lists only the signed-in
// user's branches, so its END must not prune entries only "all" vouches for.
export type RemoteBranchSource = "mine" | "all";

export type StoredRemoteBranchEntry = LoreBranchListEntryEventData & {
  source?: RemoteBranchSource;
};

export interface BranchListStatus {
  listing: boolean;
  completedOnce: boolean;
  error: { message: string; at: number } | null;
  listedAt: number | null;
}

export interface IInitialStateType {
  path: string | null;
  list: {
    [repositoryId: string]: {
      local: Record<string, LoreBranchListEntryEventData>;
      remote: Record<string, StoredRemoteBranchEntry>;
      isListingBranches: boolean;
      // A complete list has been stored at least once for this repo. Consumers
      // (repository.branches) report "not loaded yet" until it's set, so a cold
      // cache isn't mistaken for an empty repo. Persisted with the list.
      hasCompletedBranchList?: boolean;
      // This is used to track fetched branches, while we update existing ones
      // so that we can delete the ones not existing anymore from the in-memory lists
      lastFetchedBranchesIds?: { local: string[]; remote: string[] };
      // commandId of the stream folding into each location. Streams can
      // overlap (branchListMiddleware refetches with force:true, bypassing
      // in-flight dedup); correlated by repositoryId alone, the older stream's
      // END would prune against the newer one's part-filled
      // lastFetchedBranchesIds and delete branches not yet re-sent. The latest
      // started request takes ownership (loreBranchListStarted), not the latest
      // BEGIN, which an older stream can deliver late; other streams are dropped.
      branchListCommandIds?: { local?: string; remote?: string };
      // commandId of the stream still delivering each location — set on BEGIN,
      // cleared on its END or its own settlement. The list is never settled
      // while one remains. Session-only (see selectPersistableState).
      activeBranchListCommandIds?: { local?: string; remote?: string };
      // requestIds (= commandIds) of loreBranchList dispatches not yet settled.
      // A stream's events can land after its thunk settled (a graceful cancel
      // keeps streaming; the invoke reply can beat BEGIN), so events from any
      // other command are dropped. Session-only (see selectPersistableState).
      pendingBranchListCommandIds?: Record<string, BranchListLocation>;
      // Per-location listing progress. Session-only: a rehydrated repo has none
      // and counts as never listed (see selectPersistableState).
      listStatus?: Record<BranchListLocation, BranchListStatus>;
      // Branch id -> when the app added it to `remote` itself (push).
      // Session-only; see REMOTE_GRACE_MS.
      recentRemoteIds?: Record<string, number>;
      // Branch id -> when the app archived it; archiving deletes it on the server,
      // so lagging remote listings that still return it are ignored. Session-only.
      recentlyArchivedRemoteIds?: Record<string, number>;
      // A complete list was saved from an earlier session, so its remote half is the
      // last good one and consumers needn't wait for a fresh listing. Session-only.
      savedRemoteListIsBaseline?: boolean;
      // User id -> when the "mine" listing overflowed its limits for them, so
      // later ones list everything and keep only theirs until a retry is due.
      mineListingFallbackSince?: Record<string, number>;
    };
  };
  selectedBranchId: string | null;
  _previousSelectedBranchId: string | null;
  // The switch owning selectedBranchId/_previousSelectedBranchId; overlapping
  // switches settle out of order, so only this one may revert the selection.
  switchRequestId: string | null;
  // Resolved target of a switch no status read has corroborated yet. A read
  // that observes the repository before the SDK's branch pointer catches up
  // still reports the pre-switch branch, and loreLoadRepository.fulfilled would
  // stomp selectedBranchId back to it. Scoped by repositoryId and one-shot, so
  // opening another repo or an out-of-band branch change is never mistaken for
  // that one raced read.
  // TODO: Remove if resolveOnComplete (loreBranchSwitch.ts) proves to close
  // the race on its own (ref 22009).
  pendingSwitch: { repositoryId: string; branchId: string } | null;
  createBranchError: string | null;
  isSwitchingBranch: boolean;
  isMergingBranch: boolean;
  expectedConflictsCount: number | null;
  isPushingBranch: boolean;
  mergingFromBranchName: string | null;
  // requestIds of status loads dispatched after the merge settled — the only
  // reads guaranteed to see the post-merge tree, so the only ones allowed to
  // release the merge gate (isMergingBranch). Null while no settled merge
  // awaits its refresh. Session-only: selectPersistableState persists
  // branches.list exclusively.
  mergeReleaseCandidates: { [requestId: string]: true } | null;
  // By repositoryId then branch name (null-prototype). Archived rows stay in
  // `list` until the refetch prunes them; that prune drives the tombstone refresh.
  archivingBranches?: {
    [repositoryId: string]: Record<string, ArchivingBranch>;
  };
  // Session-only `branch info` results for ids neither listing holds; null = not found.
  lookedUp?: {
    [repositoryId: string]: Record<string, LoreBranchInfoEventData | null>;
  };
  // When a lookup last failed (offline, not found); the next attempt waits.
  lookupFailedAt?: { [repositoryId: string]: Record<string, number> };
}

export interface ArchivingBranch {
  requestId: string;
  // "pending" disables the row; "archived" hides it until refreshRequestId (the
  // first branch list dispatched after success) settles.
  status: "pending" | "archived";
  refreshRequestId?: string;
}

export const initialState: IInitialStateType = {
  path: null,
  list: {},
  selectedBranchId: null,
  _previousSelectedBranchId: null,
  switchRequestId: null,
  pendingSwitch: null,
  createBranchError: null,
  isSwitchingBranch: false,
  isMergingBranch: false,
  expectedConflictsCount: null,
  isPushingBranch: false,
  mergingFromBranchName: null,
  mergeReleaseCandidates: null,
  archivingBranches: {},
  lookedUp: {},
};

type BranchListRepoState = IInitialStateType["list"][string];

// No map means no dispatch was seen for this repository this session (e.g.
// preloaded or rehydrated state), so there is nothing to judge the event by.
function isFromPendingBranchList(
  repo: BranchListRepoState | undefined,
  commandId: string,
  eventLocation: BranchListLocation
): boolean {
  const pending = repo?.pendingBranchListCommandIds;
  if (!pending) return true;
  if (!Object.hasOwn(pending, commandId)) return false;
  // A request scoped to one location must not fold the other's events; an
  // unscoped one (split off, or a pending entry without a location) takes both.
  const scope = pending[commandId];
  return !BRANCH_LIST_SPLIT_ENABLED || !scope || scope === eventLocation;
}

const SCOPE_SWITCH_OWNER = "scope-switch";

function remoteEntrySource(
  metadata: BranchListMetadata,
  entry: LoreBranchListEntryEventData
): RemoteBranchSource {
  if (metadata.remoteSource === "mine") return "mine";
  return metadata.currentUserId && entry.creator === metadata.currentUserId
    ? "mine"
    : "all";
}

function newBranchListStatus(): BranchListStatus {
  return { listing: false, completedOnce: false, error: null, listedAt: null };
}

function statusOf(
  repo: BranchListRepoState,
  loc: BranchListLocation
): BranchListStatus {
  if (!repo.listStatus && repo.hasCompletedBranchList) {
    repo.savedRemoteListIsBaseline = true;
  }
  repo.listStatus ??= {
    local: newBranchListStatus(),
    remote: newBranchListStatus(),
  };
  return repo.listStatus[loc];
}

function markRecentRemote(repo: BranchListRepoState, id: string) {
  repo.recentRemoteIds ??= Object.create(null) as Record<string, number>;
  repo.recentRemoteIds[id] = Date.now();
}

function copyToRemote(
  repo: BranchListRepoState,
  entry: LoreBranchListEntryEventData,
  currentUserId?: string
) {
  // Only "mine" entries are saved, so the user's own pushed branch is tagged
  // to survive a restart. With no known user an existing tag is kept.
  let source: RemoteBranchSource | undefined;
  if (currentUserId) {
    source = entry.creator === currentUserId ? "mine" : undefined;
  } else {
    source = (repo.remote[entry.id] as StoredRemoteBranchEntry | undefined)
      ?.source;
  }
  repo.remote[entry.id] = {
    ...entry,
    location: LoreBranchLocation.REMOTE,
    ...(source ? { source } : {}),
  };
  markRecentRemote(repo, entry.id);
  // A re-push after archive + restore must not stay hidden by the archive.
  delete repo.recentlyArchivedRemoteIds?.[entry.id];
}

function toBranchListLocation(
  location: LoreBranchLocation
): BranchListLocation {
  return location === LoreBranchLocation.LOCAL ? "local" : "remote";
}

function hasBranchNamed(
  repo: BranchListRepoState | undefined,
  name: string
): boolean {
  if (!repo) return false;
  const named = (b: LoreBranchListEntryEventData) => b.name === name;
  return (
    Object.values(repo.local).some(named) ||
    Object.values(repo.remote).some(named)
  );
}

// Releases entries only on a list that proves the outcome: the branch is gone,
// or this request streamed a fresh list that still has it. A rejection, cache
// hit or joined stream leaves the stale row, so the entry waits for the next list.
function settleArchivingEntries(
  state: IInitialStateType,
  repositoryId: string,
  requestId: string,
  fulfilled: boolean
) {
  const archiving = state.archivingBranches?.[repositoryId];
  if (!archiving) return;
  const repo = state.list[repositoryId];
  const owners = repo?.branchListCommandIds;
  const streamed = owners?.local === requestId || owners?.remote === requestId;
  for (const name of Object.keys(archiving)) {
    const entry = archiving[name];
    if (entry.refreshRequestId !== requestId) continue;
    if (fulfilled && (streamed || !hasBranchNamed(repo, name))) {
      delete archiving[name];
    } else {
      delete entry.refreshRequestId;
    }
  }
}

const branchesSlice = createSlice({
  name: "branchesSlice",
  initialState,
  reducers: {
    setCreateBranchError: (state, action: PayloadAction<string | null>) => {
      state.createBranchError = action.payload;
    },
    remoteBranchTipsPushed: (
      state,
      action: PayloadAction<{
        repositoryId: string;
        tips: { branch: string; revision: string }[];
      }>
    ) => {
      const repo = state.list[action.payload.repositoryId];
      if (!repo) return;
      for (const { branch, revision } of action.payload.tips) {
        const entry = Object.hasOwn(repo.remote, branch)
          ? repo.remote[branch]
          : undefined;
        if (entry && entry.latest !== revision) entry.latest = revision;
      }
    },
    loreBranchListBegin: (
      state,
      action: PayloadAction<
        CorrelatedEvent<
          LoreEventTagLoreEventMap[LoreEventTag.BRANCH_LIST_BEGIN],
          BranchListMetadata
        >
      >
    ) => {
      const { commandId, event, metadata } = action.payload;
      if (!event) return;
      const loc = toBranchListLocation(event.data.location);
      if (
        !isFromPendingBranchList(
          state.list[metadata.repositoryId],
          commandId,
          loc
        )
      ) {
        return;
      }

      const owner =
        state.list[metadata.repositoryId]?.branchListCommandIds?.[loc];
      if (owner && owner !== commandId) return;

      const repo =
        state.list[metadata.repositoryId] ??
        (state.list[metadata.repositoryId] = {
          local: {},
          remote: {},
          isListingBranches: false,
        });

      // Normally claimed by loreBranchListStarted; this covers streams it never saw.
      repo.branchListCommandIds ??= {};
      repo.branchListCommandIds[loc] = commandId;

      repo.activeBranchListCommandIds ??= {};
      repo.activeBranchListCommandIds[loc] = commandId;
      // A cache-served settlement can land between a forced dispatch's pending
      // and this BEGIN, finding nothing active and opening the gate.
      statusOf(repo, loc).listing = true;
      if (loc === "local") repo.isListingBranches = true;

      repo.lastFetchedBranchesIds ??= { local: [], remote: [] };
      repo.lastFetchedBranchesIds[loc] = [];
    },
    // One action per IPC flush rather than per branch, so a 600-branch list
    // costs one middleware pass and one immer draft.
    loreBranchListEntries: {
      prepare:
        prepareAutoBatched<
          CorrelatedEvents<
            LoreEventTagLoreEventMap[LoreEventTag.BRANCH_LIST_ENTRY],
            BranchListMetadata
          >
        >(),
      reducer: (
        state,
        action: PayloadAction<
          CorrelatedEvents<
            LoreEventTagLoreEventMap[LoreEventTag.BRANCH_LIST_ENTRY],
            BranchListMetadata
          >
        >
      ) => {
        const { commandId, events, metadata } = action.payload;
        const now = Date.now();
        // Tombstones surface only via repository.archivedBranches(), never the
        // live slice or the visualizer shim. Filtered before the repo entry is
        // materialized so an all-archived batch leaves the slice untouched.
        const live = events?.filter((event) => !event.data.archived) ?? [];
        if (live.length === 0) return;
        const pendingRepo = state.list[metadata.repositoryId];

        const branchesList =
          state.list[metadata.repositoryId] ??
          (state.list[metadata.repositoryId] = {
            local: {},
            remote: {},
            isListingBranches: false,
          });
        branchesList.lastFetchedBranchesIds ??= { local: [], remote: [] };

        // Indexed once per batch; scanning the array per entry made ingest
        // quadratic (~225k compares at 672 branches). The stored field stays an
        // array because the slice is JSON-persisted.
        const seen: Record<string, true> = Object.create(null);
        for (const key of ["local", "remote"] as const) {
          for (const id of branchesList.lastFetchedBranchesIds[key]) {
            seen[`${key}:${id}`] = true;
          }
        }

        for (const event of live) {
          const loc = toBranchListLocation(event.data.location);
          if (!isFromPendingBranchList(pendingRepo, commandId, loc)) continue;

          // Checked per event, not per batch: a stream can carry both locations
          // and may own one of them while a newer stream owns the other. An
          // unset owner means no stream started or began here, so accept
          // rather than silently dropping the only stream there is.
          const owner = branchesList.branchListCommandIds?.[loc];
          if (owner && owner !== commandId) continue;

          const branchId = event.data.id;

          const archivedAt =
            loc === "remote"
              ? branchesList.recentlyArchivedRemoteIds?.[branchId]
              : undefined;
          const isArchivedStale =
            archivedAt !== undefined && now - archivedAt < REMOTE_GRACE_MS;
          if (archivedAt !== undefined && !isArchivedStale) {
            delete branchesList.recentlyArchivedRemoteIds?.[branchId];
          }

          // Keep an unchanged entry's object: assigning an equal copy would
          // give the location map a new identity, and every branch selector
          // would copy, filter and re-sort the whole list for nothing.
          const locationMap = branchesList[loc];
          // A map this batch just created is plain, not a draft.
          const previous = (
            isDraft(locationMap) ? original(locationMap) : locationMap
          )?.[branchId];
          const next =
            loc === "remote" && metadata.remoteSource
              ? {
                  ...event.data,
                  source: remoteEntrySource(metadata, event.data),
                }
              : event.data;
          if (!isArchivedStale && (!previous || !isEqual(previous, next))) {
            branchesList[loc][branchId] = next;
          }
          const seenKey = `${loc}:${branchId}`;
          if (!seen[seenKey]) {
            seen[seenKey] = true;
            branchesList.lastFetchedBranchesIds[loc].push(branchId);
          }
        }
      },
    },
    loreBranchListEnd: {
      // `now` rides in meta so the grace-window prune is testable.
      prepare: (
        payload: CorrelatedEvent<
          LoreEventTagLoreEventMap[LoreEventTag.BRANCH_LIST_END],
          BranchListMetadata
        >,
        now: number = Date.now()
      ) => ({ payload, meta: { now } }),
      reducer: (
        state,
        action: PayloadAction<
          CorrelatedEvent<
            LoreEventTagLoreEventMap[LoreEventTag.BRANCH_LIST_END],
            BranchListMetadata
          >,
          string,
          { now: number }
        >
      ) => {
        const { commandId, event, metadata } = action.payload;
        if (!event) return;

        const branchesList = state.list[metadata.repositoryId];
        if (!branchesList || !branchesList.lastFetchedBranchesIds) {
          return;
        }
        const loc = toBranchListLocation(event.data.location);
        if (!isFromPendingBranchList(branchesList, commandId, loc)) return;

        // Only the owner's END prunes: pruning against another stream's part-filled
        // accumulator would delete branches wholesale.
        const owner = branchesList.branchListCommandIds?.[loc];
        if (owner && owner !== commandId) return;

        if (branchesList.activeBranchListCommandIds?.[loc] === commandId) {
          delete branchesList.activeBranchListCommandIds[loc];
        }

        const status = statusOf(branchesList, loc);
        status.completedOnce = true;
        status.listedAt = action.meta.now;
        status.error = null;

        // Indexed once, not scanned per branch — the same quadratic as the entry
        // reducer, over every known branch.
        const fetched: Record<string, true> = Object.create(null);
        for (const id of branchesList.lastFetchedBranchesIds[loc] || []) {
          fetched[id] = true;
        }

        const recent =
          loc === "remote" ? branchesList.recentRemoteIds : undefined;
        if (recent) {
          for (const id of Object.keys(recent)) {
            if (fetched[id]) delete recent[id];
          }
        }

        const archived =
          loc === "remote" ? branchesList.recentlyArchivedRemoteIds : undefined;
        if (archived) {
          for (const id of Object.keys(archived)) {
            if (
              !fetched[id] ||
              action.meta.now - archived[id] >= REMOTE_GRACE_MS
            )
              delete archived[id];
          }
        }

        const keepsFullListEntries =
          loc === "remote" && metadata.remoteSource === "mine";
        // Remove branches not fetched this round
        Object.keys(branchesList[loc]).forEach((id) => {
          if (fetched[id]) return;
          if (
            keepsFullListEntries &&
            (branchesList.remote[id] as StoredRemoteBranchEntry).source ===
              "all"
          ) {
            return;
          }
          const addedAt = recent?.[id];
          if (
            addedAt !== undefined &&
            action.meta.now - addedAt < REMOTE_GRACE_MS
          ) {
            return;
          }
          if (recent) delete recent[id];
          delete branchesList[loc][id];
        });

        return state;
      },
    },
    // A Mine END keeps full-listing entries (All may still be selected), so a
    // full listing run for want of a signed-in user is dropped here once Mine lists.
    remoteFullListingEntriesDropped: (
      state,
      action: PayloadAction<{ repositoryId: string }>
    ) => {
      const repo = state.list[action.payload.repositoryId];
      if (!repo) return;
      for (const [id, entry] of Object.entries(repo.remote)) {
        if ((entry as StoredRemoteBranchEntry).source === "all") {
          delete repo.remote[id];
        }
      }
    },
    mineListingFallbackRecorded: (
      state,
      action: PayloadAction<{
        repositoryId: string;
        userId: string;
        // null once the "mine" listing fits its limits again.
        since: number | null;
      }>
    ) => {
      const { repositoryId, userId, since } = action.payload;
      const repo = state.list[repositoryId];
      if (!repo) return;
      if (since === null) {
        if (repo.mineListingFallbackSince) {
          delete repo.mineListingFallbackSince[userId];
        }
        return;
      }
      repo.mineListingFallbackSince ??= Object.create(null);
      repo.mineListingFallbackSince![userId] = since;
    },
    setSwitchingBranch: (state, action: PayloadAction<boolean>) => {
      state.isSwitchingBranch = action.payload;
    },
    setMergingBranch: (
      state,
      action: PayloadAction<{
        isMerging: boolean;
        expectedConflictsCount?: number;
      }>
    ) => {
      state.isMergingBranch = action.payload.isMerging;
      state.expectedConflictsCount =
        action.payload.expectedConflictsCount ?? null;
      // A fresh merge hasn't settled yet; candidates open on merge.fulfilled.
      state.mergeReleaseCandidates = null;
    },
    postWriteStatusReadVerified: (state) => {
      // A settled merge (candidates open) whose own refresh was skipped on
      // route exit: a status read taken after the write releases the gate.
      if (state.isMergingBranch && state.mergeReleaseCandidates) {
        state.isMergingBranch = false;
        state.expectedConflictsCount = null;
        state.mergeReleaseCandidates = null;
      }
    },
    setMergingFromBranchName: (state, action: PayloadAction<string | null>) => {
      state.mergingFromBranchName = action.payload;
    },
  },
  extraReducers(builder) {
    builder.addCase(repositoryStateRemoved, (state, action) => {
      delete state.list[action.payload.repositoryId];
      delete state.archivingBranches?.[action.payload.repositoryId];
      delete state.lookedUp?.[action.payload.repositoryId];
      delete state.lookupFailedAt?.[action.payload.repositoryId];
    });
    builder.addCase(setBranchFilter, (state, action) => {
      if (action.payload.remoteScope === "mine") {
        for (const repo of Object.values(state.list)) {
          // A cancelled full listing keeps streaming until the mine listing
          // starts; disowning it now drops its late events.
          if (repo.branchListCommandIds?.remote) {
            repo.branchListCommandIds.remote = SCOPE_SWITCH_OWNER;
          }
          for (const [id, entry] of Object.entries(repo.remote)) {
            if ((entry as StoredRemoteBranchEntry).source === "all") {
              delete repo.remote[id];
            }
          }
        }
      }
      if (!action.payload.remote) return;
      // A remote half saved while Remote was off was never listed; it must not
      // pass for a settled baseline until a remote listing runs this session.
      for (const repo of Object.values(state.list)) {
        if (repo.listStatus?.remote.completedOnce) continue;
        repo.savedRemoteListIsBaseline = false;
        repo.listStatus ??= {
          local: newBranchListStatus(),
          remote: newBranchListStatus(),
        };
      }
    });
    builder.addCase(loreBranchInfoLookup.rejected, (state, action) => {
      // A not-found also rejects, so every failure keeps the miss marker and
      // is retried only after LOOKUP_RETRY_MS.
      if (action.meta.condition) return;
      const { repositoryId, branch } = action.meta.arg;
      state.lookupFailedAt ??= {};
      (state.lookupFailedAt[repositoryId] ??= Object.create(null))[branch] =
        Date.now();
    });
    builder.addCase(loreBranchInfoLookup.pending, (state, action) => {
      const { repositoryId, branch } = action.meta.arg;
      state.lookedUp ??= {};
      const lookedUp = (state.lookedUp[repositoryId] ??= Object.create(null));
      if (!Object.hasOwn(lookedUp, branch)) lookedUp[branch] = null;
      delete state.lookupFailedAt?.[repositoryId]?.[branch];
    });
    builder.addCase(loreBranchInfoLookup.fulfilled, (state, action) => {
      const info = action.payload;
      if (!info) return;
      const lookedUp = state.lookedUp?.[action.meta.arg.repositoryId];
      if (!lookedUp) return;
      lookedUp[action.meta.arg.branch] = info;
      lookedUp[info.id] = info;
      lookedUp[info.name] = info;
    });
    builder.addCase(loreBranchInfoRefresh.fulfilled, (state, action) => {
      const info = action.payload;
      const previous =
        state.list[action.meta.arg.repositoryId]?.local[info?.id ?? ""];
      // A branch the list lacks is a listing's to add: info carries no location.
      if (!info || !previous) return;
      const next = {
        ...previous,
        name: info.name,
        category: info.category,
        latest: info.latest,
        stack: info.stack,
        creator: info.creator,
        created: info.created,
      };
      if (!isEqual(previous, next)) {
        state.list[action.meta.arg.repositoryId].local[info.id] = next;
      }
    });
    builder.addCase(loreBranchListStarted, (state, action) => {
      const { repositoryId, location, commandId } = action.payload;
      const repo = state.list[repositoryId];
      if (!repo) return;
      repo.branchListCommandIds ??= {};
      repo.activeBranchListCommandIds ??= {};
      // Also marked active, so a superseded stream's settle can't open the gate
      // before this one's BEGIN.
      for (const loc of location
        ? [location]
        : (["local", "remote"] as const)) {
        repo.branchListCommandIds[loc] = commandId;
        repo.activeBranchListCommandIds[loc] = commandId;
      }
    });
    builder.addMatcher(loreBranchList.pending.match, (state, action) => {
      const { repositoryId } = action.meta.arg;
      const loc = action.meta.arg.location ?? "local";
      state.list[repositoryId] ??= {
        local: {},
        remote: {},
        isListingBranches: false,
      };
      const repo = state.list[repositoryId];
      statusOf(repo, loc).listing = true;
      if (loc === "local") repo.isListingBranches = true;
      repo.pendingBranchListCommandIds ??= {};
      repo.pendingBranchListCommandIds[action.meta.requestId] =
        action.meta.arg.location;

      // Any list started after the archive succeeded reads the post-archive
      // set; the first one claims the hidden entry and releases it on settle.
      const archiving = state.archivingBranches?.[repositoryId];
      if (archiving) {
        for (const entry of Object.values(archiving)) {
          if (entry.status === "archived" && !entry.refreshRequestId) {
            entry.refreshRequestId = action.meta.requestId;
          }
        }
      }
    });
    builder.addMatcher(
      isAnyOf(loreBranchList.fulfilled.match, loreBranchList.rejected.match),
      (state, action) => {
        const { repositoryId } = action.meta.arg;

        settleArchivingEntries(
          state,
          repositoryId,
          action.meta.requestId,
          loreBranchList.fulfilled.match(action)
        );

        const branchesList = state.list[repositoryId];
        if (!branchesList) return;

        delete branchesList.pendingBranchListCommandIds?.[
          action.meta.requestId
        ];

        // A settlement retires its own stream (requestId is its commandId) —
        // the only retirement path for an AbortError, which never emits END.
        const active = branchesList.activeBranchListCommandIds;
        if (active) {
          for (const owned of ["local", "remote"] as const) {
            if (active[owned] !== action.meta.requestId) continue;
            delete active[owned];
            // A combined stream (split off) owns both locations, so its
            // settlement must clear the sibling's flag too.
            statusOf(branchesList, owned).listing = false;
            if (owned === "local") branchesList.isListingBranches = false;
          }
        }

        // Judged per location, so a remote request settling before the local
        // stream's BEGIN can't open the local gate.
        const loc = action.meta.arg.location ?? "local";
        const status = statusOf(branchesList, loc);
        if (active?.[loc]) return;
        status.listing = false;
        if (loc === "local") branchesList.isListingBranches = false;
        // The remote request returns at once with the split off; the combined
        // local stream's END is what records remote data.
        if (!BRANCH_LIST_SPLIT_ENABLED && loc === "remote") return;
        // Listed nothing (no signed-in user yet); the listing that runs once
        // the user is known settles the remote half.
        if (
          loreBranchList.fulfilled.match(action) &&
          action.payload === REMOTE_LISTING_DEFERRED
        ) {
          return;
        }
        // A cancelled stream's list is partial; opening the gate on it is the
        // same bad baseline. The next trigger refetches.
        if (
          loreBranchList.rejected.match(action) &&
          action.error?.name === "AbortError"
        ) {
          return;
        }
        status.completedOnce = true;
        // Only a rejection sets the error; only the owning stream's END clears it, since
        // a cache hit or joined run streamed nothing and can't vouch for a recovery.
        if (loreBranchList.rejected.match(action)) {
          status.error = {
            message: action.error?.message ?? "",
            at: Date.now(),
          };
        }
        // A genuine failure still releases waiters rather than leaving
        // consumers gated on "not loaded yet" forever.
        if (loc === "local") branchesList.hasCompletedBranchList = true;
      }
    );
    builder.addMatcher(
      loreLoadRepository.pending.match,
      (state, action: ReturnType<typeof loreLoadRepository.pending>) => {
        // Any load dispatched after the merge settled may release the gate —
        // including one superseding the authoritative refresh. In-flight
        // loads stay out (they read a pre/mid-merge tree); activate:false
        // imports refresh another repository's entry.
        if (
          state.isMergingBranch &&
          state.mergeReleaseCandidates &&
          action.meta.arg.activate !== false
        ) {
          state.mergeReleaseCandidates[action.meta.requestId] = true;
        }
      }
    );
    builder.addMatcher(
      loreLoadRepository.fulfilled.match,
      (state, action: ReturnType<typeof loreLoadRepository.fulfilled>) => {
        const branchId = action.payload.statusRevision.branch;
        const { pendingSwitch } = state;
        // Only a read of the pinned repository interacts with the pin: another
        // repository's load must neither be judged against it nor spend it.
        // Truthiness, not !== null — state preloaded by tests predates the field
        // and arrives undefined.
        if (pendingSwitch && pendingSwitch.repositoryId === action.payload.id) {
          const racedTheSwitch = pendingSwitch.branchId !== branchId;
          // Burned whether or not the read agreed: one-shot, so a second
          // disagreeing read wins rather than sticking the selector.
          state.pendingSwitch = null;
          if (!racedTheSwitch) {
            state.selectedBranchId = branchId;
          }
        } else {
          state.selectedBranchId = branchId;
        }
        // Only a candidate (post-settle read) may release the gate: a
        // pre-merge or mid-merge load fulfilling now would unblock watcher
        // reads that race the transitional tree.
        if (
          state.isMergingBranch &&
          state.mergeReleaseCandidates?.[action.meta.requestId]
        ) {
          state.isMergingBranch = false;
          state.expectedConflictsCount = null;
          state.mergeReleaseCandidates = null;
        }
        // Don't clear mergingFromBranchName yet - we need it during conflict resolution
      }
    );
    builder.addMatcher(
      loreLoadRepository.rejected.match,
      (state, action: ReturnType<typeof loreLoadRepository.rejected>) => {
        const candidates = state.mergeReleaseCandidates;
        if (!state.isMergingBranch || !candidates?.[action.meta.requestId]) {
          return;
        }
        delete candidates[action.meta.requestId];
        // Superseded: the superseding load is a candidate itself; the release
        // decision passes to it.
        if (action.payload === "superseded") return;
        // Genuine failure with no other candidate in flight must still
        // release — everything suppresses on isMergingBranch, so a stuck flag
        // leaves status stale indefinitely. Watchers then re-read.
        if (Object.keys(candidates).length === 0) {
          state.isMergingBranch = false;
          state.expectedConflictsCount = null;
          state.mergeReleaseCandidates = null;
        }
      }
    );
    builder.addMatcher(loreBranchSwitch.pending.match, (state, action) => {
      const { repositoryId, branch } = action.meta.arg;
      state.isSwitchingBranch = true;
      // Only the first switch of a chain records the pre-switch selection —
      // taking it again mid-chain would record the previous switch's optimistic
      // pick and revert to a branch that was never checked out.
      if (!state.switchRequestId) {
        state._previousSelectedBranchId = state.selectedBranchId;
      }
      state.switchRequestId = action.meta.requestId;
      // Only a resolved target may be pinned. Pinning the still-selected
      // pre-switch id would make every correct post-switch read disagree.
      state.pendingSwitch = null;

      const repository = state.list[repositoryId];
      if (!repository) return;

      const localBranchToSwitchTo = Object.values(repository.local ?? {}).find(
        (b) => b.name === branch
      );
      const remoteBranchToSwitchTo = localBranchToSwitchTo
        ? undefined
        : Object.values(repository.remote ?? {}).find((b) => b.name === branch);

      if (remoteBranchToSwitchTo) {
        repository.local[remoteBranchToSwitchTo.id] = {
          ...remoteBranchToSwitchTo,
          location: LoreBranchLocation.LOCAL,
        };
      }

      const target = localBranchToSwitchTo ?? remoteBranchToSwitchTo;
      if (!target) return;

      state.selectedBranchId = target.id;
      state.pendingSwitch = { repositoryId, branchId: target.id };
    });
    builder.addMatcher(loreBranchSwitch.fulfilled.match, (state, action) => {
      if (state.switchRequestId !== action.meta.requestId) return;
      state.isSwitchingBranch = false;
      state.switchRequestId = null;
    });
    builder.addMatcher(loreBranchSwitch.rejected.match, (state, action) => {
      // A newer switch already owns the selection; reverting here would undo it.
      if (state.switchRequestId !== action.meta.requestId) return;
      state.isSwitchingBranch = false;
      state.switchRequestId = null;
      state.selectedBranchId = state._previousSelectedBranchId;
      state.pendingSwitch = null;
    });
    builder.addMatcher(loreBranchCreate.fulfilled.match, (state, action) => {
      // Creating off a base branch switches to the base first, arming the pin;
      // the create then checks out the new branch, so the next read reports a
      // branch the pin can't know about. Retire it rather than drop that read.
      state.pendingSwitch = null;
      // A create with an explicit id is a restore: the archive no longer applies.
      const { repositoryId, id } = action.meta.arg;
      if (id) {
        delete state.list[repositoryId]?.recentlyArchivedRemoteIds?.[id];
      }
    });
    builder.addMatcher(loreBranchMerge.pending.match, (state, action) => {
      // Store the source branch name for conflict resolution display
      state.mergingFromBranchName = action.meta.arg.branch ?? null;
    });
    builder.addMatcher(loreBranchMerge.fulfilled.match, (state) => {
      // The tree is final from here on: start collecting the status loads
      // allowed to release the gate. The authoritative refresh (dispatched on
      // this action, post-reducer) is always among them.
      if (state.isMergingBranch) {
        state.mergeReleaseCandidates = {};
      }
    });
    builder.addMatcher(loreBranchMerge.rejected.match, (state) => {
      state.isMergingBranch = false;
      state.expectedConflictsCount = null;
      state.mergingFromBranchName = null;
      state.mergeReleaseCandidates = null;
    });
    builder.addMatcher(loreBranchPush.pending.match, (state) => {
      state.isPushingBranch = true;
    });
    builder.addMatcher(loreBranchPush.fulfilled.match, (state, action) => {
      state.isPushingBranch = false;
      const { repositoryId, branch: branchName } = action.meta.arg;
      const repo = state.list[repositoryId];
      if (!repo) return;

      const localBranch = branchName
        ? Object.values(repo.local).find((b) => b.name === branchName)
        : repo.local[state.selectedBranchId ?? ""];

      if (localBranch) {
        copyToRemote(repo, localBranch, action.payload?.currentUserId);
      }
    });
    builder.addMatcher(loreBranchPush.rejected.match, (state) => {
      state.isPushingBranch = false;
    });
    builder.addMatcher(loreBranchArchive.pending.match, (state, action) => {
      const { repositoryId, branch } = action.meta.arg;
      state.archivingBranches ??= {};
      const archiving = (state.archivingBranches[repositoryId] ??=
        Object.create(null) as Record<string, ArchivingBranch>);
      archiving[branch] = {
        requestId: action.meta.requestId,
        status: "pending",
      };
    });
    builder.addMatcher(loreBranchArchive.fulfilled.match, (state, action) => {
      const { repositoryId, branch } = action.meta.arg;
      const repo = state.list[repositoryId];
      const remoteEntry =
        repo && Object.values(repo.remote).find((b) => b.name === branch);
      if (repo && remoteEntry) {
        delete repo.remote[remoteEntry.id];
        repo.recentlyArchivedRemoteIds ??= Object.create(null) as Record<
          string,
          number
        >;
        repo.recentlyArchivedRemoteIds[remoteEntry.id] = Date.now();
      }

      const entry = state.archivingBranches?.[repositoryId]?.[branch];
      if (entry?.requestId !== action.meta.requestId) return;
      entry.status = "archived";
    });
    builder.addMatcher(loreBranchArchive.rejected.match, (state, action) => {
      const { repositoryId, branch } = action.meta.arg;
      const archiving = state.archivingBranches?.[repositoryId];
      if (archiving?.[branch]?.requestId !== action.meta.requestId) return;
      delete archiving[branch];
    });
    builder.addMatcher(loreBranchMergeAbort.fulfilled.match, (state) => {
      state.mergingFromBranchName = null;
    });
    builder.addMatcher(loreRevisionCommit.fulfilled.match, (state) => {
      // Clear merge source after conflicts are committed
      state.mergingFromBranchName = null;
    });
  },
});

export const {
  setCreateBranchError,
  remoteBranchTipsPushed,
  loreBranchListBegin,
  loreBranchListEntries,
  loreBranchListEnd,
  mineListingFallbackRecorded,
  remoteFullListingEntriesDropped,
  setSwitchingBranch,
  setMergingBranch,
  postWriteStatusReadVerified,
  setMergingFromBranchName,
} = branchesSlice.actions;
export default branchesSlice.reducer;
