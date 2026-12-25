// SPDX-FileCopyrightText: 2026 Epic Games, Inc.
// SPDX-License-Identifier: MIT

import { LoreFileAction, LoreNodeType } from "@lore-vcs/sdk/types/enums";
import { hashRepositoryPath } from "@renderer/utils/hashRepositoryPath";
import { describe, expect, it } from "vitest";

import {
  hasModifiedFilesSelector,
  selectStatusTree,
} from "../lastLoadedRepositoryChangesFileTreeSelector";

import type { LoreRepositoryStatusFileEventData } from "@lore-vcs/sdk/types/events";
import type { RootState } from "@renderer/state/store";

const REPO_PATH = "/repos/has-modified";
const REPO_KEY = hashRepositoryPath(REPO_PATH);

const buildState = (
  statusFiles: Partial<LoreRepositoryStatusFileEventData>[]
): RootState =>
  ({
    submitFlow: { conflictResolutions: {}, optimisticStaging: {} },
    repositories: {
      lastLoadedRepositoryHash: REPO_KEY,
      list: {
        [REPO_KEY]: {
          id: "repo-1",
          repositoryPath: REPO_PATH,
          statusFiles,
          statusRevision: { revisionLocal: "rev-1" },
        },
      },
    },
  }) as unknown as RootState;

describe("hasModifiedFilesSelector", () => {
  it("returns false when status reports no changes", () => {
    expect(hasModifiedFilesSelector(buildState([]))).toBe(false);
  });

  it("returns true when status reports a change", () => {
    expect(hasModifiedFilesSelector(buildState([{ path: "src/a.ts" }]))).toBe(
      true
    );
  });

  // Semantic change vs the old tree-based selector: a deleted root-level file
  // never materializes in the changes tree, so the old selector answered
  // false. Status still reports it, and it is a real pending change.
  it("returns true for a deleted root-level file", () => {
    expect(
      hasModifiedFilesSelector(
        buildState([{ path: "root.ts", action: 3 } as never])
      )
    ).toBe(true);
  });
});

describe("selectStatusTree", () => {
  const files = Array.from({ length: 2000 }, (_, i) => ({
    path: "Art/animations/clip-" + i + ".json",
    type: LoreNodeType.FILE,
    action: LoreFileAction.ADD,
    flagStaged: true,
  }));
  it("builds and reuses a large import without listings, preserving staged and empty folders", () => {
    const state = buildState([
      ...files,
      {
        path: "Empty",
        type: LoreNodeType.DIRECTORY,
        action: LoreFileAction.ADD,
      },
    ]);
    const tree = selectStatusTree(state)!;
    expect(tree.map((node) => node.name)).toEqual(["Art", "Empty"]);
    const folder = tree[0].children![0];
    expect(folder.isStaged).toBe(true);
    expect(folder.children).toHaveLength(files.length);
    expect(folder.children![0]).toMatchObject({
      name: "clip-0.json",
      isStaged: true,
      fullPath: REPO_PATH + "/" + files[0].path,
    });
    expect(tree[1]).toMatchObject({
      children: [],
      status: { action: LoreFileAction.ADD },
    });
    expect(selectStatusTree({ ...state })).toBe(tree);
  });
  it("uses the listing path for conflicts, replacements, sparse views and small sets", () => {
    expect(selectStatusTree(buildState(files.slice(0, 1)))).toBeNull();
    expect(
      selectStatusTree(
        buildState([...files, { ...files[0], flagConflict: true }])
      )
    ).toBeNull();
    expect(
      selectStatusTree(
        buildState([...files, { ...files[0], action: LoreFileAction.DELETE }])
      )
    ).toBeNull();
    const view = buildState(files);
    view.repositories.list[REPO_KEY].outOfViewPaths = ["private"];
    expect(selectStatusTree(view)).toBeNull();
  });
});
