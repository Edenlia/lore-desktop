// SPDX-FileCopyrightText: 2026 Epic Games, Inc.
// SPDX-FileCopyrightText: 2026 Edenlia
// SPDX-License-Identifier: MIT

// The only lore SDK commands a LORE_INVOKE may run, checked in main by both
// the in-process handler (lore.ts) and the worker (loreWorker.ts). The renderer
// and plugins share window.api, so `loreLibCall` is untrusted: unchecked,
// `lore[loreLibCall]` reaches every member of the SDK export — storage* (raw
// file read/write), logConfigure, shutdown, `constructor`, `__proto__`.
// Hand-maintained (the SDK exposes no catalogue); tests pin it to the real
// export. Do not add a command the app does not call, nor one whose path
// arguments main cannot confine.
// Exactly the renderer's call sites; the tests fail on a missing or an unused entry.

export const LORE_COMMAND_NAMES = [
  "authLocalUserInfo",
  "authLoginInteractive",
  "authLoginWithToken",
  "authLogout",
  "authUserInfo",
  "branchArchive",
  "branchCreate",
  "branchDiff",
  "branchInfo",
  "branchList",
  "branchMergeAbort",
  "branchMergeResolve",
  "branchMergeResolveMine",
  "branchMergeResolveTheirs",
  "branchMergeStart",
  "branchPush",
  "branchSwitch",
  "fileDiff",
  "fileDirty",
  "fileHistory",
  "fileReset",
  "fileStage",
  "fileUnstage",
  "fileWrite",
  "repositoryClone",
  "repositoryConfigGet",
  "repositoryCreate",
  "repositoryInfo",
  "repositoryInstanceDelete",
  "repositoryInstanceMove",
  "repositoryList",
  "repositoryStatus",
  "revisionCommit",
  "revisionDiff",
  "revisionGraphBranchList",
  "revisionGraphBranchResolve",
  "revisionHistory",
  "revisionInfo",
  "revisionSync",
  "revisionTreeClose",
  "revisionTreeListChildren",
  "revisionTreeLoad",
  "revisionTreeNodeInfo",
  "revisionTreeResolvePath",
  "storageClose",
  "storageGet",
  "storageOpen",
] as const satisfies readonly string[];

export type LoreCommandName = (typeof LORE_COMMAND_NAMES)[number];

const LORE_COMMAND_LOOKUP: Record<string, true> = Object.create(null);
for (const name of LORE_COMMAND_NAMES) {
  LORE_COMMAND_LOOKUP[name] = true;
}

export function isLoreCommandName(name: unknown): name is LoreCommandName {
  return typeof name === "string" && Object.hasOwn(LORE_COMMAND_LOOKUP, name);
}

// A refused name is attacker-chosen and unbounded, so cap it before it reaches
// the log file; no real command is anywhere near this long.
const MAX_LOGGED_NAME_LENGTH = 64;
const TRUNCATION_MARKER = "…";

// For logging a refused name: JSON-quoted so a crafted name cannot forge log
// lines; non-strings log only their type.
export function describeLoreCall(name: unknown): string {
  if (typeof name !== "string") return `<${typeof name}>`;
  const capped =
    name.length > MAX_LOGGED_NAME_LENGTH
      ? `${name.slice(0, MAX_LOGGED_NAME_LENGTH)}${TRUNCATION_MARKER}`
      : name;
  return JSON.stringify(capped);
}
