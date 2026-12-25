// SPDX-FileCopyrightText: 2026 Epic Games, Inc.
// SPDX-License-Identifier: MIT

import { LoreFileAction, LoreNodeType } from "@lore-vcs/sdk/types/enums";
import { createSelector } from "@reduxjs/toolkit";
import { createIsPathExcluded } from "@renderer/utils/createIsPathExcluded";
import { filterMapNodes } from "@renderer/utils/filterMapNodes";
import { compareEntryNames } from "@shared/fs";

import { lastLoadedRepositoryFileTreeSelector } from "./lastLoadedRepositoryFileTreeSelector";
import {
  lastLoadedRepositoryStatusFilesSelector,
  lastLoadedRepositoryRepositoryPathSelector,
  lastLoadedRepositoryIgnoredPathsSelector,
  lastLoadedRepositoryHasActiveViewSelector,
} from "./lastLoadedRepositorySelector";
import { selectLastLoadedRepositoryStatusFileIndexes } from "./lastLoadedRepositoryStatusFileIndexesSelector";

import type { RootState } from "../store";
import type { FsNode } from "@shared/fs";

// Derived from statusFiles rather than the built changes tree so it stays
// cheap. Two accepted divergences from the tree-based version: it can be true
// momentarily before the fs tree loads (consumers only gate button
// visibility), and a deleted root-level file — absent from the tree — now
// counts as a modification, which is the more correct answer.
export const hasModifiedFilesSelector = createSelector(
  [lastLoadedRepositoryStatusFilesSelector],
  (statusFiles) => !!statusFiles && statusFiles.length > 0
);

// For bulk imports the status snapshot already contains every changed path.
// Listing each parent would also load all its unchanged siblings into Workspace.
// Keep disk-backed handling for sparse views, conflict sides and special nodes.
export const selectStatusTree = createSelector(
  [
    lastLoadedRepositoryStatusFilesSelector,
    lastLoadedRepositoryRepositoryPathSelector,
    selectLastLoadedRepositoryStatusFileIndexes,
    lastLoadedRepositoryIgnoredPathsSelector,
    lastLoadedRepositoryHasActiveViewSelector,
  ],
  (files, root, index, ignored, hasView): FsNode[] | null => {
    if (!files || files.length < 2000 || !root || !index || hasView)
      return null;
    const dirs: Record<string, FsNode> = Object.create(null);
    const tree: FsNode[] = [];
    const excluded = createIsPathExcluded(ignored);
    const prefix = root.replace(/[\\/]$/, "") + "/";
    const children = (path: string): FsNode[] => {
      if (!path) return tree;
      if (dirs[path]) return dirs[path].children!;
      const slash = path.lastIndexOf("/");
      const parent = children(path.slice(0, Math.max(slash, 0)));
      const node: FsNode = {
        type: "directory",
        name: path.slice(slash + 1),
        relativePath: path,
        fullPath: prefix + path,
        isFetched: true,
        children: [],
        isStaged:
          index.directoryStagingMap[path] ?? index.stagedPathsSet.has(path),
        hasStatusChanges: true,
        isIgnored: excluded(path),
      };
      parent.push(node);
      dirs[path] = node;
      return node.children!;
    };
    for (const file of files) {
      const path = file.path;
      if (
        file.flagConflict ||
        (file.action !== LoreFileAction.ADD &&
          file.action !== LoreFileAction.KEEP) ||
        (file.type !== LoreNodeType.FILE &&
          file.type !== LoreNodeType.DIRECTORY) ||
        index.statusByPath[path] !== file ||
        /~(mine|theirs|base)$/.test(path)
      )
        return null;
      if (file.type === LoreNodeType.DIRECTORY) {
        children(path);
        dirs[path].status = file;
        dirs[path].hasStatusChanges = false;
      } else {
        const slash = path.lastIndexOf("/");
        children(path.slice(0, Math.max(slash, 0))).push({
          name: path.slice(slash + 1),
          type: "file",
          relativePath: path,
          fullPath: prefix + path,
          status: file,
          isStaged: index.stagedPathsSet.has(path),
          isIgnored: excluded(path),
        });
      }
    }
    const order = (a: FsNode, b: FsNode) =>
      a.type === b.type
        ? compareEntryNames(a.name, b.name)
        : a.type === "directory"
          ? -1
          : 1;
    for (const dir of Object.values(dirs)) dir.children!.sort(order);
    return tree.sort(order);
  }
);

const selectListedTree = createSelector(
  [(state: RootState) => lastLoadedRepositoryFileTreeSelector(state, true)],
  (tree) => {
    const filterNode = (node: FsNode): FsNode | null => {
      if (node.type === "directory") {
        // Recursively filter children first
        const filteredChildren = node.children
          ? filterMapNodes(node.children, filterNode)
          : [];

        // Filter out directories with no children, unless the directory itself has a status (e.g. a newly added empty folder)
        if (filteredChildren.length === 0 && !node.status) {
          return null;
        }

        return {
          ...node,
          children: filteredChildren,
        };
      }

      return node;
    };

    return filterMapNodes(tree, filterNode);
  }
);

export const lastLoadedRepositoryChangesFileTreeSelector = (state: RootState) =>
  selectStatusTree(state) ?? selectListedTree(state);
