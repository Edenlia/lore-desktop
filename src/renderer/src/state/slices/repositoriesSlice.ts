// SPDX-FileCopyrightText: 2026 Epic Games, Inc.
// SPDX-License-Identifier: MIT

import {
  LoreFileAction,
  type LoreRepositoryInstanceVfs,
} from "@lore-vcs/sdk/types/enums";
import { createSlice, type PayloadAction } from "@reduxjs/toolkit";
import { commonFolder } from "@renderer/utils/commonFolder";
import { createIsInScope } from "@renderer/utils/createIsInScope";
import { hashRepositoryPath } from "@renderer/utils/hashRepositoryPath";
import {
  addCoveredScanPaths,
  reconcileRemainingScanPaths,
  uncoverScanPath,
} from "@renderer/utils/scanCoverage";
import { scanScopeKey } from "@renderer/utils/scanScope";
import { isWouldBlockError } from "@renderer/utils/wouldBlockError";
import { isUefnUnsupportedError } from "@shared/loreErrors";
import { isDraft, original } from "immer";

import { loreBranchSwitch } from "../actions/loreBranchSwitch";
import { loreLoadRepository } from "../actions/loreLoadRepository";
import { loreRepositoryScan } from "../actions/loreRepositoryScan";
import { loreResolveCurrentUser } from "../actions/loreResolveCurrentUser";
import { reconcileAppliedRepositoryView } from "../actions/reconcileAppliedRepositoryView";

import type {
  LoreRepositoryStatusFileEventData,
  LoreRepositoryStatusRevisionEventData,
} from "@lore-vcs/sdk/types/events";

export interface SliceRepository {
  id: string;
  repositoryPath: string;
  repositoryName: string;
  statusRevision: LoreRepositoryStatusRevisionEventData;
  statusFiles: LoreRepositoryStatusFileEventData[];
  // FILTER_EXCLUDE paths from the SDK; refreshed each load/scan, not persisted.
  ignoredPaths: string[];
  // FILTER_EXCLUDE paths with reason: view (see classifyFilterExcludeEvent).
  // Same refresh/merge rules as ignoredPaths.
  outOfViewPaths: string[];
  // Lines of the view file Lore keeps for this working copy, read by main on
  // activating loads. null = confirmed no view file; absent = not read (yet),
  // or main couldn't read it. Not persisted: the CLI can change it between
  // sessions.
  activeViewRules?: string[] | null;
  // A virtual clone (FUSE/SWFS): the repository marker Desktop checks on
  // admission lives outside the mount, so its absence reads as "virtual"
  // (main's GET_REPOSITORY_PATH handler). Same refresh rule as activeViewRules.
  isVirtualized?: boolean;
  // From repositoryInstanceList, set after the load (setRepositoryVfsType);
  // UNKNOWN when the instance isn't registered or the read failed or timed out.
  vfsType?: LoreRepositoryInstanceVfs;
  // From REPOSITORY_DATA event (only present when the repo has a remote)
  orgName: string | null;
  serverUrl: string | null;
  // The repository's real default branch, read once it resolves and carried
  // forward after. "main" for a local-only repo — Lore's own offline create
  // always names it that (see loreLoadRepository.ts). Undefined until it
  // resolves: a repo known before this field existed, or one whose first
  // repositoryInfo call failed, retries on its next load rather than staying
  // undefined.
  defaultBranch?: string;
  defaultBranchName?: string;
  // Canonical "org/name" or "name" path to append to a server URL when
  // cloning. Set on entries synthesised from RemoteRepositoryEntry so the
  // clone modal doesn't have to reconstruct the path and drop "Epic/" for
  // non-legacy Epic repos.
  repoPath?: string;
  // Synthesised rows only, never stored: a clone still in flight. Renders the
  // row greyed out with its actions disabled so it can't be cloned twice.
  isCloning?: boolean;
  // Folder gone from disk (deleted or renamed — indistinguishable). Entry is
  // kept and tagged "Missing"; cleared when the path reappears or loads again.
  isMissing?: boolean;
  isFavorite?: boolean;
  // True when the repo's server has no auth endpoint (or it is purely local).
  // Determined by an initial authLocalUserInfo call that returns
  // complete(status:0) with no AUTH_USER_TOKEN event. Once set, all subsequent
  // load operations skip the auth check entirely. Undefined means "not yet
  // determined" (legacy entries or first-time loads before detection).
  isAuthless?: boolean;
  // On-demand scan lifecycle. counting = size check; unscanned = user must
  // opt in (over SCAN_AUTO_THRESHOLD); scanning / scanning-folder = scan in
  // flight; scanned = done. Undefined before the count gate runs.
  scanState?:
    | "counting"
    | "unscanned"
    | "scanning"
    | "scanning-folder"
    | "scanned";
  // Repo-relative folder being scanned while scanState === "scanning-folder".
  scanScopePath?: string;
  // Folder where a watcher burst changed files the app hasn't scanned, because
  // the repository is over the auto-scan limit. folderRelativePath "" is the
  // root. Kept apart from scanState, which every load rebuilds from
  // lastScannedAt.
  unscannedChanges?: {
    folderPath: string;
    folderRelativePath: string;
    remainingPaths?: string[];
  };
  scanCoveredPaths?: string[];
  // In-flight scan's commandId, so any mount of the banner can stop a scan it
  // didn't start (a local ref dies on remount). Cleared when the scan settles.
  scanCommandId?: string;
  // Logical request id of the load whose open scan settled as a full scan.
  // That load's fulfilled keeps the scan's results over its own older
  // scan: false read. Session-only, like scanCommandId.
  openScanLoadRequestId?: string;
  // When the in-flight scan started (ms epoch); session-only, drives elapsed/ETA.
  scanStartedAt?: number;
  scanEstimatedDurationMs?: number;
  // Set when a branch switch starts under a running scan, so a cancelled scan
  // is reported as unscanned changes rather than as a user Stop.
  scanInterruptedBySwitch?: boolean;
  // How many of this repository's own view-apply reconciliations
  // (reconcileAppliedRepositoryView) are currently running. Per repository,
  // not global — a view-apply here must not hold back an unrelated repo's
  // watcher. Counted, not boolean (same reasoning as commitsInFlight): the
  // apply-generation escape hatch can let a newer reconciliation overlap an
  // older, still-running one, and a newer apply can fail before ever
  // dispatching its own reconciliation — an unconditional, generation-blind
  // decrement means whichever one is genuinely still running is always the
  // one holding the watcher back.
  reconcilingCount?: number;
  // Last successful full-repo scan (ms epoch). Folder scans don't update it —
  // they don't refresh the rest of the tree.
  lastScannedAt?: number;
  // Duration (ms) of the last completed full scan; persisted to estimate ETA.
  lastScanDurationMs?: number;
  lastFolderScanDuration?: { scopeKey: string; durationMs: number };
  // Tracked-tree file count from loreRepositoryCount; persisted so the count
  // runs once per repo. Undefined means "not yet counted".
  fileCount?: number;
  // True when the repo was created locally with no remote (offline). Sync/push
  // are disabled for these. Set at creation time and persisted; an absent field
  // means "not yet resolved" and the next load detects it from remote_url
  // (detectLocalOnlyFromConfig), so repos predating the field still classify.
  isLocalOnly?: boolean;
  // Local-only repos only: the `identity` from .lore/config.toml that commits
  // here are attributed to. A copied repo can carry someone else's, so authors
  // read as "You" only when they match it.
  localIdentity?: string;
  // Signed-in user on this repo's server; the id matches branch `creator`.
  // Absent = not known yet; null = looked up and nobody is signed in (always
  // the case for local-only repos).
  currentUser?: { id: string; name: string } | null;
  // requestId of the latest authless current-user lookup, so only that one may
  // write currentUser. Session-scoped, like scanCommandId.
  currentUserRequestId?: string;
  creator?: string;
  creatorUsername?: string;
}

export interface UpdateRevisionLocalPayload {
  commandId: string;
  revision: string;
  // metadata.repositoryId is the URC repo id (same across clones); we resolve
  // matching list entries by scanning values.
  metadata: { repositoryId: string };
}

// Stable, OS-safe map key for a local repo entry. The local file path is
// hashed (FNV-1a, hex) so the key is opaque and free of separators / case
// quirks when it flows through URLs. Falls back to the URC id for synthesised
// SliceRepository values (e.g. remote-list rows have no local path).
export const getRepositoryEntryKey = (repo: SliceRepository): string =>
  repo.repositoryPath ? hashRepositoryPath(repo.repositoryPath) : repo.id;

// Merges an excluded-paths set (ignoredPaths or outOfViewPaths) for an
// incremental (checkDirty) status read. Such reads only walk the dirty
// subset, so FILTER_EXCLUDE covers newly-excluded paths but not the
// already-known ones: union the reported paths into the previous set.
// Conversely, a path that reports status cannot be excluded, so drop previous
// entries covered by a status event — this is how un-ignoring via a
// .loreignore/.urcignore edit (or narrowing the view back) converges (the
// file resurfaces as dirty). Returns the previous array BY REFERENCE when
// nothing changed so the memoized file-tree selector's input identity is
// preserved (no full-tree recompute on ordinary edits).
//
// reportedInOtherCategory is the sibling set's payload for the same read: a
// path can change its FILTER_EXCLUDE reason (ignore <-> view) without any
// status event firing for it, so statusFiles alone can't disprove it out of
// its old category — it has to be dropped here using the other category's
// report instead, or it ends up in both sets.
export const mergeIncrementalExcludedPaths = (
  previous: string[],
  reported: string[],
  statusFiles: LoreRepositoryStatusFileEventData[],
  reportedInOtherCategory: readonly string[] = []
): string[] => {
  // Ancestor-walk per status path (O(status × depth)) instead of a
  // previous × statusFiles cross-product, which can be large mid-refactor.
  const previousSet = new Set(previous);
  const disproven = new Set<string>();
  for (const f of statusFiles) {
    let p = f.path;
    while (p) {
      if (previousSet.has(p)) disproven.add(p);
      const idx = p.lastIndexOf("/");
      p = idx > 0 ? p.slice(0, idx) : "";
    }
  }
  for (const p of reportedInOtherCategory) {
    if (previousSet.has(p)) disproven.add(p);
  }
  const kept = disproven.size
    ? previous.filter((entry) => !disproven.has(entry))
    : previous;
  const added = reported.filter((p) => !previousSet.has(p) || disproven.has(p));
  if (added.length === 0 && kept.length === previous.length) return previous;
  return kept.concat(added);
};

// A path-scoped read only reports files under the requested paths, so
// full-replacing would erase status for the rest of the tree. Filter by the
// REQUESTED paths rather than the reported ones: an in-scope file that is now
// clean is reported by nothing, and must still be dropped.
//
// Scope alone is not sufficient, because a report can name a path outside it.
// A move is a single event carrying the destination in `path` and the source in
// `fromPath`, and only one of the two need be in scope — scoping to the
// destination leaves the source's previous entry untouched, so the file would
// render at both locations. Drop anything the report names, whichever side of
// the scope boundary it sits on.
//
// Only MOVE retires its fromPath. COPY populates fromPath too, but there the
// source still exists and keeps its own status; dropping it would erase an
// out-of-scope entry nothing is going to re-report.
const mergeScopedStatusFiles = (
  previous: LoreRepositoryStatusFileEventData[],
  reported: LoreRepositoryStatusFileEventData[],
  scopePaths: string[]
): LoreRepositoryStatusFileEventData[] => {
  const isInScope = createIsInScope(scopePaths);
  // Null-prototype: keys are user-controlled paths.
  const superseded: Record<string, true> = Object.create(null);
  for (const file of reported) {
    superseded[file.path] = true;
    if (file.fromPath && file.action === LoreFileAction.MOVE) {
      superseded[file.fromPath] = true;
    }
  }
  return previous
    .filter((file) => !isInScope(file.path) && !superseded[file.path])
    .concat(reported);
};

export interface RepoLastUpdatedEntry {
  // null = resolved but no timestamp available (no head, or lookup failed).
  timestamp: number | null;
  // Head the timestamp belongs to ("" when there was none), so the middleware
  // can skip repos whose head hasn't moved.
  revision: string;
}

// Reading a draft copies the array and proxies every element — all discarded by
// a compare that finds no change. Read the base instead. Assigning a base value
// back to its draft is not recorded as a change, so this stays identity-safe.
const baseOf = <T>(value: T): T =>
  isDraft(value) ? (original(value as never) as T) : value;

// Flat records of primitives, so a key-wise === compare is exact. `k in a`
// covers each side holding a different undefined-valued key.
const isSameFlatRecord = (previous: object, next: object): boolean => {
  const a = previous as Record<string, unknown>;
  const b = next as Record<string, unknown>;
  const keys = Object.keys(b);
  return (
    keys.length === Object.keys(a).length &&
    keys.every((k) => k in a && a[k] === b[k])
  );
};

// The SDK's walk order isn't stable, so this position-independent pass is the
// common one. A path index beats a serialized fingerprint: O(n) with no string
// building, stops at the first real difference, and can't be forged by a path
// containing the delimiters.
const isSameStatusFilesUnordered = (
  previous: LoreRepositoryStatusFileEventData[],
  next: LoreRepositoryStatusFileEventData[]
): boolean => {
  // Null-prototype: keys are user-controlled paths. Index every occurrence and
  // consume matches — a path can appear twice (conflict plus untracked).
  const indexesByPath: Record<string, number[]> = Object.create(null);
  previous.forEach((file, index) => {
    (indexesByPath[file.path] ??= []).push(index);
  });
  const claimed = new Array<boolean>(previous.length).fill(false);
  for (const file of next) {
    const candidates = indexesByPath[file.path];
    if (!candidates) return false;
    const match = candidates.find(
      (index) => !claimed[index] && isSameFlatRecord(previous[index], file)
    );
    if (match === undefined) return false;
    claimed[match] = true;
  }
  return true;
};

// The ordered pass runs first: it builds no index and hits whenever the order
// happens to hold.
const isSameStatusFiles = (
  previous: LoreRepositoryStatusFileEventData[],
  next: LoreRepositoryStatusFileEventData[]
): boolean =>
  previous === next ||
  (previous.length === next.length &&
    (previous.every((file, i) => isSameFlatRecord(file, next[i])) ||
      isSameStatusFilesUnordered(previous, next)));

const isSamePathSet = (previous: string[], next: string[]): boolean => {
  if (previous === next) return true;
  if (previous.length !== next.length) return false;
  if (previous.every((path, i) => path === next[i])) return true;
  const counts: Record<string, number> = Object.create(null);
  for (const path of previous) counts[path] = (counts[path] ?? 0) + 1;
  for (const path of next) {
    if (!counts[path]) return false;
    counts[path] -= 1;
  }
  return true;
};

// Keeps the stored value when the rebuilt one carries the same data, so
// memoized selectors keyed on it don't recompute.
const preserveReference = <T>(
  previous: T | undefined,
  next: T,
  isSame: (previous: T, next: T) => boolean
): T => (previous !== undefined && isSame(previous, next) ? previous : next);

// Order-sensitive, unlike isSamePathSet: a view file's later lines win.
const isSameRules = (
  previous: SliceRepository["activeViewRules"],
  next: SliceRepository["activeViewRules"]
): boolean =>
  previous === next ||
  (!!previous &&
    !!next &&
    previous.length === next.length &&
    previous.every((line, i) => line === next[i]));

const isSameUser = (
  previous: SliceRepository["currentUser"],
  next: SliceRepository["currentUser"]
): boolean =>
  previous === next ||
  (!!previous &&
    !!next &&
    previous.id === next.id &&
    previous.name === next.name);

// Runs after per-field preservation, so equal composites are already === and a
// plain value compare covers every field. Both directions because the scan
// reducers assign scanScopePath = undefined — a key a freshly built entry omits,
// and an absent key reads back as undefined.
const isSameRepositoryEntry = (
  previous: SliceRepository,
  next: SliceRepository
): boolean => {
  const hasSameValues = (a: SliceRepository, b: SliceRepository) =>
    (Object.keys(a) as (keyof SliceRepository)[]).every((k) => a[k] === b[k]);
  return hasSameValues(previous, next) && hasSameValues(next, previous);
};

export interface IInitialStateType {
  list: {
    [repositoryEntryKey: string]: SliceRepository | undefined;
  };
  lastLoadedRepositoryHash: string;
  repositoryLoadError: string | null;
  currentUserOrgName: string | null;
  // Keyed by getRepositoryEntryKey — two clones share one repository id and
  // would collide. A missing entry means "not resolved yet".
  repoLastUpdated: Record<string, RepoLastUpdatedEntry | undefined>;
}

export const initialState: IInitialStateType = {
  list: {},
  lastLoadedRepositoryHash: "",
  repositoryLoadError: null,
  currentUserOrgName: null,
  repoLastUpdated: {},
};

const repositoriesSlice = createSlice({
  name: "repositoriesSlice",
  initialState,
  reducers: {
    // Stores the resolved creator id + username on a repo entry (by list key).
    setRepositoryCreatorInfo: (
      state,
      action: PayloadAction<{
        key: string;
        creator?: string;
        creatorUsername: string;
      }>
    ) => {
      const repo = state.list[action.payload.key];
      if (!repo) return;
      if (action.payload.creator !== undefined) {
        repo.creator = action.payload.creator;
      }
      repo.creatorUsername = action.payload.creatorUsername;
    },
    // Reconciles missing flags with a disk check: foundKeys lets a renamed-back
    // folder shed its tag without waiting for a full load.
    setRepositoriesMissing: (
      state,
      action: PayloadAction<{ missingKeys: string[]; foundKeys: string[] }>
    ) => {
      for (const key of action.payload.missingKeys) {
        const repo = state.list[key];
        if (repo) repo.isMissing = true;
      }
      for (const key of action.payload.foundKeys) {
        const repo = state.list[key];
        if (repo) delete repo.isMissing;
      }
    },
    removeRepository: (state, action: PayloadAction<string>) => {
      delete state.list[action.payload];
      delete state.repoLastUpdated[action.payload];
      if (state.lastLoadedRepositoryHash === action.payload) {
        state.lastLoadedRepositoryHash = "";
      }
    },
    updateRevisionLocal: (
      state,
      action: PayloadAction<UpdateRevisionLocalPayload>
    ) => {
      const targetId = action.payload.metadata.repositoryId;
      for (const repo of Object.values(state.list)) {
        if (repo?.id === targetId) {
          repo.statusRevision.revisionLocal = action.payload.revision;
        }
      }
    },
    toggleLocalFavorite: (state, action: PayloadAction<string>) => {
      const repo = state.list[action.payload];
      if (repo) repo.isFavorite = !repo.isFavorite;
    },
    setRepositoryVfsType: (
      state,
      action: PayloadAction<{
        repositoryPath: string;
        vfsType: LoreRepositoryInstanceVfs;
      }>
    ) => {
      const repo =
        state.list[hashRepositoryPath(action.payload.repositoryPath)];
      if (repo) repo.vfsType = action.payload.vfsType;
    },
    // Used by scanRepositoryMiddleware to flip scanState outside the scan
    // thunk's pending/fulfilled lifecycle (e.g. counting → unscanned).
    setRepositoryScanState: (
      state,
      action: PayloadAction<{
        repositoryPath: string;
        scanState: SliceRepository["scanState"];
      }>
    ) => {
      const repo =
        state.list[hashRepositoryPath(action.payload.repositoryPath)];
      if (repo) repo.scanState = action.payload.scanState;
    },
    addUnscannedChanges: (
      state,
      action: PayloadAction<{
        repositoryPath: string;
        folderPath: string;
        folderRelativePath: string;
      }>
    ) => {
      const repo =
        state.list[hashRepositoryPath(action.payload.repositoryPath)];
      if (!repo) return;
      const { folderPath, folderRelativePath } = action.payload;
      const previous = repo.unscannedChanges;
      repo.scanCoveredPaths = uncoverScanPath(
        repo.scanCoveredPaths,
        folderRelativePath
      );
      const mergedFolderRelativePath = previous
        ? commonFolder(previous.folderRelativePath, folderRelativePath)
        : folderRelativePath;
      const mergedRemaining =
        previous?.remainingPaths &&
        mergedFolderRelativePath === "" &&
        folderRelativePath
          ? Array.from(
              new Set([...previous.remainingPaths, folderRelativePath])
            )
          : undefined;
      repo.unscannedChanges = previous
        ? {
            folderPath: commonFolder(previous.folderPath, folderPath),
            folderRelativePath: mergedFolderRelativePath,
            ...(mergedRemaining ? { remainingPaths: mergedRemaining } : {}),
          }
        : { folderPath, folderRelativePath };
    },
    // Optimistic ignore add: greys the row without a full rescan. Repo-relative
    // paths (SDK FILTER_EXCLUDE format); reconciled on the next scan.
    addIgnoredPaths: (
      state,
      action: PayloadAction<{
        repositoryPath: string;
        paths: string[];
      }>
    ) => {
      const repo =
        state.list[hashRepositoryPath(action.payload.repositoryPath)];
      if (!repo) return;
      for (const path of action.payload.paths) {
        if (!repo.ignoredPaths.includes(path)) {
          repo.ignoredPaths.push(path);
        }
      }
    },
    // Recovery seed (ref 25827): computed from .lore/view directly when a
    // sync with real deltas hasn't reported it; a later real report still
    // overwrites normally.
    setOutOfViewPaths: (
      state,
      action: PayloadAction<{
        repositoryPath: string;
        outOfViewPaths: string[];
      }>
    ) => {
      const repo =
        state.list[hashRepositoryPath(action.payload.repositoryPath)];
      if (!repo) return;
      // preserveReference, not a plain assign: FilesTreeOutOfViewBannerConnected's
      // ancestor-listing effect keys off this array's identity, so an
      // unchanged set must not get a fresh array and re-trigger it.
      repo.outOfViewPaths = preserveReference(
        baseOf(repo).outOfViewPaths,
        action.payload.outOfViewPaths,
        isSamePathSet
      );
    },
    // Persist the one-time tracked-tree file count so it survives reloads.
    setRepositoryFileCount: (
      state,
      action: PayloadAction<{
        repositoryPath: string;
        fileCount: number;
      }>
    ) => {
      const repo =
        state.list[hashRepositoryPath(action.payload.repositoryPath)];
      if (repo) repo.fileCount = action.payload.fileCount;
    },
    setRepoLastUpdated: (
      state,
      action: PayloadAction<{ entryKey: string } & RepoLastUpdatedEntry>
    ) => {
      const { entryKey, timestamp, revision } = action.payload;
      state.repoLastUpdated[entryKey] = { timestamp, revision };
    },
  },
  extraReducers(builder) {
    builder.addMatcher(
      loreLoadRepository.fulfilled.match,
      (state, action: ReturnType<typeof loreLoadRepository.fulfilled>) => {
        const key = getRepositoryEntryKey(action.payload);
        const previous = baseOf(state.list[key]);
        // Carry forward fields not part of the load payload so they survive
        // the full-entry overwrite (across app restart / repo reopen).
        // lastScannedAt is the durable "this repo has been scanned" signal
        // (persisted to disk), so derive the carried scanState from it rather
        // than the previous in-memory scanState: a full scan completed in an
        // earlier session (hours ago) must still count as "scanned" so the
        // banner shows "up to date / may be out of date" and the commit button
        // stays enabled — not the first-time "hasn't been scanned yet" prompt.
        // Staleness is handled separately by the banner via SCAN_STALE_THRESHOLD_MS.
        const carriedLastScannedAt = previous?.lastScannedAt;
        // A load settling mid-scan (watcher refresh, post-stage/commit refresh)
        // must not wipe the in-flight scan: dropping scanCommandId would break
        // Stop AND make the scan's own settlement fail the ownership guard in
        // the scan reducers below, silently discarding its results.
        const scanInFlight = previous?.scanCommandId !== undefined;
        const carriedScanState = scanInFlight
          ? previous.scanState
          : carriedLastScannedAt !== undefined
            ? "scanned"
            : undefined;
        // Refresh reads (which carry explicit statusArgs, unlike a fresh open)
        // do not walk the whole tree, so the SDK emits FILTER_EXCLUDE only for
        // the paths it touches — the payload's ignoredPaths is NOT the full
        // set. Full-replacing would drop the ignore decoration on every
        // unchanged file; keeping only the previous set would never show
        // newly-ignored paths. Merge instead (see mergeIncrementalExcludedPaths).
        // Full walks (no statusArgs) are authoritative and take the payload.
        const isIncrementalRead = Boolean(action.meta.arg.statusArgs);
        // This load's open scan can settle before the load does; its fresh
        // open's scan: false read is then older than the scan's results.
        const loadRequestId =
          action.meta.arg._parentRequestId ?? action.meta.requestId;
        const keepsNewerScan =
          !isIncrementalRead &&
          !!previous &&
          previous.openScanLoadRequestId === loadRequestId;
        // A reauth child fulfils first; its parent then fulfils with the same
        // stale payload, so only the parent may drop the marker. Any other
        // fresh open finds an obsolete marker.
        const openScanLoadRequestId =
          !action.meta.arg._parentRequestId && !isIncrementalRead
            ? undefined
            : previous?.openScanLoadRequestId;
        const payloadOutOfViewPaths = action.payload.outOfViewPaths;
        const ignoredPaths = keepsNewerScan
          ? previous.ignoredPaths
          : isIncrementalRead && previous
            ? mergeIncrementalExcludedPaths(
                previous.ignoredPaths,
                action.payload.ignoredPaths,
                action.payload.statusFiles,
                payloadOutOfViewPaths
              )
            : action.payload.ignoredPaths;
        const outOfViewPaths = keepsNewerScan
          ? (previous.outOfViewPaths ?? [])
          : isIncrementalRead && previous
            ? mergeIncrementalExcludedPaths(
                // outOfViewPaths didn't exist on older persisted/hydrated
                // entries; treat an absent array the same as an empty one.
                previous.outOfViewPaths ?? [],
                payloadOutOfViewPaths,
                action.payload.statusFiles,
                action.payload.ignoredPaths
              )
            : payloadOutOfViewPaths;
        // A path-scoped read (post-write refresh) reports only the paths it was
        // asked about; the rest of the tree keeps its previous status.
        const scopePaths = action.meta.arg.statusArgs?.paths;
        const statusFiles = keepsNewerScan
          ? previous.statusFiles
          : scopePaths?.length && previous
            ? mergeScopedStatusFiles(
                previous.statusFiles,
                action.payload.statusFiles,
                scopePaths
              )
            : action.payload.statusFiles;
        // Per field, not per entry: full and checkDirty reads report different
        // ignore sets by design, so an all-or-nothing compare would surrender
        // the far more expensive statusFiles identity whenever ignoredPaths moved.
        const next: SliceRepository = {
          ...action.payload,
          statusFiles: preserveReference(
            previous?.statusFiles,
            statusFiles,
            isSameStatusFiles
          ),
          statusRevision: preserveReference(
            previous?.statusRevision,
            action.payload.statusRevision,
            isSameFlatRecord
          ),
          ignoredPaths: preserveReference(
            previous?.ignoredPaths,
            ignoredPaths,
            isSamePathSet
          ),
          outOfViewPaths: preserveReference(
            previous?.outOfViewPaths,
            outOfViewPaths,
            isSamePathSet
          ),
          // Non-activating loads don't read it (main only reads the loaded
          // repository), so they keep what an activating load found.
          activeViewRules: preserveReference(
            previous?.activeViewRules,
            action.payload.activeViewRules === undefined
              ? previous?.activeViewRules
              : action.payload.activeViewRules,
            isSameRules
          ),
          isVirtualized:
            action.payload.isVirtualized === undefined
              ? previous?.isVirtualized
              : action.payload.isVirtualized,
          vfsType: previous?.vfsType,
          isFavorite: previous?.isFavorite,
          fileCount: action.payload.fileCount ?? previous?.fileCount,
          lastScannedAt: carriedLastScannedAt,
          lastScanDurationMs: previous?.lastScanDurationMs,
          lastFolderScanDuration: previous?.lastFolderScanDuration,
          scanState: carriedScanState,
          scanCommandId: previous?.scanCommandId,
          openScanLoadRequestId,
          scanStartedAt: scanInFlight ? previous.scanStartedAt : undefined,
          scanEstimatedDurationMs: scanInFlight
            ? previous.scanEstimatedDurationMs
            : undefined,
          scanInterruptedBySwitch: previous?.scanInterruptedBySwitch,
          scanScopePath: scanInFlight ? previous.scanScopePath : undefined,
          unscannedChanges: previous?.unscannedChanges,
          scanCoveredPaths: previous?.scanCoveredPaths,
          // Carried the same way scanCommandId is: an unrelated load settling
          // mid-reconciliation (e.g. a manual stage/commit refresh for this
          // repo) must not wipe this out from under the still-running
          // reconcileAppliedRepositoryView, or repositoryFsMiddleware would
          // stop buffering the watcher before reconciliation actually settles.
          reconcilingCount: previous?.reconcilingCount,
          // creatorUsername is resolved separately; carry it across reloads.
          creator:
            action.payload.creator ??
            (previous?.serverUrl === action.payload.serverUrl
              ? previous?.creator
              : undefined),
          creatorUsername:
            previous?.serverUrl === action.payload.serverUrl
              ? previous?.creatorUsername
              : undefined,
          // undefined: the load didn't look the identity up, or the lookup
          // failed, so keep the stored one. null: it looked and found nobody
          // (signed out, local-only), so the stored account must not linger.
          currentUser: preserveReference(
            previous?.currentUser,
            action.payload.currentUser === undefined
              ? previous?.currentUser
              : action.payload.currentUser,
            isSameUser
          ),
          // A lookup in flight belongs to the repository it was issued for; a
          // different repository now at this path must not inherit it.
          currentUserRequestId:
            previous?.id === action.payload.id &&
            previous?.serverUrl === action.payload.serverUrl
              ? previous?.currentUserRequestId
              : undefined,
        };
        // Skip only this assignment — lastLoadedRepositoryHash below must still
        // move when returning to a repo whose entry is unchanged.
        if (!previous || !isSameRepositoryEntry(previous, next)) {
          state.list[key] = next;
        }
        // Non-activating loads (import) refresh the entry without becoming active.
        if (action.meta.arg.activate !== false) {
          state.lastLoadedRepositoryHash = key;
        }
        // Overwrite rather than fill-once: the payload only carries a username
        // when the load actually re-resolved the live identity, so a re-login
        // as a different user must replace the persisted one.
        if (action.payload.currentUserOrgName) {
          state.currentUserOrgName = action.payload.currentUserOrgName;
        } else if (
          action.meta.arg.activate !== false &&
          previous &&
          previous.serverUrl !== action.payload.serverUrl
        ) {
          state.currentUserOrgName = null;
        }
      }
    );
    builder.addMatcher(
      loreLoadRepository.rejected.match,
      (state, action: ReturnType<typeof loreLoadRepository.rejected>) => {
        if (action.meta.rejectedWithValue) return;
        // A cancelled status read is a deliberate supersession, not a failure:
        // a newer load of this repository aborted it. Storing "Aborted" here
        // would render an inline load error over data the winner is fetching.
        if (action.error?.name === "AbortError") return;
        // A refused noBlock refresh is not a load failure.
        if (isWouldBlockError(action.error)) return;
        // UEFN gets its own dialog; don't store a load error that would render
        // the misleading "Select a Lore project folder" inline message.
        if (isUefnUnsupportedError(action.error?.message)) return;
        state.repositoryLoadError =
          action.error?.message || "Invalid repository path";
      }
    );
    // Authless servers: the only source of the signed-in user's id. Only the
    // latest lookup for the same repository may write: the path can be
    // reloaded as another repository (or a non-authless one) while a lookup
    // is in flight, and lookups can settle out of order.
    const currentUserLookupTarget = (
      state: IInitialStateType,
      arg: { path: string; repositoryId: string }
    ): SliceRepository | undefined => {
      const repo = state.list[hashRepositoryPath(arg.path)];
      return repo?.id === arg.repositoryId ? repo : undefined;
    };
    builder.addMatcher(
      loreResolveCurrentUser.pending.match,
      (state, action) => {
        const repo = currentUserLookupTarget(state, action.meta.arg);
        if (repo) repo.currentUserRequestId = action.meta.requestId;
      }
    );
    // A completed lookup is authoritative, including null (no identity); a
    // failed one keeps the stored user.
    builder.addMatcher(
      loreResolveCurrentUser.fulfilled.match,
      (state, action) => {
        const repo = currentUserLookupTarget(state, action.meta.arg);
        if (repo?.currentUserRequestId !== action.meta.requestId) return;
        repo.currentUserRequestId = undefined;
        if (!repo.isAuthless) return;
        if (!isSameUser(baseOf(repo).currentUser, action.payload)) {
          repo.currentUser = action.payload;
        }
      }
    );
    builder.addMatcher(
      loreResolveCurrentUser.rejected.match,
      (state, action) => {
        const repo = currentUserLookupTarget(state, action.meta.arg);
        if (repo?.currentUserRequestId === action.meta.requestId) {
          repo.currentUserRequestId = undefined;
        }
      }
    );
    builder.addMatcher(loreBranchSwitch.pending.match, (state, action) => {
      const repo =
        state.list[hashRepositoryPath(action.meta.arg.repositoryPath)];
      if (repo?.scanCommandId) repo.scanInterruptedBySwitch = true;
    });
    builder.addMatcher(loreRepositoryScan.pending.match, (state, action) => {
      const repo =
        state.list[hashRepositoryPath(action.meta.arg.repositoryPath)];
      if (!repo) return;
      // The thunk uses requestId as its lore commandId, so Stop can cancel the
      // exact command without the dispatcher having to hand its id around.
      repo.scanCommandId = action.meta.requestId;
      repo.scanStartedAt = Date.now();
      repo.scanInterruptedBySwitch = undefined;
      const scopePaths = action.meta.arg.folderRelativePaths?.length
        ? action.meta.arg.folderRelativePaths
        : action.meta.arg.folderRelativePath
          ? [action.meta.arg.folderRelativePath]
          : [];
      if (scopePaths.length > 0) {
        repo.scanState = "scanning-folder";
        repo.scanScopePath =
          scopePaths.length === 1 ? scopePaths[0] : undefined;
        repo.scanEstimatedDurationMs =
          repo.lastFolderScanDuration?.scopeKey === scanScopeKey(scopePaths)
            ? repo.lastFolderScanDuration.durationMs
            : undefined;
      } else {
        repo.scanState = "scanning";
        repo.scanScopePath = undefined;
        repo.scanEstimatedDurationMs = repo.lastScanDurationMs;
      }
    });
    builder.addMatcher(loreRepositoryScan.fulfilled.match, (state, action) => {
      const repo =
        state.list[hashRepositoryPath(action.payload.repositoryPath)];
      if (!repo) return;
      // Only the scan that owns the id may settle — scans aren't deduped, so a
      // slow one settling late must not clear a newer scan's cancel handle,
      // overwrite its results, or flip scanState while it's still running.
      if (repo.scanCommandId !== action.meta.requestId) return;
      const finishedAt = Date.now();
      const scopePaths = action.payload.folderRelativePaths?.length
        ? action.payload.folderRelativePaths
        : action.payload.folderRelativePath
          ? [action.payload.folderRelativePath]
          : [];
      if (typeof repo.scanStartedAt === "number") {
        const durationMs = Math.max(0, finishedAt - repo.scanStartedAt);
        if (scopePaths.length > 0) {
          repo.lastFolderScanDuration = {
            scopeKey: scanScopeKey(scopePaths),
            durationMs,
          };
        } else {
          repo.lastScanDurationMs = durationMs;
        }
      }
      repo.scanCommandId = undefined;
      repo.scanStartedAt = undefined;
      repo.scanEstimatedDurationMs = undefined;
      repo.scanInterruptedBySwitch = undefined;
      const base = baseOf(repo);
      const settleCoverage = (
        remainingPaths: string[] | undefined,
        isInScope: (path: string) => boolean
      ) => {
        if (remainingPaths === undefined) {
          repo.scanState = repo.lastScannedAt ? "scanned" : "unscanned";
          if (
            repo.unscannedChanges &&
            isInScope(repo.unscannedChanges.folderRelativePath)
          ) {
            repo.unscannedChanges = undefined;
          }
          return;
        }
        const coveredPaths = addCoveredScanPaths(
          action.meta.arg.reason === "user"
            ? []
            : (repo.scanCoveredPaths ?? []),
          scopePaths
        );
        const owedPaths = reconcileRemainingScanPaths(
          remainingPaths,
          action.payload.topLevelRelativePaths ?? [],
          coveredPaths
        );
        if (owedPaths.length > 0) {
          repo.unscannedChanges = {
            folderPath: repo.repositoryPath,
            folderRelativePath: "",
            remainingPaths: owedPaths,
          };
          repo.scanCoveredPaths = coveredPaths;
          repo.scanState = repo.lastScannedAt ? "scanned" : "unscanned";
          return;
        }
        repo.unscannedChanges = undefined;
        repo.scanCoveredPaths = undefined;
        repo.scanState = "scanned";
        repo.lastScannedAt = finishedAt;
      };
      if (scopePaths.length > 0) {
        // Folder scope: SDK only emits events for files under the scope.
        // Drop existing in-scope entries (clean files won't be re-reported),
        // keep the rest, append the new payload.
        const isInScope = createIsInScope(scopePaths);
        const mergedStatusFiles = mergeScopedStatusFiles(
          base.statusFiles,
          action.payload.statusFiles,
          scopePaths
        );
        const mergedIgnoredPaths = base.ignoredPaths
          .filter((p) => !isInScope(p))
          .concat(action.payload.ignoredPaths);
        const mergedOutOfViewPaths = (base.outOfViewPaths ?? [])
          .filter((p) => !isInScope(p))
          .concat(action.payload.outOfViewPaths);
        // A re-scan finding nothing new must not hand the file-tree selector a
        // new array identity.
        repo.statusFiles = preserveReference(
          base.statusFiles,
          mergedStatusFiles,
          isSameStatusFiles
        );
        repo.ignoredPaths = preserveReference(
          base.ignoredPaths,
          mergedIgnoredPaths,
          isSamePathSet
        );
        repo.outOfViewPaths = preserveReference(
          base.outOfViewPaths,
          mergedOutOfViewPaths,
          isSamePathSet
        );
        const isUserBannerScan = action.meta.arg.reason === "user";
        const remainingFromScan =
          action.payload.remainingFolderRelativePaths ??
          action.meta.arg.remainingFolderRelativePaths;
        if (isUserBannerScan) {
          settleCoverage(remainingFromScan, isInScope);
        } else {
          repo.scanState = repo.lastScannedAt ? "scanned" : "unscanned";
          if (repo.unscannedChanges) {
            if (isInScope(repo.unscannedChanges.folderRelativePath)) {
              settleCoverage(remainingFromScan, isInScope);
            } else if (repo.unscannedChanges.folderRelativePath === "") {
              const nextRemaining = repo.unscannedChanges.remainingPaths
                ? repo.unscannedChanges.remainingPaths.filter(
                    (p) => !isInScope(p)
                  )
                : remainingFromScan;
              if (nextRemaining !== undefined) {
                settleCoverage(nextRemaining, isInScope);
              }
            }
          }
        }
        repo.scanScopePath = undefined;
      } else {
        repo.statusFiles = preserveReference(
          base.statusFiles,
          action.payload.statusFiles,
          isSameStatusFiles
        );
        repo.ignoredPaths = preserveReference(
          base.ignoredPaths,
          action.payload.ignoredPaths,
          isSamePathSet
        );
        repo.outOfViewPaths = preserveReference(
          base.outOfViewPaths,
          action.payload.outOfViewPaths,
          isSamePathSet
        );
        repo.scanState = "scanned";
        repo.scanScopePath = undefined;
        repo.lastScannedAt = finishedAt;
        repo.unscannedChanges = undefined;
        repo.scanCoveredPaths = undefined;
        if (action.meta.arg.loadRequestId) {
          repo.openScanLoadRequestId = action.meta.arg.loadRequestId;
        }
      }
    });
    builder.addMatcher(loreRepositoryScan.rejected.match, (state, action) => {
      const repo =
        state.list[hashRepositoryPath(action.meta.arg.repositoryPath)];
      if (!repo) return;
      // Same ownership guard as fulfilled: a stale scan's rejection (e.g. its
      // cancellation landing after a re-scan started) must not reset scanState
      // out from under the newer scan.
      if (repo.scanCommandId !== action.meta.requestId) return;
      const interruptedBySwitch = repo.scanInterruptedBySwitch;
      repo.scanCommandId = undefined;
      repo.scanStartedAt = undefined;
      repo.scanEstimatedDurationMs = undefined;
      repo.scanInterruptedBySwitch = undefined;
      repo.scanScopePath = undefined;
      if (interruptedBySwitch) {
        const { folderPath, folderRelativePath } = action.meta.arg;
        const scope = {
          folderPath: folderPath ?? repo.repositoryPath,
          folderRelativePath: folderRelativePath ?? "",
        };
        const previous = repo.unscannedChanges;
        repo.scanCoveredPaths = uncoverScanPath(
          repo.scanCoveredPaths,
          scope.folderRelativePath
        );
        const mergedFolderRelativePath = previous
          ? commonFolder(previous.folderRelativePath, scope.folderRelativePath)
          : scope.folderRelativePath;
        const mergedRemaining =
          previous?.remainingPaths &&
          mergedFolderRelativePath === "" &&
          scope.folderRelativePath
            ? Array.from(
                new Set([...previous.remainingPaths, scope.folderRelativePath])
              )
            : undefined;
        repo.unscannedChanges = previous
          ? {
              folderPath: commonFolder(previous.folderPath, scope.folderPath),
              folderRelativePath: mergedFolderRelativePath,
              ...(mergedRemaining ? { remainingPaths: mergedRemaining } : {}),
            }
          : scope;
      }
      // Restore the prior "scanned" if there was one, else surface the banner.
      repo.scanState = repo.lastScannedAt ? "scanned" : "unscanned";
    });
    builder.addMatcher(
      reconcileAppliedRepositoryView.pending.match,
      (state, action) => {
        const repo =
          state.list[hashRepositoryPath(action.meta.arg.repositoryPath)];
        if (repo) repo.reconcilingCount = (repo.reconcilingCount ?? 0) + 1;
      }
    );
    builder.addMatcher(
      reconcileAppliedRepositoryView.fulfilled.match,
      (state, action) => {
        const repo =
          state.list[hashRepositoryPath(action.meta.arg.repositoryPath)];
        if (!repo) return;
        // Unconditional, generation-blind decrement — see reconcilingCount's
        // own comment for why. Whichever reconciliation this is (stale or
        // not), it is genuinely done, so its own share of the count must
        // come off regardless of which generation is newest.
        repo.reconcilingCount = Math.max(0, (repo.reconcilingCount ?? 0) - 1);
      }
    );
    builder.addMatcher(
      reconcileAppliedRepositoryView.rejected.match,
      (state, action) => {
        const repo =
          state.list[hashRepositoryPath(action.meta.arg.repositoryPath)];
        if (!repo) return;
        // Same reasoning as fulfilled.
        repo.reconcilingCount = Math.max(0, (repo.reconcilingCount ?? 0) - 1);
      }
    );
  },
});

export const {
  setRepositoryCreatorInfo,
  setRepositoriesMissing,
  removeRepository,
  updateRevisionLocal,
  toggleLocalFavorite,
  setRepositoryScanState,
  setRepositoryVfsType,
  addUnscannedChanges,
  setRepositoryFileCount,
  setRepoLastUpdated,
  addIgnoredPaths,
  setOutOfViewPaths,
} = repositoriesSlice.actions;
export default repositoriesSlice.reducer;
