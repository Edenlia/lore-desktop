// SPDX-FileCopyrightText: 2026 Epic Games, Inc.
// SPDX-License-Identifier: MIT

import { LoreBranchLocation, LoreEventTag } from "@lore-vcs/sdk/types/enums";
import {
  awaitLoreInvoke,
  createAbortError,
} from "@renderer/utils/awaitLoreInvoke";
import { branchListGlobalArgs } from "@renderer/utils/branchListScope";
import { hashRepositoryPath } from "@renderer/utils/hashRepositoryPath";
import { revisionGraphBranchToListEntry } from "@renderer/utils/revisionGraphBranchToListEntry";
import { ulid } from "ulid";

import {
  isLocalOnlyRemoteUrl,
  readRepositoryConfig,
} from "./loreLoadRepository";
import {
  loreBranchListBegin,
  loreBranchListEnd,
  loreBranchListEntries,
  mineListingFallbackRecorded,
} from "../slices/branchesSlice";

import type { BranchListMetadata } from "./loreBranchList";
import type { AppDispatch, RootState } from "../store";
import type {
  LoreBranchListArgs,
  LoreRevisionGraphBranchListArgs,
  LoreRevisionGraphBranchResolveArgs,
  LoreStorageCloseArgs,
  LoreStorageOpenArgs,
} from "@lore-vcs/sdk/types/args";
import type {
  LoreBranchListEntryEventData,
  LoreEventTagLoreEventMap,
  LoreRevisionGraphBranchEventData,
  LoreStorageOpenedEventData,
} from "@lore-vcs/sdk/types/events";
import type { OperationHandle } from "@renderer/observability/operation";

// Placeholders until measured on a large repository. Past either limit the
// user's own branches are cheaper to filter out of the full remote list.
export const MINE_LISTING_MAX_MATCHES = 80;
export const MINE_LISTING_MAX_MS = 2000;
export const MINE_LISTING_RETRY_MS = 7 * 24 * 60 * 60 * 1000;
export const REMOTE_ENTRY_READ_BATCH = 8;
// Bounds the wait for a cold load's local listing: a slow one must not stall
// the remote listing, which then misses only other users' local branches.
export const LOCAL_LISTING_WAIT_MS = 5000;

export interface RemoteBranchListMineRun {
  path: string;
  repositoryId: string;
  // The listing request's id: the slice folds only its events.
  commandId: string;
  signal: AbortSignal;
  dispatch: AppDispatch;
  getState: () => RootState;
  enqueuedAt?: number;
  queueRun?: { reportCommandId(id: string): void };
  operation?: OperationHandle;
  trigger?: "user";
}

type GraphListing =
  | { kind: "listed"; entries: LoreBranchListEntryEventData[] }
  | { kind: "overflowed" };

function rejectOnAbort(signal: AbortSignal): Promise<never> {
  return new Promise((_resolve, reject) => {
    if (signal.aborted) reject(createAbortError());
    signal.addEventListener("abort", () => reject(createAbortError()), {
      once: true,
    });
  });
}

const localListings: Record<string, Promise<unknown>> = Object.create(null);

export function trackLocalBranchListing(
  repositoryId: string,
  listing: Promise<unknown>
): void {
  localListings[repositoryId] = listing;
  const release = () => {
    if (localListings[repositoryId] === listing) {
      delete localListings[repositoryId];
    }
  };
  listing.then(release, release);
}

// On a cold load the local list may not have arrived yet; without it, local
// branches others created get no remote entry until the next listing.
async function localListingSettled(
  run: RemoteBranchListMineRun
): Promise<void> {
  const listing = localListings[run.repositoryId];
  if (!listing) return;
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    await Promise.race([
      listing.then(
        () => {},
        () => {}
      ),
      new Promise<void>((resolve) => {
        timer = setTimeout(resolve, LOCAL_LISTING_WAIT_MS);
      }),
      rejectOnAbort(run.signal),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

function storeMineEntries(
  run: RemoteBranchListMineRun,
  userId: string,
  entries: LoreBranchListEntryEventData[]
): void {
  const metadata: BranchListMetadata = {
    repositoryId: run.repositoryId,
    remoteSource: "mine",
    currentUserId: userId,
  };
  const location = LoreBranchLocation.REMOTE;
  const { commandId, dispatch } = run;
  dispatch(
    loreBranchListBegin({
      commandId,
      metadata,
      event: { tag: LoreEventTag.BRANCH_LIST_BEGIN, data: { location } },
    } as Parameters<typeof loreBranchListBegin>[0])
  );
  dispatch(
    loreBranchListEntries({
      commandId,
      metadata,
      events: entries.map((data) => ({
        tag: LoreEventTag.BRANCH_LIST_ENTRY,
        data,
      })) as LoreEventTagLoreEventMap[LoreEventTag.BRANCH_LIST_ENTRY][],
    })
  );
  dispatch(
    loreBranchListEnd({
      commandId,
      metadata,
      event: {
        tag: LoreEventTag.BRANCH_LIST_END,
        data: { location, count: entries.length },
      },
    } as Parameters<typeof loreBranchListEnd>[0])
  );
}

// Local branches another user created: the creator filter leaves out their
// remote entries, which carry the row's Remote tag.
function localBranchesByOthers(
  state: RootState,
  repositoryId: string,
  userId: string
): LoreBranchListEntryEventData[] {
  const local = state.branches.list[repositoryId]?.local ?? {};
  return Object.values(local).filter(
    (branch) => !branch.archived && branch.creator !== userId
  );
}

// A branch the remote lacks fails with "branch not found"; that and any other
// failed read leave the row local-only rather than fail the listing.
async function readRemoteEntry(
  run: RemoteBranchListMineRun,
  handleId: number,
  local: LoreBranchListEntryEventData
): Promise<LoreBranchListEntryEventData | undefined> {
  let found: LoreBranchListEntryEventData | undefined;
  try {
    await awaitLoreInvoke<LoreRevisionGraphBranchResolveArgs>({
      resolveOnComplete: true,
      args: {
        commandId: ulid(),
        loreLibCall: "revisionGraphBranchResolve",
        loreGlobalArgs: branchListGlobalArgs("remote"),
        loreLibArgs: {
          store: { handleId },
          repository: run.repositoryId,
          name: local.name,
        },
        repositoryPath: run.path,
      },
      onEvent: (event) => {
        if (event.tag !== LoreEventTag.REVISION_GRAPH_BRANCH) return;
        const data = event.data as LoreRevisionGraphBranchEventData;
        // Names resolve regardless of case, so another branch can answer.
        if (data.branch !== local.id || data.archived) return;
        found = revisionGraphBranchToListEntry(data);
      },
    });
  } catch {
    return undefined;
  }
  return found;
}

async function readRemoteEntries(
  run: RemoteBranchListMineRun,
  handleId: number,
  locals: LoreBranchListEntryEventData[]
): Promise<LoreBranchListEntryEventData[]> {
  const found: LoreBranchListEntryEventData[] = [];
  for (let i = 0; i < locals.length; i += REMOTE_ENTRY_READ_BATCH) {
    if (run.signal.aborted) break;
    const batch = locals.slice(i, i + REMOTE_ENTRY_READ_BATCH);
    for (const entry of await Promise.all(
      batch.map((local) => readRemoteEntry(run, handleId, local))
    )) {
      if (entry) found.push(entry);
    }
  }
  return found;
}

// The handle closes only once the listing and its reads settle: a call runs in
// main's SDK instance, where a cancel does not stop it, and closing the handle
// under a running call is not safe.
async function listThroughRevisionGraph(
  run: RemoteBranchListMineRun,
  userId: string,
  remoteUrl: string,
  othersLocal: LoreBranchListEntryEventData[]
): Promise<GraphListing> {
  let storeHandleId: number | undefined;
  await awaitLoreInvoke<LoreStorageOpenArgs>({
    resolveOnComplete: true,
    args: {
      commandId: ulid(),
      loreLibCall: "storageOpen",
      // Empty root: main only opens an in-memory store with no repository.
      repositoryPath: "",
      loreLibArgs: {
        repositoryPath: "",
        inMemory: true,
        hasRemoteConfig: true,
        remoteConfig: { remoteUrl },
      },
    },
    onEvent: (event) => {
      if (event.tag === LoreEventTag.STORAGE_OPENED) {
        storeHandleId = (event.data as LoreStorageOpenedEventData).handleId;
      }
    },
    errorFallback: "Failed to open an in-memory store bound to the remote",
  });
  if (storeHandleId === undefined) {
    throw new Error("storageOpen did not report a handle");
  }
  const handleId = storeHandleId;
  const close = () =>
    awaitLoreInvoke<LoreStorageCloseArgs>({
      args: {
        commandId: ulid(),
        loreLibCall: "storageClose",
        repositoryPath: "",
        loreLibArgs: { handle: { handleId } },
      },
    }).catch(() => {});

  const entries: LoreBranchListEntryEventData[] = [];
  let overflowed = false;
  let overflow: () => void = () => {};
  const overflowSignal = new Promise<GraphListing>((resolve) => {
    overflow = () => {
      overflowed = true;
      resolve({ kind: "overflowed" });
    };
  });
  const timer = setTimeout(() => overflow(), MINE_LISTING_MAX_MS);

  const listing = awaitLoreInvoke<LoreRevisionGraphBranchListArgs>({
    enqueuedAt: run.enqueuedAt,
    queueRun: run.queueRun,
    operation: run.operation,
    resolveOnComplete: true,
    args: {
      commandId: run.commandId,
      trigger: run.trigger,
      loreLibCall: "revisionGraphBranchList",
      loreGlobalArgs: branchListGlobalArgs("remote"),
      loreLibArgs: {
        store: { handleId },
        repository: run.repositoryId,
        includeArchived: false,
        creator: userId,
      },
      repositoryPath: run.path,
    },
    onEvent: (event) => {
      if (overflowed || event.tag !== LoreEventTag.REVISION_GRAPH_BRANCH) {
        return;
      }
      const data = event.data as LoreRevisionGraphBranchEventData;
      // The server filters by creator; checked again so no other user's
      // branch reaches the slice whatever the server returns.
      if (data.archived || data.creator !== userId) return;
      entries.push(revisionGraphBranchToListEntry(data));
      if (entries.length > MINE_LISTING_MAX_MATCHES) overflow();
    },
  });
  // The time limit covers the listing only; past it, the remote entry reads
  // run on the same handle before it closes.
  const reads = listing.then(() => {
    clearTimeout(timer);
    return overflowed ? [] : readRemoteEntries(run, handleId, othersLocal);
  });
  void reads.then(close, close);

  try {
    return await Promise.race([
      reads.then(
        (found): GraphListing => ({
          kind: "listed",
          entries: [...entries, ...found],
        })
      ),
      overflowSignal,
      rejectOnAbort(run.signal),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

// The full remote list, filtered here so only the user's branches, and the
// remote entries of local branches, reach Redux.
async function listThroughFullList(
  run: RemoteBranchListMineRun,
  userId: string,
  commandId: string,
  othersLocal: LoreBranchListEntryEventData[]
): Promise<LoreBranchListEntryEventData[]> {
  const localIds: Record<string, true> = Object.create(null);
  for (const local of othersLocal) localIds[local.id] = true;
  const entries: LoreBranchListEntryEventData[] = [];
  await awaitLoreInvoke<LoreBranchListArgs>({
    enqueuedAt: run.enqueuedAt,
    queueRun: commandId === run.commandId ? run.queueRun : undefined,
    operation: run.operation,
    signal: run.signal,
    resolveOnComplete: true,
    args: {
      commandId,
      trigger: run.trigger,
      loreLibCall: "branchList",
      loreGlobalArgs: branchListGlobalArgs("remote"),
      loreLibArgs: {},
      repositoryPath: run.path,
      // No metadata: loreMiddleware skips branch-list events without it, so
      // the unfiltered stream never reaches the slice.
    },
    onEvent: (event) => {
      if (event.tag !== LoreEventTag.BRANCH_LIST_ENTRY) return;
      const data = event.data as LoreBranchListEntryEventData;
      if (data.archived) return;
      if (data.creator === userId || localIds[data.id]) entries.push(data);
    },
  });
  return entries;
}

function fallbackSince(
  state: RootState,
  repositoryId: string,
  userId: string
): number | undefined {
  const record = state.branches.list[repositoryId]?.mineListingFallbackSince;
  return record && Object.hasOwn(record, userId) ? record[userId] : undefined;
}

// Lists the remote branches the signed-in user created, plus the remote entries
// of local branches others created, and folds them into the remote half as
// "mine". Returns without listing when there is no signed-in
// user or no real remote.
export async function runRemoteBranchListMine(
  run: RemoteBranchListMineRun
): Promise<void> {
  const repository =
    run.getState().repositories.list[hashRepositoryPath(run.path)];
  const userId = repository?.currentUser?.id;
  if (!userId || repository?.isLocalOnly) return;
  const remoteUrl = (
    await readRepositoryConfig(run.path, "remote_url")
  )?.trim();
  if (!remoteUrl || isLocalOnlyRemoteUrl(remoteUrl)) return;
  if (run.signal.aborted) throw createAbortError();

  await localListingSettled(run);
  const othersLocal = localBranchesByOthers(
    run.getState(),
    run.repositoryId,
    userId
  );
  const since = fallbackSince(run.getState(), run.repositoryId, userId);
  const now = Date.now();
  if (since === undefined || now - since >= MINE_LISTING_RETRY_MS) {
    const listed = await listThroughRevisionGraph(
      run,
      userId,
      remoteUrl,
      othersLocal
    );
    if (listed.kind === "listed") {
      storeMineEntries(run, userId, listed.entries);
      if (since !== undefined) {
        run.dispatch(
          mineListingFallbackRecorded({
            repositoryId: run.repositoryId,
            userId,
            since: null,
          })
        );
      }
      return;
    }
    run.dispatch(
      mineListingFallbackRecorded({
        repositoryId: run.repositoryId,
        userId,
        since: now,
      })
    );
    // The overflowed call may still be running under run.commandId.
    const entries = await listThroughFullList(run, userId, ulid(), othersLocal);
    storeMineEntries(run, userId, entries);
    return;
  }
  const entries = await listThroughFullList(
    run,
    userId,
    run.commandId,
    othersLocal
  );
  storeMineEntries(run, userId, entries);
}
