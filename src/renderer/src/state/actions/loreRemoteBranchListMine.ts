// SPDX-FileCopyrightText: 2026 Epic Games, Inc.
// SPDX-License-Identifier: MIT

import { loreBranchList } from "./loreBranchList";

// A loreBranchList run, so every listener of its lifecycle (ownership, list
// gate, failure banner, plugin change events) treats both listings alike.
export function loreRemoteBranchListMine(
  args: Omit<Parameters<typeof loreBranchList>[0], "location" | "remoteScope">
): ReturnType<typeof loreBranchList> {
  return loreBranchList({ ...args, location: "remote", remoteScope: "mine" });
}
