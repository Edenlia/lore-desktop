// SPDX-FileCopyrightText: 2026 Epic Games, Inc.
// SPDX-FileCopyrightText: 2026 Edenlia
// SPDX-License-Identifier: MIT

// Shared open/load/list/close boilerplate for loreRepositoryViewListFiles.ts
// and loreRepositoryViewReadNamedFile.ts — both resolve the top-level
// `LoreViews/` folder at a pinned revision before doing their own thing with
// its children, so that part lives here once instead of twice.

import { LoreEventTag, LoreNodeType } from "@lore-vcs/sdk/types/enums";
import { awaitLoreInvoke } from "@renderer/utils/awaitLoreInvoke";
import { ulid } from "ulid";

import type { RepositoryRevisionPin } from "./loreRevisionTreeListChildren";
import type {
  LoreRevisionTreeCloseArgs,
  LoreRevisionTreeListChildrenArgs,
  LoreRevisionTreeLoadArgs,
  LoreStorageCloseArgs,
  LoreStorageOpenArgs,
} from "@lore-vcs/sdk/types/args";
import type {
  LoreRevisionTreeChildEventData,
  LoreRevisionTreeLoadedEventData,
  LoreStorageOpenedEventData,
} from "@lore-vcs/sdk/types/events";

export const VIEWS_FOLDER_NAME = "LoreViews";

export interface LoreViewsFolderContext {
  storeHandleId: number;
  // undefined when the repository has no LoreViews folder at all — not an
  // error, callers decide what that means for them.
  viewsFolder: LoreRevisionTreeChildEventData | undefined;
  listChildren: (
    parentNodeId: number
  ) => Promise<LoreRevisionTreeChildEventData[]>;
}

export interface WithLoreViewsFolderRequest extends RepositoryRevisionPin {
  repositoryPath: string;
  // A view-filtered clone may never have fetched LoreViews' bodies; binding
  // the store to its remote lets storageGet fetch them instead of failing
  // with "Address not found". Omit for local-only repositories.
  remoteUrl?: string;
}

// Opens + closes a store/tree handle per call, same trade-off as
// loreRevisionTreeListChildren — this is a small, infrequent lookup, not a
// hot path worth holding a handle open for.
export async function withLoreViewsFolder<T>(
  request: WithLoreViewsFolderRequest,
  fn: (ctx: LoreViewsFolderContext) => Promise<T>
): Promise<T> {
  return withRevisionTree(request, async ({ storeHandleId, listChildren }) => {
    const rootChildren = await listChildren(0);
    const viewsFolder = rootChildren.find(
      (child) =>
        child.kind === LoreNodeType.DIRECTORY &&
        String(child.name) === VIEWS_FOLDER_NAME
    );

    return await fn({ storeHandleId, viewsFolder, listChildren });
  });
}
export async function withRevisionTree<T>(
  {
    repositoryPath,
    repository,
    revision,
    remoteUrl,
  }: WithLoreViewsFolderRequest,
  fn: (ctx: Omit<LoreViewsFolderContext, "viewsFolder">) => Promise<T>
): Promise<T> {
  let storeHandleId: number | undefined;
  let treeHandleId: number | undefined;

  const listChildren = async (
    parentNodeId: number
  ): Promise<LoreRevisionTreeChildEventData[]> => {
    const children: LoreRevisionTreeChildEventData[] = [];
    await awaitLoreInvoke<LoreRevisionTreeListChildrenArgs>({
      resolveOnComplete: true,
      args: {
        commandId: ulid(),
        loreLibCall: "revisionTreeListChildren",
        repositoryPath,
        loreLibArgs: {
          handle: { handleId: treeHandleId as number },
          parentNodeId,
        },
      },
      onEvent: (event) => {
        if (event.tag === LoreEventTag.REVISION_TREE_CHILD) {
          children.push(event.data as LoreRevisionTreeChildEventData);
        }
      },
      errorFallback: "Failed to list the revision tree's children",
    });
    return children;
  };

  try {
    await awaitLoreInvoke<LoreStorageOpenArgs>({
      resolveOnComplete: true,
      args: {
        commandId: ulid(),
        loreLibCall: "storageOpen",
        repositoryPath,
        loreLibArgs: {
          repositoryPath,
          ...(remoteUrl
            ? { hasRemoteConfig: true, remoteConfig: { remoteUrl } }
            : {}),
        },
      },
      onEvent: (event) => {
        if (event.tag === LoreEventTag.STORAGE_OPENED) {
          storeHandleId = (event.data as LoreStorageOpenedEventData).handleId;
        }
      },
      errorFallback: "Failed to open the repository's store",
    });
    if (storeHandleId === undefined) {
      throw new Error("storageOpen did not report a handle");
    }

    await awaitLoreInvoke<LoreRevisionTreeLoadArgs>({
      resolveOnComplete: true,
      args: {
        commandId: ulid(),
        loreLibCall: "revisionTreeLoad",
        repositoryPath,
        loreLibArgs: {
          store: { handleId: storeHandleId },
          repository,
          revisionHash: revision,
        },
      },
      onEvent: (event) => {
        if (event.tag === LoreEventTag.REVISION_TREE_LOADED) {
          treeHandleId = (event.data as LoreRevisionTreeLoadedEventData)
            .handleId;
        }
      },
      errorFallback: "Failed to load the repository's revision tree",
    });
    if (treeHandleId === undefined) {
      throw new Error("revisionTreeLoad did not report a handle");
    }

    return await fn({ storeHandleId, listChildren });
  } finally {
    // Best-effort: a close failure must not shadow a real error above — a
    // leaked handle is reaped by the SDK's own cleanup.
    if (treeHandleId !== undefined) {
      await awaitLoreInvoke<LoreRevisionTreeCloseArgs>({
        args: {
          commandId: ulid(),
          loreLibCall: "revisionTreeClose",
          repositoryPath,
          loreLibArgs: { handle: { handleId: treeHandleId } },
        },
      }).catch(() => {});
    }
    if (storeHandleId !== undefined) {
      await awaitLoreInvoke<LoreStorageCloseArgs>({
        args: {
          commandId: ulid(),
          loreLibCall: "storageClose",
          repositoryPath,
          loreLibArgs: { handle: { handleId: storeHandleId } },
        },
      }).catch(() => {});
    }
  }
}
