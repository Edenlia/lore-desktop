// SPDX-FileCopyrightText: 2026 Epic Games, Inc.
// SPDX-License-Identifier: MIT

import type { LoreRepositoryStatusFileEventData } from "@lore-vcs/sdk/types/events";

// Prefix directory segments with "0" and the filename with "1" so that
// "folder/file.txt" → "0folder/1file.txt" sorts before "1root.txt".
const toSortKey = (filePath: string) =>
  filePath
    .split("/")
    .map((segment, index, segments) =>
      index < segments.length - 1 ? `0${segment}` : `1${segment}`
    )
    .join("/");

const isConflictVariantFile = (path: string) =>
  path.endsWith("~theirs") || path.endsWith("~base") || path.endsWith("~mine");

const treeOrder = new Intl.Collator(undefined, {
  numeric: true,
  sensitivity: "base",
});

// Returns the path of the first status file matching the predicate,
// in tree UI order (directories-first at each level). O(n) single pass.
export const findFirstStatusFilePath = (
  statusFiles: LoreRepositoryStatusFileEventData[],
  predicate: (statusFile: LoreRepositoryStatusFileEventData) => boolean
): string | null => {
  let firstFilePath: string | null = null;
  let firstSortKey = "";

  for (const statusFile of statusFiles) {
    if (isConflictVariantFile(statusFile.path) || !predicate(statusFile))
      continue;

    const candidateSortKey = toSortKey(statusFile.path);
    const candidateIsEarlier =
      !firstFilePath || treeOrder.compare(candidateSortKey, firstSortKey) < 0;

    if (candidateIsEarlier) {
      firstFilePath = statusFile.path;
      firstSortKey = candidateSortKey;
    }
  }

  return firstFilePath;
};
