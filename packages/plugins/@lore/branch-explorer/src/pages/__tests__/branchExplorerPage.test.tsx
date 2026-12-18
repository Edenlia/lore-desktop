// SPDX-FileCopyrightText: 2026 Epic Games, Inc.
// SPDX-License-Identifier: MIT

import { getRevisionFetchTelemetry } from "@lore-vcs/branch-visualizer";
import {
  PluginBridgeContext,
  PluginPageActivationContext,
  type PluginPageActivation,
} from "@lore-vcs/desktop-plugins-sdk/internal";
import { act, fireEvent, render, screen, within } from "@testing-library/react";
import { type ReactNode } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { HostIpcProvider } from "../../adapter/HostIpcProvider";
import branchExplorerI18n from "../../i18n";
import BranchExplorerPage from "../branchExplorerPage";

import type {
  Branch,
  PluginBridge,
  Revision,
} from "@lore-vcs/desktop-plugins-sdk";

// jsdom lacks ResizeObserver (used by EDS / the visualizer viewport).
if (typeof globalThis.ResizeObserver === "undefined") {
  globalThis.ResizeObserver = class {
    observe(): void {
      // intentionally empty
    }
    unobserve(): void {
      // intentionally empty
    }
    disconnect(): void {
      // intentionally empty
    }
  } as unknown as typeof ResizeObserver;
}

// jsdom implements no SVG text metrics, so the visualizer's label measurement
// throws and the graph falls into its ErrorBoundary before any node renders.
if (
  typeof (SVGElement.prototype as unknown as Record<string, unknown>)
    .getComputedTextLength !== "function"
) {
  (
    SVGElement.prototype as unknown as Record<string, unknown>
  ).getComputedTextLength = function getComputedTextLength(this: SVGElement) {
    return (this.textContent?.length ?? 0) * 7;
  };
}

// jsdom implements no scrolling; the sidebar reveals graph selections with it.
if (typeof Element.prototype.scrollIntoView !== "function") {
  Element.prototype.scrollIntoView = function scrollIntoView() {
    // intentionally empty
  };
}

function makeBranch(
  overrides: Partial<Branch> & Pick<Branch, "id" | "name">
): Branch {
  return {
    location: "remote",
    latest: "",
    stack: [],
    category: "",
    creator: "",
    created: 0,
    isCurrent: false,
    archived: false,
    ...overrides,
  } as Branch;
}

// Controllable host bridge for the page shell. Exposes bridge.log plus the
// data/commands planes the adapter AND the shell touch. data.on is replay-1
// (fires immediately with the current value); data.get parks resolvers so
// tests drive delivery via publishArchived; mutations and refreshes park
// settlers so tests can assert the in-flight state before resolving.
// Genesis parent is the all-zeros sentinel, not "". revisionBatcher warns that
// rewriting it to "" leaves a genesis-rooted branch permanently
// not-fully-loaded and the progressive-load saga looping — a hung test, not a
// red one.
const ZERO_HASH = "0".repeat(64);

function makeRevision(
  revision: string,
  revisionNumber: number,
  parent: string
): Revision {
  return {
    revision,
    revisionNumber,
    parent: [parent, ZERO_HASH],
    metadata: {
      repositoryId: "repo-1",
      timestamp: Date.UTC(2026, 7, 5, 16, 8, 12),
      title: "t",
      message: "Fix the bug",
      branch: "b1",
      "merged-by": "",
      "created-by": "u1",
      "committed-by": "u1",
      "reviewed-by": "",
      "change-request": "",
      "status-checks": "",
    },
  } as unknown as Revision;
}

function makeBridge(
  revisionsByBranch: Readonly<Record<string, readonly Revision[]>> = {},
  appLanguage: { language: string; locale: string } = {
    language: "en",
    locale: "en",
  },
  currentUser: { id: string; name: string } | null = null,
  initialRemoteEnabled = true,
  localOnly = false,
  coldBranchList = false
) {
  const disposer = { dispose: vi.fn() };
  const languageSubscribers: Array<
    (language: { language: string; locale: string }) => void
  > = [];

  // data.on("repository.branches") subscribers — replay-1: fires immediately
  // with the current value, then on every publishBranches call.
  const branchesSubscribers: Array<
    (list: readonly Branch[] | undefined) => void
  > = [];
  // The adapter also subscribes to data.on("repository.currentRevision").
  const currentRevisionSubscribers: Array<(revision: string | null) => void> =
    [];
  // data.on("repository.archivedBranches") subscribers — replay-1.
  const archivedBranchesSubscribers: Array<(list: readonly Branch[]) => void> =
    [];
  // Track the last published branches for replay-1 on late subscribers.
  let lastPublishedBranches: readonly Branch[] | undefined = coldBranchList
    ? undefined
    : [];
  const currentBranchSubscribers: Array<(branch: Branch | null) => void> = [];
  let lastPublishedCurrentBranch: Branch | null = null;
  let lastPublishedArchived: readonly Branch[] = [];
  let lastPublishedCurrentRevision: string | null = null;
  // data.on("repository.remoteBranchesEnabled") subscribers — replay-1.
  const remoteEnabledSubscribers: Array<(enabled: boolean) => void> = [];
  let lastPublishedRemoteEnabled = initialRemoteEnabled;
  const remoteScopeSubscribers: Array<(scope: "mine" | "all" | null) => void> =
    [];
  let lastPublishedRemoteScope: "mine" | "all" | null = null;

  // data.get("repository.archivedBranches"): park resolvers; publishArchived
  // drives delivery so the trailing-refetch test can control resolution timing.
  const pendingArchivedResolvers: Array<(list: readonly Branch[]) => void> = [];
  const archivedBranchesSpy = vi.fn(
    () =>
      new Promise<readonly Branch[]>((resolve) => {
        pendingArchivedResolvers.push(resolve);
      })
  );

  const usersSpy = vi.fn(
    (_args: { userIds: string[] }) =>
      Promise.resolve({}) as Promise<Record<string, { name: string } | null>>
  );

  // Mutation spies: each parks a {resolve,reject} settler.
  type Settler = {
    resolve: (v?: unknown) => void;
    reject: (e: unknown) => void;
  };
  const parkSettler = (q: Settler[]) =>
    vi.fn(
      () => new Promise<void>((resolve, reject) => q.push({ resolve, reject }))
    );
  const pendingSwitch: Settler[] = [];
  const pendingCreate: Settler[] = [];
  const pendingDelete: Settler[] = [];
  const pendingMerge: Settler[] = [];
  const pendingSync: Settler[] = [];
  const switchBranchSpy = parkSettler(pendingSwitch);
  const createBranchSpy = parkSettler(pendingCreate);
  const deleteBranchSpy = parkSettler(pendingDelete);
  const mergeBranchSpy = parkSettler(pendingMerge);
  const syncToRevisionSpy = parkSettler(pendingSync);
  const settleAll = (q: Settler[], err?: string) => {
    for (const s of q.splice(0)) err ? s.reject(new Error(err)) : s.resolve();
  };

  // Refresh spies: park resolvers so the reload path can be held in-flight.
  const pendingRefreshBranches: Array<() => void> = [];
  const refreshBranchesSpy = vi.fn(
    () => new Promise<void>((resolve) => pendingRefreshBranches.push(resolve))
  );

  // Stream spy for repository.fetchRevisions (reload path). The stream handle is
  // a PromiseLike<void> with a cancel() method; park resolvers so the test
  // can hold it in-flight.
  const pendingRefreshRevisions: Array<() => void> = [];
  const refreshRevisionsSpy = vi.fn(
    () => new Promise<void>((resolve) => pendingRefreshRevisions.push(resolve))
  );

  // data.on: replay-1 subscriptions. Fires immediately with the current
  // value, then on every publish call.
  const dataOnSpy = vi.fn((key: string, cb: (value: unknown) => void) => {
    if (key === "repository.branches") {
      branchesSubscribers.push(cb as (list: readonly Branch[]) => void);
      // REPLAY-1: fire immediately with the current value.
      queueMicrotask(() =>
        (cb as (list: readonly Branch[]) => void)(lastPublishedBranches)
      );
      return disposer;
    }
    if (key === "repository.currentBranch") {
      currentBranchSubscribers.push(cb as (branch: Branch | null) => void);
      queueMicrotask(() =>
        (cb as (branch: Branch | null) => void)(lastPublishedCurrentBranch)
      );
      return disposer;
    }
    if (key === "repository.currentRevision") {
      currentRevisionSubscribers.push(cb as (revision: string | null) => void);
      // REPLAY-1: fire immediately with the current value (null until a
      // test publishes one).
      queueMicrotask(() =>
        (cb as (revision: string | null) => void)(lastPublishedCurrentRevision)
      );
      return disposer;
    }
    if (key === "repository.archivedBranches") {
      archivedBranchesSubscribers.push(cb as (list: readonly Branch[]) => void);
      queueMicrotask(() =>
        (cb as (list: readonly Branch[]) => void)(lastPublishedArchived)
      );
      return disposer;
    }
    if (key === "repository.remoteBranchesEnabled") {
      remoteEnabledSubscribers.push(cb as (enabled: boolean) => void);
      queueMicrotask(() =>
        (cb as (enabled: boolean) => void)(lastPublishedRemoteEnabled)
      );
      return disposer;
    }
    if (key === "repository.remoteBranchScope") {
      remoteScopeSubscribers.push(cb as (scope: "mine" | "all" | null) => void);
      queueMicrotask(() =>
        (cb as (scope: "mine" | "all" | null) => void)(lastPublishedRemoteScope)
      );
      return disposer;
    }
    if (key === "repository.current") {
      queueMicrotask(() =>
        (cb as (repo: unknown) => void)({
          path: "/repo",
          name: "repo",
          localOnly,
        })
      );
      return disposer;
    }
    if (key === "app.language") {
      // REPLAY-1: the host emits its current language immediately, which is
      // what unhides the visualizer's translated text.
      languageSubscribers.push(cb as (l: typeof appLanguage) => void);
      queueMicrotask(() => cb(appLanguage));
      return disposer;
    }
    return disposer;
  });

  // data.get: one-shot reads. Routes by key.
  const dataGetSpy = vi.fn((key: string, args?: unknown) => {
    if (key === "repository.archivedBranches") {
      return archivedBranchesSpy();
    }
    if (key === "repository.branches") {
      return Promise.resolve(lastPublishedBranches);
    }
    if (key === "repository.revisions") {
      const branchId = (args as { branchId: string })?.branchId;
      const revisions = revisionsByBranch[branchId] ?? [];
      return Promise.resolve(revisions);
    }
    if (key === "repository.currentUser") {
      return Promise.resolve(currentUser);
    }
    return Promise.resolve(null);
  });

  // commands.call: routes by command name to the appropriate spy.
  const commandsCallSpy = vi.fn((key: string, args: unknown) => {
    if (key === "repository.switch") {
      return switchBranchSpy((args as { branch: string }).branch);
    }
    if (key === "repository.create") {
      return createBranchSpy(args);
    }
    if (key === "repository.archive") {
      return deleteBranchSpy((args as { branchName: string }).branchName);
    }
    if (key === "repository.merge") {
      return mergeBranchSpy((args as { branchName: string }).branchName);
    }
    if (key === "repository.syncToRevision") {
      return syncToRevisionSpy(args);
    }
    if (key === "repository.refreshBranches") {
      return refreshBranchesSpy();
    }
    if (key === "repository.users") {
      return usersSpy(args as { userIds: string[] });
    }
    return Promise.resolve(undefined);
  });

  // commands.stream: routes by command name. Returns a PromiseLike with
  // cancel(). The revisions stream for reload parks a resolver; the
  // revisionHistory stream for the adapter's short-circuit handler delivers
  // revision fixtures immediately.
  const commandsStreamSpy = vi.fn(
    (
      key: string,
      args: unknown,
      cbs?: {
        next?(v: unknown): void;
        error?(e: Error): void;
        complete?(): void;
      }
    ) => {
      if (key === "repository.fetchRevisions") {
        const streamArgs = args as { branchIds: string[]; length?: number };
        // If callbacks are provided (adapter's readRevisionsViaStream), deliver
        // revision fixtures immediately per branch.
        if (cbs) {
          for (const branchId of streamArgs.branchIds) {
            const revisions = revisionsByBranch[branchId] ?? [];
            cbs.next?.({ branchId, revisions });
          }
          cbs.complete?.();
          return {
            then: (r: (v: void) => void) => r(undefined as unknown as void),
            cancel: vi.fn(),
          };
        }
        // No callbacks (page reload path): park a resolver.
        const p = refreshRevisionsSpy();
        return Object.assign(p, { cancel: vi.fn() });
      }
      if (key === "repository.revisionHistory") {
        // The adapter's revisionHistory handler streams revisions for a branch.
        const streamArgs = args as { branch?: string; revision?: string };
        if (cbs) {
          const branchId = streamArgs.branch;
          if (branchId) {
            const revisions = revisionsByBranch[branchId] ?? [];
            for (const rev of revisions) {
              cbs.next?.(rev);
            }
          }
          cbs.complete?.();
        }
        return {
          then: (r: (v: void) => void) => r(undefined as unknown as void),
          cancel: vi.fn(),
        };
      }
      return {
        then: (r: (v: void) => void) => r(undefined as unknown as void),
        cancel: vi.fn(),
      };
    }
  );

  const bridge = {
    pluginId: "@lore/branch-explorer",
    log: vi.fn(),
    data: {
      get: dataGetSpy,
      on: dataOnSpy,
    },
    commands: {
      call: commandsCallSpy,
      stream: commandsStreamSpy,
      register: vi.fn(() => disposer),
      execute: vi.fn(() => Promise.resolve(undefined)),
    },
  } as unknown as PluginBridge;

  const flush = () => Promise.resolve();

  return {
    bridge,
    disposer,
    dataOnSpy,
    dataGetSpy,
    archivedBranchesSpy,
    usersSpy,
    refreshBranchesSpy,
    refreshRevisionsSpy,
    switchBranchSpy,
    createBranchSpy,
    deleteBranchSpy,
    mergeBranchSpy,
    syncToRevisionSpy,
    commandsCallSpy,
    publishLanguage: async (language: { language: string; locale: string }) => {
      for (const sub of languageSubscribers) sub(language);
      await flush();
    },
    publishBranches: async (list: readonly Branch[] | undefined) => {
      lastPublishedBranches = list;
      for (const sub of branchesSubscribers) sub(list);
      await flush();
    },
    publishCurrentBranch: async (branch: Branch | null) => {
      lastPublishedCurrentBranch = branch;
      for (const sub of currentBranchSubscribers) sub(branch);
      await flush();
    },
    publishRemoteEnabled: async (enabled: boolean) => {
      lastPublishedRemoteEnabled = enabled;
      for (const sub of remoteEnabledSubscribers) sub(enabled);
      await flush();
    },
    publishRemoteScope: async (scope: "mine" | "all" | null) => {
      lastPublishedRemoteScope = scope;
      for (const sub of remoteScopeSubscribers) sub(scope);
      await flush();
    },
    publishCurrentRevision: async (revision: string | null) => {
      lastPublishedCurrentRevision = revision;
      for (const sub of currentRevisionSubscribers) sub(revision);
      await flush();
    },
    publishArchived: async (list: readonly Branch[]) => {
      for (const resolve of pendingArchivedResolvers.splice(0)) resolve(list);
      await flush();
    },
    publishArchivedViaSubscription: async (list: readonly Branch[]) => {
      lastPublishedArchived = list;
      for (const sub of archivedBranchesSubscribers) sub(list);
      await flush();
    },
    resolveSwitch: async () => {
      settleAll(pendingSwitch);
      await flush();
    },
    rejectSwitch: async (m: string) => {
      settleAll(pendingSwitch, m);
      await flush();
    },
    resolveCreate: async () => {
      settleAll(pendingCreate);
      await flush();
    },
    rejectCreate: async (m: string) => {
      settleAll(pendingCreate, m);
      await flush();
    },
    // Rejects with the SerializedError plain object Redux Toolkit's .unwrap()
    // re-throws — a bare `{name, message}`, not an Error. rejectCreate's real
    // Error can't reproduce the [object Object] regression, since reading
    // `.message` off an Error works either way.
    rejectCreateSerialized: async (m: string) => {
      for (const s of pendingCreate.splice(0))
        s.reject({ name: "Error", message: m });
      await flush();
    },
    resolveDelete: async () => {
      settleAll(pendingDelete);
      await flush();
    },
    rejectDelete: async (m: string) => {
      settleAll(pendingDelete, m);
      await flush();
    },
    resolveMerge: async () => {
      settleAll(pendingMerge);
      await flush();
    },
    rejectMerge: async (m: string) => {
      settleAll(pendingMerge, m);
      await flush();
    },
    resolveSync: async () => {
      settleAll(pendingSync);
      await flush();
    },
    resolveRefreshBranches: async () => {
      for (const resolve of pendingRefreshBranches.splice(0)) resolve();
      await flush();
    },
  };
}

// Stands in for the host's activation signal (PluginSurfaceRenderer provides
// the real one). Tests flip it with setPageActive to simulate the user
// navigating to and from the page while it stays mounted.
let pageActive = true;
const activationListeners: Array<() => void> = [];
const testPageActivation: PluginPageActivation = {
  isActive: () => pageActive,
  subscribe: (onChange) => {
    activationListeners.push(onChange);
    return () => {
      const i = activationListeners.indexOf(onChange);
      if (i !== -1) activationListeners.splice(i, 1);
    };
  },
};

function setPageActive(active: boolean): void {
  pageActive = active;
  for (const listener of [...activationListeners]) listener();
}

function renderWithBridge(node: ReactNode, bridge: PluginBridge) {
  return render(
    <PluginBridgeContext.Provider value={bridge}>
      <PluginPageActivationContext.Provider value={testPageActivation}>
        {node}
      </PluginPageActivationContext.Provider>
    </PluginBridgeContext.Provider>
  );
}

describe("BranchExplorerPage", () => {
  afterEach(() => {
    vi.restoreAllMocks();
    delete (window as unknown as { ue?: unknown }).ue;
  });

  it("wires the real HostIpcProvider on mount — renders the visualizer against bridge.data, not the mock provider", async () => {
    const initSpy = vi.spyOn(HostIpcProvider.prototype, "init");
    const { bridge, dataOnSpy } = makeBridge();

    await act(async () => {
      renderWithBridge(<BranchExplorerPage />, bridge);
    });

    // Visualizer mounted.
    expect(screen.getByTestId("branch-explorer-root")).toBeTruthy();
    // Adapter initialized once and subscribed to real host state via
    // bridge.data — the definitive "real provider, not the mock" signal
    // (the mock provider never touches the bridge).
    expect(initSpy).toHaveBeenCalledTimes(1);
    expect(
      dataOnSpy.mock.calls.some(
        ([key]: [string]) => key === "repository.branches"
      )
    ).toBe(true);
  });

  describe("remote branches control", () => {
    const setRemoteCalls = (h: ReturnType<typeof makeBridge>) =>
      h.commandsCallSpy.mock.calls.filter(
        ([key]: [string]) => key === "repository.setRemoteBranchesEnabled"
      );

    const remoteToggle = () => screen.getByRole("button", { name: "Remote" });

    it("shows the Remote toggle off while Remote is off, and pressing it asks the host to turn it on", async () => {
      const h = makeBridge({}, undefined, null, false);
      await act(async () => {
        renderWithBridge(<BranchExplorerPage />, h.bridge);
      });

      expect(remoteToggle().getAttribute("aria-pressed")).toBe("false");
      fireEvent.click(remoteToggle());

      expect(setRemoteCalls(h)).toEqual([
        ["repository.setRemoteBranchesEnabled", { enabled: true }],
      ]);
    });

    it("shows the toggle on once Remote is on, and pressing it turns Remote off", async () => {
      const h = makeBridge({}, undefined, null, false);
      await act(async () => {
        renderWithBridge(<BranchExplorerPage />, h.bridge);
      });
      await act(async () => {
        await h.publishRemoteEnabled(true);
      });

      expect(remoteToggle().getAttribute("aria-pressed")).toBe("true");
      fireEvent.click(remoteToggle());

      expect(setRemoteCalls(h)).toEqual([
        ["repository.setRemoteBranchesEnabled", { enabled: false }],
      ]);
    });

    const setScopeCalls = (h: ReturnType<typeof makeBridge>) =>
      h.commandsCallSpy.mock.calls.filter(
        ([key]: [string]) => key === "repository.setRemoteBranchScope"
      );
    const scopeGroup = () =>
      screen.queryByRole("group", { name: "Show remote branches" });

    it("renders the Remote toggle in the toolbar, not the branch list", async () => {
      const h = makeBridge({}, undefined, null, false);
      await act(async () => {
        renderWithBridge(<BranchExplorerPage />, h.bridge);
      });

      const toolbar = screen.getByRole("toolbar");
      expect(within(toolbar).getByRole("button", { name: "Remote" })).toBe(
        remoteToggle()
      );
      expect(
        within(screen.getByLabelText("Branch list")).queryByRole("button", {
          name: "Remote",
        })
      ).toBe(null);
    });

    it("hides the scope chips while Remote is off", async () => {
      const h = makeBridge({}, undefined, null, false);
      await act(async () => {
        renderWithBridge(<BranchExplorerPage />, h.bridge);
      });

      expect(scopeGroup()).toBe(null);
    });

    it("shows the active scope once Remote is on, and choosing All or Only mine asks the host to change it", async () => {
      const h = makeBridge({}, undefined, null, true);
      await act(async () => {
        renderWithBridge(<BranchExplorerPage />, h.bridge);
      });
      await act(async () => {
        await h.publishRemoteScope("mine");
      });

      const group = scopeGroup()!;
      expect(
        within(screen.getByRole("toolbar")).getByRole("group", {
          name: "Show remote branches",
        })
      ).toBe(group);
      const mine = within(group).getByRole("button", { name: "Only mine" });
      const all = within(group).getByRole("button", { name: "All" });
      expect(mine.getAttribute("aria-pressed")).toBe("true");
      expect(all.getAttribute("aria-pressed")).toBe("false");

      fireEvent.click(all);
      expect(setScopeCalls(h)).toEqual([
        ["repository.setRemoteBranchScope", { scope: "all" }],
      ]);

      await act(async () => {
        await h.publishRemoteScope("all");
      });
      expect(all.getAttribute("aria-pressed")).toBe("true");
      fireEvent.click(mine);
      expect(setScopeCalls(h).at(-1)).toEqual([
        "repository.setRemoteBranchScope",
        { scope: "mine" },
      ]);
    });

    it("explains an Only mine list with no remote branches and Show all switches to All", async () => {
      const h = makeBridge({}, undefined, null, true);
      await act(async () => {
        renderWithBridge(<BranchExplorerPage />, h.bridge);
      });
      await act(async () => {
        await h.publishRemoteScope("mine");
        await h.publishBranches([
          makeBranch({ id: "b1", name: "main", location: "local" }),
        ]);
      });

      const list = screen.getByLabelText("Branch list");
      fireEvent.click(within(list).getByRole("button", { name: "Show all" }));
      expect(setScopeCalls(h)).toEqual([
        ["repository.setRemoteBranchScope", { scope: "all" }],
      ]);
    });

    it("shows no Only mine hint while the remote list is still loading", async () => {
      const h = makeBridge({}, undefined, null, true);
      await act(async () => {
        renderWithBridge(<BranchExplorerPage />, h.bridge);
      });
      await act(async () => {
        await h.publishRemoteScope("mine");
        await h.publishBranches([
          makeBranch({ id: "b1", name: "main", location: "local" }),
        ]);
      });
      expect(screen.getByRole("button", { name: "Show all" })).toBeTruthy();

      await act(async () => {
        await h.publishBranches(undefined);
      });
      expect(screen.queryByRole("button", { name: "Show all" })).toBe(null);
      expect(screen.getByText("main")).toBeTruthy();
    });

    it("shows no Only mine hint once a remote branch is listed or the scope is All", async () => {
      const h = makeBridge({}, undefined, null, true);
      await act(async () => {
        renderWithBridge(<BranchExplorerPage />, h.bridge);
      });
      await act(async () => {
        await h.publishRemoteScope("mine");
        await h.publishBranches([
          makeBranch({ id: "b1", name: "main", location: "local" }),
          makeBranch({ id: "b2", name: "mine", location: "remote" }),
        ]);
      });
      expect(screen.queryByRole("button", { name: "Show all" })).toBe(null);

      await act(async () => {
        await h.publishRemoteScope("all");
        await h.publishBranches([
          makeBranch({ id: "b1", name: "main", location: "local" }),
        ]);
      });
      expect(screen.queryByRole("button", { name: "Show all" })).toBe(null);
    });

    it("shows no control for a local-only repository", async () => {
      const h = makeBridge({}, undefined, null, false, true);
      await act(async () => {
        renderWithBridge(<BranchExplorerPage />, h.bridge);
      });

      expect(screen.queryByRole("button", { name: /^remote$/i })).toBe(null);
    });
  });

  describe("remote branches mode", () => {
    const branchListArgs = (spy: ReturnType<typeof vi.spyOn>) =>
      spy.mock.calls
        .filter(([, name]: [string, string]) => name === "lore_branch_list")
        .map(([, , args]: [string, string, Record<string, boolean>]) => args);

    const currentMain = makeBranch({
      id: "b1",
      name: "main",
      location: "local",
      latest: "r1",
      isCurrent: true,
    });

    // Parks every history load the graph starts, returning their cancel spies.
    const parkRevisionLoads = (h: ReturnType<typeof makeBridge>) => {
      const stream = vi.mocked(h.bridge.commands.stream);
      const deliverNow = stream.getMockImplementation()!;
      const cancels: Array<ReturnType<typeof vi.fn>> = [];
      stream.mockImplementation(((key: string, args: unknown, cbs: unknown) => {
        if (key !== "repository.fetchRevisions" || !cbs) {
          return deliverNow(key as never, args as never, cbs as never);
        }
        const cancel = vi.fn();
        cancels.push(cancel);
        return { then: () => undefined, cancel };
      }) as typeof deliverNow);
      return cancels;
    };

    it("visualizer remounts with remoteBranchesEnabled false", async () => {
      const sendSpy = vi.spyOn(HostIpcProvider.prototype, "send");
      const h = makeBridge({}, undefined, null, false);

      await act(async () => {
        renderWithBridge(<BranchExplorerPage />, h.bridge);
      });

      expect(branchListArgs(sendSpy)).toEqual([{ Local: true }]);

      sendSpy.mockClear();
      await act(async () => {
        await h.publishRemoteEnabled(true);
      });

      expect(branchListArgs(sendSpy)).toEqual([
        { Local: true },
        { Remote: true },
      ]);

      sendSpy.mockClear();
      await act(async () => {
        await h.publishRemoteEnabled(false);
      });

      expect(branchListArgs(sendSpy)).toEqual([{ Local: true }]);
    });

    it("holds a Remote flip made while hidden until the page shows", async () => {
      const sendSpy = vi.spyOn(HostIpcProvider.prototype, "send");
      const disposeSpy = vi.spyOn(HostIpcProvider.prototype, "dispose");
      const h = makeBridge({}, undefined, null, false);
      await act(async () => {
        renderWithBridge(<BranchExplorerPage />, h.bridge);
      });

      sendSpy.mockClear();
      act(() => {
        setPageActive(false);
      });
      try {
        await act(async () => {
          await h.publishRemoteEnabled(true);
        });

        expect(branchListArgs(sendSpy)).toEqual([]);
        expect(disposeSpy).not.toHaveBeenCalled();
        expect(
          screen
            .getByRole("button", { name: "Remote" })
            .getAttribute("aria-pressed")
        ).toBe("true");
      } finally {
        await act(async () => {
          setPageActive(true);
        });
      }

      expect(disposeSpy).toHaveBeenCalledTimes(1);
      expect(branchListArgs(sendSpy)).toEqual([
        { Local: true },
        { Remote: true },
      ]);
    });

    it("cancels the old graph's in-flight history loads when Remote flips", async () => {
      const h = makeBridge({}, undefined, null, false);
      const stream = vi.mocked(h.bridge.commands.stream);
      const deliverNow = stream.getMockImplementation()!;
      const cancels: Array<ReturnType<typeof vi.fn>> = [];
      stream.mockImplementation(((key: string, args: unknown, cbs: unknown) => {
        if (key !== "repository.fetchRevisions" || !cbs) {
          return deliverNow(key as never, args as never, cbs as never);
        }
        const cancel = vi.fn();
        cancels.push(cancel);
        return { then: () => undefined, cancel };
      }) as typeof deliverNow);
      await h.publishBranches([
        makeBranch({
          id: "b1",
          name: "main",
          location: "local",
          latest: "r1",
          isCurrent: true,
        }),
      ]);
      await act(async () => {
        renderWithBridge(<BranchExplorerPage />, h.bridge);
      });
      expect(cancels.length).toBeGreaterThan(0);
      const oldGraphLoads = [...cancels];

      await act(async () => {
        await h.publishRemoteEnabled(true);
      });

      for (const cancel of oldGraphLoads) expect(cancel).toHaveBeenCalled();
      expect(cancels.length).toBeGreaterThan(oldGraphLoads.length);
      for (const cancel of cancels.slice(oldGraphLoads.length)) {
        expect(cancel).not.toHaveBeenCalled();
      }
    });

    // A renderer busy with the old graph delays the remount's commit by
    // seconds; its loads must stop when the flag arrives, not at the commit.
    it("cancels the old graph's loads when the flag arrives, before React re-renders", async () => {
      const h = makeBridge({}, undefined, null, false);
      const cancels = parkRevisionLoads(h);
      await h.publishBranches([currentMain]);
      await act(async () => {
        renderWithBridge(<BranchExplorerPage />, h.bridge);
      });
      expect(cancels.length).toBeGreaterThan(0);
      const oldGraphLoads = [...cancels];

      let published: Promise<void> = Promise.resolve();
      await act(async () => {
        published = h.publishRemoteEnabled(true);
        for (const cancel of oldGraphLoads) expect(cancel).toHaveBeenCalled();
        await published;
      });
    });

    it("keeps a live graph when Remote flips back before the remount renders", async () => {
      const sendSpy = vi.spyOn(HostIpcProvider.prototype, "send");
      const h = makeBridge({}, undefined, null, false);
      const cancels = parkRevisionLoads(h);
      await h.publishBranches([currentMain]);
      await act(async () => {
        renderWithBridge(<BranchExplorerPage />, h.bridge);
      });

      sendSpy.mockClear();
      const before = cancels.length;
      await act(async () => {
        void h.publishRemoteEnabled(true);
        await h.publishRemoteEnabled(false);
      });

      expect(branchListArgs(sendSpy)).toEqual([{ Local: true }]);
      const liveLoads = cancels.slice(before);
      expect(liveLoads.length).toBeGreaterThan(0);
      for (const cancel of liveLoads) expect(cancel).not.toHaveBeenCalled();
    });

    it("does not remount when the first value arrives", async () => {
      const sendSpy = vi.spyOn(HostIpcProvider.prototype, "send");
      const h = makeBridge();

      await act(async () => {
        renderWithBridge(<BranchExplorerPage />, h.bridge);
      });

      expect(branchListArgs(sendSpy)).toEqual([
        { Local: true },
        { Remote: true },
      ]);
    });
  });

  it("renders the shell: toolbar (Reload + New Branch), branch sidebar, and the in-process visualizer", async () => {
    const { bridge } = makeBridge();

    await act(async () => {
      renderWithBridge(<BranchExplorerPage />, bridge);
    });

    expect(screen.getByRole("button", { name: /reload/i })).toBeTruthy();
    expect(screen.getByRole("button", { name: /new branch/i })).toBeTruthy();
    expect(screen.getByLabelText("Branch list")).toBeTruthy();
    expect(screen.getByTestId("branch-explorer-root")).toBeTruthy();
  });

  // An empty bridge settles as a repo with no revisions, so no loading overlay remains.
  it("lets the branch sidebar scroll horizontally and vertically", async () => {
    const { bridge } = makeBridge();

    await act(async () => {
      renderWithBridge(<BranchExplorerPage />, bridge);
    });

    const scroller = screen.getByTestId("branch-explorer-sidebar-scroller");
    expect(scroller.style.overflow).toBe("auto");
    expect(screen.getByLabelText("Branch list").style.overflow).toBe("hidden");
  });

  it("isolates the visualizer pane so its overlays cannot stack above host menus", async () => {
    const { bridge } = makeBridge();

    await act(async () => {
      renderWithBridge(<BranchExplorerPage />, bridge);
    });

    const pane = screen.getByTestId("branch-explorer-viz-pane");
    expect(pane.style.isolation).toBe("isolate");
    // The graph waits one tick for the host's Remote setting before listing.
    expect(
      pane.contains(await screen.findByTestId("no-revisions-message"))
    ).toBe(true);
  });

  describe("host language", () => {
    afterEach(async () => {
      await act(async () => {
        await branchExplorerI18n.changeLanguage("en");
      });
      branchExplorerI18n.removeResourceBundle("fr", "translation");
    });

    it("re-renders the toolbar and accessible labels when the host language changes", async () => {
      branchExplorerI18n.addResourceBundle("fr", "translation", {
        "page.toolbarAriaLabel": "Actions de l'explorateur de branches",
        "page.reload": "Recharger",
        "page.newBranch": "Nouvelle branche",
        "page.branchListAriaLabel": "Liste des branches",
        "newBranch.dialogAriaLabel": "Boîte de dialogue de nouvelle branche",
      });
      const { bridge, publishLanguage } = makeBridge();

      await act(async () => {
        renderWithBridge(<BranchExplorerPage />, bridge);
      });
      await act(async () => {
        fireEvent.click(screen.getByRole("button", { name: "New Branch" }));
      });
      expect(
        await screen.findByRole("dialog", { name: "New branch dialog" })
      ).toBeTruthy();

      await act(async () => {
        await publishLanguage({ language: "fr", locale: "fr-FR" });
      });

      expect(branchExplorerI18n.language).toBe("fr");
      expect(
        screen.getByRole("button", { name: "Recharger", hidden: true })
      ).toBeTruthy();
      expect(
        screen.getByRole("button", { name: "Nouvelle branche", hidden: true })
      ).toBeTruthy();
      expect(
        screen.getByLabelText("Actions de l'explorateur de branches")
      ).toBeTruthy();
      expect(screen.getByLabelText("Liste des branches")).toBeTruthy();
      expect(
        screen.queryByRole("button", { name: "Reload", hidden: true })
      ).toBeNull();
      expect(
        screen.getByRole("dialog", {
          name: "Boîte de dialogue de nouvelle branche",
        })
      ).toBeTruthy();

      await act(async () => {
        await publishLanguage({ language: "xx", locale: "xx-XX" });
      });

      expect(
        screen.getByRole("button", { name: "Reload", hidden: true })
      ).toBeTruthy();
      expect(screen.getByLabelText("Branch list")).toBeTruthy();
      expect(
        screen.getByRole("dialog", { name: "New branch dialog" })
      ).toBeTruthy();
    });

    it("falls back to English text for an unsupported host language", async () => {
      const { bridge } = makeBridge({}, { language: "xx", locale: "xx-XX" });

      await act(async () => {
        renderWithBridge(<BranchExplorerPage />, bridge);
      });

      expect(screen.getByRole("button", { name: "Reload" })).toBeTruthy();
      expect(screen.getByRole("button", { name: "New Branch" })).toBeTruthy();
      expect(screen.getByLabelText("Branch Explorer actions")).toBeTruthy();
      expect(screen.getByLabelText("Branch list")).toBeTruthy();

      await act(async () => {
        fireEvent.click(screen.getByRole("button", { name: "New Branch" }));
      });
      expect(
        await screen.findByRole("dialog", { name: "New branch dialog" })
      ).toBeTruthy();
    });
  });

  it("populates and dedupes the sidebar from data.on('repository.branches')", async () => {
    const h = makeBridge();
    await act(async () => {
      renderWithBridge(<BranchExplorerPage />, h.bridge);
    });

    await act(async () => {
      await h.publishBranches([
        makeBranch({ id: "b1", name: "main", location: "local" }),
        // Same id, remote location — the projection's duplicate; must collapse.
        makeBranch({ id: "b1", name: "main", location: "remote" }),
        makeBranch({ id: "b2", name: "feature-a" }),
      ]);
    });

    expect(screen.getAllByText("main")).toHaveLength(1);
    expect(screen.getByText("feature-a")).toBeTruthy();

    // A later subscription fire updates the list.
    await act(async () => {
      await h.publishBranches([
        makeBranch({ id: "b1", name: "main" }),
        makeBranch({ id: "b3", name: "dev" }),
      ]);
    });
    expect(screen.getByText("dev")).toBeTruthy();
    expect(screen.queryByText("feature-a")).toBeNull();
  });

  it("resolves personal-branch creator names via commands.call('repository.users')", async () => {
    const h = makeBridge();
    h.usersSpy.mockResolvedValueOnce({ u1: { name: "Alice" } });
    await act(async () => {
      renderWithBridge(<BranchExplorerPage />, h.bridge);
    });

    await act(async () => {
      await h.publishBranches([
        makeBranch({
          id: "b1",
          name: "feat-abcd",
          category: "personal",
          creator: "u1",
        }),
      ]);
      // Flush the users() resolution + state update.
      await Promise.resolve();
    });

    expect(h.usersSpy).toHaveBeenCalledWith({ userIds: ["u1"] });
    // Label shape: `${authorName}+${branchName.slice(-4)}`.
    expect(screen.getByText("Alice+abcd")).toBeTruthy();
  });

  it("groups a live orphan under its deleted parent's [Archived] node", async () => {
    const h = makeBridge();
    await act(async () => {
      renderWithBridge(<BranchExplorerPage />, h.bridge);
    });

    // A live child whose parent (id "gone") is a deleted tombstone.
    await act(async () => {
      await h.publishBranches([
        makeBranch({
          id: "child",
          name: "child-branch",
          stack: [{ branch: "gone" }] as unknown as Branch["stack"],
        }),
      ]);
    });
    await act(async () => {
      await h.publishArchivedViaSubscription([
        makeBranch({ id: "gone", name: "gone-parent" }),
      ]);
    });

    expect(screen.getByText("[Archived] gone-parent")).toBeTruthy();
    expect(screen.getByText("child-branch")).toBeTruthy();
  });

  it("subscribes to repository.archivedBranches and updates the sidebar on later emissions without data.get", async () => {
    const h = makeBridge();
    await act(async () => {
      renderWithBridge(<BranchExplorerPage />, h.bridge);
    });

    // A live child whose parent (id "gone") is a deleted tombstone.
    await act(async () => {
      await h.publishBranches([
        makeBranch({
          id: "child",
          name: "child-branch",
          stack: [{ branch: "gone" }] as unknown as Branch["stack"],
        }),
      ]);
    });

    // Replay-1 delivered an empty array; no [Archived] node yet.
    expect(screen.queryByText("[Archived] gone-parent")).toBeNull();

    // A later convergence emit delivers the archived tombstone via the
    // subscription — no data.get call needed.
    await act(async () => {
      await h.publishArchivedViaSubscription([
        makeBranch({ id: "gone", name: "gone-parent" }),
      ]);
    });

    expect(screen.getByText("[Archived] gone-parent")).toBeTruthy();
    expect(screen.getByText("child-branch")).toBeTruthy();

    // The page must not have called data.get for archived branches at all —
    // the subscription is the sole delivery path.
    expect(h.archivedBranchesSpy).not.toHaveBeenCalled();
  });

  it("double-click switches a non-current branch by name; serializes concurrent switches", async () => {
    const h = makeBridge();
    await act(async () => {
      renderWithBridge(<BranchExplorerPage />, h.bridge);
    });
    await act(async () => {
      await h.publishBranches([
        makeBranch({ id: "b1", name: "main", isCurrent: true, latest: "r1" }),
        makeBranch({ id: "b2", name: "feature-a", latest: "r2" }),
        makeBranch({ id: "b3", name: "feature-b", latest: "r3" }),
      ]);
    });

    fireEvent.dblClick(screen.getByText("feature-a"));
    // A second switch while one is in flight is ignored.
    fireEvent.dblClick(screen.getByText("feature-b"));

    // The commandsCallSpy routes "repository.switch" to switchBranchSpy,
    // passing the extracted branch name.
    expect(h.switchBranchSpy).toHaveBeenCalledTimes(1);
    expect(h.switchBranchSpy.mock.calls[0][0]).toBe("feature-a");
    await act(async () => {
      await h.resolveSwitch();
    });
  });

  it("double-clicking the current branch issues no switch", async () => {
    const h = makeBridge();
    await act(async () => {
      renderWithBridge(<BranchExplorerPage />, h.bridge);
    });
    await act(async () => {
      await h.publishBranches([
        makeBranch({ id: "b1", name: "main", isCurrent: true, latest: "r1" }),
      ]);
    });

    fireEvent.dblClick(screen.getByText("main"));
    expect(h.switchBranchSpy).not.toHaveBeenCalled();
  });

  it("right-click → Archive calls repository.archive with the name, no local dialog", async () => {
    const h = makeBridge();
    await act(async () => {
      renderWithBridge(<BranchExplorerPage />, h.bridge);
    });
    await act(async () => {
      await h.publishBranches([
        makeBranch({ id: "b1", name: "main", isCurrent: true, latest: "r1" }),
        makeBranch({ id: "b2", name: "feature-a", latest: "r2" }),
      ]);
    });

    await act(async () => {
      fireEvent.contextMenu(screen.getByText("feature-a"));
    });
    await act(async () => {
      fireEvent.click(screen.getByRole("menuitem", { name: /archive/i }));
    });

    expect(h.deleteBranchSpy).toHaveBeenCalledTimes(1);
    expect(h.deleteBranchSpy.mock.calls[0][0]).toBe("feature-a");
    await act(async () => {
      await h.resolveDelete();
    });
  });

  it("Reload refreshes host branches only: no visualizer branch-list re-read, no revisions stream; progressbar covers the refresh", async () => {
    const h = makeBridge();
    await act(async () => {
      renderWithBridge(<BranchExplorerPage />, h.bridge);
    });
    await act(async () => {
      await h.publishBranches([
        makeBranch({ id: "b1", name: "main", latest: "r1" }),
      ]);
    });

    expect(screen.queryByRole("progressbar")).toBeNull();
    const reloadButton = screen.getByRole("button", { name: /reload/i });
    expect(reloadButton.hasAttribute("disabled")).toBe(false);

    // The visualizer's branch-list short-circuit reads
    // data.get("repository.branches"); its call count is the observable for
    // "the visualizer re-requested its branch list".
    const branchListReads = () =>
      h.dataGetSpy.mock.calls.filter(
        ([key]: [string]) => key === "repository.branches"
      ).length;
    const readsBeforeReload = branchListReads();

    await act(async () => {
      fireEvent.click(reloadButton);
    });

    // Page progressbar + disabled button cover the refreshBranches phase only.
    expect(h.refreshBranchesSpy).toHaveBeenCalledTimes(1);
    expect(reloadButton.hasAttribute("disabled")).toBe(true);
    expect(screen.getByRole("progressbar")).toBeTruthy();
    expect(branchListReads()).toBe(readsBeforeReload);

    await act(async () => {
      await h.resolveRefreshBranches();
    });

    // No visualizer branch-list re-read and no host-Redux-only revisions
    // stream: the refreshed list reaches the visualizer only through
    // data.on("repository.branches") → per-branch platform events, never a
    // forced re-run of its own load cycle.
    expect(branchListReads()).toBe(readsBeforeReload);
    expect(h.refreshRevisionsSpy).not.toHaveBeenCalled();
    expect(reloadButton.hasAttribute("disabled")).toBe(false);
    expect(screen.queryByRole("progressbar")).toBeNull();
  });

  it("New Branch opens the modal and creates via commands.call('repository.create')", async () => {
    const h = makeBridge();
    await act(async () => {
      renderWithBridge(<BranchExplorerPage />, h.bridge);
    });
    await act(async () => {
      await h.publishBranches([
        makeBranch({ id: "b1", name: "main", isCurrent: true, latest: "r1" }),
      ]);
    });

    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: /new branch/i }));
    });
    await act(async () => {
      fireEvent.change(screen.getByPlaceholderText("feature/my-branch"), {
        target: { value: "feature-new" },
      });
    });
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: /^create$/i }));
    });

    // The commandsCallSpy routes "repository.create" to createBranchSpy,
    // passing the full args object.
    expect(h.createBranchSpy).toHaveBeenCalledTimes(1);
    expect(h.createBranchSpy.mock.calls[0][0]).toEqual({
      branch: "feature-new",
      baseBranch: undefined,
    });
    await act(async () => {
      await h.resolveCreate();
    });
  });

  it("clicking a branch focuses its lane via provider.focusRevision(id, latest); zero-revision guarded", async () => {
    const focusSpy = vi.spyOn(HostIpcProvider.prototype, "focusRevision");
    const h = makeBridge();
    await act(async () => {
      renderWithBridge(<BranchExplorerPage />, h.bridge);
    });
    await act(async () => {
      await h.publishBranches([
        makeBranch({ id: "b1", name: "main", latest: "rev-main" }),
        makeBranch({ id: "b2", name: "zero", latest: "0".repeat(40) }),
      ]);
    });

    fireEvent.click(screen.getByText("main"));
    expect(focusSpy).toHaveBeenCalledTimes(1);
    expect(focusSpy).toHaveBeenCalledWith("b1", "rev-main");

    // A branch whose latest is the zero-revision sentinel emits no focus.
    focusSpy.mockClear();
    fireEvent.click(screen.getByText("zero"));
    expect(focusSpy).not.toHaveBeenCalled();
  });

  it("drives provider.setVisible from the host's page activation signal", async () => {
    const setVisibleSpy = vi.spyOn(HostIpcProvider.prototype, "setVisible");
    const h = makeBridge();
    await act(async () => {
      renderWithBridge(<BranchExplorerPage />, h.bridge);
    });

    // Applied on mount, so a page rendered already-hidden stands down without
    // waiting for a transition.
    expect(setVisibleSpy).toHaveBeenLastCalledWith(true);

    act(() => {
      setPageActive(false);
    });
    expect(setVisibleSpy).toHaveBeenLastCalledWith(false);

    act(() => {
      setPageActive(true);
    });
    expect(setVisibleSpy).toHaveBeenLastCalledWith(true);
  });

  it("adds no window 'message' listener and never calls postMessage — archive/sync stay adapter-routed", async () => {
    const addSpy = vi.spyOn(window, "addEventListener");
    const postSpy = vi.spyOn(window, "postMessage");
    const h = makeBridge();

    await act(async () => {
      renderWithBridge(<BranchExplorerPage />, h.bridge);
    });
    await act(async () => {
      await h.publishBranches([
        makeBranch({ id: "b1", name: "main", latest: "r1" }),
      ]);
    });
    fireEvent.click(screen.getByText("main"));

    const messageListeners = addSpy.mock.calls.filter(
      ([type]) => type === "message"
    );
    expect(messageListeners).toHaveLength(0);
    expect(postSpy).not.toHaveBeenCalled();
  });

  it("disposes the adapter on unmount", async () => {
    const disposeSpy = vi.spyOn(HostIpcProvider.prototype, "dispose");
    const { bridge } = makeBridge();

    let unmount = () => {};
    await act(async () => {
      ({ unmount } = renderWithBridge(<BranchExplorerPage />, bridge));
    });

    expect(disposeSpy).not.toHaveBeenCalled();

    await act(async () => {
      unmount();
    });

    expect(disposeSpy).toHaveBeenCalledTimes(1);
  });
});

// Mutation lifecycle and error-posture guards (ref 21707 T1). These lock in
// the behaviors so future refactors don't silently drop regression coverage.
describe("BranchExplorerPage — mutation lifecycle and error posture", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  async function mount(h: ReturnType<typeof makeBridge>): Promise<void> {
    await act(async () => {
      renderWithBridge(<BranchExplorerPage />, h.bridge);
    });
    await act(async () => {
      await h.publishBranches([
        makeBranch({ id: "b1", name: "main", isCurrent: true, latest: "r1" }),
        makeBranch({ id: "b2", name: "feature-a", latest: "r2" }),
        makeBranch({ id: "b3", name: "feature-b", latest: "r3" }),
      ]);
    });
  }

  function rowOf(name: string): HTMLElement {
    return screen.getByText(name).closest('[role="button"]') as HTMLElement;
  }

  async function archiveFromSidebar(name: string): Promise<void> {
    await act(async () => {
      fireEvent.contextMenu(screen.getByText(name));
    });
    await act(async () => {
      fireEvent.click(screen.getByRole("menuitem", { name: /archive/i }));
    });
  }

  it("marks the mutating row busy while a switch is in flight, clearing on resolve", async () => {
    const h = makeBridge();
    await mount(h);

    await act(async () => {
      fireEvent.dblClick(screen.getByText("feature-a"));
    });
    expect(rowOf("feature-a").getAttribute("aria-busy")).toBe("true");

    await act(async () => {
      await h.resolveSwitch();
    });
    expect(rowOf("feature-a").getAttribute("aria-busy")).not.toBe("true");
  });

  it("a failed switch renders no local alert and clears the busy row (host surfaces the error)", async () => {
    const h = makeBridge();
    await mount(h);

    fireEvent.dblClick(screen.getByText("feature-a"));
    await act(async () => {
      await h.rejectSwitch("switch boom");
    });

    expect(screen.queryByRole("alert")).toBeNull();
    expect(rowOf("feature-a").getAttribute("aria-busy")).not.toBe("true");
  });

  it("a failed delete renders no local alert and does not crash (host surfaces the error)", async () => {
    const h = makeBridge();
    await mount(h);

    await archiveFromSidebar("feature-a");
    await act(async () => {
      await h.rejectDelete("delete boom");
    });

    expect(screen.queryByRole("alert")).toBeNull();
    expect(screen.getByText("feature-a")).toBeDefined();
  });

  it("deletes a branch that vanished mid-interaction, surfacing failure not a crash", async () => {
    const h = makeBridge();
    await mount(h);

    await archiveFromSidebar("feature-a");
    // The branch disappears from the host projection while the delete is in
    // flight — the row unmounts under the pending mutation.
    await act(async () => {
      await h.publishBranches([
        makeBranch({ id: "b1", name: "main", isCurrent: true, latest: "r1" }),
      ]);
    });
    await act(async () => {
      await h.rejectDelete("branch not found");
    });

    expect(screen.queryByRole("alert")).toBeNull();
    expect(screen.queryByText("feature-a")).toBeNull();
    expect(screen.getByText("main")).toBeDefined();
  });

  it("does not issue a delete while a switch is in flight", async () => {
    const h = makeBridge();
    await mount(h);

    await act(async () => {
      fireEvent.dblClick(screen.getByText("feature-a"));
    });
    await archiveFromSidebar("feature-b");

    expect(h.deleteBranchSpy).not.toHaveBeenCalled();
    await act(async () => {
      await h.resolveSwitch();
    });
  });

  it("shows no reload overlay during a switch — the host owns mutation progress", async () => {
    const h = makeBridge();
    await mount(h);

    const reloadOverlay = () =>
      screen.queryByRole("progressbar", { name: /reloading/i });
    expect(reloadOverlay()).toBeNull();

    await act(async () => {
      fireEvent.dblClick(screen.getByText("feature-a"));
    });

    // The busy row spins ("Working") but the page-level reload overlay
    // ("Reloading") must stay absent. Asserting both keeps the negative from
    // passing vacuously: a broken progressbar query would fail the positive.
    expect(screen.getByRole("progressbar", { name: /working/i })).toBeTruthy();
    expect(reloadOverlay()).toBeNull();

    await act(async () => {
      await h.resolveSwitch();
    });
    expect(screen.queryByRole("progressbar")).toBeNull();
  });

  it("surfaces the lore error message when createBranch fails (not [object Object])", async () => {
    const h = makeBridge();
    await mount(h);

    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: /new branch/i }));
    });
    await act(async () => {
      await Promise.resolve();
    });
    await act(async () => {
      fireEvent.change(
        await screen.findByPlaceholderText("feature/my-branch"),
        { target: { value: "feature-new" } }
      );
    });
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: /^create$/i }));
    });

    const message = "unable to create a branch without a revision";
    await act(async () => {
      await h.rejectCreateSerialized(message);
    });

    expect(screen.getByText(message)).toBeDefined();
    expect(screen.queryByText("[object Object]")).toBeNull();
    // The modal stays open so the user can read the error and retry.
    expect(
      screen.getByRole("dialog", { name: "New branch dialog" })
    ).toBeDefined();
  });
});

// Sidebar interaction and presentation guards (ref 21707 T2). Focus
// assertions target provider.focusRevision — the in-process call that drives
// the visualizer's camera to the selected revision.
describe("BranchExplorerPage — sidebar interaction and presentation", () => {
  let focusSpy: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    focusSpy = vi.spyOn(HostIpcProvider.prototype, "focusRevision");
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  async function mountFlat(h: ReturnType<typeof makeBridge>): Promise<void> {
    await act(async () => {
      renderWithBridge(<BranchExplorerPage />, h.bridge);
    });
    await act(async () => {
      await h.publishBranches([
        makeBranch({ id: "b1", name: "main", isCurrent: true, latest: "r1" }),
        makeBranch({ id: "b2", name: "feature-a", latest: "r2" }),
      ]);
    });
  }

  async function mountNested(h: ReturnType<typeof makeBridge>): Promise<void> {
    await act(async () => {
      renderWithBridge(<BranchExplorerPage />, h.bridge);
    });
    await act(async () => {
      await h.publishBranches([
        makeBranch({ id: "p1", name: "parent", latest: "rev-p" }),
        makeBranch({
          id: "c1",
          name: "child",
          latest: "rev-c",
          stack: [{ branch: "p1", revision: "rev-p" }],
        }),
      ]);
    });
  }

  function rowOf(name: string): HTMLElement {
    return screen.getByText(name).closest('[role="button"]') as HTMLElement;
  }

  it("clicking the twisty toggles expansion and emits no focus", async () => {
    const h = makeBridge();
    await mountNested(h);

    expect(rowOf("parent").getAttribute("aria-expanded")).toBe("true");

    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: /collapse parent/i }));
    });

    expect(rowOf("parent").getAttribute("aria-expanded")).toBe("false");
    expect(focusSpy).not.toHaveBeenCalled();
  });

  it("clicking a parent row body focuses and does not toggle", async () => {
    const h = makeBridge();
    await mountNested(h);

    await act(async () => {
      fireEvent.click(screen.getByText("parent"));
    });

    expect(rowOf("parent").getAttribute("aria-expanded")).toBe("true");
    expect(focusSpy).toHaveBeenCalledTimes(1);
    expect(focusSpy.mock.calls[0]).toEqual(["p1", "rev-p"]);
  });

  it("a single click focuses without switching (focus-then-switch independence)", async () => {
    const h = makeBridge();
    await mountFlat(h);

    await act(async () => {
      fireEvent.click(screen.getByText("feature-a"));
    });

    expect(focusSpy).toHaveBeenCalledTimes(1);
    expect(h.switchBranchSpy).not.toHaveBeenCalled();
  });

  it("marks the clicked branch row as selected (transient, distinct from current)", async () => {
    const h = makeBridge();
    await mountFlat(h);

    expect(rowOf("feature-a").getAttribute("aria-current")).not.toBe("true");

    await act(async () => {
      fireEvent.click(screen.getByText("feature-a"));
    });

    expect(rowOf("feature-a").getAttribute("aria-current")).toBe("true");
    // Selection is transient and must not be conflated with the current branch.
    expect(rowOf("main").getAttribute("aria-current")).not.toBe("true");
  });

  it("preserves the current-branch tick and Default badge alongside the gestures", async () => {
    const h = makeBridge();
    await mountFlat(h);

    expect(screen.getByLabelText("Current branch")).toBeDefined();
    expect(screen.getByText("Default")).toBeDefined();
  });

  // Translated from the old suite's "re-reads branches() on repository change",
  // which drove useEvents("repository:opened"). This plugin has no such event
  // by design (ref 21907 Q1), so the equivalent guarantee — no stale rows after
  // the repo changes — is asserted against data.on("repository.branches").
  it("a disjoint data.on('repository.branches') payload replaces the previous branch set", async () => {
    const h = makeBridge();
    await mountFlat(h);
    expect(screen.getByText("feature-a")).toBeDefined();

    await act(async () => {
      await h.publishBranches([
        makeBranch({ id: "b1", name: "main", isCurrent: true, latest: "r1" }),
        makeBranch({ id: "b9", name: "feature-z", latest: "r9" }),
      ]);
    });

    expect(screen.queryByText("feature-a")).toBeNull();
    expect(screen.getByText("feature-z")).toBeDefined();
  });
});

// The only case that drives a menu through the real visualizer and the real
// package ContextMenu. Everything else about the menus is unit-tested; this
// exists for one claim that no unit can make — that a mousedown inside our
// fixed frame does not trip the package's outside-click dismissal, because the
// frame stays a DOM descendant of its wrapper.
//
// It deliberately does NOT prove the offset fix: triggerMenu subtracts
// GraphViewport's container rect, which is all zeros in jsdom, so
// container-relative and viewport coordinates coincide here and an unfixed
// build would place the menu identically. That regression cover is
// GraphMenuFrame's stubbed-rect unit test plus the manual smoke-test pass.
describe("BranchExplorerPage graph menus (real visualizer)", () => {
  it("opens the revision popover on a node click and survives a click inside it", async () => {
    const revisions = {
      b1: [
        makeRevision("rev-2", 2, "rev-1"),
        makeRevision("rev-1", 1, ZERO_HASH),
      ],
    };
    const h = makeBridge(revisions);

    await act(async () => {
      renderWithBridge(<BranchExplorerPage />, h.bridge);
    });
    await act(async () => {
      await h.publishBranches([
        makeBranch({
          id: "b1",
          name: "main",
          isCurrent: true,
          latest: "rev-2",
        }),
      ]);
    });
    // Let the batcher's queueMicrotask cohort and the layout debounce settle.
    await act(async () => {
      await new Promise((r) => setTimeout(r, 350));
    });

    const nodes = document.querySelectorAll("circle");
    if (nodes.length === 0) {
      throw new Error(
        "test setup: no graph nodes rendered — revision fixtures did not reach the visualizer"
      );
    }

    await act(async () => {
      fireEvent.click(nodes[0], { clientX: 700, clientY: 500 });
    });

    const popover = screen.getByRole("dialog", {
      name: /revision context menu/i,
    });
    expect(popover).toBeTruthy();

    // The package closes on any document mousedown whose target its wrapper
    // does not contain. Ours is inside, so this must not dismiss.
    await act(async () => {
      fireEvent.mouseDown(popover);
    });
    expect(
      screen.queryByRole("dialog", { name: /revision context menu/i })
    ).toBeTruthy();

    // Outside still dismisses.
    await act(async () => {
      fireEvent.mouseDown(document.body);
    });
    expect(
      screen.queryByRole("dialog", { name: /revision context menu/i })
    ).toBeNull();
  });

  // ref 24645: the visualizer's own guard needs to know who "me" is, which it
  // learns from the host's repository.currentUser via the adapter's probe.
  describe("another user's personal branch", () => {
    const personalRevision = {
      ...makeRevision("p-1", 1, "rev-1"),
      metadata: {
        ...makeRevision("p-1", 1, "rev-1").metadata,
        branch: "b2",
        "created-by": "user-other",
        "committed-by": "user-other",
      },
    } as unknown as Revision;

    const mount = async (currentUser: { id: string; name: string } | null) => {
      const h = makeBridge(
        { b1: [makeRevision("rev-1", 1, ZERO_HASH)], b2: [personalRevision] },
        undefined,
        currentUser
      );
      await act(async () => {
        renderWithBridge(<BranchExplorerPage />, h.bridge);
      });
      await act(async () => {
        await h.publishBranches([
          makeBranch({
            id: "b1",
            name: "main",
            isCurrent: true,
            latest: "rev-1",
            creator: "u1",
          }),
          makeBranch({
            id: "b2",
            name: "personal-other-abcd",
            latest: "p-1",
            category: "personal",
            creator: "user-other",
            stack: [{ revision: "rev-1", branch: "b1" }] as Branch["stack"],
          }),
        ]);
      });
      await act(async () => {
        await new Promise((r) => setTimeout(r, 350));
      });
      return h;
    };

    // The branch's label and edges render inside its lane group.
    const partsOf = (branchId: string) => {
      const groups = document.querySelectorAll(
        `[data-branch-id="${branchId}"]`
      );
      const parts = Array.from(groups).flatMap((g) =>
        Array.from(g.querySelectorAll(".label rect, .edge-hit"))
      );
      if (parts.length === 0) {
        throw new Error(
          `test setup: no label or edge rendered for ${branchId}`
        );
      }
      return parts;
    };

    const menuOpensOn = async (part: Element): Promise<boolean> => {
      await act(async () => {
        fireEvent.contextMenu(part, { clientX: 700, clientY: 500 });
      });
      const open = screen.queryByRole("menu") !== null;
      await act(async () => {
        fireEvent.mouseDown(document.body);
      });
      return open;
    };

    it("opens no menu on its label or edges once the current user is known", async () => {
      await mount({ id: "u1", name: "Me" });

      for (const part of partsOf("b2")) {
        expect(await menuOpensOn(part)).toBe(false);
      }
      // Control: the user's own branch still opens its menu.
      expect(await menuOpensOn(partsOf("b1")[0])).toBe(true);
    });

    const popoversOpenedByNodes = async (): Promise<number> => {
      let opened = 0;
      for (const node of document.querySelectorAll("circle.node-shape")) {
        await act(async () => {
          fireEvent.click(node, { clientX: 700, clientY: 500 });
        });
        if (screen.queryByRole("dialog", { name: /revision context menu/i })) {
          opened++;
        }
        await act(async () => {
          fireEvent.mouseDown(document.body);
        });
      }
      return opened;
    };

    // Sync now shows on any branch's revision, so this guard is what keeps it
    // off another user's backups: their nodes open no popover at all.
    it("opens no revision popover on its nodes once the current user is known", async () => {
      await mount({ id: "u1", name: "Me" });
      expect(await popoversOpenedByNodes()).toBe(1);
    });

    // Control for the count above: with no known user the guard cannot apply,
    // so both main's node and the personal node open.
    it("opens a popover on every node while the current user is unknown", async () => {
      await mount(null);
      expect(await popoversOpenedByNodes()).toBe(2);
    });
  });

  // The visualizer collects nothing until a host opts in through
  // telemetryEnabled, so a non-zero counter here can only come from this page
  // passing the flag (import.meta.env.DEV is true under vitest).
  it("enables revision-fetch telemetry by passing telemetryEnabled to the visualizer", async () => {
    const h = makeBridge({ b1: [makeRevision("rev-1", 1, ZERO_HASH)] });

    await act(async () => {
      renderWithBridge(<BranchExplorerPage />, h.bridge);
    });
    await act(async () => {
      await h.publishBranches([
        makeBranch({
          id: "b1",
          name: "main",
          isCurrent: true,
          latest: "rev-1",
        }),
      ]);
    });

    // peakConcurrency only moves when a fetch start is recorded, which the
    // module skips wholesale while disabled. Read while still mounted: the
    // effect's cleanup disables telemetry and drops the collected state.
    expect(getRevisionFetchTelemetry().peakConcurrency).toBeGreaterThan(0);
  });

  // Nodes carry no revision id in the DOM, so each is identified by the
  // "#<number> ·" line its popover renders.
  describe("Sync to Revision visibility", () => {
    const onBranch = (rev: Revision, branchId: string): Revision =>
      ({
        ...rev,
        metadata: { ...rev.metadata, branch: branchId },
      }) as unknown as Revision;

    const withMessage = (rev: Revision, message: string): Revision =>
      ({
        ...rev,
        metadata: { ...rev.metadata, message },
      }) as unknown as Revision;

    const MAIN_BRANCH_POINT = 1;
    const FEAT_1 = 2;
    const FEAT_2 = 3;
    const MAIN_TIP = 4;
    const MAIN_TIP_MESSAGE = "Main tip subject\n\nMain tip body";

    const mount = async () => {
      const h = makeBridge({
        "b-main": [
          withMessage(
            onBranch(makeRevision("m-2", MAIN_TIP, "m-1"), "b-main"),
            MAIN_TIP_MESSAGE
          ),
          onBranch(makeRevision("m-1", MAIN_BRANCH_POINT, ZERO_HASH), "b-main"),
        ],
        "b-feat": [
          onBranch(makeRevision("feat-2", FEAT_2, "feat-1"), "b-feat"),
          onBranch(makeRevision("feat-1", FEAT_1, "m-1"), "b-feat"),
        ],
      });
      await act(async () => {
        renderWithBridge(<BranchExplorerPage />, h.bridge);
      });
      await act(async () => {
        await h.publishBranches([
          makeBranch({ id: "b-main", name: "main", latest: "m-2" }),
          makeBranch({
            id: "b-feat",
            name: "feature",
            isCurrent: true,
            latest: "feat-2",
            stack: [{ revision: "m-1", branch: "b-main" }] as Branch["stack"],
          }),
        ]);
        await h.publishCurrentRevision("feat-2");
      });
      await act(async () => {
        await new Promise((r) => setTimeout(r, 350));
      });
      return h;
    };

    // Opens each node's popover until one shows revisionNumber, hands it to
    // inspect while open, then dismisses it if inspect left it open.
    const withPopoverFor = async <T,>(
      revisionNumber: number,
      inspect: (popover: HTMLElement) => Promise<T> | T
    ): Promise<T> => {
      const nodes = Array.from(document.querySelectorAll("circle.node-shape"));
      for (const node of nodes) {
        await act(async () => {
          fireEvent.click(node, { clientX: 700, clientY: 500 });
        });
        const popover = screen.queryByRole("dialog", {
          name: /revision context menu/i,
        });
        if (popover?.textContent?.includes(`#${revisionNumber} ·`)) {
          const result = await inspect(popover);
          await act(async () => {
            fireEvent.mouseDown(document.body);
          });
          return result;
        }
        await act(async () => {
          fireEvent.mouseDown(document.body);
        });
      }
      throw new Error(
        `test setup: no graph node opened a popover for revision #${revisionNumber}`
      );
    };

    const syncShownFor = (revisionNumber: number): Promise<boolean> =>
      withPopoverFor(
        revisionNumber,
        (popover) => within(popover).queryByText("Sync to Revision") !== null
      );

    it("shows on an older revision of the current branch", async () => {
      await mount();
      expect(await syncShownFor(FEAT_1)).toBe(true);
    });

    it("hides on the revision the working copy is synced to", async () => {
      await mount();
      expect(await syncShownFor(FEAT_2)).toBe(false);
    });

    it("shows on another branch's revisions, including the current branch's branch point", async () => {
      await mount();
      expect(await syncShownFor(MAIN_TIP)).toBe(true);
      expect(await syncShownFor(MAIN_BRANCH_POINT)).toBe(true);
    });

    // Every field travels with the call: the host resolves any missing one
    // from its own loaded revisions and throws for a revision it never loaded,
    // which is common for other branches' revisions the graph has.
    it("syncs another branch's revision with its branch id, number and title", async () => {
      const h = await mount();

      await withPopoverFor(MAIN_TIP, async (popover) => {
        await act(async () => {
          fireEvent.click(within(popover).getByText("Sync to Revision"));
        });
      });

      expect(h.syncToRevisionSpy).toHaveBeenCalledTimes(1);
      expect(h.syncToRevisionSpy).toHaveBeenCalledWith({
        revision: "m-2",
        revisionNumber: MAIN_TIP,
        title: "Main tip subject",
        branchId: "b-main",
      });
    });

    it("follows a later repository.currentRevision change", async () => {
      const h = await mount();
      await act(async () => {
        await h.publishCurrentRevision("feat-1");
      });

      expect(await syncShownFor(FEAT_1)).toBe(false);
      expect(await syncShownFor(FEAT_2)).toBe(true);
    });
  });
});

describe("BranchExplorerPage — resizable sidebar (ref 24488)", () => {
  const SIDEBAR_LEFT = 40;
  let originalInnerWidth: number;

  beforeEach(() => {
    originalInnerWidth = window.innerWidth;
    // 1000px window → 150px min (15%), 400px max (40%).
    Object.defineProperty(window, "innerWidth", {
      configurable: true,
      value: 1000,
    });
    // jsdom implements no pointer capture.
    Object.assign(HTMLElement.prototype, { setPointerCapture: vi.fn() });
  });

  afterEach(() => {
    Object.defineProperty(window, "innerWidth", {
      configurable: true,
      value: originalInnerWidth,
    });
    delete (HTMLElement.prototype as unknown as Record<string, unknown>)
      .setPointerCapture;
    vi.restoreAllMocks();
  });

  async function mount(): Promise<{
    h: ReturnType<typeof makeBridge>;
    sidebar: HTMLElement;
    handle: HTMLElement;
  }> {
    const h = makeBridge();
    await act(async () => {
      renderWithBridge(<BranchExplorerPage />, h.bridge);
    });
    const sidebar = screen.getByLabelText("Branch list");
    // The sidebar sits right of the host shell's nav, not at x=0.
    vi.spyOn(sidebar, "getBoundingClientRect").mockReturnValue({
      left: SIDEBAR_LEFT,
    } as DOMRect);
    const handle = screen.getByRole("separator", {
      name: "Resize branch list",
    });
    return { h, sidebar, handle };
  }

  it("renders a vertical resize handle next to a 280px sidebar", async () => {
    const { sidebar, handle } = await mount();

    expect(sidebar.style.width).toBe("280px");
    expect(handle.getAttribute("aria-orientation")).toBe("vertical");
    expect(handle.style.cursor).toBe("col-resize");
  });

  it("sizes the sidebar from the pointer offset to its own left edge, clamped to 15%–40% of the window", async () => {
    const { sidebar, handle } = await mount();

    fireEvent.pointerDown(handle, { button: 0, pointerId: 1, clientX: 320 });
    expect(HTMLElement.prototype.setPointerCapture).toHaveBeenCalledWith(1);

    fireEvent.pointerMove(handle, { pointerId: 1, clientX: 340 });
    expect(sidebar.style.width).toBe(`${340 - SIDEBAR_LEFT}px`);

    fireEvent.pointerMove(handle, { pointerId: 1, clientX: 900 });
    expect(sidebar.style.width).toBe("400px");

    fireEvent.pointerMove(handle, { pointerId: 1, clientX: 60 });
    expect(sidebar.style.width).toBe("150px");

    fireEvent.pointerMove(handle, { pointerId: 1, clientX: 290 });
    fireEvent.pointerUp(handle, { pointerId: 1, clientX: 290 });
    expect(sidebar.style.width).toBe("250px");

    // Once released, hovering over the handle no longer resizes.
    fireEvent.pointerMove(handle, { pointerId: 1, clientX: 380 });
    expect(sidebar.style.width).toBe("250px");
  });

  it("keeps the bounds computed at pointer-down if the window resizes mid-drag", async () => {
    const { sidebar, handle } = await mount();

    fireEvent.pointerDown(handle, { button: 0, pointerId: 1, clientX: 320 });
    Object.defineProperty(window, "innerWidth", {
      configurable: true,
      value: 2000,
    });

    fireEvent.pointerMove(handle, { pointerId: 1, clientX: 900 });
    expect(sidebar.style.width).toBe("400px");

    fireEvent.pointerMove(handle, { pointerId: 1, clientX: 60 });
    expect(sidebar.style.width).toBe("150px");
  });

  it("ends the drag when pointer capture is lost", async () => {
    const { sidebar, handle } = await mount();

    fireEvent.pointerDown(handle, { button: 0, pointerId: 1, clientX: 320 });
    fireEvent.pointerMove(handle, { pointerId: 1, clientX: 300 });
    fireEvent(handle, new Event("lostpointercapture", { bubbles: true }));
    fireEvent.pointerMove(handle, { pointerId: 1, clientX: 380 });

    expect(sidebar.style.width).toBe("260px");
  });

  it("ignores non-primary buttons", async () => {
    const { sidebar, handle } = await mount();

    fireEvent.pointerDown(handle, { button: 2, pointerId: 1, clientX: 320 });
    fireEvent.pointerMove(handle, { pointerId: 1, clientX: 380 });

    expect(sidebar.style.width).toBe("280px");
    expect(HTMLElement.prototype.setPointerCapture).not.toHaveBeenCalled();
  });

  it("keeps the dragged width across page re-renders", async () => {
    const { h, sidebar, handle } = await mount();

    fireEvent.pointerDown(handle, { button: 0, pointerId: 1, clientX: 320 });
    fireEvent.pointerMove(handle, { pointerId: 1, clientX: 400 });
    fireEvent.pointerUp(handle, { pointerId: 1, clientX: 400 });

    await act(async () => {
      await h.publishBranches([
        makeBranch({ id: "b1", name: "main", isCurrent: true }),
      ]);
    });

    expect(screen.getByText("main")).toBeTruthy();
    expect(sidebar.style.width).toBe("360px");
  });
});

describe("BranchExplorerPage — sidebar selection of nested branches", () => {
  const onBranch = (rev: Revision, branchId: string): Revision =>
    ({
      ...rev,
      metadata: { ...rev.metadata, branch: branchId },
    }) as unknown as Revision;

  const selectedLanes = () =>
    Array.from(
      new Set(
        Array.from(document.querySelectorAll("[data-selected]")).map((el) =>
          el.getAttribute("data-branch-id")
        )
      )
    );

  const rowOf = (name: string) =>
    within(screen.getByLabelText("Branch list")).getByRole("button", {
      name,
    });

  const settle = (ms: number) =>
    act(async () => {
      await new Promise((r) => setTimeout(r, ms));
    });

  // The visualizer rate-limits focus requests, so a click that lands inside
  // the window after the previous one must still win once the window closes.
  it("a click right after the previous one still moves the graph selection to its branch", async () => {
    const h = makeBridge({
      b1: [onBranch(makeRevision("r1", 1, ZERO_HASH), "b1")],
      b2: [onBranch(makeRevision("r2", 2, "r1"), "b2")],
      b3: [onBranch(makeRevision("r3", 3, "r2"), "b3")],
      b4: [onBranch(makeRevision("r4", 4, "r3"), "b4")],
    });
    await act(async () => {
      renderWithBridge(<BranchExplorerPage />, h.bridge);
    });
    await act(async () => {
      await h.publishBranches([
        makeBranch({ id: "b1", name: "b1", latest: "r1" }),
        makeBranch({
          id: "b2",
          name: "b2",
          latest: "r2",
          stack: [{ branch: "b1", revision: "r1" }] as Branch["stack"],
        }),
        makeBranch({
          id: "b3",
          name: "b3",
          latest: "r3",
          stack: [
            { branch: "b2", revision: "r2" },
            { branch: "b1", revision: "r1" },
          ] as Branch["stack"],
        }),
        makeBranch({
          id: "b4",
          name: "b4",
          isCurrent: true,
          latest: "r4",
          stack: [
            { branch: "b3", revision: "r3" },
            { branch: "b2", revision: "r2" },
            { branch: "b1", revision: "r1" },
          ] as Branch["stack"],
        }),
      ]);
      await h.publishCurrentRevision("r4");
    });
    await settle(350);

    fireEvent.click(rowOf("b1"));
    await settle(400);
    expect(selectedLanes()).toEqual(["b1"]);

    fireEvent.click(rowOf("b2"));
    await settle(50);
    fireEvent.click(rowOf("b3"));
    await settle(300);

    expect(rowOf("b3").getAttribute("aria-current")).toBe("true");
    expect(selectedLanes()).toEqual(["b3"]);
  });
});

describe("BranchExplorerPage — graph label gestures", () => {
  const onBranch = (rev: Revision, branchId: string): Revision =>
    ({
      ...rev,
      metadata: { ...rev.metadata, branch: branchId },
    }) as unknown as Revision;

  const revisions = {
    b1: [onBranch(makeRevision("r1", 1, ZERO_HASH), "b1")],
    b2: [onBranch(makeRevision("r2", 2, "r1"), "b2")],
    b3: [onBranch(makeRevision("r3", 3, "r2"), "b3")],
  };

  const main = makeBranch({
    id: "b1",
    name: "main",
    isCurrent: true,
    latest: "r1",
  });
  const oldFeature = makeBranch({
    id: "b2",
    name: "old-feature",
    latest: "r2",
    stack: [{ branch: "b1", revision: "r1" }] as Branch["stack"],
  });
  const child = makeBranch({
    id: "b3",
    name: "child",
    latest: "r3",
    stack: [
      { branch: "b2", revision: "r2" },
      { branch: "b1", revision: "r1" },
    ] as Branch["stack"],
  });

  const settle = (ms = 350) =>
    act(async () => {
      await new Promise((r) => setTimeout(r, ms));
    });

  const vizPane = () => screen.getByTestId("branch-explorer-viz-pane");

  const rowOf = (name: string) =>
    within(screen.getByLabelText("Branch list")).queryByRole("button", {
      name,
    });

  // The label's hit area is the rect beside its text (the text ignores
  // pointer events), inside the branch's lane group.
  const labelOf = (branchId: string): Element => {
    const target = vizPane().querySelector(
      `[data-branch-id="${branchId}"] [data-branch-name] > rect`
    );
    if (!target) throw new Error(`test setup: no graph label for ${branchId}`);
    return target;
  };

  const selectedLanes = () =>
    Array.from(
      new Set(
        Array.from(vizPane().querySelectorAll("[data-selected]")).map((el) =>
          el.getAttribute("data-branch-id")
        )
      )
    );

  const doubleClick = (target: Element) => {
    fireEvent.click(target, { button: 0, detail: 1 });
    fireEvent.click(target, { button: 0, detail: 2 });
    fireEvent.doubleClick(target, { button: 0 });
  };

  const CONFIRM_TITLE = "Restore and switch to this branch?";

  const restoreCalls = (h: ReturnType<typeof makeBridge>) =>
    h.commandsCallSpy.mock.calls.filter(
      ([key]) => key === "repository.restore"
    );

  const mountLive = async () => {
    const h = makeBridge(revisions);
    await act(async () => {
      renderWithBridge(<BranchExplorerPage />, h.bridge);
    });
    await act(async () => {
      await h.publishBranches([main, oldFeature, child]);
    });
    await settle();
    return h;
  };

  // Archives b2 the way the host does (it drops out of the branch list while
  // its child still points at it), then reveals it through its graph button.
  const mountRevealedArchived = async (liveAfterArchive: Branch[] = []) => {
    const h = await mountLive();
    await act(async () => {
      await h.publishBranches([main, child, ...liveAfterArchive]);
    });
    await settle();
    const button = vizPane().querySelector(".archive-icon");
    if (!button) throw new Error("test setup: no archive button rendered");
    fireEvent.click(button, { button: 0 });
    await settle();
    return h;
  };

  it("double-clicking a live branch's label switches to it by name", async () => {
    const h = await mountLive();

    doubleClick(labelOf("b3"));

    expect(h.switchBranchSpy).toHaveBeenCalledTimes(1);
    expect(h.switchBranchSpy.mock.calls[0][0]).toBe("child");
    await act(async () => {
      await h.resolveSwitch();
    });
  });

  it("left-clicking a label selects its lane and its sidebar row", async () => {
    await mountLive();

    fireEvent.click(labelOf("b2"), { button: 0 });
    await settle(0);

    expect(selectedLanes()).toEqual(["b2"]);
    expect(rowOf("old-feature")?.getAttribute("aria-current")).toBe("true");
    expect(rowOf("main")?.getAttribute("aria-current")).not.toBe("true");
  });

  describe("revealing the selected sidebar row", () => {
    let scrollSpy: ReturnType<typeof vi.spyOn>;

    beforeEach(() => {
      scrollSpy = vi.spyOn(Element.prototype, "scrollIntoView");
    });

    afterEach(() => {
      scrollSpy.mockRestore();
    });

    const scrolledRows = () =>
      (scrollSpy.mock.contexts as Element[]).map((el) =>
        el.getAttribute("aria-label")
      );

    it("a label click scrolls that branch's row into view, without moving a visible row", async () => {
      await mountLive();

      fireEvent.click(labelOf("b2"), { button: 0 });
      await settle(0);

      expect(scrolledRows()).toEqual(["old-feature"]);
      expect(scrollSpy).toHaveBeenCalledWith({ block: "nearest" });
    });

    it("expands a collapsed parent so the nested row exists, then scrolls it into view", async () => {
      await mountLive();
      expect(rowOf("old-feature")?.getAttribute("aria-expanded")).toBe("false");
      expect(rowOf("child")).toBeNull();

      fireEvent.click(labelOf("b3"), { button: 0 });
      await settle(0);

      expect(rowOf("old-feature")?.getAttribute("aria-expanded")).toBe("true");
      expect(rowOf("child")?.getAttribute("aria-current")).toBe("true");
      expect(scrolledRows()).toEqual(["child"]);
    });

    it("a sidebar row click does not scroll", async () => {
      await mountLive();

      fireEvent.click(rowOf("old-feature") as HTMLElement);
      await settle(0);

      expect(rowOf("old-feature")?.getAttribute("aria-current")).toBe("true");
      expect(scrollSpy).not.toHaveBeenCalled();
    });

    it("re-renders after the reveal do not scroll again", async () => {
      const h = await mountLive();
      fireEvent.click(labelOf("b2"), { button: 0 });
      await settle(0);
      expect(scrollSpy).toHaveBeenCalledTimes(1);

      await act(async () => {
        await h.publishBranches([main, oldFeature, child]);
      });
      fireEvent.click(
        screen.getByRole("button", { name: "Expand old-feature" })
      );
      await settle(0);

      expect(scrollSpy).toHaveBeenCalledTimes(1);
    });
  });

  describe("a revealed archived branch", () => {
    it("a label click selects its lane, and no sidebar row", async () => {
      await mountRevealedArchived();

      fireEvent.click(labelOf("b2"), { button: 0 });
      await settle(0);

      expect(selectedLanes()).toEqual(["b2"]);
      expect(
        within(screen.getByLabelText("Branch list"))
          .queryAllByRole("button")
          .filter((row) => row.getAttribute("aria-current") === "true")
      ).toEqual([]);
    });

    it("a double-click asks to confirm, then restores it and switches to it by name", async () => {
      const h = await mountRevealedArchived();

      doubleClick(labelOf("b2"));
      await settle(0);

      const dialog = screen.getByRole("dialog", { name: CONFIRM_TITLE });
      expect(
        within(dialog).getByText(
          '"old-feature" is archived. It will be restored, and you will be switched to it.'
        )
      ).toBeTruthy();
      expect(restoreCalls(h)).toEqual([]);
      expect(h.switchBranchSpy).not.toHaveBeenCalled();

      await act(async () => {
        fireEvent.click(
          within(dialog).getByRole("button", { name: "Restore and switch" })
        );
      });

      expect(restoreCalls(h)).toEqual([
        ["repository.restore", { branchId: "b2" }],
      ]);
      expect(h.switchBranchSpy).toHaveBeenCalledTimes(1);
      expect(h.switchBranchSpy.mock.calls[0][0]).toBe("old-feature");
      expect(screen.queryByRole("dialog")).toBeNull();
      await act(async () => {
        await h.resolveSwitch();
      });
    });

    it("cancelling the confirmation restores and switches nothing", async () => {
      const h = await mountRevealedArchived();

      doubleClick(labelOf("b2"));
      await settle(0);
      await act(async () => {
        fireEvent.click(
          within(screen.getByRole("dialog", { name: CONFIRM_TITLE })).getByRole(
            "button",
            { name: "Cancel" }
          )
        );
      });

      expect(screen.queryByRole("dialog")).toBeNull();
      expect(restoreCalls(h)).toEqual([]);
      expect(h.switchBranchSpy).not.toHaveBeenCalled();
    });

    it("refuses when a live branch already has its name", async () => {
      const h = await mountRevealedArchived([
        makeBranch({ id: "b9", name: "old-feature", latest: "r1" }),
      ]);

      doubleClick(labelOf("b2"));
      await settle(0);

      const dialog = screen.getByRole("dialog", {
        name: "Can't restore this branch",
      });
      expect(
        within(dialog).getByText(
          'A branch named "old-feature" already exists, so "old-feature" can\'t be restored and switched to. Rename or archive the existing branch first.'
        )
      ).toBeTruthy();
      expect(
        within(dialog).queryByRole("button", { name: "Restore and switch" })
      ).toBeNull();
      expect(restoreCalls(h)).toEqual([]);
      expect(h.switchBranchSpy).not.toHaveBeenCalled();
    });
  });
});

describe("BranchExplorerPage — cold branch list", () => {
  const revisions = {
    b1: [makeRevision("r1", 1, ZERO_HASH)],
  };
  const current = makeBranch({
    id: "b1",
    name: "main",
    location: "local",
    latest: "r1",
    isCurrent: true,
  });

  const settle = (ms = 350) =>
    act(async () => {
      await new Promise((r) => setTimeout(r, ms));
    });

  const vizPane = () => screen.getByTestId("branch-explorer-viz-pane");

  const historyStreamsFor = (h: ReturnType<typeof makeBridge>, id: string) =>
    vi
      .mocked(h.bridge.commands.stream)
      .mock.calls.filter(
        ([key, args]) =>
          (key === "repository.revisionHistory" &&
            (args as { branch?: string }).branch === id) ||
          (key === "repository.fetchRevisions" &&
            (args as { branchIds: string[] }).branchIds.includes(id))
      );

  it("draws the current branch's graph while the branch list is still pending", async () => {
    const h = makeBridge(revisions, undefined, null, true, false, true);
    await act(async () => {
      renderWithBridge(<BranchExplorerPage />, h.bridge);
    });
    await settle();
    expect(historyStreamsFor(h, "b1")).toHaveLength(0);

    await act(async () => {
      await h.publishCurrentBranch(current);
    });
    await settle();

    expect(historyStreamsFor(h, "b1").length).toBeGreaterThan(0);
    expect(vizPane().querySelector('[data-branch-id="b1"]')).not.toBeNull();
  });

  it("keeps the lane single once the full branch list arrives", async () => {
    const h = makeBridge(revisions, undefined, null, true, false, true);
    await act(async () => {
      renderWithBridge(<BranchExplorerPage />, h.bridge);
    });
    await act(async () => {
      await h.publishCurrentBranch(current);
    });
    await settle();
    await act(async () => {
      await h.publishBranches([current]);
    });
    await settle();

    expect(
      vizPane().querySelectorAll('[data-branch-id="b1"] [data-branch-name]')
    ).toHaveLength(1);
    expect(historyStreamsFor(h, "b1").length).toBeGreaterThan(0);
  });
});
