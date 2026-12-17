// SPDX-FileCopyrightText: 2026 Epic Games, Inc.
// SPDX-License-Identifier: MIT

import { createAsyncThunk } from "@reduxjs/toolkit";
import { awaitLoreInvoke } from "@renderer/utils/awaitLoreInvoke";
import { hashRepositoryPath } from "@renderer/utils/hashRepositoryPath";
import { nextPushProgress } from "@renderer/utils/operationProgress";
import { ulid } from "ulid";

import { createRowProgressReporter, progressRowIdFor } from "./progressRow";

import type { RootState } from "../store";
import type { LoreBranchPushArgs } from "@lore-vcs/sdk/types/args";

interface BranchPushMetadata {
  repositoryId: string;
}

type BranchPushRequest = LoreBranchPushArgs & {
  repositoryPath: string;
  force?: boolean;
  showProgress?: boolean;
};

// The signed-in user lets the slice tag the pushed copy as the user's own.
export interface BranchPushResult {
  currentUserId?: string;
}

export const loreBranchPush = createAsyncThunk<
  BranchPushResult,
  BranchPushRequest & BranchPushMetadata,
  { state: RootState }
>(
  "lore/branchPush",
  async (
    { repositoryPath, branch, repositoryId, force, showProgress },
    { dispatch, getState, requestId }
  ) => {
    await awaitLoreInvoke<LoreBranchPushArgs>({
      onEvent: createRowProgressReporter(
        dispatch,
        progressRowIdFor({ showProgress }, requestId),
        nextPushProgress
      ),
      args: {
        commandId: ulid(),
        loreLibCall: "branchPush",
        repositoryPath,
        loreLibArgs: { branch },
        loreGlobalArgs: { force },
        metadata: {
          repositoryId,
        },
      },
    });
    const currentUserId =
      getState().repositories.list[hashRepositoryPath(repositoryPath)]
        ?.currentUser?.id;
    return { currentUserId };
  }
);
