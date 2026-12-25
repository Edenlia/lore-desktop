// SPDX-FileCopyrightText: 2026 Epic Games, Inc.
// SPDX-License-Identifier: MIT

import { createAction, createSlice } from "@reduxjs/toolkit";
import { isExpandableNode } from "@shared/fs";

import { filesTreeForceLoadFile } from "../actions/filesTreeForceLoadFile";
import { filesTreeListDirectory } from "../actions/filesTreeListDirectory";
import { filesTreeListStagedDirectories } from "../actions/filesTreeListStagedDirectories";
import { filesTreeListTrackedChildren } from "../actions/filesTreeListTrackedChildren";
import {
  filesTreeLoadFile,
  filesTreeLoadFileContentRead,
} from "../actions/filesTreeLoadFile";
import { filesTreeLoadFileMetadata } from "../actions/filesTreeLoadFileMetadata";
import { listingKey } from "../actions/listingKey";

import type { FileMetadata } from "../actions/filesTreeLoadFile";
import type { RemoteTreeEntry } from "../actions/loreRevisionTreeListChildren";
import type { LoreFileDiffEventData } from "@lore-vcs/sdk/types/events";
import type { PayloadAction } from "@reduxjs/toolkit";
import type { FilesTreePagination } from "@renderer/components/FilesTree/flattenFilesTree";
import type { FsFile, FsNode } from "@shared/fs";

type FileTreeFilters = {
  onlyModifiedFiles: boolean;
  // Out-of-view rows are hidden by default (ref 25652); this shows them
  // dimmed instead, the same way an ignored row renders.
  showOutOfView: boolean;
};

export interface IInitialStateType {
  list: {
    [hashId: string]: FsNode[];
  };
  files: {
    [hashId: string]: {
      [path: string]: {
        file: FsFile;
        fileDiffData: LoreFileDiffEventData | null;
        metadata: FileMetadata | null;
        isLoading: boolean;
        // Content is shown but fileDiff is still running.
        isDiffLoading: boolean;
        // True only after a successful load; the cache guard trusts only these.
        isLoaded: boolean;
        // Set while a loaded entry is re-read; keeps watcher reloads (not in
        // inFlightContentPaths) out of the cache mid-flight.
        isReloading: boolean;
        // Latest load's requestId; superseded completions are dropped so a
        // slower older read can't overwrite newer bytes.
        activeRequestId?: string;
      };
    };
  };
  // Paths whose cached entry no longer matches disk. Kept out of `files` so
  // watcher ticks don't re-run selectors that input the whole map (conflict
  // diff + highlight).
  staleFiles: {
    [hashId: string]: {
      [path: string]: true;
    };
  };
  filters: FileTreeFilters;
  isLoadingStagedFolders: boolean;
  // Directories whose listing is cut to a page, keyed by relativePath ("" for
  // the root). Absent means the listing is complete.
  pagination: {
    [hashId: string]: FilesTreePagination;
  };
  // A directory's tracked children, merged into `list` by the file-tree
  // selector. Keyed by display path ("" for root), not nodeId.
  trackedChildren: {
    [hashId: string]: {
      [path: string]: RemoteTreeEntry[];
    };
  };
}

export type SetDirectoryListing = {
  path: string;
  nodes: FsNode[];
  totalCount?: number;
  offset?: number;
};

export const initialState: IInitialStateType = {
  list: {},
  files: {},
  staleFiles: {},
  filters: {
    onlyModifiedFiles: false,
    showOutOfView: false,
  },
  isLoadingStagedFolders: false,
  pagination: Object.create(null),
  // Null-prototype at both levels: the inner path keys are always
  // user-controlled, and keying this bucket itself by whatever a remote
  // response reports as a revision hash is one more hop removed from
  // being purely internal than the honest answer.
  trackedChildren: Object.create(null),
};

// A first page replaces the listing; a later page is appended after it.
// If an unoffset refresh returns fewer entries than were already appended
// concurrently (while totalCount is still larger than the refresh payload),
// keep the already-appended tail so a late refresh cannot discard a page that
// landed while it was in flight.
function mergeListing(
  current: FsNode[],
  existingByPath: Record<string, FsNode>,
  payload: FsNode[],
  totalCount: number,
  offset: number
): FsNode[] {
  const merged = payload.map((node) => {
    const existing = existingByPath[node.relativePath];
    return existing ? Object.assign(existing, node) : node;
  });
  if (offset === 0) {
    if (totalCount > merged.length && current.length > merged.length) {
      const seen: Record<string, true> = Object.create(null);
      for (const node of merged) seen[node.relativePath] = true;
      const tail = current
        .slice(merged.length)
        .filter((node) => !seen[node.relativePath]);
      return [...merged, ...tail].slice(0, totalCount);
    }
    // Re-listing the same folder on navigation must not invalidate the entire
    // decorated tree. Object.assign above still records real field changes.
    return merged.length === current.length &&
      merged.every((node, i) => node === current[i])
      ? current
      : merged;
  }
  const have: Record<string, true> = Object.create(null);
  for (const node of current) have[node.relativePath] = true;
  return [...current, ...merged.filter((node) => !have[node.relativePath])];
}

// Resolves the path by walking down from the revision's root array, so every
// ancestor must already be present with children populated; a listing whose
// parent has not landed yet is silently dropped.
function applyDirectoryListing(
  state: IInitialStateType,
  hashId: string,
  fetchedPathRaw: string,
  payload: FsNode[],
  totalCount: number = payload.length,
  offset = 0
): void {
  const recordProgress = (loadedCount: number) => {
    const key = listingKey(fetchedPathRaw);
    const loaded = Math.max(offset + payload.length, loadedCount);
    if (totalCount > loaded) {
      const old = state.pagination[hashId]?.[key];
      if (
        old?.loaded === loaded &&
        old.total === totalCount &&
        !old.isLoadingMore
      )
        return;
      state.pagination[hashId] ??= Object.create(null);
      state.pagination[hashId][key] = {
        total: totalCount,
        loaded,
        isLoadingMore: false,
      };
    } else {
      delete state.pagination[hashId]?.[key];
    }
  };

  if (fetchedPathRaw === "/") {
    state.list[hashId] ??= [];

    // Null-prototype: relativePath comes from user-controlled file
    // names and may collide with Object.prototype keys.
    const existingByPath: Record<string, FsNode> = Object.create(null);
    for (const node of state.list[hashId]) {
      existingByPath[node.relativePath] = node;
    }

    const nextNodes = mergeListing(
      state.list[hashId],
      existingByPath,
      payload,
      totalCount,
      offset
    );
    state.list[hashId] = nextNodes;
    recordProgress(nextNodes.length);
    return;
  }

  // Normalize Windows & POSIX folder paths
  let fetchedPath = fetchedPathRaw.replace(/\\/g, "/").replace(/\/{2,}/g, "/");
  if (!fetchedPath.startsWith("/")) fetchedPath = "/" + fetchedPath;
  if (fetchedPath.length > 1 && fetchedPath.endsWith("/")) {
    fetchedPath = fetchedPath.slice(0, -1);
  }

  const fetchedPathChunks = fetchedPath.split("/");

  let levelNodes = state.list[hashId] ?? [];

  let accRelative = "";
  for (let i = 1; i < fetchedPathChunks.length; i++) {
    const isLastChunk = i === fetchedPathChunks.length - 1;
    const chunk = fetchedPathChunks[i];

    if (chunk) {
      accRelative = accRelative ? `${accRelative}/${chunk}` : chunk;
      const currentNode = levelNodes.find(
        (n) => n.name === chunk && n.relativePath === accRelative
      );

      if (currentNode && isExpandableNode(currentNode)) {
        if (isLastChunk) {
          // Null-prototype: see note above.
          const existingByPath: Record<string, FsNode> = Object.create(null);
          for (const n of currentNode.children ?? []) {
            existingByPath[n.relativePath] = n;
          }
          const nextChildren = mergeListing(
            currentNode.children ?? [],
            existingByPath,
            payload ?? [],
            totalCount,
            offset
          );
          currentNode.children = nextChildren;
          currentNode.isFetched = true;
          recordProgress(nextChildren.length);
        } else if (currentNode.children) {
          levelNodes = currentNode.children;
        }
      }
    }
  }
}

const filesTreeSlice = createSlice({
  name: "filesTreeSlice",
  initialState,
  reducers: {
    // One mutation for many listings: dispatching per directory re-ran the
    // whole-tree file-tree selector once per directory. `listings` must be
    // ordered parents-before-children.
    setDirectoryListings(
      state,
      action: PayloadAction<{
        hashId: string;
        listings: SetDirectoryListing[];
      }>
    ) {
      const { hashId, listings } = action.payload;
      // Seed the bucket even when there is nothing to graft: a repository
      // with no changed files has no listings to create it otherwise, and the
      // submit flow's retry link needs a bucket to drop.
      state.list[hashId] ??= [];
      for (const { path, nodes, totalCount, offset } of listings) {
        applyDirectoryListing(state, hashId, path, nodes, totalCount, offset);
      }
    },
    setFilesTreeFilters(state, action: PayloadAction<FileTreeFilters>) {
      state.filters = action.payload;
    },
    setIsLoadingStagedFolders(state, action: PayloadAction<boolean>) {
      state.isLoadingStagedFolders = action.payload;
    },
    // Drops one revision's listings so the submit-flow load guard re-lists
    // the whole tree. Used by the "retry" affordance on the incomplete-tree
    // warning.
    dropDirectoryListings(state, action: PayloadAction<{ hashId: string }>) {
      delete state.list[action.payload.hashId];
      delete state.pagination[action.payload.hashId];
    },
    // Dispatched by repoSwitchMiddleware on repo switch so the file browser
    // doesn't briefly show the previous repo's tree.
    resetFilesTree(state) {
      state.list = {};
      state.pagination = Object.create(null);
      state.files = {};
      state.staleFiles = {};
      state.trackedChildren = Object.create(null);
    },
    // Exact match only: conflict variants are watched files themselves;
    // prefix-matching would stale the whole set on every block-accept write.
    invalidateFiles(
      state,
      action: PayloadAction<{ hashId: string; paths: string[] }>
    ) {
      const { hashId, paths } = action.payload;
      const bucket = state.files[hashId];
      if (!bucket) return;
      for (const path of paths) {
        // Skip unheld paths: bounds the map by the cache, not watcher traffic.
        if (!bucket[path]) continue;
        state.staleFiles[hashId] ??= {};
        state.staleFiles[hashId][path] = true;
      }
    },
    discardPreviews(
      state,
      action: PayloadAction<{ hashId: string; paths: string[] }>
    ) {
      const { hashId, paths } = action.payload;
      for (const path of paths) {
        delete state.files[hashId]?.[path];
        delete state.staleFiles[hashId]?.[path];
      }
    },
    // Other revisions' file buckets are unreachable and only retain
    // ArrayBuffers — drop them. `list` and `trackedChildren` are kept:
    // dropping either would collapse tree expansion state on branch
    // round-trips, and tracked-tree content is revision-pinned anyway.
    pruneFilesTree(state, action: PayloadAction<{ keepHashId: string }>) {
      for (const key of Object.keys(state.files)) {
        if (key !== action.payload.keepHashId) delete state.files[key];
      }
      for (const key of Object.keys(state.staleFiles)) {
        if (key !== action.payload.keepHashId) delete state.staleFiles[key];
      }
    },
  },
  extraReducers(builder) {
    builder.addMatcher(
      filesTreeListDirectory.pending.match,
      (state, action) => {
        const { hashId, path, offset } = action.meta.arg;
        if (offset === undefined) return;
        const progress = state.pagination[hashId]?.[listingKey(path)];
        if (progress) progress.isLoadingMore = true;
      }
    );
    builder.addMatcher(
      filesTreeListDirectory.rejected.match,
      (state, action) => {
        const { hashId, path, offset } = action.meta.arg;
        if (offset === undefined) return;
        const progress = state.pagination[hashId]?.[listingKey(path)];
        if (progress) progress.isLoadingMore = false;
      }
    );
    builder.addMatcher(
      filesTreeListDirectory.fulfilled.match,
      (state, action) => {
        applyDirectoryListing(
          state,
          action.meta.arg.hashId,
          action.meta.arg.path,
          action.payload.entries,
          action.payload.totalCount,
          action.payload.relisted ? undefined : action.meta.arg.offset
        );
      }
    );
    builder.addMatcher(
      filesTreeListTrackedChildren.fulfilled.match,
      (state, action) => {
        const { hashId, path } = action.meta.arg;
        // Null-prototype: path is a repository-controlled folder/file name
        // and may collide with Object.prototype keys (e.g. "toString",
        // "constructor", "__proto__").
        state.trackedChildren[hashId] ??= Object.create(null);
        state.trackedChildren[hashId][path] = action.payload;
      }
    );
    builder.addMatcher(filesTreeLoadFile.pending.match, (state, action) => {
      const { hashId, path } = action.meta.arg;
      state.files[hashId] ??= {};
      const bucket = state.files[hashId];
      const existing = bucket[path];
      if (existing) {
        // Flag re-reads so the guard rejects them even for dispatchers that
        // don't track inFlightContentPaths (repositoryFsMiddleware).
        if (existing.isLoaded) existing.isReloading = true;
        // A placeholder left by a cancelled load is loading again.
        else existing.isLoading = true;
        existing.activeRequestId = action.meta.requestId;
      } else {
        bucket[path] = {
          file: { content: new ArrayBuffer(0), byteLength: 0, isBinary: false },
          fileDiffData: null,
          metadata: null,
          isLoading: true,
          isDiffLoading: false,
          isLoaded: false,
          isReloading: false,
          activeRequestId: action.meta.requestId,
        };
      }
      // This read resolves pre-existing staleness; flags set after this
      // point survive into fulfilled.
      const stale = state.staleFiles[hashId];
      if (stale?.[path]) delete stale[path];
    });
    builder.addMatcher(filesTreeLoadFileContentRead.match, (state, action) => {
      const { hashId, path, requestId, file } = action.payload;
      const entry = state.files[hashId]?.[path];
      // First loads only: a re-read keeps the old content and diff together
      // until both are fresh, so highlighted lines never mismatch the text.
      // !isLoading: the load already settled (a cancel), so late content
      // would leave the diff flag set with no load to clear it.
      if (
        !entry ||
        entry.activeRequestId !== requestId ||
        entry.isLoaded ||
        !entry.isLoading
      ) {
        return;
      }
      entry.file = file;
      entry.isLoading = false;
      entry.isDiffLoading = true;
    });
    builder.addMatcher(filesTreeLoadFile.fulfilled.match, (state, action) => {
      const { hashId, path } = action.meta.arg;
      const bucket = state.files[hashId];
      // Drop the result if the bucket was wiped mid-flight (repo switch) or
      // a newer pending superseded this load.
      if (!bucket) return;
      const entry = bucket[path];
      if (!entry || entry.activeRequestId !== action.meta.requestId) return;
      bucket[path] = {
        ...action.payload,
        isLoading: false,
        isDiffLoading: false,
        isLoaded: true,
        isReloading: false,
        activeRequestId: action.meta.requestId,
      };
      // staleFiles is not cleared here (`pending` did): a flag present now
      // landed mid-load — the stored bytes predate it.
    });
    builder.addMatcher(filesTreeLoadFile.rejected.match, (state, action) => {
      const { hashId, path } = action.meta.arg;
      const entry = state.files[hashId]?.[path];
      // Same races as fulfilled: superseded rejections are dropped.
      if (!entry || entry.activeRequestId !== action.meta.requestId) return;
      entry.isLoading = false;
      entry.isDiffLoading = false;
      entry.isReloading = false;
      // Re-flag: `pending`'s stale-clear was premature. Placeholders need no
      // flag — !isLoaded already forces a reload.
      if (entry.isLoaded) {
        state.staleFiles[hashId] ??= {};
        state.staleFiles[hashId][path] = true;
      }
    });
    builder.addMatcher(
      filesTreeLoadFileMetadata.fulfilled.match,
      (state, action) => {
        const { hashId, path } = action.meta.arg;
        const bucket = state.files[hashId];
        if (bucket?.[path]) {
          bucket[path].metadata = action.payload;
        }
      }
    );
    builder.addMatcher(
      filesTreeForceLoadFile.fulfilled.match,
      (state, action) => {
        const { hashId, path } = action.meta.arg;
        const bucket = state.files[hashId];
        // shortcut: no requestId guard, so two overlapping force-loads of the
        // same path (rare — the button is one-shot per click) could let the
        // slower one win; upgrade if that's ever reachable from the UI.
        if (bucket?.[path]) {
          bucket[path].file = action.payload;
          bucket[path].isLoaded = true;
        }
      }
    );
    builder.addMatcher(
      filesTreeListStagedDirectories.pending.match,
      (state) => {
        state.isLoadingStagedFolders = true;
      }
    );
    builder.addMatcher(
      filesTreeListStagedDirectories.fulfilled.match,
      (state) => {
        state.isLoadingStagedFolders = false;
      }
    );
    builder.addMatcher(
      filesTreeListStagedDirectories.rejected.match,
      (state) => {
        state.isLoadingStagedFolders = false;
      }
    );
  },
});

// Lets the plugin runtime emit file:opened for cache hits.
export const filesTreeFileOpenedFromCache = createAction<{ path: string }>(
  "filesTreeSlice/fileOpenedFromCache"
);

export const {
  setFilesTreeFilters,
  setIsLoadingStagedFolders,
  resetFilesTree,
  discardPreviews,
  invalidateFiles,
  pruneFilesTree,
  setDirectoryListings,
  dropDirectoryListings,
} = filesTreeSlice.actions;
export default filesTreeSlice.reducer;
