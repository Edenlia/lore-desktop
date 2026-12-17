// SPDX-FileCopyrightText: 2026 Epic Games, Inc.
// SPDX-License-Identifier: MIT

import { LoreBranchLocation, LoreEventTag } from "@lore-vcs/sdk/types/enums";
import { hashRepositoryPath } from "@renderer/utils/hashRepositoryPath";
import { subscribeToCommand } from "@renderer/utils/loreEventDispatcher";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import {
  LOCAL_LISTING_WAIT_MS,
  MINE_LISTING_RETRY_MS,
  REMOTE_ENTRY_READ_BATCH,
  runRemoteBranchListMine,
  trackLocalBranchListing,
} from "./remoteBranchListMine";
import { loreBranchListEntries } from "../slices/branchesSlice";

import type { RootState } from "../store";
import type {
  LoreBranchListEntryEventData,
  LoreEvent,
} from "@lore-vcs/sdk/types/events";
import type { LoreEventHandler } from "@renderer/utils/loreEventDispatcher";
import type { InvokeArguments } from "@shared/invoke";

vi.mock("@renderer/utils/loreEventDispatcher", () => ({
  subscribeToCommand: vi.fn(),
}));

const REPO_ID = "repo-1";
const REPO_PATH = "/repo";
const ME = "user-1";
const BRANCH_NOT_FOUND = 87;

interface Branch {
  id: string;
  name: string;
  creator: string;
}

const entry = (
  branch: Branch,
  location: LoreBranchLocation
): LoreBranchListEntryEventData =>
  ({
    location,
    id: branch.id,
    name: branch.name,
    category: "",
    latest: `tip-${branch.id}`,
    stack: [],
    creator: branch.creator,
    created: 1,
    isCurrent: false,
    archived: false,
  }) as LoreBranchListEntryEventData;

const graphBranch = (branch: Branch) => ({
  id: 0,
  location: LoreBranchLocation.REMOTE,
  branch: branch.id,
  name: branch.name,
  category: "",
  latest: `tip-${branch.id}`,
  stack: [],
  creator: branch.creator,
  created: 1,
  protect: false,
  archived: false,
  divergent: false,
});

const MINE: Branch = { id: "b-mine", name: "me/feature", creator: ME };
const IMPORT: Branch = {
  id: "b-import",
  name: "ab/initial-import",
  creator: "user-2",
};
const MAIN: Branch = { id: "b-main", name: "main", creator: "user-3" };
const UNPUSHED: Branch = {
  id: "b-unpushed",
  name: "cd/wip",
  creator: "user-2",
};
const STRANGER: Branch = { id: "b-other", name: "ef/other", creator: "user-4" };
const REMOTE: Branch[] = [MINE, IMPORT, MAIN, STRANGER];

let handlers: Record<string, LoreEventHandler>;
let calls: InvokeArguments[];
let configReplyFirst: boolean;

const emit = (commandId: string, event: unknown) =>
  handlers[commandId]?.(event as LoreEvent, { commandId, metadata: undefined });
const complete = (commandId: string) =>
  emit(commandId, { tag: LoreEventTag.COMPLETE, data: { status: 0 } });
const macrotask = () => new Promise((resolve) => setTimeout(resolve, 0));

async function fakeInvoke(args: InvokeArguments) {
  calls.push(args);
  const { commandId } = args;
  const libArgs = args.loreLibArgs as { name?: string };
  switch (args.loreLibCall) {
    case "repositoryConfigGet": {
      const send = () => {
        emit(commandId, {
          tag: LoreEventTag.REPOSITORY_CONFIG_GET,
          data: { value: "lores://server.example" },
        });
        complete(commandId);
      };
      // The reply travels on its own channel and can beat the event stream.
      if (configReplyFirst) setTimeout(send, 0);
      else send();
      return { status: 0 };
    }
    case "storageOpen":
      emit(commandId, {
        tag: LoreEventTag.STORAGE_OPENED,
        data: { handleId: 5 },
      });
      break;
    case "revisionGraphBranchList":
      emit(commandId, {
        tag: LoreEventTag.REVISION_GRAPH_BRANCH,
        data: graphBranch(MINE),
      });
      break;
    case "revisionGraphBranchResolve": {
      const found = REMOTE.find((b) => b.name === libArgs.name);
      if (!found) {
        return { status: BRANCH_NOT_FOUND, errorMessage: "branch not found" };
      }
      emit(commandId, {
        tag: LoreEventTag.REVISION_GRAPH_BRANCH,
        data: graphBranch(found),
      });
      break;
    }
    case "branchList":
      for (const branch of REMOTE) {
        emit(commandId, {
          tag: LoreEventTag.BRANCH_LIST_ENTRY,
          data: entry(branch, LoreBranchLocation.REMOTE),
        });
      }
      break;
  }
  complete(commandId);
  return { status: 0 };
}

const stateWith = (local: Branch[], fallbackSince?: number): RootState =>
  ({
    repositories: {
      list: {
        [hashRepositoryPath(REPO_PATH)]: {
          currentUser: { id: ME },
          isLocalOnly: false,
        },
      },
    },
    branches: {
      list: {
        [REPO_ID]: {
          local: Object.fromEntries(
            local.map((b) => [b.id, entry(b, LoreBranchLocation.LOCAL)])
          ),
          remote: {},
          ...(fallbackSince !== undefined && {
            mineListingFallbackSince: { [ME]: fallbackSince },
          }),
        },
      },
    },
  }) as unknown as RootState;

async function listMine(
  state: RootState | (() => RootState),
  signal = new AbortController().signal
): Promise<string[]> {
  const dispatch = vi.fn();
  await runRemoteBranchListMine({
    path: REPO_PATH,
    repositoryId: REPO_ID,
    commandId: "list-1",
    signal,
    dispatch,
    getState: typeof state === "function" ? state : () => state,
  });
  const stored = dispatch.mock.calls
    .map(([action]) => action)
    .filter(loreBranchListEntries.match)
    .flatMap((action) => action.payload.events)
    .map((event) => (event.data as LoreBranchListEntryEventData).id);
  return stored.sort();
}

const callsTo = (loreLibCall: string) =>
  calls.filter((args) => args.loreLibCall === loreLibCall);

beforeEach(() => {
  handlers = Object.create(null);
  calls = [];
  configReplyFirst = false;
  vi.mocked(subscribeToCommand).mockImplementation(
    (commandId: string, handler: LoreEventHandler) => {
      handlers[commandId] = handler;
      return () => {
        delete handlers[commandId];
      };
    }
  );
  window.api = {
    loreInvoke: vi.fn(fakeInvoke),
    loreCancel: vi.fn(),
  } as unknown as typeof window.api;
});

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

function deferred() {
  let resolve!: () => void;
  let reject!: (err: Error) => void;
  const promise = new Promise<void>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

describe("runRemoteBranchListMine", () => {
  it("lists when the config reply arrives before the remote_url event", async () => {
    configReplyFirst = true;
    const pending = listMine(stateWith([]));
    await macrotask();
    expect(await pending).toEqual([MINE.id]);
    expect(callsTo("revisionGraphBranchList")).toHaveLength(1);
  });

  it("keeps the remote entry of local branches other users created", async () => {
    const stored = await listMine(stateWith([MINE, IMPORT, MAIN, UNPUSHED]));

    expect(stored).toEqual([IMPORT.id, MAIN.id, MINE.id].sort());
    expect(
      callsTo("revisionGraphBranchResolve").map(
        (args) => (args.loreLibArgs as { name: string }).name
      )
    ).toEqual([IMPORT.name, MAIN.name, UNPUSHED.name]);
    // The handle stays open until every read has settled.
    expect(calls.at(-1)?.loreLibCall).toBe("storageClose");
  });

  it("reads no remote entry when every local branch is the user's", async () => {
    expect(await listMine(stateWith([MINE]))).toEqual([MINE.id]);
    expect(callsTo("revisionGraphBranchResolve")).toHaveLength(0);
  });

  it("reads the remote entries in batches", async () => {
    const many = Array.from(
      { length: REMOTE_ENTRY_READ_BATCH + 2 },
      (_, i): Branch => ({ id: `x-${i}`, name: `x/${i}`, creator: "user-2" })
    );
    let inFlight = 0;
    let peak = 0;
    vi.mocked(window.api.loreInvoke).mockImplementation(async (args) => {
      if (args.loreLibCall !== "revisionGraphBranchResolve") {
        return fakeInvoke(args);
      }
      inFlight++;
      peak = Math.max(peak, inFlight);
      await macrotask();
      inFlight--;
      return fakeInvoke(args);
    });

    await listMine(stateWith(many));

    expect(callsTo("revisionGraphBranchResolve")).toHaveLength(many.length);
    expect(peak).toBe(REMOTE_ENTRY_READ_BATCH);
  });

  it("keeps those entries from the full list while the listing falls back", async () => {
    const stored = await listMine(
      stateWith([MINE, IMPORT, MAIN, UNPUSHED], Date.now())
    );

    expect(stored).toEqual([IMPORT.id, MAIN.id, MINE.id].sort());
    expect(stored).not.toContain(STRANGER.id);
    expect(callsTo("revisionGraphBranchResolve")).toHaveLength(0);
  });

  it("retries the graph listing once the fallback is due", async () => {
    await listMine(
      stateWith([MINE, IMPORT], Date.now() - MINE_LISTING_RETRY_MS)
    );
    expect(callsTo("revisionGraphBranchResolve")).toHaveLength(1);
  });

  describe("on a cold load", () => {
    it("reads the remote entry of a local branch the local listing brings in later", async () => {
      const local = deferred();
      trackLocalBranchListing(REPO_ID, local.promise);
      let state = stateWith([]);
      const pending = listMine(() => state);
      await macrotask();
      state = stateWith([MINE, MAIN]);
      local.resolve();

      expect(await pending).toEqual([MAIN.id, MINE.id].sort());
      expect(callsTo("revisionGraphBranchResolve")).toHaveLength(1);
    });

    it("lists without waiting when the local listing failed", async () => {
      const local = deferred();
      trackLocalBranchListing(REPO_ID, local.promise);
      local.reject(new Error("local listing failed"));

      expect(await listMine(stateWith([]))).toEqual([MINE.id]);
    });

    it("lists after the wait limit when the local listing never finishes", async () => {
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
      const local = deferred();
      trackLocalBranchListing(REPO_ID, local.promise);
      let listed = false;
      const pending = listMine(stateWith([])).then((ids) => {
        listed = true;
        return ids;
      });

      await vi.advanceTimersByTimeAsync(LOCAL_LISTING_WAIT_MS - 1);
      expect(listed).toBe(false);
      await vi.advanceTimersByTimeAsync(1);
      expect(await pending).toEqual([MINE.id]);
      local.resolve();
    });

    it("stops waiting when the listing is cancelled", async () => {
      const local = deferred();
      trackLocalBranchListing(REPO_ID, local.promise);
      const controller = new AbortController();
      const pending = listMine(stateWith([]), controller.signal);
      await macrotask();
      controller.abort();

      await expect(pending).rejects.toMatchObject({ name: "AbortError" });
      expect(callsTo("revisionGraphBranchList")).toHaveLength(0);
      local.resolve();
    });

    it("reads nothing extra once the local listing has finished", async () => {
      trackLocalBranchListing(REPO_ID, Promise.resolve());

      expect(await listMine(stateWith([MINE, IMPORT]))).toEqual(
        [IMPORT.id, MINE.id].sort()
      );
      expect(callsTo("revisionGraphBranchResolve")).toHaveLength(1);
      expect(callsTo("revisionGraphBranchList")).toHaveLength(1);
    });
  });
});
