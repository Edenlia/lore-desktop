// SPDX-FileCopyrightText: 2026 Epic Games, Inc.
// SPDX-License-Identifier: MIT

import { useAppSelector } from "@renderer/state/hooks";
import { lastLoadedRepositoryHasConflictsSelector } from "@renderer/state/selectors/lastLoadedRepositoryHasConflictsSelector";

import { ConflictsFlowButtonConnected } from "../ConflictsFlowButtonConnected";

export const FilesTreeCtasConnected = () => {
  const hasConflicts = useAppSelector(lastLoadedRepositoryHasConflictsSelector);
  return hasConflicts ? <ConflictsFlowButtonConnected /> : null;
};
