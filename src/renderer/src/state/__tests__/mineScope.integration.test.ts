// SPDX-FileCopyrightText: 2026 Epic Games, Inc.
// SPDX-License-Identifier: MIT

import { LoreBranchLocation, LoreEventTag } from "@lore-vcs/sdk/types/enums";
import { configureStore } from "@reduxjs/toolkit";
import { repository } from "@renderer/plugins/domains/repository";
import { __resetReadScopesForTests } from "@renderer/utils/loreReadCancellation";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { loreBranchArchive } from "../actions/loreBranchArchive";
import { loreBranchPush } from "../actions/loreBranchPush";
import { loreLoadRepository } from "../actions/loreLoadRepository";
import { loreRemoteBranchListMine } from "../actions/loreRemoteBranchListMine";
import { loreResolveCurrentUser } from "../actions/loreResolveCurrentUser";
import { branchListMiddleware } from "../middlewares/branchListMiddleware";
import { selectPersistableState } from "../selectPersistableState";
import archivedBranchesReducer from "../slices/archivedBranchesSlice";
import branchesReducer, {
  loreBranchListBegin,
  loreBranchListEnd,
  loreBranchListEntries,
} from "../slices/branchesSlice";
import globalReducer, {
  initialState as globalInitialState,
  setBranchFilter,
} from "../slices/globalSlice";
import repositoriesReducer from "../slices/repositoriesSlice";
import revisionsReducer from "../slices/revisionsSlice";
import usersReducer from "../slices/usersSlice";

import type { BranchListMetadata } from "../actions/loreBranchList";
import type { SliceRepository } from "../slices/repositoriesSlice";
import type { RootState } from "../store";
import type { LoreBranchListEntryEventData } from "@lore-vcs/sdk/types/events";
import type { AwaitLoreInvokeOptions } from "@renderer/utils/awaitLoreInvoke";

const REPO_ID = "repo-1";
const REPO_PATH = "/repo";
const ME = { id: "user-1", name: "Me" };

const entry = (
  id: string,
  creator: string,
  location: LoreBranchLocation
): LoreBranchListEntryEventData =>
  ({
    location,
    id,
    name: `b/${id}`,
    category: "",
    latest: `tip-${id}`,
    stack: [],
    creator,
    created: 1,
    isCurrent: false,
    archived: false,
  }) as LoreBranchListEntryEventData;

const LOCAL = [
  entry("l-mine", ME.id, LoreBranchLocation.LOCAL),
  entry("l-theirs", "user-2", LoreBranchLocation.LOCAL),
];
const REMOTE_ALL = [
  entry("r-mine", ME.id, LoreBranchLocation.REMOTE),
  entry("r-theirs", "user-2", LoreBranchLocation.REMOTE),
];

const lore = vi.hoisted(() => ({
  calls: [] as AwaitLoreInvokeOptions<unknown>[],
  // Names of local branches the remote also holds.
  onRemote: [] as string[],
  dispatch: null as ((action: unknown) => unknown) | null,
}));

// Feeds a listing's stream into the slice the way loreMiddleware does.
const feedBranchList = (
  args: { commandId: string; metadata?: unknown },
  location: LoreBranchLocation,
  entries: LoreBranchListEntryEventData[]
) => {
  const { commandId } = args;
  const metadata = args.metadata as BranchListMetadata;
  const dispatch = lore.dispatch!;
  dispatch(
    loreBranchListBegin({
      commandId,
      metadata,
      event: { tag: LoreEventTag.BRANCH_LIST_BEGIN, data: { location } },
    } as never)
  );
  dispatch(
    loreBranchListEntries({
      commandId,
      metadata,
      events: entries.map((data) => ({
        tag: LoreEventTag.BRANCH_LIST_ENTRY,
        data,
      })),
    } as never)
  );
  dispatch(
    loreBranchListEnd({
      commandId,
      metadata,
      event: {
        tag: LoreEventTag.BRANCH_LIST_END,
        data: { location, count: entries.length },
      },
    } as never)
  );
};

vi.mock("@renderer/utils/awaitLoreInvoke", async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  awaitLoreInvoke: async (options: AwaitLoreInvokeOptions<unknown>) => {
    lore.calls.push(options);
    const args = options.args as unknown as {
      commandId: string;
      loreLibCall: string;
      loreGlobalArgs?: { remote?: boolean };
      loreLibArgs?: { archived?: boolean; name?: string };
      metadata?: unknown;
    };
    const emit = (event: unknown) => options.onEvent?.(event as never);
    switch (args.loreLibCall) {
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
        emit({
          tag: LoreEventTag.REVISION_GRAPH_BRANCH,
          data: {
            id: 1,
            location: LoreBranchLocation.REMOTE,
            branch: "r-mine",
            name: "b/r-mine",
            category: "",
            latest: "tip-r-mine",
            stack: [],
            creator: ME.id,
            created: 1,
            protect: false,
            archived: false,
            divergent: false,
          },
        });
        break;
      case "revisionGraphBranchResolve": {
        const local = LOCAL.find((b) => b.name === args.loreLibArgs?.name);
        if (!local || !lore.onRemote.includes(local.name)) {
          return { status: 87, errorMessage: "branch not found" };
        }
        emit({
          tag: LoreEventTag.REVISION_GRAPH_BRANCH,
          data: {
            id: 1,
            location: LoreBranchLocation.REMOTE,
            branch: local.id,
            name: local.name,
            category: "",
            latest: local.latest,
            stack: [],
            creator: local.creator,
            created: 1,
            protect: false,
            archived: false,
            divergent: false,
          },
        });
        break;
      }
      case "branchList":
        if (args.loreLibArgs?.archived || !args.metadata) break;
        if (args.loreGlobalArgs?.remote) {
          feedBranchList(args, LoreBranchLocation.REMOTE, REMOTE_ALL);
        } else {
          feedBranchList(args, LoreBranchLocation.LOCAL, LOCAL);
        }
        break;
    }
    return { status: 0 };
  },
}));

vi.mock("../actions/loreRevisionHistory", () => {
  const thunk = Object.assign(() => () => Promise.resolve(), {
    pending: { match: () => false },
    fulfilled: { match: () => false },
    rejected: { match: () => false },
  });
  return { loreRevisionHistory: thunk };
});

const flush = async () => {
  for (let i = 0; i < 10; i++) {
    await new Promise((resolve) => setTimeout(resolve, 0));
  }
};

const makeStore = (
  currentUser: SliceRepository["currentUser"],
  // usersResolverMiddleware starts the lookup on the load action itself.
  lookupStartedOnLoad = false
) => {
  const store = configureStore({
    reducer: {
      global: globalReducer,
      repositories: repositoriesReducer,
      branches: branchesReducer,
      revisions: revisionsReducer,
      users: usersReducer,
      archivedBranches: archivedBranchesReducer,
    },
    preloadedState: {
      global: {
        ...globalInitialState,
        branchFilter: {
          local: true,
          remote: true,
          archived: false,
          remoteScope: "mine",
        },
      },
    } as never,
    middleware: (getDefault) =>
      getDefault({ serializableCheck: false, immutableCheck: false }).concat(
        branchListMiddleware
      ),
  });
  lore.dispatch = store.dispatch as (action: unknown) => unknown;
  store.dispatch(
    loreLoadRepository.fulfilled(
      {
        id: REPO_ID,
        repositoryPath: REPO_PATH,
        repositoryName: "repo",
        orgName: null,
        serverUrl: null,
        isAuthless: true,
        currentUser,
        statusRevision: { branch: "", revision: "rev-1" },
        statusFiles: [],
      } as unknown as SliceRepository,
      "req-load",
      { path: REPO_PATH } as never
    )
  );
  if (lookupStartedOnLoad) {
    store.dispatch(
      loreResolveCurrentUser.pending("req-user", {
        path: REPO_PATH,
        repositoryId: REPO_ID,
      })
    );
  }
  return store;
};

type Store = ReturnType<typeof makeStore>;

const branchesEntry = repository.data["repository.branches"];
const pluginBranches = (store: Store) =>
  typeof branchesEntry === "function"
    ? branchesEntry(store.getState())
    : branchesEntry.select(store.getState());
const pluginBranchNames = (store: Store) =>
  pluginBranches(store)
    ?.map((b) => `${b.location}:${b.name}`)
    .sort();

const callsTo = (loreLibCall: string) =>
  lore.calls.filter((call) => call.args.loreLibCall === loreLibCall);
const remoteListings = () =>
  lore.calls
    .map((call) => call.args)
    .filter(
      (args) =>
        args.loreLibCall === "revisionGraphBranchList" ||
        (args.loreLibCall === "branchList" &&
          (args.loreGlobalArgs as { remote?: boolean })?.remote)
    )
    .map((args) => args.loreLibCall);
const archivedReloads = () =>
  callsTo("branchList").filter(
    (call) => (call.args.loreLibArgs as { archived?: boolean }).archived
  ).length;

beforeEach(() => {
  lore.calls = [];
  lore.onRemote = [];
  lore.dispatch = null;
  (window as unknown as { api: unknown }).api = {
    openObservabilityOperation: vi.fn(async () => true),
    recordObservability: vi.fn(),
    loreCancel: vi.fn(),
  };
  vi.spyOn(console, "error").mockImplementation(() => undefined);
  vi.spyOn(console, "warn").mockImplementation(() => undefined);
});

afterEach(() => {
  __resetReadScopesForTests();
  vi.restoreAllMocks();
});

describe("[mine-scope] scope switches", () => {
  it("[mine-scope] switching Mine and All keeps the local list, archives nothing and keeps repository.branches loaded", async () => {
    const store = makeStore(ME);
    await flush();

    const local = store.getState().branches.list[REPO_ID].local;
    expect(Object.keys(local).sort()).toEqual(["l-mine", "l-theirs"]);
    expect(pluginBranchNames(store)).toEqual([
      "local:b/l-mine",
      "local:b/l-theirs",
      "remote:b/r-mine",
    ]);
    const archivedBefore = archivedReloads();

    const seen: unknown[] = [];
    const unsubscribe = store.subscribe(() => seen.push(pluginBranches(store)));

    lore.calls = [];
    store.dispatch(setBranchFilter({ remoteScope: "all" }));
    await flush();
    expect(remoteListings()).toEqual(["branchList"]);
    expect(pluginBranchNames(store)).toEqual([
      "local:b/l-mine",
      "local:b/l-theirs",
      "remote:b/r-mine",
      "remote:b/r-theirs",
    ]);

    // A mine listing on All (e.g. a first load) omits other users' branches.
    await store.dispatch(
      loreRemoteBranchListMine({
        path: REPO_PATH,
        repositoryId: REPO_ID,
        force: true,
      })
    );
    await flush();
    expect(pluginBranchNames(store)).toContain("remote:b/r-theirs");
    expect(archivedReloads()).toBe(archivedBefore);

    lore.calls = [];
    store.dispatch(setBranchFilter({ remoteScope: "mine" }));
    await flush();
    expect(remoteListings()).toEqual(["revisionGraphBranchList"]);
    expect(pluginBranchNames(store)).toEqual([
      "local:b/l-mine",
      "local:b/l-theirs",
      "remote:b/r-mine",
    ]);
    unsubscribe();

    const repo = store.getState().branches.list[REPO_ID];
    expect(repo.local).toBe(local);
    expect(repo.remote["r-mine"].source).toBe("mine");
    expect(archivedReloads()).toBe(archivedBefore);
    expect(seen.length).toBeGreaterThan(0);
    expect(seen).not.toContain(undefined);
    expect(
      store.getState().archivedBranches.list?.[REPO_ID] ?? []
    ).not.toContainEqual(expect.objectContaining({ id: "r-theirs" }));
  });

  it("[mine-scope] on Mine, archiving a remote branch the listing omits still reloads the archived list", async () => {
    const store = makeStore(ME);
    await flush();
    const before = archivedReloads();

    store.dispatch(
      loreBranchArchive.fulfilled(undefined, "req-archive", {
        repositoryId: REPO_ID,
        repositoryPath: REPO_PATH,
        branch: "b/r-theirs",
      })
    );
    await flush();
    expect(archivedReloads()).toBe(before + 1);

    store.dispatch(
      loreBranchArchive.fulfilled(undefined, "req-archive-local", {
        repositoryId: REPO_ID,
        repositoryPath: REPO_PATH,
        branch: "b/l-theirs",
      })
    );
    await flush();
    expect(archivedReloads()).toBe(before + 1);
  });
});

describe("[mine-scope] open before the signed-in user is known", () => {
  it("[mine-scope] lists no remote branch until the user is known, then exactly one creator-filtered call settles the remote half", async () => {
    const store = makeStore(undefined, true);
    await flush();

    expect(remoteListings()).toEqual([]);
    expect(
      store.getState().branches.list[REPO_ID].listStatus?.local.completedOnce
    ).toBe(true);
    expect(
      store.getState().branches.list[REPO_ID].listStatus?.remote.completedOnce
    ).toBe(false);
    expect(pluginBranches(store)).toBeUndefined();

    const lookup = { path: REPO_PATH, repositoryId: REPO_ID };
    store.dispatch(loreResolveCurrentUser.fulfilled(ME, "req-user", lookup));
    await flush();

    const graph = callsTo("revisionGraphBranchList");
    expect(graph).toHaveLength(1);
    expect(graph[0].args.loreLibArgs).toMatchObject({ creator: ME.id });
    expect(remoteListings()).toEqual(["revisionGraphBranchList"]);
    expect(
      store.getState().branches.list[REPO_ID].listStatus?.remote.completedOnce
    ).toBe(true);
    expect(pluginBranchNames(store)).toEqual([
      "local:b/l-mine",
      "local:b/l-theirs",
      "remote:b/r-mine",
    ]);
  });
});

describe("[mine-scope] open with no signed-in user", () => {
  it("[mine-scope] settles the remote half with the full list and keeps the Mine choice", async () => {
    const store = makeStore(undefined, true);
    await flush();
    expect(pluginBranches(store)).toBeUndefined();

    const lookup = { path: REPO_PATH, repositoryId: REPO_ID };
    store.dispatch(loreResolveCurrentUser.fulfilled(null, "req-user", lookup));
    await flush();

    expect(
      store.getState().branches.list[REPO_ID].listStatus?.remote.completedOnce
    ).toBe(true);
    expect(pluginBranches(store)).toBeDefined();
    expect(store.getState().global.branchFilter.remoteScope).toBe("mine");
  });
});

describe("[mine-scope] pushed branches", () => {
  const persistedRemote = (store: Store) =>
    selectPersistableState({
      ...store.getState(),
      auth: {},
      servers: { list: {}, repositoriesCache: {} },
    } as unknown as RootState).branches.list[REPO_ID].remote;

  it("[mine-scope] a pushed branch the user created is tagged mine and saved", async () => {
    const store = makeStore(ME);
    await flush();
    await store.dispatch(
      loreBranchPush({
        repositoryPath: REPO_PATH,
        repositoryId: REPO_ID,
        branch: "b/l-mine",
      })
    );
    await flush();

    expect(store.getState().branches.list[REPO_ID].remote["l-mine"]).toEqual(
      expect.objectContaining({
        location: LoreBranchLocation.REMOTE,
        source: "mine",
      })
    );
    expect(persistedRemote(store)["l-mine"]).toEqual(
      expect.objectContaining({ id: "l-mine", source: "mine" })
    );
  });

  it("[mine-scope] a pushed branch someone else created is not tagged mine", async () => {
    const store = makeStore(ME);
    await flush();
    await store.dispatch(
      loreBranchPush({
        repositoryPath: REPO_PATH,
        repositoryId: REPO_ID,
        branch: "b/l-theirs",
      })
    );

    const pushed = store.getState().branches.list[REPO_ID].remote["l-theirs"];
    expect(pushed).toBeDefined();
    expect(pushed.source).not.toBe("mine");
    expect(persistedRemote(store)).not.toHaveProperty("l-theirs");
  });
});

describe("[mine-scope] local branches other users created", () => {
  it("[mine-scope] a checked-out branch another user created keeps its remote entry on Mine", async () => {
    lore.onRemote = ["b/l-theirs"];
    const store = makeStore(ME);
    await flush();
    lore.calls = [];
    await store.dispatch(
      loreRemoteBranchListMine({
        path: REPO_PATH,
        repositoryId: REPO_ID,
        force: true,
      })
    );
    await flush();

    expect(pluginBranchNames(store)).toEqual([
      "local:b/l-mine",
      "local:b/l-theirs",
      "remote:b/l-theirs",
      "remote:b/r-mine",
    ]);
    expect(
      callsTo("revisionGraphBranchResolve").map(
        (call) => (call.args.loreLibArgs as { name: string }).name
      )
    ).toEqual(["b/l-theirs"]);

    // A second mine listing must not prune it.
    await store.dispatch(
      loreRemoteBranchListMine({
        path: REPO_PATH,
        repositoryId: REPO_ID,
        force: true,
      })
    );
    await flush();
    expect(store.getState().branches.list[REPO_ID].remote["l-theirs"]).toEqual(
      expect.objectContaining({ location: LoreBranchLocation.REMOTE })
    );
  });
});
