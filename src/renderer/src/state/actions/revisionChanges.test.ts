// SPDX-FileCopyrightText: 2026 Edenlia
// SPDX-License-Identifier: MIT

import {
  LoreEventTag,
  LoreFileAction,
  LoreNodeType,
} from "@lore-vcs/sdk/types/enums";
import { expect, it, vi } from "vitest";

import {
  listRevisionChanges,
  loadRevisionPatch,
  revisionSides,
} from "./revisionChanges";

import type { AwaitLoreInvokeOptions } from "@renderer/utils/awaitLoreInvoke";

const invoke = vi.fn();
vi.mock("@renderer/utils/awaitLoreInvoke", () => ({
  awaitLoreInvoke: (options: AwaitLoreInvokeOptions<unknown>) =>
    invoke(options),
}));
const request = {
  repository: "repo",
  repositoryPath: "/repo",
  parent: "parent",
  revision: "child",
};
const signal = new AbortController().signal;

it("lists only files and asks for a patch with both endpoints of a move", async () => {
  const file = { path: "new", fromPath: "old", action: LoreFileAction.MOVE };
  invoke.mockImplementation(({ args, onEvent }) => {
    expect(args.loreLibArgs).toMatchObject({
      revisionSource: "parent",
      revisionTarget: "child",
    });
    onEvent({ tag: LoreEventTag.REVISION_DIFF_FILE, data: { path: "dir" } });
    onEvent({
      tag: LoreEventTag.REVISION_DIFF_FILE,
      data: { ...file, newIsFile: true },
    });
    if (args.loreLibArgs.fileDiff) {
      expect(args.loreLibArgs.paths).toEqual(["old", "new"]);
      onEvent({
        tag: LoreEventTag.FILE_DIFF,
        data: { path: "new", patch: "move from old" },
      });
    }
  });
  expect(await listRevisionChanges(request, signal)).toEqual([file]);
  expect(await loadRevisionPatch(request, file, signal)).toBe("move from old");
});

it("walks nested files for a root revision without diffing against the zero hash", async () => {
  let content = "a";
  invoke.mockImplementation(({ args, onEvent }) => {
    switch (args.loreLibCall) {
      case "storageOpen":
        onEvent({ tag: LoreEventTag.STORAGE_OPENED, data: { handleId: 1 } });
        break;
      case "revisionTreeLoad":
        onEvent({
          tag: LoreEventTag.REVISION_TREE_LOADED,
          data: { handleId: 2 },
        });
        break;
      case "revisionTreeListChildren":
        onEvent({
          tag: LoreEventTag.REVISION_TREE_CHILD,
          data: args.loreLibArgs.parentNodeId
            ? { name: "ship.ts", kind: LoreNodeType.FILE, size: content.length }
            : { name: "src", kind: LoreNodeType.DIRECTORY, nodeId: 4 },
        });
        break;
      case "storageGet":
        onEvent({
          tag: LoreEventTag.STORAGE_GET_DATA,
          data: { offset: 0, bytes: new TextEncoder().encode(content) },
        });
        break;
      case "revisionDiff":
        throw Error("unexpected diff");
    }
    return Promise.resolve();
  });
  const root = { ...request, parent: "0".repeat(64) };
  const files = await listRevisionChanges(root, signal);
  expect(files).toMatchObject([
    { path: "src/ship.ts", action: LoreFileAction.ADD },
  ]);
  expect(await revisionSides(root, files[0], signal)).toMatchObject({
    lines: ["+a ⏎∅"],
    base: "—",
    target: expect.stringContaining("No BOM"),
  });
  const patch = await loadRevisionPatch(root, files[0], signal);
  expect(patch).toMatch(/\+a\n\\ No newline at end of file$/);

  content = "a\n";
  const [terminated] = await listRevisionChanges(root, signal);
  expect(await loadRevisionPatch(root, terminated, signal)).toMatch(/\+a$/);
});
