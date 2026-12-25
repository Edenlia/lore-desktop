// SPDX-FileCopyrightText: 2026 Epic Games, Inc.
// SPDX-License-Identifier: MIT

import { LoreFileAction } from "@lore-vcs/sdk/types/enums";
import { buildFileBrowserUrl } from "@renderer/utils/urlHelpers";
import { describe, expect, it } from "vitest";

import { lastLoadedRepositoryFileTreeSelectedFileSelector } from "./lastLoadedRepositoryFileTreeSelectedFileSelector";

import type { RootState } from "../store";

const REPO_ID = "repo-1";
const REPO_HASH = "hash-1";
const REVISION = "rev-1";

// Main answers a file it cannot read (deleted, unreadable) with this shape.
const MISSING_ON_DISK = { content: "", byteLength: 0, isBinary: false };

const HEADER = "--- a/file\n+++ /dev/null\n";
const binaryPatch = `${HEADER}@@ -1,2 +0,0 @@\n-\0\0\0\u0018ftypmp42\n-\0\0\u0001moov\n`;
const textPatch = `${HEADER}@@ -1,2 +0,0 @@\n-hello\n-world\n`;

function buildState({
  path,
  file,
  patch = "",
  action = LoreFileAction.DELETE,
  flagConflict = false,
}: {
  path: string;
  file: {
    content: ArrayBuffer | string;
    byteLength: number;
    isBinary: boolean;
  };
  patch?: string;
  action?: LoreFileAction;
  flagConflict?: boolean;
}): RootState {
  return {
    repositories: {
      lastLoadedRepositoryHash: REPO_HASH,
      list: {
        [REPO_HASH]: {
          id: REPO_ID,
          statusRevision: { revisionLocal: REVISION },
          statusFiles: [{ path, action, flagConflict }],
        },
      },
    },
    router: {
      location: { pathname: buildFileBrowserUrl(REPO_ID, "main", path) },
    },
    filesTree: {
      files: {
        [REVISION]: {
          [`/${path}`]: {
            file,
            fileDiffData: patch ? { path, patch, action } : null,
            isLoading: false,
          },
        },
      },
    },
  } as unknown as RootState;
}

const select = (state: RootState) =>
  lastLoadedRepositoryFileTreeSelectedFileSelector(state);

describe("lastLoadedRepositoryFileTreeSelectedFileSelector isBinary", () => {
  it("keeps main's binary verdict for a file read from disk", () => {
    const file = select(
      buildState({
        path: "clip.mp4",
        file: { content: new ArrayBuffer(0), byteLength: 2048, isBinary: true },
        action: LoreFileAction.KEEP,
      })
    );

    expect(file?.isBinary).toBe(true);
    expect(file?.rows).toEqual([]);
  });

  it("treats a missing-on-disk file whose patch carries NUL bytes as binary", () => {
    const file = select(
      buildState({
        path: "clip.mp4",
        file: MISSING_ON_DISK,
        patch: binaryPatch,
      })
    );

    expect(file?.isBinary).toBe(true);
    expect(file?.parsedDiff).toBeNull();
  });

  it("treats binary patch content as binary whatever the extension", () => {
    const file = select(
      buildState({
        path: "payload.dat",
        file: MISSING_ON_DISK,
        patch: binaryPatch,
      })
    );

    expect(file?.isBinary).toBe(true);
  });

  it("keeps a deleted text file as text so its removed lines render", () => {
    const file = select(
      buildState({ path: "notes.txt", file: MISSING_ON_DISK, patch: textPatch })
    );

    expect(file?.isBinary).toBe(false);
    expect(file?.rows.filter((r) => r.kind === "deleted")).toHaveLength(2);
  });

  it("does not reclassify a conflict, which the conflict view owns", () => {
    const file = select(
      buildState({
        path: "clip.mp4",
        file: MISSING_ON_DISK,
        patch: binaryPatch,
        flagConflict: true,
      })
    );

    expect(file?.isBinary).toBe(false);
  });

  it("keeps a text file that main read as text", () => {
    const content = new TextEncoder().encode("hello\nworld\n").buffer;
    const file = select(
      buildState({
        path: "notes.txt",
        file: { content, byteLength: content.byteLength, isBinary: false },
        action: LoreFileAction.KEEP,
      })
    );

    expect(file?.isBinary).toBe(false);
    expect(file?.rowsCount).toBeGreaterThan(0);
  });
});

describe("lastLoadedRepositoryFileTreeSelectedFileSelector same-named folder", () => {
  it("shows a file that replaced a same-named folder as added", () => {
    const content = new TextEncoder().encode("hello\nworld\n").buffer;
    const state = buildState({
      path: "text.txt",
      file: { content, byteLength: content.byteLength, isBinary: false },
      action: LoreFileAction.ADD,
    });
    const repository = state.repositories.list[REPO_HASH];
    const statusFiles = [
      { path: "text.txt", action: LoreFileAction.DELETE, flagConflict: false },
      ...repository.statusFiles,
    ] as typeof repository.statusFiles;
    const file = select({
      ...state,
      repositories: {
        ...state.repositories,
        list: { [REPO_HASH]: { ...repository, statusFiles } },
      },
    } as RootState);

    expect(file?.rows.length).toBeGreaterThan(0);
    expect(file?.rows.every((r) => r.kind === "line" && r.isInsert)).toBe(true);
  });
});

it("shows no placeholder text while loading, but accepts an actual empty file", () => {
  const file = { content: new ArrayBuffer(0), byteLength: 0, isBinary: false };
  const pending = buildState({
    path: "data.json",
    file,
    action: LoreFileAction.ADD,
  });
  pending.filesTree.files[REVISION]["/data.json"].isLoading = true;
  expect(select(pending)?.content).toBeNull();
  expect(select(buildState({ path: "data.json", file }))?.content).toBe(
    file.content
  );
});
