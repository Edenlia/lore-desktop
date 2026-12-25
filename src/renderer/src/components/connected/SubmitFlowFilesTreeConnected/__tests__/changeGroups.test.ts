// SPDX-FileCopyrightText: 2026 Edenlia
// SPDX-License-Identifier: MIT

import { LoreFileAction, LoreNodeType } from "@lore-vcs/sdk/types/enums";
import { expect, it } from "vitest";

import { flattenFilesTree } from "../../../FilesTree/flattenFilesTree";
import { groupChanges, groupPaths, pickChange } from "../changeGroups";

import type { FsNode } from "@shared/fs";

const file = (path: string): FsNode => ({
  type: "file",
  name: path.split("/").at(-1)!,
  relativePath: path,
  fullPath: "/repo/" + path,
  status: {
    path,
    action: LoreFileAction.ADD,
    type: LoreNodeType.FILE,
  } as FsNode["status"],
});
const folder = (name: string, children: FsNode[]): FsNode => ({
  name,
  relativePath: name,
  fullPath: "/repo/" + name,
  type: "directory",
  children,
  isFetched: true,
});
const a = file("Art/a.json"),
  b = file("Art/b.json"),
  c = file("Code/a.json");
const tree = [folder("Art", [a, b]), folder("Code", [c])];
const plain = { ctrlKey: false, metaKey: false, shiftKey: false };
it("keeps partial directories on both sides and treats repeated names by path", () => {
  const { changes, pending } = groupChanges(
    tree,
    new Set([b.relativePath]),
    false
  );
  expect(groupPaths(changes.nodes[0], changes, false)).toEqual(
    new Set([a.relativePath])
  );
  expect(groupPaths(pending.nodes[0], pending, false)).toEqual(
    new Set([b.relativePath])
  );
  const flat = groupChanges(tree, pending.paths, true);
  expect(flat.changes.nodes).toEqual([a, c]);
  expect(flat.pending.nodes).toEqual([b]);
  expect(tree[0].children).toHaveLength(2);
});
it("uses visible order across folders and keeps control toggles distinct from ranges", () => {
  const { changes } = groupChanges(tree, new Set(), false);
  const rows = flattenFilesTree(changes.nodes, {
    showOutOfView: false,
    isOpen: () => true,
  });
  const first = pickChange(
    { paths: new Set(), anchor: null },
    a,
    changes,
    false,
    rows,
    plain
  );
  const ctrl = { ...plain, ctrlKey: true };
  const paired = pickChange(first, c, changes, false, rows, ctrl);
  expect(Array.from(paired.paths)).toEqual([a.relativePath, c.relativePath]);
  expect(pickChange(paired, c, changes, false, rows, ctrl).paths).toEqual(
    first.paths
  );
  expect(
    pickChange(paired, a, changes, false, rows, { ...plain, shiftKey: true })
      .paths
  ).toEqual(changes.paths);
});
it("does not select hidden files when the range crosses a collapsed directory", () => {
  const above = file("a"),
    below = file("z");
  const { changes } = groupChanges([above, ...tree, below], new Set(), false);
  const rows = flattenFilesTree(changes.nodes, {
    showOutOfView: false,
    isOpen: () => false,
  });
  const picked = pickChange(
    { paths: new Set(["a"]), anchor: "a" },
    below,
    changes,
    false,
    rows,
    { ...plain, shiftKey: true }
  );
  expect(Array.from(picked.paths)).toEqual(["a", "z"]);
});
it("selects offscreen rows across a virtual list and preserves empty directories", () => {
  const empty = folder("Empty", []);
  empty.status = {
    path: "Empty",
    type: LoreNodeType.DIRECTORY,
    action: LoreFileAction.ADD,
  } as FsNode["status"];
  const files = Array.from({ length: 36213 }, (_, i) =>
    file("a/" + i + ".json")
  );
  const { changes, pending } = groupChanges(
    [folder("a", files), empty],
    new Set(["Empty"]),
    true
  );
  expect(pending.nodes).toEqual([empty]);
  const rows = flattenFilesTree(changes.nodes, {
    flat: true,
    isOpen: () => false,
    showOutOfView: false,
  });
  const all = pickChange(
    { paths: new Set(), anchor: files[0].relativePath },
    files.at(-1)!,
    changes,
    true,
    rows,
    { ...plain, shiftKey: true }
  );
  expect(all.paths.size).toBe(files.length);
});
