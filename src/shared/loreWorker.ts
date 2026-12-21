// SPDX-FileCopyrightText: 2026 Epic Games, Inc.
// SPDX-FileCopyrightText: 2026 Edenlia
// SPDX-License-Identifier: MIT

import type { InvokeArguments } from "./invoke";
import type { LoreEvent } from "@lore-vcs/sdk/types/events";

// The serviceName each worker kind is forked with, so getAppMetrics and an
// external profiler can tell the kinds apart.
export const LORE_WORKER_ROLES = [
  "lore-worker-shared",
  "lore-worker-dedicated",
  "lore-worker-history",
] as const;
export type LoreWorkerRole = (typeof LORE_WORKER_ROLES)[number];

export type WorkerExitReason =
  | "idle"
  | "cancel-kill"
  | "recycle"
  | "completed"
  | "shutdown"
  | "crash";

export type LoreCancelReason = "branchSwitch" | "superseded";

export function parseLoreCancelReason(
  value: unknown
): LoreCancelReason | undefined {
  return value === "branchSwitch" || value === "superseded" ? value : undefined;
}

// Messages between the main process and the lore utilityProcess worker.

export type WorkerInbound =
  | { type: "invoke"; args: InvokeArguments; correlationId: string }
  | { type: "cancel"; commandId: string }
  | { type: "shutdown" };

export type WorkerOutbound =
  // Events in stream order; every batch precedes the command's result.
  | { type: "events"; commandId: string; events: LoreEvent[] }
  | {
      type: "result";
      commandId: string;
      status: number;
      errorMessage?: string;
      // Set when the stream was broken by a cancel message rather than ending
      // on its own. Kill-based cancels never produce a result message; the
      // manager synthesizes their cancelled flag from its own cancel bookkeeping.
      cancelled?: boolean;
    }
  | { type: "shutdown"; status: number };

// repositoryStatus serves both the cheap count and the long filesystem scan.
function isScanningStatus(args: InvokeArguments): boolean {
  return (
    args.loreLibCall === "repositoryStatus" &&
    Boolean((args.loreLibArgs as { scan?: boolean } | undefined)?.scan)
  );
}

// Calls routed to a worker: idempotent reads whose result can be superseded by
// navigation or selection, so cancelling them is always safe. Writes (stage,
// unstage, commit, merge, push, resolve) and interactive auth stay in-main —
// they are structurally uncancellable because cancel() only reaches commands
// the worker manager owns, and only these calls are ever routed to a worker.
// repositoryStatus is routed here too, scan or not. Routing alone never made it
// unsafe; the obstacle was that reads with identical statusArgs share one
// invoke, so aborting a superseded one rejects the readers joined onto it. The
// trigger resolves that instead, cancelling only a run loreQueue reports no one
// else joined (isSoleAwaiter).
export function isCancellable(args: InvokeArguments): boolean {
  switch (args.loreLibCall) {
    case "repositoryClone":
    case "repositoryList":
    case "repositoryInfo":
    case "revisionDiff":
    case "fileDiff":
    case "fileHistory":
    case "branchList":
    case "branchDiff":
    case "revisionHistory":
    // Includes all repositoryStatus variants: scan, plain, and count
    // (loreRepositoryCount). Nothing cancels count's commandId, but the worker
    // runs invokes concurrently via its inFlight map, so routing it here is
    // intentional.
    // falls through
    case "repositoryStatus":
      return true;
    default:
      return false;
  }
}

// Clone and scan get a single-use worker so cancel can KILL it: asyncIter only
// stops delivering events, so the native work would otherwise run to completion.
// Cheap list/info stay shared, where startup cost outweighs a hard stop.
// branchDiff builds the whole three-way diff in memory before its first
// event, so stopping it needs a kill, as clone and scan do.
export function usesDedicatedWorker(args: InvokeArguments): boolean {
  return (
    args.loreLibCall === "repositoryClone" ||
    args.loreLibCall === "branchDiff" ||
    isScanningStatus(args)
  );
}

// revisionHistory needs the same kill-based cancel as clone/scan, but it is
// issued too often for a worker per call. One long-lived worker runs them all
// concurrently and is killed once nothing on it is still wanted — provider
// dispose and repository close cancel everything; navigation does not.
export function usesRevisionHistoryWorker(args: InvokeArguments): boolean {
  return args.loreLibCall === "revisionHistory";
}

// Calls that write the credential store. lorelib caches the token map per
// process and never re-reads it, so a worker forked before one of these keeps
// reporting "Not authenticated" for a token already on disk — these run in
// main, repositoryList runs in the worker. Recycling the worker is the only way
// to publish the new credentials to it.
export function mutatesCredentials(args: InvokeArguments): boolean {
  switch (args.loreLibCall) {
    case "authLoginInteractive":
    case "authLoginWithToken":
    case "authLogout":
      return true;
    default:
      return false;
  }
}
