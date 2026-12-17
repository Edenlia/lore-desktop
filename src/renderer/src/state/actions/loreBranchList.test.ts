// SPDX-FileCopyrightText: 2026 Epic Games, Inc.
// SPDX-License-Identifier: MIT

// branchesSlice correlates BRANCH_LIST events and settlements by commandId, so
// the thunk pinning its commandId to the RTK requestId is load-bearing, not
// cosmetic: the metadata is what makes loreMiddleware fold the stream at all.

import { configureStore } from "@reduxjs/toolkit";
import { hashRepositoryPath } from "@renderer/utils/hashRepositoryPath";
import { isProgressRowCommand } from "@renderer/utils/loreProgressRowCommands";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { loreBranchList } from "./loreBranchList";
import { trackLocalBranchListing } from "./remoteBranchListMine";

import type * as RemoteBranchListMine from "./remoteBranchListMine";
import type * as BranchListScope from "@renderer/utils/branchListScope";

const invokeArgsSpy = vi.fn();
const queueSpy = vi.fn();
const splitFlag = vi.hoisted(() => ({ enabled: true }));

vi.mock("@renderer/utils/branchListScope", async (importOriginal) => {
  const actual = await importOriginal<typeof BranchListScope>();
  return {
    ...actual,
    get BRANCH_LIST_SPLIT_ENABLED() {
      return splitFlag.enabled;
    },
  };
});

vi.mock("./remoteBranchListMine", async (importOriginal) => ({
  ...(await importOriginal<typeof RemoteBranchListMine>()),
  trackLocalBranchListing: vi.fn(),
}));

vi.mock("@renderer/utils/awaitLoreInvoke", () => ({
  awaitLoreInvoke: (opts: { args: unknown; resolveOnComplete?: boolean }) => {
    invokeArgsSpy(opts.args, opts.resolveOnComplete);
    return Promise.resolve({ status: 0 });
  },
}));

vi.mock("@renderer/utils/loreQueue", () => ({
  enqueueLoreCall: (
    key: string,
    fn: () => Promise<unknown>,
    options: Record<string, unknown>
  ) => {
    queueSpy(key, options);
    return fn();
  },
}));

type ProgressFlags = { showProgress?: boolean; showDeferredProgress?: boolean };

const makeStore = (localOnlyPath?: string) =>
  configureStore({
    reducer: {
      repositories: (
        s = {
          list: localOnlyPath
            ? { [hashRepositoryPath(localOnlyPath)]: { isLocalOnly: true } }
            : {},
        }
      ) => s,
    },
  });

describe("loreBranchList", () => {
  beforeEach(() => {
    invokeArgsSpy.mockClear();
    queueSpy.mockClear();
    vi.mocked(trackLocalBranchListing).mockClear();
    splitFlag.enabled = true;
  });

  it("tracks the local listing so a remote mine listing can wait for it", async () => {
    const store = makeStore();
    const args = { repositoryId: "repo-1", path: "/repo" };

    await store.dispatch(loreBranchList({ ...args, location: "local" }));
    await store.dispatch(loreBranchList({ ...args, location: "remote" }));

    expect(vi.mocked(trackLocalBranchListing).mock.calls).toEqual([
      ["repo-1", expect.any(Promise)],
    ]);
  });

  it("invokes branchList with the requestId as commandId and the repo metadata", async () => {
    const store = makeStore();

    const dispatched = store.dispatch(
      loreBranchList({
        repositoryId: "repo-1",
        path: "/repo",
        location: "local",
      })
    );
    await dispatched;

    const args = invokeArgsSpy.mock.calls[0][0] as Record<string, unknown>;
    expect(args.loreLibCall).toBe("branchList");
    expect(args.repositoryPath).toBe("/repo");
    expect(args.commandId).toBe(dispatched.requestId);
    expect(args.metadata).toEqual({ repositoryId: "repo-1" });
  });

  it.each([
    [true, "user"],
    [undefined, undefined],
  ])(
    "claims the trigger only when the caller says a person asked (userRequested %s)",
    async (userRequested, trigger) => {
      await makeStore().dispatch(
        loreBranchList({
          repositoryId: "r1",
          path: "/repo",
          location: "local",
          userRequested,
        })
      );

      const args = invokeArgsSpy.mock.calls[0][0] as { trigger?: string };
      expect(args.trigger).toBe(trigger);
    }
  );

  it.each<[string, ProgressFlags, boolean]>([
    ["showProgress", { showProgress: true }, true],
    ["showDeferredProgress", { showDeferredProgress: true }, true],
    ["no progress flag", {}, false],
  ])(
    "f26887-1: links the invoke to its toast row only when the request owns one (%s)",
    async (_label, flags, expected) => {
      let linkedAtInvoke: boolean | undefined;
      invokeArgsSpy.mockImplementationOnce((args: { commandId: string }) => {
        linkedAtInvoke = isProgressRowCommand(args.commandId);
      });

      const dispatched = makeStore().dispatch(
        loreBranchList({
          repositoryId: "r1",
          path: "/repo",
          location: "local",
          ...flags,
        })
      );
      await dispatched;

      expect(linkedAtInvoke).toBe(expected);
      expect(isProgressRowCommand(dispatched.requestId)).toBe(false);
    }
  );

  it("settles only after the stream's COMPLETE, so BRANCH_LIST_END has pruned first", async () => {
    await makeStore().dispatch(
      loreBranchList({
        repositoryId: "repo-2",
        path: "/repo",
        location: "local",
      })
    );

    expect(invokeArgsSpy.mock.calls[0][1]).toBe(true);
  });

  it("scopes the remote request, keys the queue by location and runs it in the foreground", async () => {
    await makeStore().dispatch(
      loreBranchList({ repositoryId: "r1", path: "/repo", location: "remote" })
    );

    const args = invokeArgsSpy.mock.calls[0][0] as Record<string, unknown>;
    expect(args.loreGlobalArgs).toEqual({ local: false, remote: true });
    expect(args.loreLibArgs).toEqual({});
    expect(queueSpy).toHaveBeenCalledWith(
      "branchList:remote:r1",
      expect.objectContaining({ scope: "/repo", priority: "foreground" })
    );
  });

  it("scopes the local request and runs it in the foreground", async () => {
    await makeStore().dispatch(
      loreBranchList({ repositoryId: "r1", path: "/repo", location: "local" })
    );

    const args = invokeArgsSpy.mock.calls[0][0] as Record<string, unknown>;
    expect(args.loreGlobalArgs).toEqual({ local: true, remote: false });
    expect(queueSpy).toHaveBeenCalledWith(
      "branchList:local:r1",
      expect.objectContaining({ priority: "foreground" })
    );
  });

  it("remote listing on a local-only repo resolves without invoking lore", async () => {
    const result = await makeStore("/repo").dispatch(
      loreBranchList({ repositoryId: "r1", path: "/repo", location: "remote" })
    );

    expect(result.type).toBe(loreBranchList.fulfilled.type);
    expect(invokeArgsSpy).not.toHaveBeenCalled();
    expect(queueSpy).not.toHaveBeenCalled();
  });

  it("still lists local branches on a local-only repo", async () => {
    await makeStore("/repo").dispatch(
      loreBranchList({ repositoryId: "r1", path: "/repo", location: "local" })
    );

    expect(invokeArgsSpy).toHaveBeenCalledTimes(1);
  });

  describe("with the split disabled", () => {
    beforeEach(() => {
      splitFlag.enabled = false;
    });

    it("sends the local request with no scope", async () => {
      await makeStore().dispatch(
        loreBranchList({ repositoryId: "r1", path: "/repo", location: "local" })
      );

      const args = invokeArgsSpy.mock.calls[0][0] as Record<string, unknown>;
      expect(args.loreGlobalArgs).toBeUndefined();
    });

    it("resolves the remote request without invoking lore", async () => {
      const result = await makeStore().dispatch(
        loreBranchList({
          repositoryId: "r1",
          path: "/repo",
          location: "remote",
        })
      );

      expect(result.type).toBe(loreBranchList.fulfilled.type);
      expect(invokeArgsSpy).not.toHaveBeenCalled();
    });
  });
});
