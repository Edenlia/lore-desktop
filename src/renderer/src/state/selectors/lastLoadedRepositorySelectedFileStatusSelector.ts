// SPDX-FileCopyrightText: 2026 Epic Games, Inc.
// SPDX-License-Identifier: MIT

import { LoreFileAction } from "@lore-vcs/sdk/types/enums";
import { createSelector } from "@reduxjs/toolkit";
import { getStatusFilesSummary } from "@renderer/utils/statusFilesSummary";

import { fileTreeSelectedPathSelector } from "./fileTreeSelectedPathSelector";
import { lastLoadedRepositorySelector } from "./lastLoadedRepositorySelector";

export const lastLoadedRepositorySelectedFileStatusSelector = createSelector(
  [lastLoadedRepositorySelector, fileTreeSelectedPathSelector],
  (repository, path) => {
    const target = path.slice(1);
    if (!repository) return undefined;
    const { byPath, duplicatesByPath } = getStatusFilesSummary(
      repository.statusFiles
    );
    const first = byPath[target];
    if (!first || !duplicatesByPath[target]) return first;
    const matches = [first, ...duplicatesByPath[target]];
    // A path can have a conflict entry and an untracked entry; prefer the
    // conflict one so the conflict view + variant loading kick in. A file
    // replaced by a same-named folder (or the reverse) adds a delete at the
    // path; prefer the entry that exists on disk.
    const isOnDisk = (s: (typeof matches)[number]) =>
      s.action !== LoreFileAction.DELETE;
    return (
      matches.find((s) => s.flagConflict && isOnDisk(s)) ??
      matches.find((s) => s.flagConflict) ??
      matches.find(isOnDisk) ??
      matches[0]
    );
  }
);
