// SPDX-FileCopyrightText: 2026 Epic Games, Inc.
// SPDX-FileCopyrightText: 2026 Edenlia
// SPDX-License-Identifier: MIT

// Every path a renderer-supplied `loreLibArgs` can name, confined to a root
// main chose, before the call is dispatched. Complements loreInvokePolicy.ts
// which pins the repository.
//
// Pinning the repository is half the containment: a pinned fileStage etc. can
// still take paths from the caller, and lorelib honors an absolute one. Without
// this the policy pinned the repository while args pointed anywhere on the
// machine. A relative path is rewritten here because lorelib resolves it against
// the PROCESS cwd, not the repository.
//
// PATH_ARG_SCHEMA is exhaustive over the allow-list (`satisfies Record<LoreCommandName, …>`):
// a new command does not compile until its path fields are declared.
// Roots are passed in (never read from args) because args.repositoryPath is the
// renderer's claim — confining to a root the renderer chose confines to nothing.

import path from "path";

import { isLoreCommandName } from "../lore-allowlist";
import { assertNotMetadataPath } from "../utils/repositoryMetadataPath";
import {
  isPathInside,
  resolveInsideDirectory,
} from "../utils/resolveInsideDirectory";

import type { LoreCommandName } from "../lore-allowlist";
import type { InvokeArguments } from "@shared/invoke";

export interface LoreInvokeRoots {
  // The repository main has loaded, "" when it has none.
  readonly repositoryRoot: string;
  // The temp directory main created for that repository, "" when there is none.
  readonly tempRoot: string;
}

export interface CommandPathArgs {
  // Fields lorelib opens on the filesystem. Confined to main's repository and
  // rewritten to absolute path, because lorelib resolves relative paths against
  // the process cwd—rewriting is what makes the check binding.
  readonly repository?: readonly string[];
  // Checked for containment, then passed on UNCHANGED, because some of them
  // (mount keys) must stay repository-relative: an absolute path would change
  // which mount they select.
  readonly repositoryRelative?: readonly string[];
  // Destinations outside the repository, confined to main's temp directory.
  readonly temp?: readonly string[];
}

const NO_PATHS: CommandPathArgs = {};

// Per command, which loreLibArgs fields are paths. Branch names, revisions,
// metadata keys, commit messages, user ids, remote URLs and fragment addresses
// are not paths and are deliberately absent.
const PATH_ARG_SCHEMA = {
  // Auth calls name URLs and user ids, never paths.
  authLocalUserInfo: NO_PATHS,
  authLoginInteractive: NO_PATHS,
  authLoginWithToken: NO_PATHS,
  authLogout: NO_PATHS,
  authUserInfo: NO_PATHS,

  // `layer` and `link` are mount paths relative to the repository root.
  branchArchive: { repositoryRelative: ["layer", "link"] },
  branchCreate: NO_PATHS,
  // `source`/`target` are branch names; `path` limits the diff to a subtree.
  branchDiff: { repositoryRelative: ["path"] },
  branchInfo: { repositoryRelative: ["link"] },
  branchList: NO_PATHS,
  branchMergeAbort: { repositoryRelative: ["link"] },
  // The resolve family takes working-copy paths; the app sends them absolute.
  branchMergeResolve: { repository: ["paths"] },
  branchMergeResolveMine: { repository: ["paths"] },
  branchMergeResolveTheirs: { repository: ["paths"] },
  branchMergeStart: { repositoryRelative: ["link", "linkPaths"] },
  branchPush: NO_PATHS,
  branchSwitch: NO_PATHS,

  fileDiff: { repository: ["paths"] },
  fileDirty: { repository: ["paths"] },
  // `address` is a content address, not a path—when set, it takes precedence.
  fileHistory: { repository: ["path"] },
  fileReset: { repository: ["paths"] },
  fileStage: { repository: ["paths"] },
  fileUnstage: { repository: ["paths"] },
  // The file to read out at a revision; `output` lands outside the repo.
  fileWrite: { repository: ["path"], temp: ["output"] },

  // Clone and create name a target that is not a repository yet; their prefetch,
  // sharedStorePath, view, layer, and rootFiles are relative to the target,
  // not to main's loaded repository. They keep the renderer's values unchanged.
  repositoryClone: NO_PATHS,
  repositoryCreate: NO_PATHS,
  repositoryConfigGet: NO_PATHS,
  repositoryInfo: NO_PATHS,
  repositoryInstanceDelete: NO_PATHS,
  // targetPath is confined to no root; assertSafeRelocationTarget checks it.
  repositoryInstanceMove: NO_PATHS,
  repositoryList: NO_PATHS,
  // Scoped status reads: post-write refreshes send repository-relative, the
  // on-demand scan absolute, and `scan` walks the filesystem. Lorelib resolves
  // relative `paths` against the process cwd; status-file events still report
  // repository-relative paths either way.
  repositoryStatus: { repository: ["paths"] },

  // Link and layer mount keys, with per-mount commit message each.
  revisionCommit: {
    repositoryRelative: ["link", "linkPaths", "layer", "layerPaths"],
  },
  // Reads through a storage handle; its repository arg is an id, not a path.
  revisionGraphBranchList: NO_PATHS,
  revisionGraphBranchResolve: NO_PATHS,
  // Despite the SDK docs, relative diff paths resolve against the worker cwd.
  revisionDiff: { repository: ["paths"] },
  revisionHistory: NO_PATHS,
  revisionInfo: NO_PATHS,
  // `rootFiles` and `view` are confined to the repository (not used today).
  revisionSync: { repository: ["rootFiles", "view"] },
  // Handle commands name tree handles, node ids, and stored-revision paths—never disk paths.
  revisionTreeClose: NO_PATHS,
  revisionTreeListChildren: NO_PATHS,
  revisionTreeLoad: NO_PATHS,
  revisionTreeNodeInfo: NO_PATHS,
  revisionTreeResolvePath: NO_PATHS,

  storageClose: NO_PATHS,
  storageGet: NO_PATHS,
  // Its repositoryPath is the repository root, pinned by the policy.
  storageOpen: NO_PATHS,
} as const satisfies Record<LoreCommandName, CommandPathArgs>;

// Guarded lookup: `loreLibCall` arrives from the renderer.
export function commandPathArgs(loreLibCall: string): CommandPathArgs {
  return isLoreCommandName(loreLibCall)
    ? PATH_ARG_SCHEMA[loreLibCall]
    : NO_PATHS;
}

// Both input forms: root-relative (plugin lock contract) and absolute.
// An absolute path is honored only while already inside the root—resolveInsideDirectory
// treats a leading separator as root-relative. Refused, never clamped.
function toRootRelative(root: string, value: string): string {
  if (!path.isAbsolute(value)) {
    return value;
  }
  const absolute = path.resolve(value);
  if (!isPathInside(root, absolute)) {
    throw new Error(`Path is outside its root: ${value}`);
  }
  return path.relative(root, absolute);
}

async function toAbsolutePathInside(
  root: string,
  value: unknown,
  options: { refuseMetadata: boolean }
): Promise<string> {
  if (typeof value !== "string" || !value) {
    throw new Error(`Path is not a non-empty string: ${String(value)}`);
  }
  // Not URI-decoded: lorelib takes paths literally; decoding would check
  // one path and dispatch another. A literal "..%2F" is a filename.
  const relative = toRootRelative(path.resolve(root), value);
  // allowMissing: locks name unmaterialized files, stages/resets name deleted ones,
  // writes don't exist yet. None must read as an escape. Nearest-ancestor realpath
  // still refuses symlink escapes.
  const full = await resolveInsideDirectory(root, relative, {
    allowMissing: true,
  });
  // Only meaningful for the repository root (temp holds no metadata).
  if (options.refuseMetadata) {
    await assertNotMetadataPath(root, full);
  }
  return full;
}

// Each path costs at least two realpath calls; a watcher batch can name
// thousands, which all at once would queue that many fs requests.
const PATH_CHECK_CONCURRENCY = 64;

async function resolveField(
  root: string,
  value: unknown,
  options: { refuseMetadata: boolean }
): Promise<unknown> {
  if (!Array.isArray(value)) {
    return await toAbsolutePathInside(root, value, options);
  }
  const resolved: string[] = [];
  for (let i = 0; i < value.length; i += PATH_CHECK_CONCURRENCY) {
    const chunk = value.slice(i, i + PATH_CHECK_CONCURRENCY);
    resolved.push(
      ...(await Promise.all(
        chunk.map((entry) => toAbsolutePathInside(root, entry, options))
      ))
    );
  }
  return resolved;
}

// Only an absent field is skipped. `null` and `""` are refused, because guessing
// "all" would silently widen the call. Keeping "absent" is also what leaves
// lock and fileWrite paths refusing exactly what they refused before.
function isNamed(value: unknown): boolean {
  return value !== undefined;
}

interface FieldGroup {
  readonly fields: readonly string[];
  readonly root: string;
  readonly missingRoot: string;
  readonly rewrite: boolean;
  readonly refuseMetadata: boolean;
}

function fieldGroups(
  schema: CommandPathArgs,
  roots: LoreInvokeRoots
): readonly FieldGroup[] {
  return [
    {
      fields: schema.repository ?? [],
      root: roots.repositoryRoot,
      missingRoot: "no repository is open",
      rewrite: true,
      refuseMetadata: true,
    },
    {
      fields: schema.repositoryRelative ?? [],
      root: roots.repositoryRoot,
      missingRoot: "no repository is open",
      rewrite: false,
      refuseMetadata: true,
    },
    {
      fields: schema.temp ?? [],
      root: roots.tempRoot,
      missingRoot: "no temporary directory is open",
      rewrite: true,
      refuseMetadata: false,
    },
  ];
}

// Returns args whose path-naming loreLibArgs fields are confined to their root,
// with filesystem-resolved fields rewritten to the absolute checked path.
// Throws if any path escapes or names metadata; the call is undispatched.
export async function resolveRepositoryPathArgs(
  args: InvokeArguments,
  roots: LoreInvokeRoots
): Promise<InvokeArguments> {
  const schema = commandPathArgs(args.loreLibCall);

  const loreLibArgs = args.loreLibArgs;
  if (typeof loreLibArgs !== "object" || loreLibArgs === null) {
    return args;
  }
  const source = loreLibArgs as Record<string, unknown>;

  const named = fieldGroups(schema, roots).map((group) => ({
    group,
    fields: group.fields.filter((field) => isNamed(source[field])),
  }));
  if (named.every(({ fields }) => fields.length === 0)) {
    return args;
  }

  try {
    const resolved: Record<string, unknown> = { ...source };
    for (const { group, fields } of named) {
      if (fields.length === 0) continue;
      // Without a root there is nothing to confine paths to.
      if (!group.root) {
        throw new Error(group.missingRoot);
      }
      for (const field of fields) {
        const checked = await resolveField(group.root, source[field], {
          refuseMetadata: group.refuseMetadata,
        });
        if (group.rewrite) {
          resolved[field] = checked;
        }
      }
    }
    return { ...args, loreLibArgs: resolved };
  } catch (err) {
    // Whole call refused: one bad path must not leave a multi-path stage/lock to go half-applied.
    throw new Error(
      `${args.loreLibCall}: ${err instanceof Error ? err.message : String(err)}`
    );
  }
}
