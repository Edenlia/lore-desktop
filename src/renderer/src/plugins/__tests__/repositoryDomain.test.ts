// SPDX-FileCopyrightText: 2026 Epic Games, Inc.
// SPDX-License-Identifier: MIT

// Unit tests for the renderer-side repository domain
// (src/renderer/src/plugins/domains/repository.ts). Exercises data selectors,
// mutation commands, ensure hooks, and the streaming revisions command.

import { LoreBranchLocation, LoreEventTag } from "@lore-vcs/sdk/types/enums";
import { configureStore } from "@reduxjs/toolkit";
import globalReducer, {
  initialState as globalInitialState,
  setBranchFilter,
} from "@renderer/state/slices/globalSlice";
import i18n from "@renderer/utils/i18n";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { loreBranchListStarted } from "../../state/actions/loreBranchList";
import { loreLoadRepository } from "../../state/actions/loreLoadRepository";
import archivedBranchesReducer from "../../state/slices/archivedBranchesSlice";
import branchesReducer, {
  initialState as branchesInitialState,
  loreBranchListBegin,
  loreBranchListEnd,
  loreBranchListEntries,
} from "../../state/slices/branchesSlice";
import repositoriesReducer from "../../state/slices/repositoriesSlice";
import revisionsReducer, {
  loreRevisionHistoryEntries,
} from "../../state/slices/revisionsSlice";
import usersReducer, { loreUserInfoEntry } from "../../state/slices/usersSlice";
import {
  __resetReadScopesForTests,
  closeReadScope,
} from "../../utils/loreReadCancellation";
import { resetUserInfoBatcher } from "../../utils/userInfoBatcher";

import type { IInitialStateType as BranchesState } from "../../state/slices/branchesSlice";
import type { RendererCommandHost } from "../domains/defineRendererDomain";
import type { CommandInvocationContext } from "@lore-vcs/desktop-plugins-sdk";
import type {
  LoreBranchListEntryEventData,
  LoreRevisionHistoryEntryEventData,
} from "@lore-vcs/sdk/types/events";

// ---------------------------------------------------------------------------
// Thunk mocks — prevent IPC round-trips; record dispatch args
// ---------------------------------------------------------------------------

const revisionHistorySpy = vi.fn();
vi.mock("../../state/actions/loreRevisionHistory", () => {
  const neverMatch = () => false;
  const mock = vi.fn((args: unknown) => {
    revisionHistorySpy(args);
    // The batcher calls .unwrap() on the dispatch result; a bare promise
    // would throw and be swallowed as a fail-soft fetch error.
    return () =>
      Object.assign(Promise.resolve(), { unwrap: () => Promise.resolve() });
  });
  Object.assign(mock, {
    pending: { match: neverMatch },
    fulfilled: { match: neverMatch },
    rejected: { match: neverMatch },
  });
  return { loreRevisionHistory: mock, DEFAULT_REVISIONS_LIST: 25 };
});

const branchListSpy = vi.fn();
vi.mock("../../state/actions/loreBranchList", () => {
  // Matchers key off the action type (unlike the other mocks' neverMatch) so a
  // test can settle a branch list and exercise branchesSlice's settle handler.
  const matchType = (type: string) => (action: unknown) =>
    (action as { type?: string } | null)?.type === type;
  const mock = vi.fn((args: unknown) => {
    branchListSpy(args);
    return () => Promise.resolve();
  });
  Object.assign(mock, {
    pending: { match: matchType("loreBranchList/pending") },
    fulfilled: {
      type: "loreBranchList/fulfilled",
      match: matchType("loreBranchList/fulfilled"),
    },
    rejected: { match: matchType("loreBranchList/rejected") },
  });
  const startedType = "lore/branchList/started";
  const loreBranchListStarted = Object.assign(
    (payload: unknown) => ({ type: startedType, payload }),
    { type: startedType, match: matchType(startedType) }
  );
  return { loreBranchList: mock, loreBranchListStarted };
});

const branchSwitchSpy = vi.fn();
vi.mock("../../state/actions/loreBranchSwitch", () => {
  const neverMatch = () => false;
  const mock = vi.fn((args: unknown) => {
    branchSwitchSpy(args);
    return () =>
      Object.assign(Promise.resolve(), { unwrap: () => Promise.resolve() });
  });
  Object.assign(mock, {
    pending: { match: neverMatch },
    fulfilled: { match: neverMatch },
    rejected: { match: neverMatch },
  });
  return { loreBranchSwitch: mock };
});

const branchCreateSpy = vi.fn();
let branchCreateUnwrap: () => Promise<void> = () => Promise.resolve();
vi.mock("../../state/actions/loreBranchCreate", () => {
  const neverMatch = () => false;
  const mock = vi.fn((args: unknown) => {
    branchCreateSpy(args);
    return () =>
      Object.assign(Promise.resolve(), { unwrap: () => branchCreateUnwrap() });
  });
  Object.assign(mock, {
    pending: { match: neverMatch },
    fulfilled: { match: neverMatch },
    rejected: { match: neverMatch },
  });
  return { loreBranchCreate: mock };
});

const archiveSpy = vi.fn();
vi.mock("../../state/actions/confirmAndArchiveBranch", () => {
  const neverMatch = () => false;
  const mock = vi.fn((args: unknown) => {
    archiveSpy(args);
    return () =>
      Object.assign(Promise.resolve(), { unwrap: () => Promise.resolve() });
  });
  Object.assign(mock, {
    pending: { match: neverMatch },
    fulfilled: { match: neverMatch },
    rejected: { match: neverMatch },
  });
  return { confirmAndArchiveBranch: mock };
});

const restoreSpy = vi.fn();
vi.mock("../../state/actions/loreBranchRestore", () => {
  const mock = vi.fn((args: unknown) => {
    restoreSpy(args);
    return () =>
      Object.assign(Promise.resolve(), { unwrap: () => Promise.resolve() });
  });
  return { loreBranchRestore: mock };
});

const mergeSpy = vi.fn();
vi.mock("../../state/actions/confirmAndMergeBranch", () => {
  const neverMatch = () => false;
  const mock = vi.fn((args: unknown) => {
    mergeSpy(args);
    return () =>
      Object.assign(Promise.resolve(), { unwrap: () => Promise.resolve() });
  });
  Object.assign(mock, {
    pending: { match: neverMatch },
    fulfilled: { match: neverMatch },
    rejected: { match: neverMatch },
  });
  return { confirmAndMergeBranch: mock };
});

const syncToRevisionSpy = vi.fn();
vi.mock("../../state/actions/confirmAndSyncToRevision", () => {
  const neverMatch = () => false;
  const mock = vi.fn((args: unknown) => {
    syncToRevisionSpy(args);
    return () =>
      Object.assign(Promise.resolve(), { unwrap: () => Promise.resolve() });
  });
  Object.assign(mock, {
    pending: { match: neverMatch },
    fulfilled: { match: neverMatch },
    rejected: { match: neverMatch },
  });
  return { confirmAndSyncToRevision: mock };
});

const userInfoSpy = vi.fn();
vi.mock("../../state/actions/loreUserInfo", () => {
  const neverMatch = () => false;
  const mock = vi.fn((args: unknown) => {
    userInfoSpy(args);
    return () =>
      Object.assign(Promise.resolve(), { unwrap: () => Promise.resolve() });
  });
  Object.assign(mock, {
    pending: { match: neverMatch },
    fulfilled: { match: neverMatch },
    rejected: { match: neverMatch },
  });
  return { loreUserInfo: mock };
});

vi.mock("../../utils/awaitLoreInvoke", () => ({
  awaitLoreInvoke: vi.fn(() => Promise.resolve({ status: 0 })),
}));

vi.mock("ulid", () => ({
  ulid: () => "test-command-id",
}));

vi.mock("../../state/actions/loreBranchListArchived", () => {
  const neverMatch = () => false;
  const mock = vi.fn((_args: unknown) => {
    return () =>
      Object.assign(Promise.resolve(), {
        unwrap: () => Promise.resolve([]),
      });
  });
  Object.assign(mock, {
    pending: { match: neverMatch },
    fulfilled: { match: neverMatch },
    rejected: { match: neverMatch },
  });
  return { loreBranchListArchived: mock };
});

// Import the domain AFTER mocks are installed.
const { repository } = await import("../domains/repository");

// ---------------------------------------------------------------------------
// Store factory + helpers
// ---------------------------------------------------------------------------

const REPO_ID = "repo-1";
const REPO_PATH = "/tmp/repo-1";

function makeStore(
  preloadedBranches?: BranchesState,
  archivedList: Record<string, Record<string, unknown>> = {}
) {
  return configureStore({
    preloadedState: {
      global: {
        ...globalInitialState,
        branchFilter: { local: true, remote: true, archived: false },
      },
      ...(preloadedBranches ? { branches: preloadedBranches } : {}),
      archivedBranches: { list: archivedList },
    } as never,
    reducer: {
      global: globalReducer,
      repositories: repositoriesReducer,
      branches: branchesReducer,
      revisions: revisionsReducer,
      users: usersReducer,
      archivedBranches: archivedBranchesReducer,
    },
    middleware: (gdm) => gdm({ serializableCheck: false }),
    enhancers: (gde) => gde({ autoBatch: false }),
  });
}

type Store = ReturnType<typeof makeStore>;

function seedRepository(
  store: Store,
  // What lore reported for the current branch. Defaults to the "no branch
  // reported" shape the pre-existing tests rely on.
  statusBranch: { branch: string; branchName?: string } = { branch: "" },
  statusFiles: unknown[] = []
): void {
  store.dispatch(
    loreLoadRepository.fulfilled(
      {
        id: REPO_ID,
        repositoryPath: REPO_PATH,
        repositoryName: "repo-1",
        orgName: null,
        serverUrl: null,
        statusRevision: {
          ...statusBranch,
          revision: "abc123",
        } as unknown as Parameters<
          typeof loreLoadRepository.fulfilled
        >[0]["statusRevision"],
        statusFiles,
      } as unknown as Parameters<typeof loreLoadRepository.fulfilled>[0],
      "req-1",
      { path: REPO_PATH } as unknown as Parameters<
        typeof loreLoadRepository.fulfilled
      >[2]
    )
  );
}

// A repo created with the "no server" option; loreLoadRepository forces
// isAuthless for these too.
function seedLocalOnlyRepository(store: Store, localIdentity?: string): void {
  store.dispatch(
    loreLoadRepository.fulfilled(
      {
        id: REPO_ID,
        repositoryPath: REPO_PATH,
        repositoryName: "repo-1",
        orgName: null,
        serverUrl: null,
        isLocalOnly: true,
        localIdentity,
        statusRevision: {
          branch: "",
          revision: "abc123",
        } as unknown as Parameters<
          typeof loreLoadRepository.fulfilled
        >[0]["statusRevision"],
        statusFiles: [],
      } as unknown as Parameters<typeof loreLoadRepository.fulfilled>[0],
      "req-1",
      { path: REPO_PATH } as unknown as Parameters<
        typeof loreLoadRepository.fulfilled
      >[2]
    )
  );
}

function dispatchBranchEntry(
  store: Store,
  id: string,
  name: string,
  location: LoreBranchLocation,
  isCurrent = false
): void {
  store.dispatch(
    loreBranchListEntries({
      events: [
        {
          data: {
            id,
            name,
            location,
            isCurrent,
          } as unknown as LoreBranchListEntryEventData,
        },
      ],
      metadata: { repositoryId: REPO_ID },
    } as unknown as Parameters<typeof loreBranchListEntries>[0])
  );
}

// Settles the repo's branch list so repository.branches stops reporting
// "not loaded yet".
function dispatchBranchListComplete(
  store: Store,
  locations: ("local" | "remote")[] = ["local", "remote"]
): void {
  for (const location of locations) {
    store.dispatch({
      type: "loreBranchList/fulfilled",
      payload: undefined,
      meta: {
        arg: { repositoryId: REPO_ID, location },
        requestId: `req-branch-list-${location}`,
      },
    });
  }
}

function dispatchBranchListSettle(
  store: Store,
  type: "pending" | "rejected",
  location: "local" | "remote"
): void {
  store.dispatch({
    type: `loreBranchList/${type}`,
    meta: {
      arg: { repositoryId: REPO_ID, location },
      requestId: `req-${type}-${location}`,
    },
    error: { message: "offline" },
  });
}

function dispatchRevisionEntry(
  store: Store,
  branch: string,
  revision: string,
  title = "msg",
  revisionNumber = 1,
  timestamp = 1700000000000
): void {
  const event: Partial<LoreRevisionHistoryEntryEventData> = {
    revision,
    revisionNumber,
    parent: ["", ""],
  } as unknown as LoreRevisionHistoryEntryEventData;
  store.dispatch(
    loreRevisionHistoryEntries({
      entries: [
        {
          event,
          metadata: {
            repositoryId: REPO_ID,
            branch,
            timestamp,
            title,
            message: title,
            "committed-by": "tester",
            "created-by": "tester",
            "reviewed-by": "",
            "merged-by": "",
            "change-request": "",
            "status-checks": "",
          },
        },
      ],
    } as unknown as Parameters<typeof loreRevisionHistoryEntries>[0])
  );
}

function makeHost(store: Store): RendererCommandHost {
  return {
    dispatch: store.dispatch as RendererCommandHost["dispatch"],
    getState: store.getState as RendererCommandHost["getState"],
  };
}

function makeCtx(signal?: AbortSignal): CommandInvocationContext {
  return { signal: signal ?? new AbortController().signal };
}

// ---------------------------------------------------------------------------
// Setup / teardown
// ---------------------------------------------------------------------------

beforeEach(() => {
  revisionHistorySpy.mockClear();
  branchListSpy.mockClear();
  branchSwitchSpy.mockClear();
  branchCreateSpy.mockClear();
  branchCreateUnwrap = () => Promise.resolve();
  archiveSpy.mockClear();
  restoreSpy.mockClear();
  mergeSpy.mockClear();
  syncToRevisionSpy.mockClear();
  userInfoSpy.mockClear();
  // Module-level coalescer: its pending/in-flight/negative-cache state would
  // otherwise leak across tests.
  resetUserInfoBatcher();
});

afterEach(() => {
  vi.restoreAllMocks();
  __resetReadScopesForTests();
});

// ---------------------------------------------------------------------------
// Data section
// ---------------------------------------------------------------------------

describe("repository domain — data selectors", () => {
  it("branchCount returns the number of non-personal branches", () => {
    const store = makeStore();
    seedRepository(store);
    dispatchBranchEntry(store, "b1", "main", LoreBranchLocation.LOCAL);
    dispatchBranchEntry(store, "b2", "feat", LoreBranchLocation.LOCAL);

    const selector = repository.data["repository.branchCount"];
    const count =
      typeof selector === "function"
        ? selector(store.getState())
        : selector.select(store.getState());
    expect(count).toBe(2);
  });

  it("branchNames returns names of non-personal branches", () => {
    const store = makeStore();
    seedRepository(store);
    dispatchBranchEntry(store, "b1", "main", LoreBranchLocation.LOCAL);
    dispatchBranchEntry(store, "b2", "feat", LoreBranchLocation.REMOTE);

    const selector = repository.data["repository.branchNames"];
    const names =
      typeof selector === "function"
        ? selector(store.getState())
        : selector.select(store.getState());
    expect(names).toContain("main");
    expect(names).toContain("feat");
  });

  it("branches returns SDK Branch[] with location as string", () => {
    const store = makeStore();
    seedRepository(store);
    dispatchBranchEntry(store, "b1", "main", LoreBranchLocation.LOCAL);
    dispatchBranchListComplete(store);

    const entry = repository.data["repository.branches"];
    const branches =
      typeof entry === "function"
        ? entry(store.getState())
        : entry.select(store.getState());
    expect(branches).toBeDefined();
    expect(branches!.length).toBeGreaterThanOrEqual(1);
    expect(branches![0].location).toBe("local");
    expect(branches![0].name).toBe("main");
  });

  it("branches returns undefined until the first branch list completes", () => {
    const store = makeStore();
    seedRepository(store);
    const entry = repository.data["repository.branches"];
    const select = (state: ReturnType<typeof store.getState>) =>
      typeof entry === "function" ? entry(state) : entry.select(state);

    // No repo entry at all.
    expect(select(store.getState())).toBeUndefined();

    // Entries folded mid-stream: still "not loaded yet", not an empty repo.
    dispatchBranchEntry(store, "b1", "main", LoreBranchLocation.LOCAL);
    expect(select(store.getState())).toBeUndefined();

    dispatchBranchListComplete(store);
    expect(select(store.getState())).toHaveLength(1);
  });

  describe("Remote filter off", () => {
    const read = (store: Store, key: "repository.branches") => {
      const entry = repository.data[key];
      return typeof entry === "function"
        ? entry(store.getState())
        : entry.select(store.getState());
    };

    it("remote off returns local only from repository.branches", () => {
      const store = makeStore();
      store.dispatch(setBranchFilter({ remote: false }));
      seedRepository(store);
      dispatchBranchEntry(store, "b1", "main", LoreBranchLocation.LOCAL);
      dispatchBranchEntry(
        store,
        "b2",
        "remote-only",
        LoreBranchLocation.REMOTE
      );
      dispatchBranchListSettle(store, "pending", "remote");
      dispatchBranchListComplete(store, ["local"]);

      expect(read(store, "repository.branches")).toMatchObject([
        { name: "main", location: "local" },
      ]);
    });

    it("remote off counts as settled with no remote listing", () => {
      const store = makeStore();
      store.dispatch(setBranchFilter({ remote: false }));
      seedRepository(store);
      dispatchBranchEntry(store, "b1", "main", LoreBranchLocation.LOCAL);
      dispatchBranchListComplete(store, ["local"]);

      expect(read(store, "repository.branches")).toHaveLength(1);
    });

    it("turning remote on waits for a fresh remote listing despite a saved list", () => {
      // Restored from disk: a complete list whose remote half was saved while
      // Remote was off, then the cold-start local listing.
      const store = makeStore({
        ...branchesInitialState,
        list: {
          [REPO_ID]: {
            local: {},
            remote: {},
            isListingBranches: false,
            hasCompletedBranchList: true,
          },
        },
      });
      store.dispatch(setBranchFilter({ remote: false }));
      seedRepository(store);
      dispatchBranchEntry(store, "b1", "main", LoreBranchLocation.LOCAL);
      dispatchBranchListSettle(store, "pending", "local");
      dispatchBranchListComplete(store, ["local"]);
      expect(read(store, "repository.branches")).toHaveLength(1);

      store.dispatch(setBranchFilter({ remote: true }));
      expect(read(store, "repository.branches")).toBeUndefined();

      dispatchBranchListSettle(store, "pending", "remote");
      dispatchBranchListComplete(store, ["remote"]);
      expect(read(store, "repository.branches")).toHaveLength(1);
    });

    it("remoteBranchesEnabled data key mirrors the filter", () => {
      const store = makeStore();
      seedRepository(store);
      const entry = repository.data["repository.remoteBranchesEnabled"];
      const select = () =>
        typeof entry === "function"
          ? entry(store.getState())
          : entry.select(store.getState());

      store.dispatch(setBranchFilter({ remote: true }));
      expect(select()).toBe(true);
      store.dispatch(setBranchFilter({ remote: false }));
      expect(select()).toBe(false);
    });

    it("remoteBranchesEnabled is false for a local-only repository", () => {
      const store = makeStore();
      seedLocalOnlyRepository(store);
      store.dispatch(setBranchFilter({ remote: true }));
      const entry = repository.data["repository.remoteBranchesEnabled"];

      expect(
        typeof entry === "function"
          ? entry(store.getState())
          : entry.select(store.getState())
      ).toBe(false);
    });

    it("[mine-scope] remoteBranchScope is 'mine' when remote on with scope mine", () => {
      const store = makeStore();
      seedRepository(store);
      store.dispatch(setBranchFilter({ remote: true, remoteScope: "mine" }));
      const entry = repository.data["repository.remoteBranchScope"];
      const select = () =>
        typeof entry === "function"
          ? entry(store.getState())
          : entry.select(store.getState());

      expect(select()).toBe("mine");
    });

    it("[mine-scope] remoteBranchScope is 'all' when remote on with scope all", () => {
      const store = makeStore();
      seedRepository(store);
      store.dispatch(setBranchFilter({ remote: true, remoteScope: "all" }));
      const entry = repository.data["repository.remoteBranchScope"];
      const select = () =>
        typeof entry === "function"
          ? entry(store.getState())
          : entry.select(store.getState());

      expect(select()).toBe("all");
    });

    it("[mine-scope] remoteBranchScope is null when Remote filter off", () => {
      const store = makeStore();
      seedRepository(store);
      store.dispatch(setBranchFilter({ remote: false }));
      const entry = repository.data["repository.remoteBranchScope"];
      const select = () =>
        typeof entry === "function"
          ? entry(store.getState())
          : entry.select(store.getState());

      expect(select()).toBeNull();
    });

    it("[mine-scope] remoteBranchScope is null for a local-only repository", () => {
      const store = makeStore();
      seedLocalOnlyRepository(store);
      store.dispatch(setBranchFilter({ remote: true, remoteScope: "all" }));
      const entry = repository.data["repository.remoteBranchScope"];

      expect(
        typeof entry === "function"
          ? entry(store.getState())
          : entry.select(store.getState())
      ).toBeNull();
    });
  });

  it("branches stay undefined while the first remote listing is in flight", () => {
    const store = makeStore();
    seedRepository(store);
    dispatchBranchEntry(store, "b1", "main", LoreBranchLocation.LOCAL);
    dispatchBranchListSettle(store, "pending", "remote");
    dispatchBranchListComplete(store, ["local"]);
    const entry = repository.data["repository.branches"];
    const select = (state: ReturnType<typeof store.getState>) =>
      typeof entry === "function" ? entry(state) : entry.select(state);

    expect(select(store.getState())).toBeUndefined();

    dispatchBranchListComplete(store, ["remote"]);
    expect(select(store.getState())).toHaveLength(1);
  });

  describe("branches.updated", () => {
    type Location = "local" | "remote";
    type Binding = {
      handle(
        action: unknown,
        ctx: Record<string, unknown>,
        getState: Store["getState"]
      ): {
        payloads: { location?: Location }[];
        nextContext?: Record<string, unknown>;
      };
    };
    const LOCATION = {
      local: LoreBranchLocation.LOCAL,
      remote: LoreBranchLocation.REMOTE,
    };
    const metadata = { repositoryId: REPO_ID };

    const selectBranches = (store: Store) => {
      const entry = repository.data["repository.branches"];
      return typeof entry === "function"
        ? entry(store.getState())
        : entry.select(store.getState());
    };

    // Mirrors eventBridgeMiddleware: the binding sees each action after the
    // reducer ran, and its context threads across calls. Each emit records
    // what a handler reading repository.branches would get.
    function bridge(store: Store) {
      const binding = repository.events["branches.updated"] as Binding;
      const ctx: Record<string, unknown> = { lastRepoPath: undefined };
      const emits: { location?: Location; branches: unknown }[] = [];
      const dispatch = (...actions: unknown[]) => {
        for (const action of actions) {
          store.dispatch(action as Parameters<Store["dispatch"]>[0]);
          const out = binding.handle(action, ctx, store.getState);
          if (out.nextContext) Object.assign(ctx, out.nextContext);
          for (const payload of out.payloads) {
            emits.push({
              location: payload.location,
              branches: selectBranches(store),
            });
          }
        }
      };
      return { dispatch, emits };
    }

    const pending = (requestId: string, location?: Location) => ({
      type: "loreBranchList/pending",
      meta: { arg: { repositoryId: REPO_ID, location }, requestId },
    });
    const fulfilled = (requestId: string, location?: Location) => ({
      type: "loreBranchList/fulfilled",
      meta: { arg: { repositoryId: REPO_ID, location }, requestId },
    });
    const rejected = (requestId: string, location: Location) => ({
      type: "loreBranchList/rejected",
      meta: { arg: { repositoryId: REPO_ID, location }, requestId },
      error: { message: "offline" },
    });
    const started = (commandId: string, location?: Location) =>
      loreBranchListStarted({ repositoryId: REPO_ID, location, commandId });
    const begin = (commandId: string, location: Location) =>
      loreBranchListBegin({
        commandId,
        metadata,
        event: { data: { location: LOCATION[location] } },
      } as unknown as Parameters<typeof loreBranchListBegin>[0]);
    const entry = (commandId: string, id: string, location: Location) =>
      loreBranchListEntries({
        commandId,
        metadata,
        events: [
          {
            data: { id, name: id, location: LOCATION[location] },
          },
        ],
      } as unknown as Parameters<typeof loreBranchListEntries>[0]);
    const end = (commandId: string, location: Location) =>
      loreBranchListEnd({
        commandId,
        metadata,
        event: { data: { location: LOCATION[location] } },
      } as unknown as Parameters<typeof loreBranchListEnd>[0]);
    // An owned listing from its start to its END, before the thunk settles.
    const streamed = (commandId: string, location: Location, id: string) => [
      started(commandId, location),
      begin(commandId, location),
      entry(commandId, id, location),
      end(commandId, location),
    ];

    it("first load: waits for the remote listing, then fires once per location with branches readable", () => {
      const store = makeStore();
      seedRepository(store);
      const { dispatch, emits } = bridge(store);

      dispatch(pending("L", "local"), pending("R", "remote"));
      dispatch(...streamed("L", "local", "main"), fulfilled("L", "local"));
      expect(emits).toEqual([]);

      dispatch(...streamed("R", "remote", "feat"), fulfilled("R", "remote"));
      expect(emits.map((e) => e.location)).toEqual(["local", "remote"]);
      for (const emit of emits) expect(emit.branches).toHaveLength(2);
    });

    it("first load with the remote listing rejected after its END still fires, readable", () => {
      const store = makeStore();
      seedRepository(store);
      const { dispatch, emits } = bridge(store);

      dispatch(pending("L", "local"), pending("R", "remote"));
      dispatch(...streamed("L", "local", "main"), fulfilled("L", "local"));
      expect(emits).toEqual([]);

      dispatch(...streamed("R", "remote", "feat"), rejected("R", "remote"));
      expect(emits.map((e) => e.location)).toEqual(["local", "remote"]);
      for (const emit of emits) expect(emit.branches).toBeDefined();
    });

    // The review's repro: a failed remote request never streams END.
    it("first load: local settles, then remote rejects with no END, fires once, readable", () => {
      const store = makeStore();
      seedRepository(store);
      const { dispatch, emits } = bridge(store);

      dispatch(pending("L", "local"), pending("R", "remote"));
      dispatch(...streamed("L", "local", "main"), fulfilled("L", "local"));
      expect(emits).toEqual([]);

      dispatch(started("R", "remote"), rejected("R", "remote"));
      expect(emits).toHaveLength(1);
      expect(emits[0].location).toBe("local");
      expect(emits[0].branches).toHaveLength(1);
    });

    it("remote failing first while local is listing fires nothing until local settles", () => {
      const store = makeStore();
      seedRepository(store);
      const { dispatch, emits } = bridge(store);

      dispatch(pending("L", "local"), pending("R", "remote"));
      dispatch(started("L", "local"), begin("L", "local"));
      dispatch(...streamed("R", "remote", "feat"), rejected("R", "remote"));
      expect(emits).toEqual([]);

      dispatch(
        entry("L", "main", "local"),
        end("L", "local"),
        fulfilled("L", "local")
      );
      expect(emits.map((e) => e.location)).toEqual(["local", "remote"]);
      for (const emit of emits) expect(emit.branches).toHaveLength(2);
    });

    it("another repository's settle does not drop the loaded one's pending event", () => {
      const store = makeStore();
      seedRepository(store);
      const { dispatch, emits } = bridge(store);
      const other = { repositoryId: "other-repo" };

      dispatch(pending("L", "local"), pending("R", "remote"));
      dispatch(...streamed("L", "local", "main"), fulfilled("L", "local"));
      dispatch(
        loreBranchListStarted({ ...other, location: "local", commandId: "O" }),
        loreBranchListEnd({
          commandId: "O",
          metadata: other,
          event: { data: { location: LoreBranchLocation.LOCAL } },
        } as unknown as Parameters<typeof loreBranchListEnd>[0]),
        {
          type: "loreBranchList/fulfilled",
          meta: { arg: { ...other, location: "local" }, requestId: "O" },
        }
      );
      expect(emits).toEqual([]);

      dispatch(...streamed("R", "remote", "feat"), fulfilled("R", "remote"));
      expect(emits.map((e) => e.location)).toEqual(["local", "remote"]);
    });

    // A complete list saved before per-location status existed.
    it("a refresh over old persisted state fires on each settle, readable throughout", () => {
      const saved = (id: string, location: Location) =>
        ({
          id,
          name: id,
          location: LOCATION[location],
        }) as unknown as LoreBranchListEntryEventData;
      const store = makeStore({
        ...branchesInitialState,
        list: {
          [REPO_ID]: {
            local: { main: saved("main", "local") },
            remote: { feat: saved("feat", "remote") },
            isListingBranches: false,
            hasCompletedBranchList: true,
          },
        },
      });
      seedRepository(store);
      const { dispatch, emits } = bridge(store);
      const readable: unknown[] = [];
      const track = (...actions: unknown[]) => {
        for (const action of actions) {
          dispatch(action);
          readable.push(selectBranches(store));
        }
      };

      track(pending("L", "local"), pending("R", "remote"));
      track(...streamed("L", "local", "main"), fulfilled("L", "local"));
      expect(emits.map((e) => e.location)).toEqual(["local"]);

      track(...streamed("R", "remote", "feat"), fulfilled("R", "remote"));
      expect(emits.map((e) => e.location)).toEqual(["local", "remote"]);
      for (const emit of emits) expect(emit.branches).toHaveLength(2);
      expect(readable.every((branches) => branches !== undefined)).toBe(true);
    });

    it("a listing served from cache fires nothing", () => {
      const store = makeStore();
      seedRepository(store);
      const { dispatch, emits } = bridge(store);
      dispatch(pending("L", "local"), pending("R", "remote"));
      dispatch(...streamed("L", "local", "main"), fulfilled("L", "local"));
      dispatch(...streamed("R", "remote", "feat"), fulfilled("R", "remote"));
      emits.length = 0;

      dispatch(pending("cache", "local"), fulfilled("cache", "local"));
      expect(emits).toEqual([]);
    });

    describe("overlapping same-location refreshes", () => {
      // Remote already failed, so only local gates readability.
      function readyStore() {
        const store = makeStore();
        seedRepository(store);
        const bridged = bridge(store);
        bridged.dispatch(pending("R", "remote"), rejected("R", "remote"));
        bridged.dispatch(pending("A", "local"), pending("B", "local"));
        return bridged;
      }

      it("fire once, on the owning stream's settle", () => {
        const { dispatch, emits } = readyStore();

        dispatch(started("A", "local"), begin("A", "local"));
        dispatch(started("B", "local"), begin("B", "local"));
        dispatch(end("A", "local"), end("B", "local"), fulfilled("A", "local"));
        expect(emits).toEqual([]);

        dispatch(fulfilled("B", "local"));
        expect(emits.map((e) => e.location)).toEqual(["local"]);
      });

      it("ignore an older stream whose BEGIN and END land after the newer one's", () => {
        const { dispatch, emits } = readyStore();

        dispatch(started("A", "local"), started("B", "local"));
        dispatch(begin("B", "local"), end("B", "local"));
        dispatch(
          begin("A", "local"),
          end("A", "local"),
          fulfilled("A", "local")
        );
        expect(emits).toEqual([]);

        dispatch(fulfilled("B", "local"));
        expect(emits.map((e) => e.location)).toEqual(["local"]);
      });
    });

    it("drops held events when another repository is loaded", () => {
      const store = makeStore();
      seedRepository(store);
      const { dispatch, emits } = bridge(store);
      dispatch(pending("L", "local"), pending("R", "remote"));
      dispatch(...streamed("L", "local", "main"), fulfilled("L", "local"));

      dispatch(
        loreLoadRepository.fulfilled(
          {
            id: "repo-2",
            repositoryPath: "/tmp/repo-2",
            repositoryName: "repo-2",
            statusRevision: { branch: "", revision: "def" },
            statusFiles: [],
          } as unknown as Parameters<typeof loreLoadRepository.fulfilled>[0],
          "req-2",
          { path: "/tmp/repo-2" } as unknown as Parameters<
            typeof loreLoadRepository.fulfilled
          >[2]
        )
      );
      dispatch(...streamed("R", "remote", "feat"), fulfilled("R", "remote"));

      expect(emits).toEqual([]);
    });

    // With the split off, one unscoped stream lists both locations.
    it("a combined stream fires for both locations once readable", () => {
      const store = makeStore();
      seedRepository(store);
      const { dispatch, emits } = bridge(store);

      dispatch(pending("A"), started("A"));
      dispatch(begin("A", "local"), entry("A", "main", "local"));
      dispatch(end("A", "local"), begin("A", "remote"), end("A", "remote"));
      expect(emits).toEqual([]);

      dispatch(fulfilled("A"));
      expect(emits.map((e) => e.location)).toEqual(["local", "remote"]);
      expect(emits[0].branches).toHaveLength(1);
    });
  });

  it("cold start with a saved complete list resolves repository.branches without waiting for remote", () => {
    const entry = (id: string, name: string, location: LoreBranchLocation) =>
      ({ id, name, location }) as unknown as LoreBranchListEntryEventData;
    const store = makeStore({
      ...branchesInitialState,
      list: {
        [REPO_ID]: {
          local: { b1: entry("b1", "main", LoreBranchLocation.LOCAL) },
          remote: { b2: entry("b2", "feat", LoreBranchLocation.REMOTE) },
          isListingBranches: false,
          hasCompletedBranchList: true,
        },
      },
    });
    seedRepository(store);
    const sel = repository.data["repository.branches"];
    const select = (state: ReturnType<typeof store.getState>) =>
      typeof sel === "function" ? sel(state) : sel.select(state);

    expect(select(store.getState())).toHaveLength(2);

    // The first-load refresh starts a remote listing; the saved list stays visible.
    dispatchBranchListSettle(store, "pending", "local");
    dispatchBranchListSettle(store, "pending", "remote");
    expect(select(store.getState())).toHaveLength(2);
  });

  it("branches resolve with the last good remote list after a remote failure", () => {
    const store = makeStore();
    seedRepository(store);
    dispatchBranchEntry(store, "b1", "main", LoreBranchLocation.LOCAL);
    dispatchBranchEntry(store, "b2", "feat", LoreBranchLocation.REMOTE);
    dispatchBranchListComplete(store, ["local"]);
    dispatchBranchListSettle(store, "rejected", "remote");
    const entry = repository.data["repository.branches"];
    const branches =
      typeof entry === "function"
        ? entry(store.getState())
        : entry.select(store.getState());

    expect(branches?.map((b) => b.name).sort()).toEqual(["feat", "main"]);
  });

  describe("currentBranch", () => {
    const selectCurrentBranch = (state: ReturnType<Store["getState"]>) => {
      const entry = repository.data["repository.currentBranch"];
      return typeof entry === "function" ? entry(state) : entry.select(state);
    };

    it("is available while repository.branches is still undefined", () => {
      const store = makeStore();
      seedRepository(store, { branch: "b1", branchName: "main" });
      expect(selectCurrentBranch(store.getState())).toBeNull();

      dispatchBranchEntry(store, "b2", "feat", LoreBranchLocation.LOCAL);
      expect(selectCurrentBranch(store.getState())).toBeNull();

      dispatchBranchEntry(store, "b1", "main", LoreBranchLocation.LOCAL);
      const branches = repository.data["repository.branches"];
      const select =
        typeof branches === "function" ? branches : branches.select;

      expect(select(store.getState())).toBeUndefined();
      expect(selectCurrentBranch(store.getState())).toMatchObject({
        id: "b1",
        name: "main",
        location: "local",
        isCurrent: true,
      });
    });

    it("is null when no branch is checked out", () => {
      const store = makeStore();
      seedRepository(store);
      dispatchBranchEntry(store, "b1", "main", LoreBranchLocation.LOCAL);

      expect(selectCurrentBranch(store.getState())).toBeNull();
    });
  });

  it("local-only repo resolves after local completes", () => {
    const store = makeStore();
    seedLocalOnlyRepository(store);
    dispatchBranchEntry(store, "b1", "main", LoreBranchLocation.LOCAL);
    dispatchBranchListComplete(store, ["local"]);
    const entry = repository.data["repository.branches"];
    const branches =
      typeof entry === "function"
        ? entry(store.getState())
        : entry.select(store.getState());

    expect(branches).toHaveLength(1);
  });

  // branches.list is persisted, so on a cold start its isCurrent flags the
  // branch that was current when the app last closed. The status revision is
  // re-read from lore on every load and must win.
  describe("current branch on a rehydrated list", () => {
    const selectBranchList = (state: ReturnType<Store["getState"]>) => {
      const entry = repository.data["repository.branches"];
      return typeof entry === "function" ? entry(state) : entry.select(state);
    };

    const selectBranchListWithAuthors = (
      state: ReturnType<Store["getState"]>
    ) => {
      const entry = repository.data["repository.branchesWithAuthors"];
      return typeof entry === "function" ? entry(state) : entry.select(state);
    };

    // Second projection of the same data, exposed as its own plugin data key.
    // It carried an independent copy of this resolution and went stale.
    it("resolves the same way for the author-enriched key", () => {
      const store = makeStore();
      seedRepository(store, { branch: "cli-id", branchName: "mytest3" });
      dispatchBranchEntry(
        store,
        "b-main",
        "main",
        LoreBranchLocation.LOCAL,
        true
      );
      dispatchBranchEntry(store, "b-cli", "mytest3", LoreBranchLocation.LOCAL);
      dispatchBranchListComplete(store);

      const branches = selectBranchListWithAuthors(store.getState());

      expect(branches?.find((b) => b.isCurrent)?.name).toBe("mytest3");
    });

    it("marks nothing current for the author-enriched key either", () => {
      const store = makeStore();
      seedRepository(store, { branch: "cli-id", branchName: "mytest3" });
      dispatchBranchEntry(
        store,
        "b-main",
        "main",
        LoreBranchLocation.LOCAL,
        true
      );
      dispatchBranchListComplete(store);

      const branches = selectBranchListWithAuthors(store.getState());

      expect(branches?.some((b) => b.isCurrent)).toBe(false);
    });

    it("marks the branch the status revision names over a stale isCurrent", () => {
      const store = makeStore();
      seedRepository(store, { branch: "cli-id", branchName: "mytest3" });
      // Rehydrated entries: main still carries the flag, and the CLI branch's
      // id is not "cli-id", so selectedBranchId cannot resolve against them.
      dispatchBranchEntry(
        store,
        "b-main",
        "main",
        LoreBranchLocation.LOCAL,
        true
      );
      dispatchBranchEntry(store, "b-cli", "mytest3", LoreBranchLocation.LOCAL);
      dispatchBranchListComplete(store);

      const branches = selectBranchList(store.getState());

      expect(branches?.find((b) => b.isCurrent)?.name).toBe("mytest3");
    });

    it("marks nothing current while the named branch is missing from the list", () => {
      const store = makeStore();
      seedRepository(store, { branch: "cli-id", branchName: "mytest3" });
      // The CLI branch was created while the app was closed, so the rehydrated
      // list predates it entirely. Flagging its parent would be the bug.
      dispatchBranchEntry(
        store,
        "b-main",
        "main",
        LoreBranchLocation.LOCAL,
        true
      );
      dispatchBranchListComplete(store);

      const branches = selectBranchList(store.getState());

      expect(branches?.some((b) => b.isCurrent)).toBe(false);
    });

    it("still trusts isCurrent when the load reported no branch name", () => {
      const store = makeStore();
      seedRepository(store);
      dispatchBranchEntry(
        store,
        "b-main",
        "main",
        LoreBranchLocation.LOCAL,
        true
      );
      dispatchBranchListComplete(store);

      const branches = selectBranchList(store.getState());

      expect(branches?.find((b) => b.isCurrent)?.name).toBe("main");
    });
  });

  it("branchesWithAuthors returns SDK Branch[] (author-enriched)", () => {
    const store = makeStore();
    seedRepository(store);
    dispatchBranchEntry(store, "b1", "main", LoreBranchLocation.LOCAL);

    const entry = repository.data["repository.branchesWithAuthors"];
    const branches =
      typeof entry === "function"
        ? entry(store.getState())
        : entry.select(store.getState());
    expect(branches.length).toBeGreaterThanOrEqual(1);
    expect(branches[0].name).toBe("main");
  });

  it("branch data keeps its identity across a status-only load", () => {
    const store = makeStore();
    seedRepository(store);
    dispatchBranchEntry(store, "b1", "main", LoreBranchLocation.LOCAL);
    dispatchBranchEntry(store, "b2", "feat", LoreBranchLocation.REMOTE);
    dispatchBranchListComplete(store);

    const keys = [
      "repository.branches",
      "repository.branchesWithAuthors",
      "repository.branchCount",
      "repository.branchNames",
    ] as const;
    const read = (key: (typeof keys)[number]) => {
      const entry = repository.data[key];
      return typeof entry === "function"
        ? entry(store.getState())
        : entry.select(store.getState());
    };
    const before = keys.map(read);
    const listBefore = store.getState().repositories.list;

    seedRepository(store, { branch: "" }, [
      { path: "src/new.ts", flagStaged: 0 },
    ]);
    const after = keys.map(read);

    expect(store.getState().repositories.list).not.toBe(listBefore);
    expect(before[0]).toBeDefined();
    keys.forEach((key, i) => expect(after[i], key).toBe(before[i]));
  });

  it("currentRevision returns the synced revision hash", () => {
    const store = makeStore();
    seedRepository(store);

    const selector = repository.data["repository.currentRevision"];
    const rev =
      typeof selector === "function"
        ? selector(store.getState())
        : selector.select(store.getState());
    expect(rev).toBe("abc123");
  });

  describe("currentUser", () => {
    const ALICE = { id: "user-alice", name: "Alice" };
    const BOB = { id: "user-bob", name: "Bob" };

    const load = (
      store: Store,
      path: string,
      currentUser?: { id: string; name: string }
    ) =>
      store.dispatch(
        loreLoadRepository.fulfilled(
          {
            id: `id-${path}`,
            repositoryPath: path,
            repositoryName: path,
            orgName: null,
            serverUrl: null,
            statusRevision: { branch: "", revision: "abc123" },
            statusFiles: [],
            ignoredPaths: [],
            outOfViewPaths: [],
            currentUser,
          } as unknown as Parameters<typeof loreLoadRepository.fulfilled>[0],
          "req-1",
          { path } as Parameters<typeof loreLoadRepository.fulfilled>[2]
        )
      );

    // The data plane re-emits only when the selected reference changes.
    const read = (store: Store) => {
      const entry = repository.data["repository.currentUser"];
      return typeof entry === "function"
        ? entry(store.getState())
        : entry.select(store.getState());
    };

    it("is null with no repository loaded", () => {
      expect(read(makeStore())).toBeNull();
    });

    it("is null while the active repository's user is unknown", () => {
      const store = makeStore();
      load(store, REPO_PATH);

      expect(read(store)).toBeNull();
    });

    it("returns the active repository's user", () => {
      const store = makeStore();
      load(store, REPO_PATH, ALICE);

      expect(read(store)).toEqual(ALICE);
    });

    it("keeps its reference across a reload that resolves the same user", () => {
      const store = makeStore();
      load(store, REPO_PATH, ALICE);
      const before = read(store);

      load(store, REPO_PATH, { ...ALICE });

      expect(read(store)).toBe(before);
    });

    it("changes when a reload resolves a different user", () => {
      const store = makeStore();
      load(store, REPO_PATH, ALICE);

      load(store, REPO_PATH, BOB);

      expect(read(store)).toEqual(BOB);
    });

    it("follows a switch to another repository, including one with no user", () => {
      const store = makeStore();
      load(store, REPO_PATH, ALICE);
      load(store, "/tmp/repo-2", BOB);
      expect(read(store)).toEqual(BOB);

      load(store, "/tmp/repo-3");
      expect(read(store)).toBeNull();

      load(store, REPO_PATH);
      expect(read(store)).toEqual(ALICE);
    });

    // Restored from disk, so the shape can't be assumed.
    it.each([
      ["a numeric id", { id: 42, name: "Alice" }],
      ["a missing name", { id: "user-alice" }],
      ["a non-string name", { id: "user-alice", name: { first: "Alice" } }],
      ["a bare string", "user-alice"],
    ])("withholds a stored user with %s", (_label, stored) => {
      const store = makeStore();
      load(store, REPO_PATH, stored as unknown as { id: string; name: string });

      expect(read(store)).toBeNull();
    });
  });

  it("personalBranchIds lists live personal branches and personal tombstones", () => {
    const store = makeStore(undefined, {
      [REPO_ID]: {
        p2: { id: "p2", name: "gone", category: "personal" },
        s2: { id: "s2", name: "old", category: "shared" },
      },
    });
    seedRepository(store);
    store.dispatch(
      loreBranchListEntries({
        events: [
          {
            data: {
              id: "p1",
              name: "mine",
              location: LoreBranchLocation.LOCAL,
              category: "personal",
            } as unknown as LoreBranchListEntryEventData,
          },
          {
            data: {
              id: "s1",
              name: "shared",
              location: LoreBranchLocation.LOCAL,
              category: "shared",
            } as unknown as LoreBranchListEntryEventData,
          },
        ],
        metadata: { repositoryId: REPO_ID },
      } as unknown as Parameters<typeof loreBranchListEntries>[0])
    );
    const entry = repository.data["repository.personalBranchIds"];
    const ids =
      typeof entry === "function"
        ? entry(store.getState())
        : entry.select(store.getState());
    expect([...(ids ?? [])].sort()).toEqual(["p1", "p2"]);
  });

  it("personalBranchIds publishes live ids before the tombstone fetch lands", () => {
    const store = makeStore();
    seedRepository(store);
    const entry = repository.data["repository.personalBranchIds"];
    const ids =
      typeof entry === "function"
        ? entry(store.getState())
        : entry.select(store.getState());
    expect(ids).toEqual([]);
    const ready = repository.data["repository.personalBranchIdsReady"];
    const value =
      typeof ready === "function"
        ? ready(store.getState())
        : ready.select(store.getState());
    expect(value).toBe(false);
  });

  it("archivedBranches returns empty when no archived branches exist", () => {
    const store = makeStore();
    seedRepository(store);

    const entry = repository.data["repository.archivedBranches"];
    const branches =
      typeof entry === "function"
        ? entry(store.getState())
        : entry.select(store.getState());
    expect(branches).toEqual([]);
  });

  it("revisions (parameterized) returns SDK Revision[] for a branch", () => {
    const store = makeStore();
    seedRepository(store);
    dispatchBranchEntry(store, "b1", "main", LoreBranchLocation.LOCAL);
    dispatchRevisionEntry(store, "b1", "rev-1", "first commit", 1);

    const entry = repository.data["repository.revisions"];
    // Parameterized: must be object-form with select(state, args)
    expect(typeof entry).toBe("object");
    expect("select" in entry).toBe(true);

    const revisions = (
      entry as {
        select: (state: unknown, args: { branchId: string }) => unknown;
      }
    ).select(store.getState(), { branchId: "b1" });
    expect(Array.isArray(revisions)).toBe(true);
    expect((revisions as Array<{ revision: string }>).length).toBe(1);
    expect((revisions as Array<{ revision: string }>)[0].revision).toBe(
      "rev-1"
    );
  });

  it("revisions selector returns the same reference when revisions have not changed", () => {
    const store = makeStore();
    seedRepository(store);
    dispatchBranchEntry(store, "b1", "main", LoreBranchLocation.LOCAL);
    dispatchRevisionEntry(store, "b1", "rev-1", "first commit", 1);

    const select = (
      repository.data["repository.revisions"] as {
        select: (
          state: ReturnType<typeof store.getState>,
          args: { branchId: string }
        ) => unknown[];
      }
    ).select;

    const first = select(store.getState(), { branchId: "b1" });
    const second = select(store.getState(), { branchId: "b1" });
    expect(first).toBe(second);

    // Unrelated dispatch must not break referential stability.
    store.dispatch(
      loreUserInfoEntry({
        commandId: "cmd-unrelated",
        event: { data: { id: "user-99", name: "Unrelated" } },
        metadata: { repositoryId: REPO_ID },
      } as Parameters<typeof loreUserInfoEntry>[0])
    );
    const third = select(store.getState(), { branchId: "b1" });
    expect(third).toBe(first);
  });

  it("revisions selector returns a new reference when revisions change", () => {
    const store = makeStore();
    seedRepository(store);
    dispatchBranchEntry(store, "b1", "main", LoreBranchLocation.LOCAL);
    dispatchRevisionEntry(store, "b1", "rev-1", "first commit", 1);

    const select = (
      repository.data["repository.revisions"] as {
        select: (
          state: ReturnType<typeof store.getState>,
          args: { branchId: string }
        ) => unknown[];
      }
    ).select;

    const before = select(store.getState(), { branchId: "b1" });
    expect(before).toHaveLength(1);

    dispatchRevisionEntry(store, "b1", "rev-2", "second commit", 2);
    const after = select(store.getState(), { branchId: "b1" });
    expect(after).toHaveLength(2);
    expect(after).not.toBe(before);
  });

  it("revisions selector does not evict cache across different branchIds", () => {
    const store = makeStore();
    seedRepository(store);
    dispatchBranchEntry(store, "b1", "main", LoreBranchLocation.LOCAL);
    dispatchBranchEntry(store, "b2", "feat", LoreBranchLocation.LOCAL);
    dispatchRevisionEntry(store, "b1", "rev-1", "commit on main", 1);
    dispatchRevisionEntry(store, "b2", "rev-2", "commit on feat", 1);

    const select = (
      repository.data["repository.revisions"] as {
        select: (
          state: ReturnType<typeof store.getState>,
          args: { branchId: string }
        ) => unknown[];
      }
    ).select;

    const b1First = select(store.getState(), { branchId: "b1" });
    const b2First = select(store.getState(), { branchId: "b2" });

    // Querying b2 must not evict b1's cached result.
    const b1Second = select(store.getState(), { branchId: "b1" });
    expect(b1Second).toBe(b1First);

    // And vice versa.
    const b2Second = select(store.getState(), { branchId: "b2" });
    expect(b2Second).toBe(b2First);
  });
});

// ---------------------------------------------------------------------------
// Ensure hooks
// ---------------------------------------------------------------------------

describe("repository domain — ensure hooks", () => {
  it("branches ensure lists both locations throttled", () => {
    const store = makeStore();
    seedRepository(store);
    const host = makeHost(store);

    const entry = repository.data["repository.branches"];
    if (typeof entry !== "function" && entry.ensure) {
      entry.ensure(host);
    }
    for (const location of ["local", "remote"]) {
      expect(branchListSpy).toHaveBeenCalledWith(
        expect.objectContaining({
          path: REPO_PATH,
          repositoryId: REPO_ID,
          location,
          force: false,
        })
      );
    }
  });

  it("branchesWithAuthors ensure dispatches loreBranchList", () => {
    const store = makeStore();
    seedRepository(store);
    const host = makeHost(store);

    const entry = repository.data["repository.branchesWithAuthors"];
    if (typeof entry !== "function" && entry.ensure) {
      entry.ensure(host);
    }
    expect(branchListSpy).toHaveBeenCalledWith(
      expect.objectContaining({
        path: REPO_PATH,
        repositoryId: REPO_ID,
      })
    );
  });

  it("revisions ensure dispatches loreRevisionHistory for the requested branch, not the selected one", () => {
    const store = makeStore();
    seedRepository(store);
    // Seed two branches so there is a selected branch AND a different one.
    dispatchBranchEntry(store, "b1", "main", LoreBranchLocation.LOCAL);
    dispatchBranchEntry(store, "b2", "feat", LoreBranchLocation.LOCAL);
    const host = makeHost(store);

    const selectedBranchId = store.getState().branches.selectedBranchId;
    // Pick the branch that is NOT selected.
    const otherBranchId = selectedBranchId === "b1" ? "b2" : "b1";

    const entry = repository.data["repository.revisions"];
    expect(typeof entry).toBe("object");
    expect("ensure" in entry).toBe(true);
    (entry as { ensure: (host: unknown, args?: unknown) => void }).ensure(
      host,
      { branchId: otherBranchId }
    );

    expect(revisionHistorySpy).toHaveBeenCalledTimes(1);
    expect(revisionHistorySpy).toHaveBeenCalledWith(
      expect.objectContaining({
        path: REPO_PATH,
        repositoryId: REPO_ID,
        branch: otherBranchId,
        branchKey: otherBranchId,
        onlyBranch: true,
        surface: "branchExplorer",
      })
    );
  });

  it("revisions ensure dispatches nothing when branchId is empty", () => {
    const store = makeStore();
    seedRepository(store);
    dispatchBranchEntry(store, "b1", "main", LoreBranchLocation.LOCAL);
    const host = makeHost(store);

    const entry = repository.data["repository.revisions"];
    (entry as { ensure: (host: unknown, args?: unknown) => void }).ensure(
      host,
      { branchId: "" }
    );

    expect(revisionHistorySpy).not.toHaveBeenCalled();
  });

  it("revisions ensure dispatches nothing when args are omitted", () => {
    const store = makeStore();
    seedRepository(store);
    dispatchBranchEntry(store, "b1", "main", LoreBranchLocation.LOCAL);
    const host = makeHost(store);

    const entry = repository.data["repository.revisions"];
    (entry as { ensure: (host: unknown, args?: unknown) => void }).ensure(host);

    expect(revisionHistorySpy).not.toHaveBeenCalled();
  });
});

// ---------------------------------------------------------------------------
// Commands — mutations
// ---------------------------------------------------------------------------

describe("repository domain — mutation commands", () => {
  it("repository.switch dispatches loreBranchSwitch with mapped args", async () => {
    const store = makeStore();
    seedRepository(store);
    const host = makeHost(store);
    const cmd = repository.commands["repository.switch"];
    const impl = typeof cmd === "function" ? cmd : cmd.run;
    await impl(host, { branch: "feat" }, makeCtx());
    expect(branchSwitchSpy).toHaveBeenCalledWith(
      expect.objectContaining({ branch: "feat" })
    );
  });

  // Plugin pages swallow the rejection, so the toast and failure banner the
  // progress middlewares raise are the only feedback a switch gets.
  it("repository.switch dispatches with progress so failures surface", async () => {
    const store = makeStore();
    seedRepository(store);
    const host = makeHost(store);
    const cmd = repository.commands["repository.switch"];
    const impl = typeof cmd === "function" ? cmd : cmd.run;
    await impl(host, { branch: "feat" }, makeCtx());
    expect(branchSwitchSpy).toHaveBeenCalledWith({
      repositoryPath: REPO_PATH,
      repositoryId: REPO_ID,
      branch: "feat",
      showProgress: true,
      operation: expect.any(String),
    });
  });

  it("repository.create dispatches loreBranchCreate with mapped args", async () => {
    const store = makeStore();
    seedRepository(store);
    const host = makeHost(store);
    const cmd = repository.commands["repository.create"];
    const impl = typeof cmd === "function" ? cmd : cmd.run;
    await impl(host, { branch: "new-branch", baseBranch: "main" }, makeCtx());
    expect(branchCreateSpy).toHaveBeenCalledWith(
      expect.objectContaining({
        repositoryId: REPO_ID,
        repositoryPath: REPO_PATH,
        branch: "new-branch",
        baseBranch: "main",
      })
    );
  });

  it("repository.create replaces the raw local-modifications error", async () => {
    branchCreateUnwrap = () =>
      Promise.reject({
        name: "Error",
        message:
          "Local modifications prevent synchronization at lore-revision/src/fs/realize.rs:1016:47 - Failed to synchronize state during branch switch",
      });
    const store = makeStore();
    seedRepository(store);
    const host = makeHost(store);
    const cmd = repository.commands["repository.create"];
    const impl = typeof cmd === "function" ? cmd : cmd.run;
    await expect(
      impl(host, { branch: "new-branch", baseBranch: "race-test" }, makeCtx())
    ).rejects.toThrow(
      "You have local changes that conflict with the selected parent branch. Commit or discard your changes, then try again."
    );
  });

  it("repository.create passes other create errors through", async () => {
    branchCreateUnwrap = () =>
      Promise.reject({ name: "Error", message: "Branch already exists" });
    const store = makeStore();
    seedRepository(store);
    const host = makeHost(store);
    const cmd = repository.commands["repository.create"];
    const impl = typeof cmd === "function" ? cmd : cmd.run;
    await expect(
      impl(host, { branch: "new-branch" }, makeCtx())
    ).rejects.toThrow("Branch already exists");
  });

  it("repository.create accepts interior slashes in the branch name", async () => {
    const store = makeStore();
    seedRepository(store);
    const host = makeHost(store);
    const cmd = repository.commands["repository.create"];
    const impl = typeof cmd === "function" ? cmd : cmd.run;
    await impl(host, { branch: "feature/foo" }, makeCtx());
    expect(branchCreateSpy).toHaveBeenCalledWith(
      expect.objectContaining({ branch: "feature/foo" })
    );
  });

  it.each(["/foo", "foo/", "foo//bar", "branch😀", "bad name"])(
    "repository.create rejects invalid name %j without creating",
    async (branch) => {
      const store = makeStore();
      seedRepository(store);
      const host = makeHost(store);
      const cmd = repository.commands["repository.create"];
      const impl = typeof cmd === "function" ? cmd : cmd.run;
      await expect(impl(host, { branch }, makeCtx())).rejects.toThrow(
        /^Branch name can't/
      );
      expect(branchCreateSpy).not.toHaveBeenCalled();
    }
  );

  it("repository.archive dispatches confirmAndArchiveBranch", async () => {
    const store = makeStore();
    seedRepository(store);
    const host = makeHost(store);
    const cmd = repository.commands["repository.archive"];
    const impl = typeof cmd === "function" ? cmd : cmd.run;
    await impl(host, { branchName: "old-branch" }, makeCtx());
    expect(archiveSpy).toHaveBeenCalledWith(
      expect.objectContaining({ branchName: "old-branch" })
    );
  });

  it("repository.restore dispatches loreBranchRestore with progress", async () => {
    const store = makeStore();
    seedRepository(store);
    const host = makeHost(store);
    const cmd = repository.commands["repository.restore"];
    const impl = typeof cmd === "function" ? cmd : cmd.run;
    await impl(host, { branchId: "b1" }, makeCtx());
    expect(restoreSpy).toHaveBeenCalledWith({
      repositoryId: REPO_ID,
      repositoryPath: REPO_PATH,
      branchId: "b1",
      showProgress: true,
    });
  });

  it("repository.restore rejects without a loaded repository", async () => {
    const host = makeHost(makeStore());
    const cmd = repository.commands["repository.restore"];
    const impl = typeof cmd === "function" ? cmd : cmd.run;
    await expect(impl(host, { branchId: "b1" }, makeCtx())).rejects.toThrow(
      "no repository loaded"
    );
    expect(restoreSpy).not.toHaveBeenCalled();
  });

  it("repository.merge dispatches confirmAndMergeBranch", async () => {
    const store = makeStore();
    seedRepository(store);
    const host = makeHost(store);
    const cmd = repository.commands["repository.merge"];
    const impl = typeof cmd === "function" ? cmd : cmd.run;
    await impl(host, { branchName: "feature-x" }, makeCtx());
    expect(mergeSpy).toHaveBeenCalledWith(
      expect.objectContaining({ branchName: "feature-x" })
    );
  });

  it("repository.syncToRevision dispatches confirmAndSyncToRevision", async () => {
    const store = makeStore();
    seedRepository(store);
    const host = makeHost(store);
    const cmd = repository.commands["repository.syncToRevision"];
    const impl = typeof cmd === "function" ? cmd : cmd.run;
    await impl(
      host,
      { revision: "rev-abc", revisionNumber: 42, title: "fix bug" },
      makeCtx()
    );
    expect(syncToRevisionSpy).toHaveBeenCalledWith(
      expect.objectContaining({
        revision: "rev-abc",
        revisionNumber: 42,
        title: "fix bug",
      })
    );
  });

  it("setRemoteBranchesEnabled flips the Remote filter", async () => {
    const store = makeStore();
    seedRepository(store);
    const host = makeHost(store);
    const cmd = repository.commands["repository.setRemoteBranchesEnabled"];
    const impl = typeof cmd === "function" ? cmd : cmd.run;
    await impl(host, { enabled: false }, makeCtx());
    expect(store.getState().global.branchFilter.remote).toBe(false);
    await impl(host, { enabled: true }, makeCtx());
    expect(store.getState().global.branchFilter.remote).toBe(true);
  });

  it("setRemoteBranchesEnabled throws with no repository", async () => {
    const store = makeStore();
    const host = makeHost(store);
    const cmd = repository.commands["repository.setRemoteBranchesEnabled"];
    const impl = typeof cmd === "function" ? cmd : cmd.run;
    await expect(impl(host, { enabled: false }, makeCtx())).rejects.toThrow(
      "no repository loaded"
    );
    expect(store.getState().global.branchFilter.remote).toBe(true);
  });

  it("setRemoteBranchesEnabled refuses a repository with no server", async () => {
    const store = makeStore();
    seedLocalOnlyRepository(store);
    const host = makeHost(store);
    const cmd = repository.commands["repository.setRemoteBranchesEnabled"];
    const impl = typeof cmd === "function" ? cmd : cmd.run;
    const before = store.getState().global.branchFilter;
    await expect(impl(host, { enabled: true }, makeCtx())).rejects.toThrow(
      "repository has no server"
    );
    expect(store.getState().global.branchFilter).toEqual(before);
  });

  it("setRemoteBranchScope saves the shared remote scope", async () => {
    const store = makeStore();
    seedRepository(store);
    const host = makeHost(store);
    const cmd = repository.commands["repository.setRemoteBranchScope"];
    const impl = typeof cmd === "function" ? cmd : cmd.run;
    await impl(host, { scope: "all" }, makeCtx());
    expect(store.getState().global.branchFilter.remoteScope).toBe("all");
    await impl(host, { scope: "mine" }, makeCtx());
    expect(store.getState().global.branchFilter.remoteScope).toBe("mine");
  });

  it("setRemoteBranchScope dispatches nothing when the scope is already saved", async () => {
    const store = makeStore();
    seedRepository(store);
    const host = makeHost(store);
    const cmd = repository.commands["repository.setRemoteBranchScope"];
    const impl = typeof cmd === "function" ? cmd : cmd.run;
    await impl(host, { scope: "mine" }, makeCtx());
    const dispatchSpy = vi.spyOn(host, "dispatch");
    await impl(host, { scope: "mine" }, makeCtx());
    expect(dispatchSpy).not.toHaveBeenCalled();
  });

  it("setRemoteBranchScope rejects any scope but mine or all", async () => {
    const store = makeStore();
    seedRepository(store);
    const host = makeHost(store);
    const cmd = repository.commands["repository.setRemoteBranchScope"];
    const impl = typeof cmd === "function" ? cmd : cmd.run;
    const before = store.getState().global.branchFilter;
    for (const scope of ["everyone", "", null, undefined, 1]) {
      await expect(
        impl(host, { scope } as unknown as { scope: "mine" }, makeCtx())
      ).rejects.toThrow('scope must be "mine" or "all"');
    }
    await expect(
      impl(host, undefined as unknown as { scope: "mine" }, makeCtx())
    ).rejects.toThrow('scope must be "mine" or "all"');
    expect(store.getState().global.branchFilter).toEqual(before);
  });

  it("setRemoteBranchScope throws with no repository", async () => {
    const store = makeStore();
    const host = makeHost(store);
    const cmd = repository.commands["repository.setRemoteBranchScope"];
    const impl = typeof cmd === "function" ? cmd : cmd.run;
    await expect(impl(host, { scope: "all" }, makeCtx())).rejects.toThrow(
      "no repository loaded"
    );
  });

  it("setRemoteBranchScope refuses a repository with no server", async () => {
    const store = makeStore();
    seedLocalOnlyRepository(store);
    const host = makeHost(store);
    const cmd = repository.commands["repository.setRemoteBranchScope"];
    const impl = typeof cmd === "function" ? cmd : cmd.run;
    const before = store.getState().global.branchFilter;
    await expect(impl(host, { scope: "all" }, makeCtx())).rejects.toThrow(
      "repository has no server"
    );
    expect(store.getState().global.branchFilter).toEqual(before);
  });

  it("refreshBranches forces both", async () => {
    const store = makeStore();
    seedRepository(store);
    const host = makeHost(store);
    const cmd = repository.commands["repository.refreshBranches"];
    const impl = typeof cmd === "function" ? cmd : cmd.run;
    await impl(host, {} as Record<string, never>, makeCtx());
    expect(branchListSpy).toHaveBeenCalledWith(
      expect.objectContaining({
        path: REPO_PATH,
        repositoryId: REPO_ID,
        location: "local",
        force: true,
      })
    );
    expect(branchListSpy).toHaveBeenCalledWith(
      expect.objectContaining({
        path: REPO_PATH,
        repositoryId: REPO_ID,
        location: "remote",
        force: true,
      })
    );
  });
});

// ---------------------------------------------------------------------------
// Commands — syncToRevision resolution
// ---------------------------------------------------------------------------

describe("repository domain — syncToRevision resolution", () => {
  it("resolves revisionNumber and title from state when omitted", async () => {
    const store = makeStore();
    seedRepository(store);
    dispatchBranchEntry(store, "b1", "main", LoreBranchLocation.LOCAL);
    dispatchRevisionEntry(store, "b1", "rev-abc", "resolved title", 7);

    const host = makeHost(store);
    const cmd = repository.commands["repository.syncToRevision"];
    const impl = typeof cmd === "function" ? cmd : cmd.run;
    await impl(host, { revision: "rev-abc" }, makeCtx());

    expect(syncToRevisionSpy).toHaveBeenCalledWith(
      expect.objectContaining({
        revision: "rev-abc",
        revisionNumber: 7,
        title: "resolved title",
        branchId: "b1",
      })
    );
  });

  it("explicit caller-provided values win over resolution", async () => {
    const store = makeStore();
    seedRepository(store);
    dispatchBranchEntry(store, "b1", "main", LoreBranchLocation.LOCAL);
    dispatchRevisionEntry(store, "b1", "rev-abc", "resolved title", 7);

    const host = makeHost(store);
    const cmd = repository.commands["repository.syncToRevision"];
    const impl = typeof cmd === "function" ? cmd : cmd.run;
    await impl(
      host,
      { revision: "rev-abc", revisionNumber: 42, title: "explicit title" },
      makeCtx()
    );

    expect(syncToRevisionSpy).toHaveBeenCalledWith(
      expect.objectContaining({
        revision: "rev-abc",
        revisionNumber: 42,
        title: "explicit title",
      })
    );
  });

  it("rejects when revision hash is not found in loaded state", async () => {
    const store = makeStore();
    seedRepository(store);
    dispatchBranchEntry(store, "b1", "main", LoreBranchLocation.LOCAL);

    const host = makeHost(store);
    const cmd = repository.commands["repository.syncToRevision"];
    const impl = typeof cmd === "function" ? cmd : cmd.run;

    await expect(
      impl(host, { revision: "unknown-hash" }, makeCtx())
    ).rejects.toThrow("revision unknown-hash not found in loaded state");
  });
});

// ---------------------------------------------------------------------------
// Commands — streaming revisions
// ---------------------------------------------------------------------------

describe("repository domain — streaming repository.fetchRevisions command", () => {
  it("yields a settled later branch before a slower earlier branch", async () => {
    const { loreRevisionHistory } =
      await import("../../state/actions/loreRevisionHistory");
    let resolveSlow: (() => void) | undefined;
    vi.mocked(loreRevisionHistory).mockImplementationOnce(((args: unknown) => {
      revisionHistorySpy(args);
      // Held open via .unwrap() — that is what the batcher awaits.
      const held = new Promise<void>((resolve) => {
        resolveSlow = resolve;
      });
      return () => Object.assign(Promise.resolve(), { unwrap: () => held });
    }) as never);

    const store = makeStore();
    seedRepository(store);
    const host = makeHost(store);
    const cmd = repository.commands["repository.fetchRevisions"];
    const impl = typeof cmd === "function" ? cmd : cmd.run;
    const iter = impl(
      host,
      { branchIds: ["b1", "b2"] },
      makeCtx()
    ) as AsyncIterableIterator<{ branchId: string }>;

    const first = iter.next();
    let firstResult: IteratorResult<{ branchId: string }> | undefined;
    void first.then((result) => {
      firstResult = result;
    });
    try {
      await vi.waitFor(() => {
        expect(firstResult?.value?.branchId).toBe("b2");
      });
    } finally {
      resolveSlow?.();
    }
    expect((await first).value.branchId).toBe("b2");
    expect((await iter.next()).value.branchId).toBe("b1");
    expect((await iter.next()).done).toBe(true);
  });

  it("yields one item per branchId with its revisions", async () => {
    const store = makeStore();
    seedRepository(store);
    dispatchBranchEntry(store, "b1", "main", LoreBranchLocation.LOCAL);
    dispatchBranchEntry(store, "b2", "feat", LoreBranchLocation.LOCAL);
    dispatchRevisionEntry(store, "b1", "rev-1", "commit 1", 1);
    dispatchRevisionEntry(store, "b2", "rev-2", "commit 2", 1);

    const host = makeHost(store);
    const cmd = repository.commands["repository.fetchRevisions"];
    const impl = typeof cmd === "function" ? cmd : cmd.run;
    const iter = impl(
      host,
      { branchIds: ["b1", "b2"] },
      makeCtx()
    ) as AsyncIterable<{
      branchId: string;
      revisions: Array<{ revision: string }>;
    }>;

    const items: Array<{
      branchId: string;
      revisions: Array<{ revision: string }>;
    }> = [];
    for await (const item of iter) {
      items.push(item);
    }

    expect(items).toHaveLength(2);
    expect(items[0]).toEqual({ branchId: "b1", revisions: expect.any(Array) });
    expect(items[1]).toEqual({ branchId: "b2", revisions: expect.any(Array) });
  });

  it("completes immediately when no repo is loaded", async () => {
    const store = makeStore();
    // No seedRepository — no repo loaded
    const host = makeHost(store);
    const cmd = repository.commands["repository.fetchRevisions"];
    const impl = typeof cmd === "function" ? cmd : cmd.run;
    const iter = impl(
      host,
      { branchIds: ["b1"] },
      makeCtx()
    ) as AsyncIterable<unknown>;

    const items: unknown[] = [];
    for await (const item of iter) {
      items.push(item);
    }
    expect(items).toHaveLength(0);
  });

  it("respects ctx.signal abort", async () => {
    const store = makeStore();
    seedRepository(store);
    dispatchBranchEntry(store, "b1", "main", LoreBranchLocation.LOCAL);
    dispatchBranchEntry(store, "b2", "feat", LoreBranchLocation.LOCAL);

    const ac = new AbortController();
    const host = makeHost(store);
    const cmd = repository.commands["repository.fetchRevisions"];
    const impl = typeof cmd === "function" ? cmd : cmd.run;
    const iter = impl(
      host,
      { branchIds: ["b1", "b2"] },
      makeCtx(ac.signal)
    ) as AsyncIterable<unknown>;

    const items: unknown[] = [];
    for await (const item of iter) {
      items.push(item);
      // Abort after first item
      ac.abort();
    }
    // Should have yielded at most 1 item before abort took effect
    expect(items.length).toBeLessThanOrEqual(1);
  });

  it("dispatches loreRevisionHistory for each branchId", async () => {
    const store = makeStore();
    seedRepository(store);
    dispatchBranchEntry(store, "b1", "main", LoreBranchLocation.LOCAL);

    const host = makeHost(store);
    const cmd = repository.commands["repository.fetchRevisions"];
    const impl = typeof cmd === "function" ? cmd : cmd.run;
    const iter = impl(
      host,
      { branchIds: ["b1"], length: 10 },
      makeCtx()
    ) as AsyncIterable<unknown>;

    for await (const _ of iter) {
      // consume
    }

    expect(revisionHistorySpy).toHaveBeenCalledWith(
      expect.objectContaining({
        path: REPO_PATH,
        repositoryId: REPO_ID,
        branch: "b1",
        branchKey: "b1",
        length: 10,
        force: false,
      })
    );
    // onlyBranch omitted → not passed to thunk (thunk default applies).
    const args = revisionHistorySpy.mock.calls[0][0];
    expect(args).not.toHaveProperty("onlyBranch");
  });

  it("forwards date to the thunk", async () => {
    const store = makeStore();
    seedRepository(store);
    dispatchBranchEntry(store, "b1", "main", LoreBranchLocation.LOCAL);

    const host = makeHost(store);
    const cmd = repository.commands["repository.fetchRevisions"];
    const impl = typeof cmd === "function" ? cmd : cmd.run;
    const iter = impl(
      host,
      { branchIds: ["b1"], date: 1700000000000 },
      makeCtx()
    ) as AsyncIterable<unknown>;

    for await (const _ of iter) {
      // consume
    }

    expect(revisionHistorySpy).toHaveBeenCalledWith(
      expect.objectContaining({
        date: 1700000000000,
      })
    );
  });

  it("forwards revision as the walk anchor", async () => {
    const store = makeStore();
    seedRepository(store);
    dispatchBranchEntry(store, "b1", "main", LoreBranchLocation.LOCAL);

    const host = makeHost(store);
    const cmd = repository.commands["repository.fetchRevisions"];
    const impl = typeof cmd === "function" ? cmd : cmd.run;
    const iter = impl(
      host,
      { branchIds: ["b1"], revision: "cursor-hash" },
      makeCtx()
    ) as AsyncIterable<unknown>;

    for await (const _ of iter) {
      // consume
    }

    expect(revisionHistorySpy).toHaveBeenCalledWith(
      expect.objectContaining({
        fromRevision: "cursor-hash",
        force: true,
      })
    );
  });

  it("forwards every arg to the thunk together", async () => {
    const store = makeStore();
    seedRepository(store);
    dispatchBranchEntry(store, "b1", "main", LoreBranchLocation.LOCAL);

    const host = makeHost(store);
    const cmd = repository.commands["repository.fetchRevisions"];
    const impl = typeof cmd === "function" ? cmd : cmd.run;
    const iter = impl(
      host,
      {
        branchIds: ["b1"],
        date: 1700000000000,
        revision: "cursor-hash",
        length: 7,
        onlyBranch: true,
      },
      makeCtx()
    ) as AsyncIterable<unknown>;

    for await (const _ of iter) {
      // consume
    }

    expect(revisionHistorySpy).toHaveBeenCalledWith(
      expect.objectContaining({
        date: 1700000000000,
        fromRevision: "cursor-hash",
        length: 7,
        onlyBranch: true,
        force: true,
      })
    );
  });
});

// ---------------------------------------------------------------------------
// Data — repository.current
// ---------------------------------------------------------------------------

describe("repository domain — repository.current data key", () => {
  it("returns { path, name } when a repository is loaded", () => {
    const store = makeStore();
    seedRepository(store);

    const selector = repository.data["repository.current"];
    const value =
      typeof selector === "function"
        ? selector(store.getState())
        : selector.select(store.getState());
    expect(value).toEqual({
      path: REPO_PATH,
      name: "repo-1",
      localOnly: false,
    });
  });

  it("reports localOnly for a repository with no server", () => {
    const store = makeStore();
    seedLocalOnlyRepository(store);

    const selector = repository.data["repository.current"];
    const value =
      typeof selector === "function"
        ? selector(store.getState())
        : selector.select(store.getState());
    expect(value).toEqual({
      path: REPO_PATH,
      name: "repo-1",
      localOnly: true,
    });
  });

  it("returns null when no repository is loaded", () => {
    const store = makeStore();

    const selector = repository.data["repository.current"];
    const value =
      typeof selector === "function"
        ? selector(store.getState())
        : selector.select(store.getState());
    expect(value).toBeNull();
  });

  it("changes reactively when a repository is loaded", () => {
    const store = makeStore();

    const selector = repository.data["repository.current"];
    const select = typeof selector === "function" ? selector : selector.select;

    expect(select(store.getState())).toBeNull();

    seedRepository(store);

    const after = select(store.getState());
    expect(after).toEqual({
      path: REPO_PATH,
      name: "repo-1",
      localOnly: false,
    });
  });
});

// ---------------------------------------------------------------------------
// Commands — streaming repository.revisionHistory
// ---------------------------------------------------------------------------

describe("repository domain — streaming repository.revisionHistory command", () => {
  it("yields Revision entries assembled from onEvent", async () => {
    const { awaitLoreInvoke } = await import("../../utils/awaitLoreInvoke");
    const mockedInvoke = vi.mocked(awaitLoreInvoke);

    mockedInvoke.mockImplementationOnce(async (opts) => {
      const onEvent = opts.onEvent!;
      // Simulate REVISION_HISTORY_ENTRY + METADATA + COMPLETE
      onEvent({
        tag: LoreEventTag.REVISION_HISTORY_ENTRY,
        data: { revision: "rev-aaa", revisionNumber: 1, parent: ["", ""] },
      } as never);
      onEvent({
        tag: LoreEventTag.METADATA,
        data: { key: "branch", value: { data: "main" } },
      } as never);
      onEvent({
        tag: LoreEventTag.REVISION_HISTORY_ENTRY,
        data: { revision: "rev-bbb", revisionNumber: 2, parent: ["", ""] },
      } as never);
      onEvent({
        tag: LoreEventTag.METADATA,
        data: { key: "branch", value: { data: "main" } },
      } as never);
      onEvent({
        tag: LoreEventTag.COMPLETE,
        data: { status: 0 },
      } as never);
      return { status: 0 };
    });

    const store = makeStore();
    seedRepository(store);
    const host = makeHost(store);
    const cmd = repository.commands["repository.revisionHistory"];
    const impl = typeof cmd === "function" ? cmd : cmd.run;
    const iter = impl(
      host,
      { revision: "rev-aaa" },
      makeCtx()
    ) as AsyncIterable<{ revision: string }>;

    const items: Array<{ revision: string }> = [];
    for await (const item of iter) {
      items.push(item);
    }

    expect(items).toHaveLength(2);
    expect(items[0].revision).toBe("rev-aaa");
    expect(items[1].revision).toBe("rev-bbb");
  });

  it("fails the stream when main refuses the walk for an unloaded repository", async () => {
    const { awaitLoreInvoke } = await import("../../utils/awaitLoreInvoke");
    vi.mocked(awaitLoreInvoke).mockRejectedValueOnce(
      new Error("revisionHistory: no repository is loaded")
    );

    const store = makeStore();
    seedRepository(store);
    const host: RendererCommandHost = {
      dispatch: store.dispatch as RendererCommandHost["dispatch"],
      getState: store.getState as RendererCommandHost["getState"],
    };
    const cmd = repository.commands["repository.revisionHistory"];
    const impl = typeof cmd === "function" ? cmd : cmd.run;
    const iter = impl(
      host,
      { revision: "rev-aaa" },
      makeCtx()
    ) as AsyncIterable<unknown>;

    await expect(
      (async () => {
        for await (const _ of iter) {
          // drain
        }
      })()
    ).rejects.toThrow("no repository is loaded");
  });

  it("yields nothing and starts no walk while the read scope is closed", async () => {
    const { awaitLoreInvoke } = await import("../../utils/awaitLoreInvoke");
    const mockedInvoke = vi.mocked(awaitLoreInvoke);
    mockedInvoke.mockClear();

    closeReadScope("branchExplorer");
    const store = makeStore();
    seedRepository(store);
    const host: RendererCommandHost = {
      dispatch: store.dispatch as RendererCommandHost["dispatch"],
      getState: store.getState as RendererCommandHost["getState"],
    };
    const cmd = repository.commands["repository.revisionHistory"];
    const impl = typeof cmd === "function" ? cmd : cmd.run;
    const iter = impl(
      host,
      { revision: "rev-aaa" },
      makeCtx()
    ) as AsyncIterable<unknown>;

    const items: unknown[] = [];
    for await (const item of iter) {
      items.push(item);
    }

    expect(items).toHaveLength(0);
    expect(mockedInvoke).not.toHaveBeenCalled();
  });

  // The walk bypasses loreQueue, so nav-away sweeps are the only thing that
  // can stop it — it must register as a cancellable branchExplorer read.
  it("registers a cancellable read: a surface sweep aborts the walk", async () => {
    const { awaitLoreInvoke } = await import("../../utils/awaitLoreInvoke");
    const { cancelReads } = await import("../../utils/loreReadCancellation");
    const mockedInvoke = vi.mocked(awaitLoreInvoke);
    mockedInvoke.mockClear();

    // Hang until aborted, like a long walk the SDK is still grinding on.
    let capturedSignal: AbortSignal | undefined;
    mockedInvoke.mockImplementationOnce(
      (opts) =>
        new Promise((_resolve, reject) => {
          capturedSignal = opts.signal;
          opts.signal?.addEventListener("abort", () =>
            reject(Object.assign(new Error("Aborted"), { name: "AbortError" }))
          );
        })
    );

    const store = makeStore();
    seedRepository(store);
    const host: RendererCommandHost = {
      dispatch: store.dispatch as RendererCommandHost["dispatch"],
      getState: (() => ({
        ...store.getState(),
        router: {
          location: {
            pathname: "/repository/repo-1/page/%40lore%2Fbranch-explorer/main",
          },
        },
      })) as RendererCommandHost["getState"],
    };
    const cmd = repository.commands["repository.revisionHistory"];
    const impl = typeof cmd === "function" ? cmd : cmd.run;
    const iter = impl(
      host,
      { revision: "rev-aaa" },
      makeCtx()
    ) as AsyncIterable<unknown>;

    const items: unknown[] = [];
    const consume = (async () => {
      for await (const item of iter) items.push(item);
    })();

    // Let the generator start the invoke, then sweep like nav-away does.
    await new Promise((r) => setTimeout(r, 0));
    expect(capturedSignal).toBeDefined();
    cancelReads("revisionHistory", (read) => read.surface === "branchExplorer");

    await consume;
    expect(capturedSignal!.aborted).toBe(true);
    expect(items).toHaveLength(0);

    // Settled walks must unregister: a later sweep reaches nothing.
    expect(() =>
      cancelReads(
        "revisionHistory",
        (read) => read.surface === "branchExplorer"
      )
    ).not.toThrow();
  });

  it("walks normally while on a plugin page", async () => {
    const { awaitLoreInvoke } = await import("../../utils/awaitLoreInvoke");
    const mockedInvoke = vi.mocked(awaitLoreInvoke);
    mockedInvoke.mockClear();
    mockedInvoke.mockImplementationOnce(async (opts) => {
      opts.onEvent!({
        tag: LoreEventTag.COMPLETE,
        data: { status: 0 },
      } as never);
      return { status: 0 };
    });

    const store = makeStore();
    seedRepository(store);
    const host: RendererCommandHost = {
      dispatch: store.dispatch as RendererCommandHost["dispatch"],
      getState: (() => ({
        ...store.getState(),
        router: {
          location: {
            pathname: "/repository/repo-1/page/%40lore%2Fbranch-explorer/main",
          },
        },
      })) as RendererCommandHost["getState"],
    };
    const cmd = repository.commands["repository.revisionHistory"];
    const impl = typeof cmd === "function" ? cmd : cmd.run;
    const iter = impl(
      host,
      { revision: "rev-aaa" },
      makeCtx()
    ) as AsyncIterable<unknown>;

    for await (const item of iter) void item;

    expect(mockedInvoke).toHaveBeenCalledTimes(1);
  });

  it("completes immediately when no repo is loaded", async () => {
    const store = makeStore();
    const host = makeHost(store);
    const cmd = repository.commands["repository.revisionHistory"];
    const impl = typeof cmd === "function" ? cmd : cmd.run;
    const iter = impl(
      host,
      { revision: "rev-aaa" },
      makeCtx()
    ) as AsyncIterable<unknown>;

    const items: unknown[] = [];
    for await (const item of iter) {
      items.push(item);
    }
    expect(items).toHaveLength(0);
  });

  it("respects ctx.signal abort", async () => {
    const { awaitLoreInvoke } = await import("../../utils/awaitLoreInvoke");
    const mockedInvoke = vi.mocked(awaitLoreInvoke);

    mockedInvoke.mockImplementationOnce(async (opts) => {
      const onEvent = opts.onEvent!;
      onEvent({
        tag: LoreEventTag.REVISION_HISTORY_ENTRY,
        data: { revision: "rev-aaa", revisionNumber: 1, parent: ["", ""] },
      } as never);
      onEvent({
        tag: LoreEventTag.COMPLETE,
        data: { status: 0 },
      } as never);
      return { status: 0 };
    });

    const store = makeStore();
    seedRepository(store);
    const ac = new AbortController();
    ac.abort();
    const host = makeHost(store);
    const cmd = repository.commands["repository.revisionHistory"];
    const impl = typeof cmd === "function" ? cmd : cmd.run;
    const iter = impl(
      host,
      { revision: "rev-aaa" },
      makeCtx(ac.signal)
    ) as AsyncIterable<unknown>;

    const items: unknown[] = [];
    for await (const item of iter) {
      items.push(item);
    }
    expect(items).toHaveLength(0);
  });

  it("passes args through to awaitLoreInvoke", async () => {
    const { awaitLoreInvoke } = await import("../../utils/awaitLoreInvoke");
    const mockedInvoke = vi.mocked(awaitLoreInvoke);

    mockedInvoke.mockImplementationOnce(async () => ({ status: 0 }));

    const store = makeStore();
    seedRepository(store);
    const host = makeHost(store);
    const cmd = repository.commands["repository.revisionHistory"];
    const impl = typeof cmd === "function" ? cmd : cmd.run;
    const iter = impl(
      host,
      {
        revision: "rev-aaa",
        branch: "main",
        date: 1700000000000,
        length: 50,
        onlyBranch: true,
      },
      makeCtx()
    ) as AsyncIterable<unknown>;

    for await (const _ of iter) {
      // consume
    }

    expect(mockedInvoke).toHaveBeenCalledWith(
      expect.objectContaining({
        args: expect.objectContaining({
          loreLibCall: "revisionHistory",
          loreLibArgs: expect.objectContaining({
            revision: "rev-aaa",
            branch: "main",
            date: 1700000000000,
            length: 50,
            onlyBranch: true,
          }),
          repositoryPath: REPO_PATH,
        }),
      })
    );
  });

  it("omits length from loreLibArgs when args.length is undefined (unbounded)", async () => {
    const { awaitLoreInvoke } = await import("../../utils/awaitLoreInvoke");
    const mockedInvoke = vi.mocked(awaitLoreInvoke);

    mockedInvoke.mockImplementationOnce(async () => ({ status: 0 }));

    const store = makeStore();
    seedRepository(store);
    const host = makeHost(store);
    const cmd = repository.commands["repository.revisionHistory"];
    const impl = typeof cmd === "function" ? cmd : cmd.run;
    const iter = impl(
      host,
      { revision: "rev-aaa" },
      makeCtx()
    ) as AsyncIterable<unknown>;

    for await (const _ of iter) {
      // consume
    }

    const invokeArgs = mockedInvoke.mock.calls[0][0] as {
      args: { loreLibArgs: Record<string, unknown> };
    };
    expect(invokeArgs.args.loreLibArgs).not.toHaveProperty("length");
    expect(invokeArgs.args.loreLibArgs).toMatchObject({
      revision: "rev-aaa",
    });
  });

  it("yields entries incrementally as they arrive (not batch-after-complete)", async () => {
    const { awaitLoreInvoke } = await import("../../utils/awaitLoreInvoke");
    const mockedInvoke = vi.mocked(awaitLoreInvoke);

    // Track the order: onEvent pushes entries, the generator yields them.
    // We use a deferred promise so onEvent fires entries BEFORE the invoke
    // resolves, proving incremental delivery.
    let onEventRef: ((event: unknown) => void) | undefined;
    let resolveInvoke: ((result: { status: number }) => void) | undefined;

    mockedInvoke.mockImplementationOnce((opts) => {
      onEventRef = opts.onEvent as (event: unknown) => void;
      return new Promise((resolve) => {
        resolveInvoke = resolve;
      });
    });

    const store = makeStore();
    seedRepository(store);
    const host = makeHost(store);
    const cmd = repository.commands["repository.revisionHistory"];
    const impl = typeof cmd === "function" ? cmd : cmd.run;
    const iter = impl(
      host,
      { revision: "rev-aaa" },
      makeCtx()
    ) as AsyncIterableIterator<{ revision: string }>;

    // Kick the generator so it runs until the first await (waitForItem),
    // which triggers the awaitLoreInvoke call and captures onEventRef.
    const firstPromise = iter.next();

    // Allow the microtask that starts the invoke to run.
    await new Promise((r) => setTimeout(r, 0));
    expect(onEventRef).toBeDefined();

    // Feed first entry + its metadata, then a second entry.
    onEventRef!({
      tag: LoreEventTag.REVISION_HISTORY_ENTRY,
      data: { revision: "rev-aaa", revisionNumber: 1, parent: ["", ""] },
    });
    onEventRef!({
      tag: LoreEventTag.METADATA,
      data: { key: "branch", value: { data: "main" } },
    });
    onEventRef!({
      tag: LoreEventTag.REVISION_HISTORY_ENTRY,
      data: { revision: "rev-bbb", revisionNumber: 2, parent: ["", ""] },
    });

    // The invoke has NOT resolved yet — but the first entry (finalized by
    // the arrival of rev-bbb) should already be yieldable.
    const first = await firstPromise;
    expect(first.done).toBe(false);
    expect(first.value.revision).toBe("rev-aaa");

    // Now complete the stream.
    onEventRef!({
      tag: LoreEventTag.COMPLETE,
      data: { status: 0 },
    });
    resolveInvoke!({ status: 0 });

    const second = await iter.next();
    expect(second.done).toBe(false);
    expect(second.value.revision).toBe("rev-bbb");

    const done = await iter.next();
    expect(done.done).toBe(true);
  });

  it("mid-stream failure yields all entries received before failure, completes without throwing", async () => {
    const { awaitLoreInvoke } = await import("../../utils/awaitLoreInvoke");
    const mockedInvoke = vi.mocked(awaitLoreInvoke);
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});

    mockedInvoke.mockImplementationOnce((opts) => {
      const onEvent = opts.onEvent!;
      // Stream 3 entries, then fail (corrupt ancestor).
      onEvent({
        tag: LoreEventTag.REVISION_HISTORY_ENTRY,
        data: { revision: "rev-1", revisionNumber: 1, parent: ["", ""] },
      } as never);
      onEvent({
        tag: LoreEventTag.METADATA,
        data: { key: "branch", value: { data: "main" } },
      } as never);
      onEvent({
        tag: LoreEventTag.REVISION_HISTORY_ENTRY,
        data: { revision: "rev-2", revisionNumber: 2, parent: ["", ""] },
      } as never);
      onEvent({
        tag: LoreEventTag.METADATA,
        data: { key: "branch", value: { data: "main" } },
      } as never);
      onEvent({
        tag: LoreEventTag.REVISION_HISTORY_ENTRY,
        data: { revision: "rev-3", revisionNumber: 3, parent: ["", ""] },
      } as never);
      onEvent({
        tag: LoreEventTag.METADATA,
        data: { key: "branch", value: { data: "main" } },
      } as never);
      // COMPLETE with failure status, then reject.
      onEvent({
        tag: LoreEventTag.COMPLETE,
        data: { status: 2 },
      } as never);
      return Promise.reject(new Error("Address not found: abc123-0000"));
    });

    const store = makeStore();
    seedRepository(store);
    const host = makeHost(store);
    const cmd = repository.commands["repository.revisionHistory"];
    const impl = typeof cmd === "function" ? cmd : cmd.run;
    const iter = impl(host, { branch: "main" }, makeCtx()) as AsyncIterable<{
      revision: string;
    }>;

    // Should NOT throw — fail-soft delivers partials.
    const items: Array<{ revision: string }> = [];
    for await (const item of iter) {
      items.push(item);
    }

    expect(items).toHaveLength(3);
    expect(items[0].revision).toBe("rev-1");
    expect(items[1].revision).toBe("rev-2");
    expect(items[2].revision).toBe("rev-3");

    warnSpy.mockRestore();
  });

  it("mid-stream failure with trailing partial finalizes it before completing", async () => {
    const { awaitLoreInvoke } = await import("../../utils/awaitLoreInvoke");
    const mockedInvoke = vi.mocked(awaitLoreInvoke);
    vi.spyOn(console, "warn").mockImplementation(() => {});

    mockedInvoke.mockImplementationOnce((opts) => {
      const onEvent = opts.onEvent!;
      // Stream 2 entries; the second has no COMPLETE to finalize it.
      onEvent({
        tag: LoreEventTag.REVISION_HISTORY_ENTRY,
        data: { revision: "rev-1", revisionNumber: 1, parent: ["", ""] },
      } as never);
      onEvent({
        tag: LoreEventTag.METADATA,
        data: { key: "branch", value: { data: "main" } },
      } as never);
      onEvent({
        tag: LoreEventTag.REVISION_HISTORY_ENTRY,
        data: { revision: "rev-2", revisionNumber: 2, parent: ["", ""] },
      } as never);
      // No COMPLETE — invoke rejects abruptly.
      return Promise.reject(new Error("connection lost"));
    });

    const store = makeStore();
    seedRepository(store);
    const host = makeHost(store);
    const cmd = repository.commands["repository.revisionHistory"];
    const impl = typeof cmd === "function" ? cmd : cmd.run;
    const iter = impl(host, { branch: "main" }, makeCtx()) as AsyncIterable<{
      revision: string;
    }>;

    const items: Array<{ revision: string }> = [];
    for await (const item of iter) {
      items.push(item);
    }

    // Both entries should be delivered: rev-1 finalized by rev-2's arrival,
    // rev-2 finalized by the error handler.
    expect(items).toHaveLength(2);
    expect(items[0].revision).toBe("rev-1");
    expect(items[1].revision).toBe("rev-2");

    vi.restoreAllMocks();
  });

  it("stopAtKnown stops at the first known hash, yielding the stored entry and aborting the walk", async () => {
    const { awaitLoreInvoke } = await import("../../utils/awaitLoreInvoke");
    const mockedInvoke = vi.mocked(awaitLoreInvoke);

    let signal: AbortSignal | undefined;
    mockedInvoke.mockImplementationOnce((opts) => {
      signal = opts.signal;
      const onEvent = opts.onEvent!;
      onEvent({
        tag: LoreEventTag.REVISION_HISTORY_ENTRY,
        data: { revision: "rev-new", revisionNumber: 3, parent: ["", ""] },
      } as never);
      onEvent({
        tag: LoreEventTag.METADATA,
        data: { key: "branch", value: { data: "main" } },
      } as never);
      // Already in the store — the walk must stop here.
      onEvent({
        tag: LoreEventTag.REVISION_HISTORY_ENTRY,
        data: { revision: "rev-known", revisionNumber: 2, parent: ["", ""] },
      } as never);
      // Events the native walk emits before the cancel lands must be ignored.
      onEvent({
        tag: LoreEventTag.METADATA,
        data: { key: "branch", value: { data: "main" } },
      } as never);
      onEvent({
        tag: LoreEventTag.REVISION_HISTORY_ENTRY,
        data: { revision: "rev-older", revisionNumber: 1, parent: ["", ""] },
      } as never);
      onEvent({ tag: LoreEventTag.COMPLETE, data: { status: 0 } } as never);
      return Promise.resolve({ status: 0 });
    });

    const store = makeStore();
    seedRepository(store);
    dispatchRevisionEntry(store, "main", "rev-known", "known msg", 2);

    const host = makeHost(store);
    const cmd = repository.commands["repository.revisionHistory"];
    const impl = typeof cmd === "function" ? cmd : cmd.run;
    const iter = impl(
      host,
      { revision: "rev-new", length: 100, stopAtKnown: true },
      makeCtx()
    ) as AsyncIterable<{ revision: string }>;

    const items: Array<{ revision: string }> = [];
    for await (const item of iter) {
      items.push(item);
    }

    expect(items.map((i) => i.revision)).toEqual(["rev-new", "rev-known"]);
    expect(signal?.aborted).toBe(true);
  });

  it("stopAtKnown does not stop on the anchor hash itself", async () => {
    const { awaitLoreInvoke } = await import("../../utils/awaitLoreInvoke");
    const mockedInvoke = vi.mocked(awaitLoreInvoke);

    let signal: AbortSignal | undefined;
    mockedInvoke.mockImplementationOnce((opts) => {
      signal = opts.signal;
      const onEvent = opts.onEvent!;
      onEvent({
        tag: LoreEventTag.REVISION_HISTORY_ENTRY,
        data: { revision: "rev-anchor", revisionNumber: 2, parent: ["", ""] },
      } as never);
      onEvent({
        tag: LoreEventTag.METADATA,
        data: { key: "branch", value: { data: "main" } },
      } as never);
      onEvent({
        tag: LoreEventTag.REVISION_HISTORY_ENTRY,
        data: { revision: "rev-fresh", revisionNumber: 1, parent: ["", ""] },
      } as never);
      onEvent({
        tag: LoreEventTag.METADATA,
        data: { key: "branch", value: { data: "main" } },
      } as never);
      onEvent({ tag: LoreEventTag.COMPLETE, data: { status: 0 } } as never);
      return Promise.resolve({ status: 0 });
    });

    const store = makeStore();
    seedRepository(store);
    dispatchRevisionEntry(store, "main", "rev-anchor", "anchor msg", 2);

    const host = makeHost(store);
    const cmd = repository.commands["repository.revisionHistory"];
    const impl = typeof cmd === "function" ? cmd : cmd.run;
    // `branch` bypasses the cached-ancestry shortcut, which would otherwise
    // serve this hash-only walk from the store without invoking at all.
    const iter = impl(
      host,
      {
        revision: "rev-anchor",
        branch: "main",
        length: 100,
        stopAtKnown: true,
      },
      makeCtx()
    ) as AsyncIterable<{ revision: string }>;

    const items: Array<{ revision: string }> = [];
    for await (const item of iter) {
      items.push(item);
    }

    expect(items.map((i) => i.revision)).toEqual(["rev-anchor", "rev-fresh"]);
    expect(signal?.aborted).toBe(false);
  });

  it("without stopAtKnown a known hash mid-stream does not stop the walk", async () => {
    const { awaitLoreInvoke } = await import("../../utils/awaitLoreInvoke");
    const mockedInvoke = vi.mocked(awaitLoreInvoke);

    let signal: AbortSignal | undefined;
    mockedInvoke.mockImplementationOnce((opts) => {
      signal = opts.signal;
      const onEvent = opts.onEvent!;
      onEvent({
        tag: LoreEventTag.REVISION_HISTORY_ENTRY,
        data: { revision: "rev-new", revisionNumber: 3, parent: ["", ""] },
      } as never);
      onEvent({
        tag: LoreEventTag.METADATA,
        data: { key: "branch", value: { data: "main" } },
      } as never);
      onEvent({
        tag: LoreEventTag.REVISION_HISTORY_ENTRY,
        data: { revision: "rev-known", revisionNumber: 2, parent: ["", ""] },
      } as never);
      onEvent({
        tag: LoreEventTag.METADATA,
        data: { key: "branch", value: { data: "main" } },
      } as never);
      onEvent({
        tag: LoreEventTag.REVISION_HISTORY_ENTRY,
        data: { revision: "rev-older", revisionNumber: 1, parent: ["", ""] },
      } as never);
      onEvent({
        tag: LoreEventTag.METADATA,
        data: { key: "branch", value: { data: "main" } },
      } as never);
      onEvent({ tag: LoreEventTag.COMPLETE, data: { status: 0 } } as never);
      return Promise.resolve({ status: 0 });
    });

    const store = makeStore();
    seedRepository(store);
    dispatchRevisionEntry(store, "main", "rev-known", "known msg", 2);

    const host = makeHost(store);
    const cmd = repository.commands["repository.revisionHistory"];
    const impl = typeof cmd === "function" ? cmd : cmd.run;
    const iter = impl(
      host,
      { revision: "rev-new", length: 100 },
      makeCtx()
    ) as AsyncIterable<{ revision: string }>;

    const items: Array<{ revision: string }> = [];
    for await (const item of iter) {
      items.push(item);
    }

    expect(items.map((i) => i.revision)).toEqual([
      "rev-new",
      "rev-known",
      "rev-older",
    ]);
    expect(signal?.aborted).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// Commands — repository.users
// ---------------------------------------------------------------------------

function seedUser(store: Store, userId: string, name: string): void {
  store.dispatch(
    loreUserInfoEntry({
      commandId: "cmd-1",
      event: { data: { id: userId, name } },
      metadata: { repositoryId: REPO_ID },
    } as Parameters<typeof loreUserInfoEntry>[0])
  );
}

describe("repository domain — repository.users command", () => {
  it("resolves cached users from the store without dispatching", async () => {
    const store = makeStore();
    seedRepository(store);
    seedUser(store, "user-1", "Alice");
    seedUser(store, "user-2", "Bob");

    const host = makeHost(store);
    const cmd = repository.commands["repository.users"];
    const impl = typeof cmd === "function" ? cmd : cmd.run;
    const result = (await impl(
      host,
      { userIds: ["user-1", "user-2"] },
      makeCtx()
    )) as Record<string, { name: string } | null>;

    expect(result["user-1"]).toEqual({ name: "Alice" });
    expect(result["user-2"]).toEqual({ name: "Bob" });
    expect(userInfoSpy).not.toHaveBeenCalled();
  });

  it("dispatches loreUserInfo for unresolved user ids", async () => {
    const store = makeStore();
    seedRepository(store);

    const host = makeHost(store);
    const cmd = repository.commands["repository.users"];
    const impl = typeof cmd === "function" ? cmd : cmd.run;
    await impl(host, { userIds: ["user-3"] }, makeCtx());

    expect(userInfoSpy).toHaveBeenCalledWith(
      expect.objectContaining({
        path: REPO_PATH,
        repositoryId: REPO_ID,
        userIds: ["user-3"],
      })
    );
  });

  it("returns null for user ids that remain unresolved after fetch", async () => {
    const store = makeStore();
    seedRepository(store);

    const host = makeHost(store);
    const cmd = repository.commands["repository.users"];
    const impl = typeof cmd === "function" ? cmd : cmd.run;
    const result = (await impl(
      host,
      { userIds: ["unknown-user"] },
      makeCtx()
    )) as Record<string, { name: string } | null>;

    expect(result["unknown-user"]).toBeNull();
  });

  it("returns empty record when no repo is loaded", async () => {
    const store = makeStore();
    const host = makeHost(store);
    const cmd = repository.commands["repository.users"];
    const impl = typeof cmd === "function" ? cmd : cmd.run;
    const result = (await impl(
      host,
      { userIds: ["user-1"] },
      makeCtx()
    )) as Record<string, { name: string } | null>;

    expect(result).toEqual({});
  });

  it("mixes cached and fetched users in one call", async () => {
    const store = makeStore();
    seedRepository(store);
    seedUser(store, "user-1", "Alice");

    const host = makeHost(store);
    const cmd = repository.commands["repository.users"];
    const impl = typeof cmd === "function" ? cmd : cmd.run;
    const result = (await impl(
      host,
      { userIds: ["user-1", "user-new"] },
      makeCtx()
    )) as Record<string, { name: string } | null>;

    expect(result["user-1"]).toEqual({ name: "Alice" });
    // user-new was not seeded, so it should be null after the fetch
    expect(result["user-new"]).toBeNull();
    expect(userInfoSpy).toHaveBeenCalledWith(
      expect.objectContaining({
        userIds: ["user-new"],
      })
    );
  });

  // The visualizer asks once per branch's revision fetch; the batcher must
  // collapse those into a single authUserInfo call.
  it("coalesces concurrent calls into one loreUserInfo with the union", async () => {
    const store = makeStore();
    seedRepository(store);

    const host = makeHost(store);
    const cmd = repository.commands["repository.users"];
    const impl = typeof cmd === "function" ? cmd : cmd.run;

    await Promise.all([
      impl(host, { userIds: ["user-a", "user-b"] }, makeCtx()),
      impl(host, { userIds: ["user-b", "user-c"] }, makeCtx()),
    ]);

    expect(userInfoSpy).toHaveBeenCalledTimes(1);
    expect(userInfoSpy).toHaveBeenCalledWith(
      expect.objectContaining({ userIds: ["user-a", "user-b", "user-c"] })
    );
  });

  // `reviewed-by` metadata can hold a comma-separated list; the key must stay
  // the raw string the caller asked for.
  it("resolves comma-separated ids, keeping unresolved parts raw", async () => {
    const store = makeStore();
    seedRepository(store);
    seedUser(store, "user-1", "Alice");

    const host = makeHost(store);
    const cmd = repository.commands["repository.users"];
    const impl = typeof cmd === "function" ? cmd : cmd.run;
    const result = (await impl(
      host,
      { userIds: ["user-1,ai-reviewer"] },
      makeCtx()
    )) as Record<string, { name: string } | null>;

    expect(result).toEqual({
      "user-1,ai-reviewer": { name: "Alice, ai-reviewer" },
    });
    expect(userInfoSpy).toHaveBeenCalledWith(
      expect.objectContaining({ userIds: ["ai-reviewer"] })
    );
  });

  it("joins names for a comma-separated id whose parts are all cached", async () => {
    const store = makeStore();
    seedRepository(store);
    seedUser(store, "user-1", "Alice");
    seedUser(store, "user-2", "Bob");

    const host = makeHost(store);
    const cmd = repository.commands["repository.users"];
    const impl = typeof cmd === "function" ? cmd : cmd.run;
    const result = (await impl(
      host,
      { userIds: ["user-1,user-2"] },
      makeCtx()
    )) as Record<string, { name: string } | null>;

    expect(result).toEqual({ "user-1,user-2": { name: "Alice, Bob" } });
    expect(userInfoSpy).not.toHaveBeenCalled();
  });

  it("prototype-named user id ('toString') maps to null, not {name: undefined}", async () => {
    const store = makeStore();
    seedRepository(store);

    const host = makeHost(store);
    const cmd = repository.commands["repository.users"];
    const impl = typeof cmd === "function" ? cmd : cmd.run;
    const result = (await impl(
      host,
      { userIds: ["toString"] },
      makeCtx()
    )) as Record<string, { name: string } | null>;

    // "toString" is not an own property of the users cache, so it must
    // resolve to null (not a prototype function masquerading as truthy).
    expect(result["toString"]).toBeNull();
    expect(userInfoSpy).toHaveBeenCalledWith(
      expect.objectContaining({
        userIds: ["toString"],
      })
    );
  });

  // No auth endpoint to ask, and asking anyway marks every creator
  // unresolvable for the rest of the session.
  describe("local-only repository", () => {
    const runUsers = async (store: Store, userIds: string[]) => {
      const host = makeHost(store);
      const cmd = repository.commands["repository.users"];
      const impl = typeof cmd === "function" ? cmd : cmd.run;
      return (await impl(host, { userIds }, makeCtx())) as Record<
        string,
        { name: string } | null
      >;
    };

    // A copied repo can hold another person's commits under their identity.
    it("resolves only the repo's own identity to the current user, without calling the auth server", async () => {
      const store = makeStore();
      seedLocalOnlyRepository(store, "creator-1");

      const result = await runUsers(store, ["creator-1", "creator-2"]);

      expect(result).toEqual({
        "creator-1": { name: i18n.t("current.user") },
        "creator-2": { name: "creator-2" },
      });
      expect(userInfoSpy).not.toHaveBeenCalled();
    });

    it("resolves every id to the current user when the repo identity is unknown", async () => {
      const store = makeStore();
      seedLocalOnlyRepository(store);

      const result = await runUsers(store, ["creator-1", "creator-2"]);

      const you = { name: i18n.t("current.user") };
      expect(result).toEqual({ "creator-1": you, "creator-2": you });
      expect(userInfoSpy).not.toHaveBeenCalled();
    });

    // The adapter drops null entries, leaving the visualizer to cache the id
    // as unknown — so nothing may come back null.
    it("returns no null entries, including comma-separated and prototype-named ids", async () => {
      const store = makeStore();
      seedLocalOnlyRepository(store, "local");

      const result = await runUsers(store, ["a", "b,c", "local,b", "toString"]);

      const you = i18n.t("current.user");
      // Comma-separated ids stay keyed by the raw requested string.
      expect(result).toEqual({
        a: { name: "a" },
        "b,c": { name: "b, c" },
        "local,b": { name: `${you}, b` },
        toString: { name: "toString" },
      });
      expect(userInfoSpy).not.toHaveBeenCalled();
    });
  });
});
