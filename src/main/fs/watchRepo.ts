// SPDX-FileCopyrightText: 2026 Epic Games, Inc.
// SPDX-License-Identifier: MIT

import { lstatSync, readdirSync, watch, promises as fsp } from "fs";
import { dirname, join, relative, resolve, sep as PATH_SEP, win32 } from "path";

import { MAX_PENDING_PATHS, REPOSITORY_WATCH_DEBOUNCE_MS } from "@shared/fs";
import log from "electron-log";
import { debounce } from "radash";

import type { FsChangeSet, RepositoryMetaChange } from "@shared/fs";
import type { BigIntStats, FSWatcher } from "fs";

type EntryInfo = { mtimeMs: number; size: number; isDir: boolean };

type FolderIdentity = { dev: bigint; ino: bigint };

// Some file systems report no file ID (ino 0); their folders have no identity.
function folderIdentity(st: BigIntStats): FolderIdentity | undefined {
  return st.ino ? { dev: st.dev, ino: st.ino } : undefined;
}

// Undefined when either identity is unknown.
function isSameFolder(
  a: FolderIdentity | undefined,
  b: FolderIdentity | undefined
): boolean | undefined {
  if (a === undefined || b === undefined) return undefined;
  return a.dev === b.dev && a.ino === b.ino;
}

function readFolderIdentity(folder: string): FolderIdentity | undefined {
  try {
    const st = lstatSync(folder, { bigint: true });
    return st.isDirectory() ? folderIdentity(st) : undefined;
  } catch {
    return undefined;
  }
}

const MUTABLE_STATE_FOLDER = "mutable";

export function isRepositoryStateEntry(relativeName: string): boolean {
  if (relativeName === "") return true;
  const [first, ...rest] = relativeName.split(/[\\/]/);
  return first === MUTABLE_STATE_FOLDER && rest.length <= 1;
}

const EXTRA_CREATED_TIME_WINDOW = 1500;
const DEBOUNCE_CHANGES_MS = REPOSITORY_WATCH_DEBOUNCE_MS;

// Steady churn keeps resetting the debounce; flush at least this often anyway.
export const FLUSH_MAX_WAIT_MS = 10_000;

// The index only tells added from modified and skips unchanged entries, so
// dropping it costs extra reports, never missed ones.
export const MAX_INDEX_ENTRIES = 200_000;

export const WATCH_RESTART_DELAY_MS = 1_000;
export const MAX_WATCH_RESTARTS = 3;
// Lore creates the metadata folder before its mutable folder, so a recreated
// one can briefly have nothing to watch yet.
export const MAX_MUTABLE_WATCH_ATTEMPTS = 10;

// Deepest folder holding both paths, by whole path segments.
export function commonAncestor(a: string, b: string): string {
  if (a === b) return a;
  const as = a.split(PATH_SEP);
  const bs = b.split(PATH_SEP);
  let i = 0;
  while (i < as.length && i < bs.length && as[i] === bs[i]) i++;
  return as.slice(0, i).join(PATH_SEP) || PATH_SEP;
}

// Separator count stands in for depth; split() allocates per path.
function depthOf(p: string): number {
  let count = 0;
  for (let i = 0; i < p.length; i++) {
    if (p[i] === PATH_SEP) count++;
  }
  return count;
}

// Drops any path that already has a kept ancestor, so a reported parent folder
// stands in for everything beneath it.
//
// Walks each path's own ancestor chain instead of scanning every kept path: a
// directory already in the index lands in `modified`, never `added`, so a large
// `added` batch shares no kept ancestor and the old scan went quadratic.
export function squashByAncestry(paths: string[]): string[] {
  if (paths.length <= 1) return paths;

  // Shallowest first, so an ancestor is decided before its descendants;
  // collation alone does not guarantee a parent sorts before its child.
  const sorted = [...new Set(paths)].sort((a, b) => {
    const depth = depthOf(a) - depthOf(b);
    return depth !== 0 ? depth : a.localeCompare(b);
  });

  const kept = new Set<string>();
  const keep: string[] = [];

  for (const p of sorted) {
    let covered = false;

    for (let cur = p; ; ) {
      const cut = cur.lastIndexOf(PATH_SEP);
      if (cut <= 0) break;
      const parent = cur.slice(0, cut);
      if (kept.has(parent)) {
        covered = true;
        break;
      }
      cur = parent;
    }

    if (!covered) {
      keep.push(p);
      kept.add(p);
    }
  }

  return keep;
}

const LONG_PATH_PREFIX = "\\\\?\\";
const LONG_UNC_PREFIX = "\\\\?\\UNC\\";

// Windows reports some names as absolute `\\?\` paths, e.g. a recursive
// watcher's own folder once it is gone; joined onto the folder they name
// nothing. Plain string handling so tests on POSIX behave as on Windows.
function absoluteWatcherName(name: string): string | undefined {
  if (name.slice(0, LONG_UNC_PREFIX.length).toUpperCase() === LONG_UNC_PREFIX) {
    return "\\\\" + name.slice(LONG_UNC_PREFIX.length);
  }
  if (name.startsWith(LONG_PATH_PREFIX)) {
    return name.slice(LONG_PATH_PREFIX.length);
  }
  return win32.isAbsolute(name) ? name : undefined;
}

const META_CHANGE_LOG_LIMIT = 10;

// Names the .lore entries behind a meta-change signal, to tell our own writes
// from an outside commit. Capped: one scan can touch thousands of entries.
export function createMetaChangeLog(limit = META_CHANGE_LOG_LIMIT) {
  let names = new Set<string>();
  let events = 0;
  let truncated = false;
  let firstEventAt: number | undefined;
  return {
    add(name: string, at = Date.now()) {
      events++;
      firstEventAt ??= at;
      if (names.has(name)) return;
      if (names.size < limit) names.add(name);
      else truncated = true;
    },
    // When the batch's first change happened, read before drain() resets it.
    firstEventAt: () => firstEventAt,
    drain(): string {
      const shown = [...names].join(", ");
      const message = `Repository meta change (${events} events): ${shown}${truncated ? ", …" : ""}`;
      names = new Set();
      events = 0;
      truncated = false;
      firstEventAt = undefined;
      return message;
    },
  };
}

export interface WatchRepoHandle {
  close: () => void;
  // Replace the dynamic exclude set (SDK-reported .loreignore/.urcignore).
  // Events inside these paths drop silently — no stat, no meta signal.
  setExcludedPaths: (paths: string[]) => void;
}

export function watchRepo(
  repositoryPath: string,
  excludeDirs: readonly string[] = [],
  onChanges: (changes: FsChangeSet) => void,
  // Fired (debounced) when an excluded metadata dir (.lore/.urc) changes, e.g.
  // a CLI commit on the same repo. No file list — it's a repo-wide signal.
  onMetaChange:
    | ((firstEventAt: number, change: RepositoryMetaChange) => void)
    | undefined,
  // Fired instead of onChanges for a burst above MAX_PENDING_PATHS, with the
  // deepest folder holding every changed path. Its contents need a rescan.
  // `unknownContents`: the OS dropped events (nameless overflow), so the folder
  // only needs its loaded listings refreshed, not a "changed files" prompt.
  onOverflow: (folder: string, unknownContents: boolean) => void,
  // True while Desktop's own Lore commands run; their .lore writes overflow
  // the Windows kernel buffer and must not trigger a tree rescan.
  isOwnLoreActivity?: () => boolean
): WatchRepoHandle {
  const repoAbs = resolve(repositoryPath);
  log.debug(`Watching repository: ${repoAbs}`);
  const startTime = Date.now();

  const index = new Map<string, EntryInfo>();
  const pending = new Map<string, boolean>();
  // Paths seen vanishing. A folder moved back keeps its old birthtime and
  // looks pre-existing, so this is what tells it from one that never left.
  const vanished = new Set<string>();
  // Set once a burst passes MAX_PENDING_PATHS; pending stays empty until flush.
  let overflowFolder: string | null = null;
  // Every cause of the pending overflow was a nameless (dropped-events) one.
  let overflowUnknown = false;

  // Static excludes (.urc/.lore) fire a repo-wide meta-change when skipped (a
  // CLI commit touches .lore). Dynamic excludes (.loreignore/.urcignore dirs
  // like node_modules) drop silently — they churn and must not trigger refresh.
  const staticExcluded = excludeDirs.map((d) => resolve(repoAbs, d));
  // A set walked by ancestor, not scanned: an ignore file can report
  // thousands of folders, and every watcher event is checked against them.
  let dynamicExcluded = new Set<string>();

  const changedSinceStart = (st: { mtimeMs: number; ctimeMs?: number }) =>
    Math.max(st.mtimeMs, st.ctimeMs ?? 0) >=
    startTime - EXTRA_CREATED_TIME_WINDOW;

  const bornBeforeStart = (st: { birthtimeMs: number }) =>
    st.birthtimeMs < startTime - EXTRA_CREATED_TIME_WINDOW;

  const parentListingChangedSinceStart = async (p: string) => {
    try {
      const parent = await fsp.lstat(dirname(p));
      return parent.mtimeMs >= startTime - EXTRA_CREATED_TIME_WINDOW;
    } catch {
      return true;
    }
  };

  const foldCase = (p: string) =>
    process.platform === "win32" ? p.toLowerCase() : p;
  const hasPathPrefix = (p: string, dir: string) => {
    const folded = foldCase(p);
    const foldedDir = foldCase(dir);
    return folded === foldedDir || folded.startsWith(foldedDir + PATH_SEP);
  };
  // Remainder of `p` below `dir`: "" for `dir` itself, undefined outside it.
  const pathBelow = (p: string, dir: string) => {
    if (foldCase(p.slice(0, dir.length)) !== foldCase(dir)) return undefined;
    if (p.length === dir.length) return "";
    return p[dir.length] === PATH_SEP ? p.slice(dir.length + 1) : undefined;
  };

  const isStaticExcluded = (p: string) =>
    staticExcluded.some((dir) => hasPathPrefix(p, dir));
  const staticExcludedRelative = (p: string) => {
    const dir = staticExcluded.find((d) => hasPathPrefix(p, d));
    return dir === undefined ? "" : p.slice(dir.length + 1);
  };
  const isDynamicExcluded = (p: string) => {
    if (dynamicExcluded.size === 0) return false;
    for (let cur = p; cur.length > repoAbs.length; cur = dirname(cur)) {
      if (dynamicExcluded.has(cur)) return true;
    }
    return false;
  };

  const pruneIndexUnder = (dirs: string[]) => {
    if (dirs.length === 0) return;
    const prefixes = dirs.map((d) => d + PATH_SEP);
    for (const k of Array.from(index.keys())) {
      if (prefixes.some((prefix) => k.startsWith(prefix))) index.delete(k);
    }
  };

  // Nothing below these folders was necessarily seen come back, so a later
  // delete there must be reported, not taken for a repeat.
  const pruneVanishedBelow = (dirs: Iterable<string>) => {
    const roots = new Set(dirs);
    if (roots.size === 0 || vanished.size === 0) return;
    for (const p of Array.from(vanished)) {
      for (let cur = dirname(p); cur.length >= repoAbs.length; ) {
        if (roots.has(cur)) {
          vanished.delete(p);
          break;
        }
        const parent = dirname(cur);
        if (parent === cur) break;
        cur = parent;
      }
    }
  };

  const flushOverflow = (folder: string) => {
    const unknownContents = overflowUnknown;
    overflowFolder = null;
    overflowUnknown = false;
    pending.clear();
    // Everything under the folder is unknown now; the rescan re-establishes it.
    index.delete(folder);
    pruneIndexUnder([folder]);
    vanished.delete(folder);
    pruneVanishedBelow([folder]);
    log.debug(`Watcher burst overflowed; rescan requested for ${folder}`);
    onOverflow(folder, unknownContents);
  };

  const flush = async () => {
    if (overflowFolder !== null) {
      flushOverflow(overflowFolder);
      return;
    }
    if (pending.size === 0) return;

    const added: string[] = [];
    const modified: string[] = [];
    const deleted: string[] = [];

    const entries = Array.from(pending);
    pending.clear();
    const deletedDirs: string[] = [];
    const appearedDirs: string[] = [];
    // Added after the loop, so the prune below keeps this flush's deletions.
    const vanishedNow: string[] = [];

    for (const [p, renamed] of entries) {
      if (isStaticExcluded(p) || isDynamicExcluded(p)) continue;

      const prev = index.get(p);

      try {
        const st = await fsp.lstat(p);
        const isDir = st.isDirectory();
        const isFile = st.isFile();
        const isSymlink = st.isSymbolicLink();

        if (!isDir && !isFile && !isSymlink) continue;

        const info: EntryInfo = { mtimeMs: st.mtimeMs, size: st.size, isDir };

        if (!prev) {
          // birthtimeMs is often 0 on linux
          const createdAt =
            st.birthtimeMs && st.birthtimeMs > 0
              ? Math.max(st.birthtimeMs, st.ctimeMs ?? 0)
              : (st.ctimeMs ?? st.mtimeMs);

          // Only consult mtime when we had to fall back (birthtime is missing/unreliable).
          const isBirthtimeReliable = !!(st.birthtimeMs && st.birthtimeMs > 0);

          const existedBefore = isBirthtimeReliable
            ? createdAt < startTime - EXTRA_CREATED_TIME_WINDOW
            : createdAt < startTime - EXTRA_CREATED_TIME_WINDOW ||
              st.mtimeMs < startTime - EXTRA_CREATED_TIME_WINDOW;

          index.set(p, info);
          const returned = vanished.delete(p);
          if (isDir) {
            appearedDirs.push(p);
            if (
              returned ||
              (renamed &&
                !existedBefore &&
                (!isBirthtimeReliable ||
                  !bornBeforeStart(st) ||
                  (await parentListingChangedSinceStart(p))))
            ) {
              added.push(p);
            }
          } else if (returned || !existedBefore) {
            added.push(p);
          } else if (changedSinceStart(st)) {
            modified.push(p);
          }
        } else {
          if (
            prev.mtimeMs !== info.mtimeMs ||
            prev.size !== info.size ||
            prev.isDir !== info.isDir
          ) {
            index.set(p, info);
            if (!isDir) modified.push(p);
            else if (!prev.isDir) {
              added.push(p);
              appearedDirs.push(p);
            }
          }
        }
      } catch {
        // stat failed: path vanished
        vanishedNow.push(p);
        if (prev) {
          index.delete(p);
          deleted.push(p);

          // Children leave the index too, in one pass after the loop, and are
          // intentionally not pushed to `deleted`.
          if (prev.isDir) deletedDirs.push(p);
        } else if (!vanished.has(p)) {
          // Already reported gone and not seen since, e.g. a dead watcher
          // repeating an event for its removed folder.
          deleted.push(p);
        }
      }
    }

    pruneIndexUnder(deletedDirs);
    pruneVanishedBelow(appearedDirs);
    for (const p of vanishedNow) vanished.add(p);
    if (index.size > MAX_INDEX_ENTRIES) index.clear();
    if (vanished.size > MAX_INDEX_ENTRIES) vanished.clear();

    // If a parent folder is reported, its children are removed from the same batch results
    const addedSquashed = squashByAncestry(added);
    const deletedSquashed = squashByAncestry(deleted);

    if (addedSquashed.length || modified.length || deletedSquashed.length) {
      log.debug(`Flushing path changes:`, {
        added: addedSquashed,
        modified,
        deleted: deletedSquashed,
      });
      onChanges({ added: addedSquashed, modified, deleted: deletedSquashed });
    }
  };

  // Trailing debounce with a maximum wait, measured from a burst's first event.
  let flushTimer: ReturnType<typeof setTimeout> | undefined;
  let burstStartedAt = 0;
  const scheduleFlush = () => {
    const now = Date.now();
    if (flushTimer === undefined) burstStartedAt = now;
    else clearTimeout(flushTimer);
    const delay = Math.max(
      0,
      Math.min(DEBOUNCE_CHANGES_MS, burstStartedAt + FLUSH_MAX_WAIT_MS - now)
    );
    flushTimer = setTimeout(() => {
      flushTimer = undefined;
      void flush();
    }, delay);
  };
  const cancelFlush = () => {
    clearTimeout(flushTimer);
    flushTimer = undefined;
  };

  const addPending = (full: string, appeared: boolean) => {
    if (overflowFolder !== null) {
      overflowFolder = commonAncestor(overflowFolder, dirname(full));
      overflowUnknown = false;
      return;
    }
    pending.set(full, Boolean(pending.get(full)) || appeared);
    if (pending.size <= MAX_PENDING_PATHS) return;
    let folder = dirname(full);
    for (const p of pending.keys()) folder = commonAncestor(folder, dirname(p));
    // Never wider than the repository, even if a path sits at its root.
    overflowFolder = folder.length < repoAbs.length ? repoAbs : folder;
    overflowUnknown = false;
    pending.clear();
  };

  const metaChanges = createMetaChangeLog();
  const debouncedMetaFlush = onMetaChange
    ? debounce({ delay: DEBOUNCE_CHANGES_MS }, () => {
        const firstEventAt = metaChanges.firstEventAt() ?? Date.now();
        log.info(metaChanges.drain());
        onMetaChange(firstEventAt, { kinds: ["other"] });
      })
    : undefined;

  const rescanFolder = (folder: string, unknown: boolean) => {
    const wasIdle = overflowFolder === null && pending.size === 0;
    let widened =
      overflowFolder === null ? folder : commonAncestor(overflowFolder, folder);
    // Paths already pending sit outside a narrower watcher's folder; the
    // rescan must still cover them.
    for (const p of pending.keys())
      widened = commonAncestor(widened, dirname(p));
    overflowFolder = widened.length < repoAbs.length ? repoAbs : widened;
    overflowUnknown = wasIdle ? unknown : overflowUnknown && unknown;
    pending.clear();
    scheduleFlush();
  };
  const rescanRepository = () => rescanFolder(repoAbs, false);

  const signalMetaChange = (name: string) => {
    if (!debouncedMetaFlush) return;
    metaChanges.add(name);
    debouncedMetaFlush();
  };

  let failedRestarts = 0;
  // `fileName` is relative to the repository; null when the OS dropped events.
  // `scope` is the folder that watcher covers.
  const onWatchEvent = (
    event: string,
    fileName: string | null,
    scope: string
  ) => {
    failedRestarts = 0;
    // Windows sends no name when its change buffer overflows, so anything in
    // the watched folder may have changed. Our own commands overflow it through
    // .lore index writes: that is a metadata change, not a tree change.
    if (!fileName) {
      // A tree folder's overflow is its own: a sync or switch writing many
      // files overflows it while our command runs, and those files changed.
      const isMetadataScope = isStaticExcluded(scope);
      if (isMetadataScope || (scope === repoAbs && isOwnLoreActivity?.())) {
        signalMetaChange("<overflow>");
        return;
      }
      rescanFolder(scope, true);
      return;
    }

    const full = resolve(repoAbs, fileName);
    if (isStaticExcluded(full)) {
      if (isRepositoryStateEntry(staticExcludedRelative(full))) {
        signalMetaChange(fileName);
      }
      return;
    }
    if (isDynamicExcluded(full)) return;

    addPending(full, event === "rename");
    scheduleFlush();
  };

  let closed = false;
  let restartTimer: ReturnType<typeof setTimeout> | undefined;
  // Capped so a watcher that fails on every start can't rescan in a loop.
  const scheduleRestart = () => {
    if (closed || failedRestarts >= MAX_WATCH_RESTARTS) return;
    failedRestarts += 1;
    restartTimer = setTimeout(() => {
      try {
        startWatcher();
        // Picks up changes made while nothing was watching.
        rescanRepository();
      } catch (restartErr) {
        log.error("Repository watch restart failed:", restartErr);
        scheduleRestart();
      }
    }, WATCH_RESTART_DELAY_MS);
  };

  // Recursive watchers by folded top-level folder name (Windows split mode
  // only), so a case-only rename cannot leave two; each keeps the spelling it
  // was attached under and the identity of its folder.
  const topLevelWatchers: Record<
    string,
    {
      name: string;
      watcher: FSWatcher;
      identity: FolderIdentity | undefined;
    }
  > = Object.create(null);
  // The one in-flight check per folded top-level name; requests made while it
  // runs are merged into it.
  const topLevelChecks: Record<
    string,
    {
      name: string;
      // The latest spelling a root event reported; only it renames a watcher.
      diskName: string | undefined;
      replaceWithoutIdentity: boolean;
      rescan: boolean;
      // Set when the slot changed or another check was requested meanwhile.
      stale: boolean;
    }
  > = Object.create(null);
  // Shallow mutable-folder watchers by metadata folder (Windows split mode only).
  const mutableWatchers: Record<string, FSWatcher> = Object.create(null);
  const mutableRetryTimers: Record<
    string,
    ReturnType<typeof setTimeout>
  > = Object.create(null);
  let splitWatchers: FSWatcher[] = [];
  let failed = false;
  // A stale watcher's late error must not restart the current set.
  let generation = 0;

  const watchFolder = (
    folder: string,
    recursive: boolean,
    // Metadata folders are watched shallowly: Lore's own index writes there
    // overflow a recursive Windows watcher.
    onNamed: (name: string, event: string) => void = (name, event) =>
      onWatchEvent(event, relative(repoAbs, join(folder, name)), folder),
    // Set for a folder whose failure must not take the other watchers down.
    onError?: (err: unknown) => void,
    // A replaced or detached watcher may still fire; only the current one acts.
    isCurrent: () => boolean = () => true
  ): FSWatcher => {
    const startedIn = generation;
    const next = watch(folder, { recursive }, (event, name) => {
      if (closed || !isCurrent()) return;
      const fileName = name ? name.toString() : null;
      if (fileName) {
        failedRestarts = 0;
        onNamed(fileName, event);
      } else {
        if (folder === repoAbs && process.platform === "win32") {
          reconcileTopLevel();
        }
        onWatchEvent("rename", null, folder);
      }
    });
    // Node stops a watcher after an error, so rescan and watch again.
    next.on("error", (err) => {
      if (onError) {
        if (closed || startedIn !== generation || !isCurrent()) return;
        onError(err);
        return;
      }
      // Handle only the first error of a start, and none after close: a repeat
      // would schedule a second restart and leak watchers close() can't stop.
      if (closed || failed || startedIn !== generation) return;
      failed = true;
      log.error("Repository watch error:", err);
      closeWatchers();
      rescanRepository();
      scheduleRestart();
    });
    return next;
  };

  const metadataFolderNamed = (name: string) =>
    staticExcluded.find(
      (dir) => foldCase(dir) === foldCase(join(repoAbs, name))
    );
  const isMetadataFolderName = (name: string) =>
    metadataFolderNamed(name) !== undefined;

  const detachMutable = (dir: string) => {
    clearTimeout(mutableRetryTimers[dir]);
    delete mutableRetryTimers[dir];
    mutableWatchers[dir]?.close();
    delete mutableWatchers[dir];
  };

  const attachMutable = (dir: string): boolean => {
    if (mutableWatchers[dir]) return true;
    try {
      mutableWatchers[dir] = watchFolder(
        join(dir, MUTABLE_STATE_FOLDER),
        false,
        undefined,
        () => onMutableError(dir)
      );
      return true;
    } catch {
      return false;
    }
  };

  // An epoch replaced before the watcher came back was seen by nothing, so a
  // late attach reports a meta change; the epoch check drops it if it was own.
  const scheduleMutableAttach = (dir: string, attempt: number) => {
    clearTimeout(mutableRetryTimers[dir]);
    if (attempt > MAX_MUTABLE_WATCH_ATTEMPTS) {
      delete mutableRetryTimers[dir];
      log.debug(`Gave up watching ${join(dir, MUTABLE_STATE_FOLDER)}`);
      return;
    }
    const startedIn = generation;
    mutableRetryTimers[dir] = setTimeout(() => {
      delete mutableRetryTimers[dir];
      if (closed || startedIn !== generation) return;
      if (attachMutable(dir)) {
        signalMetaChange(relative(repoAbs, join(dir, MUTABLE_STATE_FOLDER)));
      } else {
        scheduleMutableAttach(dir, attempt + 1);
      }
    }, WATCH_RESTART_DELAY_MS);
  };

  const rewatchMutable = (dir: string) => {
    detachMutable(dir);
    if (!attachMutable(dir)) scheduleMutableAttach(dir, 1);
  };

  const onMutableError = (dir: string) => {
    detachMutable(dir);
    scheduleMutableAttach(dir, 1);
  };

  const markTopLevelChanged = (key: string) => {
    const check = topLevelChecks[key];
    if (check) check.stale = true;
  };

  const attachTopLevel = (name: string) => {
    const key = foldCase(name);
    const folder = join(repoAbs, name);
    if (
      topLevelWatchers[key] ||
      isMetadataFolderName(name) ||
      isDynamicExcluded(folder)
    ) {
      return;
    }
    // Read before watching: a folder replaced in between then reads as changed
    // and costs a re-attach, where the reverse order would record the new
    // folder for a watcher of the old one.
    const identity = readFolderIdentity(folder);
    let watcher: FSWatcher | undefined;
    try {
      watcher = watchFolder(
        folder,
        true,
        (fileName, event) => onTopLevelNamed(name, folder, fileName, event),
        () => onTopLevelError(name),
        () =>
          watcher !== undefined && topLevelWatchers[key]?.watcher === watcher
      );
      topLevelWatchers[key] = { name, watcher, identity };
      markTopLevelChanged(key);
    } catch (err) {
      // Gone again before we could watch it; the root watcher reports that.
      log.debug(`Skipped watching ${name}:`, err);
    }
  };

  const detachTopLevel = (key: string) => {
    const entry = topLevelWatchers[key];
    if (!entry) return;
    entry.watcher.close();
    delete topLevelWatchers[key];
    markTopLevelChanged(key);
  };

  // Deleting or renaming a top-level folder errors its own watcher on Windows;
  // only that folder is re-watched, and rescanned if it still exists.
  const onTopLevelError = (name: string) => {
    detachTopLevel(foldCase(name));
    if (failedRestarts >= MAX_WATCH_RESTARTS) return;
    failedRestarts += 1;
    const startedIn = generation;
    setTimeout(() => {
      if (closed || startedIn !== generation) return;
      requestTopLevelCheck(name, { rescan: true });
    }, WATCH_RESTART_DELAY_MS);
  };

  // A nameless root overflow may have dropped top-level folder creations and
  // removals.
  const reconcileTopLevel = () => {
    for (const [key, { name }] of Object.entries(topLevelWatchers)) {
      if (isDynamicExcluded(join(repoAbs, name))) detachTopLevel(key);
    }
    let entries;
    try {
      entries = readdirSync(repoAbs, { withFileTypes: true });
    } catch (err) {
      log.debug("Top-level reconcile failed:", err);
      return;
    }
    const listedDirs = new Set<string>();
    // On disk now, but maybe back without an event while one was dropped.
    const unseenReturns: string[] = [];
    for (const entry of entries) {
      const full = join(repoAbs, entry.name);
      if (vanished.has(full)) unseenReturns.push(full);
      if (!entry.isDirectory()) continue;
      const key = foldCase(entry.name);
      // A case-sensitive folder can list two spellings of one key; the first
      // keeps it rather than the two replacing each other on every reconcile.
      if (listedDirs.has(key)) continue;
      listedDirs.add(key);
      const metadataDir = metadataFolderNamed(entry.name);
      if (metadataDir === undefined) {
        const existing = topLevelWatchers[key];
        // Renamed in case only, or moved away and replaced under the same name
        // while both events were dropped; the old watcher may follow the moved
        // folder.
        const replaced =
          existing !== undefined &&
          (existing.name !== entry.name ||
            isSameFolder(existing.identity, readFolderIdentity(full)) ===
              false);
        if (replaced) detachTopLevel(key);
        if (!existing || replaced) {
          attachTopLevel(entry.name);
          unseenReturns.push(full);
        }
      } else if (
        !mutableWatchers[metadataDir] &&
        !mutableRetryTimers[metadataDir]
      ) {
        rewatchMutable(metadataDir);
      }
    }
    for (const p of unseenReturns) vanished.delete(p);
    pruneVanishedBelow(unseenReturns);
    // Its removal event was lost; the dead watcher would keep firing.
    for (const key of Object.keys(topLevelWatchers)) {
      if (!listedDirs.has(key)) detachTopLevel(key);
    }
  };

  // Latest wins: a check result is applied only if nothing changed the slot or
  // asked for another check while it ran; otherwise the folder is read again.
  const requestTopLevelCheck = (
    name: string,
    request: {
      replaceWithoutIdentity?: boolean;
      rescan?: boolean;
      onDisk?: boolean;
    }
  ) => {
    const key = foldCase(name);
    const replaceWithoutIdentity = request.replaceWithoutIdentity ?? false;
    const rescan = request.rescan ?? false;
    const diskName = request.onDisk ? name : undefined;
    const running = topLevelChecks[key];
    if (running) {
      running.name = name;
      if (diskName !== undefined) running.diskName = diskName;
      running.replaceWithoutIdentity ||= replaceWithoutIdentity;
      running.rescan ||= rescan;
      running.stale = true;
      return;
    }
    topLevelChecks[key] = {
      name,
      diskName,
      replaceWithoutIdentity,
      rescan,
      stale: false,
    };
    runTopLevelCheck(key);
  };

  const runTopLevelCheck = (key: string) => {
    const check = topLevelChecks[key];
    check.stale = false;
    const startedIn = generation;
    const settle = (st: BigIntStats | undefined) => {
      if (topLevelChecks[key] !== check) return;
      if (closed || startedIn !== generation) {
        delete topLevelChecks[key];
        return;
      }
      if (check.stale) {
        runTopLevelCheck(key);
        return;
      }
      delete topLevelChecks[key];
      applyTopLevelCheck(key, check, st);
    };
    void fsp
      .lstat(join(repoAbs, check.diskName ?? check.name), { bigint: true })
      .then(settle, () => settle(undefined));
  };

  const applyTopLevelCheck = (
    key: string,
    check: (typeof topLevelChecks)[string],
    st: BigIntStats | undefined
  ) => {
    if (!st?.isDirectory()) {
      detachTopLevel(key);
      return;
    }
    const existing = topLevelWatchers[key];
    const name = check.diskName ?? existing?.name ?? check.name;
    if (existing) {
      // A recreated folder's old watcher may still watch the removed one.
      const keep =
        existing.name === name &&
        (isSameFolder(existing.identity, folderIdentity(st)) ??
          !check.replaceWithoutIdentity);
      if (!keep) detachTopLevel(key);
    }
    attachTopLevel(name);
    if (check.rescan) rescanFolder(join(repoAbs, name), false);
  };

  const checkMetadataFolder = (name: string, metadataDir: string) => {
    const startedIn = generation;
    const isCurrent = () => !closed && startedIn === generation;
    void fsp.lstat(join(repoAbs, name), { bigint: true }).then(
      (st) => {
        if (!isCurrent()) return;
        if (st.isDirectory()) rewatchMutable(metadataDir);
        else detachMutable(metadataDir);
      },
      () => {
        if (isCurrent()) detachMutable(metadataDir);
      }
    );
  };

  const onTopLevelNamed = (
    topName: string,
    folder: string,
    name: string,
    event: string
  ) => {
    const absolute = absoluteWatcherName(name);
    if (absolute === undefined) {
      onWatchEvent(event, relative(repoAbs, join(folder, name)), folder);
      return;
    }
    const below = pathBelow(resolve(absolute), folder);
    if (below === undefined) {
      log.debug(`Dropped watcher event outside ${folder}: ${name}`);
      return;
    }
    // Reporting its own folder by absolute path means the watcher may watch a
    // removed folder: replace it if another folder is back, else drop it.
    if (below === "") {
      requestTopLevelCheck(topName, { replaceWithoutIdentity: true });
    }
    onWatchEvent(event, relative(repoAbs, join(folder, below)), folder);
  };

  const onRootEntry = (name: string, event: string) => {
    const first = name.split(/[\\/]/, 1)[0];
    const metadataDir = metadataFolderNamed(name);
    if (first === name && (metadataDir === undefined || event === "rename")) {
      // A new or removed top-level entry: attach or drop its watcher. A
      // metadata folder that appears may replace one whose watcher is stale.
      // A `change` fires for ordinary activity, so without a folder identity
      // only `rename` replaces.
      if (metadataDir !== undefined) checkMetadataFolder(name, metadataDir);
      else {
        requestTopLevelCheck(name, {
          replaceWithoutIdentity: event === "rename",
          onDisk: true,
        });
      }
    }
    onWatchEvent(event, name, repoAbs);
  };

  const closeWatchers = () => {
    for (const w of splitWatchers) w.close();
    splitWatchers = [];
    for (const key of Object.keys(topLevelWatchers)) detachTopLevel(key);
    for (const key of Object.keys(topLevelChecks)) delete topLevelChecks[key];
    for (const dir of staticExcluded) detachMutable(dir);
  };

  // Lore's own writes into .lore overflow the Windows kernel buffer of a
  // recursive repository-root watcher, so that one never covers .lore. Each
  // top-level folder is watched on its own; a shallow root watcher sees
  // top-level entries come and go.
  // Branch state lives below .lore/mutable/index/, out of the shallow
  // watchers' sight; outside commits and switches are seen because Lore
  // replaces .lore/mutable/epoch on every mutable write.
  const startSplitWatchers = () => {
    try {
      splitWatchers.push(watchFolder(repoAbs, false, onRootEntry));
      reconcileTopLevel();
    } catch (err) {
      closeWatchers();
      throw err;
    }
    // Not every repository has both metadata folders.
    for (const dir of staticExcluded) attachMutable(dir);
  };

  const startWatcher = () => {
    failed = false;
    generation += 1;
    if (process.platform === "win32") {
      startSplitWatchers();
      return;
    }
    splitWatchers.push(watchFolder(repoAbs, true));
  };
  startWatcher();

  const setExcludedPaths = (paths: string[]) => {
    // Replaces the dynamic set only; static excludes are untouched.
    const previous = dynamicExcluded;
    dynamicExcluded = new Set(paths.map((p) => resolve(repoAbs, p)));
    // Events there were dropped while excluded.
    const released = [...previous].filter((p) => !dynamicExcluded.has(p));
    for (const p of released) vanished.delete(p);
    pruneVanishedBelow(released);
    log.debug(
      `Watcher dynamic exclude set updated: ${dynamicExcluded.size} entries`
    );
    if (process.platform === "win32" && !closed) reconcileTopLevel();
  };

  return {
    close: () => {
      // A pending flush would report this repo's state after a switch.
      closed = true;
      clearTimeout(restartTimer);
      cancelFlush();
      debouncedMetaFlush?.cancel();
      closeWatchers();
    },
    setExcludedPaths,
  };
}
