// SPDX-FileCopyrightText: 2026 Edenlia
// SPDX-License-Identifier: MIT

import { hashRepositoryPath } from "./hashRepositoryPath";

// Per checkout, never sent to Lore. A lock pins staging membership only,
// not file contents or the file's inclusion in a pending commit.
const lockKey = (root: string) => "changes.locks." + hashRepositoryPath(root);

export function readStagingLocks(root: string): Set<string> {
  try {
    const raw: unknown = JSON.parse(
      localStorage.getItem(lockKey(root)) ?? "[]"
    );
    if (Array.isArray(raw))
      return new Set(
        raw.filter((value): value is string => typeof value === "string")
      );
  } catch {
    // Storage can be unavailable in an ephemeral session.
  }
  return new Set();
}

export function writeStagingLocks(root: string, paths: Set<string>) {
  try {
    if (paths.size)
      localStorage.setItem(lockKey(root), JSON.stringify(Array.from(paths)));
    else localStorage.removeItem(lockKey(root));
  } catch {
    // The active pane still holds the locks for this session.
  }
}
