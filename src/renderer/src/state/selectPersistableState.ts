// SPDX-FileCopyrightText: 2026 Epic Games, Inc.
// SPDX-License-Identifier: MIT
//
// Kept out of statePersistor: that module imports the live store at module
// scope, which builds the whole app store on import (and hangs tests).

import {
  PERSISTED_SLICE_KEYS,
  type PersistedSliceKey,
} from "@shared/reduxStateSlices";
import { isEqual } from "radash";

import type { StoredRemoteBranchEntry } from "./slices/branchesSlice";
import type { SliceRepository } from "./slices/repositoriesSlice";
import type { RootState } from "./store";
import type { LoreBranchListEntryEventData } from "@lore-vcs/sdk/types/events";

type BranchRepo = RootState["branches"]["list"][string];

// Keyed on the live object, so one the reducers left alone keeps the same
// saved copy and the slice comparison in persistedSlice stops at its reference.
const memoisePerEntry = <Entry extends object, Saved>(
  build: (entry: Entry) => Saved
): ((entry: Entry) => Saved) => {
  const saved = new WeakMap<Entry, Saved>();
  return (entry) => {
    if (saved.has(entry)) return saved.get(entry) as Saved;
    const built = build(entry);
    saved.set(entry, built);
    return built;
  };
};

export const savedBranchIds = (
  ...lists: (Record<string, unknown> | undefined)[]
): Record<string, true> => {
  const ids: Record<string, true> = Object.create(null);
  for (const list of lists) {
    for (const id of Object.keys(list ?? {})) ids[id] = true;
  }
  return ids;
};

// The cut depends on the saved-id set as well as the entry, so a copy keyed
// on the entry alone would go stale when an ancestor stops being saved. The
// cut length is found afresh each time (usually at index 0, so cheap), and the
// memoised copy is reused only when the entry and that length both match.
const trimmedEntries = new WeakMap<
  LoreBranchListEntryEventData,
  { keep: number; trimmed: LoreBranchListEntryEventData }
>();

// Saves the chain only up to the nearest ancestor that is itself saved; the
// live listing brings the full chain back. Restored entries reach plugins
// before the first relist, so stopping at an archived or otherwise unsaved
// parent would leave the branch with no ancestor until then.
const trimBranchStack = (
  entry: LoreBranchListEntryEventData,
  savedIds: Record<string, true>
): LoreBranchListEntryEventData => {
  const stack = Array.isArray(entry.stack) ? entry.stack : null;
  const nearestSaved =
    stack?.findIndex((point) => point.branch in savedIds) ?? -1;
  const keep = !stack
    ? 0
    : nearestSaved === -1
      ? stack.length
      : nearestSaved + 1;
  const cached = trimmedEntries.get(entry);
  if (cached && cached.keep === keep) return cached.trimmed;
  const trimmed: LoreBranchListEntryEventData = {
    ...entry,
    stack: !stack ? [] : nearestSaved === -1 ? stack : stack.slice(0, keep),
  };
  trimmedEntries.set(entry, { keep, trimmed });
  return trimmed;
};

export const trimBranchStacks = (
  entries: Record<string, LoreBranchListEntryEventData>,
  savedIds: Record<string, true>
): Record<string, LoreBranchListEntryEventData> =>
  Object.fromEntries(
    Object.entries(entries).map(([id, entry]) => [
      id,
      trimBranchStack(entry, savedIds),
    ])
  );

// Only the user's own remote branches are saved: the full list can run to
// tens of thousands and is listed again only on request.
const savedRemoteEntries = (
  remote: Record<string, StoredRemoteBranchEntry>
): Record<string, StoredRemoteBranchEntry> => {
  const saved: Record<string, StoredRemoteBranchEntry> = Object.create(null);
  for (const [id, entry] of Object.entries(remote)) {
    if (entry.source === "mine") saved[id] = entry;
  }
  return saved;
};

// Session-only: restored stream ids would drop events or leave isListingBranches
// stuck, and restored listStatus would claim listings that never ran.
const stripBranchRepo = memoisePerEntry((repo: BranchRepo) => {
  const {
    branchListCommandIds: _cmd,
    activeBranchListCommandIds: _active,
    pendingBranchListCommandIds: _pending,
    listStatus: _status,
    recentRemoteIds: _recent,
    recentlyArchivedRemoteIds: _archived,
    savedRemoteListIsBaseline: _baseline,
    ...coreRepo
  } = repo;
  const fetched = coreRepo.lastFetchedBranchesIds;
  const sorted = (ids: string[]) =>
    Array.isArray(ids) ? [...ids].sort() : ids;
  const remote = savedRemoteEntries(coreRepo.remote);
  // Derived from this repo object alone, so memoising on it stays correct.
  const savedIds = savedBranchIds(coreRepo.local, remote);
  return {
    ...coreRepo,
    local: trimBranchStacks(coreRepo.local, savedIds),
    remote: trimBranchStacks(remote, savedIds),
    // Readers only iterate these ids and test membership, but a relist can
    // return the same branches in another order; sorted, an unchanged relist
    // keeps the same saved form and is not written again.
    ...(fetched && {
      lastFetchedBranchesIds: {
        local: sorted(fetched.local),
        remote: Array.isArray(fetched.remote)
          ? sorted(fetched.remote.filter((id) => Object.hasOwn(remote, id)))
          : fetched.remote,
      },
    }),
  };
});

// Recomputed each load/scan; don't persist (wasteful + risks staleness).
// scanCommandId points at this session's worker, so a restored one is
// dead and would give the banner a Stop that cancels nothing.
// currentUserRequestId likewise names this session's lookup, and
// openScanLoadRequestId this session's load.
// activeViewRules is re-read on every activating load, and the CLI
// can change the view between sessions.
const stripRepository = memoisePerEntry((repo: SliceRepository) => {
  const {
    statusFiles: _sf,
    ignoredPaths: _ip,
    outOfViewPaths: _ovp,
    activeViewRules: _avr,
    vfsType: _vt,
    scanCommandId: _sc,
    scanStartedAt: _ss,
    scanEstimatedDurationMs: _sed,
    currentUserRequestId: _cur,
    openScanLoadRequestId: _oslr,
    ...coreRepo
  } = repo;
  return {
    ...coreRepo,
    statusFiles: [] as SliceRepository["statusFiles"],
    ignoredPaths: [] as string[],
    outOfViewPaths: [] as string[],
  };
});

// A slice's saved form keeps its reference until its content changes, which
// is what lets the persistor send only changed slices. Rebuilt only when an
// input reference moved; a rebuild deep-equal to the last one hands the last
// one back. That covers the churn the inputs alone would not: a status refresh
// replaces every repositories.list entry, and a branch listing replaces each
// branches.list entry, without touching a saved field. Deep-equal stops at
// shared references, so each unchanged branch entry costs one comparison.
const persistedSlice = <Inputs extends readonly unknown[], Output>(
  pick: (state: RootState) => Inputs,
  build: (...inputs: [...Inputs]) => Output
): ((state: RootState) => Output) => {
  let last: { inputs: Inputs; output: Output } | undefined;
  return (state) => {
    const inputs = pick(state);
    const previous = last;
    if (
      previous &&
      inputs.every((input, i) => Object.is(input, previous.inputs[i]))
    ) {
      return previous.output;
    }
    const built = build(...inputs);
    const output =
      previous && isEqual(previous.output, built) ? previous.output : built;
    last = { inputs, output };
    return output;
  };
};

export const persistedSliceSelectors = {
  global: persistedSlice(
    (state) => [state.global] as const,
    (global) => ({
      ...global,
      // Only a live org plugin may enable these sections (re-asserted via
      // org.setOrganizations on activation); a persisted `true` would show
      // empty sections forever after an uninstall.
      showOrgAndPersonalSections: false,
    })
  ),
  auth: persistedSlice(
    (state) => [state.auth] as const,
    (auth) => auth
  ),
  branches: persistedSlice(
    (state) => [state.branches.list] as const,
    (list) => ({
      list: Object.fromEntries(
        Object.entries(list).map(([id, repo]) => [id, stripBranchRepo(repo)])
      ),
    })
  ),
  users: persistedSlice(
    (state) => [state.users] as const,
    (users) => users
  ),
  servers: persistedSlice(
    (state) => [state.servers.list, state.servers.repositoriesCache] as const,
    (list, repositoriesCache) => ({ list, repositoriesCache })
  ),
  repositories: persistedSlice(
    (state) =>
      [
        state.repositories.list,
        state.repositories.lastLoadedRepositoryHash,
        state.repositories.currentUserOrgName,
        state.repositories.repoLastUpdated,
      ] as const,
    (list, lastLoadedRepositoryHash, currentUserOrgName, repoLastUpdated) => ({
      list: Object.fromEntries(
        Object.entries(list)
          .filter(
            (entry): entry is [string, SliceRepository] =>
              entry[1] !== undefined
          )
          .map(([id, repo]) => [id, stripRepository(repo)])
      ),
      lastLoadedRepositoryHash,
      currentUserOrgName,
      // Persisted so the list sorts right on first paint; a timestamp belongs to
      // a revision, so it can't go stale. Unresolved entries retry next launch.
      repoLastUpdated: Object.fromEntries(
        Object.entries(repoLastUpdated).filter(
          ([, entry]) => entry?.timestamp != null
        )
      ),
    })
  ),
  // revisions is not saved: it grew to most of the row and every save froze
  // main. Each reader loads history from Lore when the cache is empty.
  // SDK has no call reporting the active view (ref 25250); persist it or a
  // restart loses which named file was applied.
  repositoryView: persistedSlice(
    (state) => [state.repositoryView] as const,
    (repositoryView) => repositoryView
  ),
  // Carried whole (ref 25924): the interrupted-apply marker must survive a
  // quit. pendingViewApplyPersistMiddleware flushes it immediately, not on
  // the usual 1s debounce.
  pendingViewApply: persistedSlice(
    (state) => [state.pendingViewApply] as const,
    (pendingViewApply) => pendingViewApply
  ),
} satisfies Record<PersistedSliceKey, (state: RootState) => unknown>;

type PersistableState = {
  [K in PersistedSliceKey]: ReturnType<(typeof persistedSliceSelectors)[K]>;
};

export const selectPersistableState = (state: RootState): PersistableState => {
  const persisted: Partial<Record<PersistedSliceKey, unknown>> = {};
  for (const key of PERSISTED_SLICE_KEYS) {
    persisted[key] = persistedSliceSelectors[key](state);
  }
  return persisted as PersistableState;
};
