// SPDX-FileCopyrightText: 2026 Epic Games, Inc.
// SPDX-License-Identifier: MIT

// Builds a matcher over a set of excluded paths (ignored or out-of-view). A
// path is excluded when it or any ancestor is in the set — the SDK emits a
// single dir (e.g. "node_modules") and expects the client to inherit down.
export const createIsPathExcluded = (
  excludedPaths: readonly string[]
): ((relativePath: string) => boolean) => {
  if (!excludedPaths.length) return () => false;
  // Null-prototype: relative paths are user-controlled.
  const excludedSet: Record<string, true> = Object.create(null);
  for (const path of excludedPaths) excludedSet[path] = true;

  return (relativePath: string): boolean => {
    if (excludedSet[relativePath]) return true;
    let idx = relativePath.lastIndexOf("/");
    while (idx > 0) {
      const ancestor = relativePath.slice(0, idx);
      if (excludedSet[ancestor]) return true;
      idx = ancestor.lastIndexOf("/");
    }
    return false;
  };
};
