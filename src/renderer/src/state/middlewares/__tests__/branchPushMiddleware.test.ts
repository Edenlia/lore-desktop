// SPDX-FileCopyrightText: 2026 Epic Games, Inc.
// SPDX-License-Identifier: MIT

import { LoreEventTag } from "@lore-vcs/sdk/types/enums";
import { combineReducers, configureStore } from "@reduxjs/toolkit";
import { MAX_CONCURRENT_PER_SCOPE } from "@renderer/utils/loreQueue";
import {
  afterEach,
  beforeEach,
  describe,
  expect,
  it,
  onTestFinished,
  vi,
} from "vitest";

import { loreRevisionHistory } from "../../actions/loreRevisionHistory";
import branchesReducer, {
  remoteBranchTipsPushed,
} from "../../slices/branchesSlice";
import globalReducer from "../../slices/globalSlice";
import repositoriesReducer, {
  getRepositoryEntryKey,
} from "../../slices/repositoriesSlice";
import { getBranchRevisions } from "../../slices/revisionShards";
import revisionsReducer, {
  loreRevisionHistoryEntries,
} from "../../slices/revisionsSlice";
import {
  BRANCH_PUSH_RECONCILE_MS,
  BRANCH_PUSH_RETRY_MS,
  branchPushMiddleware,
  createBranchPushHandler,
  newRevisionsLength,
} from "../branchPushMiddleware";

import type { RevisionHistoryMetadata } from "../../actions/loreRevisionHistory";
import type { SliceRepository } from "../../slices/repositoriesSlice";
import type { AppDispatch, RootState } from "../../store";
import type { LoreEvent } from "@lore-vcs/sdk/types/events";
import type { MiddlewareAPI } from "@reduxjs/toolkit";
import type { AwaitLoreInvokeOptions } from "@renderer/utils/awaitLoreInvoke";
import type { BranchPushBatch } from "@shared/branchPushes";

const awaitLoreInvokeMock = vi.fn();

vi.mock("@renderer/utils/awaitLoreInvoke", async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  awaitLoreInvoke: (options: AwaitLoreInvokeOptions<unknown>) =>
    awaitLoreInvokeMock(options),
}));

const REPO_PATH = "/repo";
const repository = {
  id: "repo-1",
  repositoryPath: REPO_PATH,
  statusRevision: { branch: "main-id" },
} as unknown as SliceRepository;

const branchEntry = (id: string, latest: string) => ({
  id,
  name: id,
  latest,
  location: 1,
  category: "",
  stack: [],
  creator: "",
  created: 0,
  isCurrent: false,
  archived: false,
});

const revisionEntry = (
  branchKey: string,
  revision: string,
  revisionNumber: number
) => ({
  event: { revision, revisionNumber, parent: ["", ""] as [string, string] },
  metadata: {
    repositoryId: "repo-1",
    branchKey,
    branch: branchKey,
  } as RevisionHistoryMetadata,
});

const reducer = combineReducers({
  global: globalReducer,
  repositories: repositoriesReducer,
  branches: branchesReducer,
  revisions: revisionsReducer,
});

function createTestStore(extraLocalBranches: string[] = []) {
  const base = reducer(undefined, { type: "init" });
  const key = getRepositoryEntryKey(repository);
  const store = configureStore({
    reducer,
    preloadedState: {
      ...base,
      global: {
        ...base.global,
        branchFilter: {
          local: true,
          remote: true,
          archived: false,
          remoteScope: "all",
        },
      },
      repositories: {
        ...base.repositories,
        list: { [key]: repository },
        lastLoadedRepositoryHash: key,
      },
      branches: {
        ...base.branches,
        selectedBranchId: "main-id",
        list: {
          "repo-1": {
            local: {
              "main-id": branchEntry("main-id", "m10"),
              ...Object.fromEntries(
                extraLocalBranches.map((id) => [id, branchEntry(id, `${id}-1`)])
              ),
            },
            remote: {
              "main-id": branchEntry("main-id", "m10"),
              "other-id": branchEntry("other-id", "o1"),
            },
            isListingBranches: false,
          },
        },
      },
    },
    middleware: (getDefault) =>
      getDefault({ serializableCheck: false, immutableCheck: false }),
  });
  store.dispatch(
    loreRevisionHistoryEntries({
      entries: [
        revisionEntry("main-id", "m9", 9),
        revisionEntry("main-id", "m10", 10),
        revisionEntry("other-id", "o1", 1),
        ...extraLocalBranches.map((id) => revisionEntry(id, `${id}-1`, 1)),
      ],
    })
  );
  const storeApi = store as unknown as MiddlewareAPI<AppDispatch, RootState>;
  return { store, storeApi };
}

const historyEntry = (revision: string, revisionNumber: number): LoreEvent =>
  ({
    tag: LoreEventTag.REVISION_HISTORY_ENTRY,
    data: { revision, revisionNumber, parent: ["", ""] },
  }) as unknown as LoreEvent;

function streamHistory(
  store: ReturnType<typeof createTestStore>["store"],
  revisions: Array<[string, number]>
) {
  awaitLoreInvokeMock.mockImplementation(
    async (options: AwaitLoreInvokeOptions<unknown>) => {
      const { branchKey } = options.args.metadata as { branchKey: string };
      for (const [revision, number] of revisions) {
        store.dispatch(
          loreRevisionHistoryEntries({
            entries: [revisionEntry(branchKey, revision, number)],
          })
        );
        options.onEvent?.(historyEntry(revision, number));
        if (options.signal?.aborted) break;
      }
      return { status: 0 };
    }
  );
}

const batch = (
  ...pushes: Array<[string, string, number]>
): BranchPushBatch => ({
  repositoryPath: REPO_PATH,
  pushes: pushes.map(([branch, revision, revisionNumber]) => ({
    branch,
    revision,
    revisionNumber,
  })),
});

const flush = async () => {
  for (let i = 0; i < 10; i++) await Promise.resolve();
  await vi.advanceTimersByTimeAsync(0);
};

describe("branchPushMiddleware", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    awaitLoreInvokeMock.mockReset();
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it("updates the cached tip of a branch not shown, with no Lore call", async () => {
    const { store, storeApi } = createTestStore();
    const handler = createBranchPushHandler(storeApi);

    handler.handle(batch(["other-id", "o2", 2]));
    await flush();

    expect(store.getState().branches.list["repo-1"].remote["other-id"]).toEqual(
      expect.objectContaining({ latest: "o2" })
    );
    expect(awaitLoreInvokeMock).not.toHaveBeenCalled();
    handler.dispose();
  });

  it("reads only the new revisions of a shown branch into its revisions bucket", async () => {
    const { store, storeApi } = createTestStore();
    streamHistory(store, [
      ["m12", 12],
      ["m11", 11],
      ["m10", 10],
      ["m9", 9],
    ]);
    const handler = createBranchPushHandler(storeApi);

    handler.handle(batch(["main-id", "m12", 12]));
    await flush();

    expect(awaitLoreInvokeMock).toHaveBeenCalledTimes(1);
    const { args } = awaitLoreInvokeMock.mock.calls[0][0];
    expect(args.loreLibCall).toBe("revisionHistory");
    expect(args.loreLibArgs).toEqual({
      revision: "m12",
      onlyBranch: true,
      length: 3,
    });
    expect(args.loreGlobalArgs).toEqual(
      expect.objectContaining({ remote: true, noBlock: true })
    );
    const bucket = getBranchRevisions(
      store.getState().revisions.list["repo-1"],
      "main-id"
    );
    expect(Object.keys(bucket ?? {}).sort()).toEqual([
      "m10",
      "m11",
      "m12",
      "m9",
    ]);
    expect(store.getState().branches.list["repo-1"].remote["main-id"]).toEqual(
      expect.objectContaining({ latest: "m12" })
    );
    handler.dispose();
  });

  it("skips the read when the pushed revision is already cached", async () => {
    const { storeApi } = createTestStore();
    const handler = createBranchPushHandler(storeApi);

    handler.handle(batch(["main-id", "m10", 10]));
    await flush();

    expect(awaitLoreInvokeMock).not.toHaveBeenCalled();
    handler.dispose();
  });

  it("runs one read per branch at a time and follows up with the latest push", async () => {
    const { store, storeApi } = createTestStore();
    let finish: (() => void) | undefined;
    awaitLoreInvokeMock.mockImplementationOnce(
      () => new Promise((resolve) => (finish = () => resolve({ status: 0 })))
    );
    const handler = createBranchPushHandler(storeApi);

    handler.handle(batch(["main-id", "m11", 11]));
    await flush();
    handler.handle(batch(["main-id", "m12", 12]));
    handler.handle(batch(["main-id", "m13", 13]));
    await flush();
    expect(awaitLoreInvokeMock).toHaveBeenCalledTimes(1);

    streamHistory(store, [["m13", 13]]);
    finish?.();
    await flush();

    expect(awaitLoreInvokeMock).toHaveBeenCalledTimes(2);
    expect(awaitLoreInvokeMock.mock.calls[1][0].args.loreLibArgs).toEqual(
      expect.objectContaining({ revision: "m13", length: 4 })
    );
    handler.dispose();
  });

  it("follows up with a force-push that moved the branch back while a read ran", async () => {
    const { storeApi } = createTestStore();
    let finish: (() => void) | undefined;
    awaitLoreInvokeMock.mockImplementationOnce(
      () => new Promise((resolve) => (finish = () => resolve({ status: 0 })))
    );
    awaitLoreInvokeMock.mockResolvedValue({ status: 0 });
    const handler = createBranchPushHandler(storeApi);

    handler.handle(batch(["main-id", "m11", 11]));
    await flush();
    handler.handle(batch(["main-id", "m13", 13]));
    handler.handle(batch(["main-id", "m12b", 12]));
    finish?.();
    await flush();

    expect(awaitLoreInvokeMock).toHaveBeenCalledTimes(2);
    expect(awaitLoreInvokeMock.mock.calls[1][0].args.loreLibArgs).toEqual(
      expect.objectContaining({ revision: "m12b", length: 3 })
    );
    handler.dispose();
  });

  it("keeps a multi-branch push burst out of the way of an interactive read", async () => {
    const pushed = Array.from(
      { length: MAX_CONCURRENT_PER_SCOPE + 4 },
      (_, i) => `local-${i}`
    );
    const { store, storeApi } = createTestStore(pushed);
    const releases: Array<() => void> = [];
    onTestFinished(() => {
      for (const release of releases) release();
    });
    awaitLoreInvokeMock.mockImplementation(
      (options: AwaitLoreInvokeOptions<unknown>) =>
        options.args.loreLibArgs.branch
          ? Promise.resolve({ status: 0 })
          : new Promise((resolve) =>
              releases.push(() => resolve({ status: 0 }))
            )
    );
    const handler = createBranchPushHandler(storeApi);

    handler.handle(
      batch(...pushed.map((id): [string, string, number] => [id, `${id}-2`, 2]))
    );
    await flush();
    expect(awaitLoreInvokeMock).toHaveBeenCalledTimes(pushed.length);

    const interactive = store.dispatch(
      loreRevisionHistory({
        repositoryId: "repo-1",
        path: REPO_PATH,
        branch: "main-id",
        force: true,
      })
    );
    await flush();

    expect(
      awaitLoreInvokeMock.mock.calls.some(
        ([options]) => options.args.loreLibArgs.branch === "main-id"
      )
    ).toBe(true);
    expect((await interactive).meta.requestStatus).toBe("fulfilled");
    handler.dispose();
  });

  it("retries a read the repository lock refused", async () => {
    const { storeApi } = createTestStore();
    awaitLoreInvokeMock.mockRejectedValueOnce(
      Object.assign(new Error("would block"), { name: "WouldBlockError" })
    );
    awaitLoreInvokeMock.mockResolvedValue({ status: 0 });
    const handler = createBranchPushHandler(storeApi);

    handler.handle(batch(["main-id", "m11", 11]));
    await flush();
    expect(awaitLoreInvokeMock).toHaveBeenCalledTimes(1);

    await vi.advanceTimersByTimeAsync(BRANCH_PUSH_RETRY_MS);
    await flush();
    expect(awaitLoreInvokeMock).toHaveBeenCalledTimes(2);
    handler.dispose();
  });

  it("ignores pushes for a repository that is not loaded", async () => {
    const { store, storeApi } = createTestStore();
    const handler = createBranchPushHandler(storeApi);

    handler.handle({ ...batch(["other-id", "o2", 2]), repositoryPath: "/x" });
    await flush();

    expect(store.getState().branches.list["repo-1"].remote["other-id"]).toEqual(
      expect.objectContaining({ latest: "o1" })
    );
    handler.dispose();
  });

  it("never reloads the branch list from a push", async () => {
    const { store, storeApi } = createTestStore();
    streamHistory(store, [["m11", 11]]);
    const actions: string[] = [];
    const dispatch = storeApi.dispatch;
    const recordingApi = {
      getState: storeApi.getState,
      dispatch: ((action: unknown) => {
        const type = (action as { type?: string })?.type;
        if (type) actions.push(type);
        return dispatch(action as never);
      }) as AppDispatch,
    };
    const handler = createBranchPushHandler(recordingApi);

    handler.handle(batch(["main-id", "m11", 11], ["other-id", "o2", 2]));
    await flush();

    expect(actions.some((type) => type.startsWith("lore/branchList"))).toBe(
      false
    );
    expect(
      awaitLoreInvokeMock.mock.calls.map(
        ([options]) => options.args.loreLibCall
      )
    ).toEqual(["revisionHistory"]);
    expect(actions).toContain(remoteBranchTipsPushed.type);
    handler.dispose();
  });

  it("answers overflow with one forced remote relist, at most once per window", async () => {
    const { storeApi } = createTestStore();
    awaitLoreInvokeMock.mockResolvedValue({ status: 0 });
    const overflow: BranchPushBatch = {
      repositoryPath: REPO_PATH,
      pushes: [],
      overflowed: true,
    };
    const listings = () =>
      awaitLoreInvokeMock.mock.calls.filter(
        ([options]) => options.args.loreLibCall === "branchList"
      );
    const handler = createBranchPushHandler(storeApi);

    handler.handle(overflow);
    await flush();
    expect(listings()).toHaveLength(1);
    expect(listings()[0][0].args.loreGlobalArgs).toEqual(
      expect.objectContaining({ local: false, remote: true })
    );
    expect(awaitLoreInvokeMock).toHaveBeenCalledTimes(1);

    handler.handle(overflow);
    handler.handle(overflow);
    await vi.advanceTimersByTimeAsync(BRANCH_PUSH_RECONCILE_MS - 1);
    expect(listings()).toHaveLength(1);

    await vi.advanceTimersByTimeAsync(1);
    await flush();
    expect(listings()).toHaveLength(2);

    await vi.advanceTimersByTimeAsync(BRANCH_PUSH_RECONCILE_MS);
    expect(listings()).toHaveLength(2);
    handler.dispose();
  });

  it("fetches missing revisions for the viewed branch when overflow refresh finds a new remote tip", async () => {
    const { store, storeApi } = createTestStore();
    awaitLoreInvokeMock.mockImplementation(
      async (options: AwaitLoreInvokeOptions<unknown>) => {
        if (options.args.loreLibCall === "branchList") {
          store.dispatch(
            remoteBranchTipsPushed({
              repositoryId: "repo-1",
              tips: [{ branch: "main-id", revision: "m12" }],
            })
          );
          return { status: 0 };
        }
        const { branchKey } = options.args.metadata as { branchKey: string };
        for (const [revision, number] of [
          ["m12", 12],
          ["m11", 11],
          ["m10", 10],
        ] as const) {
          store.dispatch(
            loreRevisionHistoryEntries({
              entries: [revisionEntry(branchKey, revision, number)],
            })
          );
          options.onEvent?.(historyEntry(revision, number));
          if (options.signal?.aborted) break;
        }
        return { status: 0 };
      }
    );
    const handler = createBranchPushHandler(storeApi);

    handler.handle({
      repositoryPath: REPO_PATH,
      pushes: [],
      overflowed: true,
    });
    await flush();

    const historyCalls = awaitLoreInvokeMock.mock.calls.filter(
      ([options]) => options.args.loreLibCall === "revisionHistory"
    );
    expect(historyCalls).toHaveLength(1);
    expect(historyCalls[0][0].args.loreLibArgs).toEqual(
      expect.objectContaining({ revision: "m12", onlyBranch: true })
    );
    const cached = getBranchRevisions(
      store.getState().revisions.list["repo-1"],
      "main-id"
    );
    expect(cached?.m11).toBeDefined();
    expect(cached?.m12).toBeDefined();
    handler.dispose();
  });

  it("does not let a stale overflow refresh overwrite a queued live push", async () => {
    const { store, storeApi } = createTestStore();
    let resolveFirstHistory!: () => void;
    let resolveBranchList!: () => void;
    let historyCall = 0;
    awaitLoreInvokeMock.mockImplementation(
      async (options: AwaitLoreInvokeOptions<unknown>) => {
        if (options.args.loreLibCall === "branchList") {
          await new Promise<void>((resolve) => {
            resolveBranchList = resolve;
          });
          store.dispatch(
            remoteBranchTipsPushed({
              repositoryId: "repo-1",
              tips: [{ branch: "main-id", revision: "m11" }],
            })
          );
          return { status: 0 };
        }
        historyCall++;
        if (historyCall === 1) {
          await new Promise<void>((resolve) => {
            resolveFirstHistory = resolve;
          });
        }
        return { status: 0 };
      }
    );
    const handler = createBranchPushHandler(storeApi);

    handler.handle(batch(["main-id", "m11", 11]));
    handler.handle({
      repositoryPath: REPO_PATH,
      pushes: [],
      overflowed: true,
    });
    await flush();
    handler.handle(batch(["main-id", "m12", 12]));

    resolveBranchList();
    await flush();
    resolveFirstHistory();
    await flush();

    const historyCalls = awaitLoreInvokeMock.mock.calls.filter(
      ([options]) => options.args.loreLibCall === "revisionHistory"
    );
    expect(historyCalls).toHaveLength(2);
    expect(historyCalls[1][0].args.loreLibArgs).toEqual(
      expect.objectContaining({ revision: "m12" })
    );
    handler.dispose();
  });

  it("drops a pending relist once disposed", async () => {
    const { storeApi } = createTestStore();
    awaitLoreInvokeMock.mockResolvedValue({ status: 0 });
    const overflow: BranchPushBatch = {
      repositoryPath: REPO_PATH,
      pushes: [],
      overflowed: true,
    };
    const handler = createBranchPushHandler(storeApi);

    handler.handle(overflow);
    await flush();
    handler.handle(overflow);
    handler.dispose();
    await vi.advanceTimersByTimeAsync(BRANCH_PUSH_RECONCILE_MS);

    expect(awaitLoreInvokeMock).toHaveBeenCalledTimes(1);
  });

  it("listens to main's push batches when the store is created", () => {
    const onBranchPushes = vi.fn();
    vi.stubGlobal("window", { api: { onBranchPushes } });
    const { storeApi } = createTestStore();

    branchPushMiddleware(storeApi);

    expect(onBranchPushes).toHaveBeenCalledWith(expect.any(Function));
    vi.unstubAllGlobals();
  });
});

describe("newRevisionsLength", () => {
  it("covers the revisions since the newest cached one plus that one", () => {
    expect(
      newRevisionsLength({ branch: "b", revision: "h", revisionNumber: 15 }, 10)
    ).toBe(6);
  });

  it("reads at least the anchor and one more", () => {
    expect(
      newRevisionsLength({ branch: "b", revision: "h", revisionNumber: 3 }, 10)
    ).toBe(2);
  });

  it("is capped at the gap-fill limit", () => {
    expect(
      newRevisionsLength(
        { branch: "b", revision: "h", revisionNumber: 100_000 },
        1
      )
    ).toBe(401);
  });
});
