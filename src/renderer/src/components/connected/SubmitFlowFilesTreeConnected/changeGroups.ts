// SPDX-FileCopyrightText: 2026 Edenlia
// SPDX-License-Identifier: MIT

import type { FilesTreeRow } from "../../FilesTree/flattenFilesTree";
import type { FsNode } from "@shared/fs";

export interface ChangeGroup {
  nodes: FsNode[];
  paths: Set<string>;
}

export function groupChanges(
  tree: FsNode[],
  staged: ReadonlySet<string>,
  flat: boolean
) {
  const changes: ChangeGroup = { nodes: [], paths: new Set() };
  const pending: ChangeGroup = { nodes: [], paths: new Set() };

  // Keep ancestors for both sides of a split folder. Only a folder with
  // its own status is an entry in its own right, including empty folders.
  function visit(nodes: FsNode[], upper: FsNode[], lower: FsNode[]) {
    for (const node of nodes) {
      const path = node.relativePath;
      const own = !!node.status || node.type !== "directory";
      const isStaged = staged.has(path);
      const group = isStaged ? pending : changes;
      if (own) {
        group.paths.add(path);
        if (flat) group.nodes.push(node);
      }
      if (flat) {
        if (node.children?.length) visit(node.children, upper, lower);
        continue;
      }
      if (!node.children?.length) {
        if (own) (isStaged ? lower : upper).push(node);
        continue;
      }
      const above: FsNode[] = [],
        below: FsNode[] = [];
      visit(node.children, above, below);
      if (above.length || (own && !isStaged))
        upper.push({
          ...node,
          children: above,
          status: isStaged ? undefined : node.status,
        });
      if (below.length || (own && isStaged))
        lower.push({
          ...node,
          children: below,
          status: isStaged ? node.status : undefined,
        });
    }
  }
  visit(tree, changes.nodes, pending.nodes);
  return { changes, pending };
}

export interface Selection {
  paths: Set<string>;
  anchor: string | null;
}

export function groupPaths(node: FsNode, group: ChangeGroup, flat: boolean) {
  const paths = new Set<string>();
  function collect(current: FsNode) {
    if (group.paths.has(current.relativePath)) paths.add(current.relativePath);
    if (!flat) current.children?.forEach(collect);
  }
  collect(node);
  return paths;
}

export function pickChange(
  previous: Selection,
  node: FsNode,
  group: ChangeGroup,
  flat: boolean,
  rows: readonly FilesTreeRow[],
  modifiers: { ctrlKey: boolean; metaKey: boolean; shiftKey: boolean }
): Selection {
  const add = modifiers.ctrlKey || modifiers.metaKey;
  const path = node.relativePath;
  const paths = add ? new Set(previous.paths) : new Set<string>();
  if (modifiers.shiftKey && previous.anchor !== null) {
    const index = (p: string) =>
      rows.findIndex(
        (row) => row.kind === "node" && row.node.relativePath === p
      );
    const start = index(previous.anchor);
    const end = index(path);
    if (start >= 0 && end >= 0) {
      // Ranges follow the visible order, including virtual rows offscreen.
      // Crossing a collapsed folder must never silently include its children.
      for (let i = Math.min(start, end); i <= Math.max(start, end); i++) {
        const row = rows[i];
        if (row.kind === "node" && group.paths.has(row.node.relativePath))
          paths.add(row.node.relativePath);
      }
      return { paths, anchor: previous.anchor };
    }
  }
  const batch = groupPaths(node, group, flat);
  const remove = add && Array.from(batch).every((key) => paths.has(key));
  for (const key of batch) {
    if (remove) paths.delete(key);
    else paths.add(key);
  }
  return { paths, anchor: path };
}
