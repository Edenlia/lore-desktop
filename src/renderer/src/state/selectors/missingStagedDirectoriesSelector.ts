// SPDX-FileCopyrightText: 2026 Epic Games, Inc.
// SPDX-License-Identifier: MIT

import { LoreFileAction, LoreNodeType } from "@lore-vcs/sdk/types/enums";
import { createSelector } from "@reduxjs/toolkit";

import {
  lastLoadedRepositoryRevisionLocalSelector,
  lastLoadedRepositoryStatusFilesSelector,
} from "./lastLoadedRepositorySelector";
import { childrenAt } from "../actions/listingLimit";

import type { RootState } from "../store";
import type { LoreRepositoryStatusFileEventData } from "@lore-vcs/sdk/types/events";
import type { FsNode } from "@shared/fs";

// Dedupe is global, not per-file: files sharing a common root would otherwise
// re-list that root once per file.
export function collectDirectories(
  statusFiles: LoreRepositoryStatusFileEventData[]
): string[] {
  if (statusFiles.length === 0) return [];

  // Root always: every other listing grafts onto it, and the bucket may be
  // empty (retry drops it, resetFilesTree clears it), in which case descendant
  // listings are silently dropped by the reducer.
  const dirs = new Set<string>(["/"]);

  for (const file of statusFiles) {
    const chunks = file.path.split("/").filter(Boolean);

    // A file contributes its parent directories, not itself.
    if (file.type === LoreNodeType.FILE) {
      chunks.pop();
    }

    let acc = "";
    for (const chunk of chunks) {
      acc = acc ? `${acc}/${chunk}` : chunk;
      dirs.add(`/${acc}`);
    }
  }

  return [...dirs];
}

function collectFetchedDirectories(
  nodes: FsNode[],
  fetched: Record<string, true>
): void {
  for (const node of nodes) {
    if (!node.isFetched) continue;
    fetched[`/${node.relativePath}`] = true;
    if (node.children) collectFetchedDirectories(node.children, fetched);
  }
}

// Changed-file directories not yet listed into the current revision's bucket.
// A matching revision says nothing about this: folders created between visits
// and buckets refilled by the File Browser both leave gaps under the same key.
// Directories that can never graft (deleted from disk, failed reads) stay in
// the result, so callers must treat a stable result as settled.
// A deleted entry is absent from the listing, so only its ancestors can be
// required; paging a folder to the end looking for it would be wasted.
export function requiredPathOf(
  file: LoreRepositoryStatusFileEventData
): string {
  if (file.action !== LoreFileAction.DELETE) return file.path;
  const chunks = file.path.split("/").filter(Boolean);
  chunks.pop();
  return chunks.join("/");
}

const selectChangedDirectories = createSelector(
  [lastLoadedRepositoryStatusFilesSelector],
  (files) => collectDirectories(files ?? [])
);

export const selectUnlistedStagedDirectories = createSelector(
  [
    selectChangedDirectories,
    (state: RootState) =>
      state.filesTree.list[
        lastLoadedRepositoryRevisionLocalSelector(state) ?? ""
      ],
  ],
  (dirs, bucket): string[] => {
    if (dirs.length === 0) return dirs;

    // Null-prototype: keys are user-controlled folder names.
    const fetched: Record<string, true> = Object.create(null);
    // A bucket exists only once "/" has been listed or seeded. A seeded empty
    // root stays current because the watcher re-lists "/" for any change
    // directly under it.
    if (bucket) {
      fetched["/"] = true;
      collectFetchedDirectories(bucket, fetched);
    }
    return dirs.filter((dir) => !fetched[dir]);
  }
);

// Listed folders cut to a page that lack a changed entry directly under them.
// Cheap when nothing is truncated: the status files are not walked.
export const selectTruncatedStagedDirectories = createSelector(
  [
    lastLoadedRepositoryStatusFilesSelector,
    (state: RootState) =>
      state.filesTree.list[
        lastLoadedRepositoryRevisionLocalSelector(state) ?? ""
      ],
    (state: RootState) =>
      state.filesTree.pagination?.[
        lastLoadedRepositoryRevisionLocalSelector(state) ?? ""
      ],
  ],
  (statusFiles, bucket, pagination): string[] => {
    if (!bucket || !statusFiles?.length || !pagination) return [];
    const truncated = Object.keys(pagination).filter(
      (key) => pagination[key].loaded < pagination[key].total
    );
    if (truncated.length === 0) return [];

    // Null-prototype: keys are user-controlled folder names.
    const requiredByDir: Record<string, string[]> = Object.create(null);
    for (const file of statusFiles) {
      const chunks = requiredPathOf(file).split("/").filter(Boolean);
      if (chunks.length === 0) continue;
      const entry = chunks.join("/");
      chunks.pop();
      (requiredByDir[chunks.join("/")] ??= []).push(entry);
    }

    const result: string[] = [];
    for (const key of truncated) {
      const required = requiredByDir[key];
      if (!required) continue;
      const dir = key ? `/${key}` : "/";
      const children = childrenAt(bucket, dir);
      if (!children) continue;
      const present: Record<string, true> = Object.create(null);
      for (const node of children) present[node.relativePath] = true;
      if (required.some((entry) => !present[entry])) result.push(dir);
    }
    return result;
  }
);

export const selectMissingStagedDirectories = createSelector(
  [selectUnlistedStagedDirectories, selectTruncatedStagedDirectories],
  (unlisted, truncated): string[] =>
    truncated.length === 0 ? unlisted : [...unlisted, ...truncated]
);
