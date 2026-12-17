// SPDX-FileCopyrightText: 2026 Epic Games, Inc.
// SPDX-License-Identifier: MIT

// In-process adapter that satisfies the branch-visualizer's IIpcProvider
// seam: command short-circuits, event synthesis, tip-confirm poll, and
// hidden defer/replay — all running in the host's React process.
//
// Data reads use `bridge.data` (replay-1 subscriptions); mutations and
// streaming fetches use `bridge.commands`. The legacy `bridge.repository`
// and `bridge.lore` namespaces are not consumed.

import {
  BRANCH_PUSHED_COMMAND_PREFIX,
  createBranchSetSync,
} from "./branchSetSync";
import { createCommandRouter } from "./commandRouter";
import {
  createArchiveBranchHandler,
  createRevisionSyncHandler,
} from "./mutations";
import { createRevisionByHashIndex } from "./revisionByHashIndex";
import {
  createBranchInfoHandler,
  createBranchListHandler,
  createPersonalIdsGate,
  createRevisionHistoryHandler,
  type BranchListHandlerResult,
  type CategoryWait,
  type RevisionHistoryHandlerResult,
} from "./shortCircuits";
import { LORE_EVENT_CHANNEL, PLATFORM_EVENT_CHANNEL } from "./upstreamTags";
import {
  createProbeLimiter,
  createRevisionInfoHandler,
  createUserInfoHandler,
} from "./userRevisionInfo";

import type { BranchSetSync } from "./branchSetSync";
import type { CommandHandler, CommandRouter } from "./commandRouter";
import type { RevisionByHashIndex } from "./revisionByHashIndex";
import type { UpstreamEvent } from "./upstreamEvents";
import type { UserInfoHandlerResult } from "./userRevisionInfo";
import type {
  IIpcProvider,
  IpcCallbackPayload,
  LoreCallbackPayload,
  LoreEvent,
  PlatformCallbackPayload,
} from "@lore-vcs/branch-visualizer";
import type {
  Disposable,
  PluginData,
  PluginCommandsNamespace,
  PluginEvents,
  Branch,
  Revision,
  StreamHandle,
} from "@lore-vcs/desktop-plugins-sdk";

// Narrow deps interface — only the bridge surfaces the adapter actually
// consumes. Wave 3 rewires the page against this shape.
export interface HostIpcProviderDeps {
  data: Pick<PluginData, "get" | "on">;
  commands: Pick<PluginCommandsNamespace, "call" | "stream">;
  events?: Pick<PluginEvents, "on">;
  log(level: string, args: unknown[]): void;
}

// A reserved position in the platform-emit FIFO. Async producers (the
// post-commit tip-confirm poll, hidden defer/replay) reserve a slot at
// trigger time and fill it once their payload resolves, holding order
// ahead of later synchronous events.
interface PlatformSlot {
  ready: boolean;
  params: PlatformCallbackPayload | null;
}

export class HostIpcProvider implements IIpcProvider {
  private readonly deps: HostIpcProviderDeps;
  private callback: ((payload: IpcCallbackPayload) => void) | null = null;
  private hidden = false;
  private readonly pendingPlatform: PlatformSlot[] = [];
  // Command-name (LoreCommands value) → handler. User-controlled-adjacent
  // keys are enum values, but Object.create(null) keeps the router's
  // lookup free of prototype-name collisions.
  private readonly handlers: Record<string, CommandHandler> =
    Object.create(null);
  private readonly router: CommandRouter;
  // Branch-set diff → platform-event synthesis, driven by
  // data.on("repository.branches"). Created in init(), torn down in dispose().
  private branchSetSync: BranchSetSync | null = null;
  private branchesSub: Disposable | null = null;
  private personalIdsSub: Disposable | null = null;
  private personalReadySub: Disposable | null = null;
  private remoteEnabledSub: Disposable | null = null;
  private lastRemoteEnabled: boolean | undefined;
  private remoteScopeSub: Disposable | null = null;
  private lastRemoteScope: "mine" | "all" | null | undefined;
  private branchesUpdatedSub: Disposable | null = null;
  // After a scope change the host list gate stays open from the old scope's
  // listing, so the new scope's first batch is no complete baseline; wait for
  // its listing to settle (branches.updated) before diffing again.
  private awaitingScopeListing = false;
  private latestBranches: Branch[] | undefined;
  // Current (synced) revision subscription driving the branchSynced seed's
  // freshness. Created in init(), torn down in dispose(). Its emit dedups
  // against lastSeededRevision.
  private currentRevisionSub: Disposable | null = null;
  private lastSeededRevision: string | null = null;
  // Revision delivery infrastructure. One index per adapter; the
  // revisionHistory handler's onEntry feeds it so streamed revisions
  // populate the hash lookup.
  private readonly revisionByHashIndex: RevisionByHashIndex;
  private readonly knownCategories: Record<string, string> =
    Object.create(null);
  private readonly probedBranches: Record<string, true> = Object.create(null);
  private readonly personalIds = createPersonalIdsGate();
  private readonly probeLimiter = createProbeLimiter();
  private readonly revisionInfoStreams = new Set<StreamHandle>();
  private readonly categoryWaiters: Record<string, Array<() => void>> =
    Object.create(null);
  // Revision-history stream lifecycle. Tracks in-flight StreamHandles so
  // dispose() can cancel them and superseding requests cancel the previous.
  private revisionHistoryStreams: RevisionHistoryHandlerResult | null = null;
  // Branch-list short-circuit lifecycle. A branch-list request on a cold
  // cache parks on a `repository.branches` subscription of its own; dispose()
  // goes through here to remove it, since that wait may never end by itself.
  private branchListShortCircuit: BranchListHandlerResult | null = null;
  // An unanswered current-user probe waits on a `repository.currentUser`
  // subscription and a timer; dispose() ends both.
  private userInfo: UserInfoHandlerResult | null = null;
  // In-flight tip-confirm streams, so dispose() can cancel them. A Set rather
  // than the commandId-keyed Record shortCircuits uses: this path has no
  // command id, so the handle itself is the key.
  private readonly tipConfirmStreams = new Set<StreamHandle>();
  // Latched by dispose(). Makes dispose idempotent and short-circuits any
  // host-change callback that fires after teardown (disposables may lag).
  private disposed = false;

  constructor(deps: HostIpcProviderDeps) {
    this.deps = deps;
    // The router reads this.handlers at dispatch time, so handlers
    // registered after construction still resolve.
    this.router = createCommandRouter({
      handlers: this.handlers,
      log: {
        warn: (message, ...args) => this.deps.log("warn", [message, ...args]),
      },
    });

    this.revisionByHashIndex = createRevisionByHashIndex();

    this.registerCommandHandlers();
  }

  // Register the host-cache short-circuit handlers, keyed by the raw
  // LoreCommands command-name strings the visualizer sends.
  private registerCommandHandlers(): void {
    const emit = (commandId: string, event: UpstreamEvent): void => {
      this.emitLore({
        event: event as unknown as LoreEvent,
        commandId,
        commandName: LORE_EVENT_CHANNEL,
      });
    };
    this.branchListShortCircuit = createBranchListHandler({
      data: this.deps.data,
      emit,
    });
    this.registerHandler(
      "lore_branch_list",
      this.branchListShortCircuit.handler
    );
    const personalIds = this.personalIds;
    this.registerHandler(
      "lore_branch_info",
      createBranchInfoHandler({
        data: this.deps.data,
        knownCategories: this.knownCategories,
        probedBranches: this.probedBranches,
        get personalIdsReady() {
          return personalIds.ready;
        },
        categoryKnown: (branch) => this.categoryKnown(branch),
        emit,
      })
    );
    this.revisionHistoryStreams = createRevisionHistoryHandler({
      commands: this.deps.commands,
      hashIndex: this.revisionByHashIndex,
      emit,
      log: {
        warn: (message, ...args) => this.deps.log("warn", [message, ...args]),
      },
      onEntry: (revisionHash, branchId) =>
        this.revisionByHashIndex.record(revisionHash, branchId),
    });
    this.registerHandler(
      "lore_revision_history",
      this.revisionHistoryStreams.handler
    );
    this.userInfo = createUserInfoHandler({
      commands: this.deps.commands,
      data: this.deps.data,
      emit,
      log: {
        info: (message, ...args) => this.deps.log("info", [message, ...args]),
      },
    });
    this.registerHandler("lore_auth_user_info", this.userInfo.handler);
    this.registerHandler(
      "lore_revision_info",
      createRevisionInfoHandler({
        commands: this.deps.commands,
        data: this.deps.data,
        hashIndex: this.revisionByHashIndex,
        streams: this.revisionInfoStreams,
        isDisposed: () => this.disposed,
        probedBranches: this.probedBranches,
        probeLimiter: this.probeLimiter,
        emit,
        log: {
          info: (message, ...args) => this.deps.log("info", [message, ...args]),
        },
      })
    );
    const warn = {
      warn: (message: string, ...args: unknown[]) =>
        this.deps.log("warn", [message, ...args]),
    };
    this.registerHandler(
      "uefnArchiveBranch",
      createArchiveBranchHandler({
        data: this.deps.data,
        commands: this.deps.commands,
        log: warn,
      })
    );
    this.registerHandler(
      "uefnRevisionSync",
      createRevisionSyncHandler({
        commands: this.deps.commands,
        log: warn,
      })
    );
  }

  // IIpcProvider seam. Translates the command name directly to a handler
  // through the router — no loreinvoke/JSON.parse, no lore.send fallback;
  // the adapter's only data sources are bridge.data and bridge.commands.
  send(commandId: string, commandName: string, commandArgs?: unknown): void {
    // Not every handler guards itself, and some mutate (archive, sync).
    if (this.disposed) return;
    this.router.dispatch(commandId, commandName, commandArgs);
  }

  // Handler-registration surface for later tasks.
  private registerHandler(commandName: string, handler: CommandHandler): void {
    this.handlers[commandName] = handler;
  }

  on(cb: (payload: IpcCallbackPayload) => void): void {
    this.callback = cb;
  }

  // Subscribe to host branch changes and synthesize the visualizer's
  // platform events. Uses data.on("repository.branches") which is
  // replay-1: fires immediately with the current value, then on changes.
  // On a cold cache that value is undefined; branchSetSync ignores it and
  // takes the first *complete* list as its baseline (no emit), so neither the
  // replay-1 emission nor the cold interim can double-count.
  init(): void {
    this.branchSetSync = createBranchSetSync({
      emit: (payload) => this.emitPlatform(payload),
      reserveSlot: () => this.reservePlatformSlot(),
      readRevisions: (branchId) => this.readRevisionsViaStream(branchId),
    });

    this.remoteEnabledSub = this.deps.data.on(
      "repository.remoteBranchesEnabled",
      (enabled: boolean) => {
        if (this.disposed) return;
        const changed =
          this.lastRemoteEnabled !== undefined &&
          this.lastRemoteEnabled !== enabled;
        this.lastRemoteEnabled = enabled;
        if (changed) {
          this.branchSetSync?.resetBaseline();
          this.probeLimiter.clear();
        }
      }
    );

    this.remoteScopeSub = this.deps.data.on(
      "repository.remoteBranchScope",
      (scope: "mine" | "all" | null) => {
        if (this.disposed) return;
        const previous = this.lastRemoteScope;
        const changed = previous !== undefined && previous !== scope;
        this.lastRemoteScope = scope;
        if (!changed) return;
        this.branchSetSync?.resetBaseline();
        // Only Mine <-> All keeps the gate open; turning Remote on closes it,
        // and turning it off lists nothing remote, so no settle would arrive.
        this.awaitingScopeListing =
          !!this.deps.events && previous !== null && scope !== null;
      }
    );

    // The host flushes the flag, the scope, and the list in one pass, in an
    // order set by app-wide subscription history. Diffing a microtask later
    // lets the flag and scope reset the baseline first either way. The replay
    // inside on() stays sync.
    let replaying = true;
    const syncBranches = (branches: Branch[] | undefined) => {
      if (this.disposed || this.awaitingScopeListing) return;
      try {
        this.branchSetSync?.sync(branches);
      } catch (err) {
        this.logCallbackError("data.on(repository.branches)", err);
      }
    };
    this.branchesSub = this.deps.data.on(
      "repository.branches",
      (branches: Branch[] | undefined) => {
        this.latestBranches = branches;
        for (const b of branches ?? []) this.setCategory(b.id, b.category);
        if (replaying) syncBranches(branches);
        else queueMicrotask(() => syncBranches(branches));
      }
    );
    replaying = false;

    this.branchesUpdatedSub =
      this.deps.events?.on("branches.updated", (payloads) => {
        if (!payloads.some((p) => p.location === "remote")) return;
        // The settled list's data flush may still be queued; read it after.
        queueMicrotask(() => {
          if (!this.awaitingScopeListing) return;
          this.awaitingScopeListing = false;
          syncBranches(this.latestBranches);
        });
      }) ?? null;

    // The host list omits personal branches; merge-bridge lookups need their
    // category after they are gone.
    this.personalIdsSub = this.deps.data.on(
      "repository.personalBranchIds",
      (ids: string[] | undefined) => {
        for (const id of ids ?? []) this.setCategory(id, "personal");
      }
    );
    this.personalReadySub = this.deps.data.on(
      "repository.personalBranchIdsReady",
      (ready: boolean | undefined) => {
        if (ready) {
          this.personalIds.open();
          return;
        }
        // Another repository's tombstones are not loaded; reset on every
        // change, even mid-load, so nothing carries over from the previous one.
        const wasOpen = this.personalIds.isOpen;
        this.personalIds.rearm();
        this.probeLimiter.clear();
        for (const key of Object.keys(this.knownCategories))
          delete this.knownCategories[key];
        for (const key of Object.keys(this.probedBranches))
          delete this.probedBranches[key];
        if (!wasOpen || this.disposed) return;
        this.deps.commands
          .call("repository.refreshBranches", {})
          .catch(() => {});
      }
    );

    // Init seeds, sequenced after the branch subscription so the branchSynced
    // seed is not mistaken for a diff-driven event.
    this.emitFilterSeed();

    // REPLAY-1 dedup: data.on("repository.currentRevision") fires immediately
    // with the current value. We use that as the seed (replacing the old
    // getCurrentRevision().then() path). The lastSeededRevision dedup guard
    // prevents double-emission if the same value arrives again.
    this.currentRevisionSub = this.deps.data.on(
      "repository.currentRevision",
      (revision: string | null) => {
        if (this.disposed) return;
        try {
          this.emitCurrentRevision(revision);
        } catch (err) {
          this.logCallbackError("data.on(repository.currentRevision)", err);
        }
      }
    );
  }

  // Wrap commands.stream("repository.fetchRevisions") into a Promise for the
  // tip-confirm poll in branchSetSync. The stream yields one item per
  // requested branch; we collect revisions from the single-branch request.
  // Explicit onlyBranch: true — the batcher forwards caller values
  // verbatim (no default), so omitting it would fall through to the
  // thunk's default (false) and fetch full ancestry instead of just the tip.
  private readRevisionsViaStream(
    branchId: string
  ): Promise<readonly Revision[]> {
    return new Promise<readonly Revision[]>((resolve, reject) => {
      let result: readonly Revision[] = [];
      // Guard against a stream that settles synchronously inside stream():
      // untracking would run before `handle` exists, leaving it tracked and
      // cancelled after it had already finished.
      let settled = false;
      let handle: StreamHandle | null = null;
      const untrack = (): void => {
        settled = true;
        if (handle) this.tipConfirmStreams.delete(handle);
      };
      handle = this.deps.commands.stream(
        "repository.fetchRevisions",
        { branchIds: [branchId], length: 1, onlyBranch: true },
        {
          next(item) {
            result = item.revisions;
          },
          error(err) {
            untrack();
            reject(err);
          },
          complete() {
            untrack();
            resolve(result);
          },
        }
      );
      if (!settled) this.tipConfirmStreams.add(handle);
    });
  }

  // Contain a throw from a host-subscription callback so it cannot propagate
  // into the host emitter or tear down the adapter.
  private logCallbackError(source: string, err: unknown): void {
    const reason = err instanceof Error ? err.message : String(err);
    this.deps.log("warn", [
      `[branch-explorer/adapter] ${source} callback threw: ${reason}`,
    ]);
  }

  // Seed the visualizer's initial filter state so personal branches are shown
  // before the user touches the filter.
  private emitFilterSeed(): void {
    this.emitPlatform({
      event: JSON.stringify({
        tagName: "filter",
        data: { showAllPersonalBranches: true, shownPersonalBranchOwners: [] },
      }),
      commandId: "seed-init-filter",
      commandName: PLATFORM_EVENT_CHANNEL,
    });
  }

  // Emit branchSynced seeded from the host's current (synced) revision.
  // Skips the zero-hash "no revision" sentinel and dedups against the last
  // seeded id so a repeated current-revision notification does not re-emit.
  private emitCurrentRevision(revision: string | null): void {
    if (!revision || /^0+$/.test(revision)) return;
    if (revision === this.lastSeededRevision) return;
    this.lastSeededRevision = revision;
    this.emitPlatform({
      event: JSON.stringify({
        tagName: "branchSynced",
        data: { revisionId: revision },
      }),
      commandId: "seed-current-revision",
      commandName: PLATFORM_EVENT_CHANNEL,
    });
  }

  // Tear down every host subscription and adapter-owned resource. Idempotent
  // (the disposed latch no-ops a second call); after this no host-change
  // callback reaches the visualizer.
  private setCategory(id: string, category: string): void {
    this.knownCategories[id] = category;
    const waiters = this.categoryWaiters[id];
    if (!waiters) return;
    delete this.categoryWaiters[id];
    for (const wake of waiters) wake();
  }

  private categoryKnown(branch: string): CategoryWait {
    if (this.knownCategories[branch])
      return { promise: Promise.resolve(), cancel: () => {} };
    let resolver!: () => void;
    const promise = new Promise<void>((resolve) => {
      resolver = resolve;
    });
    (this.categoryWaiters[branch] ??= []).push(resolver);
    const cancel = () => {
      const list = this.categoryWaiters[branch];
      if (!list) return;
      const rest = list.filter((w) => w !== resolver);
      if (rest.length) this.categoryWaiters[branch] = rest;
      else delete this.categoryWaiters[branch];
    };
    return { promise, cancel };
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.branchesSub?.dispose();
    this.branchesSub = null;
    this.personalIdsSub?.dispose();
    this.personalIds.open();
    this.personalIdsSub = null;
    this.personalReadySub?.dispose();
    this.probeLimiter.clear();
    this.personalReadySub = null;
    this.remoteEnabledSub?.dispose();
    this.remoteEnabledSub = null;
    this.remoteScopeSub?.dispose();
    this.remoteScopeSub = null;
    this.branchesUpdatedSub?.dispose();
    this.branchesUpdatedSub = null;
    this.currentRevisionSub?.dispose();
    this.currentRevisionSub = null;
    // branchSetSync.dispose() clears its poll timers and latches its own
    // disposed flag, so a read already in flight can't re-arm the poll.
    this.branchSetSync?.dispose();
    this.branchSetSync = null;
    this.revisionHistoryStreams?.dispose();
    this.revisionHistoryStreams = null;
    this.branchListShortCircuit?.dispose();
    this.branchListShortCircuit = null;
    this.userInfo?.dispose();
    this.userInfo = null;
    for (const handle of this.tipConfirmStreams) handle.cancel();
    this.tipConfirmStreams.clear();
    for (const handle of this.revisionInfoStreams) handle.cancel();
    this.revisionInfoStreams.clear();
    // Drop the sink itself, so a late async producer that outlives the
    // cancels above (cancel is best-effort across the bridge) cannot emit
    // into a disposed visualizer.
    this.callback = null;
  }

  setVisible(visible: boolean): void {
    if (!visible) {
      this.hidden = true;
      return;
    }
    this.hidden = false;
    this.drainPlatform();
    // Tip confirmations cannot succeed while hidden (read gates answer from
    // the stale slice); replay the parked ones now that reads are live again.
    this.branchSetSync?.replayUnconfirmed();
  }

  // Focus a branch's revision in the visualizer, driven by the page shell's
  // sidebar. Routes through emitPlatform so it inherits the same
  // hidden-defer/FIFO ordering as the filter/branchSynced seeds; the caller
  // guards the zero-revision sentinel before calling.
  focusRevision(branchId: string, revisionId: string): void {
    this.emitPlatform({
      event: JSON.stringify({
        tagName: "focusRevision",
        data: { branchId, revisionId },
      }),
      commandId: "focus-revision",
      commandName: PLATFORM_EVENT_CHANNEL,
    });
  }

  // Clears a restored branch's archived lane. branchSetSync's branchCreated
  // can't carry this: personal branches are filtered out of
  // repository.branches, and a live branch reappearing is indistinguishable
  // from a fresh create.
  branchUnarchived(branchId: string): void {
    this.emitPlatform({
      event: JSON.stringify({
        tagName: "branchUnarchived",
        data: { branchId },
      }),
      commandId: `branch-unarchived-${branchId}`,
      commandName: PLATFORM_EVENT_CHANNEL,
    });
  }

  private emitLore(payload: LoreCallbackPayload): void {
    if (this.disposed) return;
    this.callback?.(payload);
  }

  private emitPlatform(payload: PlatformCallbackPayload): void {
    // Past teardown, drop rather than queue: nothing will ever drain it.
    if (this.disposed) return;
    // Queue while hidden, or behind a still-draining reserved slot, so order
    // is preserved; otherwise emit straight through.
    if (this.hidden || this.pendingPlatform.length > 0) {
      if (payload.commandId.startsWith(BRANCH_PUSHED_COMMAND_PREFIX)) {
        this.dropBufferedPlatform(payload.commandId);
      }
      this.pendingPlatform.push({ ready: true, params: payload });
      this.drainPlatform();
      return;
    }
    this.callback?.(payload);
  }

  private dropBufferedPlatform(commandId: string): void {
    for (let i = this.pendingPlatform.length - 1; i >= 0; i--) {
      const slot = this.pendingPlatform[i];
      if (slot.ready && slot.params?.commandId === commandId) {
        this.pendingPlatform.splice(i, 1);
      }
    }
  }

  private drainPlatform(): void {
    if (this.hidden) return;
    // Emit the ready prefix; stop at the first unfilled reserved slot so a
    // pending producer holds back everything queued behind it.
    while (this.pendingPlatform.length > 0 && this.pendingPlatform[0].ready) {
      const slot = this.pendingPlatform.shift();
      if (slot?.params) this.callback?.(slot.params);
    }
  }

  // Reserve a FIFO position for a deferred event, returning a fill fn the
  // async producer calls once with the resolved payload. When not buffering
  // (visible, empty queue) the producer emits directly on fill — matching
  // the non-deferred live path.
  // A null fill releases the slot without emitting — used when an async
  // producer (the tip-confirm poll) gives up, so a buffered slot doesn't
  // wedge everything queued behind it.
  private reservePlatformSlot(): (
    params: PlatformCallbackPayload | null
  ) => void {
    if (!this.hidden && this.pendingPlatform.length === 0) {
      return (params) => {
        if (params) this.emitPlatform(params);
      };
    }
    const slot: PlatformSlot = { ready: false, params: null };
    this.pendingPlatform.push(slot);
    return (params) => {
      slot.ready = true;
      slot.params = params;
      this.drainPlatform();
    };
  }
}
