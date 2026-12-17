// SPDX-FileCopyrightText: 2026 Epic Games, Inc.
// SPDX-License-Identifier: MIT

import { LoreEventTag } from "@lore-vcs/sdk/types/enums";
import { createAsyncThunk } from "@reduxjs/toolkit";
import { replaceActiveOperation } from "@renderer/observability/activeOperations";
import { openOperation } from "@renderer/observability/operation";
import {
  fromOperationRef,
  toOperationRef,
} from "@renderer/observability/operationRefs";
import {
  awaitLoreInvoke,
  createAbortError,
  isAbortError,
} from "@renderer/utils/awaitLoreInvoke";
import { cancelRepositoryScans } from "@renderer/utils/cancelRepositoryScans";
import { cancelSupersededStatusReads } from "@renderer/utils/cancelSupersededStatusReads";
import { classifyFilterExcludeEvent } from "@renderer/utils/classifyFilterExcludeEvent";
import { beginUnloadHandoff } from "@renderer/utils/deferredRepositoryUnload";
import { hashRepositoryPath } from "@renderer/utils/hashRepositoryPath";
import {
  isNotLoggedInStatusEvent,
  isUnauthenticatedStatusRevision,
} from "@renderer/utils/isNotLoggedInStatusEvent";
import { enqueueLoreCall, isSoleAwaiter } from "@renderer/utils/loreQueue";
import {
  cancelReads,
  isSameRepositoryPath,
  registerCancellableRead,
} from "@renderer/utils/loreReadCancellation";
import { markMarkdownImageRepositoryActivated } from "@renderer/utils/markdownImageGeneration";
import {
  getRepositoryRouteMountCount,
  isRepositoryRouteExited,
} from "@renderer/utils/repositoryRouteSession";
import { repositoryStatusKey } from "@renderer/utils/repositoryStatusKey";
import {
  getRepositoryWriteEpoch,
  hasPendingRepositoryWrite,
} from "@renderer/utils/repositoryWrites";
import { getStatusFilesSummary } from "@renderer/utils/statusFilesSummary";
import { isGrpcTransportLog } from "@shared/loreLogRelevance";
import { ulid } from "ulid";

import {
  createNotAuthenticatedError,
  interpretAuthEvents,
  isAuthlessError,
  isNoRemoteError,
  needsReauth,
} from "./authResult";
import { clearAuthIdentity } from "./clearAuthIdentity";
import { repositoryLoadReadsDone } from "./repositoryLoadReadsDone";
import { adoptRepositoryScopedState } from "../adoptRepositoryScopedState";
import { repositoryWriteInFlightSelector } from "../selectors/repositoryWriteInFlightSelector";
import { postWriteStatusReadVerified } from "../slices/branchesSlice";
import {
  setRepositoryVfsType,
  type SliceRepository,
} from "../slices/repositoriesSlice";

import type { RootState } from "../store";
import type {
  LoreAuthLocalUserInfoArgs,
  LoreAuthLoginInteractiveArgs,
  LoreAuthLoginWithTokenArgs,
  LoreRepositoryConfigGetArgs,
  LoreRepositoryInfoArgs,
  LoreRepositoryStatusArgs,
} from "@lore-vcs/sdk/types/args";
import type {
  LoreAuthUserTokenEvent,
  LoreEvent,
  LoreRepositoryConfigGetEvent,
  LoreRepositoryDataEvent,
  LoreRepositoryStatusFileEvent,
  LoreRepositoryStatusRevisionEvent,
} from "@lore-vcs/sdk/types/events";
import type { OperationHandle } from "@renderer/observability/operation";
import type {
  IpcStepChannel,
  OperationTrigger,
} from "@shared/observabilityOperations";

// The placeholder remotes the offline create flow writes (loreRepositoryCreate.ts).
// Lore stores remote_url host-only, so the repo-name path is not persisted.
// urcs:// is the legacy scheme used before revision 1135 (ref 21037), which
// switched the placeholder to lores:// and deliberately left existing repos
// unmigrated — so both spellings must still count as local-only.
const LOCAL_ONLY_REMOTE_URLS = ["lores://localhost", "urcs://localhost"];

export function isLocalOnlyRemoteUrl(remoteUrl: string): boolean {
  return LOCAL_ONLY_REMOTE_URLS.includes(
    remoteUrl.trim().toLowerCase().replace(/\/+$/, "")
  );
}

// Returns the ref for the thunk arg. An activating open becomes the active one,
// which the file tree marks first-visible; a non-activating load (import,
// clone) never paints the tree and must not supersede the open in progress.
export function openRepositoryOperation(
  trigger: OperationTrigger,
  activates = true
): string {
  const operation = openOperation("openRepository", trigger);
  if (activates) {
    replaceActiveOperation("openRepository", operation)?.supersededBy(
      operation
    );
  }
  return toOperationRef(operation);
}

// Without an operation the call is made directly, so its timing is unchanged.
function viaIpc<T>(
  operation: OperationHandle | undefined,
  channel: IpcStepChannel,
  call: () => Promise<T>
): Promise<T> {
  return operation ? operation.ipc(channel, call) : call();
}

// The file tree's paint settles an activating repository open; a refresh or a
// non-activating load (clone) has nothing to paint.
function settleLoaded(
  operation: OperationHandle | undefined,
  activates: boolean
): void {
  if (operation?.kind === "openRepository" && activates) {
    operation.settleWhenVisible("ok");
  } else {
    operation?.settle("ok");
  }
}

export async function readRepositoryConfig(
  repositoryPath: string,
  key: "remote_url" | "identity",
  operation?: OperationHandle
): Promise<string | undefined> {
  let value: string | undefined;
  await awaitLoreInvoke<LoreRepositoryConfigGetArgs>({
    operation,
    resolveOnComplete: true,
    args: {
      commandId: ulid(),
      loreLibCall: "repositoryConfigGet",
      repositoryPath,
      loreLibArgs: { key },
    },
    onEvent: (event) => {
      if (event.tag === LoreEventTag.REPOSITORY_CONFIG_GET) {
        value = (event as LoreRepositoryConfigGetEvent).data.value;
      }
    },
  });
  return value;
}

// Local-only means no server at all: no remote_url (lore repository create
// --offline), or the bare localhost placeholder the older offline create flow
// writes, in either scheme (LOCAL_ONLY_REMOTE_URLS).
// Anything else — a port on localhost, another host — has a server, so it takes
// the auth path and is authless only if that server reports no auth endpoint
// (see interpretAuthEvents). False on any other failure, for the same reason.
async function readLocalOnlyFromConfig(
  repositoryPath: string,
  operation?: OperationHandle
): Promise<boolean | undefined> {
  try {
    const remoteUrl = await readRepositoryConfig(
      repositoryPath,
      "remote_url",
      operation
    );
    return !remoteUrl?.trim() || isLocalOnlyRemoteUrl(remoteUrl);
  } catch (err) {
    return isNoRemoteError(err) ? true : undefined;
  }
}

export async function detectLocalOnlyFromConfig(
  repositoryPath: string,
  operation?: OperationHandle
): Promise<boolean> {
  return (await readLocalOnlyFromConfig(repositoryPath, operation)) ?? false;
}

// null only for a confirmed absent file (whole repository in view).
// undefined (keep the stored rules, as for any load that doesn't read them)
// when main couldn't read the file, when main's loaded repository isn't this
// one — LOAD_REPOSITORY leaves the previous one in place for a path without a
// metadata folder — or when the call failed.
async function readActiveViewRules(
  repositoryPath: string,
  operation: OperationHandle | undefined
): Promise<SliceRepository["activeViewRules"]> {
  try {
    const result = await viaIpc(operation, "getActiveViewRules", () =>
      window.api.getActiveViewRules()
    );
    if (result.repositoryPath !== repositoryPath) return undefined;
    if (result.status === "read") return result.rules;
    return result.status === "absent" ? null : undefined;
  } catch {
    return undefined;
  }
}

// undefined (keep the stored value) on any failure — this is a display-only
// signal (the file tree's cloud badge), not worth failing the load over.
async function readIsVirtualized(): Promise<SliceRepository["isVirtualized"]> {
  try {
    return (await window.api.getRepositoryPath()).isVirtualized;
  } catch {
    return undefined;
  }
}

// Not awaited: the instance list can take seconds. The IPC reply always lands
// after the load's fulfilled action has created the entry it updates.
function readVfsTypeInBackground(
  repositoryPath: string,
  dispatch: (action: ReturnType<typeof setRepositoryVfsType>) => unknown
): void {
  Promise.resolve()
    .then(() => window.api.getRepositoryVfsType())
    .then((result) => {
      if (result.repositoryPath !== repositoryPath) return;
      dispatch(
        setRepositoryVfsType({ repositoryPath, vfsType: result.vfsType })
      );
    })
    .catch(() => {});
}

let latestRequestId: string | null = null;
// The operation of latestRequestId's load: what a superseded activating load
// names as the one that took over. A handle, not a ref, because the winner may
// already have settled, which drops its ref.
let latestOperation: OperationHandle | undefined;

// Per-repository claim, read only by background loads (isSupersededLoad
// below), so background can never evict an activating load. Ordered by
// `seq`, assigned synchronously at dispatch rather than by whichever
// normalization happens to resolve last.
interface RepoClaim {
  requestId: string;
  seq: number;
  operation?: OperationHandle;
}
const latestRepoClaim: Record<string, RepoClaim> = Object.create(null);

// Repositories whose remote presence this session's detector confirmed, so a
// persisted false (possibly saved by an older, wrong detector) is rechecked
// once per session rather than on every refresh.
const remoteConfirmedThisSession: Record<string, true> = Object.create(null);

// Monotonic ordering token, assigned before any await so delayed
// normalization can't reorder claims. A reauth re-dispatch passes its
// parent's seq through _parentSeq instead of drawing a fresh one.
let nextDispatchSeq = 0;
// Foreground activations only. A guarded load whose activation IPC finishes after
// a foreground one began must not unload main: it restores the foreground winner.
let foregroundActivationSeq = 0;
let latestForegroundPath: string | null = null;

// Supersession state outlives a test, so one test's loads would supersede the next's.
export function resetLoreLoadRepositoryForTests(): void {
  latestRequestId = null;
  latestOperation = undefined;
  for (const key of Object.keys(latestRepoClaim)) delete latestRepoClaim[key];
  nextDispatchSeq = 0;
}

// The username drives the personal filter; the id is what branch creators are
// compared against.
interface AuthIdentity {
  user?: { id: string; name: string };
  preferredUsername?: string;
}

function identityFromToken(data: LoreAuthUserTokenEvent["data"]): AuthIdentity {
  return {
    user: data.id
      ? { id: data.id, name: data.name || data.preferredUsername || data.id }
      : undefined,
    preferredUsername: data.preferredUsername || undefined,
  };
}

// What the load reports for the repo entry's currentUser. null clears the
// stored one, undefined keeps it (see repositoriesSlice).
function resolveLoadedCurrentUser(
  isLocalOnly: boolean,
  identity: AuthIdentity | undefined,
  reauthenticated: boolean
): SliceRepository["currentUser"] {
  // No server, so no signed-in account to attribute.
  if (isLocalOnly) return null;
  if (identity) return identity.user ?? null;
  // A login ran but its identity couldn't be read back: whoever was stored
  // may be the account just replaced.
  return reauthenticated ? null : undefined;
}

interface RepositoryStatusResult {
  statusRevision: LoreRepositoryStatusRevisionEvent | null;
  statusFiles: LoreRepositoryStatusFileEvent[];
  ignoredPaths: string[];
  outOfViewPaths: string[];
  notLoggedIn: boolean;
}

// A read joined onto a noBlock run would fail with it, and a remote read
// joined onto a local one would miss the sign-in check, so keep them apart.
function statusQueueKey(
  repositoryPath: string,
  statusArgs: LoreRepositoryStatusArgs,
  noBlock: boolean,
  localStatus: boolean
): string {
  const key = repositoryStatusKey(repositoryPath, statusArgs);
  return `${key}${noBlock ? ":noBlock" : ""}${localStatus ? ":local" : ""}`;
}

// Dedup concurrent same-repo+args status reads onto one in-flight invoke.
async function runRepositoryStatus(
  repositoryPath: string,
  statusArgs: LoreRepositoryStatusArgs,
  isAuthless: boolean,
  isSuperseded: () => boolean,
  cancellable: boolean,
  operation: OperationHandle | undefined,
  noBlock: boolean,
  localStatus: boolean,
  signal: AbortSignal
): Promise<RepositoryStatusResult> {
  const key = statusQueueKey(repositoryPath, statusArgs, noBlock, localStatus);
  const commandId = ulid();

  return enqueueLoreCall<RepositoryStatusResult>(
    key,
    async (context) => {
      // A read can sit queued behind a saturated loreQueue, invisible to
      // cancelSupersededStatusReads (it registers only once started). Re-check
      // here, at start: a doomed read exits before invoking lore and frees its
      // slot in the same tick. Sole-awaiter guard as in the cancel trigger —
      // rejecting a run with queued same-key dupes would reject them with it.
      if (isSuperseded() && isSoleAwaiter(key)) {
        throw createAbortError();
      }

      // Registered so a newer load of this repository can cancel this read.
      // Only the run registers, never a joined caller, so the registry holds
      // one entry per invoke — what isSoleAwaiter is asked about. Skipped for
      // activate:false (background import) loads: isSuperseded() above still
      // catches them once a newer same-path load claims the repo slot, they
      // are just not actively aborted mid-read.
      const controller = new AbortController();
      const unregister = cancellable
        ? registerCancellableRead("repositoryStatus", {
            abort: (reason) => controller.abort(reason),
            repositoryPath,
            queueKey: key,
          })
        : undefined;
      try {
        let statusRevision: LoreRepositoryStatusRevisionEvent | null = null;
        const statusFiles: LoreRepositoryStatusFileEvent[] = [];
        const ignoredPaths: string[] = [];
        const outOfViewPaths: string[] = [];
        let notLoggedIn = false;
        let remoteUnauthenticated = false;

        // awaitLoreInvoke rejects on non-zero status. When unauthenticated,
        // repositoryStatus sets remoteUnauthenticated on the revision event and
        // completes normally, or on older lore emits a "not authenticated" LOG
        // and may complete non-zero. Swallow ONLY the LOG case so the reauth
        // re-dispatch can run; any other failure rejects.
        try {
          await awaitLoreInvoke<LoreRepositoryStatusArgs>({
            enqueuedAt: context?.enqueuedAt,
            queueRun: context?.run,
            signal: controller.signal,
            operation,
            // The invoke reply can beat the streamed events; resolving on it
            // would read statusRevision before REPOSITORY_STATUS_REVISION lands.
            resolveOnComplete: true,
            args: {
              commandId,
              loreLibCall: "repositoryStatus",
              repositoryPath,
              ...((noBlock || localStatus) && {
                loreGlobalArgs: {
                  ...(noBlock && { noBlock: true }),
                  ...(localStatus && { local: true }),
                },
              }),
              loreLibArgs: statusArgs,
            },
            onEvent: (event) => {
              if (event.tag === LoreEventTag.REPOSITORY_STATUS_REVISION) {
                statusRevision = event as LoreRepositoryStatusRevisionEvent;
                if (
                  !isAuthless &&
                  isUnauthenticatedStatusRevision(event, { local: localStatus })
                ) {
                  remoteUnauthenticated = true;
                }
              } else if (event.tag === LoreEventTag.REPOSITORY_STATUS_FILE) {
                statusFiles.push(event as LoreRepositoryStatusFileEvent);
              } else if (event.tag === LoreEventTag.FILTER_EXCLUDE) {
                // SDK emits FILTER_EXCLUDE (not PATH_IGNORE, despite an
                // out-of-date docstring) for view/ignore-excluded paths.
                const excluded = classifyFilterExcludeEvent(event);
                if (excluded) {
                  (excluded.isOutOfView ? outOfViewPaths : ignoredPaths).push(
                    excluded.path
                  );
                }
              } else if (
                // Authless repos expect a "not authenticated" log; reauth has
                // nothing to log into, so don't treat it as a login error.
                !isAuthless &&
                isNotLoggedInStatusEvent(event)
              ) {
                notLoggedIn = true;
              }
            },
          });
          if (remoteUnauthenticated) notLoggedIn = true;
        } catch (err) {
          // notLoggedIn encodes "!isAuthless and a not-authenticated LOG was
          // seen". Swallow only that case; a genuine status failure still
          // rejects. AbortError rethrows even then — a not-authenticated LOG
          // can arrive before the cancel, and swallowing would walk this
          // cancelled loser into the reauth re-dispatch (interactive login
          // included) before its result is discarded as superseded.
          if (!notLoggedIn || isAbortError(err)) {
            throw err;
          }
        }

        return {
          statusRevision,
          statusFiles,
          ignoredPaths,
          outOfViewPaths,
          notLoggedIn,
        };
      } finally {
        unregister?.();
      }
    },
    // minIntervalMs: 0 — status must never be served stale; in-flight dedup only.
    // signal drops only the queued entry: a started run is shared by joiners.
    {
      minIntervalMs: 0,
      force: false,
      scope: repositoryPath,
      operation,
      signal,
      activity: {
        id: commandId,
        command: "repositoryStatus",
        repositoryPath,
        trigger: "background",
      },
    }
  );
}

export const loreLoadRepository = createAsyncThunk<
  SliceRepository & { currentUserOrgName?: string },
  {
    path?: string;
    authToken?: string;
    forceCheckAuth?: boolean;
    showProgress?: boolean;
    // A refresh the user did not ask for, so its failure has no UI of its own.
    // Never infer from a missing showProgress — see backgroundFailureMiddleware.
    background?: boolean;
    // Applies the route-exit guard without background's silent-failure semantics (watcher reloads).
    respectRouteExit?: boolean;
    // Lets a background load open the browser login; only app launch needs it.
    allowInteractiveLogin?: boolean;
    statusArgs?: LoreRepositoryStatusArgs;
    // Reject with WouldBlockError rather than wait for another process.
    noBlock?: boolean;
    // Read status from local data only. Such a read never reaches the server,
    // so it cannot detect a signed-out session; never use it for an open.
    localStatus?: boolean;
    // Set when creating a local-only (offline, no remote) repo. Persisted so
    // subsequent loads keep treating it as local-only.
    localOnly?: boolean;
    // False = refresh the list entry without making the repo active (skip
    // lastLoadedRepositoryHash, FS watcher switch, conflict banner). Used by import.
    activate?: boolean;
    // The user picked this folder from the import dialog. Read by
    // repositoryImportAlertMiddleware; `activate: false` can't stand in for it
    // because plain background refreshes are non-activating too.
    isImport?: boolean;
    // Ref of the operation this load runs for (toOperationRef).
    operation?: string;
    // The operation spans more work than this load, so the caller settles it.
    // Supersession is still marked here.
    operationSettledByCaller?: boolean;
    _parentRequestId?: string;
    // The parent's dispatch-ordering seq, carried through so the reauth
    // re-dispatch keeps it instead of drawing a fresh (newer) one.
    _parentSeq?: number;
  }
>(
  "lore/loadRepository",
  async (
    {
      path: rawRepositoryPath,
      authToken,
      forceCheckAuth,
      background,
      respectRouteExit,
      allowInteractiveLogin,
      statusArgs,
      noBlock = false,
      localStatus = false,
      localOnly,
      activate,
      operation: operationRef,
      operationSettledByCaller,
      _parentRequestId,
      _parentSeq,
    },
    thunkAPI
  ) => {
    const operation = fromOperationRef(operationRef);
    const guardRouteExit = Boolean(background || respectRouteExit);
    try {
      // Only top-level, activating dispatches advance the latest request
      // cursor. Internal re-dispatches pass _parentRequestId and inherit the
      // parent's ID so a concurrent switch can still win. activate:false is
      // background data refresh for a specific repo, not a competing user
      // intent — advancing the cursor for one would wrongly supersede a real
      // activating load of a different repository that started concurrently.
      if (activate !== false && !_parentRequestId) {
        latestRequestId = thunkAPI.requestId;
        latestOperation = operation;
      }

      // Inner reauth re-dispatches inherit the parent's id and seq, so they
      // count as the same logical load for ordering purposes as the dispatch
      // that spawned them. Assigned before the normalization await below, so
      // dispatchSeq reflects dispatch order, not normalization order.
      const effectiveRequestId = _parentRequestId ?? thunkAPI.requestId;
      const dispatchSeq = _parentSeq ?? ++nextDispatchSeq;

      if (!rawRepositoryPath) {
        throw new Error("Invalid repository path");
      }

      // Canonicalise on disk before this path becomes a list key. Clone/create/
      // card-click pass a verbatim path while the [ALT] menu route realpaths it;
      // hashing the two forms would create duplicate entries for one repo.
      // Routing every load through the same realpath here keys them identically.
      // Falls back to the raw path if the repo no longer exists.
      const repositoryPath = await viaIpc(
        operation,
        "normalizeRepositoryPath",
        () => window.api.normalizeRepositoryPath(rawRepositoryPath)
      );

      const repositoryKey = hashRepositoryPath(repositoryPath);

      // Claim by dispatch order regardless of activate, so a later activating
      // dispatch beats an earlier background one and that background load can
      // later detect it and back off. Only background reads this claim below.
      const currentRepoClaim = latestRepoClaim[repositoryKey];
      if (!currentRepoClaim || dispatchSeq > currentRepoClaim.seq) {
        latestRepoClaim[repositoryKey] = {
          requestId: effectiveRequestId,
          seq: dispatchSeq,
          operation,
        };
      }

      // Activating: superseded only by a newer activating dispatch
      // (latestRequestId, unchanged) — never by a background claim, since
      // background never does the watcher switch/navigation and letting it
      // "win" would silently drop the user's action. Background: superseded
      // by whoever holds this repository's claim, activating or background.
      const isSupersededLoad = (): boolean =>
        activate !== false
          ? latestRequestId !== effectiveRequestId
          : latestRepoClaim[repositoryKey]?.requestId !== effectiveRequestId;

      // The winner is whoever isSupersededLoad compared against. A winner with
      // no operation leaves nothing to name, so the loser is only cancelled.
      const markSuperseded = (): void => {
        if (!operation) return;
        const winner =
          activate !== false
            ? latestOperation
            : latestRepoClaim[repositoryKey]?.operation;
        if (winner && winner !== operation) operation.supersededBy(winner);
        else operation.settle("cancelled");
      };

      const effectiveStatusArgs = statusArgs ?? {
        staged: true,
        // FS scan is on-demand (see loreRepositoryScan + scanRepositoryMiddleware);
        // a full scan here blocks the load on medium/large repos.
        scan: false,
      };

      // Switching repositories supersedes the previous repository's long reads —
      // their results are worthless here, yet they'd hold loreQueue keys and
      // koffi slots the new repository's reads then wait on. Skipped for
      // activate:false list refreshes and inner reauth re-dispatches, which must
      // not cancel the active repository's reads. All cancels are gated on
      // latestRequestId so a stale load (A in A→B→C) that resumes after C
      // registered its reads does not cancel C's legitimate reads.
      if (activate !== false && !_parentRequestId) {
        if (latestRequestId === thunkAPI.requestId) {
          const isOtherRepository = (read: { repositoryPath: string }) =>
            !isSameRepositoryPath(read.repositoryPath, repositoryPath);
          cancelReads("branchList", isOtherRepository);
          cancelReads("revisionHistory", isOtherRepository);
          cancelRepositoryScans(
            (thunkAPI.getState() as RootState).repositories.list,
            isOtherRepository
          );

          // A refusable load must not cancel reads that would have completed.
          if (!noBlock) {
            cancelSupersededStatusReads(
              repositoryPath,
              statusQueueKey(
                repositoryPath,
                effectiveStatusArgs,
                false,
                localStatus
              )
            );
          }
        }
      }

      // Seed isAuthless from the persisted entry; forced checks below
      // overwrite it so remote changes are re-evaluated.
      const initialState = thunkAPI.getState() as RootState;
      const persistedEntry =
        initialState.repositories.list[hashRepositoryPath(repositoryPath)];
      let isAuthless = persistedEntry?.isAuthless === true;

      // A persisted true is reused; a persisted false is re-detected because
      // older builds saved false for repositories with no remote.
      let isLocalOnly: boolean;
      if (localOnly !== undefined) {
        isLocalOnly = localOnly;
      } else if (persistedEntry?.isLocalOnly) {
        isLocalOnly = true;
      } else if (persistedEntry && remoteConfirmedThisSession[repositoryKey]) {
        isLocalOnly = false;
      } else {
        const detected = await readLocalOnlyFromConfig(
          repositoryPath,
          operation
        );
        isLocalOnly = detected ?? false;
        // An inconclusive read (undefined) stays retryable.
        if (detected === false)
          remoteConfirmedThisSession[repositoryKey] = true;
        // Before any auth call: a browser sign-in can't be undone.
        if (isSupersededLoad()) {
          markSuperseded();
          return thunkAPI.rejectWithValue("superseded");
        }
        if (thunkAPI.signal.aborted) throw createAbortError();
      }

      // Local-only repos have no auth endpoint; skip the auth call entirely.
      if (isLocalOnly) {
        isAuthless = true;
      }

      let identityFromAuth: AuthIdentity | undefined;
      // A login may have switched accounts, so the persisted identity is stale.
      let reauthenticated = false;
      const runLogin = async (): Promise<void> => {
        try {
          if (authToken) {
            await awaitLoreInvoke<LoreAuthLoginWithTokenArgs>({
              operation,
              args: {
                commandId: ulid(),
                loreLibCall: "authLoginWithToken",
                repositoryPath: repositoryPath,
                loreLibArgs: {
                  token: authToken,
                  tokenType: "api-key",
                },
              },
            });
          } else {
            await awaitLoreInvoke<LoreAuthLoginInteractiveArgs>({
              operation,
              args: {
                commandId: ulid(),
                loreLibCall: "authLoginInteractive",
                repositoryPath: repositoryPath,
                loreLibArgs: {
                  noBrowser: false,
                },
              },
            });
          }
        } catch (loginErr) {
          // Reached when the authless COMPLETE never made it into authEvents
          // (the reply can beat the stream, and awaitLoreInvoke unsubscribes on
          // it), so the login is what reports it. Load as authless; rethrow a
          // real login failure.
          if (!isAuthlessError(loginErr)) throw loginErr;
          isAuthless = true;
        }
      };
      if (forceCheckAuth && !isLocalOnly) {
        const authEvents: LoreEvent[] = [];
        try {
          await awaitLoreInvoke<LoreAuthLocalUserInfoArgs>({
            operation,
            // The reply can beat the streamed events; resolving on it would drop
            // the token and force a needless browser login.
            resolveOnComplete: true,
            args: {
              commandId: ulid(),
              loreLibCall: "authLocalUserInfo",
              repositoryPath: repositoryPath,
              loreLibArgs: { withIdentityToken: true },
            },
            onEvent: (event) => {
              // Bound the buffer to events interpretAuthEvents consumes: COMPLETE
              // (status, no-auth-endpoint), AUTH_USER_TOKEN (token), and the gRPC LOG
              // for the silent authless case.
              if (
                event.tag === LoreEventTag.COMPLETE ||
                event.tag === LoreEventTag.AUTH_USER_TOKEN ||
                isGrpcTransportLog(event)
              ) {
                authEvents.push(event);
              }
            },
          });
        } catch {
          // authLocalUserInfo completes with non-zero status for explicit
          // authless repos; events are still streamed and interpreted below.
        }

        const authResult = interpretAuthEvents(authEvents);
        // Promote to the outer flag so downstream calls honour it too.
        isAuthless = authResult.isAuthless;
        const shouldReauth = needsReauth(authResult);

        // Capture the identity now to avoid a second authLocalUserInfo call later
        if (!shouldReauth && authResult.tokenEvent) {
          identityFromAuth = identityFromToken(authResult.tokenEvent.data);
        }

        // Never steal focus with a login the user didn't ask for. Accepted limit:
        // this also skips the login's authless fallback (see runLogin's catch).
        if (
          shouldReauth &&
          !authToken &&
          background &&
          !allowInteractiveLogin
        ) {
          throw createNotAuthenticatedError();
        }

        if (shouldReauth) {
          reauthenticated = true;
          // The browser flow reuses the rejected token, repeating the denial.
          if (!authToken && authResult.notAuthorized) {
            await clearAuthIdentity({
              repositoryPath,
              userId: authResult.tokenEvent?.data.id,
            });
          }
          await runLogin();
        }
      }

      const state = thunkAPI.getState() as RootState;
      const existing =
        state.repositories.list[hashRepositoryPath(repositoryPath)];

      // Carry forward fileCount so the slice's full-entry overwrite doesn't
      // drop it and the count middleware can skip the recount on next load.
      const fileCount: number | undefined = existing?.fileCount;

      // serverUrl is static — only fetch on first load. Skip local-only repos:
      // their remote is a placeholder, so repositoryInfo would try to dial it.
      // Names are opaque; no org is extracted, so orgName stays null.
      const orgName: string | null = null;
      let serverUrl: string | null = existing?.serverUrl ?? null;
      // Creator user id; resolved to a username later for Personal grouping.
      let creator: string | undefined = existing?.creator;
      // The repo's own name, preferred over the folder basename so the Local list
      // matches the Remote list (a clone's folder drops the prefix).
      let repositoryFullName: string | undefined;
      // Default branch: same "read once, carry forward" rule as serverUrl,
      // except the read retries on every load until it succeeds once — a repo
      // known before this field existed, or a failed first repositoryInfo call,
      // must not stay on the "main" fallback forever.
      let defaultBranch: string | undefined = existing?.defaultBranch;
      let defaultBranchName: string | undefined = existing?.defaultBranchName;

      // First load only; assigns serverUrl/creator/repositoryFullName/
      // defaultBranch/defaultBranchName above.
      let earlyReadsAbort = new AbortController();
      const fetchRepositoryInfo = async (): Promise<void> => {
        // Local-only repos have no server to ask (repositoryInfo would dial the
        // placeholder remote), but Lore's own offline create always names the
        // first branch "main" (lore-revision/repository/create.rs, confirmed by
        // QA) — not a guessed fallback. No id: there is no call that gives us
        // one without a remote.
        if (isLocalOnly) {
          defaultBranchName ??= "main";
          return;
        }
        if (existing && existing.defaultBranchName !== undefined) {
          return;
        }
        try {
          let repositoryDataEvent: LoreRepositoryDataEvent | null = null;

          await awaitLoreInvoke<LoreRepositoryInfoArgs>({
            operation,
            signal: earlyReadsAbort.signal,
            args: {
              commandId: ulid(),
              loreLibCall: "repositoryInfo",
              repositoryPath,
              loreLibArgs: {},
            },
            onEvent: (event) => {
              if (event.tag === LoreEventTag.REPOSITORY_DATA) {
                repositoryDataEvent = event as LoreRepositoryDataEvent;
              }
            },
          });

          if (repositoryDataEvent) {
            const repoData = (repositoryDataEvent as LoreRepositoryDataEvent)
              .data;
            creator = String(repoData.creator) || undefined;
            serverUrl = repoData.remoteUrl || null;
            repositoryFullName = String(repoData.name) || undefined;
            defaultBranch = String(repoData.defaultBranch) || undefined;
            defaultBranchName = String(repoData.defaultBranchName) || undefined;
          }
        } catch {
          // repositoryInfo failing is non-fatal — serverUrl/name stay unset
        }
      };

      // Signed-in identity: the username for the personal filter, the user for
      // this repo's entry. Skip if both are already known or the repo is
      // authless. Reuses the forceCheckAuth token when present to avoid a call.
      // undefined = not looked up or the lookup failed; an identity without a
      // user = looked up and nobody is signed in.
      const fetchCurrentIdentity = async (): Promise<
        AuthIdentity | undefined
      > => {
        // Ahead of the already-known check: a forced auth pass just resolved the
        // live identity for free, and it's the only signal that catches a
        // re-login as a different user.
        if (identityFromAuth?.user || identityFromAuth?.preferredUsername) {
          return identityFromAuth;
        }
        if (isAuthless) {
          return undefined;
        }
        // Requires the id too, so an entry restored from before it was stored
        // resolves once.
        if (
          !reauthenticated &&
          state.repositories.currentUserOrgName &&
          existing?.currentUser
        ) {
          return undefined;
        }
        try {
          let userTokenEvent: LoreAuthUserTokenEvent | null = null;

          await awaitLoreInvoke<LoreAuthLocalUserInfoArgs>({
            operation,
            // The reply can beat the token event; resolving on it would report
            // nobody signed in.
            resolveOnComplete: true,
            args: {
              commandId: ulid(),
              loreLibCall: "authLocalUserInfo",
              repositoryPath,
              loreLibArgs: { withIdentityToken: true },
            },
            onEvent: (event) => {
              if (event.tag === LoreEventTag.AUTH_USER_TOKEN) {
                userTokenEvent = event as LoreAuthUserTokenEvent;
              }
            },
          });

          return userTokenEvent
            ? identityFromToken((userTokenEvent as LoreAuthUserTokenEvent).data)
            : {};
        } catch {
          // Non-fatal — personal filter stays empty until a remote repo is loaded
          return undefined;
        }
      };

      // Static like serverUrl, so read once. A failed read stays unset and is
      // retried next load; until then authors fall back to "You".
      const fetchLocalIdentity = async (): Promise<string | undefined> => {
        if (!isLocalOnly) return undefined;
        if (existing?.localIdentity) return existing.localIdentity;
        try {
          return (
            (await readRepositoryConfig(
              repositoryPath,
              "identity",
              operation
            )) || undefined
          );
        } catch {
          return undefined;
        }
      };

      const startReads = () =>
        Promise.all([
          fetchRepositoryInfo(),
          viaIpc(operation, "getPathBasename", () =>
            window.api.getPathBasename(repositoryPath)
          ),
          fetchCurrentIdentity(),
          fetchLocalIdentity(),
        ]);
      // Auth is already settled here, so the secondary reads overlap the
      // status read instead of following it. Skipped otherwise: a not-logged-in
      // status re-dispatches with auth, and these calls would be wasted.
      const early = forceCheckAuth || isAuthless;
      let earlyReads = early ? startReads() : undefined;
      earlyReads?.catch(() => {});

      let writeEpochAtRead = getRepositoryWriteEpoch();
      let writePendingAtRead = hasPendingRepositoryWrite();
      const readStatus = async (): Promise<RepositoryStatusResult> => {
        writeEpochAtRead = getRepositoryWriteEpoch();
        writePendingAtRead = hasPendingRepositoryWrite();
        try {
          return await runRepositoryStatus(
            repositoryPath,
            effectiveStatusArgs,
            isAuthless,
            isSupersededLoad,
            activate !== false,
            operation,
            noBlock,
            localStatus,
            thunkAPI.signal
          );
        } catch (err) {
          earlyReadsAbort.abort();
          // A newer load cancelled this read; its result was never wanted.
          if (isAbortError(err) && isSupersededLoad()) markSuperseded();
          throw err;
        }
      };
      let status = await readStatus();

      // Lore can call a session valid (an unexpired token, or an untried
      // refresh token) that the server still refuses, e.g. a revoked token, so
      // the forced pass skipped the login. Offer it once; never loop.
      if (
        status.notLoggedIn &&
        forceCheckAuth &&
        !reauthenticated &&
        !isAuthless
      ) {
        // The early reads ran on the refused session; their results are stale.
        earlyReadsAbort.abort();
        if (!authToken && background && !allowInteractiveLogin) {
          throw createNotAuthenticatedError();
        }
        if (thunkAPI.signal.aborted) throw createAbortError();
        // A newer load does not abort this one; don't open a login for a
        // repository the user has left.
        if (isSupersededLoad()) {
          markSuperseded();
          return thunkAPI.rejectWithValue("superseded");
        }
        reauthenticated = true;
        // The token event's identity belongs to the refused session.
        identityFromAuth = undefined;
        await runLogin();
        earlyReadsAbort = new AbortController();
        earlyReads = startReads();
        earlyReads.catch(() => {});
        status = await readStatus();
      }
      let { statusRevision, statusFiles, ignoredPaths, outOfViewPaths } =
        status;
      const { notLoggedIn } = status;

      if (notLoggedIn && !forceCheckAuth) {
        if (thunkAPI.signal.aborted) throw createAbortError();
        // Re-dispatch with forceCheckAuth to handle authentication
        const reauth = thunkAPI.dispatch(
          loreLoadRepository({
            path: repositoryPath,
            authToken,
            forceCheckAuth: true,
            // This pass decides on the browser login, so it needs both flags.
            background,
            respectRouteExit,
            allowInteractiveLogin,
            statusArgs,
            noBlock,
            activate,
            operation: operationRef,
            operationSettledByCaller,
            _parentRequestId: thunkAPI.requestId,
            _parentSeq: dispatchSeq,
          })
        );
        // The re-dispatch has its own controller; unforwarded, an abort would
        // still let it activate the repository.
        const abortReauth = () => reauth.abort();
        thunkAPI.signal.addEventListener("abort", abortReauth);
        try {
          return await reauth.unwrap();
        } catch (err) {
          // unwrap() throws the rejected payload; pass "superseded" through.
          if (err === "superseded") return thunkAPI.rejectWithValue(err);
          throw err;
        } finally {
          thunkAPI.signal.removeEventListener("abort", abortReauth);
        }
      }

      // Reaching here with notLoggedIn means the reauth re-dispatch already ran
      // (forceCheckAuth is true) and the repo still reports "not authenticated".
      // Auth genuinely failed — surface that instead of the misleading
      // missing-revision error below.
      if (notLoggedIn) {
        earlyReadsAbort.abort();
        throw createNotAuthenticatedError();
      }

      if (!statusRevision) {
        earlyReadsAbort.abort();
        throw new Error(
          "Lore reported the repository status without a current revision"
        );
      }

      const [, basename, identity, localIdentity] = await (earlyReads ??
        startReads());
      // Prefer the repository's own name (matches the Remote list); fall back to
      // the persisted name on reopen, then the folder basename (local-only repos).
      const repositoryName =
        repositoryFullName ?? existing?.repositoryName ?? basename;

      // Bail out if a newer load has arrived while we were awaiting — prevents
      // stale thunks (activating or background) from overwriting the watcher,
      // or this repository's slice entry, with superseded data.
      if (isSupersededLoad()) {
        markSuperseded();
        return thunkAPI.rejectWithValue("superseded");
      }
      // An aborted load must not reopen the repository.
      if (thunkAPI.signal.aborted) throw createAbortError();
      // Skip the FS-watcher switch for non-activating loads (import).
      let activeViewRules: SliceRepository["activeViewRules"];
      let isVirtualized: SliceRepository["isVirtualized"];
      if (activate !== false) {
        // A post-write refresh that outlived its route must not reopen the
        // repository main unloaded.
        if (guardRouteExit && isRepositoryRouteExited()) {
          return thunkAPI.rejectWithValue("superseded");
        }
        // The replacement is about to be activated in main: a deferred unload
        // of the previous repository must not fire from here on.
        const handoff = beginUnloadHandoff();
        // The old repository's guarded write must finish before main switches.
        const waitedForWrite = await handoff.writesSettled(() =>
          repositoryWriteInFlightSelector(thunkAPI.getState() as RootState)
        );
        if (guardRouteExit && isRepositoryRouteExited()) {
          handoff.restore();
          return thunkAPI.rejectWithValue("superseded");
        }
        // A newer or aborted load must not switch main while this one waited.
        if (isSupersededLoad()) {
          handoff.restore();
          markSuperseded();
          return thunkAPI.rejectWithValue("superseded");
        }
        if (thunkAPI.signal.aborted) {
          handoff.restore();
          throw createAbortError();
        }
        // The status read predates a write that finished, even if the handoff
        // had nothing left to wait for.
        if (
          waitedForWrite ||
          writePendingAtRead ||
          getRepositoryWriteEpoch() !== writeEpochAtRead
        ) {
          try {
            ({ statusRevision, statusFiles, ignoredPaths, outOfViewPaths } =
              await runRepositoryStatus(
                repositoryPath,
                effectiveStatusArgs,
                isAuthless,
                isSupersededLoad,
                true,
                operation,
                noBlock,
                localStatus,
                thunkAPI.signal
              ));
          } catch (err) {
            handoff.restore();
            throw err;
          }
          if (!statusRevision) {
            handoff.restore();
            throw new Error(
              "Lore reported the repository status without a current revision"
            );
          }
          if (isSupersededLoad()) {
            handoff.restore();
            markSuperseded();
            return thunkAPI.rejectWithValue("superseded");
          }
          if (thunkAPI.signal.aborted) {
            handoff.restore();
            throw createAbortError();
          }
          if (guardRouteExit && isRepositoryRouteExited()) {
            handoff.restore();
            return thunkAPI.rejectWithValue("superseded");
          }
          thunkAPI.dispatch(postWriteStatusReadVerified());
        }
        // Scan starts after any post-write re-read so it cannot predate the write.
        // No Lore call follows, so the open scan can overlap the rest of the load
        // without its exclusive lock blocking this load's reads. A reauth parent
        // never gets here: it returns its re-dispatch's result above.
        if (!statusArgs) {
          thunkAPI.dispatch(
            repositoryLoadReadsDone({
              requestId: effectiveRequestId,
              repositoryPath,
              repositoryId: (
                statusRevision as LoreRepositoryStatusRevisionEvent
              ).data.repository,
              hasConflict: getStatusFilesSummary(statusFiles.map((e) => e.data))
                .hasConflict,
            })
          );
        }
        // Main refuses a path without a repository marker; fulfilling anyway would
        // list and navigate to a repository main never loaded.
        let activated = false;
        if (!guardRouteExit) {
          foregroundActivationSeq += 1;
          latestForegroundPath = repositoryPath;
        }
        const activationSeqAtSend = foregroundActivationSeq;
        const mountCountAtSend = getRepositoryRouteMountCount();
        try {
          activated = await viaIpc(operation, "loadRepository", () =>
            window.api.loadRepository(repositoryPath)
          );
        } catch (err) {
          handoff.restore();
          throw err;
        }
        if (!activated) {
          handoff.restore();
          throw new Error(`Could not open ${repositoryPath} as a repository`);
        }
        // A foreground open that began during the IPC owns main now, even if
        // its route already mounted and cleared the exit flag; put it back.
        // Skipped when the replacement's route mounted and exited again: it is closed,
        // not to be restored, and falls through to the exit rollback below. A's own
        // exit does not count: only a mount after the send can be the replacement's.
        if (
          guardRouteExit &&
          foregroundActivationSeq !== activationSeqAtSend &&
          !(
            getRepositoryRouteMountCount() !== mountCountAtSend &&
            isRepositoryRouteExited()
          )
        ) {
          let settled = false;
          try {
            if (latestForegroundPath) {
              const recoverySeq = foregroundActivationSeq;
              await window.api.loadRepository(latestForegroundPath);
              // A foreground open that activated during the recovery IPC may
              // have been overwritten by it; the newest open must own main.
              if (
                foregroundActivationSeq !== recoverySeq &&
                latestForegroundPath
              ) {
                await window.api.loadRepository(latestForegroundPath);
              }
            }
            // The replacement can close while main validates the recovery;
            // main may have handled its unload first, so redo it behind any write.
            if (isRepositoryRouteExited()) {
              settled = true;
              if (!handoff.rollback()) {
                await window.api.unloadRepository();
              }
            }
          } finally {
            if (!settled) {
              handoff.commit();
            }
          }
          return thunkAPI.rejectWithValue("superseded");
        }
        // The route can exit while the activation IPC is pending; undo it
        // behind any write the exit is still waiting on.
        if (guardRouteExit && isRepositoryRouteExited()) {
          if (!handoff.rollback()) {
            await window.api.unloadRepository();
          }
          return thunkAPI.rejectWithValue("superseded");
        }
        handoff.commit();
        markMarkdownImageRepositoryActivated(repositoryPath);
        adoptRepositoryScopedState(thunkAPI.dispatch);
        // After the switch: main only reads the repository it has loaded.
        activeViewRules = await readActiveViewRules(repositoryPath, operation);
        isVirtualized = await readIsVirtualized();
      }
      // Route exit during the reads unloads main without invalidating this
      // load; fulfilling would clear the unloaded-session gate.
      if (activate !== false && guardRouteExit && isRepositoryRouteExited()) {
        return thunkAPI.rejectWithValue("superseded");
      }
      // Same guard again: a newer load can start during the reads above.
      if (isSupersededLoad()) {
        markSuperseded();
        return thunkAPI.rejectWithValue("superseded");
      }

      const statusFileData = statusFiles.map((e) => e.data);
      if (!operationSettledByCaller) {
        settleLoaded(operation, activate !== false);
      }
      if (activate !== false) {
        readVfsTypeInBackground(repositoryPath, thunkAPI.dispatch);
      }
      return {
        id: (statusRevision as LoreRepositoryStatusRevisionEvent).data
          .repository,
        repositoryPath,
        repositoryName,
        statusRevision: (statusRevision as LoreRepositoryStatusRevisionEvent)
          .data,
        statusFiles: statusFileData,
        ignoredPaths,
        outOfViewPaths,
        activeViewRules,
        isVirtualized,
        orgName,
        serverUrl,
        creator,
        defaultBranch,
        defaultBranchName,
        isAuthless,
        fileCount,
        isLocalOnly,
        localIdentity,
        currentUserOrgName: identity?.preferredUsername,
        currentUser: resolveLoadedCurrentUser(
          isLocalOnly,
          identity,
          reauthenticated
        ),
      };
    } catch (err) {
      // No-op when the operation already settled or was superseded.
      if (!operationSettledByCaller) {
        operation?.settle(isAbortError(err) ? "cancelled" : "error");
      }
      throw err;
    }
  }
);
