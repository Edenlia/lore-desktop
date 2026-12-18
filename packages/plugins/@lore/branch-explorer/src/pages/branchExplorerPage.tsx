// SPDX-FileCopyrightText: 2026 Epic Games, Inc.
// SPDX-License-Identifier: MIT

import {
  Button,
  ProgressIndicator,
  Text,
  themeVars,
} from "@epicgames/eds-react";
import ArrowsRotateRightIcon from "@epicgames/eds-react/icons/ArrowsRotateRightIcon";
import PlusIcon from "@epicgames/eds-react/icons/PlusIcon";
import {
  BranchVisualizer,
  createStoreWithIpcProvider,
  ErrorBoundary,
  ErrorRenderer,
  FullscreenErrorLayout,
  i18nInstance,
  setGraphLayoutWorkerFactory,
  setGraphVisibility,
  setLanguage,
  setRevisionFetchTelemetryLogger,
} from "@lore-vcs/branch-visualizer";
import {
  useBridge,
  usePageActivation,
} from "@lore-vcs/desktop-plugins-sdk/react";
import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type CSSProperties,
  type JSX,
} from "react";
import { Provider } from "react-redux";

import { HostIpcProvider } from "../adapter/HostIpcProvider";
import { BranchSidebar } from "../components/BranchSidebar";
import { renderGraphMenu } from "../components/graphMenus";
import { NewBranchModal } from "../components/NewBranchModal";
import {
  RemoteBranchesControl,
  type RemoteBranchScope,
} from "../components/RemoteBranchesControl";
import { RestoreBranchDialog } from "../components/RestoreBranchDialog";
import { SidebarResizeHandle } from "../components/SidebarResizeHandle";
import branchExplorerI18n, { useBranchExplorerTranslation } from "../i18n";
import { createGraphLayoutWorker } from "../lib/createGraphLayoutWorker";
import { useGraphMenuAnchor } from "../lib/useGraphMenuAnchor";

import type { BranchRevealRequest } from "../components/BranchSidebar";
import type { BranchInfo } from "../components/buildBranchTree";
import type { NewBranchModalBranch } from "../components/NewBranchModal";
import type { SyncToRevisionRequest } from "../components/RevisionContextMenu";
import type { ClickContext, RootState } from "@lore-vcs/branch-visualizer";
import type { Branch, PluginBridge } from "@lore-vcs/desktop-plugins-sdk";

setGraphLayoutWorkerFactory(createGraphLayoutWorker);

// Guards the all-zeros "no revision" sentinel so focusing a branch with no
// commits emits nothing (the visualizer handler needs a real revision id).
const ZERO_REVISION = /^0*$/;

// Project an SDK `Branch` onto the sidebar's NewBranchModalBranch shape. The
// SDK `Branch` carries the host's projected `isCurrent`, which the raw
// BRANCH_LIST_ENTRY lore event does not — which is why the sidebar shows a tick.
function mapBranchToModalBranch(b: Branch): NewBranchModalBranch {
  // `stack` is the ancestor chain nearest-first (index 0 = immediate parent);
  // zero-sentinel placeholders are already filtered out by the host's
  // repositoryProjection. Passing the full chain lets the sidebar re-parent a
  // branch onto a surviving ancestor when an intermediate branch was deleted.
  const ancestors = b.stack.map((sp) => sp.branch);
  return {
    id: b.id,
    name: b.name,
    isCurrent: b.isCurrent,
    ancestors,
    category: b.category,
    creator: b.creator,
    latest: b.latest,
  };
}

// repositoryProjection returns one entry per (branch id × location), so a
// branch that exists both locally and remotely (e.g. `main`) appears twice —
// same id, different `location`. The sidebar tree cares only about logical
// branches; collapse to the first occurrence (locals come first, so the local
// record wins; isCurrent is projected on both, so first-wins keeps the tick).
function dedupeBranchesById(list: readonly Branch[]): NewBranchModalBranch[] {
  const seen: Record<string, true> = Object.create(null);
  const out: NewBranchModalBranch[] = [];
  for (const b of list) {
    if (seen[b.id]) continue;
    seen[b.id] = true;
    out.push(mapBranchToModalBranch(b));
  }
  return out;
}

interface RestoreRequest {
  readonly branchId: string;
  readonly branchName: string;
  readonly nameTaken: boolean;
}

// The visualizer's tombstones, not the page's archivedBranches: that host
// projection drops personal branches, which can still be revealed in the graph.
function readArchivedBranch(
  state: RootState,
  branchId: string
): { readonly name: string } | undefined {
  const archived = state.branchesSlice.archivedBranches;
  return Object.prototype.hasOwnProperty.call(archived, branchId)
    ? archived[branchId]
    : undefined;
}

// The host switches by name, so another live branch holding the name would
// receive the switch instead of the restored one.
function isBranchNameTaken(
  branches: readonly NewBranchModalBranch[],
  name: string,
  branchId: string
): boolean {
  return branches.some((b) => b.name === name && b.id !== branchId);
}

const pageRootStyle: CSSProperties = {
  display: "flex",
  flexDirection: "column",
  height: "100%",
  minHeight: 0,
  // Anchors the absolutely-positioned bottom progress bar.
  position: "relative",
};

const toolbarStyle: CSSProperties = {
  display: "flex",
  alignItems: "center",
  justifyContent: "space-between",
  flexWrap: "wrap",
  gap: 8,
  padding: "8px 12px",
  borderBottom: `1px solid ${themeVars.color.border.subtle}`,
};

const toolbarFiltersStyle: CSSProperties = {
  display: "flex",
  alignItems: "center",
  flexWrap: "wrap",
  gap: 16,
};

const toolbarActionsStyle: CSSProperties = {
  display: "flex",
  gap: 8,
  marginLeft: "auto",
};

const bodyStyle: CSSProperties = { display: "flex", flex: 1, minHeight: 0 };

// Initial width only: SidebarResizeHandle writes the dragged width to the DOM,
// which React leaves alone as long as this object keeps its identity.
// TODO: Persist the dragged width via per-plugin storage (ref 24493)
const sidebarStyle: CSSProperties = {
  width: 280,
  borderRight: `1px solid ${themeVars.color.border.subtle}`,
  display: "flex",
  flexDirection: "column",
  overflow: "hidden",
};

// `position: relative` makes the list's offsetTop scroller-relative.
const sidebarScrollerStyle: CSSProperties = {
  flex: 1,
  minHeight: 0,
  overflow: "auto",
  position: "relative",
};

// Own stacking context: the visualizer's loading overlay (z-index 100) would
// otherwise share the page root with the host branch menus (99) and cover them.
const vizPaneStyle: CSSProperties = {
  flex: 1,
  minHeight: 0,
  minWidth: 0,
  isolation: "isolate",
};

// Single linear progress bar pinned to the page bottom. Absolutely positioned
// so it overlays rather than occupies layout — appearing/disappearing must not
// nudge the visualization.
const pageProgressStyle: CSSProperties = {
  position: "absolute",
  left: 0,
  right: 0,
  bottom: 0,
  zIndex: 1,
};

// Build the narrow deps the adapter and page shell consume from the full
// bridge. Stable as long as bridge identity is stable (one per page mount).
function buildDeps(bridge: PluginBridge) {
  return {
    data: bridge.data,
    commands: bridge.commands,
    events: bridge.events,
    log: (level: string, args: unknown[]) =>
      bridge.log(level as "info" | "warn" | "error" | "debug", args),
  };
}

export default function BranchExplorerPage(): JSX.Element {
  const bridge = useBridge();
  const { t } = useBranchExplorerTranslation();
  const pageActivation = usePageActivation();
  const deps = useMemo(() => buildDeps(bridge), [bridge]);

  // The visualizer latches the first boolean it gets, so a later flip needs a
  // remount: `epoch` is the key and bumps only on a change after the first
  // value ("pending" holds the graph's list request until it arrives).
  const [remoteMode, setRemoteMode] = useState<{
    enabled: boolean | "pending";
    epoch: number;
  }>({ enabled: "pending", epoch: 0 });
  const appliedRemoteRef = useRef(remoteMode.enabled);
  appliedRemoteRef.current = remoteMode.enabled;
  const providerRef = useRef<HostIpcProvider | null>(null);

  const [hostRemoteEnabled, setHostRemoteEnabled] = useState<
    boolean | "pending"
  >("pending");
  useEffect(() => {
    const subscription = deps.data.on(
      "repository.remoteBranchesEnabled",
      (enabled: boolean) => {
        setHostRemoteEnabled(enabled);
        const applied = appliedRemoteRef.current;
        if (applied === "pending" || applied === enabled) return;
        if (!pageActivation.isActive()) return;
        // Retire the old graph now, not at the remount's commit: a renderer busy
        // with that graph's loads delays the commit by seconds, and it keeps
        // starting loads until then.
        providerRef.current?.dispose();
        appliedRemoteRef.current = enabled;
        setRemoteMode((prev) => ({ enabled, epoch: prev.epoch + 1 }));
      }
    );
    return () => {
      subscription.dispose();
    };
  }, [deps, pageActivation]);

  useEffect(() => {
    if (hostRemoteEnabled === "pending") return;
    const apply = () => {
      const active = pageActivation.isActive();
      setRemoteMode((prev) => {
        if (prev.enabled === hostRemoteEnabled) return prev;
        if (prev.enabled === "pending") {
          return { enabled: hostRemoteEnabled, epoch: prev.epoch };
        }
        // Rebuilding a hidden graph would hold up every other page; wait for show.
        return active
          ? { enabled: hostRemoteEnabled, epoch: prev.epoch + 1 }
          : prev;
      });
    };
    apply();
    return pageActivation.subscribe(apply);
  }, [hostRemoteEnabled, pageActivation]);

  // A fresh adapter per epoch, so dispose() cancels the old graph's queued and
  // in-flight reads instead of letting them feed the new graph.
  const provider = useMemo(
    () => new HostIpcProvider(deps),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [deps, remoteMode.epoch]
  );
  const store = useMemo(() => createStoreWithIpcProvider(provider), [provider]);
  providerRef.current = provider;

  // The visualizer hides translated text until a language is pushed into its
  // store. `app.language` is replay-1, so the first emission unblocks it.
  // Both i18next instances are driven here: the visualizer package's and the
  // plugin's own.
  useEffect(() => {
    const subscription = deps.data.on(
      "app.language",
      (value: { language: string; locale: string }) => {
        store.dispatch(setLanguage(value));
        void i18nInstance.changeLanguage(value.language);
        void branchExplorerI18n.changeLanguage(value.language);
      }
    );
    return () => {
      subscription.dispose();
    };
  }, [deps, store]);

  const [remoteScope, setRemoteScope] = useState<RemoteBranchScope | null>(
    null
  );
  useEffect(() => {
    const subscription = deps.data.on(
      "repository.remoteBranchScope",
      (scope: RemoteBranchScope | null) => {
        setRemoteScope(scope);
      }
    );
    return () => {
      subscription.dispose();
    };
  }, [deps]);

  // Null until the host reports a repository; the control stays hidden then.
  const [localOnly, setLocalOnly] = useState<boolean | null>(null);
  useEffect(() => {
    const subscription = deps.data.on(
      "repository.current",
      (repo: { localOnly: boolean } | null) => {
        setLocalOnly(repo ? repo.localOnly : null);
      }
    );
    return () => {
      subscription.dispose();
    };
  }, [deps]);

  const onSetRemoteEnabled = useCallback(
    (enabled: boolean) => {
      deps.commands
        .call("repository.setRemoteBranchesEnabled", { enabled })
        .catch((error: unknown) => {
          deps.log("warn", [
            "[toolbar] setRemoteBranchesEnabled failed",
            error instanceof Error ? error.message : String(error),
          ]);
        });
    },
    [deps]
  );

  const onSetRemoteScope = useCallback(
    (scope: RemoteBranchScope) => {
      deps.commands
        .call("repository.setRemoteBranchScope", { scope })
        .catch((error: unknown) => {
          deps.log("warn", [
            "[toolbar] setRemoteBranchScope failed",
            error instanceof Error ? error.message : String(error),
          ]);
        });
    },
    [deps]
  );
  const onShowAllRemote = useCallback(
    () => onSetRemoteScope("all"),
    [onSetRemoteScope]
  );

  const [branches, setBranches] = useState<NewBranchModalBranch[]>([]);
  // Null until the first complete list; the dedupe below drops `location`.
  const [hasRemoteBranches, setHasRemoteBranches] = useState<boolean | null>(
    null
  );
  // Locally-deleted tombstones, delivered by data.on("repository.archivedBranches")
  // subscription. The sidebar groups orphans of a deleted parent under an [Archived] node.
  const [archivedBranches, setArchivedBranches] = useState<
    NewBranchModalBranch[]
  >([]);
  // Null-prototype: keys are creator user ids, so guard lookups against
  // prototype-name collisions (e.g. a creator id of "toString").
  const [usersById, setUsersById] = useState<
    Record<string, { name: string } | null>
  >(() => Object.create(null));
  const [newBranchModalOpen, setNewBranchModalOpen] = useState(false);
  // Covers the refreshBranches phase only: Reload is disabled and the bottom
  // ProgressIndicator shows until it resolves. Per-branch tip updates after
  // that are covered by the visualizer's own progress pill, not this state.
  const [isReloading, setIsReloading] = useState(false);
  // Serializes branch mutations (switch/merge/delete): only one at a time.
  const [mutatingBranchId, setMutatingBranchId] = useState<string | null>(null);
  // Shared by the sidebar rows and graph label clicks.
  const [selectedBranchId, setSelectedBranchId] = useState<string | null>(null);
  // Bumped only for graph-originated selections; a sidebar click leaves it, so
  // the row the user just clicked never scrolls.
  const [revealRequest, setRevealRequest] =
    useState<BranchRevealRequest | null>(null);
  // A revealed archived branch the user double-clicked, awaiting confirmation.
  const [restoreRequest, setRestoreRequest] = useState<RestoreRequest | null>(
    null
  );

  // Records the click/right-click that opens a graph menu, so the menu can
  // place itself in viewport coordinates instead of the container-relative
  // ones the visualizer's own wrapper uses.
  const { paneRef, onClickCapture, onContextMenuCapture, readAnchor } =
    useGraphMenuAnchor();

  const sidebarRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    provider.init();
    return () => provider.dispose();
  }, [provider]);

  // Tee telemetry to both sinks: console.info is where DevTools reads it, and
  // the bridge logger is the only path that reaches the electron-log file (the
  // host doesn't spy the renderer console).
  useEffect(() => {
    setRevisionFetchTelemetryLogger((message) => {
      console.info(message);
      deps.log("info", [message]);
    });
  }, [deps]);

  // Defer graph-mutating events while hidden: under display:none the visualizer
  // mis-measures new labels to 0 width and never re-measures (ref 20920).
  // Driven by the host signal the read gates use, so the graph cannot think
  // itself visible while its reads are already refused.
  useEffect(() => {
    const apply = () => {
      const active = pageActivation.isActive();
      provider.setVisible(active);
      store.dispatch(setGraphVisibility(active));
    };
    apply();
    return pageActivation.subscribe(apply);
  }, [pageActivation, provider, store]);

  // REPLAY-1: data.on fires immediately with the current value, then on
  // every change — the initial branches() fetch is redundant. The projection
  // applies `isCurrent = id === selectedBranchId`, which raw branchList lore
  // events don't carry. Repo-change reset is derived from this subscription
  // (no repository:opened/closed events), keeping the manifest lean.
  useEffect(() => {
    const subscription = deps.data.on(
      "repository.branches",
      (list: Branch[] | undefined) => {
        // Undefined until the host's first complete branch list lands; keep
        // the previous sidebar rather than clearing it, but not its remote
        // count, which would otherwise show the Only mine hint mid-listing.
        if (!list) {
          setHasRemoteBranches(null);
          return;
        }
        setBranches(dedupeBranchesById(list));
        setHasRemoteBranches(list.some((b) => b.location === "remote"));
      }
    );
    return () => {
      subscription.dispose();
    };
  }, [deps]);

  // Replay-1 delivers the current archived list immediately (empty on cold
  // start); the ensure-driven fetch arrives later as a convergence emit.
  useEffect(() => {
    const subscription = deps.data.on(
      "repository.archivedBranches",
      (list: Branch[]) => {
        setArchivedBranches(dedupeBranchesById(list));
      }
    );
    return () => {
      subscription.dispose();
    };
  }, [deps]);

  // Seed the initial selection to the current branch on first load; once
  // the user selects a branch this leaves it alone.
  useEffect(() => {
    if (selectedBranchId !== null) return;
    const current = branches.find((b) => b.isCurrent);
    if (current) setSelectedBranchId(current.id);
  }, [branches, selectedBranchId]);

  // Resolve display names for personal branches we don't already have. Deps
  // use the joined string set of unresolved ids rather than the branches
  // array, so an unrelated branch change doesn't refetch.
  const unresolvedCreators = useMemo(() => {
    const out: string[] = [];
    const seen = new Set<string>();
    for (const b of branches) {
      if (b.category !== "personal") continue;
      const id = b.creator;
      if (!id || seen.has(id) || usersById[id] !== undefined) continue;
      seen.add(id);
      out.push(id);
    }
    return out;
  }, [branches, usersById]);
  const unresolvedKey = unresolvedCreators.join(",");
  useEffect(() => {
    if (unresolvedCreators.length === 0) return;
    let cancelled = false;
    void deps.commands
      .call("repository.users", { userIds: unresolvedCreators })
      .then((resolved) => {
        if (cancelled) return;
        setUsersById((prev) =>
          Object.assign(Object.create(null), prev, resolved)
        );
      });
    return () => {
      cancelled = true;
    };
    // unresolvedKey captures the stable identity of the id set; depend on
    // deps for hot-swaps.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [deps, unresolvedKey]);

  const openNewBranchModal = useCallback(() => {
    deps.log("info", ["[toolbar] New Branch clicked"]);
    setNewBranchModalOpen(true);
  }, [deps]);

  const closeNewBranchModal = useCallback(() => {
    setNewBranchModalOpen(false);
  }, []);

  // createBranch (via the host thunk) refreshes branch state itself, so the
  // sidebar + visualizer update through the data.on subscription; just close.
  const handleBranchCreated = useCallback(() => {
    setNewBranchModalOpen(false);
  }, []);

  // Snapshot for handlers the visualizer freezes at menu-open time.
  const branchesRef = useRef<NewBranchModalBranch[]>([]);
  branchesRef.current = branches;
  const mutatingBranchIdRef = useRef<string | null>(null);
  mutatingBranchIdRef.current = mutatingBranchId;

  // The refreshed host branch list flows through data.on("repository.branches")
  // into the adapter's branchSetSync, which emits per-branch platform events so
  // only branches whose tip changed are re-fetched; the visualizer's own pill
  // shows their progress.
  const onReloadClick = useCallback(async () => {
    deps.log("info", ["[toolbar] Reload clicked"]);
    setIsReloading(true);
    try {
      await deps.commands.call("repository.refreshBranches", {});
    } finally {
      setIsReloading(false);
    }
  }, [deps]);

  // Mutations dispatch the host's thunks (via commands.call), so status
  // reload + branch-list refresh run. The host owns each confirmation dialog.
  const switchToBranch = useCallback(
    async (branchName: string) => {
      try {
        await deps.commands.call("repository.switch", { branch: branchName });
      } catch {
        // Failure is surfaced by the host (showProgress).
      }
    },
    [deps]
  );

  const handleSwitchBranch = useCallback(
    async (branch: BranchInfo) => {
      if (branch.isCurrent || mutatingBranchId) return;
      setMutatingBranchId(branch.id);
      try {
        await switchToBranch(branch.name);
      } finally {
        setMutatingBranchId(null);
      }
    },
    [switchToBranch, mutatingBranchId]
  );

  const handleSwitchBranchRef = useRef(handleSwitchBranch);
  handleSwitchBranchRef.current = handleSwitchBranch;

  const handleRequestDelete = useCallback(
    async (branch: BranchInfo) => {
      if (mutatingBranchId) return;
      setMutatingBranchId(branch.id);
      try {
        await deps.commands.call("repository.archive", {
          branchName: branch.name,
        });
      } catch {
        // Surfaced by the host (showProgress).
      } finally {
        setMutatingBranchId(null);
      }
    },
    [mutatingBranchId, deps]
  );

  const handleRequestDeleteRef = useRef(handleRequestDelete);
  handleRequestDeleteRef.current = handleRequestDelete;

  const handleMergeBranch = useCallback(
    async (branch: BranchInfo) => {
      if (branch.isCurrent || mutatingBranchId) return;
      setMutatingBranchId(branch.id);
      try {
        await deps.commands.call("repository.merge", {
          branchName: branch.name,
        });
      } catch {
        // Surfaced by the host (showProgress).
      } finally {
        setMutatingBranchId(null);
      }
    },
    [mutatingBranchId, deps]
  );

  // Sync-to-revision from the node popover. The host owns the confirmation
  // dialog and the switch to the revision's branch; errors surface host-side
  // (showProgress).
  const handleSyncToRevision = useCallback(
    ({ revision, revisionNumber, title, branchId }: SyncToRevisionRequest) => {
      void deps.commands
        .call("repository.syncToRevision", {
          revision,
          revisionNumber,
          title,
          branchId,
        })
        .catch(() => {
          // Surfaced by the host.
        });
    },
    [deps]
  );

  // Focus a branch's lane in the in-process visualizer. The adapter's
  // focusRevision emits the focusRevision platform event (same seam as the
  // filter/branchSynced seeds); the visualizer scrolls/highlights the lane.
  const handleFocusBranch = useCallback(
    (branch: BranchInfo) => {
      const revisionId = branch.latest;
      if (!revisionId || ZERO_REVISION.test(revisionId)) return;
      provider.focusRevision(branch.id, revisionId);
    },
    [provider]
  );

  // Stable prop identities for the visualizer subtree: both are passed to
  // memoized children (ErrorBoundary / BranchVisualizer), so a fresh closure
  // each render would defeat their memoization.
  const renderError = useCallback(
    (error: Error) => (
      <FullscreenErrorLayout>
        <ErrorRenderer error={error} />
      </FullscreenErrorLayout>
    ),
    []
  );

  // Archive from a graph lane. Reads through refs rather than closure for two
  // reasons: a [branches, mutatingBranchId] dep array would destabilize
  // onMenuTrigger on every branch update, and the visualizer stores the
  // *rendered element* in its menu state, so a closure captured at open time
  // would still see mutatingBranchId === null after a sidebar mutation started.
  const handleArchiveBranch = useCallback((branchId: string) => {
    // The graph context's branchName is the visualizer's displayName, which
    // is `${author}+${last4}` for personal branches — resolve the real name.
    const match = branchesRef.current.find((b) => b.id === branchId);
    if (!match || mutatingBranchIdRef.current) return;
    void handleRequestDeleteRef.current({
      id: match.id,
      name: match.name,
      isCurrent: match.isCurrent,
    } as BranchInfo);
  }, []);

  // Resolves false when the restore failed.
  const restoreBranch = useCallback(
    async (branchId: string): Promise<boolean> => {
      try {
        await deps.commands.call("repository.restore", { branchId });
        // Clear the archived lane explicitly: personal branches never come back
        // through repository.branches, and for the rest the visualizer can't
        // reliably tell a restore from a fresh create in branchCreated alone.
        provider.branchUnarchived(branchId);
        return true;
      } catch (error) {
        // The host banners the failure; log so it also reaches electron-log.
        deps.log("warn", [
          `[branch-explorer] restore failed; branchId=${branchId}`,
          error,
        ]);
        return false;
      }
    },
    [deps, provider]
  );

  // Restore from a revealed archived lane. Guards through the ref for the same
  // stale-closure reason as handleArchiveBranch.
  const handleRestoreBranch = useCallback(
    async (branchId: string) => {
      if (mutatingBranchIdRef.current) return;
      setMutatingBranchId(branchId);
      try {
        await restoreBranch(branchId);
      } finally {
        setMutatingBranchId(null);
      }
    },
    [restoreBranch]
  );

  // One mutation slot for both steps: routing the switch through
  // handleSwitchBranch would read the busy id this restore just cleared from a
  // closure React has not re-rendered yet, and skip the switch.
  const restoreAndSwitch = useCallback(
    async (branchId: string, branchName: string) => {
      if (mutatingBranchIdRef.current) return;
      setMutatingBranchId(branchId);
      try {
        if (await restoreBranch(branchId)) await switchToBranch(branchName);
      } finally {
        setMutatingBranchId(null);
      }
    },
    [restoreBranch, switchToBranch]
  );

  const confirmRestoreRequest = useCallback(() => {
    if (!restoreRequest) return;
    const { branchId, branchName } = restoreRequest;
    // The branch list may have changed while the dialog was open.
    if (isBranchNameTaken(branchesRef.current, branchName, branchId)) {
      setRestoreRequest({ ...restoreRequest, nameTaken: true });
      return;
    }
    setRestoreRequest(null);
    void restoreAndSwitch(branchId, branchName);
  }, [restoreRequest, restoreAndSwitch]);

  const closeRestoreRequest = useCallback(() => setRestoreRequest(null), []);

  // The visualizer has already highlighted the lane; this moves the sidebar
  // row with it and brings the row into view.
  const selectFromGraph = useCallback((branchId: string) => {
    setSelectedBranchId(branchId);
    setRevealRequest((prev) => ({ branchId, seq: (prev?.seq ?? 0) + 1 }));
  }, []);

  // Live branches take the sidebar's switch path; a revealed archived one has
  // to be restored first, which asks for confirmation. Reads through refs and
  // the store so the visualizer prop stays stable.
  const handleGraphSwitchRequest = useCallback(
    (branchId: string) => {
      const live = branchesRef.current.find((b) => b.id === branchId);
      if (live) {
        selectFromGraph(branchId);
        void handleSwitchBranchRef.current(live);
        return;
      }
      const archived = readArchivedBranch(store.getState(), branchId);
      if (!archived) return;
      setRestoreRequest({
        branchId,
        branchName: archived.name,
        nameTaken: isBranchNameTaken(
          branchesRef.current,
          archived.name,
          branchId
        ),
      });
    },
    [store, selectFromGraph]
  );

  // Read through the ref for the same reason as handleArchiveBranch: a
  // branches dep would destabilize onMenuTrigger on every branch update.
  const canSyncBranch = useCallback(
    (branchId: string) => branchesRef.current.some((b) => b.id === branchId),
    []
  );

  const onMenuTrigger = useCallback(
    (context: ClickContext, onClose: () => void) =>
      renderGraphMenu(context, {
        readAnchor,
        onClose,
        canSyncBranch,
        onSyncToRevision: handleSyncToRevision,
        onArchiveBranch: handleArchiveBranch,
        onRestoreBranch: (branchId) => void handleRestoreBranch(branchId),
      }),
    [
      canSyncBranch,
      handleSyncToRevision,
      handleArchiveBranch,
      handleRestoreBranch,
      readAnchor,
    ]
  );

  const showRemoteControl =
    localOnly === false && hostRemoteEnabled !== "pending";
  const showOnlyMineHint =
    showRemoteControl &&
    hostRemoteEnabled &&
    remoteScope === "mine" &&
    hasRemoteBranches === false;

  return (
    <div data-testid="branch-explorer-root" style={pageRootStyle}>
      <div
        role="toolbar"
        aria-label={t("page.toolbarAriaLabel")}
        style={toolbarStyle}
      >
        <div style={toolbarFiltersStyle}>
          <Text variant="headingMD">{t("page.title")}</Text>
          {showRemoteControl ? (
            <RemoteBranchesControl
              remoteEnabled={hostRemoteEnabled}
              onSetRemoteEnabled={onSetRemoteEnabled}
              remoteScope={remoteScope}
              onSetRemoteScope={onSetRemoteScope}
            />
          ) : null}
        </div>
        <div style={toolbarActionsStyle}>
          <Button
            onClick={onReloadClick}
            icon={<ArrowsRotateRightIcon />}
            disabled={isReloading}
            aria-label={t("page.reload")}
          >
            {t("page.reload")}
          </Button>
          <Button onClick={openNewBranchModal} icon={<PlusIcon />}>
            {t("page.newBranch")}
          </Button>
        </div>
      </div>
      <div style={bodyStyle}>
        <div
          aria-label={t("page.branchListAriaLabel")}
          style={sidebarStyle}
          ref={sidebarRef}
        >
          <div
            data-testid="branch-explorer-sidebar-scroller"
            style={sidebarScrollerStyle}
          >
            <BranchSidebar
              branches={branches}
              archivedBranches={archivedBranches}
              usersById={usersById}
              busyBranchId={mutatingBranchId}
              selectedBranchId={selectedBranchId}
              revealRequest={revealRequest}
              onSelectBranch={setSelectedBranchId}
              onFocusBranch={handleFocusBranch}
              onSwitchBranch={handleSwitchBranch}
              onMergeBranch={handleMergeBranch}
              onRequestDelete={handleRequestDelete}
              onShowAllRemote={showOnlyMineHint ? onShowAllRemote : undefined}
            />
          </div>
        </div>
        <SidebarResizeHandle sidebarRef={sidebarRef} />
        <div
          data-testid="branch-explorer-viz-pane"
          style={vizPaneStyle}
          ref={paneRef}
          onClickCapture={onClickCapture}
          onContextMenuCapture={onContextMenuCapture}
        >
          <Provider store={store}>
            <ErrorBoundary renderError={renderError}>
              {/* The visualizer reads no environment itself, so this host
                  binds its telemetry to our own renderer dev flag. */}
              <BranchVisualizer
                key={remoteMode.epoch}
                remoteBranchesEnabled={remoteMode.enabled}
                onMenuTrigger={onMenuTrigger}
                onSwitchBranchRequest={handleGraphSwitchRequest}
                onBranchLabelClick={selectFromGraph}
                telemetryEnabled={import.meta.env?.DEV ?? false}
                revisionBatchSize={100}
                reuseLanes
              />
            </ErrorBoundary>
          </Provider>
        </div>
      </div>
      {isReloading && (
        <div style={pageProgressStyle}>
          <ProgressIndicator aria-label={t("page.reloadingAriaLabel")} />
        </div>
      )}
      <NewBranchModal
        isOpen={newBranchModalOpen}
        onClose={closeNewBranchModal}
        commands={deps.commands}
        branches={branches}
        onCreated={handleBranchCreated}
        remoteEnabled={showRemoteControl ? hostRemoteEnabled : undefined}
        onSetRemoteEnabled={onSetRemoteEnabled}
      />
      <RestoreBranchDialog
        branchName={restoreRequest?.branchName ?? null}
        nameTaken={restoreRequest?.nameTaken ?? false}
        onConfirm={confirmRestoreRequest}
        onClose={closeRestoreRequest}
      />
    </div>
  );
}
