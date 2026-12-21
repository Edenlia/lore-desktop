// SPDX-FileCopyrightText: 2026 Edenlia
// SPDX-License-Identifier: MIT

import { LoreErrorCode, LoreEventTag } from "@lore-vcs/sdk/types/enums";
import { deriveRevisionTitle } from "@renderer/state/selectors/deriveRevisionTitle";
import { awaitLoreInvoke } from "@renderer/utils/awaitLoreInvoke";
import { toRepositoryFullPath } from "@renderer/utils/toRepositoryRelativePaths";
import { ulid } from "ulid";

import type { LoreFileHistoryArgs } from "@lore-vcs/sdk/types/args";
import type {
  LoreFileHistoryEventData,
  LoreRevisionHistoryEntryEventData,
} from "@lore-vcs/sdk/types/events";
import type { RevisionHistoryMetadataResolved } from "@renderer/state/selectors/lastLoadedRepositoryRevisionsSelector";

export interface FileRevision extends LoreRevisionHistoryEntryEventData {
  path: string;
  metadata: RevisionHistoryMetadataResolved;
}

export async function readFileHistory(
  repositoryPath: string,
  repositoryId: string,
  branch: string,
  { path, revision }: { path: string; revision?: string },
  signal: AbortSignal,
  length = 100
) {
  const entries: FileRevision[] = [];
  await awaitLoreInvoke<LoreFileHistoryArgs>({
    signal,
    resolveOnComplete: true,
    args: {
      commandId: ulid(),
      repositoryPath,
      loreLibCall: "fileHistory",
      loreLibArgs: {
        path: toRepositoryFullPath(repositoryPath, path),
        ...(revision ? { revision } : { branch }),
        length: length + 1,
      },
    },
    onEvent(event) {
      if (event.tag === LoreEventTag.FILE_HISTORY) {
        const data = event.data as LoreFileHistoryEventData;
        entries.push({
          revision: data.revision,
          revisionNumber: data.revisionNumber,
          parent: data.parent,
          path: data.path,
          metadata: {
            repositoryId,
            branch: "",
            timestamp: 0,
            message: null,
            title: "",
            "committed-by": "",
            "created-by": "",
            "merged-by": "",
            "reviewed-by": "",
            "change-request": "",
            "status-checks": "",
          },
        });
      } else if (event.tag === LoreEventTag.METADATA) {
        const entry = entries.at(-1);
        if (!entry) return;
        const { key, value } = event.data;
        switch (key) {
          case "timestamp":
            entry.metadata.timestamp = Number(value.data);
            break;
          case "message":
          case "branch":
          case "created-by":
          case "merged-by":
          case "reviewed-by":
          case "committed-by":
          case "change-request":
          case "status-checks":
          case "reverted-from":
          case "cherry-picked-from":
            entry.metadata[key] = String(value.data);
        }
      }
    },
  }).catch((error: unknown) => {
    if (
      !revision &&
      error instanceof Error &&
      "status" in error &&
      error.status === LoreErrorCode.FILE_NOT_FOUND
    )
      return;
    throw error;
  });
  // fileHistory starts at the branch tip but walks into its ancestors.
  const fork = entries.findIndex((entry) => entry.metadata.branch !== branch);
  if (fork !== -1) entries.length = fork;
  // The anchor is inclusive. Keep the extra entry's historical path across renames.
  const next = entries.length > length ? entries.pop() : undefined;
  for (const entry of entries) {
    const { content, ...title } = deriveRevisionTitle(entry);
    entry.metadata = { ...entry.metadata, ...title, message: content };
  }
  return { entries, next };
}
