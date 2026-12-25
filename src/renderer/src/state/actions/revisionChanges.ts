// SPDX-FileCopyrightText: 2026 Edenlia
// SPDX-License-Identifier: MIT

import {
  LoreEventTag,
  LoreFileAction,
  LoreNodeType,
} from "@lore-vcs/sdk/types/enums";
import { awaitLoreInvoke } from "@renderer/utils/awaitLoreInvoke";
import { inspectText } from "@renderer/utils/textFormat";
import { diffLines } from "diff";
import { ulid } from "ulid";

import {
  readRevisionFile,
  readRevisionBytes,
} from "./loreRepositoryViewReadNamedFile";
import { withRevisionTree } from "./withLoreViewsFolder";

import type { WithLoreViewsFolderRequest } from "./withLoreViewsFolder";
import type { LoreRevisionDiffArgs } from "@lore-vcs/sdk/types/args";
import type {
  LoreFileDiffEventData,
  LoreRevisionDiffFileEventData,
  LoreRevisionTreeChildEventData,
} from "@lore-vcs/sdk/types/events";

export interface RevisionComparison extends WithLoreViewsFolderRequest {
  parent: string;
}
export interface ChangedFile {
  path: string;
  fromPath?: string;
  action: LoreFileAction;
  initial?: LoreRevisionTreeChildEventData;
}

async function compare(
  { repositoryPath, parent, revision }: RevisionComparison,
  signal: AbortSignal,
  file?: ChangedFile
) {
  const files: ChangedFile[] = [];
  let patch = "";
  await awaitLoreInvoke<LoreRevisionDiffArgs>({
    signal,
    resolveOnComplete: true,
    args: {
      commandId: ulid(),
      repositoryPath,
      loreLibCall: "revisionDiff",
      loreLibArgs: {
        revisionSource: parent,
        revisionTarget: revision,
        // Filtering by the destination alone turns a move into an addition.
        ...(file
          ? {
              paths: file.fromPath ? [file.fromPath, file.path] : [file.path],
              fileDiff: true,
              contextLines: 3,
            }
          : {}),
      },
    },
    onEvent(event) {
      if (event.tag === LoreEventTag.REVISION_DIFF_FILE) {
        const { oldIsFile, newIsFile, path, fromPath, action } =
          event.data as LoreRevisionDiffFileEventData;
        if (oldIsFile || newIsFile) files.push({ path, fromPath, action });
      } else if (event.tag === LoreEventTag.FILE_DIFF) {
        const data = event.data as LoreFileDiffEventData;
        if (data.path === file?.path) patch = data.patch;
      }
    },
  });
  return { files, patch };
}

export async function listRevisionChanges(
  request: RevisionComparison,
  signal: AbortSignal
) {
  if (request.parent && !/^0+$/.test(request.parent))
    return (await compare(request, signal)).files;
  // The zero parent isn't a resolvable revision. Every file in the first tree is new.
  return withRevisionTree(request, async ({ listChildren }) => {
    const files: ChangedFile[] = [];
    const pending = [{ nodeId: 0, prefix: "" }];
    while (pending.length) {
      signal.throwIfAborted();
      const dir = pending.pop()!;
      for (const child of await listChildren(dir.nodeId)) {
        const path = dir.prefix + child.name;
        if (child.kind === LoreNodeType.DIRECTORY)
          pending.push({ nodeId: child.nodeId, prefix: path + "/" });
        else if (child.kind === LoreNodeType.FILE)
          files.push({ path, action: LoreFileAction.ADD, initial: child });
      }
    }
    return files;
  });
}

export async function loadRevisionPatch(
  request: RevisionComparison,
  file: ChangedFile,
  signal: AbortSignal
) {
  const { initial, path } = file;
  if (!initial) return (await compare(request, signal, file)).patch;
  const maxBytes = 1024 * 1024;
  if (!initial.size || initial.size > maxBytes) return "";
  return withRevisionTree(request, async ({ storeHandleId }) => {
    signal.throwIfAborted();
    const content = await readRevisionFile({
      ...request,
      storeHandleId,
      fileName: path,
      address: initial.address,
      maxBytes,
    });
    if (!content || content.includes("\0")) return "";
    const lines = content.replace(/\r?\n$/, "").split(/\r?\n/);
    return [
      "--- /dev/null",
      "+++ " + path,
      "@@ -0,0 +1," + lines.length + " @@",
      "+" + lines.join("\n+"),
      ...(content.endsWith("\n") ? [] : ["\\ No newline at end of file"]),
    ].join("\n");
  });
}

export async function readSide(
  request: WithLoreViewsFolderRequest,
  path: string,
  signal: AbortSignal
) {
  return withRevisionTree(request, async ({ storeHandleId, listChildren }) => {
    let parent = 0;
    const parts = path.split("/").filter(Boolean);
    for (const [index, part] of parts.entries()) {
      signal.throwIfAborted();
      const entry = (await listChildren(parent)).find(
        (child) => child.name === part
      );
      if (!entry) return null;
      if (index < parts.length - 1) {
        if (entry.kind !== LoreNodeType.DIRECTORY) return null;
        parent = entry.nodeId;
        continue;
      }
      const maxBytes = 1024 * 1024;
      if (entry.kind !== LoreNodeType.FILE || entry.size > maxBytes)
        return null;
      if (!entry.size) return inspectText(new ArrayBuffer(0));
      signal.throwIfAborted();
      const bytes = await readRevisionBytes({
        ...request,
        storeHandleId,
        fileName: path,
        address: entry.address,
        maxBytes,
      });
      const snapshot = inspectText(bytes);
      return snapshot.text.includes("\0") ? null : snapshot;
    }
    return null;
  });
}

export async function revisionSides(
  request: RevisionComparison,
  file: ChangedFile,
  signal: AbortSignal
) {
  const before =
    file.action === LoreFileAction.ADD
      ? { text: "", format: "—" }
      : await readSide(
          { ...request, revision: request.parent },
          file.fromPath || file.path,
          signal
        );
  if (before == null) return null;
  const after =
    file.action === LoreFileAction.DELETE
      ? { text: "", format: "—" }
      : await readSide(request, file.path, signal);
  if (after == null) return null;
  signal.throwIfAborted();
  const lines = compareText(before.text, after.text);
  return lines ? { lines, base: before.format, target: after.format } : null;
}

export function compareText(before: string, after: string) {
  const normalize = (text: string) => text.replace(/\r\n?/g, "\n");
  const changes = diffLines(normalize(before), normalize(after), {
    timeout: 150,
    maxEditLength: 3000,
  });
  if (!changes) return null;
  return changes.flatMap((change) => {
    const prefix = change.added ? "+" : change.removed ? "-" : " ";
    const lines = change.value.replace(/\r?\n$/, "").split(/\r?\n/);
    if (!change.value.endsWith("\n")) lines[lines.length - 1] += " ⏎∅";
    return lines.map((line) => prefix + line);
  });
}
