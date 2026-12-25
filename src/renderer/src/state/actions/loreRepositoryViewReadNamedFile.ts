// SPDX-FileCopyrightText: 2026 Epic Games, Inc.
// SPDX-FileCopyrightText: 2026 Edenlia
// SPDX-License-Identifier: MIT

// Fetches a named view file's content from LoreViews/ at the pinned
// revision, re-walking the path loreRepositoryViewListFiles uses rather
// than caching node addresses — runs once per pick, not worth the state.
//
// Unlike the listing calls (verified in ref 25247), storageGet's shape
// here is an unverified assumption: `partition` is inferred to be the
// repository id, matching every other call that takes one. If wrong, it
// surfaces as an ordinary "failed to read" error, not a crash.

import {
  LoreErrorCode,
  LoreEventTag,
  LoreNodeType,
} from "@lore-vcs/sdk/types/enums";
import { createAsyncThunk } from "@reduxjs/toolkit";
import { awaitLoreInvoke } from "@renderer/utils/awaitLoreInvoke";
import { decodeWithBom } from "@renderer/utils/decodeWithBom";
import {
  MAX_VIEW_FILE_BYTES,
  MAX_VIEW_RULES,
  splitViewFileContent,
} from "@shared/viewFileRules";
import { ulid } from "ulid";

import { VIEWS_FOLDER_NAME, withLoreViewsFolder } from "./withLoreViewsFolder";

import type { WithLoreViewsFolderRequest } from "./withLoreViewsFolder";
import type { LoreStorageGetArgs } from "@lore-vcs/sdk/types/args";
import type {
  LoreRevisionTreeChildEventData,
  LoreStorageGetDataEventData,
  LoreStorageGetItemCompleteEventData,
} from "@lore-vcs/sdk/types/events";

export interface RepositoryViewReadNamedFileRequest extends WithLoreViewsFolderRequest {
  fileName: string;
}

export const loreRepositoryViewReadNamedFile = createAsyncThunk<
  string,
  RepositoryViewReadNamedFileRequest
>(
  "lore/repositoryViewReadNamedFile",
  async ({ repositoryPath, repository, revision, remoteUrl, fileName }) =>
    withLoreViewsFolder(
      { repositoryPath, repository, revision, remoteUrl },
      async ({ storeHandleId, viewsFolder, listChildren }) => {
        if (!viewsFolder) {
          throw new Error(`No ${VIEWS_FOLDER_NAME} folder in this repository`);
        }

        const viewsFolderChildren = await listChildren(viewsFolder.nodeId);
        const file = viewsFolderChildren.find(
          (child) =>
            child.kind === LoreNodeType.FILE && String(child.name) === fileName
        );
        if (!file) {
          throw new Error(
            `"${fileName}" was not found in ${VIEWS_FOLDER_NAME}`
          );
        }
        if (file.size > MAX_VIEW_FILE_BYTES) {
          throw new Error(
            `"${fileName}" is too large (${file.size} bytes, limit ${MAX_VIEW_FILE_BYTES})`
          );
        }

        const content = await readRevisionFile({
          repositoryPath,
          repository,
          storeHandleId,
          fileName,
          address: file.address,
          maxBytes: MAX_VIEW_FILE_BYTES,
        });
        const ruleCount = splitViewFileContent(content).length;
        if (ruleCount > MAX_VIEW_RULES) {
          throw new Error(
            `"${fileName}" has ${ruleCount} rules, over the ${MAX_VIEW_RULES} limit`
          );
        }
        return content;
      }
    )
);

export async function readRevisionFile(
  args: Parameters<typeof readRevisionBytes>[0]
) {
  return decodeWithBom(await readRevisionBytes(args));
}

export async function readRevisionBytes({
  repositoryPath,
  repository,
  storeHandleId,
  fileName,
  address,
  maxBytes,
}: {
  repositoryPath: string;
  repository: string;
  storeHandleId: number;
  fileName: string;
  address: LoreRevisionTreeChildEventData["address"];
  maxBytes: number;
}) {
  let chunks: { offset: number; bytes: Uint8Array }[] = [];
  let receivedBytes = 0;
  let isOversized = false;
  // The metadata size is only the store's claim; the cap applies to
  // what actually arrives, and the read is abandoned once it's passed.
  const abortOversized = new AbortController();
  let itemError: { errorCode: number; message: string } | undefined;
  try {
    await awaitLoreInvoke<LoreStorageGetArgs>({
      resolveOnComplete: true,
      signal: abortOversized.signal,
      args: {
        commandId: ulid(),
        loreLibCall: "storageGet",
        repositoryPath,
        loreLibArgs: {
          handle: { handleId: storeHandleId },
          items: [
            {
              id: 1,
              partition: repository,
              address,
              offset: 0,
              length: 0,
              // false + zero-length dataOut: deliver via STORAGE_GET_DATA
              // events (reassembled below), not one buffer or fragment.
              streaming: false,
              localCache: false,
              dataOut: { ptr: new Uint8Array(0), len: 0 },
            },
          ],
        },
      },
      onEvent: (event) => {
        if (event.tag === LoreEventTag.STORAGE_GET_DATA) {
          if (isOversized) return;
          const data = event.data as LoreStorageGetDataEventData;
          const bytes = data.bytes as Uint8Array;
          receivedBytes += bytes.length;
          if (receivedBytes > maxBytes) {
            isOversized = true;
            chunks = [];
            abortOversized.abort();
            return;
          }
          chunks.push({ offset: data.offset, bytes });
        } else if (event.tag === LoreEventTag.STORAGE_GET_ITEM_COMPLETE) {
          const data = event.data as LoreStorageGetItemCompleteEventData;
          if (data.error.errorCode !== LoreErrorCode.NONE) {
            itemError = data.error;
          }
        }
      },
      errorFallback: `Failed to read "${fileName}"`,
    });
  } catch (err) {
    if (!isOversized) throw err;
  }
  if (isOversized) {
    throw new Error(`"${fileName}" is over the ${maxBytes}-byte limit`);
  }
  if (itemError) {
    throw new Error(
      itemError.message ||
        `Failed to read "${fileName}" (error ${itemError.errorCode})`
    );
  }

  // No Buffer here: this runs in the renderer, which doesn't have
  // Node's globals (contextIsolation/no nodeIntegration in main/index.ts).
  chunks.sort((a, b) => a.offset - b.offset);
  const totalLength = chunks.reduce(
    (sum, chunk) => sum + chunk.bytes.length,
    0
  );
  const combined = new Uint8Array(totalLength);
  let position = 0;
  for (const chunk of chunks) {
    combined.set(chunk.bytes, position);
    position += chunk.bytes.length;
  }
  return combined.buffer;
}
