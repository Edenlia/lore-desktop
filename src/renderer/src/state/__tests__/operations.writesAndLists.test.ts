// SPDX-FileCopyrightText: 2026 Epic Games, Inc.
// SPDX-License-Identifier: MIT

// @vitest-environment jsdom

import { LoreEventTag } from "@lore-vcs/sdk/types/enums";
import { configureStore } from "@reduxjs/toolkit";
import { stubVirtuaLayout } from "@renderer/components/connected/BranchSwitcherConnected/__tests__/stubVirtuaLayout";
import {
  getActiveOperation,
  resetActiveOperationsForTests,
} from "@renderer/observability/activeOperations";
import { openOperation } from "@renderer/observability/operation";
import {
  resetOperationRefsForTests,
  toOperationRef,
} from "@renderer/observability/operationRefs";
import {
  BRANCH_EXPLORER_FIRST_READ_GRACE_MS,
  repository,
} from "@renderer/plugins/domains/repository";
import { __resetPluginPageActivationForTests } from "@renderer/plugins/pluginPageActivation";
import { __resetReadScopesForTests } from "@renderer/utils/loreReadCancellation";
import { ConflictResolutionSide } from "@shared/conflicts";
import { act, fireEvent, render, screen } from "@testing-library/react";
import { createElement, type ReactNode } from "react";
import { Provider } from "react-redux";
import { LOCATION_CHANGE } from "redux-first-history";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { confirmAndSyncToRevision } from "../actions/confirmAndSyncToRevision";
import { loreLoadRepository } from "../actions/loreLoadRepository";
import { loreRevisionCommit } from "../actions/loreRevisionCommit";
import { branchListMiddleware } from "../middlewares/branchListMiddleware";
import { pluginPageActivationMiddleware } from "../middlewares/pluginPageActivationMiddleware";
import { refreshRevisionsMiddleware } from "../middlewares/refreshRevisionsMiddleware";
import archivedBranchesReducer from "../slices/archivedBranchesSlice";
import branchesReducer, {
  initialState as branchesInitialState,
} from "../slices/branchesSlice";
import globalReducer from "../slices/globalSlice";
import repositoriesReducer from "../slices/repositoriesSlice";
import revisionsReducer from "../slices/revisionsSlice";
import submitFlowReducer, {
  setConflictOriginalContent,
  setConflictResolution,
  setOptimisticStaging,
} from "../slices/submitFlowSlice";
import usersReducer from "../slices/usersSlice";

import type { BranchFilter } from "../slices/globalSlice";
import type { AppDispatch, RootState } from "../store";
import type { MiddlewareAPI, UnknownAction } from "@reduxjs/toolkit";
import type { RendererCommandHost } from "@renderer/plugins/domains/defineRendererDomain";
import type { SliceRepository } from "@renderer/state/slices/repositoriesSlice";
import type { AwaitLoreInvokeOptions } from "@renderer/utils/awaitLoreInvoke";
import type { MergedBranch } from "@renderer/utils/combineBranchListsByName";

const lore = vi.hoisted(() => ({
  calls: [] as AwaitLoreInvokeOptions<unknown>[],
  failures: {} as Record<string, Error>,
  gates: {} as Record<string, Promise<void>>,
  events: {} as Record<string, unknown[]>,
}));

vi.mock("@renderer/utils/awaitLoreInvoke", async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  awaitLoreInvoke: async (options: AwaitLoreInvokeOptions<unknown>) => {
    lore.calls.push(options);
    const remote = (options.args.loreGlobalArgs as { remote?: boolean })
      ?.remote;
    // Local and remote listings are both branchList; a remote one can be
    // gated or failed on its own.
    const call = `${options.args.loreLibCall as string}${remote ? ":remote" : ""}`;
    await lore.gates[call];
    for (const event of lore.events[call] ?? []) {
      options.onEvent?.(event as never);
    }
    const failure = lore.failures[call];
    if (failure) throw failure;
    return { status: 0 };
  },
}));

vi.mock("../actions/confirmationDialog", () => ({
  ConfirmationDialogResponse: { CONFIRM: "confirm", CANCEL: "cancel" },
  confirmationDialog: () => () =>
    Object.assign(Promise.resolve({ response: "confirm" }), {
      unwrap: () => Promise.resolve({ response: "confirm" }),
    }),
}));

vi.mock("@renderer/state/store", () => ({
  history: { block: () => () => undefined },
}));

vi.mock("react-i18next", async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  useTranslation: () => ({ t: (key: string) => key }),
  Trans: () => null,
}));

vi.mock("@epicgames/eds-react", async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  TextField: ({
    value,
    onChange,
    label,
  }: {
    value?: string;
    onChange?: (e: unknown) => void;
    label?: ReactNode;
  }) =>
    createElement("input", {
      "aria-label": String(label),
      value: value ?? "",
      onChange,
    }),
}));

vi.mock("@renderer/components/connected/CancelFlowButtonConnected", () => ({
  CancelFlowButtonConnected: () => null,
}));
vi.mock("@renderer/components/connected/SubmitFlowStatusConnected", () => ({
  SubmitFlowStatusConnected: () => null,
}));

vi.mock("@renderer/components/BranchListItem", () => ({
  BranchListItem: ({
    branch,
    isCurrent,
    onItemDoubleClick,
  }: {
    branch: { name: string };
    isCurrent: boolean;
    onItemDoubleClick: (name: string, isCurrent: boolean) => void;
  }) =>
    createElement(
      "div",
      {
        "data-testid": `row-${branch.name}`,
        onDoubleClick: () => onItemDoubleClick(branch.name, isCurrent),
      },
      branch.name
    ),
}));

const rows = vi.hoisted(() => ({ value: [] as unknown[] }));
vi.mock(
  "@renderer/state/selectors/lastLoadedRepositoryCombinedBranches",
  async (importOriginal) => ({
    ...(await importOriginal<Record<string, unknown>>()),
    lastLoadedRepositoryCombinedBranchesSelector: () => rows.value,
    // The Branches list reads the filtered view, which calls the combined
    // selector inside its own module, where the mock above does not reach.
    lastLoadedRepositoryFilteredBranchesSelector: () => rows.value,
  })
);

const { BranchesListConnected } =
  await import("@renderer/components/connected/BranchesListConnected/BranchesListConnected");
const { SubmitChangesFormConnected } =
  await import("@renderer/components/connected/SubmitChangesFormConnected/SubmitChangesFormConnected");

const REPO_ID = "repo-1";
const REPO_PATH = "/repo";
const EXPLORER_PATH = "/repository/repo-1/page/%40lore%2Fbranch-explorer/main";

const BRANCHES = [
  { id: "b1", name: "main" },
  { id: "b2", name: "feature" },
] as unknown as MergedBranch[];

interface OpenRequest {
  key: string;
  kind: string;
  trigger: string;
  cause?: string;
}

interface Recorded {
  kind: string;
  operationId: string;
  outcome?: string;
  by?: string;
  fallback?: boolean;
  step?: { type: string; channel?: string };
}

const openBridge = vi.fn(async (_request: OpenRequest) => true);
const recordBridge = vi.fn((_payload: Recorded) => undefined);

const flush = async () => {
  for (let i = 0; i < 5; i++) {
    await new Promise((resolve) => setTimeout(resolve, 0));
  }
};

const idsOf = async (match: Partial<OpenRequest>): Promise<string[]> =>
  openBridge.mock.calls.flatMap(([request]) =>
    Object.entries(match).every(
      ([key, value]) => request[key as keyof OpenRequest] === value
    )
      ? [request.key]
      : []
  );

const idOf = async (match: Partial<OpenRequest>): Promise<string> => {
  const ids = await idsOf(match);
  expect(ids).toHaveLength(1);
  return ids[0];
};

const recorded = (kind: string): Recorded[] =>
  recordBridge.mock.calls
    .map(([payload]) => payload)
    .filter((payload) => payload.kind === kind);

const outcomeOf = (operationId: string): string[] =>
  recorded("operationSettled")
    .filter((payload) => payload.operationId === operationId)
    .map((payload) => payload.outcome!);

const callsTo = (loreLibCall: string) =>
  lore.calls.filter((call) => call.args.loreLibCall === loreLibCall);

const operationIdOf = (call: AwaitLoreInvokeOptions<unknown> | undefined) => {
  expect(call).toBeDefined();
  return call!.operation?.id();
};

const makeStore = (
  branches?: RootState["branches"],
  branchFilter?: BranchFilter,
  currentUser?: SliceRepository["currentUser"]
) => {
  const store = configureStore({
    reducer: {
      repositories: repositoriesReducer,
      branches: branchesReducer,
      global: globalReducer,
      archivedBranches: archivedBranchesReducer,
      revisions: revisionsReducer,
      submitFlow: submitFlowReducer,
      users: usersReducer,
      router: () => ({
        location: { pathname: `/repository/${REPO_ID}/submit-flow/files` },
      }),
    },
    preloadedState: {
      ...(branches && { branches }),
      ...(branchFilter && { global: { branchFilter } }),
    } as never,
    middleware: (getDefault) =>
      getDefault({ serializableCheck: false, immutableCheck: false }).concat(
        refreshRevisionsMiddleware,
        branchListMiddleware
      ),
  });
  act(() => {
    store.dispatch(
      loreLoadRepository.fulfilled(
        {
          id: REPO_ID,
          repositoryPath: REPO_PATH,
          repositoryName: "repo",
          statusRevision: {
            repository: REPO_ID,
            branch: "b1",
            branchName: "main",
            revision: "rev-1",
            revisionNumber: 1,
            revisionLocal: "rev-1",
            revisionLocalNumber: 1,
          },
          statusFiles: [],
          ignoredPaths: [],
          orgName: null,
          serverUrl: null,
          ...(currentUser !== undefined && { currentUser }),
        } as unknown as SliceRepository,
        "req-load",
        { path: REPO_PATH }
      )
    );
  });
  return store;
};

type Store = ReturnType<typeof makeStore>;

// Drops what seeding the store opened (the startup branch list).
const settleSeeding = async () => {
  await flush();
  openBridge.mockClear();
  recordBridge.mockClear();
  lore.calls = [];
};

const hostFor = (store: Store): RendererCommandHost =>
  ({
    dispatch: store.dispatch,
    getState: store.getState,
  }) as unknown as RendererCommandHost;

const runCommand = (
  name:
    | "repository.switch"
    | "repository.syncToRevision"
    | "repository.refreshBranches",
  host: RendererCommandHost,
  args: Record<string, unknown> = {}
) => {
  const command = repository.commands[name] as unknown as
    | ((...a: unknown[]) => Promise<unknown>)
    | { run: (...a: unknown[]) => Promise<unknown> };
  const impl = typeof command === "function" ? command : command.run;
  return impl(host, args, { signal: new AbortController().signal });
};

const syncToRevision = (store: Store, branchId?: string) =>
  store.dispatch(
    confirmAndSyncToRevision({
      revision: "rev-9",
      revisionNumber: 9,
      title: "nine",
      branchId,
    })
  );

const renderBranchesList = (store: Store) => {
  const scrollElement = document.createElement("div");
  document.body.appendChild(scrollElement);
  return render(
    createElement(
      Provider,
      { store },
      createElement(BranchesListConnected, {
        scrollElement,
        currentBranch: null,
      })
    )
  );
};

stubVirtuaLayout({ viewportHeight: 320, rowHeight: 32 });

beforeEach(() => {
  openBridge.mockClear();
  recordBridge.mockClear();
  lore.calls = [];
  lore.failures = {};
  lore.gates = {};
  lore.events = {};
  rows.value = [];
  resetOperationRefsForTests();
  resetActiveOperationsForTests();
  (window as unknown as { api: unknown }).api = {
    openObservabilityOperation: openBridge,
    recordObservability: recordBridge,
    removeTempFile: vi.fn(async () => undefined),
    loreCancel: vi.fn(),
  };
  vi.spyOn(console, "error").mockImplementation(() => undefined);
  vi.spyOn(console, "warn").mockImplementation(() => undefined);
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  document.body.innerHTML = "";
  __resetReadScopesForTests();
  __resetPluginPageActivationForTests();
});

describe("write operations", () => {
  it("a confirmed revision sync opens sync/user, ties its Lore call and settles ok", async () => {
    const store = makeStore();
    await settleSeeding();

    await syncToRevision(store);
    await flush();

    const syncId = await idOf({ kind: "sync", trigger: "user" });
    expect(await operationIdOf(callsTo("revisionSync")[0])).toBe(syncId);
    expect(outcomeOf(syncId)).toEqual(["ok"]);
  });

  it("settles a failed sync as error", async () => {
    const store = makeStore();
    await settleSeeding();
    lore.failures.revisionSync = new Error("boom");

    await syncToRevision(store);
    await flush();

    expect(outcomeOf(await idOf({ kind: "sync", trigger: "user" }))).toEqual([
      "error",
    ]);
  });

  it("forwards the sync to its nested switch, which neither settles nor takes the switch slot", async () => {
    const store = makeStore({
      ...branchesInitialState,
      list: {
        [REPO_ID]: {
          local: { b2: { id: "b2", name: "feature" } },
          remote: {},
        },
      },
    } as unknown as RootState["branches"]);
    await settleSeeding();

    await syncToRevision(store, "b2");
    await flush();

    const syncId = await idOf({ kind: "sync", trigger: "user" });
    expect(await operationIdOf(callsTo("branchSwitch")[0])).toBe(syncId);
    expect(await operationIdOf(callsTo("revisionSync")[0])).toBe(syncId);
    expect(outcomeOf(syncId)).toEqual(["ok"]);
    expect(await idsOf({ kind: "switchBranch" })).toEqual([]);
    expect(getActiveOperation("switchBranch")).toBeUndefined();
  });

  it("a branch double-click opens switchBranch/user and settles ok", async () => {
    rows.value = BRANCHES;
    const store = makeStore();
    await settleSeeding();
    renderBranchesList(store);
    await act(flush);

    await act(async () => {
      fireEvent.doubleClick(await screen.findByTestId("row-feature"));
      await flush();
    });

    const switchId = await idOf({ kind: "switchBranch", trigger: "user" });
    expect(await operationIdOf(callsTo("branchSwitch")[0])).toBe(switchId);
    expect(outcomeOf(switchId)).toEqual(["ok"]);
  });

  it("submitting the form opens commit/user, settling ok and then error", async () => {
    const store = makeStore();
    await settleSeeding();
    const { container } = render(
      createElement(
        Provider,
        { store },
        createElement(SubmitChangesFormConnected)
      )
    );
    const submit = async (summary: string) => {
      fireEvent.change(screen.getByLabelText("summary"), {
        target: { value: summary },
      });
      await act(async () => {
        fireEvent.submit(container.querySelector("form")!);
        await flush();
      });
    };

    await submit("first");
    lore.failures.revisionCommit = new Error("commit failed");
    await submit("second");

    const [firstId, secondId] = await idsOf({
      kind: "commit",
      trigger: "user",
    });
    expect(await operationIdOf(callsTo("revisionCommit")[0])).toBe(firstId);
    expect(outcomeOf(firstId)).toEqual(["ok"]);
    expect(outcomeOf(secondId)).toEqual(["error"]);
  });

  it("ties a commit's nested resolve, stage and temp-file cleanup to the commit, which only its opener settles", async () => {
    const store = makeStore();
    store.dispatch(
      setConflictResolution({
        repositoryId: REPO_ID,
        filePath: "a.txt",
        resolution: ConflictResolutionSide.OURS,
      })
    );
    store.dispatch(
      setConflictOriginalContent({
        repositoryId: REPO_ID,
        filePath: "a.txt",
        content: "original",
      })
    );
    store.dispatch(
      setOptimisticStaging({
        repositoryId: REPO_ID,
        filePath: "b.txt",
        isStaged: true,
      })
    );
    await settleSeeding();
    const commit = openOperation("commit", "user");

    await store.dispatch(
      loreRevisionCommit({
        repositoryPath: REPO_PATH,
        repositoryId: REPO_ID,
        message: "msg",
        operation: toOperationRef(commit),
      })
    );
    await flush();

    const commitId = commit.id();
    for (const call of [
      "branchMergeResolveMine",
      "fileStage",
      "revisionCommit",
    ]) {
      expect(callsTo(call)[0]?.operation).toBe(commit);
    }
    expect(
      recorded("operationStep").filter(
        (p) =>
          p.operationId === commitId && p.step?.channel === "removeTempFile"
      )
    ).toHaveLength(1);
    expect(outcomeOf(commitId!)).toEqual([]);
    expect(commit.isDone()).toBe(false);
  });

  it("rejects a second switch while the first is in flight, leaving the first to settle", async () => {
    const store = makeStore();
    await settleSeeding();
    let releaseFirst!: () => void;
    lore.gates.branchSwitch = new Promise<void>((resolve) => {
      releaseFirst = resolve;
    });
    const host = hostFor(store);

    const first = runCommand("repository.switch", host, { branch: "feature" });
    await flush();
    lore.gates = {};
    const second = runCommand("repository.switch", host, { branch: "main" });
    const secondRejection = second.then(
      () => undefined,
      (error: unknown) => error
    );
    releaseFirst();
    await first;
    await flush();

    const [firstId, secondId] = await idsOf({ kind: "switchBranch" });
    expect(recorded("operationSuperseded")).toEqual([]);
    expect(outcomeOf(firstId)).toEqual(["ok"]);
    expect(outcomeOf(secondId)).toEqual(["error"]);
    expect(await secondRejection).toMatchObject({ name: "ConditionError" });
  });
});

describe("post-write causes", () => {
  it("the history and branch refreshes after a sync carry the sync as cause", async () => {
    const store = makeStore();
    await settleSeeding();

    await syncToRevision(store);
    await flush();

    const syncId = await idOf({ kind: "sync" });
    const historyId = await idOf({
      kind: "historyList",
      trigger: "postWrite",
      cause: syncId,
    });
    const branchesId = await idOf({
      kind: "branchesList",
      trigger: "postWrite",
      cause: syncId,
    });
    expect(callsTo("revisionHistory").length).toBeGreaterThan(0);
    for (const call of callsTo("revisionHistory")) {
      expect(await operationIdOf(call)).toBe(historyId);
    }
    expect(outcomeOf(historyId)).toEqual(["ok"]);
    expect(outcomeOf(branchesId)).toEqual(["ok"]);
  });

  it("the refreshes after a commit carry the commit as cause", async () => {
    const store = makeStore();
    await settleSeeding();
    const commit = openOperation("commit", "user");

    await store.dispatch(
      loreRevisionCommit({
        repositoryPath: REPO_PATH,
        repositoryId: REPO_ID,
        message: "msg",
        operation: toOperationRef(commit),
      })
    );
    commit.settle("ok");
    await flush();

    const commitId = commit.id();
    await idOf({ kind: "historyList", trigger: "postWrite", cause: commitId });
    await idOf({ kind: "branchesList", trigger: "postWrite", cause: commitId });
  });

  it("the first load's forced branch list is branchesList/startup", async () => {
    makeStore();
    await flush();

    const startupId = await idOf({ kind: "branchesList", trigger: "startup" });
    expect(outcomeOf(startupId)).toEqual(["ok"]);
  });

  it("[mine-scope] settles a startup refresh on All without listing every remote branch", async () => {
    makeStore(undefined, {
      local: true,
      remote: true,
      archived: false,
      remoteScope: "all",
    });
    await flush();

    const startupId = await idOf({ kind: "branchesList", trigger: "startup" });
    expect(callsTo("branchList")).toHaveLength(1);
    expect(callsTo("branchList")[0].args.loreGlobalArgs).toEqual({
      local: true,
      remote: false,
    });
    expect(outcomeOf(startupId)).toEqual(["ok"]);
  });
});

describe("[mine-scope] startup mine listing", () => {
  const MINE_FILTER: BranchFilter = {
    local: true,
    remote: true,
    archived: false,
    remoteScope: "mine",
  };
  const ME = { id: "user-1", name: "Me" };

  beforeEach(() => {
    lore.events.repositoryConfigGet = [
      {
        tag: LoreEventTag.REPOSITORY_CONFIG_GET,
        data: { value: "lores://server.example" },
      },
    ];
    lore.events.storageOpen = [
      { tag: LoreEventTag.STORAGE_OPENED, data: { handleId: 5 } },
    ];
  });

  it("[mine-scope] settles a startup refresh from its local listing once a failing mine listing finishes", async () => {
    let releaseRemote!: () => void;
    lore.gates["revisionGraphBranchList:remote"] = new Promise<void>(
      (resolve) => {
        releaseRemote = resolve;
      }
    );
    lore.failures["revisionGraphBranchList:remote"] = new Error("offline");
    const store = makeStore(undefined, MINE_FILTER, ME);
    await flush();

    const startupId = await idOf({ kind: "branchesList", trigger: "startup" });
    expect(callsTo("branchList")).toHaveLength(1);
    expect(callsTo("revisionGraphBranchList")).toHaveLength(1);
    const status = store.getState().branches.list[REPO_ID].listStatus;
    expect(status?.local.completedOnce).toBe(true);
    expect(status?.remote.listing).toBe(true);
    expect(outcomeOf(startupId)).toEqual([]);

    releaseRemote();
    await flush();
    expect(outcomeOf(startupId)).toEqual(["ok"]);
    expect(
      store.getState().branches.list[REPO_ID].listStatus?.remote.error
    ).not.toBeNull();
  });
});

describe("lists mark first visible", () => {
  let frames: FrameRequestCallback[] = [];
  const runFrames = async () => {
    for (let i = 0; i < 5; i++) {
      const pending = frames;
      frames = [];
      for (const frame of pending) frame(0);
      await flush();
    }
  };

  beforeEach(() => {
    frames = [];
    vi.stubGlobal("requestAnimationFrame", (cb: FrameRequestCallback) => {
      frames.push(cb);
      return frames.length;
    });
    vi.stubGlobal("cancelAnimationFrame", () => undefined);
    vi.stubGlobal("MessageChannel", undefined);
  });

  it("marks the Branches list after a row has rendered, then settles ok", async () => {
    rows.value = BRANCHES;
    const store = makeStore();
    await settleSeeding();

    renderBranchesList(store);
    await act(flush);
    const listId = await idOf({ kind: "branchesList", trigger: "user" });
    expect(screen.getByTestId("row-main")).toBeTruthy();
    // The mark waits for the frame after the rows' commit.
    expect(recorded("operationFirstVisible")).toEqual([]);

    await act(runFrames);

    expect(recorded("operationFirstVisible")).toEqual([
      expect.objectContaining({ operationId: listId, fallback: false }),
    ]);
    expect(outcomeOf(listId)).toEqual(["ok"]);
  });

  it("marks an empty Branches list once its result has painted", async () => {
    const store = makeStore();
    await settleSeeding();

    renderBranchesList(store);
    await act(flush);
    const listId = await idOf({ kind: "branchesList", trigger: "user" });
    expect(recorded("operationFirstVisible")).toEqual([]);

    await act(runFrames);

    expect(recorded("operationFirstVisible")).toEqual([
      expect.objectContaining({ operationId: listId, fallback: false }),
    ]);
  });
});

describe("plugin commands", () => {
  it("repository.switch opens switchBranch/plugin and settles ok", async () => {
    const store = makeStore();
    await settleSeeding();

    await runCommand("repository.switch", hostFor(store), {
      branch: "feature",
    });
    await flush();

    const switchId = await idOf({ kind: "switchBranch", trigger: "plugin" });
    expect(await operationIdOf(callsTo("branchSwitch")[0])).toBe(switchId);
    expect(outcomeOf(switchId)).toEqual(["ok"]);
  });

  it("repository.syncToRevision opens sync/plugin", async () => {
    const store = makeStore();
    await settleSeeding();

    await runCommand("repository.syncToRevision", hostFor(store), {
      revision: "rev-9",
      revisionNumber: 9,
      title: "nine",
    });
    await flush();

    expect(outcomeOf(await idOf({ kind: "sync", trigger: "plugin" }))).toEqual([
      "ok",
    ]);
  });
});

describe("Branch Explorer", () => {
  const navigator = (store: Store) => {
    let pathname = "";
    const storeApi = {
      dispatch: store.dispatch,
      getState: () =>
        ({
          ...store.getState(),
          router: { location: { pathname } },
        }) as unknown as RootState,
    } as unknown as MiddlewareAPI<AppDispatch, RootState>;
    const invoke = pluginPageActivationMiddleware(storeApi)(
      (action: unknown) => action
    );
    return (next: string) => {
      pathname = next;
      invoke({ type: LOCATION_CHANGE } as UnknownAction);
    };
  };

  it("settles ok once its reads have been idle for a second", async () => {
    const store = makeStore();
    await settleSeeding();
    vi.useFakeTimers();
    const navigateTo = navigator(store);

    navigateTo(EXPLORER_PATH);
    const refreshed = runCommand("repository.refreshBranches", hostFor(store));
    await vi.advanceTimersByTimeAsync(10);
    await refreshed;

    const explorerId = await idOf({ kind: "branchExplorer", trigger: "user" });
    expect(await operationIdOf(callsTo("branchList")[0])).toBe(explorerId);

    await vi.advanceTimersByTimeAsync(980);
    expect(outcomeOf(explorerId)).toEqual([]);
    await vi.advanceTimersByTimeAsync(20);
    expect(outcomeOf(explorerId)).toEqual(["ok"]);
  });

  it("settles cancelled when the page deactivates first", async () => {
    const store = makeStore();
    await settleSeeding();
    vi.useFakeTimers();
    const navigateTo = navigator(store);

    navigateTo(EXPLORER_PATH);
    const refreshed = runCommand("repository.refreshBranches", hostFor(store));
    await vi.advanceTimersByTimeAsync(10);
    await refreshed;
    navigateTo(`/repository/${REPO_ID}/revisions`);
    await vi.advanceTimersByTimeAsync(2000);

    expect(
      outcomeOf(await idOf({ kind: "branchExplorer", trigger: "user" }))
    ).toEqual(["cancelled"]);
    expect(getActiveOperation("branchExplorer")).toBeUndefined();
  });

  it("settles ok after the first-read grace when the plugin reads nothing", async () => {
    const store = makeStore();
    await settleSeeding();
    vi.useFakeTimers();
    const navigateTo = navigator(store);

    navigateTo(EXPLORER_PATH);
    const explorerId = await idOf({ kind: "branchExplorer", trigger: "user" });

    await vi.advanceTimersByTimeAsync(BRANCH_EXPLORER_FIRST_READ_GRACE_MS - 10);
    expect(outcomeOf(explorerId)).toEqual([]);
    await vi.advanceTimersByTimeAsync(20);
    expect(outcomeOf(explorerId)).toEqual(["ok"]);
  });

  it("keeps the idle rule once a read starts within the grace", async () => {
    const store = makeStore();
    await settleSeeding();
    vi.useFakeTimers();
    const navigateTo = navigator(store);

    navigateTo(EXPLORER_PATH);
    const explorerId = await idOf({ kind: "branchExplorer", trigger: "user" });
    await vi.advanceTimersByTimeAsync(
      BRANCH_EXPLORER_FIRST_READ_GRACE_MS - 500
    );
    const refreshed = runCommand("repository.refreshBranches", hostFor(store));
    await vi.advanceTimersByTimeAsync(10);
    await refreshed;

    await vi.advanceTimersByTimeAsync(600);
    expect(outcomeOf(explorerId)).toEqual([]);
    await vi.advanceTimersByTimeAsync(500);
    expect(outcomeOf(explorerId)).toEqual(["ok"]);
  });

  it("settles cancelled, and nothing later, when the page deactivates within the grace", async () => {
    const store = makeStore();
    await settleSeeding();
    vi.useFakeTimers();
    const navigateTo = navigator(store);

    navigateTo(EXPLORER_PATH);
    const explorerId = await idOf({ kind: "branchExplorer", trigger: "user" });
    await vi.advanceTimersByTimeAsync(1000);
    navigateTo(`/repository/${REPO_ID}/revisions`);
    await vi.advanceTimersByTimeAsync(BRANCH_EXPLORER_FIRST_READ_GRACE_MS * 2);

    expect(outcomeOf(explorerId)).toEqual(["cancelled"]);
  });
});
