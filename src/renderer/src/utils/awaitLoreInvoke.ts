// SPDX-FileCopyrightText: 2026 Epic Games, Inc.
// SPDX-FileCopyrightText: 2026 Edenlia
// SPDX-License-Identifier: MIT

import { LoreErrorCode, LoreEventTag } from "@lore-vcs/sdk/types/enums";
import { hiResNow } from "@renderer/utils/hiResNow";
import { subscribeToCommand } from "@renderer/utils/loreEventDispatcher";
import { isSameRepositoryPath } from "@renderer/utils/loreReadCancellation";
import { recordCommandHandled } from "@renderer/utils/recordCommandHandled";
import {
  beginRepositoryWrite,
  isRepositoryWriteCall,
} from "@renderer/utils/repositoryWrites";
import { WOULD_BLOCK_ERROR_NAME } from "@renderer/utils/wouldBlockError";
import { parseLoreCancelReason } from "@shared/loreWorker";

import type { LoreEvent } from "@lore-vcs/sdk/types/events";
import type { OperationHandle } from "@renderer/observability/operation";
import type { InvokeArguments, LoreInvokeResult } from "@shared/invoke";

const noop = () => {};

export type AwaitLoreInvokeOptions<T> = {
  args: InvokeArguments<T>;

  // Called for every streamed event matching this commandId.
  // Use to capture domain-specific data from the event stream.
  // Defaults to no-op for status-only thunks.
  onEvent?: (event: LoreEvent) => void;

  // If any of these tags appear in the stream, resolve immediately
  // without waiting for COMPLETE. The result will have status 0.
  // Useful for thunks that consider e.g. BRANCH_CREATE as success.
  successTags?: LoreEventTag[];

  // Error message to throw when the command fails (status !== 0) and the
  // main process did not synthesize an errorMessage. Lets status-only thunks
  // surface an operation-specific message instead of the generic default.
  errorFallback?: string;

  // Resolve on the successful COMPLETE event observed in the renderer stream,
  // rather than on the invoke reply. The invoke reply travels on a separate
  // IPC channel with no ordering guarantee against the streamed lore:events, so
  // resolving on it can win the race and let a caller read Redux state before
  // the streamed entries are ingested (returning a partial). COMPLETE is the
  // last event of the same ordered stream — every entry precedes it — so
  // resolving on it guarantees ingestion. Non-zero status and abnormal
  // termination still fall through to the invoke reply (its synthesized error
  // message). Opt in from read thunks whose caller reads slice state on resolve.
  resolveOnComplete?: boolean;

  // Cancels the command on abort (only worker-routed reads — see isCancellable
  // in @shared/loreWorker — writes ignore the cancel by construction) and
  // rejects with an AbortError IMMEDIATELY. Deliberately does not wait for the
  // invoke reply: the SDK has no native cancellation, so a gracefully cancelled
  // stream's reply only arrives when the call completes on its own — waiting
  // would hold the caller (and its loreQueue key) for the full natural
  // duration, defeating the cancel. The late reply lands on a settled promise
  // and is ignored.
  signal?: AbortSignal;

  // loreQueue's enqueue mark, passed through so main can split queue wait from
  // the rest of the command's latency.
  enqueuedAt?: number;

  // Ties the command to a user-level operation so main can attribute it.
  operation?: OperationHandle;

  // loreQueue's run, told the commandId so joiners of this run can record it.
  queueRun?: { reportCommandId(id: string): void };
};

// Distinct, matchable cancellation rejection. Callers (and RTK reducers via
// action.error.name) key on the name, never on message text.
export function createAbortError(): Error {
  return Object.assign(new Error("Aborted"), { name: "AbortError" });
}

export function isAbortError(err: unknown): boolean {
  return err instanceof Error && err.name === "AbortError";
}

// For thunk .unwrap() rejections, which are plain SerializedError objects (not
// Error instances) or a rejectWithValue payload such as loreLoadRepository's
// "superseded".
export function isCancellation(err: unknown): boolean {
  return (
    err === "superseded" ||
    (err as { name?: unknown } | null | undefined)?.name === "AbortError"
  );
}

const supersededCancels: Record<string, string> = Object.create(null);

export function escalateSupersededCancels(repositoryPath: string): void {
  for (const commandId of Object.keys(supersededCancels)) {
    if (!isSameRepositoryPath(supersededCancels[commandId], repositoryPath)) {
      continue;
    }
    delete supersededCancels[commandId];
    window.api.loreCancel(commandId, "branchSwitch");
  }
}

// Invokes a Lore SDK command and awaits completion.
//
// Subscribes (via loreEventDispatcher, scoped to this commandId) to the
// lore:event stream for the command's duration. The main process streams
// events and returns only a synthesized { status, errorMessage }.
//
// Throws on non-zero status with the errorMessage from the main process.
export async function awaitLoreInvoke<T>(
  options: AwaitLoreInvokeOptions<T>
): Promise<LoreInvokeResult> {
  const {
    args,
    onEvent = noop,
    successTags,
    errorFallback,
    resolveOnComplete,
    signal,
    enqueuedAt,
    operation,
    queueRun,
  } = options;

  // Already-superseded call: don't start the invoke at all.
  if (signal?.aborted) {
    return Promise.reject(createAbortError());
  }

  const operationId = operation?.id();

  return new Promise<LoreInvokeResult>((settleResolve, settleReject) => {
    // Every settle path funnels through these, so commandHandled is recorded
    // exactly once whichever path wins.
    let handledRecorded = false;
    const write = isRepositoryWriteCall(args.loreLibCall)
      ? beginRepositoryWrite()
      : undefined;
    const markHandled = (): void => {
      if (handledRecorded) return;
      handledRecorded = true;
      recordCommandHandled(args.commandId);
    };
    const resolve = (result: LoreInvokeResult): void => {
      markHandled();
      settleResolve(result);
    };
    const reject = (reason: unknown): void => {
      markHandled();
      settleReject(reason);
    };

    // Set once the promise settles (via successTag, COMPLETE, abort, or the
    // reply).
    let settled = false;
    // The subscription stays alive after an early (successTag) resolve so
    // trailing events still reach onEvent; whoever settles is responsible for
    // tearing it down. Guarded so it runs at most once.
    let unsubscribed = false;
    const teardown = (): void => {
      if (unsubscribed) return;
      unsubscribed = true;
      unsubscribe();
      if (signal) signal.removeEventListener("abort", onAbort);
    };

    // Fourth settle path: cancel main-side, then reject without waiting for
    // the reply (see the `signal` option comment for why waiting is wrong).
    // Stale events stop at teardown; whatever the zombie stream already
    // delivered is the caller's to discard on AbortError.
    const onAbort = (): void => {
      const reason = parseLoreCancelReason(signal?.reason);
      if (reason) window.api.loreCancel(args.commandId, reason);
      else window.api.loreCancel(args.commandId);
      if (reason === "superseded" && args.repositoryPath) {
        supersededCancels[args.commandId] = args.repositoryPath;
      }
      if (settled) return;
      settled = true;
      reject(createAbortError());
      teardown();
    };
    if (signal) signal.addEventListener("abort", onAbort);

    const unsubscribe = subscribeToCommand(args.commandId, (event) => {
      write?.touch();
      onEvent(event);
      if (settled) return;

      // Resolve early on a success tag, but don't unsubscribe — later events
      // must still reach onEvent (the reply tears down).
      if (successTags?.includes(event.tag as LoreEventTag)) {
        settled = true;
        resolve({ status: 0 });
        return;
      }

      // Resolve on the successful COMPLETE observed in-stream. COMPLETE is the
      // last event of the ordered stream, so every entry has already been
      // ingested by the time it fires — callers reading slice state on resolve
      // see the full result. COMPLETE is the terminal event, so tear down now.
      if (
        resolveOnComplete &&
        event.tag === LoreEventTag.COMPLETE &&
        event.data.status === 0
      ) {
        settled = true;
        resolve({ status: 0 });
        teardown();
      }
    });

    queueRun?.reportCommandId(args.commandId);
    window.api
      .loreInvoke({
        ...args,
        enqueuedAt: enqueuedAt ?? args.enqueuedAt,
        requestedAt: hiResNow(),
        // Spread only when known, so callers asserting exact args are unaffected.
        ...(operationId !== undefined && { operationId }),
      })
      .then((result) => {
        delete supersededCancels[args.commandId];
        if (settled) {
          teardown();
          return;
        }
        // resolveOnComplete + success: the invoke reply travels on a separate
        // IPC channel that can arrive BEFORE the streamed events, so resolving
        // on it would re-introduce the partial-read race. Waiting cannot hang:
        // main only reaches status 0 by reading a COMPLETE it already pushed to
        // the batcher, and batcher.flush() precedes the reply — so the event has
        // already been sent. The one exception is a send that fails to a
        // torn-down renderer, where nothing is left to resolve to anyway.
        if (resolveOnComplete && result.status === 0) {
          return;
        }
        teardown();
        if (result.status !== 0) {
          // A cancel that was requested by commandId (not through this call's
          // signal) still comes back marked; it is a supersession, not a
          // failure. status 0 + cancelled means the work finished before the
          // cancel landed — a real result, so it resolves below.
          reject(
            result.cancelled
              ? createAbortError()
              : Object.assign(
                  new Error(
                    result.errorMessage ??
                      errorFallback ??
                      "Lore command failed"
                  ),
                  { status: result.status },
                  result.status === LoreErrorCode.WOULD_BLOCK
                    ? { name: WOULD_BLOCK_ERROR_NAME }
                    : {}
                )
          );
        } else {
          resolve(result);
        }
      })
      .catch((err) => {
        delete supersededCancels[args.commandId];
        teardown();
        if (settled) return;
        reject(err);
      })
      .finally(() => write?.end());
  });
}
