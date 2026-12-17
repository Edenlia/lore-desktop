// SPDX-FileCopyrightText: 2026 Epic Games, Inc.
// SPDX-License-Identifier: MIT

// Which command a LORE_INVOKE may run, and which repository it may run against.
// Decided in main, before the call is logged, broadcast, tracked or dispatched.
//
// `loreLibCall` and `repositoryPath` both arrive from the renderer, and plugins
// share the renderer's `window.api`, so both are untrusted. Without this gate
// `lore[args.loreLibCall]` reaches any callable property on the SDK export
// (`constructor`, `__proto__`), and `repositoryPath` points the chosen command
// — stage, reset, obliterate, commit, amend, revert, sync, branch reset/switch,
// push, lock, fileWrite — at any Lore repository on the machine.
//
// Four root classes:
//   - repository-pinned (default, every write): runs against loaded repository only
//   - renderer-targeted: reads before load; root is checked for shape, then marker or SDK (repositoryRoot.ts)
//   - target-creating: clone/create; target is not a repository yet, its leaf must be one safe segment
//   - pinned-or-remote: storage/revision-tree handles; pinned or in-memory remote store
//
// The policy also strips untrusted global args, credential-returning flags,
// trustRemote equivalents (skipVerify), and renderer-controlled `view`/`prefetch`.

import { existsSync } from "fs";
import path from "path";

import { UNTRUSTED_GLOBAL_ARGS, type InvokeArguments } from "@shared/invoke";
import {
  NO_REPOSITORY_LOADED_ERROR,
  NOT_A_REPOSITORY_ERROR,
  NOT_THE_LOADED_REPOSITORY_ERROR,
  REPOSITORY_CHECK_INCONCLUSIVE_ERROR,
} from "@shared/loreErrors";
import { isSafePathSegment } from "@shared/pathSegment";
import { isLoreTransportUrl } from "@shared/remoteServer";
import log from "electron-log";

import { describeLoreCall, isLoreCommandName } from "../lore-allowlist";
import { normalizeRepositoryPath } from "../utils/normalizeRepositoryPath";
import { checkRepositoryRoot } from "../utils/repositoryRoot";
import { isPathInside } from "../utils/resolveInsideDirectory";
import { isSafeRepositoryPathShape } from "../utils/untrustedRepositoryPath";

export type LoreRootClass =
  | "repository-pinned"
  | "renderer-targeted"
  | "target-creating"
  | "pinned-or-remote";

// Calls made before LOAD_REPOSITORY or against a repository main has not loaded:
// loreLoadRepository, repositoryList, repositoryInfo, auth* operations, and
// revisionInfo. All are reads or credential operations; no write commands are here.
// Shape-only root check (repositoryRoot.ts): proves the path is some real
// repository, not that this caller was granted it — no command that writes
// runs through here.
function isRendererTargetedCall(loreLibCall: string): boolean {
  switch (loreLibCall) {
    case "repositoryConfigGet":
    case "repositoryStatus":
    case "repositoryInfo":
    case "repositoryList":
    case "revisionInfo":
    case "authLocalUserInfo":
    case "authLoginInteractive":
    case "authLoginWithToken":
    case "authLogout":
    case "authUserInfo":
      return true;
    default:
      return false;
  }
}

// Clone and create name a target that is not a repository yet; no marker to check.
// Kept separate so pinning above cannot silently break them.
function isTargetCreatingCall(loreLibCall: string): boolean {
  return (
    loreLibCall === "repositoryClone" || loreLibCall === "repositoryCreate"
  );
}

// Storage and revision-tree handle commands: run against loaded repo or,
// with empty root, against an in-memory store bound to a remote.
function isHandleCall(loreLibCall: string): boolean {
  switch (loreLibCall) {
    case "storageOpen":
    case "storageClose":
    case "storageGet":
    case "revisionGraphBranchList":
    case "revisionGraphBranchResolve":
    case "revisionTreeLoad":
    case "revisionTreeListChildren":
    case "revisionTreeNodeInfo":
    case "revisionTreeResolvePath":
    case "revisionTreeClose":
      return true;
    default:
      return false;
  }
}

export function loreRootClass(loreLibCall: string): LoreRootClass {
  if (isTargetCreatingCall(loreLibCall)) return "target-creating";
  if (isRendererTargetedCall(loreLibCall)) return "renderer-targeted";
  if (isHandleCall(loreLibCall)) return "pinned-or-remote";
  return "repository-pinned";
}

// Drop untrusted globals: main decides the repository, credential, and trust.
function withoutUntrustedGlobals(
  loreLibCall: string,
  globalArgs: InvokeArguments["loreGlobalArgs"]
): InvokeArguments["loreGlobalArgs"] {
  if (!globalArgs || typeof globalArgs !== "object") return globalArgs;
  const named = UNTRUSTED_GLOBAL_ARGS.filter((key) => key in globalArgs);
  if (named.length === 0) return globalArgs;

  log.warn(
    `lore:invoke: ${loreLibCall} supplied ${named.join(", ")}; dropped — ` +
      `main chooses the repository, the credential and a remote's trust`
  );
  const stripped = { ...globalArgs };
  for (const key of named) {
    delete stripped[key];
  }
  return stripped;
}

// A dry run still completes with status 0, and main treats that as the files
// having moved or gone: it unloads the repository and rewrites its records.
function withoutInstanceDryRun(
  loreLibCall: string,
  globalArgs: InvokeArguments["loreGlobalArgs"]
): InvokeArguments["loreGlobalArgs"] {
  if (
    (loreLibCall !== "repositoryInstanceDelete" &&
      loreLibCall !== "repositoryInstanceMove") ||
    !globalArgs ||
    typeof globalArgs !== "object" ||
    !("dryRun" in globalArgs)
  ) {
    return globalArgs;
  }
  log.warn(`lore:invoke: ${loreLibCall} supplied dryRun; dropped`);
  const { dryRun: _dropped, ...rest } = globalArgs as Record<string, unknown>;
  return rest as InvokeArguments["loreGlobalArgs"];
}

// For renderer-targeted calls: "" passes through; anything else must be
// absolute, NUL-free, `..`-free, and shape a real repository (repositoryRoot.ts).
// Proves shape only, not authorization — decides whether a folder may be
// opened, not deleted or owned.
async function callerRepositoryRoot(
  loreLibCall: string,
  raw: unknown,
  isRepository: (repoPath: string) => Promise<boolean>
): Promise<string> {
  if (raw === "" || raw === undefined || raw === null) return "";
  if (!isSafeRepositoryPathShape(raw)) {
    throw new Error(`${loreLibCall}: invalid repository path`);
  }
  const outcome = await checkRepositoryRoot(raw, isRepository);
  if (outcome === "inconclusive") {
    throw new Error(
      `${loreLibCall}: ${REPOSITORY_CHECK_INCONCLUSIVE_ERROR}: ${raw}`
    );
  }
  if (outcome !== "repository") {
    throw new Error(`${loreLibCall}: ${NOT_A_REPOSITORY_ERROR}: ${raw}`);
  }
  return raw;
}

// String compare first (the normal path), then normalize on miss to catch
// mismatches from the CLI or uncanonical renderer paths.
function isLoadedRepository(candidate: unknown, loadedRoot: string): boolean {
  if (typeof candidate !== "string" || !candidate || !loadedRoot) return false;
  if (candidate === loadedRoot) return true;
  return (
    normalizeRepositoryPath(candidate) === normalizeRepositoryPath(loadedRoot)
  );
}

// repositoryStatus is renderer-targeted, but checkDirty and reset persist into
// the staged state, so they are refused against any root but the loaded one.
// scan persists but must be allowed against any marked repository for the delete
// dialog to warn about uncommitted work in unloaded repos. Refused with "".
const STATE_PERSISTING_STATUS_FLAGS = ["checkDirty", "reset"] as const;

function assertReadOnlyStatus(
  loreLibCall: string,
  loreLibArgs: unknown,
  repositoryPath: string
): void {
  if (loreLibCall !== "repositoryStatus") return;
  if (typeof loreLibArgs !== "object" || loreLibArgs === null) return;
  const args = loreLibArgs as Record<string, unknown>;
  const requested = STATE_PERSISTING_STATUS_FLAGS.filter((flag) => args[flag]);
  if (requested.length > 0) {
    throw new Error(
      `${loreLibCall}: state-persisting flags (${requested.join(", ")}) may ` +
        `only run against the loaded repository`
    );
  }
  if (args.scan && !repositoryPath) {
    throw new Error(`${loreLibCall}: a scan needs a repository`);
  }
}

// Credential-returning flag: authLocalUserInfo.withAccessToken.
// Not withIdentityToken: the load and create flows need the event it emits;
// lore.ts blanks the token in it instead (redactLoreEvent.ts).
function tokenReturningFlags(loreLibCall: string): readonly string[] {
  switch (loreLibCall) {
    case "authLocalUserInfo":
      return ["withAccessToken"];
    default:
      return [];
  }
}

function withoutTokenFlags(loreLibCall: string, loreLibArgs: unknown): unknown {
  const flags = tokenReturningFlags(loreLibCall);
  if (flags.length === 0) return loreLibArgs;
  if (typeof loreLibArgs !== "object" || loreLibArgs === null) {
    return loreLibArgs;
  }
  const named = flags.filter((flag) => flag in loreLibArgs);
  if (named.length === 0) return loreLibArgs;

  // Logged: no call site sets one, so a request is reaching for a capability.
  log.warn(
    `lore:invoke: ${loreLibCall} asked for ${named.join(", ")}; ` +
      `dropped — tokens are not returned to the renderer`
  );
  const stripped = { ...loreLibArgs } as Record<string, unknown>;
  for (const flag of named) {
    delete stripped[flag];
  }
  return stripped;
}

// storageOpen.skipVerify is trustRemote for one handle; dropped with untrusted globals.
function withoutSkipVerify(loreLibCall: string, loreLibArgs: unknown): unknown {
  if (loreLibCall !== "storageOpen") return loreLibArgs;
  if (typeof loreLibArgs !== "object" || loreLibArgs === null) {
    return loreLibArgs;
  }
  if (!("skipVerify" in loreLibArgs)) return loreLibArgs;

  log.warn(
    `lore:invoke: ${loreLibCall} supplied skipVerify; dropped — ` +
      `main chooses a remote's trust`
  );
  const stripped = { ...loreLibArgs } as Record<string, unknown>;
  delete stripped.skipVerify;
  return stripped;
}

// The target's leaf is a name the renderer took from the server, and lorelib
// creates whatever path it is handed, so a leaf like ".." or "a/../../x" would
// write outside the folder the user chose. Whether the parent is one the user
// chose is decided in lore.ts, against main's capabilities.
function assertSafeCreationTarget(loreLibCall: string, raw: unknown): void {
  if (
    !isSafeRepositoryPathShape(raw) ||
    /[\\/]$/.test(raw) ||
    !isSafePathSegment(path.basename(raw))
  ) {
    throw new Error(`${loreLibCall}: invalid target path`);
  }
}

// An early, friendlier refusal of a target inside the repository. Lexical on
// purpose: the leaf need not exist yet, and Lore 0.15.0+ refuses such a target
// itself, symlinks and case included, without touching the disk.
function assertRelocationTargetOutsideLoaded(
  loreLibCall: string,
  targetPath: unknown,
  loadedRepositoryRoot: string
): void {
  if (typeof targetPath !== "string" || !loadedRepositoryRoot) return;
  if (
    isPathInside(path.resolve(loadedRepositoryRoot), path.resolve(targetPath))
  ) {
    throw new Error(`${loreLibCall}: invalid target path`);
  }
}

// Unverified what Lore does with an existing target, so it is refused.
function assertRelocationTargetAbsent(
  loreLibCall: string,
  targetPath: unknown
): void {
  if (typeof targetPath !== "string") return;
  if (existsSync(targetPath)) {
    throw new Error(`${loreLibCall}: target already exists`);
  }
}

// Repository-pinned, not target-creating, so the clone/create check does not cover it.
function assertSafeRelocationTarget(
  loreLibCall: string,
  loreLibArgs: unknown,
  loadedRepositoryRoot: string
): void {
  if (loreLibCall !== "repositoryInstanceMove") return;
  const targetPath = libArgsRecord(loreLibArgs).targetPath;
  assertSafeCreationTarget(loreLibCall, targetPath);
  assertRelocationTargetOutsideLoaded(
    loreLibCall,
    targetPath,
    loadedRepositoryRoot
  );
  assertRelocationTargetAbsent(loreLibCall, targetPath);
}

function isEmptyRoot(raw: unknown): boolean {
  return raw === "" || raw === undefined || raw === null;
}

function libArgsRecord(loreLibArgs: unknown): Record<string, unknown> {
  return typeof loreLibArgs === "object" && loreLibArgs !== null
    ? (loreLibArgs as Record<string, unknown>)
    : {};
}

// With no repository, storageOpen may only open an in-memory store bound to a
// remote (the pre-clone remote reads case). Exact booleans; URL must be a Lore transport.
function assertRemoteOnlyStore(
  loreLibCall: string,
  loreLibArgs: unknown
): void {
  if (loreLibCall !== "storageOpen") return;
  const args = libArgsRecord(loreLibArgs);
  if (
    args.inMemory !== true ||
    !isEmptyRoot(args.repositoryPath) ||
    args.hasRemoteConfig !== true ||
    !isLoreTransportUrl(libArgsRecord(args.remoteConfig).remoteUrl)
  ) {
    throw new Error(
      `${loreLibCall}: with no repository it may only open an in-memory ` +
        `store bound to a remote`
    );
  }
}

function pinToLoadedRepository(
  loreLibCall: string,
  args: InvokeArguments,
  loreGlobalArgs: InvokeArguments["loreGlobalArgs"],
  loreLibArgs: unknown,
  loadedRepositoryRoot: string
): InvokeArguments {
  if (!loadedRepositoryRoot) {
    throw new Error(`${loreLibCall}: ${NO_REPOSITORY_LOADED_ERROR}`);
  }
  // Refused rather than redirected: calling against another repository is
  // an error, and running it against the loaded one applies paths to wrong repo.
  if (!isLoadedRepository(args.repositoryPath, loadedRepositoryRoot)) {
    throw new Error(`${loreLibCall}: ${NOT_THE_LOADED_REPOSITORY_ERROR}`);
  }
  return {
    ...args,
    loreGlobalArgs,
    loreLibArgs: loreLibArgs as InvokeArguments["loreLibArgs"],
    repositoryPath: loadedRepositoryRoot,
  };
}

// storageOpen names its repository again in its own args; when pinned, that
// must also be the loaded repository.
function pinStorageOpenRepository(
  loreLibCall: string,
  loreLibArgs: unknown,
  loadedRepositoryRoot: string
): unknown {
  if (loreLibCall !== "storageOpen") return loreLibArgs;
  const args = libArgsRecord(loreLibArgs);
  if (!isLoadedRepository(args.repositoryPath, loadedRepositoryRoot)) {
    throw new Error(`${loreLibCall}: may only open the loaded repository`);
  }
  return { ...args, repositoryPath: loadedRepositoryRoot };
}

// Returns the args to dispatch, or throws — leaving the call unbroadcast and
// undispatched.
export async function enforceLoreInvokePolicy(
  args: InvokeArguments,
  loadedRepositoryRoot: string,
  isRepository: (repoPath: string) => Promise<boolean>
): Promise<InvokeArguments> {
  const loreLibCall: unknown = args.loreLibCall;
  if (!isLoreCommandName(loreLibCall)) {
    throw new Error(
      `lore:invoke: unknown command ${describeLoreCall(loreLibCall)}`
    );
  }

  const loreGlobalArgs = withoutInstanceDryRun(
    loreLibCall,
    withoutUntrustedGlobals(loreLibCall, args.loreGlobalArgs)
  );
  const loreLibArgs = withoutSkipVerify(
    loreLibCall,
    withoutTokenFlags(loreLibCall, args.loreLibArgs)
  );
  assertSafeRelocationTarget(loreLibCall, loreLibArgs, loadedRepositoryRoot);

  switch (loreRootClass(loreLibCall)) {
    case "target-creating":
      assertSafeCreationTarget(loreLibCall, args.repositoryPath);
      return { ...args, loreGlobalArgs, loreLibArgs };
    case "renderer-targeted": {
      const repositoryPath = await callerRepositoryRoot(
        loreLibCall,
        args.repositoryPath,
        isRepository
      );
      if (!isLoadedRepository(repositoryPath, loadedRepositoryRoot)) {
        assertReadOnlyStatus(loreLibCall, loreLibArgs, repositoryPath);
      }
      return { ...args, loreGlobalArgs, loreLibArgs, repositoryPath };
    }
    case "pinned-or-remote": {
      if (isEmptyRoot(args.repositoryPath)) {
        assertRemoteOnlyStore(loreLibCall, loreLibArgs);
        return { ...args, loreGlobalArgs, loreLibArgs, repositoryPath: "" };
      }
      return pinToLoadedRepository(
        loreLibCall,
        args,
        loreGlobalArgs,
        pinStorageOpenRepository(
          loreLibCall,
          loreLibArgs,
          loadedRepositoryRoot
        ),
        loadedRepositoryRoot
      );
    }
    default:
      return pinToLoadedRepository(
        loreLibCall,
        args,
        loreGlobalArgs,
        loreLibArgs,
        loadedRepositoryRoot
      );
  }
}
