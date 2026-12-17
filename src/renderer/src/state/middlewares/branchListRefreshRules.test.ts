// SPDX-FileCopyrightText: 2026 Epic Games, Inc.
// SPDX-License-Identifier: MIT

import { LoreEventTag } from "@lore-vcs/sdk/types/enums";
import { configureStore } from "@reduxjs/toolkit";
import { hashRepositoryPath } from "@renderer/utils/hashRepositoryPath";
import {
  enqueueLoreCall,
  MAX_BACKGROUND_PER_SCOPE,
} from "@renderer/utils/loreQueue";

import { backgroundFailureMiddleware } from "./backgroundFailureMiddleware";
import { backgroundProcessesMiddleware } from "./backgroundProcessesMiddleware";
import {
  branchListRefreshOutcome,
  branchListRefreshRule,
  dispatchBranchListRefresh,
  dispatchCurrentBranchRefresh,
} from "./branchListRefreshRules";
import { loreBranchInfoRefresh } from "../actions/loreBranchInfoRefresh";
import {
  MINE_LISTING_MAX_MATCHES,
  MINE_LISTING_MAX_MS,
  MINE_LISTING_RETRY_MS,
} from "../actions/remoteBranchListMine";
import alertBannersReducer from "../slices/alertBannersSlice";
import backgroundProcessesReducer, {
  ProcessStatus,
} from "../slices/backgroundProcessesSlice";
import branchesReducer, {
  initialState as branchesInitialState,
  mineListingFallbackRecorded,
} from "../slices/branchesSlice";
import globalReducer, {
  initialState as globalInitialState,
} from "../slices/globalSlice";
import repositoriesReducer, {
  initialState as repositoriesInitialState,
} from "../slices/repositoriesSlice";

import type { BranchListTrigger } from "./branchListRefreshRules";
import type {
  LoreBranchInfoEventData,
  LoreBranchListEntryEventData,
} from "@lore-vcs/sdk/types/events";

const { awaitLoreInvokeMock } = vi.hoisted(() => ({
  awaitLoreInvokeMock: vi.fn(),
}));
vi.mock("@renderer/utils/awaitLoreInvoke", async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  awaitLoreInvoke: awaitLoreInvokeMock,
}));

describe("branchListRefreshRule", () => {
  it.each<[BranchListTrigger, string, string]>([
    ["firstLoad", "force", "throttled"],
    ["commit", "force", "none"],
    ["merge", "force", "none"],
    ["create", "force", "none"],
    ["archive", "force", "none"],
    ["push", "force", "none"],
    ["sync", "force", "force"],
    ["manual", "force", "force"],
    ["remoteEnabled", "none", "force"],
    ["view", "throttled", "throttled"],
  ])("%s -> local %s, remote %s", (trigger, local, remote) => {
    expect(branchListRefreshRule(trigger)).toMatchObject({ local, remote });
  });
});

describe("dispatchBranchListRefresh failure surfacing", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    awaitLoreInvokeMock.mockReset();
  });
  afterEach(() => vi.useRealTimers());

  const makeStore = () =>
    configureStore({
      reducer: {
        global: globalReducer,
        alertBanners: alertBannersReducer,
        backgroundProcesses: backgroundProcessesReducer,
        branches: branchesReducer,
        repositories: repositoriesReducer,
      },
      preloadedState: {
        global: {
          ...globalInitialState,
          branchFilter: {
            local: true,
            remote: true,
            archived: false,
            remoteScope: "all",
          },
        },
      },
      middleware: (getDefault) =>
        getDefault({ serializableCheck: false }).concat(
          backgroundProcessesMiddleware,
          backgroundFailureMiddleware
        ),
    });

  it("offline remote failure raises no toast or banner", async () => {
    awaitLoreInvokeMock.mockImplementation(
      async (opts: { args: { loreGlobalArgs?: { remote: boolean } } }) => {
        if (opts.args.loreGlobalArgs?.remote) {
          throw new Error("Disconnected from server");
        }
      }
    );
    const store = makeStore();

    const refresh = () =>
      dispatchBranchListRefresh(
        store.dispatch as never,
        { id: "repo-1", repositoryPath: "/repo" },
        branchListRefreshRule("manual"),
        { showProgress: true, background: true }
      );
    await refresh();
    const failedRows = () =>
      store
        .getState()
        .backgroundProcesses.processes.filter(
          (p) => p.status === ProcessStatus.FAILED
        );
    expect(failedRows()).toHaveLength(0);
    await vi.advanceTimersByTimeAsync(60_000);
    await refresh();
    await vi.advanceTimersByTimeAsync(10_000);

    const state = store.getState();
    expect(state.alertBanners.alerts).toHaveLength(0);
    expect(failedRows()).toHaveLength(0);
    expect(
      state.branches.list["repo-1"].listStatus?.remote.error
    ).toMatchObject({ message: "Disconnected from server" });
  });
});

describe("dispatchBranchListRefresh follows the Remote filter", () => {
  beforeEach(() => {
    awaitLoreInvokeMock.mockReset().mockResolvedValue(undefined);
  });

  const makeStore = (remote: boolean, isLocalOnly = false) =>
    configureStore({
      reducer: {
        global: globalReducer,
        branches: branchesReducer,
        repositories: repositoriesReducer,
      },
      preloadedState: {
        global: {
          ...globalInitialState,
          branchFilter: {
            local: true,
            remote,
            archived: false,
            remoteScope: "all",
          },
        },
        repositories: {
          ...repositoriesInitialState,
          list: {
            [hashRepositoryPath("/repo")]: {
              id: "repo-1",
              repositoryPath: "/repo",
              isLocalOnly,
            },
          },
        },
      } as never,
      middleware: (getDefault) => getDefault({ serializableCheck: false }),
    });

  const locations = () =>
    awaitLoreInvokeMock.mock.calls.map(([opts]) =>
      opts.args.loreGlobalArgs?.remote ? "remote" : "local"
    );

  const run = async (store: ReturnType<typeof makeStore>, trigger: never) => {
    await dispatchBranchListRefresh(
      store.dispatch as never,
      { id: "repo-1", repositoryPath: "/repo" },
      branchListRefreshRule(trigger)
    );
  };

  it("remote off: sync lists local only", async () => {
    await run(makeStore(false), "sync" as never);
    expect(locations()).toEqual(["local"]);
  });

  it("remote on: sync lists both", async () => {
    await run(makeStore(true), "sync" as never);
    expect(locations().sort()).toEqual(["local", "remote"]);
  });

  it("local-only repo never lists remote even with remote on", async () => {
    await run(makeStore(true, true), "manual" as never);
    expect(locations()).toEqual(["local"]);
  });

  describe("outcome", () => {
    const failing = (location: "local" | "remote", error: Error) => {
      awaitLoreInvokeMock.mockImplementation(async (opts) => {
        const remote = !!opts.args.loreGlobalArgs?.remote;
        if ((location === "remote") === remote) throw error;
        return undefined;
      });
    };

    const outcome = async () =>
      branchListRefreshOutcome(
        await dispatchBranchListRefresh(
          makeStore(true).dispatch as never,
          { id: "repo-1", repositoryPath: "/repo" },
          branchListRefreshRule("sync")
        )
      );

    const abortError = () =>
      Object.assign(new Error("aborted"), { name: "AbortError" });

    it("is ok when only the remote listing fails", async () => {
      failing("remote", new Error("offline"));
      expect(await outcome()).toBe("ok");
    });

    it("is error when the local listing fails", async () => {
      failing("local", new Error("broken"));
      expect(await outcome()).toBe("error");
    });

    it("is cancelled when the local listing is cancelled", async () => {
      failing("local", abortError());
      expect(await outcome()).toBe("cancelled");
    });
  });
});

describe("dispatchBranchListRefresh deferred progress", () => {
  it("defers the remote toast and leaves local without it", async () => {
    awaitLoreInvokeMock.mockReset().mockResolvedValue(undefined);
    const pendingArgs: Array<{
      location: string;
      showDeferredProgress?: boolean;
    }> = [];
    const store = configureStore({
      reducer: {
        global: globalReducer,
        branches: branchesReducer,
        repositories: repositoriesReducer,
      },
      preloadedState: {
        global: {
          ...globalInitialState,
          branchFilter: {
            local: true,
            remote: true,
            archived: false,
            remoteScope: "all",
          },
        },
      } as never,
      middleware: (getDefault) =>
        getDefault({ serializableCheck: false }).concat(
          () => (next) => (action) => {
            const a = action as { type?: string; meta?: { arg?: never } };
            if (a.type === "lore/branchList/pending") {
              pendingArgs.push(a.meta!.arg!);
            }
            return next(action);
          }
        ),
    });

    await dispatchBranchListRefresh(
      store.dispatch as never,
      { id: "repo-1", repositoryPath: "/repo" },
      branchListRefreshRule("manual"),
      { showProgress: true }
    );

    const byLocation = (location: string) =>
      pendingArgs.find((arg) => arg.location === location);
    expect(byLocation("remote")?.showDeferredProgress).toBe(true);
    expect(byLocation("local")?.showDeferredProgress).toBeUndefined();
  });
});

describe("dispatchBranchListRefresh queue priority", () => {
  beforeEach(() => {
    awaitLoreInvokeMock.mockReset();
  });

  // The review's repro: Branch Explorer's history loads fill the background pool.
  it("a sync's remote listing does not wait behind background reads", async () => {
    const path = "/repo-busy-background";
    const release: Array<() => void> = [];
    const backgroundJobs = Array.from(
      { length: MAX_BACKGROUND_PER_SCOPE * 2 },
      (_, i) =>
        enqueueLoreCall(
          `history:${i}`,
          () => new Promise<void>((resolve) => release.push(resolve)),
          { scope: path, priority: "background" }
        )
    );
    const listed: string[] = [];
    awaitLoreInvokeMock.mockImplementation(
      async (opts: { args: { loreGlobalArgs?: { remote: boolean } } }) => {
        listed.push(opts.args.loreGlobalArgs?.remote ? "remote" : "local");
        return { status: 0 };
      }
    );
    const store = configureStore({
      reducer: {
        global: globalReducer,
        branches: branchesReducer,
        repositories: repositoriesReducer,
      },
      preloadedState: {
        global: {
          ...globalInitialState,
          branchFilter: {
            local: true,
            remote: true,
            archived: false,
            remoteScope: "all",
          },
        },
      } as never,
    });

    const flush = () => new Promise((resolve) => setTimeout(resolve, 0));
    const refresh = dispatchBranchListRefresh(
      store.dispatch,
      { id: "repo-busy", repositoryPath: path },
      branchListRefreshRule("sync")
    );
    await flush();

    expect(listed.sort()).toEqual(["local", "remote"]);
    while (release.length > 0) {
      release.splice(0).forEach((resolve) => resolve());
      await flush();
    }
    await Promise.all([refresh, ...backgroundJobs]);
  });
});

describe("overlapping current-branch refreshes through loreQueue", () => {
  beforeEach(() => {
    awaitLoreInvokeMock.mockReset();
  });

  const makeEntry = (
    overrides: Partial<LoreBranchListEntryEventData> = {}
  ): LoreBranchListEntryEventData => ({
    id: "b-main",
    name: "main",
    latest: "rev-0",
    location: "local" as LoreBranchListEntryEventData["location"],
    isCurrent: true,
    category: "public",
    creator: "u1",
    created: 100,
    stack: [],
    ...overrides,
  });

  const makeInfo = (
    overrides: Partial<LoreBranchInfoEventData> = {}
  ): LoreBranchInfoEventData => ({
    id: "b-main",
    name: "main",
    latest: "rev-1",
    category: "public",
    creator: "u1",
    created: 100,
    stack: [],
    ...overrides,
  });

  const makeStore = () =>
    configureStore({
      reducer: {
        global: globalReducer,
        branches: branchesReducer,
        repositories: repositoriesReducer,
      },
      preloadedState: {
        global: {
          ...globalInitialState,
          branchFilter: {
            local: true,
            remote: false,
            archived: false,
            remoteScope: "all",
          },
        },
        branches: {
          ...branchesInitialState,
          selectedBranchId: "b-main",
          list: {
            "repo-1": {
              local: { "b-main": makeEntry() },
              remote: {},
              fetched: true,
            },
          },
        },
      } as never,
      middleware: (getDefault) => getDefault({ serializableCheck: false }),
    });

  it("overlapping loreBranchInfoRefresh calls both resolve with BranchInfo", async () => {
    let release!: () => void;
    let onEventFn!: (event: unknown) => void;
    awaitLoreInvokeMock.mockImplementation(
      (opts: { onEvent?: (event: unknown) => void }) =>
        new Promise<void>((resolve) => {
          onEventFn = opts.onEvent!;
          release = resolve;
        })
    );
    const store = makeStore();
    const args = {
      repositoryId: "repo-1",
      path: "/repo-overlap-join",
      branch: "main",
    };

    const first = store.dispatch(loreBranchInfoRefresh(args));
    const second = store.dispatch(loreBranchInfoRefresh(args));
    await new Promise((r) => setTimeout(r, 0));

    expect(awaitLoreInvokeMock).toHaveBeenCalledTimes(1);
    const info = makeInfo({ latest: "rev-joined" });
    onEventFn({ tag: LoreEventTag.BRANCH_INFO, data: info });
    release();

    const [r1, r2] = await Promise.all([first, second]);
    expect(loreBranchInfoRefresh.fulfilled.match(r1)).toBe(true);
    expect(loreBranchInfoRefresh.fulfilled.match(r2)).toBe(true);
    expect(r1.payload).toEqual(info);
    expect(r2.payload).toEqual(info);
  });

  it("overlapping dispatchCurrentBranchRefresh calls share one follow-up read with no full-list fallback", async () => {
    const waiters: Array<{
      onEvent?: (event: unknown) => void;
      resolve: () => void;
    }> = [];
    const calls: string[] = [];
    awaitLoreInvokeMock.mockImplementation(
      (opts: {
        args: { loreLibCall: string };
        onEvent?: (event: unknown) => void;
      }) => {
        calls.push(opts.args.loreLibCall);
        return new Promise<void>((resolve) => {
          waiters.push({ onEvent: opts.onEvent, resolve });
        });
      }
    );
    const store = makeStore();
    const repo = { id: "repo-1", repositoryPath: "/repo-overlap-dispatch" };
    const flush = () => new Promise((r) => setTimeout(r, 0));

    const first = dispatchCurrentBranchRefresh(
      store.dispatch,
      repo,
      branchListRefreshRule("commit")
    );
    await flush();
    expect(calls).toEqual(["branchInfo"]);

    const second = dispatchCurrentBranchRefresh(
      store.dispatch,
      repo,
      branchListRefreshRule("commit")
    );
    const third = dispatchCurrentBranchRefresh(
      store.dispatch,
      repo,
      branchListRefreshRule("merge")
    );
    await flush();
    expect(calls).toEqual(["branchInfo"]);

    waiters[0].onEvent?.({
      tag: LoreEventTag.BRANCH_INFO,
      data: makeInfo({ latest: "rev-1" }),
    });
    waiters[0].resolve();
    await flush();

    expect(calls).toEqual(["branchInfo", "branchInfo"]);
    waiters[1].onEvent?.({
      tag: LoreEventTag.BRANCH_INFO,
      data: makeInfo({ latest: "rev-2" }),
    });
    waiters[1].resolve();

    await Promise.all([first, second, third]);
    expect(calls).toEqual(["branchInfo", "branchInfo"]);
    expect(
      store.getState().branches.list["repo-1"].local["b-main"].latest
    ).toBe("rev-2");
  });
});

describe("[mine-scope] remote listing by scope", () => {
  const USER = "user-1";
  const graphBranch = (id: string, creator = USER) => ({
    tag: LoreEventTag.REVISION_GRAPH_BRANCH,
    data: {
      id: 1,
      location: 2,
      branch: id,
      name: `b/${id}`,
      category: "",
      latest: `tip-${id}`,
      stack: [],
      creator,
      created: 1,
      protect: false,
      archived: false,
      divergent: false,
    },
  });
  const listEntry = (id: string, creator: string) => ({
    tag: LoreEventTag.BRANCH_LIST_ENTRY,
    data: {
      location: 2,
      id,
      name: `b/${id}`,
      category: "",
      latest: `tip-${id}`,
      stack: [],
      creator,
      created: 1,
      isCurrent: false,
      archived: false,
    },
  });

  let graphMatches = 1;
  let graphExtras: unknown[] = [];
  let graphFails = false;
  let graphGate: Promise<void> | null = null;
  let closeFails = false;
  beforeEach(() => {
    awaitLoreInvokeMock.mockReset();
    graphMatches = 1;
    graphExtras = [];
    graphFails = false;
    graphGate = null;
    closeFails = false;
    awaitLoreInvokeMock.mockImplementation(
      async (opts: {
        args: { loreLibCall: string };
        onEvent?: (event: unknown) => void;
      }) => {
        const emit = (event: unknown) => opts.onEvent?.(event);
        switch (opts.args.loreLibCall) {
          case "repositoryConfigGet":
            emit({
              tag: LoreEventTag.REPOSITORY_CONFIG_GET,
              data: { value: "lores://server.example" },
            });
            break;
          case "storageOpen":
            emit({ tag: LoreEventTag.STORAGE_OPENED, data: { handleId: 5 } });
            break;
          case "revisionGraphBranchList":
            for (let i = 0; i < graphMatches; i++) emit(graphBranch(`m${i}`));
            graphExtras.forEach(emit);
            if (graphGate) await graphGate;
            if (graphFails) throw new Error("server error");
            break;
          case "storageClose":
            if (closeFails) throw new Error("close failed");
            break;
          case "branchList":
            emit(listEntry("mine-full", USER));
            emit(listEntry("theirs", "user-2"));
            break;
        }
        return { status: 0 };
      }
    );
  });

  const makeStore = (
    remoteScope: "mine" | "all",
    currentUser: { id: string; name: string } | null = {
      id: USER,
      name: "Me",
    }
  ) =>
    configureStore({
      reducer: {
        global: globalReducer,
        branches: branchesReducer,
        repositories: repositoriesReducer,
      },
      preloadedState: {
        global: {
          ...globalInitialState,
          branchFilter: {
            local: true,
            remote: true,
            archived: false,
            remoteScope,
          },
        },
        repositories: {
          ...repositoriesInitialState,
          list: {
            [hashRepositoryPath("/repo")]: {
              id: "repo-1",
              repositoryPath: "/repo",
              isLocalOnly: false,
              currentUser,
            },
          },
        },
      } as never,
      middleware: (getDefault) => getDefault({ serializableCheck: false }),
    });

  const remoteCalls = () =>
    awaitLoreInvokeMock.mock.calls
      .map(([opts]) => opts.args)
      .filter(
        (args) =>
          args.loreLibCall === "revisionGraphBranchList" ||
          (args.loreLibCall === "branchList" && args.loreGlobalArgs?.remote)
      )
      .map((args) => args.loreLibCall);

  const refresh = (
    store: ReturnType<typeof makeStore>,
    trigger: BranchListTrigger,
    onBranchesPage = false
  ) =>
    dispatchBranchListRefresh(
      store.dispatch as never,
      { id: "repo-1", repositoryPath: "/repo" },
      // Forced: a throttled listing can be served from another test's run.
      { ...branchListRefreshRule(trigger), local: "none", remote: "force" },
      { onBranchesPage }
    );

  it.each<[BranchListTrigger, boolean, string]>([
    ["firstLoad", false, "revisionGraphBranchList"],
    ["view", false, "revisionGraphBranchList"],
    ["view", true, "branchList"],
    ["manual", false, "branchList"],
    ["sync", false, "branchList"],
    ["remoteEnabled", false, "branchList"],
    ["scopeAll", false, "branchList"],
  ])(
    "[mine-scope] on All, %s (Branches page %s) lists with %s",
    async (trigger, onBranchesPage, call) => {
      await refresh(makeStore("all"), trigger, onBranchesPage);
      expect(remoteCalls()).toEqual([call]);
    }
  );

  it.each<BranchListTrigger>(["firstLoad", "sync", "manual", "view"])(
    "[mine-scope] on Mine, %s lists only the user's branches",
    async (trigger) => {
      await refresh(makeStore("mine"), trigger, true);
      expect(remoteCalls()).toEqual(["revisionGraphBranchList"]);
    }
  );

  it("[mine-scope] lists through an in-memory store filtered by creator, then closes it", async () => {
    const store = makeStore("mine");
    await refresh(store, "sync");

    const calls = awaitLoreInvokeMock.mock.calls.map(([opts]) => opts.args);
    const open = calls.find((args) => args.loreLibCall === "storageOpen");
    expect(open.repositoryPath).toBe("");
    expect(open.loreLibArgs).toMatchObject({
      inMemory: true,
      hasRemoteConfig: true,
      remoteConfig: { remoteUrl: "lores://server.example" },
    });
    const list = calls.find(
      (args) => args.loreLibCall === "revisionGraphBranchList"
    );
    expect(list.loreGlobalArgs).toEqual({ local: false, remote: true });
    expect(list.loreLibArgs).toEqual({
      store: { handleId: 5 },
      repository: "repo-1",
      includeArchived: false,
      creator: USER,
    });
    await vi.waitFor(() =>
      expect(
        calls
          .concat(awaitLoreInvokeMock.mock.calls.map(([opts]) => opts.args))
          .some((args) => args.loreLibCall === "storageClose")
      ).toBe(true)
    );
    expect(store.getState().branches.list["repo-1"].remote).toEqual({
      m0: expect.objectContaining({ id: "m0", source: "mine" }),
    });
  });

  it("[mine-scope] past the match limit, lists everything once, keeps only the user's, and skips the mine call next time", async () => {
    graphMatches = MINE_LISTING_MAX_MATCHES + 1;
    const store = makeStore("mine");
    await refresh(store, "sync");

    expect(remoteCalls()).toEqual(["revisionGraphBranchList", "branchList"]);
    const repo = store.getState().branches.list["repo-1"];
    expect(Object.keys(repo.remote)).toEqual(["mine-full"]);
    expect(repo.remote["mine-full"].source).toBe("mine");
    expect(repo.mineListingFallbackSince?.[USER]).toEqual(expect.any(Number));

    awaitLoreInvokeMock.mockClear();
    await refresh(store, "sync");
    expect(remoteCalls()).toEqual(["branchList"]);
  });

  const invokesOf = (call: string) =>
    awaitLoreInvokeMock.mock.calls
      .map(([opts]) => opts.args)
      .filter((args) => args.loreLibCall === call);

  it.each<"mine" | "all">(["mine", "all"])(
    "[mine-scope] first load on %s asks the server for the user's live branches only",
    async (scope) => {
      await refresh(makeStore(scope), "firstLoad");
      const [graph, ...others] = invokesOf("revisionGraphBranchList");
      expect(others).toEqual([]);
      expect(graph.loreLibArgs.creator).toBe(USER);
      expect(graph.loreLibArgs.includeArchived).toBe(false);
      expect(
        invokesOf("branchList").filter((a) => a.loreGlobalArgs?.remote)
      ).toEqual([]);
    }
  );

  it("[mine-scope] keeps only the user's live branches whatever the server returns", async () => {
    const archived = graphBranch("old");
    archived.data.archived = true;
    graphExtras = [graphBranch("theirs", "user-2"), archived];
    const store = makeStore("mine");
    await refresh(store, "sync");
    expect(
      Object.keys(store.getState().branches.list["repo-1"].remote)
    ).toEqual(["m0"]);
  });

  it("[mine-scope] closes the store exactly once when the listing fails", async () => {
    graphFails = true;
    await refresh(makeStore("mine"), "sync");
    await vi.waitFor(() => expect(invokesOf("storageClose")).toHaveLength(1));
  });

  it("[mine-scope] lists nothing while the signed-in user is unknown", async () => {
    const store = makeStore("mine", null);
    await refresh(store, "firstLoad");
    expect(remoteCalls()).toEqual([]);
    expect(
      store.getState().branches.list["repo-1"]?.listStatus?.remote.completedOnce
    ).toBe(false);
  });

  it("[mine-scope] another user's or repository's fallback record does not apply", async () => {
    const store = makeStore("mine");
    await refresh(store, "sync");
    store.dispatch(
      mineListingFallbackRecorded({
        repositoryId: "repo-1",
        userId: "user-2",
        since: Date.now(),
      })
    );
    store.dispatch(
      mineListingFallbackRecorded({
        repositoryId: "repo-9",
        userId: USER,
        since: Date.now(),
      })
    );
    awaitLoreInvokeMock.mockClear();
    await refresh(store, "sync");
    expect(remoteCalls()).toEqual(["revisionGraphBranchList"]);
  });

  describe("[mine-scope] time limits", () => {
    afterEach(() => {
      vi.useRealTimers();
    });

    const gateGraph = () => {
      let release!: () => void;
      graphGate = new Promise<void>((resolve) => {
        release = resolve;
      });
      return () => release();
    };

    it("[mine-scope] past the time limit, lists everything filtered to the user's and closes the store once the graph call settles", async () => {
      vi.useFakeTimers();
      const release = gateGraph();
      const store = makeStore("mine");
      const done = refresh(store, "sync");

      await vi.advanceTimersByTimeAsync(MINE_LISTING_MAX_MS - 1);
      expect(remoteCalls()).toEqual(["revisionGraphBranchList"]);
      await vi.advanceTimersByTimeAsync(1);
      await done;

      expect(remoteCalls()).toEqual(["revisionGraphBranchList", "branchList"]);
      const repo = store.getState().branches.list["repo-1"];
      expect(Object.keys(repo.remote)).toEqual(["mine-full"]);
      expect(repo.remote["mine-full"].source).toBe("mine");
      expect(repo.mineListingFallbackSince?.[USER]).toEqual(expect.any(Number));
      expect(invokesOf("storageClose")).toEqual([]);

      release();
      await vi.advanceTimersByTimeAsync(0);
      expect(invokesOf("storageClose")).toEqual([
        expect.objectContaining({
          loreLibArgs: { handle: { handleId: 5 } },
        }),
      ]);
    });

    it("[mine-scope] a graph call failing after the time limit still closes the store once", async () => {
      vi.useFakeTimers();
      const release = gateGraph();
      graphFails = true;
      const done = refresh(makeStore("mine"), "sync");
      await vi.advanceTimersByTimeAsync(MINE_LISTING_MAX_MS);
      await done;
      expect(invokesOf("storageClose")).toEqual([]);

      release();
      await vi.advanceTimersByTimeAsync(0);
      expect(invokesOf("storageClose")).toHaveLength(1);
    });

    it("[mine-scope] a failing storageClose neither fails nor holds up the listing", async () => {
      closeFails = true;
      const store = makeStore("mine");
      await refresh(store, "sync");
      await vi.waitFor(() => expect(invokesOf("storageClose")).toHaveLength(1));
      const repo = store.getState().branches.list["repo-1"];
      expect(Object.keys(repo.remote)).toEqual(["m0"]);
      expect(repo.listStatus?.remote).toMatchObject({
        listing: false,
        completedOnce: true,
        error: null,
      });

      awaitLoreInvokeMock.mockClear();
      await refresh(store, "sync");
      expect(remoteCalls()).toEqual(["revisionGraphBranchList"]);
    });

    it("[mine-scope] retries the mine call only once the fallback is seven days old", async () => {
      vi.useFakeTimers({ toFake: ["Date"] });
      const since = Date.UTC(2026, 0, 1);
      vi.setSystemTime(since);
      const store = makeStore("mine");
      await refresh(store, "sync");
      store.dispatch(
        mineListingFallbackRecorded({
          repositoryId: "repo-1",
          userId: USER,
          since,
        })
      );

      vi.setSystemTime(since + MINE_LISTING_RETRY_MS - 1);
      awaitLoreInvokeMock.mockClear();
      await refresh(store, "sync");
      expect(remoteCalls()).toEqual(["branchList"]);

      vi.setSystemTime(since + MINE_LISTING_RETRY_MS);
      awaitLoreInvokeMock.mockClear();
      await refresh(store, "sync");
      expect(remoteCalls()).toEqual(["revisionGraphBranchList"]);
      expect(
        store.getState().branches.list["repo-1"].mineListingFallbackSince?.[
          USER
        ]
      ).toBeUndefined();
    });
  });
});
