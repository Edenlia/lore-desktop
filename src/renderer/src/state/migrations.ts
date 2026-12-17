// SPDX-FileCopyrightText: 2026 Epic Games, Inc.
// SPDX-License-Identifier: MIT

import { hashRepositoryPath } from "@renderer/utils/hashRepositoryPath";
import { normalizeRepositoryPath } from "@renderer/utils/normalizeRepositoryPath";

import { savedBranchIds, trimBranchStacks } from "./selectPersistableState";

import type { StoredRemoteBranchEntry } from "./slices/branchesSlice";
import type { BranchFilter } from "./slices/globalSlice";
import type { SliceRepository } from "./slices/repositoriesSlice";
import type { RootState } from "./store";

// Loaded persisted state may carry legacy fields no longer present in the
// current type. Migrations operate on this loose shape; the caller narrows
// back to Partial<RootState> after running.
type LegacyRepositoriesShape = Partial<RootState>["repositories"] & {
  favorites?: string[];
  lastLoadedRepositoryId?: string;
  lastLoadedRepositoryPath?: string;
  list?: Record<string, SliceRepository | undefined>;
};

export type MigrationState = Partial<RootState> & {
  repositories?: LegacyRepositoriesShape;
};

interface Migration {
  version: number;
  apply: (state: MigrationState) => MigrationState;
}

// Move legacy `favorites: string[]` onto inline `isFavorite` flags.
const favoritesToIsFavorite = (state: MigrationState): MigrationState => {
  const repos = state.repositories;
  if (!repos?.favorites) return state;
  for (const id of repos.favorites) {
    const entry = repos.list?.[id];
    if (entry) entry.isFavorite = true;
  }
  delete repos.favorites;
  return state;
};

// Re-key `repositories.list` from URC id → repositoryPath.
const rekeyByPath = (state: MigrationState): MigrationState => {
  const repos = state.repositories;
  if (!repos?.list) return state;
  const rekeyed: Record<string, SliceRepository | undefined> = {};
  for (const entry of Object.values(repos.list)) {
    if (entry?.repositoryPath) rekeyed[entry.repositoryPath] = entry;
  }
  repos.list = rekeyed;
  return state;
};

// Rename `lastLoadedRepositoryId` → `lastLoadedRepositoryPath` (looking up
// the matching entry's path).
const renameLastLoadedRepository = (state: MigrationState): MigrationState => {
  const repos = state.repositories;
  if (!repos || repos.lastLoadedRepositoryId === undefined) return state;
  const previouslyLoaded = Object.values(repos.list ?? {}).find(
    (r) => r?.id === repos.lastLoadedRepositoryId
  );
  repos.lastLoadedRepositoryPath = previouslyLoaded?.repositoryPath ?? "";
  delete repos.lastLoadedRepositoryId;
  return state;
};

// Re-key `repositories.list` from `repositoryPath` → hashed key, and rename
// `lastLoadedRepositoryPath` → `lastLoadedRepositoryHash` (rehashing the
// stored value). Makes keys opaque and OS-safe for use in URLs.
const pathKeyToHash = (state: MigrationState): MigrationState => {
  const repos = state.repositories;
  if (!repos) return state;
  if (repos.list) {
    const rekeyed: Record<string, SliceRepository | undefined> = {};
    for (const entry of Object.values(repos.list)) {
      if (entry?.repositoryPath) {
        rekeyed[hashRepositoryPath(entry.repositoryPath)] = entry;
      }
    }
    repos.list = rekeyed;
  }
  if (repos.lastLoadedRepositoryPath !== undefined) {
    repos.lastLoadedRepositoryHash = repos.lastLoadedRepositoryPath
      ? hashRepositoryPath(repos.lastLoadedRepositoryPath)
      : "";
    delete repos.lastLoadedRepositoryPath;
  }
  return state;
};

// Normalise each entry's repositoryPath (strip trailing separator, collapse
// duplicate ones) and re-hash the key. Earlier sessions stored paths verbatim
// from the OS dialog / CLI, so the same physical repo could end up as two
// entries differing only by trailing slash. Collapsing on the hashed key
// keeps the most recently rebuilt entry.
const dedupeNormalizedPath = (state: MigrationState): MigrationState => {
  const repos = state.repositories;
  if (!repos?.list) return state;

  // Track the previously-loaded entry by its old hash before we rebuild keys.
  const previousLastLoaded = repos.lastLoadedRepositoryHash
    ? repos.list[repos.lastLoadedRepositoryHash]
    : undefined;

  const rekeyed: Record<string, SliceRepository | undefined> = {};
  for (const entry of Object.values(repos.list)) {
    if (!entry?.repositoryPath) continue;
    const normalized = normalizeRepositoryPath(entry.repositoryPath);
    entry.repositoryPath = normalized;
    rekeyed[hashRepositoryPath(normalized)] = entry;
  }
  repos.list = rekeyed;

  if (previousLastLoaded?.repositoryPath) {
    repos.lastLoadedRepositoryHash = hashRepositoryPath(
      previousLastLoaded.repositoryPath
    );
  }
  return state;
};

// Names are opaque now — the client no longer extracts an org. Null any
// persisted orgName so existing installs stop showing stale org tags without a
// reset, across both the local list and the remote server cache.
const clearPersistedOrgNames = (state: MigrationState): MigrationState => {
  for (const entry of Object.values(state.repositories?.list ?? {})) {
    if (entry) entry.orgName = null;
  }
  for (const list of Object.values(state.servers?.repositoriesCache ?? {})) {
    for (const entry of list ?? []) {
      entry.orgName = null;
    }
  }
  return state;
};

// Revisions are no longer saved; drop an older row's copy so restoring it
// doesn't load megabytes of stale history into memory one last time.
const dropPersistedRevisions = (state: MigrationState): MigrationState => {
  delete state.revisions;
  return state;
};

// Branch entries now save their chain only up to the nearest saved ancestor;
// trim an older row's full chains before they are hydrated.
const trimPersistedBranchStacks = (state: MigrationState): MigrationState => {
  for (const repo of Object.values(state.branches?.list ?? {})) {
    if (!repo) continue;
    const savedIds = savedBranchIds(repo.local, repo.remote);
    if (repo.local) repo.local = trimBranchStacks(repo.local, savedIds);
    if (repo.remote) repo.remote = trimBranchStacks(repo.remote, savedIds);
  }
  return state;
};

// Remote branches are now listed by scope, "mine" by default, and only the
// user's own are saved. An older row saved the full remote list untagged:
// keep the entries the repository's signed-in user created, drop the rest.
const scopeRemoteBranchesToMine = (state: MigrationState): MigrationState => {
  const filter = state.global?.branchFilter as
    | Partial<BranchFilter>
    | undefined;
  if (filter && filter.remoteScope === undefined) filter.remoteScope = "mine";

  const userIds: Record<string, string> = Object.create(null);
  for (const repo of Object.values(state.repositories?.list ?? {})) {
    if (repo?.id && repo.currentUser?.id)
      userIds[repo.id] = repo.currentUser.id;
  }
  for (const [repositoryId, repo] of Object.entries(
    state.branches?.list ?? {}
  )) {
    if (!repo?.remote) continue;
    const userId = Object.hasOwn(userIds, repositoryId)
      ? userIds[repositoryId]
      : undefined;
    const kept: Record<string, StoredRemoteBranchEntry> = Object.create(null);
    for (const [id, entry] of Object.entries(repo.remote)) {
      if (entry.source === "mine") kept[id] = entry;
      else if (!entry.source && userId && entry.creator === userId) {
        kept[id] = { ...entry, source: "mine" };
      }
    }
    repo.remote = kept;
    if (Array.isArray(repo.lastFetchedBranchesIds?.remote)) {
      repo.lastFetchedBranchesIds.remote =
        repo.lastFetchedBranchesIds.remote.filter((id) =>
          Object.hasOwn(kept, id)
        );
    }
  }
  return state;
};

// Ordered list. Versions must be monotonically increasing. Each migration
// must be safe to run on already-migrated state (idempotent), since existing
// installs upgrading to a versioned migration system will start at version 0
// and replay every migration once.
const migrations: Migration[] = [
  { version: 1, apply: favoritesToIsFavorite },
  { version: 2, apply: rekeyByPath },
  { version: 3, apply: renameLastLoadedRepository },
  { version: 4, apply: pathKeyToHash },
  { version: 5, apply: dedupeNormalizedPath },
  { version: 6, apply: clearPersistedOrgNames },
  { version: 7, apply: dropPersistedRevisions },
  { version: 8, apply: trimPersistedBranchStacks },
  { version: 9, apply: scopeRemoteBranchesToMine },
];

export const LATEST_MIGRATION_VERSION =
  migrations[migrations.length - 1]?.version ?? 0;

export const runMigrations = (
  state: MigrationState,
  fromVersion: number
): { state: MigrationState; toVersion: number } => {
  let next = state;
  for (const m of migrations) {
    if (m.version > fromVersion) {
      console.info(`[migrations] applying v${m.version}`);
      next = m.apply(next);
    }
  }
  return { state: next, toVersion: LATEST_MIGRATION_VERSION };
};
